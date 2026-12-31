import assert from 'node:assert/strict';
import test from 'node:test';
import {loadTs,nextMock} from './helpers/sales-auth-harness.mjs';
const quantity=loadTs('lib/sales/receipt-quantity.ts');
const financials=loadTs('lib/sales/receipt-financials.ts');
const split=loadTs('lib/sales/receipt-split-payment.ts');
const auth={requireRole:async()=>({ok:true,actor:{id:1,username:'owner',role:'owner'}})};
const product={id:1,source:"cukcuk",branch_id:"branch-a",pos_item_id:'item',item_code:'ETC3',item_name:'Item',unit_price:100000,tax_rate:8,item_type:1,raw_json:{}};
const current={id:10,quantity:1,unit_price:100000,discount_amount:0,tax_rate:10,ref_detail_type:1,is_option:false,is_excluded:false};
function fixture(originalQuantity=1){
 const writes=[],rpcs=[];
 const db={from(table){
  let operation='select', nativeLine=false;
  const result=()=>({data:operation==='insert'&&table==='pos_sales_receipts'?{id:1}
    :table==='pos_product_vat_evidence'?[{product_id:1,receipt_ref_id:'native',observed_at:'2026-12-01T12:00:00Z',rates:[8]}]
    :table==='pos_sales_receipts'&&operation==='select'?[{id:2,branch_id:'branch-a',ref_id:'native',ref_date:'2026-12-01T12:00:00Z',is_modified:false,raw_json:{Details:[{RefDetailID:'p',ItemID:'item',TaxRate:8}]}}]
    :table==='pos_products'?[product]:table==='pos_sales_receipt_lines'?(nativeLine?[{...current,tax_rate:8,final_amount:100000,receipt_id:2,receipt_ref_id:'native',ref_detail_id:'p',ref_date:'2026-12-01T12:00:00Z',item_id:'item',item_code:'ETC3',is_canceled:false,payment_status:3,raw_json:{RefDetailID:'p',ItemID:'item',TaxRate:8}}]:[{...current,quantity:originalQuantity}]):operation==='select'?[]:null,error:null});
  const q={select(){return q},eq(column){if(table==='pos_sales_receipt_lines'&&column==='source')nativeLine=true;return q},in(){return q},order(){return q},like(){return q},limit(){return q},gte(){return q},lte(){return q},
   insert(value){operation='insert';writes.push([table,value]);return q},update(){operation='update';return q},
   single:async()=>result(),maybeSingle:async()=>({data:{id:1,source:'cukcuk',ref_id:'r1',ref_date:'2026-12-01T13:00:00Z',business_date:'2026-12-01',payment_status:3,is_canceled:false,revision:0},error:null}),
   then(resolve,reject){
   const rows=result();
   if(Array.isArray(rows.data)) rows.count=rows.data.length;
   return Promise.resolve(rows).then(resolve,reject)
  }};return q;
 },async rpc(name,args){rpcs.push([name,args]);return {data:{revision:1,finalAmount:100000},error:null}}};
 const mocks={'next/server':nextMock,'@/lib/auth/server-auth':auth,'@/lib/supabase/server':{supabaseServer:db},
  '@/lib/sales/receipt-quantity':quantity,'@/lib/sales/receipt-financials':financials,'@/lib/sales/receipt-split-payment':split,
  '@/lib/sales/admin-sales-business-time':{resolveAdminSalesCutoffHour:async()=>({cutoffHour:6})},
  '@/lib/sales/receipt-edit-inventory-delta':{getReceiptEditInventoryBasis:lines=>lines.map(line=>({id:line.id})),
   hasReceiptEditInventoryLineChange:()=>false}};
 return {writes,rpcs,edit:loadTs('app/api/admin/sales/receipts/[id]/route.ts',mocks),create:loadTs('app/api/admin/sales/receipts/route.ts',mocks)};
}
const body=(extra={})=>({editIntent:"financial",expectedRevision:0,expectedNoteRevision:0,requestId:'11111111-1111-4111-8111-111111111111',taxOverrideMode:'apply',paymentMethod:'other',lines:[{mode:'update',id:10,quantity:1}],...extra});
const request=(method,body)=>new Request('http://fixture/receipts/1',{method,body:JSON.stringify(body)});
const patch=(f,b)=>f.edit.PATCH(request('PATCH',b),{params:Promise.resolve({id:'1'})});
const createBody=(quantity=1,extra={})=>({businessDate:'2026-12-01',saleTime:'20:00',paymentMethod:'other',vatEnabled:true,lines:[{productId:1,expectedTaxRate:8,quantity}],...extra});
test('create and changed existing/new edit quantities reject fractions, negatives, invalid types before writes',async()=>{
 for(const value of [0,-1,0.5,1.5,'abc','',null,true,[],9007199254740992]){
  const f=fixture();assert.equal((await f.create.POST(request('POST',createBody(value)))).status,400,`create ${value}`);
  assert.equal((await patch(f,body({lines:[{mode:'update',id:10,quantity:value}]}))).status,400,`update ${value}`);
  assert.equal((await patch(f,body({lines:[{mode:'create',clientId:'new',productId:1,expectedTaxRate:8,quantity:value}]}))).status,400,`add ${value}`);
  assert.equal(f.writes.length,0);assert.equal(f.rpcs.length,0);
 }
});
test('integer edits retain cash/other/split, manual final amount and VAT exclusion contracts',async()=>{
 for(const [method,tax,override,cash,expected] of [['cash','apply',null,250000,220000],['other','apply',null,null,220000],['split','apply',210000,null,210000],['other','exclude_all',null,null,200000]]){
  const f=fixture();const response=await patch(f,body({paymentMethod:method,taxOverrideMode:tax,finalAmountOverride:override,cashReceivedAmount:cash,splitCashAmount:100000,lines:[{mode:'update',id:10,quantity:2}]}));
  assert.equal(response.status,200,await response.text());const args=f.rpcs[0][1];
  assert.equal(args.p_lines[0].quantity,2);assert.equal(args.p_lines[0].tax_rate,10);
  assert.equal(args.p_cash_received_amount,method==='cash'?cash:expected);
  assert.equal(args.p_final_amount_override,override);assert.equal(args.p_split_cash_amount,method==='split'?100000:null);
 }
});
test('legacy POS fraction passes unchanged; changing it requires an integer; deletion needs no quantity',async()=>{
 const f=fixture(0.5);assert.equal((await patch(f,body({lines:[{mode:'update',id:10,quantity:0.5}]}))).status,200);
 assert.equal(f.rpcs[0][1].p_lines[0].quantity,0.5);
 assert.equal((await patch(f,body({lines:[{mode:'update',id:10,quantity:0.75}]}))).status,400);
 assert.equal((await patch(f,body({lines:[{mode:'delete',id:10},{mode:'create',clientId:'new',productId:1,expectedTaxRate:8,quantity:1}]}))).status,200);
 assert.equal(f.rpcs.at(-1)[1].p_lines.length,1);
});
test('manual creation keeps integer VND cash change, other payment and VAT-free adjustment',async()=>{
 for(const [method,vat,final,cash,total] of [['cash',true,undefined,120000,108000],['other',true,undefined,null,108000],['other',false,95000,null,95000]]){
  const f=fixture();const response=await f.create.POST(request('POST',createBody(1,{paymentMethod:method,vatEnabled:vat,manualFinalAmount:final,cashReceivedAmount:cash})));
  assert.equal(response.status,200,await response.text());const receipt=f.writes.find(([t])=>t==='pos_sales_receipts')[1];
  assert.equal(receipt.final_amount,total);assert.equal(receipt.vat_amount,vat?8000:0);assert.equal(receipt.return_amount,method==='cash'?12000:0);
  assert.equal(f.writes.find(([t])=>t==='pos_sales_receipt_payments')[1].amount,total);
 }
});
