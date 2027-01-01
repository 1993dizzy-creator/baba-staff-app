import test from 'node:test';
import assert from 'node:assert/strict';
import {cleaningServiceFixture} from './helpers/tables-cleaning-service-fixture.mjs';
import {loadTs} from './helpers/sales-auth-harness.mjs';
import {addOrder,tableId} from './helpers/tables-cleaning-fixture.mjs';
import {autoContext} from './helpers/tables-auto-normal-fixture.mjs';
import * as autoNormal from '../lib/sales/table-auto-normal.ts';
import {applyPaymentObservations} from '../lib/sales/table-auto-normal.ts';
import {overview,now} from './helpers/table-overview-fixture.mjs';
import {babaTableCatalog} from '../lib/sales/baba-table-catalog.ts';

test('real SQL-backed observer and overview/detail/manual cleaning priorities',async t=>{
 const env=['BABA_TABLE_CLEANING_ENABLED','POS_OPEN_ORDERS_READ_ENABLED','BABA_TABLE_AUTO_NORMAL_ENABLED','BABA_TABLE_AUTO_NORMAL_ACTIVATION'],saved=env.map(n=>process.env[n]);
 const f=await cleaningServiceFixture({auto:true});
 process.env.BABA_TABLE_CLEANING_ENABLED='true';process.env.POS_OPEN_ORDERS_READ_ENABLED='true';
 process.env.BABA_TABLE_AUTO_NORMAL_ENABLED='true';process.env.BABA_TABLE_AUTO_NORMAL_ACTIVATION=f.activation;
 const worker=loadTs('lib/sales/table-payment-observer-server.ts',{'server-only':{},'@/lib/supabase/server':{supabaseServer:f.adapter},
  './table-auto-normal':autoNormal,'./table-cleaning-server':f.service});
 const current=async()=> (await f.service.readCleaningState()).overview.tables.find(t=>t.id===tableId);
 try{
 await t.test('GET and detail do not insert; worker observes after policy succeeds; button stays enabled',async()=>{
  assert.equal((await current()).state,'paid');assert.equal((await f.getDetail()).cleaning.enabled,true);
  assert.equal((await f.db.query('select count(*)::int n from table_operations_private.payment_observations')).rows[0].n,0);
  await worker.observeVerifiedPayments();const tile=await current();assert.equal(tile.state,'paid');assert.ok(tile.paymentObservation);
  assert.equal((await f.getDetail()).timer.enabled,true);
  assert.equal((await f.getDetail()).cleaning.enabled,true);
 });
 await t.test('automatic expiry hides action, keeps history, never fabricates manual record',async()=>{
  await f.db.exec("update table_operations_private.payment_observations set first_verified_at=clock_timestamp()-interval '30 minutes'");
  assert.equal((await current()).state,'idle');const detail=await f.getDetail();assert.equal(detail.cleaning.enabled,false);
  assert.equal(detail.timer.expired,true);
  assert.equal(detail.latest.id,100);assert.equal(detail.current.length,1);
  assert.equal((await f.db.query('select count(*)::int n from table_operations_private.cleaning_events')).rows[0].n,0);
 });
 await t.test('automatic OFF restores ordinary paid display; manual feature still saves immediately',async()=>{
  process.env.BABA_TABLE_AUTO_NORMAL_ENABLED='false';const detail=await f.getDetail();assert.equal(detail.cleaning.enabled,true);
  await f.service.confirmTableCleaning(tableId,1,{requestId:'00000000-0000-4000-8000-000000000001',...detail.cleaning.token});
  assert.equal((await current()).state,'idle');process.env.BABA_TABLE_AUTO_NORMAL_ENABLED='true';assert.equal((await current()).state,'idle');
 });
 await t.test('automatic works with manual app switch OFF; stale activation falls back safely',async()=>{
  process.env.BABA_TABLE_CLEANING_ENABLED='false';assert.equal((await current()).state,'idle');
  await assert.rejects(()=>f.service.confirmTableCleaning(tableId,1,{}),/DISABLED/);
  process.env.BABA_TABLE_CLEANING_ENABLED='true';const old=process.env.BABA_TABLE_AUTO_NORMAL_ACTIVATION;
  process.env.BABA_TABLE_AUTO_NORMAL_ACTIVATION='00000000-0000-4000-8000-000000000001';assert.equal((await current()).state,'idle');
  process.env.BABA_TABLE_AUTO_NORMAL_ACTIVATION=old;
 });
 await t.test('new valid open order takes precedence over expired timer and manual cleaning',async()=>{
  await addOrder(f.db,f.day);assert.equal((await current()).state,'occupied');assert.equal((await f.getDetail()).cleaning.enabled,false);
  await worker.observeVerifiedPayments();assert.deepEqual((await autoContext(f.db,f.day,f.activation)).observations,{});
 });
 }finally{await f.db.close();env.forEach((n,i)=>saved[i]===undefined?delete process.env[n]:process.env[n]=saved[i]);}
});

test('observer rejects full-policy unknown/merge conflict and catches DB failure independently',async()=>{
 const saved=process.env.BABA_TABLE_AUTO_NORMAL_ENABLED;process.env.BABA_TABLE_AUTO_NORMAL_ENABLED='true';
 let called=0,logs=0;const oldLog=console.error;console.error=()=>logs++;
 try{
  const worker=loadTs('lib/sales/table-payment-observer-server.ts',{'server-only':{},'./table-auto-normal':{autoNormalActivation:()=> 'key'},
   './table-cleaning-server':{savedEvidence:(state,id)=>state.evidence.get(id)??[],readCleaningState:async()=>{throw Error('private secret must not escape');}},
   '@/lib/supabase/server':{supabaseServer:{rpc(){called++;}}}});
  await worker.observeVerifiedPayments();assert.equal(called,0);assert.equal(logs,1);
 }finally{console.error=oldLog;if(saved===undefined)delete process.env.BABA_TABLE_AUTO_NORMAL_ENABLED;else process.env.BABA_TABLE_AUTO_NORMAL_ENABLED=saved;}
});

test('observer skips the observe RPC only when the same context proves every candidate stored',async()=>{
 const env=['POS_OPEN_ORDERS_READ_ENABLED','BABA_TABLE_AUTO_NORMAL_ENABLED','BABA_TABLE_AUTO_NORMAL_ACTIVATION'],saved=env.map(n=>process.env[n]);
 const f=await cleaningServiceFixture({auto:true});const batches=[];
 process.env.POS_OPEN_ORDERS_READ_ENABLED='true';process.env.BABA_TABLE_AUTO_NORMAL_ENABLED='true';process.env.BABA_TABLE_AUTO_NORMAL_ACTIVATION=f.activation;
 const adapter={rpc(name,args){if(name==='tables_observe_payments_v2')batches.push(args.p_tables);return f.adapter.rpc(name,args);}};
 const worker=loadTs('lib/sales/table-payment-observer-server.ts',{'server-only':{},'@/lib/supabase/server':{supabaseServer:adapter},
  './table-auto-normal':autoNormal,'./table-cleaning-server':f.service});
 const rows=async()=>(await f.db.query('select id,table_id::text,receipt_id,first_verified_at from table_operations_private.payment_observations order by id')).rows;
 try{
  await worker.observeVerifiedPayments();assert.equal(batches.length,1);const first=await rows();assert.equal(first.length,1);
  for(let i=0;i<3;i++)await worker.observeVerifiedPayments();
  assert.equal(batches.length,1);assert.deepEqual(await rows(),first);
  // Expired stored evidence is still proof: no RPC, automatic normal display unchanged.
  await f.db.exec("update table_operations_private.payment_observations set first_verified_at=clock_timestamp()-interval '1801 seconds'");
  await worker.observeVerifiedPayments();assert.equal(batches.length,1);
  assert.equal((await f.service.readCleaningState()).overview.tables.find(t=>t.id===tableId).state,'idle');
  // A second paid table makes a mixed batch: the whole unchanged batch goes to the RPC.
  const other=babaTableCatalog().tables.find(t=>t.name==='BAR5');
  await f.db.query(`insert into pos_sales_receipts(id,source,branch_id,business_date,payment_status,is_canceled,total_amount,final_amount,ref_date,ref_no,raw_json)
   select 200,source,branch_id,business_date,3,false,100000,100000,clock_timestamp()-interval '30 seconds','200','{"OrderId":"second","TableName":"BAR5"}' from pos_sales_receipts where id=100`);
  await worker.observeVerifiedPayments();assert.equal(batches.length,2);
  assert.deepEqual(batches[1].map(t=>t.tableId).sort(),[tableId,other.id].sort());assert.equal((await rows()).length,2);
  await worker.observeVerifiedPayments();assert.equal(batches.length,2);
  // Evidence invalidation rotates autoKey: the context no longer proves it, so the RPC runs.
  await f.db.exec('update pos_sales_receipts set final_amount=200000 where id=100;update pos_sales_receipts set final_amount=100000 where id=100');
  await worker.observeVerifiedPayments();assert.equal(batches.length,3);assert.equal((await rows()).length,3);
 }finally{await f.db.close();env.forEach((n,i)=>saved[i]===undefined?delete process.env[n]:process.env[n]=saved[i]);}
});

test('observer sends the full batch on any missing, mismatched or malformed stored observation',async()=>{
 const saved=process.env.BABA_TABLE_AUTO_NORMAL_ENABLED;process.env.BABA_TABLE_AUTO_NORMAL_ENABLED='true';
 const a='00000000-0000-4000-8000-00000000000a',b='00000000-0000-4000-8000-00000000000b',serverNow='2026-12-17T12:00:00.123456+00:00';
 const ok=(receiptId,start='2026-12-17T11:50:00.654321+00:00',end='2026-12-17T12:20:00.654321+00:00',expired=false)=>({receiptId,firstVerifiedAt:start,expiresAt:end,expired});
 const state=(observations,now=serverNow)=>({scope:'s',day:'2026-12-17',guarded:true,pending:new Set(),evidence:new Map([[a,[{receiptId:1,evidence:'hash'}]]]),base:{snapshotStatus:'ok',tables:[{id:a,state:'paid'},{id:b,state:'paid'},{id:'c',state:'idle'}]},
  context:{serverNow:now,snapshot:{},receipts:[],observations,keys:{[a]:{receiptId:1,autoKey:'ka'},[b]:{receiptId:2,autoKey:'kb'},c:{receiptId:3,autoKey:'kc'}}}});
 const cases={
  allStored:[{[a]:ok(1),[b]:ok(2)},false],
  expiredStored:[{[a]:ok(1,'2026-12-17T11:00:00Z','2026-12-17T11:30:00Z',true),[b]:ok(2)},false],
  oneNew:[{[a]:ok(1)},true],
  receiptMismatch:[{[a]:ok(1),[b]:ok(9)},true],
  receiptString:[{[a]:ok(1),[b]:ok('2')},true],
  fifteenMinutes:[{[a]:ok(1),[b]:ok(2,'2026-12-17T11:50:00Z','2026-12-17T12:05:00Z')},false],
  fifteenExpired:[{[a]:ok(1),[b]:ok(2,'2026-12-17T11:45:00Z','2026-12-17T12:00:00Z',true)},false],
  unknownWindow:[{[a]:ok(1),[b]:ok(2,'2026-12-17T11:50:00Z','2026-12-17T12:19:00Z')},true],
  futureStart:[{[a]:ok(1),[b]:ok(2,'2026-12-17T12:01:00Z','2026-12-17T12:31:00Z')},true],
  expiredFlagWrong:[{[a]:ok(1),[b]:ok(2,'2026-12-17T11:00:00Z','2026-12-17T11:30:00Z',false)},true],
  badDate:[{[a]:ok(1),[b]:ok(2,'not-a-date','not-a-date')},true],
  missingFlag:[{[a]:ok(1),[b]:{receiptId:2,firstVerifiedAt:'2026-12-17T11:50:00Z',expiresAt:'2026-12-17T12:20:00Z'}},true],
  nullEntry:[{[a]:ok(1),[b]:null},true],
  inherited:[Object.assign(Object.create({[b]:ok(2)}),{[a]:ok(1)}),true],
 };
 try{
  for(const [name,[observations,expectCall]] of Object.entries(cases)){
   const calls=[];
   const worker=loadTs('lib/sales/table-payment-observer-server.ts',{'server-only':{},'./table-auto-normal':{autoNormalActivation:()=> 'key',observationWindow:autoNormal.observationWindow},
    './table-cleaning-server':{savedEvidence:(state,id)=>state.evidence.get(id)??[],readCleaningState:async()=>state(observations)},
    '@/lib/supabase/server':{supabaseServer:{rpc(n,args){calls.push(args);return {abortSignal:async()=>({data:{saved:0},error:null})};}}}});
   await worker.observeVerifiedPayments();
   assert.equal(calls.length,expectCall?1:0,name);
   if(expectCall)assert.deepEqual(calls[0].p_tables,[{tableId:a,receiptId:1,autoKey:'ka',evidence:[{receiptId:1,evidence:'hash'}]},{tableId:b,receiptId:2,autoKey:'kb',evidence:[]}],name);
  }
  const calls=[];const worker=loadTs('lib/sales/table-payment-observer-server.ts',{'server-only':{},'./table-auto-normal':{autoNormalActivation:()=> 'key'},
   './table-cleaning-server':{savedEvidence:(state,id)=>state.evidence.get(id)??[],readCleaningState:async()=>state({[a]:ok(1),[b]:ok(2)},null)},
   '@/lib/supabase/server':{supabaseServer:{rpc(n,args){calls.push(args);return {abortSignal:async()=>({data:{saved:0},error:null})};}}}});
  await worker.observeVerifiedPayments();assert.equal(calls.length,1,'missing serverNow');
 }finally{if(saved===undefined)delete process.env.BABA_TABLE_AUTO_NORMAL_ENABLED;else process.env.BABA_TABLE_AUTO_NORMAL_ENABLED=saved;}
});

test('expired timer cannot override occupied/unknown; missing DB proof and canceled observed receipt stay unknown',()=>{
 const base=overview({catalog:babaTableCatalog(),orders:[]}),table=base.tables.find(t=>t.id===tableId);
 const o={receiptId:100,firstVerifiedAt:new Date(now.getTime()-1800000).toISOString(),expiresAt:now.toISOString(),expired:true};
 for(const state of ['occupied','unknown','paid','idle']){
  const view=structuredClone(base);view.tables.find(t=>t.id===tableId).state=state;
  applyPaymentObservations(view,{[tableId]:o},{[tableId]:{receiptId:100}});
  assert.equal(view.tables.find(t=>t.id===tableId).state,state==='paid'?'idle':state);
 }
 table.state='paid';applyPaymentObservations(base,{[tableId]:o},{});assert.equal(table.state,'unknown');
 table.state='idle';applyPaymentObservations(base,{}, {},[tableId]);assert.equal(table.state,'unknown');
 assert.equal(base.summary.paid,null);
});
