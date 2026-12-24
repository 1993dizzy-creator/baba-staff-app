// Real sessions: how the 2026-12-23 loop can end (one 55P03 from the next collection), and a genuine 40001.
import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeInventoryPostgres} from './helpers/inventory-native-postgres.mjs';
import {installAutoFixture,enableAuto,autoContext,observe,scope} from './helpers/tables-auto-normal-fixture.mjs';
import {tablesStaleRefusal} from '../lib/sales/table-read-diagnostics.ts';
const attempt=p=>p.then(value=>({value}),error=>({error}));

test('native PostgreSQL stale refusal versus collector locks and real serialization failure',
 {skip:!process.env.QA_POSTGRES_BIN&&'QA_POSTGRES_BIN not set',timeout:60000},async t=>{
 const runtime=await nativeInventoryPostgres({testContext:t});
 async function scenario(name,staleNoRetry,run){await t.test(name,async()=>{
  const db=new runtime.Database();await db.ready;const day=await installAutoFixture(db,{staleNoRetry}),activation=await enableAuto(db);
  const a=await runtime.connect(db.name),b=await runtime.connect(db.name);
  try{await run({db,a,b,day,activation});}finally{await a.query('rollback');await b.query('rollback');await a.end();await b.end();await db.close();}
 });}
 // Model of PostgREST 14 (not the real binary): repeat the same request while it reports 40001.
 async function gateway(client,args,onRetry){const codes=[];for(;;){const r=await attempt(observe(client,...args));codes.push(r.error?.code??'ok');if(r.error?.code!=='40001')return codes;await onRetry(codes.length);}}
 await scenario('before: the loop never succeeds and ends only when a collector lock causes 55P03',false,async({db,a,b,day,activation})=>{
  const old=await autoContext(db,day,activation);await b.query('update pos_sales_receipts set final_amount=120000');
  const codes=await gateway(a,[day,activation,old],async n=>{if(n===50){await b.query('begin');await b.query("select pg_advisory_xact_lock(hashtextextended('pos_open_orders:'||$1,0))",[scope]);}});
  assert.equal(codes.length,51);assert.ok(codes.slice(0,50).every(c=>c==='40001'));assert.equal(codes[50],'55P03');
 });
 await scenario('after: one refusal, locks released, collector proceeds and a fresh read is saved',true,async({db,a,b,day,activation})=>{
  const old=await autoContext(db,day,activation);await b.query('update pos_sales_receipts set final_amount=120000');
  assert.deepEqual(await gateway(a,[day,activation,old],()=>assert.fail('retried')),['PT409']);
  assert.equal((await b.query("select pg_try_advisory_lock(hashtextextended('pos_open_orders:'||$1,0)) ok",[scope])).rows[0].ok,true);
  await b.query('select pg_advisory_unlock_all()');
  assert.equal((await observe(a,day,activation)).saved,1);
 });
 await scenario('after: collector lock contention is still a single 55P03',true,async({db,a,b,day,activation})=>{
  const c=await autoContext(db,day,activation);await b.query('begin');await b.query('update pos_sales_receipts set total_amount=total_amount');
  assert.deepEqual(await gateway(a,[day,activation,c],()=>assert.fail('retried')),['55P03']);
 });
 await scenario('a genuine serialization failure keeps 40001 and is not a stale decision',true,async({db,a,b,day,activation})=>{
  const c=await autoContext(db,day,activation);await a.query('begin isolation level repeatable read');await a.query('select 1 from table_operations_private.auto_config');
  await b.query('update table_operations_private.auto_config set singleton=singleton');
  const {error}=await attempt(observe(a,day,activation,c));
  assert.equal(error?.code,'40001');assert.match(error.message,/could not serialize/);assert.equal(tablesStaleRefusal(error),false);
 });
});
