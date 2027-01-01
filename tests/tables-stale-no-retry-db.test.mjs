// BABA-TABLE-AUTO-NORMAL-FIX: 2026-12-23 21:02-21:07 ICT, one stale observe call became 292 transactions.
import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {STALE_NO_RETRY,installAutoFixture,enableAuto,autoContext,observe,tableId} from './helpers/tables-auto-normal-fixture.mjs';
import {context,confirm} from './helpers/tables-cleaning-fixture.mjs';
import {cleaningServiceFixture} from './helpers/tables-cleaning-service-fixture.mjs';
import {loadTs} from './helpers/sales-auth-harness.mjs';
import * as autoNormal from '../lib/sales/table-auto-normal.ts';
import {tablesStaleRefusal} from '../lib/sales/table-read-diagnostics.ts';
import {BABA_TABLES} from '../lib/sales/baba-table-catalog.ts';

const CHANGED=['auto_context_v1','confirm_v1','context_v1','observe_payments_v1'];
const functions=async db=>Object.fromEntries((await db.query(`select n.nspname||'.'||p.proname name,pg_get_functiondef(p.oid) def,p.proowner::text owner,p.proacl::text acl
 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in('public','table_operations_private','pos_open_orders_private') and p.prokind='f'`)).rows.map(r=>[r.name,r]));
const count=async db=>(await db.query('select count(*)::int n from table_operations_private.payment_observations')).rows[0].n;
const code=expected=>error=>{assert.equal(error.code,expected);return true;};

test('migration replaces only the SQLSTATE in four functions, keeps owner/ACL and refuses other sources',async()=>{
 const db=new PGlite();await installAutoFixture(db,{staleNoRetry:false});
 try{
  const before=await functions(db);await db.exec(STALE_NO_RETRY);const after=await functions(db);
  assert.deepEqual(Object.keys(after).sort(),Object.keys(before).sort());
  for(const [name,row] of Object.entries(before)){
   const changed=name.startsWith('table_operations_private.')&&CHANGED.includes(name.split('.')[1]);
   assert.equal(row.def.includes("errcode='40001'"),changed,name);
   assert.deepEqual(after[name],changed?{...row,def:row.def.replaceAll("errcode='40001'","errcode='PT409'")}:row,name);
  }
  await assert.rejects(db.exec(STALE_NO_RETRY),/tables_stale_no_retry_source_mismatch/);await db.exec('rollback');
  assert.deepEqual(await functions(db),after);
 }finally{await db.close();}
});

test('every stale or conflicting request is still refused, now with PT409, and saves nothing',async()=>{
 const db=new PGlite(),day=await installAutoFixture(db);
 try{
  await db.exec('update table_operations_private.config set enabled=true');const activation=await enableAuto(db);
  const auto=await autoContext(db,day,activation),manual=await context(db,day);
  // Another business day (the 03:00 boundary): every read and write refuses it.
  await assert.rejects(autoContext(db,'2020-01-01',activation),code('PT409'));
  await assert.rejects(context(db,'2020-01-01'),code('PT409'));
  await assert.rejects(observe(db,'2020-01-01',activation,auto),code('PT409'));
  await assert.rejects(confirm(db,'2020-01-01',manual),code('PT409'));
  // A valid first table followed by an unproven one: the whole batch rolls back.
  await assert.rejects(observe(db,day,activation,auto,[tableId,BABA_TABLES[5].MapObjectID]),code('PT409'));
  await db.exec('update pos_sales_receipts set final_amount=120000');
  await assert.rejects(observe(db,day,activation,auto),code('PT409'));
  await assert.rejects(confirm(db,day,manual),code('PT409'));
  assert.equal(await count(db),0);
  assert.equal((await db.query('select count(*)::int n from table_operations_private.cleaning_events')).rows[0].n,0);
  // Fresh data is accepted; one request id cannot be reused by another actor.
  const fresh=await context(db,day);assert.equal((await confirm(db,day,fresh)).saved,true);
  await assert.rejects(confirm(db,day,fresh,{actorId:2}),error=>error.code==='PT409'&&error.message==='cleaning_request_conflict'&&tablesStaleRefusal(error));
  assert.equal((await observe(db,day,activation)).saved,1);
 }finally{await db.close();}
});

// Model of PostgREST 14, not the real binary: the same request is re-run in a new transaction for as
// long as PostgreSQL reports 40001. LIMIT stands in for the incident's five minutes.
const LIMIT=292;
async function incident(staleNoRetry){
 const env=['BABA_TABLE_CLEANING_ENABLED','POS_OPEN_ORDERS_READ_ENABLED','BABA_TABLE_AUTO_NORMAL_ENABLED','BABA_TABLE_AUTO_NORMAL_ACTIVATION'],saved=env.map(n=>process.env[n]);
 const f=await cleaningServiceFixture({auto:true,staleNoRetry}),oldLog=console.error,logs=[];// Without the v2 context (this database) the reader notes that once; only the observer's own line counts here.
  console.error=(...args)=>{if(args[0]!=='[TABLES_READ_FAILED]')logs.push(args);};
 process.env.BABA_TABLE_CLEANING_ENABLED='true';process.env.POS_OPEN_ORDERS_READ_ENABLED='true';
 process.env.BABA_TABLE_AUTO_NORMAL_ENABLED='true';process.env.BABA_TABLE_AUTO_NORMAL_ACTIVATION=f.activation;
 let requests=0,transactions=0,refused=0,race=true;
 const adapter={rpc(name,args){return {abortSignal:async signal=>{
  if(name!=='tables_observe_payments_v1')return f.adapter.rpc(name,args).abortSignal(signal);
  requests++;
  // Receipt detail sync commits between the context read and the observe call.
  if(race){race=false;await f.db.exec('update pos_sales_receipts set final_amount=120000');}
  for(let i=0;;i++){transactions++;const r=await f.adapter.rpc(name,args).abortSignal(signal);
   if(r.error)refused++;if(r.error?.code!=='40001'||i+1>=LIMIT)return r;}
 }};}};
 const worker=loadTs('lib/sales/table-payment-observer-server.ts',{'server-only':{},'@/lib/supabase/server':{supabaseServer:adapter},
  './table-auto-normal':autoNormal,'./table-cleaning-server':f.service});
 try{
  await worker.observeVerifiedPayments();const first={requests,transactions,refused,saved:await count(f.db)};
  requests=transactions=refused=0;
  await worker.observeVerifiedPayments();const next={requests,transactions,refused,saved:await count(f.db)};
  return {first,next,logs:logs.length};
 }finally{console.error=oldLog;await f.db.close();env.forEach((n,i)=>saved[i]===undefined?delete process.env[n]:process.env[n]=saved[i]);}
}
test('one stale observation costs one transaction instead of an open-ended loop; the next collection saves fresh data',async t=>{
 const before=await incident(false),after=await incident(true);
 t.diagnostic(JSON.stringify({before,after}));
 assert.deepEqual(before.first,{requests:1,transactions:LIMIT,refused:LIMIT,saved:0});
 assert.deepEqual(after.first,{requests:1,transactions:1,refused:1,saved:0});
 assert.deepEqual(after.next,{requests:1,transactions:1,refused:0,saved:1});
 assert.equal(after.logs,1);
});
