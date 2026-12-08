import {absent,day,distinct,fields,integer,label,ordered,present,ref,requireValue,selected,sum,vector} from '../core/input.js';
import {agreementFor,ensureOpen,permissions,stationOf} from './directory.js';
import {pathways,type Allocation,type Context,type Event,type Pathway,type State,type Waitlist} from './model.js';
import {demandBalance} from './claims.js';
import {supplyBalance} from './supply.js';

export function waitlistHeadroom(state:State,id:string){
  const {demand}=present(state.demands,id);
  const free=demandBalance(state,id).freeKg;
  let waitingKg=0;
  let convertedKg=0;
  for (const entry of state.waitlists.values()){
    if (entry.waitlist.demand!==id) continue;
    if (entry.status==='open') waitingKg+=entry.waitlist.requestedKg-entry.convertedKg;
    convertedKg+=entry.convertedKg;
  }
  return {freeKg:free-waitingKg,waitingKg,convertedKg};
}

export function acceptWaitlist(state:State,{actor,at}:Context,raw:unknown):Event[]{
  const v=fields(raw,['id','demand','stations','pathways','confirmBy','requestedKg','minimumKg','memo']);
  const id=ref(v.id,'候补编号');
  absent(state.waitlists,id);
  const {demand}=present(state.demands,ref(v.demand,'需求号'));
  const agreement=agreementFor(state,demand.agreement,demand.station,demand.month);
  permissions(actor,['client','planner'],demand.station,agreement.customer);
  ensureOpen(state,demand.station,demand.month);
  const stations=distinct(vector(v.stations,1,20,value=>ref(value,'接受站点')),x=>x);
  for (const station of stations) stationOf(state,station);
  requireValue(stations.includes(demand.station),'waitlist-station','候补须包含该需求所在站点');
  const chosen:Pathway[]=distinct(vector(v.pathways,1,agreement.pathways.length,
    value=>selected(value,pathways,'来源路线')),x=>x);
  requireValue(chosen.every(p=>agreement.pathways.includes(p)),
    'waitlist-pathway','来源范围超出协议接受的来源路线');
  const confirmBy=day(v.confirmBy);
  const monthEnd=demand.month+'-28';
  requireValue(confirmBy>=at.slice(0,10)&&confirmBy<=monthEnd,'waitlist-deadline',
    '最晚确认日须在今日与业务月末之间');
  const requestedKg=integer(v.requestedKg,1,100_000_000,'候补待补量');
  const minimumKg=integer(v.minimumKg,1,requestedKg,'最少实发量');
  const headroom=waitlistHeadroom(state,demand.id);
  requireValue(requestedKg<=headroom.freeKg,'waitlist-covered','候补量超过该需求尚未承诺的余量',409);
  const value:Waitlist={
    id,demand:demand.id,station:demand.station,stations,pathways:chosen,confirmBy,
    requestedKg,minimumKg,memo:label(v.memo,'候补说明',400)
  };
  return [{type:'waitlist-accepted',value}];
}

interface Simulated {
  free:Map<string,number>;
}

function offeredBatches(state:State,waitlist:Waitlist,simulated:Simulated){
  const {demand}=present(state.demands,waitlist.demand);
  const agreement=agreementFor(state,demand.agreement,demand.station,demand.month);
  const rows:Array<{batch:string;certificate:string;kg:number}>[]=[];
  for (const entry of state.batches.values()){
    const {batch}=entry;
    if (!waitlist.stations.includes(batch.station)||batch.month!==demand.month) continue;
    if (!waitlist.pathways.includes(batch.pathway)) continue;
    const balance=supplyBalance(state,batch.id);
    if (!balance.certificate) continue;
    if (balance.certificate.intensity>agreement.maxIntensity) continue;
    const withinWindow=entry.intakes
      .filter(i=>i.day>=agreement.validFrom&&i.day<=agreement.validThrough)
      .map(i=>i.acceptedKg);
    if (balance.acceptedKg>sum(withinWindow,'协议期间签收量')) continue;
    const virtualFree=balance.freeKg-(simulated.free.get(batch.id)??0);
    if (virtualFree<=0) continue;
    rows.push([{batch:batch.id,certificate:balance.certificate.id,kg:virtualFree}]);
  }
  return rows.flat().sort((a,b)=>ordered(a.batch,b.batch));
}

function allocationId(waitlist:string,used:Set<string>){
  const prefix='wl-'+waitlist+'-';
  let suffix=1;
  let id=prefix+suffix;
  while (used.has(id)){
    suffix++;
    id=prefix+suffix;
  }
  used.add(id);
  return id;
}

export function processArrivals(state:State,{actor,at}:Context,raw:unknown):Event[]{
  const v=fields(raw,['station']);
  const station=ref(v.station,'站点');
  permissions(actor,['planner'],station);
  stationOf(state,station);
  const today=at.slice(0,10);
  const queue=[...state.waitlists.values()]
    .filter(entry=>entry.status==='open'&&entry.waitlist.stations.includes(station))
    .sort((a,b)=>a.sequence-b.sequence);
  const simulated:Simulated={free:new Map()};
  const usedIds=new Set(state.allocations.keys());
  const changes:Event[]=[];
  for (const entry of queue){
    const waitlist=entry.waitlist;
    if (waitlist.confirmBy<today){
      changes.push({type:'waitlist-retained',waitlist:waitlist.id,at:at,by:actor.id,shortfallKg:0,
        reason:'已过最晚确认日 '+waitlist.confirmBy+'，等待期限处理'});
      continue;
    }
    const need=waitlist.requestedKg-entry.convertedKg;
    let offered=0;
    const items:Allocation['items']=[];
    for (const candidate of offeredBatches(state,waitlist,simulated)){
      if (offered>=need) break;
      const take=Math.min(candidate.kg,need-offered);
      items.push({batch:candidate.batch,certificate:candidate.certificate,kg:take});
      simulated.free.set(candidate.batch,(simulated.free.get(candidate.batch)??0)+take);
      offered+=take;
    }
    if (offered===0){
      changes.push({type:'waitlist-retained',waitlist:waitlist.id,at:at,by:actor.id,
        shortfallKg:Math.max(waitlist.minimumKg-entry.convertedKg,0),
        reason:'没有已审核通过且来源、站点、强度符合范围的实到权益，仍候补'});
      continue;
    }
    const totalNow=entry.convertedKg+offered;
    if (totalNow<waitlist.minimumKg){
      changes.push({type:'waitlist-retained',waitlist:waitlist.id,at:at,by:actor.id,
        shortfallKg:waitlist.minimumKg-totalNow,
        reason:'本次实到可补 '+offered+' 千克，累计 '+totalNow+' 千克仍低于最少实发量 '+waitlist.minimumKg+' 千克，保留候补且不计入已发'});
      for (const item of items) simulated.free.set(item.batch,(simulated.free.get(item.batch)??0)-item.kg);
      continue;
    }
    const {demand}=present(state.demands,waitlist.demand);
    const id=allocationId(waitlist.id,usedIds);
    const allocation:Allocation={id,demand:demand.id,station:demand.station,kg:offered,items};
    changes.push({type:'allocation-reserved',value:allocation});
    changes.push({type:'waitlist-converted',waitlist:waitlist.id,allocation:id,kg:offered,at:at,by:actor.id});
  }
  requireValue(changes.length,'waitlist-empty','当前没有需要办理的在候补申请',409);
  return changes;
}

export function expireWaitlist(state:State,{actor,at}:Context,raw:unknown):Event[]{
  const v=fields(raw,[],['waitlist','station']);
  const today=at.slice(0,10);
  if (v.waitlist!==undefined){
    const id=ref(v.waitlist,'候补编号');
    const entry=present(state.waitlists,id);
    permissions(actor,['planner'],entry.waitlist.station);
    const {demand}=present(state.demands,entry.waitlist.demand);
    ensureOpen(state,demand.station,demand.month);
    requireValue(entry.status==='open','waitlist-state','候补已结束，不能重复期限处理',409);
    requireValue(entry.waitlist.confirmBy<today,'waitlist-due','候补尚未到最晚确认日',409);
    return [{type:'waitlist-expired',waitlist:id,at:at,by:actor.id,
      reason:'最晚确认日 '+entry.waitlist.confirmBy+' 前未能达到最少实发量，结束候补并释放预留余量'}];
  }
  const station=ref(v.station,'站点');
  permissions(actor,['planner'],station);
  stationOf(state,station);
  const due=[...state.waitlists.values()]
    .filter(entry=>entry.status==='open'&&entry.waitlist.station===station&&entry.waitlist.confirmBy<today)
    .sort((a,b)=>a.sequence-b.sequence);
  requireValue(due.length,'waitlist-due','该站点当前没有到期候补',409);
  return due.map(entry=>({type:'waitlist-expired' as const,waitlist:entry.waitlist.id,at:at,by:actor.id,
    reason:'最晚确认日 '+entry.waitlist.confirmBy+' 前未能达到最少实发量，结束候补并释放预留余量'}));
}
