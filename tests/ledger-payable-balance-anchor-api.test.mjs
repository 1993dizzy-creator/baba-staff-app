import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import * as crypto from 'node:crypto';
import ts from 'typescript';
import React from 'react';
import * as runtime from 'react/jsx-runtime';
import {renderToStaticMarkup} from 'react-dom/server';
import * as payables from '../lib/ledger/payables.ts';
import * as verification from '../lib/ledger/payment-verification.ts';
import * as settlement from '../lib/ledger/settlement-periods.ts';
import * as businessTime from '../lib/common/business-time.ts';
import * as effectiveRevenue from '../lib/ledger/effective-revenue.ts';
import * as summaryModule from '../lib/ledger/summary.ts';
import * as closeRevenue from '../lib/ledger/month-close-revenue.ts';

function load(path,deps){
 const testModule={exports:{}};
 const code=ts.transpileModule(readFileSync(path,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 new Function('require','module','exports',code)(name=>{assert.ok(name in deps,'unexpected dependency '+name);return deps[name]},testModule,testModule.exports);
 return testModule.exports;
}
const anchor={id:1,party_id:5,business_date:'2026-11-17',owner_balance:4982000,app_balance:4647952,adjustment_amount:334048,evidence_kind:'owner_confirmation',source_unverified:true,evidence_reference:'Owner instruction; supplier statement unavailable',created_at:'2026-11-19T07:00:00Z'};

function app({missing=false,anchorError=null,later=false,backdated=false,denied=false,converted=false,settlementMissing=false,periodic=false,trungDong=false}={}){
 const source=(id,party,amount,date)=>({id,party_id:party,original_amount:amount,status:'unpaid',created_at:date+'T12:00:00Z',due_date:null,party:{name:party===5?'Coca-Cola':'Other'},expense:{id:id+100,type:'expense',source_type:'inventory_purchase_candidate',business_date:date,status:'confirmed',source_snapshot:{},recognition_month:date.slice(0,7)+'-01',amount},allocations:[]});
 const rows=[source(1,5,backdated?4647953:4647952,'2026-11-14'),source(2,10,500000,'2026-11-10')];
 const payment={id:6000,type:'payable_payment',party_id:5,business_date:'2026-11-18',status:'confirmed',source_type:'manual',source_snapshot:{},amount:300000,allocations:[{payable_id:1,allocated_amount:300000}]};
 const allocations=later?[{id:1,payable_id:1,allocated_amount:300000,created_at:'2026-11-18T07:00:00Z',payment}]:[];
 if(later){rows.push(source(3,5,1000000,'2026-11-18'));rows[0].allocations=allocations;}
 if(converted){const row=source(4,5,334048,'2026-11-17');row.expense={...row.expense,type:'owner_payable_settlement',source_type:'owner_payable_balance_settlement',source_key:'owner-payable-anchor:1:settlement',source_snapshot:{ownerBalanceAnchorId:1,nonCash:true,sourceUnverified:true,item_name:'기준잔액 정산분',item_name_vi:'Điều chỉnh số dư công nợ'}};rows.push(row);}
 const tables={ledger_payables:rows,ledger_parties:[{id:5,name:'Coca-Cola'},{id:10,name:'Other'}],ledger_payable_allocations:allocations,ledger_payable_balance_anchors:[anchor],ledger_payable_anchor_settlements:converted?[{anchor_id:1,payable_id:4,transaction_id:104}]:[],ledger_transactions:[...rows.map(x=>x.expense),...(later?[payment]:[])]};
 if(periodic){tables.business_partner_ledger_parties=[{business_partner_id:5,ledger_party_id:5}];tables.business_partners=[{id:5,partner_type:'goods_supplier',payment_mode:'postpaid',settlement_mode:'scheduled',settlement_rule:'monthly_once',settlement_days:[0],default_payment_term_days:null}];}
 if(trungDong){
  // The 12/28 settlement next to Coca-Cola's: old rest paid, 902,100 settled, receipts of 12/29-31 open.
  const transfer={id:6790,type:'payable_payment',party_id:12,business_date:'2026-12-31',status:'confirmed',source_type:'manual',source_snapshot:{prepayment:true},amount:15736000,allocations:[]};
  const add=(id,amount,date)=>{const row=source(id,12,amount,date);row.party={name:'Trung Đông'};rows.push(row);return row;};
  const pay=(row,amount)=>{const item={id:row.id,payable_id:row.id,allocated_amount:amount,created_at:'2027-01-01T12:00:00Z',payment:transfer};row.allocations=[item];allocations.push(item);transfer.allocations.push({payable_id:row.id,allocated_amount:amount});};
  pay(add(2407,400,'2026-11-25'),400);pay(add(3150,15287500,'2026-12-28'),15287500);
  add(3163,214000,'2026-12-29');add(3186,450000,'2026-12-30');add(3201,606000,'2026-12-31');
  const row=add(4000,902100,'2026-12-28');pay(row,448100);
  row.expense={...row.expense,type:'owner_payable_settlement',source_type:'owner_payable_balance_settlement',source_key:'owner-payable-anchor:party-12:2026-12-28:settlement',source_snapshot:{ownerBalanceAnchorId:2,nonCash:true,sourceUnverified:true,item_name:'기준잔액 정산분',item_name_vi:'Điều chỉnh số dư công nợ'}};
  tables.ledger_payable_allocations=allocations;tables.ledger_parties.push({id:12,name:'Trung Đông'});
  tables.ledger_transactions=[...rows.map(x=>x.expense),transfer];
  tables.ledger_payable_balance_anchors=[anchor,{id:2,party_id:12,business_date:'2026-12-28',owner_balance:454000,app_balance:-448100,adjustment_amount:902100,evidence_kind:'owner_confirmation',source_unverified:true,evidence_reference:'Owner',created_at:'2027-01-01T12:00:00Z',...(trungDong==='changed'?{owner_balance:454001}:{})}];
  if(trungDong!=='unlinked')tables.ledger_payable_anchor_settlements.push({anchor_id:2,payable_id:4000,transaction_id:4100});
 }
 const client={from(table){
  const filters=[],paths=[];let from=0,to=999,single=false;
  const field=(row,key)=>key.split('.').reduce((v,k)=>v?.[k],row);
  const q={select(columns){for(const [,alias,key] of String(columns??'').matchAll(/(\w+):source_snapshot->(\w+)/g))paths.push([alias,key]);return q},order(){return q},range(a,b){from=a;to=b;return q},maybeSingle(){single=true;return q},
   eq(k,v){filters.push(r=>field(r,k)===v);return q},neq(k,v){filters.push(r=>field(r,k)!==v);return q},
   lt(k,v){filters.push(r=>field(r,k)<v);return q},gt(k,v){filters.push(r=>field(r,k)>v);return q},lte(k,v){filters.push(r=>field(r,k)<=v);return q},
   in(k,v){filters.push(r=>v.includes(field(r,k)));return q},or(){return q},
   then(resolve,reject){
    const error=table==='ledger_payable_anchor_settlements'&&settlementMissing?{code:'PGRST205',message:"Could not find the table 'public.ledger_payable_anchor_settlements' in schema cache"}:table==='ledger_payable_balance_anchors'?(anchorError??(missing?{code:'PGRST205',message:"Could not find the table 'public.ledger_payable_balance_anchors' in schema cache"}:null)):null;
    const data=(tables[table]??[]).filter(r=>filters.every(f=>f(r))).slice(from,to+1).map(r=>{if(!paths.length)return r;const own=x=>x?.source_snapshot?{...x,...Object.fromEntries(paths.map(([alias,key])=>[alias,x.source_snapshot[key]??null]))}:x;return {...r,expense:own(r.expense),payment:own(r.payment)}});
    return Promise.resolve({data:error?null:single?data[0]??null:data,error}).then(resolve,reject);
   }};return q;
 },rpc:async()=>({data:{},error:null})};
 const anchorData=load('lib/ledger/payable-balance-anchor-data.ts',{'@/lib/supabase/server':{supabaseServer:client}});
 const deps={
  '@/lib/supabase/server':{supabaseServer:client},'@/lib/ledger/payables':payables,'@/lib/ledger/payment-verification':verification,
  '@/lib/ledger/settlement-periods':settlement,'@/lib/common/business-time':businessTime,
  '@/lib/ledger/payable-balance-anchor-data':anchorData,'@/lib/ledger/inventory-display':{withInventoryDisplay:async r=>r},
  '@/lib/ledger/server':{requireLedgerActor:async()=>denied?{response:Response.json({ok:false},{status:403})}:{actor:{id:2}},ledgerJson:(body,status=200)=>Response.json(body,{status})},
 };
 const list=load('app/api/admin/ledger/payables/route.ts',deps);
 const detail=load('app/api/admin/ledger/payables/[partyId]/route.ts',deps);
 const monthClose=load('lib/ledger/month-close.ts',{
  ...deps,'server-only':{},'./effective-revenue':effectiveRevenue,'./summary':summaryModule,'./month-close-revenue':closeRevenue,'node:crypto':crypto,
  '@/lib/ledger/month-close-card':{calculateMonthCloseCardSnapshot:()=>({})},
  '@/lib/ledger/month-close-operating':{calculateMonthCloseOperatingSummary:()=>({revenue:{total:0},expense:{total:0,attributedCardDifference:0},operatingResult:0})},
  '@/lib/ledger/fund-account-view':{fundMovementInScope:()=>true},
  '@/lib/ledger/card-settlement-data':{loadCardRows:async query=>(await query(0,999)).data},
  '@/lib/ledger/card-settlements':{cardFeeRowsAsAllocationLines:()=>[],cardMoney:Number},
 });
 return {anchorData,list:async query=>list.GET(new Request('http://local/api/admin/ledger/payables'+query)),detail:async party=>detail.GET(new Request('http://local'),{params:Promise.resolve({partyId:String(party)})}),snapshot:monthClose.buildMonthCloseSnapshot};
}

for(const later of [false,true])test(`actual dashboard/list, party detail, history and month-close share total (later=${later})`,async()=>{
 const a=app({later});
 const list=await (await a.list('?month=2026-11')).json(),detail=await (await a.detail(5)).json(),snapshot=await a.snapshot('2026-11');
 const expected=later?5682000:4982000;
 assert.equal(list.parties.find(p=>p.partyId===5).closingOutstanding,expected);
 assert.equal(detail.totalOutstanding,expected);assert.equal(snapshot.payables.byParty.find(p=>p.partyId===5).outstanding,expected);
 assert.equal(snapshot.payables.totalOutstanding,list.totalOutstanding);
 assert.equal(detail.payables.reduce((s,p)=>s+p.outstandingAmount,0),expected-334048);
 assert.equal(detail.balanceAnchors.length,1);assert.equal(snapshot.payables.balanceAnchors.length,1);
 assert.equal((await (await a.detail(10)).json()).totalOutstanding,500000);
 const history=await (await a.list('?month=2026-11&historyPartyId=5')).json();assert.equal(history.totalOutstanding,expected);assert.equal(history.balanceAnchors.length,1);
 const day=await (await a.list('?asOf=2026-11-17')).json();assert.equal(day.parties.find(p=>p.partyId===5).outstandingAmount,4982000);
 const prior=await (await a.list('?asOf=2026-11-16')).json();assert.equal(prior.parties.find(p=>p.partyId===5).outstandingAmount,4647952);
 const old=await a.snapshot('2026-10');assert.equal(old.payables.balanceAnchors,undefined);
});

test('missing structure is compatible on every read path; permission faults do not silently drop the anchor',async()=>{
 const old=app({missing:true});
 assert.equal((await old.list('?month=2026-11')).status,200);
 assert.equal((await (await old.detail(5)).json()).totalOutstanding,4647952);
 assert.equal((await old.snapshot('2026-11')).payables.totalOutstanding,5147952);
 assert.deepEqual(await old.anchorData.loadPayableBalanceAnchors(),{data:[],error:null});
 assert.equal(old.anchorData.isMissingPayableBalanceAnchorTable({code:'42P01',message:'relation public.other_table does not exist'}),false);
 assert.equal(old.anchorData.isMissingPayableBalanceAnchorTable({code:'42501',message:'permission denied for ledger_payable_balance_anchors'}),false);
 const denied=app({denied:true});assert.equal((await denied.list('')).status,403);assert.equal((await denied.detail(5)).status,403);
 const bad=app({anchorError:{code:'42501',message:'permission denied for ledger_payable_balance_anchors'}});
 assert.equal((await bad.list('?month=2026-11')).status,500);assert.equal((await bad.detail(5)).status,500);await assert.rejects(bad.snapshot('2026-11'),/ANCHOR_LOAD_FAILED/);
});

test('backdated drift is an explicit HOLD, never a misleading raw total',async()=>{
 const a=app({backdated:true});
 for(const response of [await a.list('?month=2026-11'),await a.detail(5)]){
  assert.equal(response.status,500);assert.equal((await response.json()).code,'PAYABLE_BALANCE_ANCHOR_BASELINE_DRIFT');
 }
 await assert.rejects(a.snapshot('2026-11'),/BASELINE_DRIFT/);
});

for(const later of [false,true])test(`converted anchor: total equals selectable invoices in actual list/detail/close handlers (later=${later})`,async()=>{
 const a=app({converted:true,later,periodic:true}),before=app({later,periodic:true});
 const list=await (await a.list('?month=2026-11')).json(),detail=await (await a.detail(5)).json(),close=await a.snapshot('2026-11');
 const expected=later?5682000:4982000;
 assert.equal(detail.totalOutstanding,expected);assert.equal(detail.payables.reduce((sum,p)=>sum+p.outstandingAmount,0),expected);
 assert.equal(list.parties.find(p=>p.partyId===5).closingOutstanding,expected);
 assert.equal(close.payables.byParty.find(p=>p.partyId===5).outstanding,expected);
 assert.equal(list.totalOutstanding,close.payables.totalOutstanding);
 const actualParty=list.parties.find(p=>p.partyId===5),beforeParty=(await (await before.list('?month=2026-11')).json()).parties.find(p=>p.partyId===5);
 assert.equal(actualParty.periodPurchases,beforeParty.periodPurchases);
 assert.equal(actualParty.settlementPeriods.reduce((sum,p)=>sum+p.remainingAmount,0),expected);
 assert.equal(actualParty.settlementPeriods.reduce((sum,p)=>sum+p.purchaseAmount,0),beforeParty.settlementPeriods.reduce((sum,p)=>sum+p.purchaseAmount,0));
 assert.equal(detail.payables.find(p=>p.id===4).expense.source_snapshot.item_name,'기준잔액 정산분');
 assert.equal((await (await a.list('?asOf=2026-11-17')).json()).parties.find(p=>p.partyId===5).outstandingAmount,4982000);
 const history=await (await a.list('?month=2026-11&historyPartyId=5')).json();assert.equal(history.totalOutstanding,expected);
 assert.equal(history.historyPayables.reduce((sum,p)=>sum+p.outstandingAmount,0),expected);
});

test('Trung Dong settlement: list, detail, history and month close show 1,724,000 and leave Coca-Cola as it was',async()=>{
 const a=app({converted:true,trungDong:true}),plain=app({converted:true}),of=(body,id)=>body.parties.find(p=>p.partyId===id);
 const json=async response=>{assert.equal(response.status,200);return response.json()};
 const list=await json(await a.list('?month=2026-12')),detail=await json(await a.detail(12)),close=await a.snapshot('2026-12'),history=await json(await a.list('?month=2026-12&historyPartyId=12'));
 for(const total of [of(list,12).closingOutstanding,detail.totalOutstanding,history.totalOutstanding,close.payables.byParty.find(p=>p.partyId===12).outstanding,of(await json(await a.list('')),12).outstandingAmount])assert.equal(total,1724000);
 assert.equal(close.payables.totalOutstanding,list.totalOutstanding);
 // What can be chosen for payment is exactly what is owed.
 assert.deepEqual(detail.payables.filter(p=>p.outstandingAmount>0).map(p=>[p.id,p.outstandingAmount]),[[3163,214000],[3186,450000],[3201,606000],[4000,454000]]);
 const row=detail.payables.find(p=>p.id===4000);assert.equal(row.expense.type,'owner_payable_settlement');assert.equal(row.paidAmount,448100);
 assert.equal(of(list,12).periodBalanceAdjustment,902100);assert.equal(of(list,12).periodPurchases,15287500+1270000,'not a purchase');
 assert.equal(of(list,12).settlementPeriods,null,'paid ad hoc: no settlement periods, before and after');
 assert.equal(of(list,5).periodBalanceAdjustment,undefined,'no adjustment of another party');
 for(const query of ['?month=2026-11','?month=2026-12','?asOf=2026-11-17',''])assert.deepEqual(of(await json(await a.list(query)),5),of(await json(await plain.list(query)),5),query);
 assert.deepEqual(await json(await a.detail(5)),await json(await plain.detail(5)));
 assert.equal(of(await json(await a.list('?month=2026-11')),12).closingOutstanding,400,'the closed month keeps its balance');
 assert.equal((await a.snapshot('2026-11')).payables.balanceAnchors.length,1);
});

test('a Trung Dong balance without its payable, or with other amounts, is a HOLD',async()=>{
 for(const trungDong of ['unlinked','changed']){
  const a=app({converted:true,trungDong});
  assert.equal((await a.list('?month=2026-12')).status,500);assert.equal((await a.detail(12)).status,500);
  await assert.rejects(a.snapshot('2026-12'),/INVALID/);assert.equal((await a.detail(5)).status,200);
 }
});

test('new app remains compatible before conversion migration; missing mapping after conversion is HOLD',async()=>{
 const old=app({settlementMissing:true});
 assert.equal((await old.list('?month=2026-11')).status,200);
 assert.equal((await (await old.detail(5)).json()).totalOutstanding,4982000);
 assert.equal((await old.snapshot('2026-11')).payables.totalOutstanding,5482000);
 const unsafe=app({converted:true,settlementMissing:true});
 assert.equal((await unsafe.list('?month=2026-11')).status,500);
 assert.equal((await unsafe.detail(5)).status,500);
 await assert.rejects(unsafe.snapshot('2026-11'),/OWNER_PAYABLE_SETTLEMENT_INVALID/);
});

test('the existing four totals hide internal Owner adjustment UI and keep conditional prepayment display',()=>{
 const source=readFileSync('app/(protected)/admin/ledger/entries/page.tsx','utf8');
 const ast=ts.createSourceFile('page.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 const nodes=ast.statements.filter(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='PayableMonthTotals');
 const code=ts.transpileModule(nodes.map(n=>n.getText(ast)).join('\n')+'\nexport {PayableMonthTotals}',{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS}}).outputText;
 const testModule={exports:{}};new Function('require','module','exports','styles','money',code)(()=>runtime,testModule,testModule.exports,{},String);
 assert.doesNotMatch(source,/PayableBalanceAnchorNote|Owner 확인 기준잔액 조정|차이 원천 미확인/);
 for(const vi of [false,true])for(const closingOutstanding of [4982000,101667900]){
  const summary={openingOutstanding:4647952,periodPurchases:0,periodPayments:0,periodBalanceAdjustment:334048,closingOutstanding};
  const render=summary=>renderToStaticMarkup(React.createElement(testModule.exports.PayableMonthTotals,{summary,vi}));
  const totals=render(summary);
  assert.equal((totals.match(/<dt>/g)??[]).length,4);assert.match(totals,new RegExp(String(closingOutstanding)));
  assert.doesNotMatch(totals,/Owner|334048|<input|<button|<select/);
  assert.equal((render({...summary,periodPrepaymentApplied:100000}).match(/<dt>/g)??[]).length,5);
  assert.equal(summary.periodBalanceAdjustment,334048,'UI never changes the accounting response');
 }
});
