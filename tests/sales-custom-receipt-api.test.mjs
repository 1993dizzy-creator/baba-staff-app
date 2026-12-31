import assert from 'node:assert/strict';
import test from 'node:test';
import {loadTs,nextMock} from './helpers/sales-auth-harness.mjs';
const quantity=loadTs('lib/sales/receipt-quantity.ts');
const financials=loadTs('lib/sales/receipt-financials.ts');
const split=loadTs('lib/sales/receipt-split-payment.ts');
const auth={requireRole:async()=>({ok:true,actor:{id:1,username:'owner',role:'owner'}})};
const product={id:1,source:"cukcuk",branch_id:"branch-a",pos_item_id:'item',item_code:'ETC3',item_name:'Item',unit_price:100000,tax_rate:8,item_type:1,raw_json:{}};
const current={id:10,quantity:1,unit_price:100000,discount_amount:0,tax_rate:10,ref_detail_type:1,is_option:false,is_excluded:false};
function fixture(originalQuantity=1, options={}){
 const writes=[],rpcs=[],probes=[];
 const refDate=options.refDate ?? '2026-12-01T13:00:00Z';
 const nativeEvidenceTime=options.nativeEvidenceTime ?? '2026-12-01T12:00:00Z';
 const evidence=Object.hasOwn(options,'evidence')?options.evidence:[{product_id:1,receipt_ref_id:'native',observed_at:nativeEvidenceTime,rates:[8]}];
 const originalParent={RefDetailID:'native-parent',ItemID:'item',TaxRate:8,...options.rawParent};
 const originalOption={RefDetailID:'native-option',ParentID:'native-parent',InventoryItemAdditionID:'a',TaxRate:options.optionRate??8};
 const parentLine={receipt_id:2,receipt_ref_id:'native',ref_detail_id:'native-parent',ref_date:nativeEvidenceTime,
  item_id:'item',item_code:'ETC3',is_option:false,is_excluded:false,is_canceled:false,payment_status:3,ref_detail_type:1,
  quantity:1,final_amount:100000,tax_rate:8,raw_json:originalParent,...options.parentLine};
 const db={from(table){
  let operation='select';
  let from, through;
  let nativeLineQuery;
  const result=()=>({data:operation==='insert'&&table==='pos_sales_receipts'?{id:1}
    :table==='pos_product_vat_evidence'?evidence.filter(row=>Date.parse(row.observed_at)>=Date.parse(from)&&Date.parse(row.observed_at)<=Date.parse(through))
    :table==='pos_sales_receipts'&&operation==='select'?[{id:2,ref_id:'native',ref_date:nativeEvidenceTime,branch_id:'branch-a',is_modified:options.nativeModified??false,raw_json:{Details:[originalParent, originalOption]},...options.nativeReceipt}]
    :table==='pos_products'?[{...product,...options.product}]
    :table==='pos_sales_receipt_lines'&&nativeLineQuery==='parent'?(options.missingParentEvidence?[]:[parentLine,...(options.extraParentLines??[])])
    :table==='pos_sales_receipt_lines'&&nativeLineQuery==='option'?(options.missingOptionEvidence?[]:[{
      receipt_id:2,receipt_ref_id:'native',ref_detail_id:'native-option',parent_ref_detail_id:'native-parent',ref_date:nativeEvidenceTime,
      tax_rate:options.optionRate??8,raw_json:originalOption,is_excluded:false,is_canceled:false,payment_status:3,ref_detail_type:2,
    }])
    :table==='pos_sales_receipt_lines'?[{...current,quantity:originalQuantity,...options.current}, ...options.extraCurrent??[]]:operation==='select'?[]:null,error:null});
  const q={select(){return q},eq(column,value){if(table==='pos_sales_receipt_lines'&&column==='source')nativeLineQuery='parent';
   if(table==='pos_sales_receipt_lines'&&column==='is_option'&&value===true)nativeLineQuery='option';return q},
   in(){return q},order(){return q},like(){return q},limit(){return q},gte(_column,v){from=v;return q},lte(_column,v){through=v;return q},
   insert(value){operation='insert';writes.push([table,value]);return q},update(){operation='update';return q},
   single:async()=>result(),maybeSingle:async()=>table==='pos_sales_receipt_modifications'?{data:options.noteAudit??(options.committed?{result:options.committed}:null),error:null}
    :table==='pos_inventory_receipt_settlements'?{data:options.settlement??null,error:null}:({data:{id:1,source:'cukcuk',ref_id:'r1',ref_date:refDate,business_date:'2026-12-01',payment_status:3,is_canceled:false,revision:0,...options.receipt},error:null}),
   then(resolve,reject){
   const rows=result();
   if(Array.isArray(rows.data)) rows.count=options.counts && Object.hasOwn(options.counts,nativeLineQuery??table) ? options.counts[nativeLineQuery??table] : rows.data.length;
   return Promise.resolve(rows).then(resolve,reject)
  }};return q;
 },async rpc(name,args){
  if(name==='sales_custom_receipt_contract_version'){
   probes.push(name);
   if(options.probeThrows)throw new Error('RPC unavailable');
   return {data:Object.hasOwn(options,'contractVersion')?options.contractVersion:1,error:options.probeError ?? null};
  }
  rpcs.push([name,args]);return {data:{revision:1,finalAmount:100000},error:options.rpcErrors?.[name] ?? options.rpcError ?? null}}};
 const mocks={'next/server':nextMock,'@/lib/auth/server-auth':options.auth ?? auth,'@/lib/supabase/server':{supabaseServer:db},
  '@/lib/sales/tax-saving':loadTs('lib/sales/tax-saving.ts'),'@/lib/sales/receipt-quantity':quantity,'@/lib/sales/receipt-financials':financials,'@/lib/sales/receipt-split-payment':split,
  '@/lib/sales/admin-sales-business-time':{resolveAdminSalesCutoffHour:async()=>({cutoffHour:options.cutoffHour ?? 6}),
   resolveAdminSalesBusinessDate:async businessDate=>({businessDate})},
  // POS-01 delta builder is covered by its own tests; here only the payload hand-off matters.
  '@/lib/sales/inventory-deduction-preview':{loadInventoryDeductionCatalog:async()=>({})},
  '@/lib/sales/receipt-edit-inventory-delta':options.delta ?? {getReceiptEditInventoryBasis:lines=>lines.map(l=>({id:l.id})),
   hasReceiptEditInventoryLineChange:()=>false,buildReceiptEditInventoryDelta:()=>{throw new Error('unexpected')}}};
 return {writes,rpcs,probes,edit:loadTs('app/api/admin/sales/receipts/[id]/route.ts',mocks),create:loadTs('app/api/admin/sales/receipts/route.ts',mocks)};
}
const editRpc='admin_update_paid_sales_receipt_checked_v1';
const body=(extra={})=>({editIntent:"financial",expectedRevision:0,expectedNoteRevision:0,requestId:'11111111-1111-4111-8111-111111111111',taxOverrideMode:'apply',paymentMethod:'other',lines:[{mode:'update',id:10,quantity:1}],...extra});
const request=(method,body)=>new Request('http://fixture/receipts/1',{method,body:JSON.stringify(body)});
const patch=(f,b)=>f.edit.PATCH(request('PATCH',b),{params:Promise.resolve({id:'1'})});
const createBody=(quantity=1,extra={})=>({businessDate:'2026-12-01',saleTime:'20:00',paymentMethod:'other',vatEnabled:true,lines:[{productId:1,expectedTaxRate:8,quantity}],...extra});

const custom={custom:true,expectedTaxRate:8,productId:null,salesCategory:'food',itemName:'Custom dish',unitPrice:12000,taxRate:8,quantity:2};
test('custom create/edit persists canonical identity and marker through atomic RPC',async()=>{
 const f=fixture();
 assert.equal((await f.create.POST(request('POST',createBody(1,{lines:[custom]})))).status,200);
 const inserted=f.writes.find(([table])=>table==='pos_sales_receipt_lines')[1][0];
 assert.equal(inserted.source,'manual');assert.equal(inserted.item_id,null);assert.equal(inserted.item_code,null);
 assert.equal(inserted.ref_detail_type,3);assert.equal(inserted.inventory_item_type,9);
 assert.equal(inserted.is_option,false);assert.equal(inserted.is_excluded,false);
 assert.deepEqual(inserted.raw_json.appCustomItem,{source:'app',salesCategory:'food'});
 assert.equal((await patch(f,body({lines:[{...custom,mode:'create',clientId:'custom'}]}))).status,200);
 const line=f.rpcs[0][1].p_lines.at(-1);
 assert.equal(line.ref_detail_type,3);assert.equal(line.inventory_item_type,9);assert.equal(line.item_code,null);
 assert.deepEqual(line.raw_json.appCustomItem,{source:'app',salesCategory:'food'});
 assert.equal(f.rpcs[0][0],editRpc);
 assert.deepEqual(f.rpcs[0][1].p_inventory,{basis:[{id:10}],contentChanged:false,changes:[],catalog:[],blockedReason:null});
});

test('receipt edit fails closed without checked RPC and retains existing inventory outcome handling',async()=>{
 const missing=fixture(1,{rpcErrors:{[editRpc]:{code:'PGRST202',message:'not installed'}}});
 const unavailable=await patch(missing,body({lines:[{mode:'update',id:10,quantity:2}]}));
 assert.equal(unavailable.status,503);assert.equal((await unavailable.json()).code,'receipt_note_migration_required');
 assert.deepEqual(missing.rpcs.map(([name])=>name),[editRpc]);
 // An uncertain outcome (timeout, lost connection) is never re-executed: it is confirmed by request.
 for(const code of ['57014','08006',null]){
  const failed=fixture(1,{rpcErrors:{[editRpc]:{code,message:'canceling statement due to statement timeout'}}});
  const res=await patch(failed,body({lines:[{mode:'update',id:10,quantity:2}]}));
  assert.equal(res.status,503);assert.equal((await res.json()).code,'receipt_edit_unconfirmed');
  assert.deepEqual(failed.rpcs.map(([name])=>name),[editRpc]);
 }
 const committed=fixture(1,{rpcErrors:{[editRpc]:{code:'57014',message:'timeout'}},committed:{revision:3,finalAmount:100000},
  settlement:{id:7,kind:'edit_delta_failed',failure_code:'inventory_timeout'}});
 const confirmed=await patch(committed,body({lines:[{mode:'update',id:10,quantity:2}]}));
 assert.equal(confirmed.status,200);const payload=await confirmed.json();
 assert.equal(payload.receipt.revision,3);assert.deepEqual(payload.inventory,{result:'edit_delta_failed',failureCode:'inventory_timeout'});
 assert.deepEqual(committed.rpcs.map(([name])=>name),[editRpc]);
 // FINAL-2: a 42883 raised inside the installed writer (another function) is never a fallback.
 const inner=fixture(1,{rpcErrors:{[editRpc]:{code:'42883',message:'function pos_inventory_settlement_private.catalog_matches(jsonb) does not exist'}}});
 assert.equal((await patch(inner,body({lines:[{mode:'update',id:10,quantity:2}]}))).status,500);
 assert.deepEqual(inner.rpcs.map(([name])=>name),[editRpc]);
 const operator=fixture(1,{rpcErrors:{[editRpc]:{code:'42883',message:'operator does not exist: jsonb = text'}}});
 assert.equal((await patch(operator,body({lines:[{mode:'update',id:10,quantity:2}]}))).status,500);
 assert.deepEqual(operator.rpcs.map(([name])=>name),[editRpc]);
 // A definite error is not retried either.
 const definite=fixture(1,{rpcErrors:{[editRpc]:{code:'P0001',message:'boom'}}});
 assert.equal((await patch(definite,body({lines:[{mode:'update',id:10,quantity:2}]}))).status,500);
 assert.deepEqual(definite.rpcs.map(([name])=>name),[editRpc]);
 const busy=fixture(1,{rpcErrors:{[editRpc]:{code:'55P03',message:'lock timeout'}}});
 const busyRes=await patch(busy,body({lines:[{mode:'update',id:10,quantity:2}]}));
 assert.equal(busyRes.status,409);assert.equal((await busyRes.json()).code,'receipt_edit_busy');
 // Delta computation failure never blocks the save: it is handed to the writer as blocked.
 const broken=fixture(1,{delta:{getReceiptEditInventoryBasis:()=>[{id:10}],hasReceiptEditInventoryLineChange:()=>true,
  buildReceiptEditInventoryDelta:()=>{throw new Error('catalog unavailable')}}});
 assert.equal((await patch(broken,body({lines:[{mode:'update',id:10,quantity:2}]}))).status,200);
 assert.deepEqual(broken.rpcs[0][1].p_inventory,{basis:[{id:10}],contentChanged:true,changes:[],catalog:[],blockedReason:'delta_computation_failed'});
});
test('custom validation and invalid product IDs reject before writes/RPC, including legacy free text',async()=>{
 for(const change of [{productId:'abc'},{productId:0},{productId:true},{productId:999},{salesCategory:null},{salesCategory:['food']},{salesCategory:'drink'},{unitPrice:0.5},{unitPrice:-1},{quantity:1.5},{isOption:true},{parentClientId:'p'},{additionId:'a'}]){
  const f=fixture(),line={...custom,...change};
  assert.equal((await f.create.POST(request('POST',createBody(1,{lines:[line]})))).status,400,JSON.stringify(change));
  assert.equal((await patch(f,body({lines:[{...line,mode:'create',clientId:'c'}]}))).status,400,JSON.stringify(change));
  assert.equal(f.writes.length,0);assert.equal(f.rpcs.length,0);
 }
 const f=fixture();const legacy={...custom};delete legacy.custom;
 assert.equal((await patch(f,body({lines:[{...legacy,mode:'create',clientId:'legacy'}]}))).status,200);
});
test('history blocks short queries before DB reads and returns five ranked normalized candidates',async()=>{
 const calls=[];
 const item=(id,item_name,unit_price,tax_rate,sales_category=null,option_1=null)=>({
  id,item_name,unit_price,tax_rate,sales_category,option_1,ref_detail_type:3,inventory_item_type:9,
  is_option:false,item_id:null,item_code:null,parent_ref_detail_id:null,
  ref_date:null,business_date:'2026-12-01',
 });
 const rows=[
  item(21,'C\u00e0 ph\u00ea v\u00f9ng cao',19000,8),item(20,'  CA\u0300   PHE\u0302 ',15000,10,'food'),
  item(18,'c\u00e0 ph\u00ea',12000,8),item(22,'Tr\u00e0',1000,null),item(23,'C\u00e0 ph\u00ea',99999,10,'beverage','unusual-option'),
  item(17,'C\u00e0 ph\u00ea s\u1eefa',30000,5),item(16,'C\u00e0 ph\u00ea mu\u1ed1i',25000,8),item(15,'B\u00e1nh c\u00e0 ph\u00ea',22000,0),
  item(14,'B\u00e1nh v\u1ecb c\u00e0 ph\u00ea',20000,null),
 ];
 const db={from(table){calls.push(['from',table]);const q={then(resolve){return Promise.resolve({data:rows,error:null}).then(resolve)}};
 for(const method of ['select','gte','lte','eq','is','order','limit'])q[method]=(...args)=>{calls.push([method,...args]);return q};return q}};
 const load=(a)=>loadTs('app/api/admin/sales/receipts/custom-items/route.ts',{'next/server':nextMock,'@/lib/auth/server-auth':a,'@/lib/supabase/server':{supabaseServer:db}});
 const denied=load({requireRole:async()=>({ok:false,status:403,code:'forbidden'})});
 const get=(route,q)=>route.GET(new Request('http://fixture/custom-items'+(q===undefined?'':'?q='+encodeURIComponent(q))));
 assert.equal((await get(denied,'C\u00e0')).status,403);
 const route=load(auth);
 for(const q of [undefined,'','   ',' C ']){
  const response=await get(route,q);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{ok:true,items:[]});
 }
 assert.equal(calls.length,0);
 assert.equal((await get(route,'x'.repeat(101))).status,400);
 assert.equal(calls.length,0);
 const result=await (await get(route,'  c\u00e0   ph\u00ea ')).json();
 assert.deepEqual(result.items.map(row=>row.itemName),['  CA\u0300   PHE\u0302 ','C\u00e0 ph\u00ea v\u00f9ng cao','C\u00e0 ph\u00ea s\u1eefa','C\u00e0 ph\u00ea mu\u1ed1i','B\u00e1nh c\u00e0 ph\u00ea']);
 assert.deepEqual(result.items[0],{itemName:'  CA\u0300   PHE\u0302 ',unitPrice:15000,taxRate:10,salesCategory:'food'});
 assert.ok(calls.some(c=>c[0]==='limit'&&c[1]===500));assert.ok(calls.some(c=>c[0]==='gte'&&c[1]==='business_date'));
 assert.ok(calls.some(c=>c[0]==='eq'&&c[1]==='payment_status'&&c[2]===3));
 assert.equal(calls.filter(c=>c[0]==='from').length,1);
 assert.ok((await (await get(route,'ca phe')).json()).items.some(row=>row.itemName==='C\u00e0 ph\u00ea s\u1eefa'));
 assert.deepEqual((await (await get(route,'nonexistent')).json()).items,[]);
});

test('custom VND cap covers price, extended amount, VAT and accumulated totals',async()=>{
 for(const lines of [[{...custom,unitPrice:1_000_000_000_000}], [{...custom,unitPrice:600_000_000_000}], [{...custom,quantity:1,unitPrice:950_000_000_000}], [{...custom,quantity:1,unitPrice:500_000_000_000},{...custom,quantity:1,unitPrice:500_000_000_000}]]){
  const f=fixture();
  assert.equal((await f.create.POST(request('POST',createBody(1,{lines})))).status,400);
  assert.equal((await patch(f,body({lines:lines.map((line,i)=>({...line,mode:'create',clientId:`c${i}`}))}))).status,400);
  assert.equal(f.writes.length,0);assert.equal(f.rpcs.length,0);
 }
});
test('new custom VAT derives from sales category in both writers, preserving VAT-off and zero-price contracts',async()=>{
 for(const [salesCategory,rate] of [['food',8],['beverage',10]]){
  for(const [unitPrice,vatEnabled] of [[12000,true],[12000,false],[0,true]]){
   const f=fixture();
   const input={...custom,unitPrice,salesCategory,expectedTaxRate:rate,taxRate:vatEnabled?(rate===8?10:0):{valueOf:0,toString:0}};
   const preTax=unitPrice*input.quantity;
   const computedTax=Math.round(preTax*rate/100);
   const appliedTax=vatEnabled?computedTax:0;
   assert.equal((await f.create.POST(request('POST',createBody(1,{lines:[input],vatEnabled})))).status,200);
   const saved=f.writes.find(([table])=>table==='pos_sales_receipt_lines')[1][0];
   assert.equal(saved.tax_rate,rate);
   assert.equal(saved.tax_amount,appliedTax);
   assert.equal(f.writes.find(([table])=>table==='pos_sales_receipt_payments')[1].amount,preTax+appliedTax);

   const taxOverrideMode=vatEnabled?'apply':'exclude_all';
   assert.equal((await patch(f,body({taxOverrideMode,lines:[
    {mode:'delete',id:10},{...input,mode:'create',clientId:'new'},
   ]}))).status,200);
   const rpc=f.rpcs[0][1];
   assert.equal(rpc.p_lines[0].tax_rate,rate);
   assert.equal(rpc.p_lines[0].tax_amount,appliedTax);
   assert.equal(rpc.p_tax_override_mode,taxOverrideMode);
   assert.equal(rpc.p_cash_received_amount,preTax+appliedTax);
  }
 }
 const f=fixture(), withoutRate={...custom};
 delete withoutRate.taxRate;
 assert.equal((await f.create.POST(request('POST',createBody(1,{lines:[withoutRate]})))).status,200);
 assert.equal((await patch(f,body({lines:[{...withoutRate,mode:'create',clientId:'derived'}]}))).status,200);
 assert.equal(f.rpcs[0][1].p_lines.at(-1).tax_rate,8);
});
test('custom auth denial and atomic revision/idempotency forwarding remain unchanged',async()=>{
 const denied=fixture(1,{auth:{requireRole:async()=>({ok:false,status:403,code:'forbidden'})}});
 assert.equal((await denied.create.POST(request('POST',createBody(1,{lines:[custom]})))).status,403);
 assert.equal((await patch(denied,body())).status,403);assert.equal(denied.writes.length,0);assert.equal(denied.rpcs.length,0);
 const f=fixture(),edit=body({expectedRevision:7,lines:[{...custom,mode:'create',clientId:'c'}]});
 for(let i=0;i<2;i++)assert.equal((await patch(f,edit)).status,200);
 assert.equal(f.rpcs[0][1].p_expected_revision,7);assert.equal(f.rpcs[0][1].p_request_id,edit.requestId);
 assert.deepEqual(f.rpcs[0][1],f.rpcs[1][1]);
 const conflict=fixture(1,{rpcError:{message:'receipt_revision_conflict'}});
 assert.equal((await patch(conflict,edit)).status,409);
 const duplicate=fixture();assert.equal((await patch(duplicate,body({lines:[{...custom,mode:'create',clientId:'c'},{...custom,mode:'create',clientId:'c'}]}))).status,400);
 assert.equal(duplicate.rpcs.length,0);
});

test('exact custom rows can change quantity with VAT zero retained; options remain protected',async()=>{
 const saved={ref_detail_type:3,inventory_item_type:9,item_id:null,item_code:null,parent_ref_detail_id:null,tax_rate:0,raw_json:{appCustomItem:{source:'app',salesCategory:'food'}}};
 for(const tax_rate of [0,5,10]){
  const f=fixture(1,{current:{...saved,tax_rate}});
  assert.equal((await patch(f,body({lines:[{mode:'update',id:10,quantity:3}]}))).status,200);
  assert.equal(f.rpcs[0][1].p_lines[0].tax_rate,tax_rate);
  assert.equal(f.rpcs[0][1].p_lines[0].quantity,3);
 }
 for(const bad of [{is_option:true},{parent_ref_detail_id:'parent'},{item_code:'catalog'},{inventory_item_type:6},{raw_json:{ParentID:'parent'}}]){
  const option=fixture(1,{current:{...saved,...bad}});
  assert.equal((await patch(option,body())).status,400);assert.equal(option.rpcs.length,0);
 }
 const forged=fixture();assert.equal((await patch(forged,body({lines:[{mode:'create',clientId:'forged',productId:999,quantity:1,refDetailType:3,inventoryItemType:9,rawJson:{appCustomItem:{source:'app',salesCategory:'food'}}}]}))).status,400);
});

test('pending migration blocks only custom-affecting writes before mutations',async()=>{
 const existingCustom={ref_detail_type:3,inventory_item_type:9,item_id:null,item_code:null,parent_ref_detail_id:null,tax_rate:0,raw_json:{appCustomItem:{source:'app',salesCategory:'food'}}};
 for(const pending of [{contractVersion:null,probeError:{code:'PGRST202'}},{contractVersion:0},{contractVersion:2},{contractVersion:'1'},{probeThrows:true}]){
  const ordinary=fixture(1,pending);
  assert.equal((await ordinary.create.POST(request('POST',createBody()))).status,200);
  assert.equal((await patch(ordinary,body({lines:[{mode:'update',id:10,quantity:2}]}))).status,200);
  assert.equal(ordinary.probes.length,0);
  for(const operation of ['post','create','update','delete']){
   const f=fixture(1,{...pending,...(['update','delete'].includes(operation)?{current:existingCustom}:{})});
   const lines=operation==='create'?[{...custom,mode:'create',clientId:'c'}]:operation==='update'?[{mode:'update',id:10,quantity:2}]:[{mode:'delete',id:10},{mode:'create',productId:1,clientId:'product',expectedTaxRate:8,quantity:1}];
   const response=operation==='post'?await f.create.POST(request('POST',createBody(1,{lines:[custom]}))):await patch(f,body({lines}));
   assert.equal(response.status,503,operation);
   assert.equal((await response.json()).code,'custom_receipt_migration_required');
   assert.equal(f.probes.length,1);assert.equal(f.writes.length,0);assert.equal(f.rpcs.length,0);
  }
  const unchanged=fixture(1,{...pending,current:existingCustom});
  assert.equal((await patch(unchanged,body())).status,200);assert.equal(unchanged.probes.length,0);
 }
});

test('catalog type and inventory type come from server despite forged custom metadata',async()=>{
 for(const itemType of [1,9,null]){
  const f=fixture(1,{product:{item_type:itemType},contractVersion:null});
  const forged={productId:1,expectedTaxRate:8,quantity:1,refDetailType:3,inventoryItemType:9,rawJson:{appCustomItem:{source:'app',salesCategory:'food'}}};
  assert.equal((await f.create.POST(request('POST',createBody(1,{lines:[forged]})))).status,200);
  const saved=f.writes.find(([table])=>table==='pos_sales_receipt_lines')[1][0];
  assert.equal(saved.ref_detail_type,1);assert.equal(saved.inventory_item_type,itemType);
  assert.equal((await patch(f,body({lines:[{...forged,mode:'create',clientId:'catalog'}]}))).status,200);
  const line=f.rpcs[0][1].p_lines.at(-1);
  assert.equal(line.ref_detail_type,1);assert.equal(line.inventory_item_type,itemType);
  assert.equal(line.item_id,product.pos_item_id);assert.equal(line.raw_json.appCustomItem,undefined);
  assert.equal(f.probes.length,0);
 }
});
test('legacy native fractional prices retain rounding and cash/other/split compatibility',async()=>{
 for(const quantity of [3,4])for(const paymentMethod of ['cash','other','split']){
  const f=fixture(3,{current:{unit_price:18518.52}});
  const amount=Math.round(18518.52*quantity),total=amount+Math.round(amount*0.1);
  assert.equal((await patch(f,body({paymentMethod,cashReceivedAmount:100000,splitCashAmount:10000,lines:[{mode:'update',id:10,quantity}]}))).status,200);
  const args=f.rpcs[0][1],line=args.p_lines[0];
  assert.equal(line.unit_price,18518.52);assert.equal(line.amount,amount);assert.equal(line.tax_amount,Math.round(amount*0.1));
  assert.equal(args.p_cash_received_amount,paymentMethod==='cash'?100000:total);
  assert.equal(args.p_split_cash_amount,paymentMethod==='split'?10000:null);
  assert.equal(f.probes.length,0);
 }
 const f=fixture(1,{product:{unit_price:18518.52}});
 assert.equal((await patch(f,body({lines:[{mode:'create',productId:1,clientId:'native',expectedTaxRate:8,quantity:3}]}))).status,200);
 assert.equal(f.rpcs[0][1].p_lines.at(-1).amount,55556);
});
test('custom POST rejects nonzero discounts before mutations while catalog discounts retain prior behavior',async()=>{
 for(const discountAmount of [20000,'20000',-1,0.1,'invalid']){
  const f=fixture();
  assert.equal((await f.create.POST(request('POST',createBody(1,{lines:[{...custom,unitPrice:100000,quantity:1,discountAmount}]})))).status,400);
  assert.equal(f.writes.length,0);assert.equal(f.rpcs.length,0);assert.equal(f.probes.length,0);
 }
 const f=fixture();
 assert.equal((await f.create.POST(request('POST',createBody(1,{lines:[{productId:1,expectedTaxRate:8,quantity:1,discountAmount:20000}]})))).status,200);
 assert.equal(f.writes.find(([table])=>table==='pos_sales_receipt_lines')[1][0].discount_amount,20000);
 const zero=fixture();assert.equal((await zero.create.POST(request('POST',createBody(1,{lines:[{...custom,discountAmount:0}]})))).status,200);
});

test('legacy negative manual adjustment retains signed fields and is not a custom write',async()=>{
 const raw={source:'manual-receipt-payment-adjustment',isAdjustment:true,productLineTotalAmount:100000,manualFinalAmount:80000,adjustmentAmount:-20000};
 const f=fixture(1,{contractVersion:null,current:{unit_price:-20000,amount:-20000,final_amount:-20000,tax_rate:null,ref_detail_type:1,inventory_item_type:null,item_id:null,item_code:null,mapping_status:'manual',raw_json:raw}});
 const response=await patch(f,body({taxOverrideMode:'exclude_all',lines:[{mode:'create',clientId:'catalog',productId:1,expectedTaxRate:8,quantity:1}]}));
 assert.equal(response.status,200);assert.equal(f.probes.length,0);
 const args=f.rpcs[0][1],adjustment=args.p_lines.find(line=>line.id===10);
 assert.equal(adjustment.unit_price,-20000);assert.equal(adjustment.amount,-20000);
 assert.equal(adjustment.quantity,1);assert.equal(adjustment.ref_detail_type,1);assert.equal(adjustment.inventory_item_type,null);
 assert.equal(adjustment.is_option,false);assert.deepEqual(adjustment.raw_json,raw);
 // Preserve the existing appendExisting clamp; this change only restores acceptance.
 assert.equal(adjustment.final_amount,0);assert.equal(adjustment.tax_amount,0);
 assert.equal(args.p_cash_received_amount,100000);
 const tooLarge=fixture(1,{current:{unit_price:-1_000_000_000_000}});
 assert.equal((await patch(tooLarge,body())).status,400);assert.equal(tooLarge.rpcs.length,0);
});

test('mixed catalog parent, real addition and custom POST/PATCH preserve quantities, VAT and parent rules',async()=>{
 const options={product:{raw_json:{AdditionCategories:[{Id:'group',Additions:[{Id:'a',Name:'Extra',Code:'EXTRA',Price:1000,InActive:false}]}]}}};
 const parent={clientId:'parent',productId:1,expectedTaxRate:8,quantity:3};
 const option={expectedTaxRate:8,clientId:'option',parentClientId:'parent',productId:null,isOption:true,additionId:'a',optionGroupName:'group',itemName:'Extra',itemCode:'EXTRA',unitPrice:1000,taxRate:8,quantity:1};
 const special={...custom,clientId:'custom',itemName:'  Custom Drink  ',salesCategory:'beverage',expectedTaxRate:10};
 const lines=[parent,option,special];
 const f=fixture(1,options);
 const created=await f.create.POST(request('POST',createBody(1,{lines})));
 assert.equal(created.status,200);
 const saved=f.writes.find(([table])=>table==='pos_sales_receipt_lines')[1];
 const assertMixed=(rows)=>{
  assert.equal(rows.length,3);
  const [p,o,c]=rows;
  assert.equal(p.item_name,'Item');assert.equal(p.quantity,3);assert.equal(p.ref_detail_type,1);
  assert.equal(o.item_name,'Extra');assert.equal(o.quantity,3);assert.equal(o.unit_price,1000);assert.equal(o.ref_detail_type,2);assert.equal(o.is_option,true);
  assert.equal(o.parent_ref_detail_id,p.ref_detail_id);
  assert.equal(c.item_name,'Custom Drink');assert.equal(c.quantity,2);assert.equal(c.ref_detail_type,3);assert.equal(c.inventory_item_type,9);
  assert.equal(c.item_id,null);assert.equal(c.item_code,null);assert.equal(c.parent_ref_detail_id,null);assert.equal(c.is_option,false);
  assert.deepEqual(c.raw_json.appCustomItem,{source:'app',salesCategory:'beverage'});
  assert.deepEqual(rows.map(row=>row.amount),[300000,3000,24000]);
  assert.deepEqual(rows.map(row=>row.tax_amount),[24000,240,2400]);
  assert.equal(rows.reduce((sum,row)=>sum+row.final_amount+row.tax_amount,0),353640);
 };
 assertMixed(saved);
 const receipt=f.writes.find(([table])=>table==='pos_sales_receipts')[1];
 assert.equal(receipt.total_amount,327000);assert.equal(receipt.vat_amount,26640);assert.equal(receipt.final_amount,353640);
 assert.equal(f.writes.find(([table])=>table==='pos_sales_receipt_payments')[1].amount,353640);
 const edited=await patch(f,body({lines:[{mode:'delete',id:10},...lines.map(line=>({...line,mode:'create'}))]}));
 assert.equal(edited.status,200);assertMixed(f.rpcs[0][1].p_lines);
 assert.equal(f.rpcs[0][1].p_cash_received_amount,353640);assert.equal(f.probes.length,2);
 const invalid=[special,{...option,parentClientId:'custom'}];
 const rejected=fixture(1,options);
 assert.equal((await rejected.create.POST(request('POST',createBody(1,{lines:invalid})))).status,400);
 assert.equal((await patch(rejected,body({lines:invalid.map(line=>({...line,mode:'create'}))}))).status,400);
 assert.equal(rejected.writes.length,0);assert.equal(rejected.rpcs.length,0);assert.equal(rejected.probes.length,0);
});

test('VAT flips at ICT midnight within one 03:00 business day, for create, edit and the manual preview',async()=>{
 const nativeEvidenceTime='2026-12-31T16:58:00Z';
 for(const [saleTime,refDate,rate] of [
  ['2026-12-31T23:59:59','2026-12-31T16:59:59.000Z',8],
  ['2026-12-31T00:00:00','2026-12-31T17:00:00.000Z',10],
 ]){
  const f=fixture(1,{cutoffHour:3,refDate,nativeEvidenceTime,optionRate:10,product:{tax_rate:10,raw_json:{
   AdditionCategories:[{Additions:[{Id:'a',Name:'Extra',Price:1000}]}],
  }}});
  const lines=[{productId:1,clientId:'menu',quantity:2,taxRate:99,expectedTaxRate:rate},
   {productId:null,isOption:true,clientId:'add',parentClientId:'menu',additionId:'a',itemName:'Extra',unitPrice:1000,quantity:1,taxRate:99,expectedTaxRate:10},
   {...custom,clientId:'food',taxRate:99,expectedTaxRate:rate},
   {...custom,clientId:'drink',salesCategory:'beverage',taxRate:0,expectedTaxRate:10}];
  const create=await f.create.POST(request('POST',createBody(1,{businessDate:'2026-12-31',saleTime,lines})));
  assert.equal(create.status,200,await create.text());
  const receipt=f.writes.find(([table])=>table==='pos_sales_receipts')[1];
  assert.equal(receipt.ref_date,refDate);
  assert.equal(receipt.business_date,'2026-12-31');
  const saved=f.writes.find(([table])=>table==='pos_sales_receipt_lines')[1];
  assert.deepEqual(saved.map(row=>row.tax_rate),[rate,10,rate,10]);
  const edit=await patch(f,body({lines:[{mode:'delete',id:10},...lines.map(line=>({...line,mode:'create'}))]}));
  assert.equal(edit.status,200,await edit.text());
  assert.deepEqual(f.rpcs[0][1].p_lines.map(row=>row.tax_rate),[rate,10,rate,10]);
  const query=new URLSearchParams({view:'vat-preview',businessDate:'2026-12-31',saleTime,productId:'1',option:'1:a'});
  const preview=await f.create.GET(new Request('http://fixture/receipts?'+query));
  assert.deepEqual(await preview.json(),{ok:true,refDate,rates:{1:rate},optionRates:{'1:a':10}});
 }
});

test('historical add-ons require their own original VAT evidence',async()=>{
 const f=fixture(1,{missingOptionEvidence:true,product:{raw_json:{AdditionCategories:[{Additions:[{Id:'a',Name:'Extra',Price:1000}]}]}}});
 const items=[{productId:1,expectedTaxRate:8,quantity:1,clientId:'menu'},
  {isOption:true,parentClientId:'menu',clientId:'addition',additionId:'a',itemName:'Extra',unitPrice:1000,quantity:1,taxRate:8}];
 for(const res of [await f.create.POST(request('POST',createBody(1,{lines:items}))),
  await patch(f,body({lines:items.map(line=>({...line,mode:'create'}))}))]){
  assert.equal(res.status,422);
  assert.equal((await res.json()).code,'historical_vat_required');
 }
 assert.equal(f.writes.length,0);
 assert.equal(f.rpcs.length,0);
});

test('missing, mixed, modified or future POS evidence cannot establish historical VAT or change payment',async()=>{
 const refDate='2026-12-01T13:00:00Z';
 const catalog={productId:1,expectedTaxRate:8,quantity:1,clientId:'menu',taxRate:10};
 const native={product_id:1,receipt_ref_id:'native',observed_at:'2026-12-01T12:00:00Z',rates:[8]};
 for(const options of [{evidence:[]},{evidence:[{...native,rates:[8,10]}]},{nativeModified:true},{evidence:[{...native,observed_at:'2026-12-01T14:00:00Z'}]}]){
  const f=fixture(1,{...options,refDate,product:{tax_rate:10}});
  for(const res of [await f.create.POST(request('POST',createBody(1,{lines:[catalog]}))),
   await patch(f,body({lines:[{...catalog,mode:'create'}]}))]){
   assert.equal(res.status,422);
   assert.equal((await res.json()).code,'historical_vat_required');
  }
  assert.equal(f.writes.length,0);
  assert.equal(f.rpcs.length,0);
 }
 const f=fixture(1,{evidence:[],receipt:{final_amount:108009,tax_override_mode:'apply'},
  current:{tax_rate:8,tax_amount:8009,amount:100000,final_amount:100000,pre_tax_amount:91991}});
 const edited=await patch(f,{editIntent:'note',expectedRevision:0,expectedNoteRevision:0,requestId:body().requestId,note:'historical note only'});
 assert.equal(edited.status,200,await edited.text());
 const args=f.rpcs[0][1];
 assert.equal(f.rpcs[0][0],'admin_update_paid_sales_receipt_note_v1');
 assert.deepEqual(args,{p_receipt_id:1,p_expected_revision:0,p_expected_note_revision:0,p_request_id:body().requestId,
  p_actor_username:'owner',p_modification_note:'historical note only'});
 assert.equal((await patch(f,body({useCalculatedFinalAmount:true}))).status,200);
 assert.equal(f.rpcs.at(-1)[1].p_final_amount_override,null);
 assert.equal(f.rpcs.at(-1)[1].p_cash_received_amount,108000);
});

test('an outdated VAT preview is rejected before receipt or payment writes',async()=>{
 const f=fixture();
 const line={...custom,expectedTaxRate:10,clientId:'food'};
 const create=await f.create.POST(request('POST',createBody(1,{lines:[line]})));
 const edit=await patch(f,body({lines:[{...line,mode:'create'}]}));
 assert.equal(create.status,409);
 assert.equal(edit.status,409);
 assert.equal(f.writes.length,0);
 assert.equal(f.rpcs.length,0);
});

test('a receipt-history catalog fallback cannot apply an old rate to a post-cutover transaction',async()=>{
 const f=fixture(1,{cutoffHour:3,refDate:'2026-12-31T17:00:00Z',product:{source:'receipt_history',tax_rate:8}});
 const line={productId:1,expectedTaxRate:8,quantity:1,clientId:'catalog'};
 for(const res of [await f.create.POST(request('POST',createBody(1,{businessDate:'2026-12-31',saleTime:'00:00',lines:[line]}))),
  await patch(f,body({lines:[{...line,mode:'create'}]}))]){
  assert.equal(res.status,422);
  assert.equal((await res.json()).code,'catalog_vat_required');
 }
 assert.equal(f.writes.length,0);
 assert.equal(f.rpcs.length,0);
 const noVat=await f.create.POST(request('POST',createBody(1,{businessDate:'2026-12-31',saleTime:'00:00',vatEnabled:false,lines:[{...line,expectedTaxRate:null}]})));
 assert.equal(noVat.status,200,await noVat.text());
 assert.equal(f.writes.find(([table])=>table==='pos_sales_receipts')[1].tax_override_mode,'exclude_all');
 assert.equal(f.writes.find(([table])=>table==='pos_sales_receipt_lines')[1][0].raw_json.receiptVatUnverified,true);
});

test('VAT-excluded catalog and option retain verified 10% and require confirmation to reapply', async () => {
 const at = '2026-12-31T17:00:00.000Z';
 const catalog = {tax_rate:10,raw_json:{AdditionCategories:[{Id:'g',Additions:[{Id:'a',Name:'Extra',Price:1000}]}]}};
 const f=fixture(1,{refDate:at,product:catalog,cutoffHour:3});
 const lines=[{productId:1,clientId:'parent',quantity:1,expectedTaxRate:10},
  {isOption:true,parentClientId:'parent',clientId:'extra',additionId:'a',itemName:'Extra',unitPrice:1000,quantity:1,expectedTaxRate:10}];
 const created=await f.create.POST(request('POST',createBody(1,{businessDate:'2026-12-31',saleTime:'00:00',vatEnabled:false,lines})));
 assert.equal(created.status,200,await created.text());
 const stored=f.writes.find(([table])=>table==='pos_sales_receipt_lines')[1];
 assert.deepEqual(stored.map(line=>[line.tax_rate,line.tax_amount,line.raw_json.productId]),[[10,0,1],[10,0,1]]);
 for(const [rate, expected, status] of [[10,10,200],[8,10,422],[10,undefined,409],[10,8,409],[null,10,422],[0,10,422]]){
  const editing=fixture(1,{refDate:at,product:{...catalog,tax_rate:rate},receipt:{source:'manual',tax_override_mode:'exclude_all'},
   current:{...stored[0],id:10},extraCurrent:[{...stored[1],id:11}]});
  const res=await patch(editing,body({expectedExistingVatRates:expected===undefined?undefined:{10:expected,11:expected}}));
  assert.equal(res.status,status,await res.text());
  if(status===200){
   const args=editing.rpcs[0][1];
   assert.deepEqual(args.p_lines.map(line=>[line.tax_rate,line.tax_amount]),[[10,10000],[10,100]]);
   assert.equal(args.p_cash_received_amount,111100);
  }else assert.equal(editing.rpcs.length,0);
 }
});

test('NULL VAT on a legacy manual receipt remains unknown while a verified zero remains zero',async()=>{
 for (const [rate, expectedStatus] of [[null,422],[0,200]]){
  const f=fixture(1,{receipt:{source:'manual',tax_override_mode:'exclude_all'},current:{source:'manual',tax_rate:rate,tax_amount:0}});
  const response=await patch(f,body({expectedExistingVatRates:{10:rate}}));
  assert.equal(response.status,expectedStatus,await response.text());
  if(rate===0) assert.equal(f.rpcs[0][1].p_lines[0].tax_amount,0);
  else assert.equal(f.rpcs.length,0);
 }
});

test('historical rate requires the original paid line, its header detail, branch, identity and exact timestamp',async()=>{
 const cases=[
  {missingParentEvidence:true},
  {nativeReceipt:{raw_json:{Details:[]}}},
  {nativeReceipt:{branch_id:'different-branch'}},
  {parentLine:{receipt_id:999}},
  {parentLine:{item_id:'different-item'}},
  {parentLine:{tax_rate:10}},
  {rawParent:{TaxRate:10}},
  {parentLine:{is_excluded:true}},
  {parentLine:{is_canceled:true}},
  {parentLine:{payment_status:4}},
  {parentLine:{ref_date:'2026-12-01T12:00:00.000001Z'}},
  {receipt:{branch_id:'another-branch'}},
 ];
 const line={productId:1,quantity:1,expectedTaxRate:8,clientId:'catalog'};
 for(const options of cases){
  const f=fixture(1,options);
  const response=await patch(f,body({lines:[{...line,mode:'create'}]}));
  assert.equal(response.status,422,JSON.stringify(options));
  assert.equal(f.rpcs.length,0);
 }
});

test('older forms and missing confirmation are refused before any mutation',async()=>{
 const f=fixture();
 for(const vatEnabled of [true,false]){
  const line={...custom,expectedTaxRate:undefined};
  const res=await f.create.POST(request('POST',createBody(1,{vatEnabled,lines:[line]})));
  assert.equal(res.status,409);
  assert.equal(f.writes.length,0);
 }
 for(const extra of [{editIntent:undefined,note:'old memo'},{lines:[{...custom,mode:'create',clientId:'new',expectedTaxRate:undefined}]}]){
  const res=await patch(f,body(extra));
  assert.equal(res.status,409);
 }
 const invalid=await patch(f,body({editIntent:'note',note:'memo mixed with financial fields'}));
 assert.equal(invalid.status,400);
 assert.equal(f.rpcs.length,0);
});

test('03:00 starts the next business day without moving the midnight tax cutover',()=>{
 const {resolveManualReceiptTime,getCustomReceiptTaxRate}=loadTs('lib/sales/custom-receipt-line.ts');
 const prior=resolveManualReceiptTime('02:59:59','2026-12-31',3);
 const next=resolveManualReceiptTime('03:00:00','2027-01-01',3);
 assert.equal(prior,'2026-12-31T19:59:59.000Z');
 assert.equal(next,'2026-12-31T20:00:00.000Z');
 assert.deepEqual([getCustomReceiptTaxRate('food',prior),getCustomReceiptTaxRate('food',next)],[10,10]);
});

const readDetail=async f=>{
 const response=await f.edit.GET(new Request('http://fixture/receipts/1'),{params:Promise.resolve({id:'1'})});
 assert.equal(response.status,200,await response.clone().text());
 return response.json();
};

test('legacy manual exclusion is consistent in detail and edits, and never promotes an unknown rate to zero',async()=>{
 const receipt={source:'manual',raw_json:{vatEnabled:false},tax_override_mode:null,vat_amount:0,final_amount:100003};
 const unknown=fixture(1,{receipt,current:{source:'manual',tax_rate:null,tax_amount:0},
  noteAudit:{modification_note:'retained memo',after_state:{noteRevision:2}}});
 const detail=await readDetail(unknown);
 assert.equal(detail.receipt.taxOverrideMode,'exclude_all');
 assert.equal(detail.receipt.modificationNote,'retained memo');
 assert.equal(detail.receipt.noteRevision,2);
 assert.equal(detail.lines[0].taxRate,null);
 assert.equal(detail.taxSummary.totalTaxAmount,0);
 assert.equal(detail.receipt.finalAmount,100003);
 const blocked=await patch(unknown,body({expectedExistingVatRates:{10:0}}));
 assert.equal(blocked.status,422);
 assert.equal(unknown.rpcs.length,0);
 const exclusion=await patch(unknown,body({taxOverrideMode:'exclude_all',expectedNoteRevision:2}));
 assert.equal(exclusion.status,200,await exclusion.text());
 assert.equal(unknown.rpcs[0][1].p_final_amount_override,100003);
 assert.equal(unknown.rpcs[0][1].p_lines[0].tax_rate,null);
 const verified=fixture(1,{receipt,current:{source:'manual',tax_rate:0,tax_amount:0}});
 assert.equal((await patch(verified,body())).status,409);
 assert.equal((await patch(verified,body({expectedExistingVatRates:{10:0}}))).status,200);
 const explicit=await readDetail(fixture(1,{receipt:{...receipt,tax_override_mode:'apply',calculated_vat_amount:10000}}));
 assert.equal(explicit.receipt.taxOverrideMode,'apply');
});

test('native original and adjusted VAT use independent totals and breakdowns; manual reapply uses calculated VAT',async()=>{
 const native={source:'cukcuk',is_modified:true,tax_override_mode:'apply',vat_amount:8009,calculated_vat_amount:10000,
  original_tax_summary:{totalTaxAmount:8009,taxByRate:[{taxRate:8,taxAmount:8000,lineCount:1}]}};
 const line={tax_rate:10,tax_amount:8009,final_amount:100000};
 const detail=await readDetail(fixture(1,{receipt:native,current:line}));
 assert.equal(detail.receipt.vatAmount,8009);
 assert.deepEqual(detail.originalTaxSummary,{basis:'original',totalTaxAmount:8009,
  taxByRate:[{taxRate:8,taxAmount:8000,lineCount:1}],unallocatedTaxAmount:9});
 assert.deepEqual(detail.adjustedTaxSummary,{basis:'adjusted',totalTaxAmount:10000,
  taxByRate:[{taxRate:10,taxAmount:10000,lineCount:1}],unallocatedTaxAmount:0});
 assert.deepEqual(detail.taxSummary.taxByRate,detail.adjustedTaxSummary.taxByRate);
 const manual=await readDetail(fixture(1,{receipt:{...native,source:'manual',vat_amount:0,original_tax_summary:{totalTaxAmount:0,taxByRate:[]}},current:line}));
 assert.equal(manual.taxSummary.totalTaxAmount,10000);
 assert.equal(manual.taxSummary.taxByRate[0].taxRate,10);
 const unknown=await readDetail(fixture(1,{receipt:{vat_amount:8009},current:{tax_rate:null,tax_amount:8009}}));
 assert.deepEqual(unknown.taxSummary.taxByRate,[]);
 assert.equal(unknown.taxSummary.unallocatedTaxAmount,8009);
});

test('historical VAT refuses a truncated observation, receipt, parent or option response even under a lower server cap',async()=>{
 const parent={productId:1,clientId:'parent',quantity:1,expectedTaxRate:8};
 const option={isOption:true,clientId:'extra',parentClientId:'parent',additionId:'a',itemName:'Extra',quantity:1,unitPrice:1000,expectedTaxRate:8};
 const productWithOption={raw_json:{AdditionCategories:[{Id:'g',Additions:[{Id:'a',Name:'Extra',Price:1000}]}]}};
 for(const [table,count] of [['pos_product_vat_evidence',501],['pos_sales_receipts',2],['parent',1001],['option',1001],['option',null]]){
  const f=fixture(1,{counts:{[table]:count},product:productWithOption});
  const response=await f.create.POST(request('POST',createBody(1,{lines:[parent,option]})));
  assert.equal(response.status,422,table);
  assert.equal(f.writes.length,0);
 }
});
