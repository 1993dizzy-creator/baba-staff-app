// BABA-LEDGER-TRUNG-DONG-01: real formal migrations and the existing payment RPCs in an in-memory DB.
import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {protectedState,anchorInputs,warning} from './helpers/coca-owner-balance-fixture.mjs';
import {createTrungDongFixture,MIGRATION,settle,one} from './helpers/trung-dong-fixture.mjs';
import {calculatePayableBalances,buildOldestFirstAllocations} from '../lib/ledger/payables.ts';
import {buildLedgerEntries} from '../lib/ledger/entries.ts';

async function view(db,month='2026-12',asOf){
 const {sources,allocations,anchors}=await anchorInputs(db);
 const links=(await db.query('select to_jsonb(s) r from ledger_payable_anchor_settlements s')).rows.map(x=>x.r);
 for(const a of anchors){const link=links.find(s=>s.anchor_id===a.id);if(link)a.settlement={payable_id:link.payable_id,transaction_id:link.transaction_id};}
 return calculatePayableBalances(sources,allocations,month,anchors,asOf);
}
const party=(v,id)=>v.partySummaries.find(p=>p.partyId===id);
const cash=async db=>(await db.query('select fund_account_id,sum(amount) s,count(*) n from ledger_movements group by 1 order by 1')).rows;
const profit=async db=>(await one(db,"select coalesce(sum(amount*economic_effect_sign),0) n from ledger_transactions where status='confirmed' and type in('income','sales','expense','expense_recognition')")).n;
const everything=async db=>({...await protectedState(db),
 anchors:(await db.query('select * from ledger_payable_balance_anchors order by id')).rows,
 links:(await db.query('select * from ledger_payable_anchor_settlements order by anchor_id')).rows,
 audits:(await db.query('select * from ledger_audit_logs order by id')).rows});
const rowKey=x=>String(x.id??x.anchor_id??x.month??x.request_id);
const MONTHS=['2026-08','2026-09','2026-10','2026-11'];
const cocaFacts=async db=>{
 const facts={views:[],past:[],warnings:[],day:party(await view(db,'2026-11','2026-11-17'),5)};
 for(const m of [...MONTHS,'2026-12'])facts.views.push(party(await view(db,m),5));
 for(const m of MONTHS){facts.past.push((await view(db,m)).totalOutstanding);facts.warnings.push(await warning(db,m+'-01'));}
 facts.sql=await one(db,"select ledger_coca_payable_balance_v1('2026-11-17') a,ledger_coca_payable_balance_v1('2026-12-31') b,ledger_coca_owner_settlement_outstanding_v1('2026-12-31') c,ledger_owner_payable_anchor_adjustment_v1('2026-11-30') d,ledger_owner_payable_anchor_adjustment_v1('2026-12-31') e");
 return facts;
};

test('approved settlement: 902,100 noncash, 2 allocations, 1,724,000 left; Coca-Cola, cash, profit, stock and old rows unchanged',async()=>{
 const db=await createTrungDongFixture({install:false});try{
  const start=await everything(db),coca=await cocaFacts(db);
  await db.exec(MIGRATION);
  assert.deepEqual(await everything(db),start,'installation writes no data');
  assert.deepEqual(await cocaFacts(db),coca,'installation keeps every Coca-Cola result');
  const before=await view(db),funds=await cash(db),cost=await profit(db);
  assert.equal(party(before,12).closingOutstanding,1270400);assert.equal(await warning(db,'2026-12-01'),before.totalOutstanding);

  await db.exec('set role service_role');const r=await settle(db);await db.exec('reset role');
  assert.deepEqual({...r,anchorId:0,transactionId:0,payableId:0},{status:'settled',anchorId:0,transactionId:0,payableId:0,adjustmentAmount:902100,appliedAmount:448500,remainingBalance:454000,partyOutstanding:1724000});

  const after=await everything(db),added=table=>{const old=new Set(start[table].map(rowKey));return after[table].filter(x=>!old.has(rowKey(x)));};
  assert.deepEqual(Object.fromEntries(Object.keys(start).map(t=>[t,added(t).length])),{ledger_transactions:1,ledger_movements:0,ledger_payables:1,ledger_payable_allocations:2,inventory:0,inventory_logs:0,ledger_month_closures:0,ledger_payable_payment_requests:1,anchors:1,links:1,audits:3});
  assert.deepEqual(added('ledger_payable_allocations').map(a=>[Number(a.payable_id),Number(a.payment_transaction_id),Number(a.allocated_amount)]).sort((x,y)=>x[2]-y[2]),[[2407,6790,400],[r.payableId,6790,448100]]);
  assert.deepEqual(added('audits').map(a=>a.action),['owner_payable_balance_anchor_registered','supplier_prepayment_applied','owner_payable_balance_anchor_converted']);
  for(const [table,rows] of Object.entries(start)){
   const old=new Set(rows.map(rowKey)),kept=after[table].filter(x=>old.has(rowKey(x))),other=x=>table!=='ledger_payables'||Number(x.id)!==2407;
   assert.deepEqual(kept.filter(other),rows.filter(other),table+' original rows');
   if(table==='ledger_payables'){
    const [was,is]=[rows,kept].map(x=>x.find(y=>Number(y.id)===2407));
    assert.deepEqual({...is,status:0,updated_at:0},{...was,status:0,updated_at:0});assert.equal(is.status,'paid');
   }
  }
  const tx=(await one(db,'select to_jsonb(t) r from ledger_transactions t where id=$1',[r.transactionId])).r;
  assert.deepEqual([tx.type,tx.business_date,tx.recognition_month,tx.category_id,tx.source_snapshot.sourceUnverified,tx.source_snapshot.nonCash],['owner_payable_settlement','2026-12-28',null,null,true,true]);
  const anchor=(await one(db,'select to_jsonb(a) r from ledger_payable_balance_anchors a where party_id=12')).r;
  assert.deepEqual([anchor.owner_balance,anchor.app_balance,anchor.adjustment_amount,anchor.source_unverified,anchor.baseline_snapshot.allocations.length],[454000,-448100,902100,true,278]);
  assert.equal(Number((await one(db,'select amount-(select sum(allocated_amount) from ledger_payable_allocations where payment_transaction_id=6790) n from ledger_transactions where id=6790')).n),0);

  const v=await view(db),td=party(v,12),was=party(before,12);
  assert.equal(td.closingOutstanding,1724000);assert.equal(td.periodBalanceAdjustment,902100);assert.equal(party(v,5).periodBalanceAdjustment,undefined);
  assert.equal(td.periodPurchases,was.periodPurchases,'never a purchase');assert.equal(td.periodPayments,was.periodPayments);
  assert.equal(td.openingOutstanding+td.periodPurchases+td.periodBalanceAdjustment-td.periodPayments-td.periodPrepaymentApplied,td.closingOutstanding);
  const open=v.payables.filter(p=>p.party_id===12);
  assert.deepEqual(open.filter(p=>p.expense.business_date<='2026-12-28').map(p=>[p.id,p.outstandingAmount]),[[r.payableId,454000]]);
  assert.equal(open.filter(p=>p.expense.business_date>'2026-12-28').reduce((s,p)=>s+p.outstandingAmount,0),1270000);
  assert.equal(v.totalOutstanding-before.totalOutstanding,453600);assert.equal(await warning(db,'2026-12-01'),v.totalOutstanding,'preflight = app, counted once');
  assert.equal(party(await view(db,'2027-01'),12).openingOutstanding,1724000);
  // The transfer stays on 12/31: the day view of 12/28 is the debt before it, 454,000 + 15,736,000.
  assert.equal(party(await view(db,'2026-12','2026-12-28'),12).closingOutstanding,16190000);
  assert.deepEqual(await cocaFacts(db),coca,'Coca-Cola is identical after the settlement');
  assert.deepEqual(await cash(db),funds);assert.equal(await profit(db),cost);
  for(const who of ['anon','authenticated'])assert.equal((await one(db,`select has_function_privilege('${who}','ledger_settle_trung_dong_owner_balance_v1(uuid,bigint,date,numeric,numeric,text,text,bigint)','EXECUTE') x`)).x,false);
  assert.equal((await one(db,"select has_function_privilege('service_role','ledger_trung_dong_owner_settlement_check_v1()','EXECUTE') x")).x,false);
  for(const t of ['ledger_payable_balance_anchors','ledger_payable_anchor_settlements'])for(const p of ['INSERT','UPDATE','DELETE'])assert.equal((await one(db,`select has_table_privilege('service_role','${t}','${p}') x`)).x,false);

  // Retries: the same request and a new one both return the first result and write nothing.
  const done=await everything(db);
  for(const options of [{},{request:randomUUID()}])assert.deepEqual(await settle(db,options),{status:'already_settled',anchorId:r.anchorId,transactionId:r.transactionId,payableId:r.payableId});
  assert.deepEqual(await everything(db),done);

  // Ordinary payment of both suppliers through the existing RPC.
  const pay=async(id,amount)=>(await one(db,'select ledger_pay_payables_v2($1,$2,2,$3,$4,$5::jsonb,$6,2) r',[randomUUID(),id,'2026-12-31T20:00:00+07',amount,
   JSON.stringify(buildOldestFirstAllocations(v.payables.filter(p=>p.party_id===id).map(p=>({id:p.id,businessDate:p.expense.business_date,outstandingAmount:p.outstandingAmount})),amount).allocations),'isolated payment'])).r.status;
  assert.equal(await pay(12,1724000),'paid');assert.equal(party(await view(db),12).closingOutstanding,0);
  assert.equal(await pay(5,2000000),'paid');assert.equal(party(await view(db),5).closingOutstanding,party(v,5).closingOutstanding-2000000);
  assert.equal(await warning(db,'2026-12-01'),(await view(db)).totalOutstanding);
  assert.equal((await one(db,"select ledger_convert_coca_owner_balance_anchor_v1('retry',2) r")).r.status,'already_converted');
  assert.equal((await settle(db)).status,'already_settled');
  // A broken link is a HOLD in the app, the close preflight and the function; earlier months do not depend on it.
  await db.exec(`update ledger_payables set status='cancelled' where id=${r.payableId}`);
  await assert.rejects(view(db),/OWNER_PAYABLE_SETTLEMENT_INVALID/);await assert.rejects(warning(db,'2026-12-01'),/OWNER_PAYABLE_SETTLEMENT_INVALID/);
  await assert.rejects(settle(db),/OWNER_PAYABLE_SETTLEMENT_INVALID/);assert.equal(await warning(db,'2026-11-01'),coca.warnings[3]);
 }finally{await db.close()}
});

test('wrong scope or actor, changed basis, closed month and mid-way failures leave nothing; the journal keeps the real outflow',async()=>{
 const db=await createTrungDongFixture();try{
  await db.exec("insert into users values(4,'owner',false,true),(5,'master',true,false)");
  const start=await everything(db);
  const refuse=async(options,status)=>assert.equal((await settle(db,options)).status,status,JSON.stringify(options));
  for(const o of [{party:5},{party:null},{date:'2026-12-31'},{date:null},{owner:454001},{owner:null},{app:-448099},{app:null}])await refuse(o,'scope_mismatch');
  for(const actor of [1,3,4,5,999,null])await refuse({actor},'forbidden');
  await refuse({request:null},'idempotency_key_required');await refuse({reason:' '},'invalid_input');await refuse({evidence:null},'invalid_input');
  assert.deepEqual(await everything(db),start);

  // Each change is made, refused and undone inside its own transaction.
  const receipt="insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,recognition_month,amount,category_id,party_id,source_type,source_fingerprint,source_synced_at,created_by,confirmed_by) values(8000,gen_random_uuid(),'expense','2026-12-20T12:00:00+07','2026-12-20','2026-12-01',1000,4,12,'inventory_purchase_candidate','x',now(),2,2);insert into ledger_payables(id,expense_transaction_id,party_id,original_amount) values(8000,8000,12,1000)";
  for(const [sql,error] of [
   ['update ledger_transactions set amount=15736001 where id=6790',/PAYMENT_DRIFT/],
   ["update ledger_transactions set business_date='2026-12-28' where id=6790",/PAYMENT_DRIFT/],
   ["update ledger_transactions set status='cancelled' where id=6790",/PAYMENT_DRIFT/],
   ['update ledger_movements set amount=-15735999 where id=3574',/PAYMENT_DRIFT/],
   ['update ledger_movements set fund_account_id=1 where id=3574',/PAYMENT_DRIFT/],
   ['delete from ledger_payable_allocations where payable_id=20001 and payment_transaction_id=6790',/ALLOCATION_DRIFT/],
   // Same count and total, two amounts exchanged: only the fingerprint sees it.
   ['update ledger_payable_allocations set allocated_amount=case payable_id when 20000 then 50000 else 40000 end where payable_id in(20000,20001) and payment_transaction_id=6790',/ALLOCATION_DRIFT/],
   ['update ledger_payable_allocations set allocated_amount=39500 where payable_id=2407',/PAYABLE_DRIFT/],
   ['update ledger_payables set original_amount=40001 where id=2407',/PAYABLE_DRIFT/],
   [receipt,/BASELINE_DRIFT/],
   ["select ledger_create_supplier_prepayment_v1(gen_random_uuid(),12,2,'2026-12-30T12:00:00+07',1000,'other',2)",/BASELINE_DRIFT/],
   ["insert into ledger_month_closures(month,status) values('2026-12-01','closed')",/LEDGER_MONTH_CLOSED/],
  ]){
   await db.exec('begin');try{await db.exec(sql);await assert.rejects(settle(db),error,sql);}finally{await db.exec('rollback');}
  }
  await db.exec("begin;insert into ledger_payable_payment_requests(request_id,actor_user_id,request_payload) values('11111111-1111-4111-8111-111111111111',2,'{}')");
  await refuse({},'idempotency_conflict');await db.exec('rollback');
  assert.deepEqual(await everything(db),start);

  // Failures after the debt row exists, each as its own committed call.
  for(const [name,table,when] of [['first_allocation','ledger_payable_allocations','new.payable_id=2407'],['second_allocation','ledger_payable_allocations','new.allocated_amount=448100'],['last_audit','ledger_audit_logs',"new.action='owner_payable_balance_anchor_converted'"]]){
   await db.exec(`create function ${name}() returns trigger language plpgsql as $$begin if ${when} then raise exception 'injected ${name}';end if;return new;end$$;create trigger ${name} before insert on ${table} for each row execute function ${name}()`);
   await assert.rejects(settle(db),new RegExp('injected '+name));await db.exec(`drop trigger ${name} on ${table};drop function ${name}()`);
   assert.deepEqual(await everything(db),start,name);
  }
  // The allocation RPC answers with a refusal instead of an error.
  const original=(await one(db,"select pg_get_functiondef('ledger_apply_supplier_prepayment_v1(uuid,bigint,jsonb,bigint)'::regprocedure) d")).d;
  await db.exec("create or replace function ledger_apply_supplier_prepayment_v1(p_request_id uuid,p_party_id bigint,p_allocations jsonb,p_actor_user_id bigint) returns jsonb language sql as $$select '{\"status\":\"prepayment_insufficient\"}'::jsonb$$");
  await assert.rejects(settle(db),/APPLY_FAILED: prepayment_insufficient/);assert.deepEqual(await everything(db),start);
  await db.exec(original);

  // The table rules refuse any other row even without the function.
  const key='owner-payable-anchor:party-12:2026-12-28:settlement';
  for(const [p,d,a,k,anchor] of [[10,'2026-12-28',902100,key,2],[null,'2026-12-28',902100,key,2],[12,'2026-12-31',902100,key,2],[12,'2026-12-28',902101,key,2],[12,'2026-12-28',902100,'other',2],[12,'2026-12-28',902100,key,1],[12,'2026-12-28',902100,key,null],[5,'2026-12-28',902100,key,2],[12,'2026-11-17',334048,'owner-payable-anchor:1:settlement',1]])
   await assert.rejects(db.query("insert into ledger_transactions(operation_id,type,occurred_at,business_date,amount,party_id,source_type,source_key,source_snapshot,source_fingerprint,source_synced_at,created_by,confirmed_by) values(gen_random_uuid(),'owner_payable_settlement',$1::date,$1::date,$2,$3,'owner_payable_balance_settlement',$4,$5::jsonb,'x',now(),2,2)",
    [d,a,p,k,JSON.stringify({nonCash:true,sourceUnverified:true,ownerBalanceAnchorId:anchor})]),d==='2026-11-17'?/owner_payable_settlement_scope|LEDGER_MONTH_CLOSED/:/owner_payable_settlement_scope/,JSON.stringify([p,d,a,k,anchor]));
  for(const row of [[12,'2026-12-28',454001,-448100],[12,'2026-12-29',454000,-448100],[10,'2026-12-28',454000,-448100],[5,'2026-11-18',4982000,4647952]])
   await assert.rejects(db.query("insert into ledger_payable_balance_anchors(party_id,business_date,owner_balance,app_balance,evidence_reference,reason,created_by,baseline_snapshot) values($1,$2,$3,$4,'e','r',2,'{}')",row),/owner_balance_anchor_scope/);
  assert.deepEqual(await everything(db),start);
  const ok=await settle(db);assert.equal(ok.status,'settled','every refusal left the approved run possible');

  // Journal list: no settlement card, and the payment never calls that part a December purchase.
  const rows=(await db.query(`select to_jsonb(t)||jsonb_build_object('movements',coalesce((select jsonb_agg(to_jsonb(m)) from ledger_movements m where m.transaction_id=t.id),'[]'),
    'payable',(select to_jsonb(p)||jsonb_build_object('allocations',coalesce((select jsonb_agg(to_jsonb(a)||jsonb_build_object('payment',to_jsonb(x))) from ledger_payable_allocations a join ledger_transactions x on x.id=a.payment_transaction_id where a.payable_id=p.id),'[]')) from ledger_payables p where p.expense_transaction_id=t.id)) r
    from ledger_transactions t where t.party_id=12 and t.business_date>='2026-12-01'`)).rows.map(x=>x.r);
  const entries=buildLedgerEntries(rows,[],new Map(),[],'2026-12');
  assert.ok(!entries.some(e=>e.transactionId===ok.transactionId));
  const payment=entries.find(e=>e.transactionId===6790),purchases=rows.filter(x=>x.type==='expense').flatMap(x=>x.payable.allocations).filter(a=>a.payment_transaction_id===6790).reduce((s,a)=>s+a.allocated_amount,0);
  assert.equal(payment.amount,15736000);assert.equal(payment.systemDisplay.listedPayablesAmount,purchases);
 }finally{await db.close()}
});
