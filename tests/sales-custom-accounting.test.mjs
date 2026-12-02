import assert from 'node:assert/strict';
import test from 'node:test';
import {calculateReceiptFinancials} from '../lib/sales/receipt-financials.ts';
import {posCloseDatabase, daySource, closeDay, ledgerState} from './helpers/pos-business-day-close-fixture.mjs';
import {loadTs,nextMock} from './helpers/sales-auth-harness.mjs';

async function createReceipt(lines){
 const writes=[];
 const product={id:1,pos_item_id:'P1',item_code:'P1',item_name:'Master',unit_price:100000,tax_rate:8,item_type:1,raw_json:{}};
 const client={async rpc(name){assert.equal(name,'sales_custom_receipt_contract_version');return {data:1,error:null}},from(table){
  let inserted=false;
  const result=()=>({data:inserted&&table==='pos_sales_receipts'?{id:4}:table==='pos_products'?[product]:[],error:null});
  const q={select(){return q},eq(){return q},in(){return q},order(){return q},like(){return q},limit(){return q},
   insert(value){inserted=true;writes.push([table,value]);return q},update(){return q},
   single:async()=>result(),then(resolve,reject){return Promise.resolve(result()).then(resolve,reject)}};return q;
 }};
 const route=loadTs('app/api/admin/sales/receipts/route.ts',{
  'next/server':nextMock,'@/lib/auth/server-auth':{requireRole:async()=>({ok:true,actor:{id:1,username:'owner',role:'owner'}})},
  '@/lib/supabase/server':{supabaseServer:client},'@/lib/sales/receipt-quantity':loadTs('lib/sales/receipt-quantity.ts'),
  '@/lib/sales/receipt-financials':loadTs('lib/sales/receipt-financials.ts'),
  '@/lib/sales/admin-sales-business-time':{resolveAdminSalesCutoffHour:async()=>({cutoffHour:6})},
 });
 const response=await route.POST(new Request('http://fixture/receipts',{method:'POST',body:JSON.stringify({businessDate:'2026-08-20',saleTime:'20:00',paymentMethod:'other',vatEnabled:true,lines})}));
 assert.equal(response.status,200,await response.text());
 return {receipt:writes.find(([t])=>t==='pos_sales_receipts')[1],payments:writes.filter(([t])=>t==='pos_sales_receipt_payments').flatMap(([,r])=>r),lines:writes.find(([t])=>t==='pos_sales_receipt_lines')[1]};
}

test('custom-only and mixed receipt amounts flow once into existing day-close and ledger buckets',async()=>{
 const db=await posCloseDatabase();try{
  const custom={custom:true,productId:null,itemName:'Original  CUSTOM',quantity:1,unitPrice:100000,taxRate:8,salesCategory:'beverage'};
  const generated=await createReceipt([custom]);
  const mixed=await createReceipt([{productId:1,quantity:1},{...custom,unitPrice:50000,taxRate:10,salesCategory:'food'}]);
  assert.equal(mixed.receipt.final_amount,163000);
  assert.equal(mixed.lines.reduce((s,l)=>s+l.final_amount+l.tax_amount,0),mixed.receipt.final_amount);
  assert.equal(mixed.payments.reduce((s,p)=>s+p.amount,0),mixed.receipt.final_amount);
  assert.equal(generated.receipt.final_amount,108000);
  assert.equal(generated.lines[0].item_name,'Original  CUSTOM');
  const financials=calculateReceiptFinancials({lines:[{finalAmount:200000,taxRate:8},{finalAmount:50000,taxRate:10}],taxMode:'apply',originalTaxAmount:8000,finalAmountOverride:260000});
  assert.equal(financials.calculatedVatAmount,21000);
  assert.equal(financials.appliedVatAmount,8000);
  assert.equal(financials.finalAmount,260000);
  assert.equal(financials.manualAdjustmentAmount,-11000);
  await db.exec(`update pos_sales_receipts set final_amount=260000,revision=2 where id=1;
   update pos_sales_receipt_payments set amount=100000 where id=1;
   update pos_sales_receipt_payments set payment_name='Khác',amount=160000 where id=2;
   insert into pos_sales_receipts values(4,'APP-CUSTOM','2026-08-20','2026-08-20T19:00:00Z',3,false,0,0,now());
   insert into pos_sales_receipt_payments values(4,4,'2026-08-20',1,'Khác',null,0);`);
  await db.query('update pos_sales_receipts set final_amount=$1 where id=4',[generated.receipt.final_amount]);
  await db.query('update pos_sales_receipt_payments set amount=$1 where id=4',[generated.payments[0].amount]);
  const source=await daySource(db);
  assert.equal(source.receiptTotal,368000);
  assert.equal(source.cash,100000);assert.equal(source.other,268000);
  assert.equal((await closeDay(db,source)).status,'closed');
  const before=await ledgerState(db);
  assert.equal(before.transactions.reduce((s,r)=>s+Number(r.amount),0),368000);
  assert.equal((await closeDay(db,source)).status,'already_closed');
  assert.deepEqual(await ledgerState(db),before);
  assert.equal(calculateReceiptFinancials({lines:[{finalAmount:250000,taxRate:8}],taxMode:'exclude_all',originalTaxAmount:8000}).calculatedFinalAmount,250000);
 }finally{await db.close()}
});
