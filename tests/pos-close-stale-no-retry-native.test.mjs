// BABA-RPC-RETRY-01-A on native PostgreSQL 17: the three close refusals end after one transaction, everything else is unchanged.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {nativeInventoryPostgres} from './helpers/inventory-native-postgres.mjs';
import {initializePosFinalDatabase,claimFinal,releaseFinal,finalCheck,daySource} from './helpers/pos-business-day-final-fixture.mjs';
import {ledgerState,syncDays,addCardSettlement} from './helpers/pos-business-day-close-fixture.mjs';
import {addPendingReceipt,installPendingPaymentMigration,resolvePending} from './helpers/pos-pending-payment-fixture.mjs';
import {currentNotificationMigration} from './helpers/notification-fixture.mjs';
import {runPosFinalWorkflow} from '../lib/sales/pos-business-day-final-workflow.ts';
import {posCloseApiError} from '../lib/sales/pos-business-day-api.ts';

const read=name=>readFileSync('supabase/migrations/'+name,'utf8');
const MIGRATION=read('20261224103932_pos_close_stale_no_retry.sql');
const RECONCILE=read('20261016180852_fix_pos_payment_snapshot_replacement.sql');
const SALES_WORK=read('20261210074916_sales_work_notifications.sql');
const TARGETS=['pos_sales_close_private.validate_source','public.sales_close_business_day_after_sync_v1','public.sales_finalize_business_day_v1'];
const FINALIZE='public.sales_finalize_business_day_v1(date,bigint,uuid,timestamptz,bigint,text,jsonb,jsonb,text,jsonb)';
const attempt=p=>p.then(value=>({value}),error=>({error}));

/** Same definitions as production on 2026-12-24, including the sales work notification hooks. */
async function install(db){
 await db.exec("set timezone='UTC'"); // as PostgREST sessions; the app reads UTC timestamps
 const context=await initializePosFinalDatabase(db);
 await installPendingPaymentMigration(db);
 await db.exec(`alter table users add column part text,add column position text,add column name text,add column full_name text;
  alter table pos_sales_sync_runs add column branch_id text;
  alter table pos_sales_receipts add column raw_json jsonb default '{}',add column synced_at timestamptz,add column branch_id text;`);
 await db.exec(RECONCILE.slice(RECONCILE.indexOf('create or replace function')));
 await db.exec(currentNotificationMigration);await db.exec(SALES_WORK);
 await db.exec(`update notification_private.policies set enabled=true,in_app_enabled=true,
  rules='{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}' where type_code='sales.business_day_close_blocked'`);
 // The live finalize body was installed without its two comment lines; the migration pins that exact body.
 const definition=(await db.query('select pg_get_functiondef($1::regprocedure) d',[FINALIZE])).rows[0].d;
 const live=definition.split('\n').filter(line=>!/^\s*--/.test(line));assert.equal(definition.split('\n').length-live.length,2);
 await db.exec(live.join('\n'));
 return context;
}
const functions=async db=>(await db.query(`select p.oid::int oid,n.nspname||'.'||p.proname name,md5(p.prosrc) md5,r.rolname owner,p.proacl::text acl,
 p.prosecdef,p.provolatile,p.proconfig,pg_get_function_arguments(p.oid) args,pg_get_function_result(p.oid) result
 from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_roles r on r.oid=p.proowner
 where n.nspname in('public','pos_sales_close_private','sales_work_private','notification_private') order by p.oid`)).rows;

const args=s=>[s.sourceFingerprint,JSON.stringify(s.sourceSnapshot),JSON.stringify(s.rows)];
const finalize=(c,ctx,token,s,failure=null,detail={})=>c.query('select sales_finalize_business_day_v1($1,2,$2,$3,100,$4,$5::jsonb,$6::jsonb,$7,$8::jsonb) result',
 [ctx.date,token,ctx.cutoffAt,...(s?args(s):[null,null,null]),failure,JSON.stringify(detail)]).then(r=>r.rows[0].result);
const manual=(c,ctx,s,{actor=1,reclose=false,run=100}={})=>c.query('select sales_close_business_day_after_sync_v1($1,$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8) result',
 [ctx.date,...args(s),actor,'manual',reclose,run]).then(r=>r.rows[0].result);

// Model of PostgREST 14 (not the real binary): repeat the same request while it reports 40001. Capped here.
const CAP=25;
async function gateway(call){const codes=[];for(;;){const r=await attempt(call());codes.push(r.error?.code??'ok');if(r.error?.code!=='40001'||codes.length===CAP)return {...r,codes};}}

test('POS close stale refusals without PostgREST retries',{skip:!process.env.QA_POSTGRES_BIN&&'QA_POSTGRES_BIN not set',timeout:110000},async t=>{
 const runtime=await nativeInventoryPostgres({testContext:t});
 async function using(migrated,run){
  const db=new runtime.Database(),clients=[];await db.ready;
  try{
   const ctx=await install(db);if(migrated)await db.exec(MIGRATION);
   for(let i=0;i<2;i++){const c=await runtime.connect(db.name);await c.query("set timezone='UTC'");clients.push(c);}
   return await run({db,ctx,a:clients[0],b:clients[1]});
  }finally{for(const c of clients){await c.query('rollback');await c.end();}await db.close();}
 }

 await t.test('migration: production bodies only, three SQLSTATEs, nothing else; a second run aborts',()=>using(false,async({db})=>{
  const before=await functions(db);
  await db.exec(MIGRATION);
  const after=await functions(db);
  assert.deepEqual(after.filter((f,i)=>f.md5!==before[i].md5).map(f=>f.name).sort(),[...TARGETS].sort());
  assert.deepEqual(after.map(f=>({...f,md5:0})),before.map(f=>({...f,md5:0})));
  for(const name of TARGETS){
   const src=(await db.query('select prosrc from pg_proc where oid=$1',[after.find(f=>f.name===name).oid])).rows[0].prosrc;
   assert.equal(src.split('PT409').length,2);assert.ok(!src.includes('40001'));
   if(name.startsWith('public.'))assert.match(src,/sales_work_private\.check_close/);
  }
  await assert.rejects(db.exec(MIGRATION),/source_mismatch/);await db.exec('rollback');assert.deepEqual(await functions(db),after);
 }));
 for(const [name,drift] of [
  ['body',`do $$ begin execute replace(pg_get_functiondef('${FINALIZE}'::regprocedure),'30 minutes','31 minutes');end $$`],
  ['ACL',`grant execute on function ${FINALIZE} to authenticated`],
  ['search_path',`alter function ${FINALIZE} set search_path=public`]])
  await t.test('migration refuses a changed '+name+' and leaves the other two functions alone',()=>using(false,async({db})=>{
   await db.exec(drift);const before=await functions(db);
   await assert.rejects(db.exec(MIGRATION),/source_mismatch: public\.sales_finalize/);await db.exec('rollback');assert.deepEqual(await functions(db),before);
  }));

 for(const migrated of [false,true])await t.test((migrated?'after':'before')+': stale and running refusals, locks, messages and HTTP result',()=>using(migrated,async({db,ctx,a,b})=>{
  const expected=migrated?['PT409']:Array(CAP).fill('40001');
  const state=await ledgerState(db),old=await daySource(db,ctx.date),{token}=await claimFinal(db,ctx.date);
  async function refused(call,message){
   const {error,codes}=await gateway(call);assert.deepEqual(codes,expected);assert.equal(error.message,message);
   // Another session gets the month/day locks and can write receipts immediately.
   await b.query('begin');
   for(const key of ['ledger_month_close:'+ctx.date.slice(0,7),'pos_sales_business_day_close:'+ctx.date])
    assert.equal((await b.query('select pg_try_advisory_xact_lock(hashtext($1)) ok',[key])).rows[0].ok,true);
   await b.query('lock table pos_sales_receipts,pos_sales_receipt_payments in row exclusive mode nowait');await b.query('rollback');
   const response=posCloseApiError({code:error.code,message:error.message});
   assert.equal(response.status,409);return (await response.json()).code;
  }
  // Only updated_at moves (an inventory deduction check): amounts are identical, the snapshot is still stale.
  await b.query("update pos_sales_receipts set updated_at=updated_at+interval '1 second' where id=1");
  const changed='POS_SOURCE_CHANGED_BEFORE_PROJECTION';
  await refused(()=>finalize(a,ctx,token,old),changed);
  assert.equal(await refused(()=>manual(a,ctx,old),changed),'POS_CLOSE_FAILED');
  await refused(()=>syncDays(a,[old]),changed);
  const fresh=await daySource(db,ctx.date);
  await db.query("insert into pos_sales_sync_runs(id,business_date,source,status) values(101,$1,'cukcuk','running')",[ctx.date]);
  await refused(()=>finalize(a,ctx,token,fresh),'POS_FINAL_SOURCE_SYNC_RUNNING');
  assert.equal(await refused(()=>manual(a,ctx,fresh),'POS_CLOSE_SOURCE_INVALID'),'POS_CLOSE_SOURCE_INVALID');
  assert.deepEqual(await ledgerState(db),state);
  // Other refusals keep their codes.
  await db.exec('delete from pos_sales_sync_runs where id=101');
  assert.equal((await attempt(manual(a,ctx,fresh,{run:999}))).error.code,'22023');
  await releaseFinal(db,ctx.date,token);assert.equal((await attempt(finalize(a,ctx,token,fresh))).error.code,'55000');
  assert.equal((await manual(a,ctx,fresh)).status,'closed');
 }));

 for(const migrated of [false,true])for(const kind of ['stale','running'])
  await t.test(`${migrated?'new':'old'} DB: automatic close workflow records ${kind} once as source_invalid and frees the lease`,()=>using(migrated,async({db,ctx,a,b})=>{
   const state=await ledgerState(db);let calls=0;
   const result=await runPosFinalWorkflow({date:ctx.date,cutoffAt:ctx.cutoffAt,now:new Date()},{now:()=>new Date(),
    claim:async()=>(await claimFinal(db,ctx.date)).token,release:token=>releaseFinal(db,ctx.date,token),refresh:()=>assert.fail('no new sync'),
    latest:async()=>{
     const r=(await db.query('select id::int,business_date::text,status,source,source_complete,error_message,started_at,finished_at from pos_sales_sync_runs where id=100')).rows[0];
     return {...r,started_at:r.started_at.toISOString(),finished_at:r.finished_at.toISOString()};},
    source:async()=>{
     const s=await daySource(db,ctx.date);
     if(kind==='stale')await b.query("update pos_sales_receipts set updated_at=updated_at+interval '1 second' where id=1");
     else await b.query("insert into pos_sales_sync_runs(id,business_date,source,status) values(101,$1,'cukcuk','running')",[ctx.date]);
     return s;},
    finalize:async(token,run,s,failure,detail)=>{const r=await gateway(()=>{calls++;return finalize(a,ctx,token,s,failure,detail);});if(r.error)throw r.error;return r.value;}});
   assert.equal(result.status,'source_invalid');assert.equal(calls,migrated?2:CAP+1);
   const checks=(await db.query("select result,detail_snapshot->>'reason' reason from pos_sales_business_day_close_checks")).rows;
   assert.deepEqual(checks,[{result:'source_invalid',reason:'atomic_live_source_validation_failed'}]);
   assert.equal((await db.query('select count(*)::int n from pos_sales_close_private.final_check_leases')).rows[0].n,0);
   assert.deepEqual(await ledgerState(db),state);
  }));

 await t.test('normal close, reclose, drift, pending hold, card and month locks, notifications: identical before and after',async()=>{
  const scenario=migrated=>using(migrated,async({db,ctx})=>{
   const steps=[],step=async(name,p)=>steps.push([name,await p]);
   const current=()=>daySource(db,ctx.date);
   await addPendingReceipt(db,ctx.date);
   await step('final blocked by pending payment',finalCheck(db,ctx,{source:await current()}));
   await step('manual blocked by pending payment',manual(db,ctx,await current()));
   await step('resolve pending',resolvePending(db,{requestId:'00000000-0000-4000-8000-000000000001',resolution:'canceled',method:null}));
   await step('manager close',manual(db,ctx,await current(),{actor:3}));
   await step('same source again',manual(db,ctx,await current()));
   await step('final unchanged',finalCheck(db,ctx,{source:await current()}));
   await db.exec("update pos_sales_receipts set final_amount=130000,revision=2 where id=1;update pos_sales_receipt_payments set amount=90000,payment_type=2,payment_name='Visa' where id=2");
   await step('final drift',finalCheck(db,ctx,{source:await current()}));
   await step('ledger sync reports drift',syncDays(db,[await current()]));
   await step('manager reclose',manual(db,ctx,await current(),{actor:3,reclose:true}));
   await step('owner reclose',manual(db,ctx,await current(),{reclose:true}));
   await step('final after reclose',finalCheck(db,ctx,{source:await current()}));
   await addCardSettlement(db,'partial',ctx.date);
   await db.exec('update pos_sales_receipts set final_amount=140000 where id=1;update pos_sales_receipt_payments set amount=100000 where id=2');
   await step('card settlement lock',manual(db,ctx,await current(),{reclose:true}));
   await db.query('insert into ledger_month_closures(month) values($1)',[ctx.date.slice(0,7)+'-01']);
   await step('month lock',manual(db,ctx,await current(),{reclose:true}));
   const checks=(await db.query('select * from pos_sales_business_day_close_checks order by id')).rows;
   const notices=(await db.query(`select type_code,subject_id,status,(select count(*)::int from notification_private.recipients r where r.notification_id=n.id) recipients
    from notification_private.notifications n order by id`)).rows;
   return {steps,...await ledgerState(db),checks,notices};
  });
  const before=await scenario(false),after=await scenario(true);
  // Clock and random identifiers differ between two databases; every other value must match.
  const volatile=new Set(['created_at','updated_at','checked_at','closed_at','occurred_at','confirmed_at','source_synced_at','syncedAt','modifiedAt','resolvedAt','operation_id']);
  const clean=v=>JSON.parse(JSON.stringify(v,(k,x)=>volatile.has(k)?undefined:x));
  assert.deepEqual(clean(after),clean(before));
  assert.deepEqual(after.steps.filter(([name])=>name!=='resolve pending').map(([,r])=>r.status),['source_invalid','pending_payment','closed','already_closed',
   'verified_unchanged','financial_drift','ok','forbidden','reclosed','verified_unchanged','card_settlement_locked','month_closed']);
  const total=s=>s.transactions.filter(x=>x.source_type==='pos_sales_daily_payment'&&x.status==='confirmed').reduce((n,x)=>n+Number(x.amount),0);
  assert.equal(total(after),130000);assert.equal(total(after)-total(before),0);
  assert.ok(after.notices.some(n=>n.status==='resolved'),JSON.stringify(after.notices));
  t.diagnostic(`ledger ${total(before)} -> ${total(after)}; notices ${JSON.stringify(after.notices)}`);
 });

 await t.test('a genuine serialization failure is still 40001',()=>using(true,async({db,ctx,a,b})=>{
  const source=await daySource(db,ctx.date),{token}=await claimFinal(db,ctx.date);
  await a.query('begin isolation level repeatable read');await a.query('select 1 from pos_sales_close_private.final_check_leases');
  await b.query('update pos_sales_close_private.final_check_leases set expires_at=expires_at');
  const {error}=await attempt(finalize(a,ctx,token,source));
  assert.equal(error?.code,'40001');assert.match(error.message,/could not serialize/);
 }));
});
