// BABA-POS-01 app logic with the real preview engine (no database): edit delta per mapping type,
// settled receipts in raw/unified previews.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import ts from 'typescript';

function loader(){
 const cache=new Map(),native=createRequire(import.meta.url);
 const supabaseServer={from(){throw new Error('no database in this test');}};
 function load(file){
  file=path.resolve(file);if(cache.has(file))return cache.get(file).exports;
  const m={exports:{}};cache.set(file,m);
  const source=ts.transpileModule(readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
  new Function('require','module','exports',source)(name=>{
   if(name==='server-only')return {};
   if(name==='@/lib/supabase/server')return {supabaseServer};
   if(name==='@/lib/pos/mapping-validation')return {validatePosMappings:async()=>({summary:{}})};
   if(name.startsWith('@/')||name.startsWith('.')){
    let target=name.startsWith('@/')?path.resolve(name.slice(2)):path.resolve(path.dirname(file),name);
    if(!target.endsWith('.ts'))target+='.ts';return load(target);
   }
   return native(name);
  },m,m.exports);
  return m.exports;
 }
 return load;
}
const load=loader();
const delta=load('lib/sales/receipt-edit-inventory-delta.ts');
const preview=load('lib/sales/inventory-deduction-preview.ts');
const unified=load('lib/sales/inventory-deduction-unified-preview.ts');

const product=(id,code,extra={})=>({id,source:'cukcuk',branch_id:null,pos_item_id:'p-'+code,item_id:'p-'+code,item_code:code,item_name:code,
 item_name_vi:null,category_name:null,unit_name:null,is_active:true,is_sold:true,raw_json:{},...extra});
const mapping=(id,productId,type,inventoryItemId=null,multiplier=1)=>({id,pos_item_code:null,pos_item_name:null,pos_unit_name:null,mapping_type:type,
 inventory_item_id:inventoryItemId,quantity_multiplier:multiplier,is_active:true,pos_product_id:productId,target_type:'product',pos_option_id:null,
 pos_product_code_snapshot:null,pos_product_name_snapshot:null,pos_option_name_snapshot:null,mapping_version:1,last_reconciled_at:null,
 updated_at:null,updated_by:null,archived_at:null,archived_by:null,archive_reason:null});
const catalog={
 products:[product(1,'BEER'),product(2,'COCKTAIL'),product(3,'COMBO',{raw_json:{Children:[{Id:'p-BEER',Code:'BEER',Quantity:2}]}}),
  product(4,'MANUAL'),product(5,'UNMAPPED'),product(6,'IGNORED'),product(7,'DUP'),product(8,'DUP',{pos_item_id:'p-DUP2',item_id:'p-DUP2'})],
 mappings:[mapping(1,1,'direct',1),mapping(2,2,'recipe'),mapping(3,3,'combo'),mapping(4,4,'manual'),mapping(6,6,'ignore')],
 recipes:[{id:21,mapping_id:2,inventory_item_id:2,quantity_per_pos_unit:0.05,is_active:true,is_required:true,version:1},
  {id:22,mapping_id:2,inventory_item_id:3,quantity_per_pos_unit:0.02,is_active:true,is_required:true,version:1}],
 kegTrackingMappings:[],activeKegSessions:[],
 inventoryRows:[1,2,3].map(id=>({id,item_name:'I'+id,item_name_vi:null,code:null,unit:'u',quantity:0,part:null})),
};
const receipt={id:10,ref_id:'ref-10',ref_no:'R10',business_date:'2026-10-20',ref_date:'2026-10-20T13:00:00Z',source:'cukcuk',payment_status:3,
 is_canceled:false,total_amount:null,discount_amount:null,vat_amount:null,final_amount:null,receive_amount:null,return_amount:null,
 is_modified:true,review_status:null,updated_at:'2026-10-20T13:00:00Z'};
let nextId=100;
const line=(code,quantity,extra={})=>({id:nextId++,receipt_id:10,receipt_ref_id:'ref-10',ref_detail_id:'ref-'+code,parent_ref_detail_id:null,sort_order:1,
 item_id:'p-'+code,item_code:code,item_name:code,unit_name:null,quantity,unit_price:1,amount:quantity,discount_amount:0,final_amount:quantity,
 tax_rate:0,tax_amount:0,ref_detail_type:1,inventory_item_type:1,is_option:false,is_excluded:false,is_canceled:false,mapping_status:'direct',
 raw_json:{},ref_date:null,synced_at:null,updated_at:null,...extra});
const withQty=(l,quantity)=>({...l,quantity});
const run=(beforeLines,afterLines)=>delta.buildReceiptEditInventoryDelta({receipt,beforeLines,afterLines,catalog});
const sum=(changes,item)=>Number(changes.filter(c=>c.inventoryItemId===item).reduce((s,c)=>s+c.quantity,0).toFixed(6));

test('direct, recipe and combo edits produce only the per-item difference',()=>{
 const beer=line('BEER',2),cocktail=line('COCKTAIL',1),combo=line('COMBO',1);
 let r=run([beer],[withQty(beer,5)]);
 assert.equal(r.blockedReason,null);assert.equal(sum(r.changes,1),3);assert.equal(r.changes[0].mappingType,'direct');
 assert.equal(r.changes[0].refDetailId,'ref-BEER');assert.equal(r.changes[0].mappingId,1);
 r=run([cocktail],[withQty(cocktail,3)]);
 assert.equal(sum(r.changes,2),0.1);assert.equal(sum(r.changes,3),0.04);assert.ok(r.changes.every(c=>c.recipeId));
 r=run([combo],[withQty(combo,2)]);
 assert.equal(sum(r.changes,1),2);
 // Decrease, delete and add.
 r=run([beer,cocktail],[withQty(beer,1)]);
 assert.equal(sum(r.changes,1),-1);assert.equal(sum(r.changes,2),-0.05);assert.equal(sum(r.changes,3),-0.02);
 const added=line('BEER',2,{id:-1,ref_detail_id:'manual-10-x-1'});
 r=run([cocktail],[cocktail,added]);
 assert.deepEqual(r.changes.map(c=>[c.refDetailId,c.inventoryItemId,c.quantity]),[['manual-10-x-1',1,2]]);
 // Unchanged lines contribute nothing even when other lines change.
 r=run([beer,cocktail],[beer,withQty(cocktail,2)]);
 assert.equal(sum(r.changes,1),0);assert.equal(r.changes.length,2);
});

test('non-inventory edits produce no change and no catalog-dependent work',()=>{
 const beer=line('BEER',2);
 const after={...beer,unit_price:999,amount:1998,final_amount:1998,tax_rate:10,item_name:'renamed'};
 assert.equal(delta.hasReceiptEditInventoryLineChange([beer],[after]),false);
 const r=run([beer],[after]);assert.deepEqual(r.changes,[]);assert.equal(r.blockedReason,null);
 assert.deepEqual(r.basis,[{id:beer.id,ref:'ref-BEER',parent:null,item:'p-BEER',code:'BEER',quantity:2,type:1,inventoryType:1,
  option:false,excluded:false,canceled:false,rawParent:null,optionIdentity:null}]);
 assert.equal(r.contentChanged,false);
});

test('manual, ignore and unmapped lines keep the current zero-deduction policy; ambiguous mapping blocks',()=>{
 for(const code of ['MANUAL','IGNORED','UNMAPPED']){
  const l=line(code,1);const r=run([l],[withQty(l,4)]);
  assert.deepEqual(r.changes,[],code);assert.equal(r.blockedReason,null,code);
 }
 const dup=line('DUP',1,{item_id:null});
 const r=run([dup],[withQty(dup,3)]);
 assert.ok(r.blockedReason,'ambiguous catalog match must fail the whole delta');
 // An untouched blocked line does not block an unrelated change.
 const beer=line('BEER',1);
 assert.equal(run([dup,beer],[dup,withQty(beer,2)]).blockedReason,null);
});

test('raw preview marks settled receipts skipped; unified never recomputes them except cancel rollback',()=>{
 const l=line('BEER',3);
 const data=(settled)=>({receipts:[receipt],lines:[l],...catalog,inventoryRows:catalog.inventoryRows.map(r=>({...r,quantity:100})),payments:[],appliedDeductions:[],settledReceiptIds:settled});
 const open=preview.evaluateInventoryDeductionPreview({businessDateFrom:'2026-10-20',businessDateTo:'2026-10-20'},data([]));
 assert.equal(open.receipts[0].status,'ready');assert.equal(open.receipts[0].inventorySettled,false);
 const settled=preview.evaluateInventoryDeductionPreview({businessDateFrom:'2026-10-20',businessDateTo:'2026-10-20'},data([10]));
 assert.equal(settled.receipts[0].status,'skipped');assert.equal(settled.receipts[0].inventorySettled,true);
 assert.ok(settled.receipts[0].blockedReasons.includes(preview.INVENTORY_SETTLED_REASON));

 const unifiedReceipt=(extra={})=>({...receipt,inventory_deduction_processing_paused:false,inventory_deduction_processing_error:null,
  inventory_deduction_reprocess_required:true,inventory_deduction_auto_eligible_at:'2026-10-20T14:00:00Z',...extra});
 const deductions=[{id:1,receipt_id:10,status:'applied',operation_type:'deduction',applied_at:'2026-10-20T13:30:00Z',updated_at:null,
  inventory_log_id:1,reversal_of_deduction_id:null,batch_receipt_id:1}];
 const workflows=[{id:1,receipt_id:10,status:'applied',workflow_type:'initial_apply',receipt_content_fingerprint:'old-version',
  applied_at:'2026-10-20T13:30:00Z',updated_at:null,created_at:null}];
 const classify=(r,p)=>unified.evaluateUnifiedInventoryDeductionPreview({businessDateFrom:'2026-10-20',businessDateTo:'2026-10-20'},
  [r],[l],p,deductions,workflows).receipts[0].operationType;
 assert.equal(classify(unifiedReceipt(),open),'reprocess_modified');
 assert.equal(classify(unifiedReceipt(),settled),'no_op');
 // Canceled receipts are outside the raw preview; the real cancel rollback stays available.
 assert.equal(classify(unifiedReceipt({is_canceled:true,payment_status:4}),{receipts:[]}),'rollback_canceled');
 // Never-deducted waived receipt (e.g. 7692): no initial apply resurrection.
 assert.equal(unified.evaluateUnifiedInventoryDeductionPreview({businessDateFrom:'2026-10-20',businessDateTo:'2026-10-20'},
  [unifiedReceipt({is_modified:false})],[l],settled,[],[]).receipts[0].operationType,'no_op');
 assert.equal(unified.evaluateUnifiedInventoryDeductionPreview({businessDateFrom:'2026-10-20',businessDateTo:'2026-10-20'},
  [unifiedReceipt({is_modified:false})],[l],open,[],[]).receipts[0].operationType,'initial_apply');
});

test('FINAL: every mapped change carries the mapping/recipe evidence the writer re-verifies',()=>{
 const beer=line('BEER',2),cocktail=line('COCKTAIL',1),combo=line('COMBO',1);
 for(const [before,after] of [[[beer],[withQty(beer,5)]],[[cocktail],[withQty(cocktail,3)]],[[combo],[withQty(combo,2)]],[[beer,cocktail],[withQty(beer,1)]]]){
  const r=run(before,after);
  const mapped=new Set(r.catalog.filter(e=>e.kind==='mapping').map(e=>e.id));
  for(const c of r.changes) if(c.mappingId!=null) assert.ok(mapped.has(c.mappingId),`evidence for mapping ${c.mappingId}`);
  for(const e of r.catalog.filter(e=>e.kind==='mapping')){
   const m=catalog.mappings.find(row=>Number(row.id)===e.id);
   assert.deepEqual(e,{kind:'mapping',id:Number(m.id),type:m.mapping_type??null,inventoryItemId:m.inventory_item_id==null?null:Number(m.inventory_item_id),
    multiplier:m.quantity_multiplier==null?null:Number(m.quantity_multiplier),version:Number(m.mapping_version??1)});
   const recipes=r.catalog.find(x=>x.kind==='recipes'&&x.mappingId===e.id);
   assert.deepEqual(recipes.rows.map(x=>x.id),catalog.recipes.filter(x=>Number(x.mapping_id)===e.id&&x.is_active===true).map(x=>Number(x.id)).sort((a,b)=>a-b));
  }
 }
 assert.deepEqual(run([beer],[{...beer,unit_price:1}]).catalog,[]);
});

test('FINAL: a canceled settled receipt only rolls back deductions it actually holds',()=>{
 const l=line('BEER',3);
 const r={...receipt,is_canceled:true,payment_status:4,inventory_deduction_processing_paused:false,inventory_deduction_processing_error:null,
  inventory_deduction_reprocess_required:true,inventory_deduction_auto_eligible_at:'2026-10-20T14:00:00Z'};
 const range={businessDateFrom:'2026-10-20',businessDateTo:'2026-10-20'};
 const active=[{id:1,receipt_id:10,status:'applied',operation_type:'deduction',applied_at:'2026-10-20T13:30:00Z',updated_at:null,
  inventory_log_id:1,reversal_of_deduction_id:null,batch_receipt_id:1}];
 const op=(deductions)=>unified.evaluateUnifiedInventoryDeductionPreview(range,[r],[l],{receipts:[]},deductions,[],
  {latestWorkflowOnly:false,settledReceiptIds:[10]}).receipts[0];
 assert.equal(op(active).operationType,'rollback_canceled');
 const none=op([]);assert.equal(none.operationType,'no_op');assert.equal(none.canExecute,false);
});

test('FINAL-2: basis mirrors the inventory projection fields; zero results keep their catalog evidence',()=>{
 const opt=line('BEER',1,{ref_detail_type:'2',inventory_item_type:null,quantity:'1.23456789',
  raw_json:{ParentID:12,AdditionID:'  ',OptionID:' opt-7 '}});
 assert.deepEqual(delta.getReceiptEditInventoryBasis([opt])[0],{id:opt.id,ref:'ref-BEER',parent:null,item:'p-BEER',code:'BEER',
  quantity:1.234568,type:2,inventoryType:null,option:false,excluded:false,canceled:false,rawParent:'12',optionIdentity:'opt-7'});
 // A changed manual/unmapped line has no stock effect but still carries what that zero was computed from.
 const manual=line('MANUAL',1);const r=run([manual],[withQty(manual,4)]);
 assert.deepEqual(r.changes,[]);assert.equal(r.contentChanged,true);
});
