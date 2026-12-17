import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import ts from 'typescript';
const require=createRequire(import.meta.url);
function fixture(revenue, { beforeCardMigration = false } = {}){
 const feeName='\uce74\ub4dc \uc815\uc0b0 \ucc28\uc561';
 const tx=(id,type,date,recognition,amount,source,movements,category='POS')=>({id,type,business_date:date,recognition_month:recognition,amount,status:'confirmed',economic_effect_sign:1,source_type:source,source_key:source==='pos_sales_daily_payment'?'pos:'+date+':card':null,category:{name:category},movements});
 const tables={ledger_transactions:[tx(1,'sales','2026-09-20','2026-09-01',100000000,'pos_sales_daily_payment',[{fund_account_id:1,amount:100000000}]),tx(2,'card_settlement_deposit','2026-09-25',null,95000000,'card_settlement_deposit',[{fund_account_id:1,amount:-95000000},{fund_account_id:2,amount:95000000}])],ledger_fund_accounts:[{id:1,code:'card_clearing',type:'card_clearing',display_name:'Card',is_active:true},{id:2,code:'baba_corporate_bank',type:'bank',display_name:'Bank',is_active:true}],ledger_card_reconciliations:[{id:1,status:'auto_allocated',deposit_date:'2026-09-25',deposit_amount:95000000,matched_gross_amount:95000000,difference_amount:0}],ledger_card_reconciliation_lines:[{id:1,pos_card_transaction_id:1,reconciliation_id:1,allocated_gross_amount:95000000,reconciliation:{status:'auto_allocated',deposit_date:'2026-09-25'}}],ledger_card_fee_closures:[],ledger_card_fee_allocation_lines:[],ledger_month_closures:[]};
 const field=(row,key)=>key.split('.').reduce((v,k)=>v?.[k],row);
 const closeCalls=[];
 const db={from(table){const filters=[];let start=0,end=999;const rows=()=> (tables[table]??[]).filter(row=>filters.every(f=>f(row)));const q={select(){return q;},order(){return q;},range(a,b){start=a;end=b;return q;},eq(k,v){filters.push(r=>field(r,k)===v);return q;},neq(k,v){filters.push(r=>field(r,k)!==v);return q;},lt(k,v){filters.push(r=>field(r,k)<v);return q;},lte(k,v){filters.push(r=>field(r,k)<=v);return q;},in(k,v){filters.push(r=>v.includes(field(r,k)));return q;},or(value){if(table==='ledger_transactions'){const match=value.match(/recognition_month\.eq\.([^,]+),business_date\.lt\.(.+)/);filters.push(r=>r.recognition_month===match[1]||r.business_date<match[2]);}return q;},maybeSingle(){return Promise.resolve({data:rows()[0]??null,error:null});},limit(n){return Promise.resolve({data:rows().slice(0,n),error:null});},then(resolve,reject){
   const result = table === 'ledger_card_sales_v1' && beforeCardMigration
     ? {data:null,error:{code:'PGRST205',message:'Missing public.ledger_card_sales_v1'}}
     : {data:rows().slice(start,end+1),error:null};
   return Promise.resolve(result).then(resolve,reject);
 }};return q;},async rpc(name,args){
   if(name==='ledger_revenue_reclass_projection_v1')return revenue ? {data:revenue.projection,error:null}
     : {data:null,error:{code:'PGRST202',message:'Could not find the function public.ledger_revenue_reclass_projection_v1(p_from, p_to) in the schema cache'}};
   if(name==='ledger_close_month_v1'){
     closeCalls.push(args);
     return {data:{status:'closed'},error:null};
   }
   if(name==='ledger_owner_financial_capacity_v1')return {data:null,error:null};
   return {data:{status:'ok',canClose:true,blockers:[],warnings:[],preflightHash:'expected',...revenue?.preflight},error:null};
 }};
 const deps={'server-only':{},'node:crypto':require('node:crypto'),'@/lib/supabase/server':{supabaseServer:db},'@/lib/ledger/server':{requireLedgerActor:async()=>({actor:{id:1}}),ledgerJson:(body,status=200)=>Response.json(body,{status})}};
 const modules=new Map();
 function load(path){
   if(modules.has(path))return modules.get(path).exports;
   const mod={exports:{}};modules.set(path,mod);
   const code=ts.transpileModule(readFileSync(path,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
   new Function('require','module','exports',code)(name=>{
     if(Object.hasOwn(deps,name))return deps[name];
     if(name.startsWith('node:'))return require(name);
     const local=name.startsWith('@/')?name.slice(2):join(dirname(path),name);
     return load(local.endsWith('.ts')?local:`${local}.ts`);
   },mod,mod.exports);
   return mod.exports;
 }
 deps['@/lib/ledger/card-settlement-data']=load('lib/ledger/card-settlement-data.ts');const snapshot=load('lib/ledger/month-close.ts');deps['@/lib/ledger/month-close']=snapshot;const route=load('app/api/admin/ledger/month-close/route.ts');
 function confirm(){tables.ledger_transactions.push(tx(3,'card_settlement_deposit','2026-10-02',null,2850000,'card_settlement_deposit',[{fund_account_id:1,amount:-2850000},{fund_account_id:2,amount:2850000}]),tx(4,'expense_recognition','2026-10-02','2026-09-01',2150000,'card_fee_month_close',[{fund_account_id:1,amount:-2150000}],feeName));tables.ledger_card_reconciliation_lines.push({id:2,pos_card_transaction_id:1,reconciliation_id:2,allocated_gross_amount:2850000,reconciliation:{status:'auto_allocated',deposit_date:'2026-10-02'}});tables.ledger_card_fee_closures.push({id:1,fee_month:'2026-09-01',fee_amount:2150000,status:'confirmed',confirmed_at:'2026-10-02T05:00:00Z',confirmed_by:1,expense_transaction_id:4,finalization_business_date:'2026-10-02'});tables.ledger_card_fee_allocation_lines.push({id:1,closure_id:1,pos_card_transaction_id:1,allocated_fee_amount:2150000,closure:tables.ledger_card_fee_closures[0]});}
 function cancel(){tables.ledger_card_fee_closures[0].status='cancelled';const reversal=structuredClone(tables.ledger_transactions[3]);reversal.id=5;reversal.economic_effect_sign=-1;reversal.source_type='card_fee_month_close_reversal';reversal.movements[0].amount=2150000;tables.ledger_transactions.push(reversal);}
 return {tables,snapshot,route,confirm,cancel,closeCalls};
}

test('month-close reads verified manual card gross while retaining POS totals before migration', async () => {
 const before = fixture(undefined, { beforeCardMigration:true });
 const current = fixture();
 const manual = { id:7,type:'income',business_date:'2026-09-22',recognition_month:'2026-09-01',
   amount:4000000,status:'confirmed',economic_effect_sign:1,source_type:'manual',movements:[{fund_account_id:1,amount:4000000}] };
 before.tables.ledger_transactions.push(manual);
 current.tables.ledger_transactions.push(manual);
 current.tables.ledger_card_sales_v1 = [manual];
 const oldSnapshot = await before.snapshot.buildMonthCloseSnapshot('2026-09');
 const newSnapshot = await current.snapshot.buildMonthCloseSnapshot('2026-09');
 assert.equal(oldSnapshot.card.unsettledGross,5000000);
 assert.equal(newSnapshot.card.unsettledGross,9000000);
 assert.deepEqual(oldSnapshot.funds,newSnapshot.funds);
 assert.deepEqual(oldSnapshot.operatingResult,newSnapshot.operatingResult);
});
test('real snapshot builder and closed GET preserve September holdings/hash, suppress expected fee drift, and recognize no October fee',async()=>{
 const f=fixture();const stored=await f.snapshot.buildMonthCloseSnapshot('2026-09');const hash=f.snapshot.snapshotHash(stored);f.tables.ledger_month_closures.push({id:1,month:'2026-09-01',status:'closed',revision:1,summary_snapshot:structuredClone(stored),snapshot_hash:hash});const original=structuredClone(f.tables.ledger_month_closures);f.confirm();
 const september=await f.snapshot.buildMonthCloseSnapshot('2026-09'),october=await f.snapshot.buildMonthCloseSnapshot('2026-10');assert.deepEqual(september.funds,stored.funds);assert.equal(september.card.unsettledGross,stored.card.unsettledGross);assert.equal(september.operatingResult.operatingProfit,stored.operatingResult.operatingProfit-2150000);assert.equal(september.expense.total,2150000);assert.equal(october.expense.total,0);
 const response=await f.route.GET(new Request('http://localhost/api/admin/ledger/month-close?month=2026-09'));assert.equal(response.status,200);const body=await response.json();assert.equal(body.snapshotDrift,false);assert.equal(body.cardFeeStatus,'confirmed');assert.equal(body.finalizedOperatingResult.expense,2150000);assert.deepEqual(f.tables.ledger_month_closures,original);assert.equal(body.closure.snapshot_hash,hash);
 f.tables.ledger_transactions[1].movements[1].amount+=1;const drift=await (await f.route.GET(new Request('http://localhost/?month=2026-09'))).json();assert.equal(drift.snapshotDrift,true);assert.deepEqual(f.tables.ledger_month_closures,original);
});

test('automatic fee cancellation has no net historical expense or error snapshot drift',async()=>{
 const f=fixture(),stored=await f.snapshot.buildMonthCloseSnapshot('2026-09');f.tables.ledger_month_closures.push({id:1,month:'2026-09-01',status:'closed',summary_snapshot:structuredClone(stored),snapshot_hash:f.snapshot.snapshotHash(stored)});const original=structuredClone(f.tables.ledger_month_closures);f.confirm();f.cancel();
 const summary=await f.snapshot.buildMonthCloseSnapshot('2026-09');assert.deepEqual(summary.funds,stored.funds);assert.equal(summary.expense.total,0);assert.equal((await f.snapshot.buildMonthCloseSnapshot('2026-10')).expense.total,0);
 const response=await (await f.route.GET(new Request('http://localhost/?month=2026-09'))).json();assert.equal(response.snapshotDrift,false);assert.deepEqual(f.tables.ledger_month_closures,original);
});

test('month close refuses a projection newer than its preflight or stores matching sales-only and inclusive results',async()=>{
 const revenue={projection:[{id:52,transactionId:7,originalType:'income',originalRecognitionMonth:'2026-09-01',
   businessDate:'2026-09-12',recognitionMonth:'2026-09-01',salesAmount:1000,paymentSwitchAmount:0,remainingAmount:500,evidence:'fixture'}],
   preflight:{revenueReclassDigest:''}};
 const f=fixture(revenue);
 f.tables.ledger_transactions.push({id:7,type:'income',business_date:'2026-09-12',recognition_month:'2026-09-01',
   amount:1500,status:'confirmed',economic_effect_sign:1,source_type:'manual',movements:[]});
 const close=()=>f.route.POST(new Request('http://localhost/',{method:'POST',
   body:JSON.stringify({month:'2026-09',expectedPreflightHash:'expected'})}));
 let response=await close();
 assert.equal(response.status,409);
 assert.equal((await response.json()).code,'LEDGER_CLOSE_PREFLIGHT_STALE');
 assert.equal(f.closeCalls.length,0);
 revenue.preflight.revenueReclassDigest='52';
 response=await close();
 assert.equal(response.status,201);
 const summary=f.closeCalls[0].p_summary_snapshot;
 assert.equal(summary.revenue.total,100001000);
 assert.equal(summary.operatingResult.operatingProfit,100001000);
 assert.equal(summary.operatingResult.otherIncome,500);
 assert.equal(summary.operatingResult.incomeInclusiveProfit,100001500);
});

test('migrated empty months show both profit figures while a legacy closed snapshot keeps its hash',async()=>{
 const f=fixture({projection:[],preflight:{revenueReclassDigest:''}});
 const archived=await f.snapshot.buildMonthCloseSnapshot('2026-09');
 const hash=f.snapshot.snapshotHash(archived);
 const request=()=>f.route.GET(new Request('http://localhost/?month=2026-09'));
 const preview=await (await request()).json();
 assert.equal(preview.summary.operatingResult.otherIncome,0);
 assert.equal(preview.summary.operatingResult.incomeInclusiveProfit,100000000);
 f.tables.ledger_month_closures.push({id:1,month:'2026-09-01',status:'closed',summary_snapshot:archived,snapshot_hash:hash});
 const closed=await (await request()).json();
 assert.equal(closed.snapshotDrift,false);
 assert.equal(closed.closure.snapshot_hash,hash);
 assert.deepEqual(closed.closure.summary_snapshot,JSON.parse(JSON.stringify(archived)));
});

test('November month-close snapshot preserves the audited investment basis through reclassification and reversal', async () => {
 const month = '2026-11';
 const recognitionMonth = `${month}-01`;
 const revenue = { projection: [], preflight: { revenueReclassDigest: '' } };
 const f = fixture(revenue);
 // The supplied cumulative total is one synthetic signed investment input.
 f.tables.ledger_owner_investments = [{ id: 1, participant_id: 1, signed_amount: 2_554_689_000 }];
 const pending = [[5426, '2026-11-24', 13_000_000], [5465, '2026-11-27', 627_000]].map(([id, date, amount]) => {
   f.tables.ledger_transactions.push({ id, type: 'income', business_date: date, recognition_month: recognitionMonth,
     amount, status: 'confirmed', economic_effect_sign: 1, source_type: 'manual', movements: [{ fund_account_id: 2, amount }] });
   return { id, transactionId: id, originalType: 'income', originalRecognitionMonth: recognitionMonth,
     businessDate: date, recognitionMonth, salesAmount: amount, paymentSwitchAmount: 0, remainingAmount: 0, evidence: `Fixture ${id}` };
 });
 const original = structuredClone(f.tables);
 const read = async () => {
   const response = await f.route.GET(new Request(`http://localhost/?month=${month}`));
   assert.equal(response.status, 200);
   const body = await response.json();
   assert.equal(body.preflight.canClose, true);
   return body.summary;
 };
 const before = await read();
 revenue.projection.push(...pending);
 revenue.preflight.revenueReclassDigest = '5426,5465';
 const applied = await read();
 revenue.projection.length = 0;
 revenue.preflight.revenueReclassDigest = '';
 const reversed = await read();
 assert.equal(before.owners.investmentBasis, 2_554_689_000);
 assert.equal(before.operatingResult.otherIncome - applied.operatingResult.otherIncome, 13_627_000);
 assert.equal(applied.operatingResult.revenue - before.operatingResult.revenue, 13_627_000);
 assert.deepEqual(applied.owners, before.owners);
 assert.deepEqual(applied.funds, before.funds);
 assert.deepEqual(reversed, before);
 assert.deepEqual(f.tables, original);
});
