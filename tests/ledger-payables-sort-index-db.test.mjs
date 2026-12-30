// BABA-DB-PERF-06-A: the new sort index may change how rows are found, never which rows, their order or any amount.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {OFFSET_ROUTE,SCHEMA,seed,dataApi,payablesRoute} from './helpers/ledger-payables-sql-fixture.mjs';

const file=readdirSync('supabase/migrations').find(name=>name.endsWith('_ledger_payables_created_order_index.sql'));
const MIGRATION=readFileSync('supabase/migrations/'+file,'utf8');
const INDEX='ledger_payables_created_id_idx';
async function request(db,query,options){
 const reads=[],route=payablesRoute(dataApi(async({text,values})=>(await db.query(text,values)).rows,read=>reads.push(read)),{source:OFFSET_ROUTE(),...options});
 return {...await route(query),reads,payables:reads.filter(r=>r.table==='ledger_payables')};
}
const eligible=async(db,where='true')=>(await db.query(`select p.id::int id from ledger_payables p join ledger_transactions t on t.id=p.expense_transaction_id
 where p.status<>'cancelled' and t.status='confirmed' and ${where} order by p.created_at desc,p.id`)).rows.map(r=>r.id);

test('complete API responses are byte-identical before and after the index, for every view and as-of date',async t=>{
 const db=new PGlite();await db.exec(SCHEMA);await seed(db,3019);
 try{
  const queries=['','?month=2026-12','?month=2026-11','?month=2026-10','?month=2026-08','?month=2026-07','?month=2026-11&asOf=2026-11-17','?month=2026-11&asOf=2026-11-20',
   '?month=2026-12&historyPartyId=12','?month=2026-10&historyPartyId=15','?month=2026-11&historyPartyId=5','?month=2026-11&historyPartyId=999','?month=bad','?asOf=2026-02-30'];
  // The other readers of this table keep their own order: month close (lib/ledger/month-close.ts) and party detail.
  const others=async()=>{const api=dataApi(async({text,values})=>(await db.query(text,values)).rows),out=[];
   for(const end of ['2026-09-01','2026-12-01','2027-01-01'])for(const from of [0,1000,2000]){const r=await api.from('ledger_payables')
     .select('id,party_id,original_amount,status,expense:ledger_transactions!inner(id,type,source_type,source_key,business_date,status,source_snapshot),party:ledger_parties(name)')
     .neq('status','cancelled').eq('expense.status','confirmed').lt('expense.business_date',end).order('id').range(from,from+999);assert.equal(r.error,null);out.push(r.data);}
   for(const party of [5,12,15,9]){const r=await api.from('ledger_payables').select('id,party_id,original_amount,due_date,status,created_at,expense:ledger_transactions(id,type,business_date,status)')
     .eq('party_id',party).neq('status','cancelled').order('created_at',{ascending:false}).order('id').range(0,999);assert.equal(r.error,null);assert.ok(r.data.length);out.push(r.data);}
   return JSON.stringify(out);};
  const before=[],othersBefore=await others();for(const query of queries)before.push(await request(db,query));
  await db.exec(MIGRATION);
  const after=[];for(const query of queries)after.push(await request(db,query));
  assert.equal(await others(),othersBefore,'month-close and party-detail reads');
  queries.forEach((query,i)=>{
   assert.equal(after[i].status,before[i].status,query);assert.equal(after[i].text,before[i].text,query);
   assert.deepEqual(after[i].reads.map(r=>[r.table,r.from,r.data.length]),before[i].reads.map(r=>[r.table,r.from,r.data.length]),query);
  });
  // The fixture really exercises the contracts it claims to protect.
  const current=JSON.parse(after[0].text),december=JSON.parse(after[1].text),october=JSON.parse(after[3].text);
  assert.equal(after[0].status,200);assert.ok(current.totalOutstanding>0);assert.ok(current.verification.items?.length>0||current.verification.length>0,'payment verification items');
  assert.ok(october.totalOutstanding>0&&october.totalOutstanding!==december.totalOutstanding,'past month is as-of that month');
  assert.ok(current.parties.some(p=>p.settlementPeriods?.length),'settlement periods');
  assert.deepEqual([6,7].map(i=>JSON.parse(after[i].text).parties.find(p=>p.partyId===5).outstandingAmount),[4982000,4882000],'balance anchor and later prepayment');
  const history=JSON.parse(after[8].text).historyPayables;assert.ok(history.length>1000);
  assert.deepEqual([...new Set(history.map(r=>r.settlementStatus))].sort(),['paid','partial','unpaid']);
  assert.equal(after[12].status,400);assert.equal(after[13].status,400);
  // Independent order oracle, including the 317 rows that share one created_at.
  assert.deepEqual(after[0].payables.flatMap(r=>r.data.map(x=>x.id)),await eligible(db));
  assert.deepEqual(after[3].payables.flatMap(r=>r.data.map(x=>x.id)),await eligible(db,"t.business_date<'2026-11-01'"));
  t.diagnostic(`outstanding current=${current.totalOutstanding} 2026-10=${october.totalOutstanding}; ${queries.length} responses identical`);
 }finally{await db.close();}
});

test('page boundaries 999/1000/1001/3000/3001: no row is lost, repeated or reordered',async()=>{
 const db=new PGlite();await db.exec(SCHEMA);await seed(db,3600);
 // Cutting rows would remove the frozen baseline the anchor contract checks; anchors are covered above.
 await db.exec('delete from ledger_payable_balance_anchors');
 try{
  const all=await eligible(db);assert.ok(all.length>3001);
  const snapshots=new Map();
  for(const phase of ['before','after']){
   if(phase==='after')await db.exec(MIGRATION);
   for(const size of [999,1000,1001,3000,3001]){
    await db.query("update ledger_transactions set status='draft' where id=any($1)",[all.slice(size)]);
    const result=await request(db,'');assert.equal(result.status,200);
    const ids=result.payables.flatMap(r=>r.data.map(x=>x.id));
    assert.deepEqual(ids,all.slice(0,size));assert.equal(new Set(ids).size,size);
    assert.equal(result.payables.length,Math.floor(size/1000)+1);
    if(phase==='before')snapshots.set(size,result.text);else assert.equal(result.text,snapshots.get(size));
    await db.query("update ledger_transactions set status='confirmed' where id=any($1)",[all.slice(size)]);
   }
  }
 }finally{await db.close();}
});

test('the migration only adds one plain index; authorization and read errors behave as before',async()=>{
 const db=new PGlite();await db.exec(SCHEMA);await seed(db,60);
 try{
  const indexes=async()=>(await db.query("select indexname,indexdef from pg_indexes where tablename='ledger_payables' order by 1")).rows;
  const before=await indexes();await db.exec(MIGRATION);const after=await indexes();
  assert.deepEqual(after.filter(i=>i.indexname!==INDEX),before);
  assert.equal(after.find(i=>i.indexname===INDEX).indexdef,`CREATE INDEX ${INDEX} ON public.ledger_payables USING btree (created_at DESC, id)`);
  await assert.rejects(db.exec(MIGRATION),/already exists/);await db.exec('rollback');
  const denied=await request(db,'',{denied:true});assert.equal(denied.status,403);assert.equal(denied.reads.length,0);
  await db.exec('alter table ledger_payables rename to hidden_payables');
  const log=console.error;console.error=()=>{};
  try{const failed=await request(db,'');assert.equal(failed.status,500);assert.equal(JSON.parse(failed.text).code,'PAYABLES_LOAD_FAILED');}finally{console.error=log;}
 }finally{await db.close();}
});
