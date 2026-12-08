import {digest} from '../core/canonical.js';
import {ordered,sum} from '../core/input.js';
import {demandBalance} from '../business/claims.js';
import {permissions,stationOf} from '../business/directory.js';
import {supplyBalance} from '../business/supply.js';
import {customerPosition} from '../business/payments.js';
import type {Actor,State} from '../business/model.js';

interface Indicator {
  kind:'quantity'|'contract'|'evidence'|'receivable';
  entry:string;
  reason:string;
}
function add(errors:Indicator[],kind:Indicator['kind'],entry:string,hasProblem:boolean,reason:string){
  if (hasProblem) errors.push({kind,entry,reason});
}

export function audit(state:State,actor:Actor,station:string,month:string){
  permissions(actor,['finance','administrator','reviewer'],station);
  stationOf(state,station);
  const errors:Indicator[]=[];
  const batches=[...state.batches.values()].filter(x=>x.batch.station===station&&x.batch.month===month);
  const demands=[...state.demands.values()].filter(x=>x.demand.station===station&&x.demand.month===month);
  const waitlists=[...state.waitlists.values()].filter(x=>{
    const demand=state.demands.get(x.waitlist.demand);
    return demand&&demand.demand.station===station&&demand.demand.month===month;
  });
  const claims=[...state.claims.values()].filter(x=>x.station===station&&x.month===month);
  const statements=[...state.statements.values()].filter(x=>x.statement.station===station&&x.statement.month===month);
  const issuedByBatch=new Map<string,number>();
  for (const claim of claims){
    const agreement=state.agreements.get(claim.agreement);
    add(errors,'contract',claim.id,!agreement||agreement.customer!==claim.customer||
      agreement.station!==station||agreement.purpose!==claim.purpose,'申领与冻结协议不同');
    add(errors,'quantity',claim.id,claim.kg!==sum(claim.lines.map(l=>l.kg),'逐项权益量'),'发放合计不对应明细');
    add(errors,'quantity',claim.id,claim.dueCents!==claim.kg*claim.centsPerKilogram,'金额不对应冻结单价');
    for (const line of claim.lines){
      const proof=state.certificates.get(line.certificate);
      add(errors,'evidence',claim.id,!proof||proof.source.batch!==line.batch||proof.source.method!==line.method||
        proof.source.intensity!==line.intensity||proof.source.evidence!==line.evidence||
        proof.check?.outcome!=='approve','明细与原证书内容或审核记录不一致');
      issuedByBatch.set(line.batch,sum([issuedByBatch.get(line.batch)??0,line.kg],'批次已发量'));
    }
  }
  for (const entry of batches){
    const balance=supplyBalance(state,entry.batch.id);
    add(errors,'quantity',entry.batch.id,entry.batch.expectedKg<balance.acceptedKg+balance.heldKg,'签收超过计划');
    add(errors,'quantity',entry.batch.id,balance.releasedKg>balance.acceptedKg,'释放量高于签收量');
    add(errors,'quantity',entry.batch.id,balance.claimedKg!==(issuedByBatch.get(entry.batch.id)??0),'台账占用与实际发放不一致');
  }
  for (const entry of demands){
    const balance=demandBalance(state,entry.demand.id);
    const claimTotal=sum(claims.filter(claim=>claim.demand===entry.demand.id).map(claim=>claim.kg),'需求已发量');
    add(errors,'quantity',entry.demand.id,balance.claimedKg!==claimTotal,'需求和实际发放不一致');
  }
  for (const entry of waitlists){
    const id=entry.waitlist.id;
    const demandExists=state.demands.has(entry.waitlist.demand);
    add(errors,'contract',id,!demandExists,'候补找不到对应需求');
    const allocationTotal=sum(entry.allocations.map(allocationId=>{
      const hold=state.allocations.get(allocationId);
      return hold&&!hold.releasedNote?hold.allocation.kg:0;
    }),'候补转实占量');
    add(errors,'quantity',id,entry.convertedKg!==allocationTotal,'候补已转实占量与占用台账不一致');
    add(errors,'quantity',id,entry.convertedKg>entry.waitlist.requestedKg,'候补转实占超过申请量');
    add(errors,'quantity',id,entry.status==='converted'&&entry.convertedKg<entry.waitlist.minimumKg,
      '已转实占候补未达到其最少实发量');
    add(errors,'contract',id,entry.status==='open'&&!entry.waitlist.stations.includes(entry.waitlist.station),
      '候补接受站点不含需求站点');
  }
  for (const entry of statements){
    let expected=0;
    const id=entry.statement.id;
    const customers=new Set<string>();
    for (const line of entry.statement.lines){
      const original=state.claims.get(line.claim);
      add(errors,'evidence',id,!original||line.proof!==digest(original),'账单条目无法确认对应原申领');
      if (original) expected=sum([expected,original.dueCents],'账单关联金额');
      customers.add(line.customer);
    }
    add(errors,'receivable',id,entry.statement.totalCents!==expected,'账单总额与申领不一致');
    const position=[...customers].map(customer=>customerPosition(state,id,customer));
    const charge=sum(position.map(p=>p.charge),'账单应收');
    const receipts=sum(position.map(p=>p.received),'账单已收');
    const outstanding=sum(position.map(p=>p.open),'账单剩余');
    add(errors,'receivable',id,entry.statement.totalCents!==charge||receipts+outstanding!==charge,'已收、未收与原账结算不平');
    add(errors,'evidence',id,entry.statement.proof!==digest({station,month,lines:entry.statement.lines}),'冻结账单摘要不一致');
  }
  return {
    station,month,balanced:!errors.length,
    counts:{batches:batches.length,demands:demands.length,waitlists:waitlists.length,
      claims:claims.length,statements:statements.length},
    errors:errors.sort((a,b)=>ordered(a.kind,b.kind)||ordered(a.entry,b.entry)||ordered(a.reason,b.reason))
  };
}
