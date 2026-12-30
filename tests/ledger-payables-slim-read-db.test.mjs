// UI-QA Phase E (R3): the payables API reads less, never something else. The route before the change and this one run over
// the same PostgreSQL rows: every response has to be equal, for each month and as-of date. Synthetic rows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {OFFSET_ROUTE,SCHEMA,seed,dataApi,payablesRoute} from './helpers/ledger-payables-sql-fixture.mjs';

const before=OFFSET_ROUTE();
// On top of the common rows: fractions, 결제 미확인 (open, partial, paid), noncash writeoffs, prepayments, a payment over
// several purchases of two parties, a reversed and rebooked purchase, and a purchase paid after its month.
const EXTRA=`
 update ledger_payables set original_amount=original_amount+0.125 where id%5=0 and id<3000;
 update ledger_payable_allocations set allocated_amount=allocated_amount+0.125 where payable_id%5=0 and payable_id<2600;
 update ledger_transactions set source_snapshot=source_snapshot||jsonb_build_object('paymentVerification','pending','item_name_vi',case when id%2=0 then to_jsonb('Mat hang '||id) else 'null'::jsonb end,
   'supplier','Supplier '||party_id,'change_quantity',(id%9)+0.5,'purchase_price',case when id%4=0 then to_jsonb('12.5'::text) else to_jsonb(id*10) end) where type='expense' and id<3100 and id%3=0;
 update ledger_transactions set source_snapshot=source_snapshot-'item_name'-'supplier' where type='expense' and id<3100 and id%33=0;
 update ledger_transactions set source_snapshot=jsonb_build_object('paymentVerification','done','inventory_log_id',id) where type='expense' and id<3100 and id%41=0;
 insert into ledger_transactions(id,type,source_type,source_key,business_date,status,memo,source_snapshot,party_id,amount,economic_effect_sign,created_at)
  select 3000000+p.id,'expense','ledger_correction','payable-small-diff:'||to_char(d,'YYYY-MM')||':'||p.id,d,'confirmed','Synthetic writeoff '||p.id,
   jsonb_build_object('adjustmentType','payable_small_difference_writeoff','nonCash',true,'cashMovementAmount',0,'payableId',p.id,'originalTransactionId',p.id,'originalAmount',p.original_amount,'writeoffAmount',100.5),p.party_id,100.5,-1,now()
  from ledger_payables p join ledger_transactions t on t.id=p.expense_transaction_id cross join lateral (select t.business_date+(p.id%40)::int d) x
  where p.id%77=0 and p.status in('unpaid','partially_paid') and t.status='confirmed' and p.id<3100;
 insert into ledger_payable_allocations select id,id-3000000,id,100.5,created_at from ledger_transactions where id between 3000001 and 3003100;
 -- One that is not consistent (a cash movement): an ordinary payment, before and after.
 insert into ledger_movements select 3000000,min(id),-1 from ledger_transactions where id between 3000001 and 3003100;
 insert into ledger_transactions(id,type,source_type,business_date,status,memo,source_snapshot,party_id,amount,created_at)
  select 4000000+g,'payable_payment','manual',date '2026-08-20'+g*9,'confirmed','Synthetic prepayment','{"prepayment":true}',12,5000,now() from generate_series(1,12) g;
 insert into ledger_payable_allocations select 4000000+row_number() over(order by p.id),p.id,4000001+p.id%12,250.375,now() from ledger_payables p join ledger_transactions t on t.id=p.expense_transaction_id
  where p.status in('unpaid','partially_paid') and t.status='confirmed' and p.party_id in(12,15) and p.id<3100;
 insert into ledger_transactions(id,type,source_type,business_date,status,source_snapshot,party_id,amount,economic_effect_sign,created_at) values
  (5000001,'expense','inventory_purchase_log','2026-10-05','confirmed','{"item_name":"old"}',12,900,1,'2026-10-05 05:00+00'),(5000002,'expense','inventory_purchase_reversal','2026-11-02','confirmed','{}',12,900,-1,'2026-11-02 05:00+00'),
  (5000003,'expense','inventory_purchase_rebook','2026-10-05','confirmed','{"item_name":"new"}',15,950.001,1,'2026-11-02 05:00+00');
 insert into ledger_payables values(5000001,5000001,12,900,null,'cancelled','2026-10-05 05:00+00',now()),(5000003,5000003,15,950.001,'2026-11-30','unpaid','2026-11-02 05:00+00',now());`;
const SETTLEMENT=`
 insert into ledger_transactions values(6000001,'owner_payable_settlement','owner_payable_balance_settlement','owner-payable-anchor:1:settlement','2026-11-17','confirmed','Synthetic settlement','{"ownerBalanceAnchorId":1,"nonCash":true,"item_name":"x"}','{}',5,334048,1,'2026-11-19 07:00+00');
 insert into ledger_payables values(6000001,6000001,5,334048,null,'unpaid','2026-11-19 07:00+00',now());
 insert into ledger_payable_anchor_settlements values(1,6000001,6000001);`;
const VIEWS=['','?month=2026-07','?month=2026-08','?month=2026-09','?month=2026-10','?month=2026-11','?month=2026-12','?month=2027-01','?month=2026-10&asOf=2026-10-15','?month=2026-11&asOf=2026-11-16',
 '?month=2026-11&asOf=2026-11-17','?month=2026-11&asOf=2026-11-20','?month=2026-12&asOf=2026-12-10','?month=2026-10&historyPartyId=12','?month=2026-12&historyPartyId=15','?month=2026-11&historyPartyId=5'];

test('the whole response is equal for every month, as-of date and party history; amounts differ by 0',async t=>{
 const db=new PGlite();await db.exec(SCHEMA);await seed(db,3019);await db.exec(EXTRA);
 const run=async(query,source,options)=>{const reads=[];const answer=await payablesRoute(dataApi(async({text,values})=>(await db.query(text,values)).rows,r=>reads.push(r)),{source,...options})(query);return {...answer,body:JSON.parse(answer.text),reads};};
 const table=[],seen=new Set();
 try{
  for(const stage of ['anchor','converted anchor']){
   if(stage!=='anchor')await db.exec(SETTLEMENT);
   for(const query of VIEWS){
    const old=await run(query,before),next=await run(query);
    assert.equal(old.status,200,query);assert.equal(next.status,200,query);
    // Order of the lists included. (jsonb and our objects only order their keys differently.)
    assert.deepEqual(next.body,old.body,`${stage} ${query}`);assert.equal(next.text.length,old.text.length,query);
    if(query.includes('history'))continue;
    const ids=body=>body.payables.map(r=>r.id),{summary:o}=old.body,{summary:n}=next.body;
    assert.deepEqual(ids(next.body),ids(old.body));
    table.push({stage,view:query||'(all)',opening:[o?.openingOutstanding,n?.openingOutstanding],purchases:[o?.periodPurchases,n?.periodPurchases],payments:[o?.periodPayments,n?.periodPayments],prepaymentApplied:[o?.periodPrepaymentApplied,n?.periodPrepaymentApplied],closing:[old.body.totalOutstanding,next.body.totalOutstanding],
     payables:[old.body.payables.length,next.body.payables.length],parties:[old.body.parties.length,next.body.parties.length],periods:[old,next].map(x=>x.body.parties.reduce((sum,p)=>sum+(p.settlementPeriods?.length??0),0)),
     unconfirmed:[old.body.verification.pendingCount,next.body.verification.pendingCount],unconfirmedAmount:[old.body.verification.totalPending,next.body.verification.totalPending]});
    // The rows really contain what they are said to protect.
    if(n?.periodPrepaymentApplied)seen.add('prepayment');if(next.body.balanceAnchors||next.body.parties.some(p=>p.balanceAnchors.length))seen.add('anchor '+stage);
    if(next.body.verification.items.some(i=>i.purchaseSettlement.adjustments.length))seen.add('noncash unconfirmed');
    if(next.body.parties.some(p=>p.settlementPeriods?.some(x=>x.adjustmentAmount)))seen.add('noncash period');
    if(next.body.verification.items.some(i=>i.appPaymentStatus==='confirmed')&&next.body.verification.items.some(i=>i.paidAmount>0&&i.remainingAmount>0))seen.add('unconfirmed paid and partial');
    if(String(next.body.totalOutstanding).includes('.'))seen.add('fraction');
    if(next.body.payables.some(r=>r.status==='paid'))seen.add('paid later');
    if(next.body.payables.every(r=>r.expense.source_snapshot)&&next.body.payables.some(r=>r.expense.memo&&r.expense.source_snapshot.evidence))seen.add('evidence returned');
   }
  }
  assert.deepEqual([...seen].sort(),['anchor anchor','anchor converted anchor','evidence returned','fraction','noncash period','noncash unconfirmed','paid later','prepayment','unconfirmed paid and partial']);
  mkdirSync('.local/fix-01',{recursive:true});writeFileSync('.local/fix-01/accounting-before-after.json',JSON.stringify(table,null,1));
  const old=await run('?month=2026-12',before),next=await run('?month=2026-12'),size=(r,name)=>r.reads.filter(x=>!name||x.table===name).reduce((sum,x)=>sum+JSON.stringify(x.data).length,0);
  t.diagnostic(JSON.stringify({views:table.length,reads:[old.reads.length,next.reads.length],readKB:[old,next].map(r=>Math.round(size(r)/1024)),payablesKB:[old,next].map(r=>Math.round(size(r,'ledger_payables')/1024)),allocationsKB:[old,next].map(r=>Math.round(size(r,'ledger_payable_allocations')/1024)),responseKB:[old,next].map(r=>Math.round(r.text.length/1024))}));
  assert.ok(size(next)<size(old)*0.75,'less is read');
  assert.equal((await run('?month=2026-12',undefined,{denied:true})).status,403);
 }finally{await db.close();}
});

test('page boundaries: 999, 1000, 1001 and 2000 payables, each once; a failed or missing read is an error',async()=>{
 const db=new PGlite();await db.exec(SCHEMA);await seed(db,2300);await db.exec('delete from ledger_payable_balance_anchors');
 const api=(patch={})=>{let n=0;return dataApi(async({text,values,table})=>{if(patch.table===table&&(patch.match?.(text)??true)&&n++===(patch.nth??0)){if(patch.empty)return [{body:'[]'}];throw Object.assign(new Error('x'),{code:'XX000'});}return (await db.query(text,values)).rows;});};
 try{
  const ids=(await db.query("select p.id::int id from ledger_payables p join ledger_transactions t on t.id=p.expense_transaction_id where p.status<>'cancelled' and t.status='confirmed' order by p.id")).rows.map(r=>r.id);
  const log=console.error;console.error=()=>{};
  try{
   for(const patch of [{table:'ledger_payables'},{table:'ledger_payables',nth:1},{table:'ledger_payable_allocations'},{table:'ledger_payable_allocations',nth:1},{table:'ledger_transactions',match:t=>t.includes('ANY')},{table:'ledger_transactions',match:t=>t.includes('ANY'),empty:true}]){
    const r=await payablesRoute(api(patch))('?month=2026-12');assert.deepEqual([r.status,JSON.parse(r.text)],[500,{ok:false,code:'PAYABLES_LOAD_FAILED'}],JSON.stringify({...patch,match:undefined}));
   }
  }finally{console.error=log;}
  for(const count of [2000,1001,1000,999]){
   await db.exec('begin');
   await db.query('delete from ledger_payable_allocations where payable_id>$1',[ids[count-1]]);await db.query('delete from ledger_payables where id>$1',[ids[count-1]]);
   const old=await payablesRoute(api(),{source:before})('?month=2026-12'),next=await payablesRoute(api())('?month=2026-12');
   assert.equal(next.status,200);assert.deepEqual(JSON.parse(next.text),JSON.parse(old.text),String(count));
   await db.exec('rollback');
  }
 }finally{await db.close();}
});
