import {ordered,present,product,sum} from '../core/input.js';
import {permissions,stationOf} from '../business/directory.js';
import {waitlistHeadroom} from '../business/waitlist.js';
import type {Actor,State} from '../business/model.js';

function row(state:State,id:string){
  const entry=present(state.waitlists,id);
  const {waitlist}=entry;
  const {demand}=present(state.demands,waitlist.demand);
  const agreement=present(state.agreements,demand.agreement);
  const remainingKg=waitlist.requestedKg-entry.convertedKg;
  const shortfallKg=entry.status==='open'?Math.max(waitlist.minimumKg-entry.convertedKg,0):0;
  return {
    id:waitlist.id,
    sequence:entry.sequence,
    demand:waitlist.demand,
    customer:agreement.customer,
    agreement:agreement.id,
    station:waitlist.station,
    stations:waitlist.stations,
    pathways:waitlist.pathways,
    confirmBy:waitlist.confirmBy,
    requestedKg:waitlist.requestedKg,
    minimumKg:waitlist.minimumKg,
    memo:waitlist.memo,
    status:entry.status,
    convertedKg:entry.convertedKg,
    remainingKg,
    shortfallKg,
    allocations:[...entry.allocations],
    history:entry.events.map(({at,by,kind,allocation,kg,reason})=>({at,by,kind,allocation,kg,reason}))
  };
}

export function waitlistBoard(state:State,user:Actor,station:string,month:string){
  permissions(user,['administrator','planner','reviewer','finance'],station);
  stationOf(state,station);
  const entries=[...state.waitlists.values()]
    .filter(entry=>entry.waitlist.station===station&&present(state.demands,entry.waitlist.demand).demand.month===month)
    .sort((a,b)=>a.sequence-b.sequence)
    .map(entry=>row(state,entry.waitlist.id));
  const open=entries.filter(x=>x.status==='open');
  const expired=entries.filter(x=>x.status==='expired');
  const converted=entries.filter(x=>x.status==='converted');
  return {
    station,month,
    counts:{open:open.length,converted:converted.length,expired:expired.length},
    totals:{
      requestedKg:sum(entries.map(x=>x.requestedKg),'候补待补量'),
      openKg:sum(open.map(x=>x.remainingKg),'在候补余量'),
      convertedKg:sum(entries.map(x=>x.convertedKg),'已转实占量'),
      expiredKg:sum(expired.map(x=>x.remainingKg),'到期未履行量'),
      estimatedOpenCents:sum(open.map(x=>product(x.remainingKg,
        present(state.agreements,present(state.demands,x.demand).demand.agreement).centsPerKilogram,'候补参考费用')),
      '候补潜在费用')
    },
    entries
  };
}

export function waitlistView(state:State,user:Actor,id:string){
  const entry=present(state.waitlists,id);
  const {demand}=present(state.demands,entry.waitlist.demand);
  const agreement=present(state.agreements,demand.agreement);
  permissions(user,['administrator','planner','reviewer','finance','client'],demand.station,agreement.customer);
  return {
    ...row(state,id),
    month:demand.month,
    raisedBy:entry.raisedBy,
    demandHeadroom:waitlistHeadroom(state,demand.id)
  };
}
