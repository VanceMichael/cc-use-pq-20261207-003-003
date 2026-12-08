import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {AddressInfo} from 'node:net';
import {once} from 'node:events';
import {Journal} from '../src/journal/storage.js';
import {service} from '../src/http/service.js';
import {directory} from '../src/http/auth.js';
import {actors,agreement,closeDate,firstDate,office,setup,station,request} from './helpers.js';
import {supplyBalance} from '../src/business/supply.js';
import {waitlistBoard,waitlistView} from '../src/report/waitlist-board.js';
import {settlementPreview} from '../src/business/settlement.js';
import {demandView} from '../src/report/accounts.js';
import {audit} from '../src/report/integrity.js';

const airAgreement={
  id:'contract-air',customer:'air',station:'east',
  validFrom:'2026-04-01',validThrough:'2026-06-30',pathways:['waste-oil'],
  purpose:'airline-program',maxKilograms:900,maxIntensity:250,centsPerKilogram:91
};

function lot(db:ReturnType<typeof office>,id:string,expectedKg:number){
  db.write('recv','instruct-batch',{id,station:'east',supplier:'vendor-'+id,supplierLot:'ext-'+id,
    pathway:'waste-oil',sourceRef:'采购单 '+id,expectedKg,month:'2026-04'});
}
function ticket(db:ReturnType<typeof office>,batch:string,id:string,day:string,acceptedKg:number){
  db.write('recv','record-intake',{id,batch,day,acceptedKg,heldKg:0,ticket:'磅单 '+id});
}
function publish(db:ReturnType<typeof office>,batch:string,acceptedKg:number){
  db.write('recv','file-certificate',{id:'cert-'+batch,batch,issuer:'cooperative',
    externalId:'approval-'+batch,serial:'serial-'+batch,acceptedKg,intensity:190,
    method:'demo-method',evidence:'证明 '+batch});
  db.write('review','check-certificate',{certificate:'cert-'+batch,outcome:'approve',note:'按磅单核对实到证据'});
  db.write('recv','release-batch',{batch});
}
function waitlistBody(id:string,demand:string,overrides:Record<string,unknown>={}){
  return {id,demand,stations:['east'],pathways:['waste-oil'],confirmBy:'2026-04-25',
    requestedKg:400,minimumKg:300,memo:'等合作站分批到货',...overrides};
}

test('两份候补等待同批两次到货：先到期者结束，后来客户取得余额且财务只见实发事实',()=>{
  const db=office();
  try {
    setup(db);
    db.write('admin','add-agreement',airAgreement);
    lot(db,'arrival-1',1000);
    lot(db,'arrival-2',1000);
    ticket(db,'arrival-1','t1','2026-04-12',350);
    ticket(db,'arrival-2','t2','2026-04-19',250);
    db.write('buyer','place-demand',{...request,id:'need-cargo',kg:400});
    db.write('air','place-demand',{...request,id:'need-air',agreement:'contract-air',kg:400});
    db.timezone('2026-04-15T08:00:00.000Z');
    db.write('buyer','accept-waitlist',waitlistBody('wl-cargo','need-cargo',{confirmBy:'2026-04-18'}));
    db.write('air','accept-waitlist',waitlistBody('wl-air','need-air'));
    db.timezone(firstDate);
    const board=db.journal.read(state=>waitlistBoard(state,actors.planner,'east','2026-04'));
    assert.deepEqual(board.entries.map(x=>[x.id,x.sequence,x.shortfallKg]),
      [['wl-cargo',1,300],['wl-air',2,300]]);
    assert.equal(board.totals.openKg,800);
    publish(db,'arrival-1',350);
    let processed=db.write('planner','process-arrivals',{station:'east'});
    assert.deepEqual(processed.eventTypes,
      ['waitlist-retained','allocation-reserved','waitlist-converted']);
    assert.equal(db.journal.read(state=>waitlistView(state,actors.buyer,'wl-cargo')).history.at(-1)?.reason,
      '已过最晚确认日 2026-04-18，等待期限处理');
    assert.equal(db.journal.read(state=>supplyBalance(state,'arrival-1')).reservedKg,350);
    db.write('planner','expire-waitlist',{waitlist:'wl-cargo'});
    const air=db.journal.read(state=>waitlistView(state,actors.air,'wl-air'));
    assert.equal(air.status,'open');
    assert.equal(air.convertedKg,350);
    assert.equal(air.remainingKg,50);
    assert.deepEqual(air.allocations,['wl-wl-air-1']);
    const firstBalance=db.journal.read(state=>supplyBalance(state,'arrival-1'));
    assert.deepEqual([firstBalance.releasedKg,firstBalance.reservedKg,firstBalance.freeKg],[350,350,0]);
    publish(db,'arrival-2',250);
    processed=db.write('planner','process-arrivals',{station:'east'});
    assert.deepEqual(processed.eventTypes,['allocation-reserved','waitlist-converted']);
    const airAfter=db.journal.read(state=>waitlistView(state,actors.air,'wl-air'));
    assert.equal(airAfter.status,'converted');
    assert.equal(airAfter.convertedKg,400);
    assert.deepEqual(airAfter.allocations,['wl-wl-air-1','wl-wl-air-2']);
    const secondBalance=db.journal.read(state=>supplyBalance(state,'arrival-2'));
    assert.deepEqual([secondBalance.reservedKg,secondBalance.freeKg],[50,200]);
    const expired=db.journal.read(state=>waitlistView(state,actors.buyer,'wl-cargo'));
    assert.equal(expired.status,'expired');
    assert.equal(expired.convertedKg,0);
    const preview=db.journal.read(state=>settlementPreview(state,'east','2026-04'));
    assert.equal(preview.totalKg,0);
    assert.equal(preview.totalCents,0);
    const row=preview.unfulfilledWaitlists.find(x=>x.id==='wl-cargo')!;
    assert.deepEqual([row.status,row.outstandingKg,row.convertedKg],['expired',400,0]);
    assert.ok((row.lastReason??'').includes('释放预留余量'));
    db.timezone(closeDate);
    db.write('review','issue-claim',{id:'claim-air-1',allocation:'wl-wl-air-1'});
    db.write('review','issue-claim',{id:'claim-air-2',allocation:'wl-wl-air-2'});
    const ready=db.journal.read(state=>settlementPreview(state,'east','2026-04'));
    assert.deepEqual(ready.unfulfilledWaitlists.map(x=>x.id),['wl-cargo']);
    assert.equal(ready.totalKg,400);
    assert.equal(ready.totalCents,400*91);
    const draft=ready.proof;
    db.write('finance','issue-statement',{id:'apr',station:'east',month:'2026-04',proof:draft});
    const report=db.journal.read(state=>audit(state,actors.finance,'east','2026-04'));
    assert.equal(report.balanced,true);
    assert.deepEqual(report.errors,[]);
  } finally {db.journal.close();}
});

test('一批签收补足前一申请后，余量按办理顺序给后面的候补；不足最低量只保留候补',()=>{
  const db=office();
  try {
    setup(db);
    db.write('admin','add-agreement',airAgreement);
    lot(db,'b1',1000);
    lot(db,'b2',1000);
    lot(db,'b3',1000);
    ticket(db,'b1','t1','2026-04-12',350);
    db.write('buyer','place-demand',{...request,id:'need-cargo',kg:400});
    db.write('air','place-demand',{...request,id:'need-air',agreement:'contract-air',kg:400});
    db.write('buyer','accept-waitlist',waitlistBody('wl-cargo','need-cargo',{minimumKg:300}));
    db.write('air','accept-waitlist',waitlistBody('wl-air','need-air',{minimumKg:300}));
    publish(db,'b1',350);
    db.write('planner','process-arrivals',{station:'east'});
    const cargo=db.journal.read(state=>waitlistView(state,actors.buyer,'wl-cargo'));
    assert.equal(cargo.status,'open');
    assert.equal(cargo.convertedKg,350);
    assert.deepEqual(cargo.allocations,['wl-wl-cargo-1']);
    const air=db.journal.read(state=>waitlistView(state,actors.air,'wl-air'));
    assert.equal(air.status,'open');
    assert.equal(air.convertedKg,0);
    const retain=air.history.at(-1)!;
    assert.equal(retain.kind,'retained');
    assert.ok(retain.reason.includes('没有已审核通过'));
    assert.equal(db.journal.read(state=>supplyBalance(state,'b1')).freeKg,0);
    ticket(db,'b2','t2','2026-04-16',200);
    publish(db,'b2',200);
    db.write('planner','process-arrivals',{station:'east'});
    const cargoAfter=db.journal.read(state=>waitlistView(state,actors.buyer,'wl-cargo'));
    assert.equal(cargoAfter.convertedKg,400);
    assert.deepEqual(cargoAfter.allocations,['wl-wl-cargo-1','wl-wl-cargo-2']);
    const airAfter=db.journal.read(state=>waitlistView(state,actors.air,'wl-air'));
    assert.equal(airAfter.status,'open');
    assert.equal(airAfter.convertedKg,0);
    const short=airAfter.history.at(-1)!;
    assert.equal(short.kind,'retained');
    assert.ok(short.reason.includes('累计 150 千克仍低于最少实发量 300'));
    assert.throws(()=>db.write('review','issue-claim',{id:'ghost',allocation:'wl-wl-air-1'}),/找不到/);
    assert.equal(db.journal.read(state=>supplyBalance(state,'b1')).freeKg,0);
    const b2Kept=db.journal.read(state=>supplyBalance(state,'b2'));
    assert.equal(b2Kept.reservedKg,50);
    assert.equal(b2Kept.claimedKg,0);
    assert.equal(b2Kept.freeKg,150);
    ticket(db,'b3','t3','2026-04-17',250);
    publish(db,'b3',250);
    db.write('planner','process-arrivals',{station:'east'});
    const airDone=db.journal.read(state=>waitlistView(state,actors.air,'wl-air'));
    assert.equal(airDone.status,'converted');
    assert.equal(airDone.convertedKg,400);
    assert.deepEqual(airDone.allocations,['wl-wl-air-1']);
    assert.equal(db.journal.read(state=>supplyBalance(state,'b2')).freeKg,0);
    assert.equal(db.journal.read(state=>supplyBalance(state,'b3')).freeKg,0);
    const demand=db.journal.read(state=>demandView(state,actors.buyer,'need-cargo'));
    assert.equal(demand.waitlistHeadroom.waitingKg,0);
    assert.equal(demand.waitlists.find(x=>x.id==='wl-cargo')?.status,'converted');
    db.timezone(closeDate);
    const preview=db.journal.read(state=>settlementPreview(state,'east','2026-04'));
    assert.deepEqual(preview.pending.sort(),['wl-wl-air-1','wl-wl-cargo-1','wl-wl-cargo-2']);
    assert.deepEqual(preview.openWaitlists,[]);
    db.write('review','issue-claim',{id:'claim-cargo-1',allocation:'wl-wl-cargo-1'});
    db.write('review','issue-claim',{id:'claim-cargo-2',allocation:'wl-wl-cargo-2'});
    db.write('review','issue-claim',{id:'claim-air-1',allocation:'wl-wl-air-1'});
    const blocked=db.journal.read(state=>settlementPreview(state,'east','2026-04'));
    assert.deepEqual(blocked.pending,[]);
    assert.deepEqual(blocked.unfulfilledWaitlists,[]);
    db.write('finance','issue-statement',
      {id:'apr',station:'east',month:'2026-04',proof:blocked.proof});
    assert.equal(blocked.totalKg,800);
  } finally {db.journal.close();}
});

test('未到期候补阻止关账；部分转实占后到期，剩余量列明而实占沿用待办核对',()=>{
  const db=office();
  try {
    setup(db);
    lot(db,'b1',1000);
    ticket(db,'b1','t1','2026-04-12',350);
    publish(db,'b1',350);
    db.write('buyer','place-demand',{...request,id:'need-cargo',kg:400});
    db.write('buyer','accept-waitlist',waitlistBody('wl-cargo','need-cargo',{confirmBy:'2026-04-25'}));
    db.write('planner','process-arrivals',{station:'east'});
    const partial=db.journal.read(state=>waitlistView(state,actors.buyer,'wl-cargo'));
    assert.equal(partial.status,'open');
    assert.equal(partial.convertedKg,350);
    db.timezone(closeDate);
    const blocked=db.journal.read(state=>settlementPreview(state,'east','2026-04'));
    assert.deepEqual(blocked.openWaitlists,['wl-cargo']);
    assert.throws(()=>db.write('finance','issue-statement',
      {id:'apr',station:'east',month:'2026-04',proof:blocked.proof}),/到期待处理/);
    db.write('planner','expire-waitlist',{waitlist:'wl-cargo'});
    const listed=db.journal.read(state=>settlementPreview(state,'east','2026-04'));
    assert.deepEqual(listed.openWaitlists,[]);
    const row=listed.unfulfilledWaitlists.find(x=>x.id==='wl-cargo')!;
    assert.deepEqual([row.status,row.convertedKg,row.outstandingKg],['expired',350,50]);
    assert.deepEqual(listed.pending,['wl-wl-cargo-1']);
    db.write('review','issue-claim',{id:'claim-cargo',allocation:'wl-wl-cargo-1'});
    const claimed=db.journal.read(state=>settlementPreview(state,'east','2026-04'));
    assert.deepEqual(claimed.pending,[]);
    assert.equal(claimed.totalKg,350);
    assert.equal(claimed.totalCents,350*87);
    db.write('finance','issue-statement',
      {id:'apr',station:'east',month:'2026-04',proof:claimed.proof});
    const report=db.journal.read(state=>audit(state,actors.finance,'east','2026-04'));
    assert.equal(report.balanced,true);
    assert.deepEqual(report.errors,[]);
  } finally {db.journal.close();}
});

test('期限处理逐份或按月批量结束候补并释放为它预留的可用量',()=>{
  const db=office();
  try {
    setup(db);
    db.write('admin','add-agreement',airAgreement);
    lot(db,'b1',1000);
    ticket(db,'b1','t1','2026-04-12',100);
    db.write('buyer','place-demand',{...request,id:'need-cargo',kg:400});
    db.write('air','place-demand',{...request,id:'need-air',agreement:'contract-air',kg:400});
    db.timezone('2026-04-15T08:00:00.000Z');
    db.write('buyer','accept-waitlist',waitlistBody('wl-cargo','need-cargo',{confirmBy:'2026-04-18'}));
    db.write('air','accept-waitlist',waitlistBody('wl-air','need-air',{confirmBy:'2026-04-19'}));
    publish(db,'b1',100);
    db.timezone('2026-04-20T08:00:00.000Z');
    assert.throws(()=>db.write('planner','expire-waitlist',{}),/填写有效编号|缺少字段/);
    const bulk=db.write('planner','expire-waitlist',{station:'east'});
    assert.deepEqual(bulk.eventTypes,['waitlist-expired','waitlist-expired']);
    assert.equal(db.journal.read(state=>supplyBalance(state,'b1')).freeKg,100);
    assert.throws(()=>db.write('planner','expire-waitlist',{waitlist:'wl-cargo'}),/已结束/);
    const board=db.journal.read(state=>waitlistBoard(state,actors.finance,'east','2026-04'));
    assert.equal(board.counts.expired,2);
    assert.equal(board.totals.expiredKg,800);
    assert.equal(board.totals.convertedKg,0);
    db.timezone(closeDate);
    const preview=db.journal.read(state=>settlementPreview(state,'east','2026-04'));
    assert.deepEqual(preview.openWaitlists,[]);
    assert.deepEqual(preview.unfulfilledWaitlists.map(x=>x.id).sort(),['wl-air','wl-cargo']);
  } finally {db.journal.close();}
});

test('候补受理守住协议余量、来源范围、站点与期限，办理顺序保护先前实占',()=>{
  const db=office();
  try {
    setup(db);
    db.write('admin','add-agreement',airAgreement);
    lot(db,'b1',1000);
    ticket(db,'b1','t1','2026-04-12',400);
    publish(db,'b1',400);
    db.write('buyer','place-demand',{...request,id:'need-cargo',kg:400});
    db.write('air','place-demand',{...request,id:'need-air',agreement:'contract-air',kg:400});
    db.write('buyer','accept-waitlist',waitlistBody('wl-cargo','need-cargo'));
    assert.throws(()=>db.write('air','accept-waitlist',waitlistBody('wl-x','need-cargo')),/不可见/);
    assert.throws(()=>db.write('buyer','accept-waitlist',
      waitlistBody('wl-bad','need-cargo',{pathways:['residue']})),/来源范围/);
    assert.throws(()=>db.write('buyer','accept-waitlist',
      waitlistBody('wl-bad','need-cargo',{stations:['east','east']})),/明细重复/);
    assert.throws(()=>db.write('buyer','accept-waitlist',
      waitlistBody('wl-bad','need-cargo',{stations:[]})),/明细数量/);
    assert.throws(()=>db.write('buyer','accept-waitlist',
      waitlistBody('wl-bad','need-cargo',{confirmBy:'2026-04-19'})),/最晚确认日/);
    assert.throws(()=>db.write('buyer','accept-waitlist',
      waitlistBody('wl-bad','need-cargo',{requestedKg:401})),/尚未承诺/);
    assert.throws(()=>db.write('buyer','accept-waitlist',
      waitlistBody('wl-bad','need-cargo',{minimumKg:401})),/最少实发量/);
    assert.throws(()=>db.write('foreign','process-arrivals',{station:'east'}),/不能办理/);
    db.write('air','accept-waitlist',waitlistBody('wl-air','need-air'));
    db.write('planner','process-arrivals',{station:'east'});
    assert.equal(db.journal.read(state=>waitlistView(state,actors.buyer,'wl-cargo')).status,'converted');
    assert.equal(db.journal.read(state=>supplyBalance(state,'b1')).freeKg,0);
    const airOpen=db.journal.read(state=>waitlistView(state,actors.air,'wl-air'));
    assert.equal(airOpen.status,'open');
    assert.ok(airOpen.history.at(-1)?.reason.includes('没有已审核通过'));
    assert.throws(()=>db.write('planner','reserve-allocation',
      {id:'manual',demand:'need-air',items:[{batch:'b1',kg:10}]}),/可用量不足/);
  } finally {db.journal.close();}
});

test('候补服务接口经 HTTP 提供，权限与财务口径端到端一致',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'saf-waitlist-'));
  const file=join(dir,'office.sqlite');
  const users=directory(JSON.parse(readFileSync('fixtures/operators.json','utf8')));
  let today='2026-04-15T08:00:00.000Z';
  const journal=new Journal(file,()=>today);
  const server=service(journal,users);
  let next=0;
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const tokens=Object.fromEntries(
    JSON.parse(readFileSync('fixtures/operators.json','utf8')).accounts
      .map((row:{actor:{id:string};token:string})=>[row.actor.id,row.token]));
  async function send(identity:string,name:string,body:unknown,status=201){
    const res=await fetch(origin+'/v1/commands',{method:'POST',
      headers:{authorization:'Bearer '+tokens[identity],'content-type':'application/json',
        'idempotency-key':'k'+(++next)},body:JSON.stringify({name,body})});
    const data=await res.json();
    assert.equal(res.status,status,JSON.stringify(data));
    return data as Record<string,any>;
  }
  async function get(path:string,identity:string,status=200){
    const res=await fetch(origin+path,{headers:{authorization:'Bearer '+tokens[identity]}});
    const data=await res.json();
    assert.equal(res.status,status,JSON.stringify(data));
    return data as Record<string,any>;
  }
  try {
    await send('admin','add-station',station);
    await send('admin','add-agreement',agreement);
    await send('admin','add-agreement',airAgreement);
    await send('recv','instruct-batch',{id:'arrival-1',station:'east',supplier:'vendor-shared',
      supplierLot:'ext-arrival-1',pathway:'waste-oil',sourceRef:'采购单 arrival-1',expectedKg:1000,month:'2026-04'});
    await send('recv','instruct-batch',{id:'arrival-2',station:'east',supplier:'vendor-shared',
      supplierLot:'ext-arrival-2',pathway:'waste-oil',sourceRef:'采购单 arrival-2',expectedKg:1000,month:'2026-04'});
    await send('recv','record-intake',{id:'t1',batch:'arrival-1',day:'2026-04-12',acceptedKg:350,heldKg:0,ticket:'磅单 t1'});
    await send('buyer','place-demand',{...request,id:'need-cargo',kg:400});
    await send('air','place-demand',{...request,id:'need-air',agreement:'contract-air',kg:400});
    await send('buyer','accept-waitlist',waitlistBody('wl-cargo','need-cargo',{confirmBy:'2026-04-18'}));
    await send('air','accept-waitlist',waitlistBody('wl-air','need-air'));
    today=firstDate;
    let board=await get('/v1/waitlist-board/east?month=2026-04','planner');
    assert.equal(board.data.totals.openKg,800);
    await get('/v1/waitlists/wl-air','buyer',403);
    const airView=await get('/v1/waitlists/wl-air','air');
    assert.equal(airView.data.customer,'air');
    await send('recv','file-certificate',{id:'cert-arrival-1',batch:'arrival-1',issuer:'cooperative',
      externalId:'approval-arrival-1',serial:'serial-arrival-1',acceptedKg:350,intensity:190,
      method:'demo-method',evidence:'证明 arrival-1'});
    await send('review','check-certificate',{certificate:'cert-arrival-1',outcome:'approve',note:'核对实到'});
    await send('recv','release-batch',{batch:'arrival-1'});
    await send('planner','process-arrivals',{station:'east'});
    await send('planner','expire-waitlist',{waitlist:'wl-cargo'});
    await send('recv','record-intake',{id:'t2',batch:'arrival-2',day:'2026-04-19',acceptedKg:250,heldKg:0,ticket:'磅单 t2'});
    await send('recv','file-certificate',{id:'cert-arrival-2',batch:'arrival-2',issuer:'cooperative',
      externalId:'approval-arrival-2',serial:'serial-arrival-2',acceptedKg:250,intensity:190,
      method:'demo-method',evidence:'证明 arrival-2'});
    await send('review','check-certificate',{certificate:'cert-arrival-2',outcome:'approve',note:'核对二次实到'});
    await send('recv','release-batch',{batch:'arrival-2'});
    await send('planner','process-arrivals',{station:'east'});
    board=await get('/v1/waitlist-board/east?month=2026-04','finance');
    assert.equal(board.data.entries.find((x:any)=>x.id==='wl-air').convertedKg,400);
    assert.equal(board.data.entries.find((x:any)=>x.id==='wl-cargo').status,'expired');
    const preview=await get('/v1/settlement-preview/east?month=2026-04','finance');
    assert.equal(preview.data.totalCents,0);
    assert.equal(preview.data.unfulfilledWaitlists[0].id,'wl-cargo');
    const demand=await get('/v1/demands/need-air','air');
    assert.equal(demand.data.waitlists[0].id,'wl-air');
    journal.close();
  } finally {
    server.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
