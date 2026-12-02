import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import ts from 'typescript';
import {PGlite} from '@electric-sql/pglite';

const read=p=>readFileSync(p,'utf8');
const migration=read('supabase/migrations/20261202100205_custom_receipt_inventory_neutral.sql');
const q=async(db,sql,args=[])=>(await db.query(sql,args)).rows;

async function database({posSync=false}={}){
 const db=new PGlite();
 // Reuse the established editor's schema, without executing its tests.
 const fixture=read('tests/sales-receipt-split-payment-db.test.mjs');
 await db.exec(fixture.match(/await db\.exec\(`([\s\S]*?)`\);/)[1]);
 await db.exec("create function public.admin_update_paid_sales_receipt(bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb) returns jsonb language sql as $$select '{}'::jsonb$$;");
 await db.exec(read('supabase/migrations/20260928210713_add_sales_receipt_split_payment.sql'));
 await db.exec(`alter table pos_sales_receipts add column ref_no text,add column synced_at timestamptz;
 alter table pos_sales_receipts add column branch_id text,add column branch_code text,add column branch_name text,
 add column customer_name text,add column table_name text,add column raw_json jsonb,add column status_changed_at timestamptz,
 add column review_status text;
 alter table pos_sales_receipt_lines add column unit_id text,alter column is_excluded set default false;
 create table inventory(id bigint primary key,quantity numeric,item_name text,unit text,code text,purchase_price numeric);
 insert into inventory values(1,10,'Stock','unit','I1',1);
 alter table inventory add column item_name_vi text;
 create table inventory_logs(id bigint primary key,item_id bigint,change_quantity numeric);
 insert into inventory_logs values(1,1,-1);
 create table pos_products(id bigint primary key,source text,pos_item_id text,item_id text,item_code text,item_name text,unit_name text,is_active boolean,raw_json jsonb);
 insert into pos_products values(1,'cukcuk','p1','p1','P1','Item','unit',true,'{}');
 alter table pos_products add column branch_id text,add column item_name_vi text,add column category_name text,add column is_sold boolean;
 create table pos_item_mappings(id bigint primary key,pos_product_id bigint,target_type text,pos_option_id text,is_active boolean,archived_at timestamptz,mapping_type text,inventory_item_id bigint,quantity_multiplier numeric,mapping_version integer);
 insert into pos_item_mappings values(1,1,'product',null,true,null,'direct',1,1,1);
 alter table pos_item_mappings add column pos_item_code text,add column pos_item_name text,add column pos_unit_name text,
 add column pos_product_code_snapshot text,add column pos_product_name_snapshot text,add column pos_option_name_snapshot text,
 add column last_reconciled_at timestamptz,add column updated_at timestamptz,add column updated_by text,
 add column archived_by text,add column archive_reason text;
 create table pos_item_mapping_recipes(id bigint primary key,mapping_id bigint,inventory_item_id bigint,quantity_per_pos_unit numeric,is_active boolean,is_required boolean,version int);
 create table inventory_keg_tracking_mappings(id bigint primary key,inventory_item_id bigint,pos_product_id bigint,target_type text,is_active boolean,quantity_per_pos_unit numeric,unit text);
 create table inventory_keg_sessions(id bigint primary key,inventory_item_id bigint,started_at timestamptz,status text);
 create table pos_inventory_deductions(id bigint primary key,receipt_id bigint,invoice_ref_id text,receipt_line_id bigint,inventory_item_id bigint,mapping_id bigint,recipe_id bigint,status text,operation_type text,applied_at timestamptz,updated_at timestamptz,inventory_log_id bigint,reversal_of_deduction_id bigint,batch_receipt_id bigint);
 create table pos_inventory_deduction_receipts(id bigint primary key,receipt_id bigint,status text,workflow_type text,receipt_content_fingerprint text,applied_at timestamptz,updated_at timestamptz,created_at timestamptz);
 update pos_sales_receipts set source='cukcuk',ref_no='R1',is_modified=false,inventory_deduction_reprocess_required=false,inventory_deduction_processing_paused=false,updated_at=clock_timestamp(),ref_date='2026-09-28T12:00:00Z';
 update pos_sales_receipt_lines set source='cukcuk',item_id='p1',item_code='P1',ref_detail_id='stable-normal',inventory_item_type=1,payment_status=3,is_canceled=false,raw_json='{"privateProviderField":"must-not-be-copied"}';
 select setval(pg_get_serial_sequence('pos_sales_receipt_lines','id'),100);
 insert into pos_inventory_deductions values(1,1,'receipt-1',1,1,1,null,'applied','deduction',now()-interval '1 hour',now()-interval '1 hour',1,null,1);
 `);
 const keg=read('supabase/migrations/202607230003_unify_keg_sales_calculation.sql');
 await db.exec(keg.slice(0,keg.indexOf('create or replace function public.replace_inventory_keg(')));
 db.customContractBefore=await q(db,"select oid::int,proowner::int,proacl::text,prosecdef,proconfig from pg_proc where oid='public.admin_update_paid_sales_receipt(bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb,numeric)'::regprocedure");
 await db.exec(migration);
 if(posSync)await db.exec(read('supabase/migrations/20261202104547_custom_receipt_pos_sync_neutral.sql'));
 return db;
}

const custom=(overrides={})=>({sort_order:2,ref_detail_id:'custom-stable',parent_ref_detail_id:null,item_id:null,item_code:null,item_name:'Custom',unit_name:null,quantity:2,unit_price:100,amount:200,discount_amount:0,final_amount:200,tax_rate:0,tax_amount:0,pre_tax_amount:200,tax_reduction_amount:0,ref_detail_type:3,inventory_item_type:9,is_option:false,mapping_status:'manual',raw_json:{appCustomItem:{salesCategory:'food'}},...overrides});
const lines=db=>q(db,'select * from pos_sales_receipt_lines where receipt_id=1 order by id');
const receipt=async db=>(await q(db,'select * from pos_sales_receipts where id=1'))[0];
async function save(db,edited,request=randomUUID()){
 const before=await receipt(db);
 return (await q(db,"select admin_update_paid_sales_receipt(1,$1,$2,'owner',null,'apply',null,'other',null,$3,null) r",[before.revision,request,JSON.stringify(edited)]))[0].r;
}
const audit=db=>q(db,'select * from pos_inventory_deductions order by id');

function loader(dbClient){
 const cache=new Map(),native=createRequire(import.meta.url);
 function load(file){
  file=path.resolve(file);if(cache.has(file))return cache.get(file).exports;
  const m={exports:{}};cache.set(file,m);
  const source=ts.transpileModule(read(file),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
  new Function('require','module','exports',source)(name=>{
   if(name==='server-only')return {};
   if(name==='@/lib/supabase/server')return {supabaseServer:dbClient};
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

// Execute the query builder's selected columns and mutations against PGlite.
function pgliteClient(db){
 return {
  // VAT observation is additive and its unrelated RPC is absent from this schema.
  async rpc(name){
   assert.equal(name,'observe_pos_product_vat');
   return {error:{code:'PGRST202'}};
  },
  from(table){
   const filters=[],ordering=[],args=[];
   let selection='*',offset=0,limit='',mutation,payload;
   const param=value=>'$'+args.push(value);
   const filter=(column,operator,value)=>{
    filters.push(column+' '+operator+' '+param(value));
    return client;
   };
   const client={
    select(columns){
     selection=columns.replace(/(\w+):(\w+)->(\w+)/g,(_,alias,column,key)=>`${column}->'${key}' as ${alias}`);
     return client;
    },
    eq(k,v){return filter(k,'=',v);},
    gt(k,v){return filter(k,'>',v);},
    gte(k,v){return filter(k,'>=',v);},
    lte(k,v){return filter(k,'<=',v);},
    in(k,values){filters.push(k+' = any('+param(values)+')');return client;},
    is(k,v){assert.equal(v,null);filters.push(k+' is null');return client;},
    or(expression){
     filters.push('('+expression.split(',').map(clause=>{
      const [column,operator,value]=clause.split('.');
      if(operator==='eq')return column+' = '+param(value==='true'||value==='false'?value==='true':value);
      assert.ok(clause.endsWith('.is.null'));
      return column+(operator==='not'?' is not null':' is null');
     }).join(' or ')+')');
     return client;
    },
    order(k,{ascending=true}={}){ordering.push(k+(ascending?' asc':' desc'));return client;},
    range(a,b){offset=a;limit=b-a+1;return client;},
    limit(n){limit=n;return client;},
    returns(){return client;},
    insert(rows){mutation='insert';payload=rows;return client;},
    update(row){mutation='update';payload=row;return client;},
    async then(resolve){
     const where=filters.length?' where '+filters.join(' and '):'';
     try{
      if(mutation==='insert'){
       const columns=Object.keys(payload[0]).join(', ');
       await q(db,`insert into ${table} (${columns}) select ${columns} from json_populate_recordset(null::${table}, ${param(JSON.stringify(payload))})`,args);
      }else if(mutation==='update'){
       const columns=Object.keys(payload).join(', ');
       await q(db,`update ${table} set (${columns}) = (select ${columns} from json_populate_record(null::${table}, ${param(JSON.stringify(payload))}))${where}`,args);
      }else{
       const order=ordering.length?' order by '+ordering.join(', '):'';
       const page=limit!==''?` limit ${limit} offset ${offset}`:'';
       const rows=await q(db,`select row_to_json(result) data from (select ${selection} from ${table}${where}${order}${page}) result`,args);
       return resolve({data:rows.map(row=>row.data),error:null});
      }
      return resolve({data:null,error:null});
     }catch(error){
      return resolve({data:null,error});
     }
    },
   };
   return client;
  },
 };
}

function fingerprintInput(r,rows){return {receiptId:Number(r.id),refId:r.ref_id,source:r.source,paymentStatus:r.payment_status,isCanceled:r.is_canceled,lines:rows.map(l=>({itemId:l.item_id,itemCode:l.item_code,optionIdentity:null,refDetailId:l.ref_detail_id,parentRefDetailId:l.parent_ref_detail_id,quantity:l.quantity,isOption:l.is_option,isExcluded:l.is_excluded,isCanceled:l.is_canceled,refDetailType:l.ref_detail_type,inventoryItemType:l.inventory_item_type}))};}
async function seedApplied(db,load){
 const fp=load('lib/sales/inventory-deduction-fingerprint.ts').getReceiptContentFingerprint(fingerprintInput(await receipt(db),await lines(db)));
 await db.query("insert into pos_inventory_deduction_receipts values(1,1,'applied','initial_apply',$1,now()-interval '1 hour',now()-interval '1 hour',now()-interval '1 hour')",[fp]);return fp;
}
const bounds={businessDateFrom:'2026-09-28',businessDateTo:'2026-09-28',receiptIds:[1]};

async function legacySync(db){
 const load=loader(pgliteClient(db));
 const sync=load('lib/pos/cukcuk/sales-receipt-sync.ts');
 const {buildUnifiedInventoryDeductionPreview}=load('lib/sales/inventory-deduction-unified-preview.ts');
 const syncedAt='2026-09-28T13:00:00.000Z';
 const {id,is_excluded,mapping_status,...normal}=(await q(db,'select row_to_json(line) data from pos_sales_receipt_lines line where id=1'))[0].data;
 const nativeCustom=(quantity,detail={})=>sync.buildLineRow({
  receiptId:1,receiptRefId:'receipt-1',sortOrder:2,syncedAt,
  businessDate:'2026-09-28',refDate:'2026-09-28T12:00:00Z',paymentStatus:3,isCanceled:false,
  detail:{RefDetailID:'native-custom',RefDetailType:3,InventoryItemType:9,
   ItemName:'Native CUSTOM',Quantity:quantity,UnitPrice:100,Amount:quantity*100,...detail},
 });
 const mark=(ids,inventoryIds=ids)=>sync.markReceiptsInventoryDeductionEligible(ids,syncedAt,inventoryIds);
 const preview=async()=>(await buildUnifiedInventoryDeductionPreview(bounds)).receipts[0];
 return {
  normal,nativeCustom,saveLines:sync.saveLines,mark,preview,
  async cancel(){
   const {id,is_modified,...current}=(await sync.getExistingReceipts(['receipt-1'])).get('receipt-1');
   const result=await sync.saveReceipts([{...current,is_canceled:true,payment_status:4,synced_at:syncedAt,updated_at:syncedAt}]);
   await mark(result.autoEligibleReceiptIds,[]);
   return result;
  },
  async seedApplied(){
   const {currentFingerprint}=await preview();
   await db.query("insert into pos_inventory_deduction_receipts values(1,1,'applied','initial_apply',$1,now()-interval '1 hour',now()-interval '1 hour',now()-interval '1 hour')",[currentFingerprint]);
   assert.equal((await preview()).operationType,'no_op');
   return currentFingerprint;
  },
 };
}

test('legacy POS saveLines and unified preview keep applied inventory neutral for native CUSTOM changes',async t=>{
 for(const [scenario,steps] of [['add then update then stale',['add','update','stale']],['update after apply',['update']],['stale after apply',['stale']]]){
  await t.test(scenario,async t=>{
   const db=await database({posSync:true});
   try{
    const sync=await legacySync(db);
    const {normal,nativeCustom}=sync;
    if(steps[0]!=='add')await sync.saveLines([normal,nativeCustom(2)]);
    const original=await sync.seedApplied();
    const originalAudits=await audit(db);
    const batches=()=>q(db,'select * from pos_inventory_deduction_receipts order by id');
    const originalBatch=await batches();
    const originalLogs=await q(db,'select * from inventory_logs order by id');
    const stepsByName={
     add:{incoming:[normal,nativeCustom(2)],counts:[1,0,0],quantity:2},
     update:{incoming:[normal,nativeCustom(3)],counts:[0,1,0],quantity:3},
     stale:{incoming:[normal],counts:[0,0,1],quantity:steps.includes('update')?3:2},
    };
    const observations=[];
    for(const step of steps){
     const {incoming,counts,quantity}=stepsByName[step];
     const saved=await sync.saveLines(incoming);
     await sync.mark(saved.inventoryChangedReceiptIds);
     const state=await receipt(db);
     const current=await sync.preview();
     const persisted=(await lines(db)).find(line=>line.ref_detail_id==='native-custom');
     const observed={step,dirtyIds:saved.inventoryChangedReceiptIds,dirty:state.inventory_deduction_reprocess_required,
      operation:current.operationType,originalFingerprint:current.lastProcessedFingerprint===original,
      activeDeductionIds:current.activeDeductionIds};
     t.diagnostic(JSON.stringify(observed));
     observations.push(observed);
     assert.deepEqual([saved.createdCount,saved.updatedCount,saved.staleExcludedCount],counts,step);
     assert.equal(persisted.source,'cukcuk',step);
     assert.equal(Number(persisted.quantity),quantity,step);
     assert.equal(persisted.is_excluded,step==='stale',step);
     assert.deepEqual(await audit(db),originalAudits,step);
     assert.deepEqual(await batches(),originalBatch,step);
     assert.deepEqual(await q(db,'select * from inventory_logs order by id'),originalLogs,step);
    }
    assert.deepEqual(observations,steps.map(step=>({
     step,dirtyIds:[],dirty:false,operation:'no_op',originalFingerprint:true,activeDeductionIds:[1],
    })));
   }finally{await db.close();}
  });
 }
});

test('legacy POS sync still reprocesses normal changes and raw-alias option exclusions and rolls back canceled receipts',async t=>{
 await t.test('normal change and subsequent cancellation after a neutral CUSTOM sync',async()=>{
  const db=await database({posSync:true});
  try{
   const sync=await legacySync(db);
   await sync.seedApplied();
   const added=await sync.saveLines([sync.normal,sync.nativeCustom(2)]);
   await sync.mark(added.inventoryChangedReceiptIds);
   assert.equal((await sync.preview()).operationType,'no_op');
   const changed=await sync.saveLines([{...sync.normal,quantity:2},sync.nativeCustom(2)]);
   assert.deepEqual(changed.inventoryChangedReceiptIds,[1]);
   await sync.mark(changed.inventoryChangedReceiptIds);
   assert.equal((await sync.preview()).operationType,'reprocess_modified');
   const canceled=await sync.cancel();
   assert.equal(canceled.statusChangedCount,1);
   assert.deepEqual(canceled.autoEligibleReceiptIds,[1]);
   assert.equal((await sync.preview()).operationType,'rollback_canceled');
  }finally{await db.close();}
 });
 await t.test('stale option identity in raw JSON remains inventory-affecting',async()=>{
  const db=await database({posSync:true});
  try{
   const sync=await legacySync(db);
   await sync.saveLines([sync.normal,sync.nativeCustom(2,{OptionId:'pos-option'})]);
   await sync.seedApplied();
   const stale=await sync.saveLines([sync.normal]);
   assert.equal(stale.staleExcludedCount,1);
   assert.deepEqual(stale.inventoryChangedReceiptIds,[1]);
   await sync.mark(stale.inventoryChangedReceiptIds);
   assert.equal((await sync.preview()).operationType,'reprocess_modified');
  }finally{await db.close();}
 });
});

test('actual migration: neutral atomic edits preserve dirty/HOLD/BLOCKED and generation metadata; no audit rewriting',async()=>{
 const db=await database();try{
  assert.equal((await q(db,'select sales_custom_receipt_contract_version() v'))[0].v,1);
  assert.deepEqual(await q(db,"select oid::int,proowner::int,proacl::text,prosecdef,proconfig from pg_proc where oid='public.admin_update_paid_sales_receipt(bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb,numeric)'::regprocedure"),db.customContractBefore);
  assert.equal((await q(db,"select has_function_privilege('anon','sales_custom_receipt_contract_version()','execute') allowed"))[0].allowed,false);
  const initial=await audit(db);
  for(const state of [
   {required:true,paused:false,error:null,pending:'pending'},
   {required:false,paused:true,error:'HOLD',pending:'hold'},
   {required:true,paused:true,error:'INVENTORY_WRITER_SHADOW_BLOCKED',pending:'blocked'},
  ]){
   await db.query("update pos_sales_receipts set inventory_deduction_reprocess_required=$1,inventory_deduction_processing_paused=$2,inventory_deduction_processing_error=$3,inventory_deduction_pending_status=$4,inventory_deduction_pending_fingerprint='generation-1',inventory_deduction_auto_eligible_at='2026-09-28T13:00:00Z',inventory_deduction_last_checked_at='2026-09-28T14:00:00Z',inventory_deduction_processing_paused_at='2026-09-28T13:00:00Z'",[state.required,state.paused,state.error,state.pending]);
   const before=await receipt(db),edited=(await lines(db)).filter(l=>l.ref_detail_type!==3).concat(custom());
   const result=await save(db,edited);assert.equal(result.inventoryContentChanged,false);
   const after=await receipt(db);
   for(const key of ['inventory_deduction_reprocess_required','inventory_deduction_processing_paused','inventory_deduction_processing_paused_at','inventory_deduction_processing_error','inventory_deduction_auto_eligible_at','inventory_deduction_last_checked_at','inventory_deduction_pending_fingerprint','inventory_deduction_pending_status'])assert.deepEqual(after[key],before[key],key);
  }
  assert.deepEqual(await audit(db),initial);
  assert.equal((await lines(db)).find(l=>l.ref_detail_type===3).source,'manual');
  assert.equal((await lines(db)).find(l=>l.ref_detail_type===3).ref_detail_id,'custom-stable');
 }finally{await db.close();}
});

test('SQL Keg calculator and CUSTOM predicate reject option aliases and do not count CUSTOM sales',async()=>{
 const db=await database();try{
  await db.exec("insert into inventory_keg_tracking_mappings values(1,1,1,'product',true,100,'ml')");
  await save(db,[...(await lines(db)),custom()]);
  const result=(await q(db,"select calculate_inventory_keg_sales(1,'2026-09-28T00:00:00Z','2026-09-29T00:00:00Z') r"))[0].r;
  assert.equal(result.soldMl,100);assert.equal(result.regularUnits,1);
  for(const key of ['ParentID','InventoryItemAdditionID','InventoryItemAdditionId','AdditionID','AdditionId','OptionID','OptionId','additionId']){
   const line={...custom(),raw_json:{[key]:'option'}};
   assert.equal((await q(db,'select is_custom_receipt_inventory_line($1) v',[JSON.stringify(line)]))[0].v,false,key);
   const before=(await lines(db)).find(l=>l.ref_detail_type===3);
   assert.notDeepEqual((await q(db,'select custom_receipt_inventory_projection($1) v',[JSON.stringify([before])]))[0].v,
     (await q(db,'select custom_receipt_inventory_projection($1) v',[JSON.stringify([{...before,raw_json:line.raw_json}])]))[0].v);
  }
 }finally{await db.close();}
});

test('inventory processing after capture starts a fresh proof chain instead of hiding a later generation',async()=>{
 const db=await database();try{
  const load=loader(pgliteClient(db));await seedApplied(db,load);
  await save(db,[...(await lines(db)),custom()]);
  const old=(await receipt(db)).inventory_deduction_custom_edit_baseline;
  const fp=load('lib/sales/inventory-deduction-fingerprint.ts').getReceiptContentFingerprint(fingerprintInput(await receipt(db),await lines(db)));
  await db.query("insert into pos_inventory_deduction_receipts values(2,1,'applied','reprocess_modified',$1,clock_timestamp(),clock_timestamp(),clock_timestamp())",[fp]);
  await save(db,(await lines(db)).map(l=>l.ref_detail_type===3?{...l,quantity:8}:l));
  const fresh=(await receipt(db)).inventory_deduction_custom_edit_baseline;
  assert.notEqual(fresh.capturedAt,old.capturedAt);assert.equal(fresh.lines.length,2);
  const unified=await load('lib/sales/inventory-deduction-unified-preview.ts').buildUnifiedInventoryDeductionPreview(bounds);
  assert.equal(unified.receipts[0].lastProcessedFingerprint,fp);assert.equal(unified.receipts[0].operationType,'no_op');
 }finally{await db.close();}
});

test('actual raw preview -> unified: CUSTOM edits preserve legacy fingerprint, no-op, no false shortage; ordinary change reprocesses',async()=>{
 const db=await database();try{
  const load=loader(pgliteClient(db));const original=await seedApplied(db,load),before=await audit(db);
  const rawFn=load('lib/sales/inventory-deduction-preview.ts').buildInventoryDeductionPreview;
  const unifiedFn=load('lib/sales/inventory-deduction-unified-preview.ts').buildUnifiedInventoryDeductionPreview;
  const first=await save(db,[...(await lines(db)),custom()]);assert.equal(first.inventoryContentChanged,false);
  const base=(await receipt(db)).inventory_deduction_custom_edit_baseline;
  assert.equal(JSON.stringify(base).includes('privateProviderField'),false);
  assert.deepEqual(base.lines[0].raw_json,{});
  for(const action of ['insert','quantity','delete']){
   if(action==='quantity')await save(db,(await lines(db)).map(l=>l.ref_detail_type===3?{...l,quantity:5}:l));
   if(action==='delete')await save(db,(await lines(db)).filter(l=>l.ref_detail_type!==3));
   const raw=await rawFn(bounds),unified=await unifiedFn(bounds,{rawPreview:raw});
   const customRow=raw.receipts[0].lines.find(l=>l.refDetailId==='custom-stable');
   if(customRow){assert.equal(customRow.isOption,false);assert.equal(customRow.status,'ignored');assert.deepEqual(customRow.deductions,[]);}
   assert.equal(unified.receipts[0].operationType,'no_op');assert.equal(unified.receipts[0].stockShortage,false);
   assert.equal(unified.receipts[0].lastProcessedFingerprint,original);
  }
  assert.deepEqual(await audit(db),before);
  assert.equal((await q(db,'select receipt_content_fingerprint from pos_inventory_deduction_receipts'))[0].receipt_content_fingerprint,original);
  const ordinary=await save(db,(await lines(db)).map(l=>({...l,quantity:2})));
  assert.equal(ordinary.inventoryContentChanged,true);assert.equal((await receipt(db)).inventory_deduction_custom_edit_baseline,null);
  assert.equal((await unifiedFn(bounds)).receipts[0].operationType,'reprocess_modified');
 }finally{await db.close();}
});

test('custom-only fresh receipts cannot report shortage; ordinary shortage remains signaled; pre-migration ordinary reads work',async()=>{
 const db=await database();try{
  await db.exec('delete from pos_inventory_deductions;update inventory set quantity=0;');
  const load=loader(pgliteClient(db)),rawFn=load('lib/sales/inventory-deduction-preview.ts').buildInventoryDeductionPreview;
  const unifiedFn=load('lib/sales/inventory-deduction-unified-preview.ts').buildUnifiedInventoryDeductionPreview;
  let result=await unifiedFn(bounds);assert.equal(result.receipts[0].stockShortage,true);
  await save(db,[custom()]);
  result=await unifiedFn(bounds);assert.equal(result.receipts[0].stockShortage,false);assert.equal(result.receipts[0].operationType,'no_op');
  assert.equal((await rawFn(bounds)).receipts[0].lines[0].isOption,false);
  await db.exec('alter table pos_sales_receipts drop column inventory_deduction_custom_edit_baseline');
  assert.equal((await unifiedFn(bounds)).receipts[0].operationType,'no_op');
 }finally{await db.close();}
});

test('baseline chains, normal transitions, RPC retries and transaction failure keep stock and audits intact',async()=>{
 const db=await database();try{
  const original=await lines(db),req=randomUUID();await save(db,[...original,custom()],req);
  const baseline=(await receipt(db)).inventory_deduction_custom_edit_baseline;
  await save(db,(await lines(db)).map(l=>l.ref_detail_type===3?{...l,item_name:'Renamed',quantity:9}:l));
  assert.deepEqual((await receipt(db)).inventory_deduction_custom_edit_baseline,baseline);
  const rev=(await receipt(db)).revision;await save(db,original,req);assert.equal((await receipt(db)).revision,rev);
  const before=await receipt(db),beforeLines=await lines(db);
  await db.exec("create function reject_payment() returns trigger language plpgsql as $$begin raise exception 'synthetic_payment_failure';end$$;create trigger reject_payment before insert on pos_sales_receipt_payments for each row execute function reject_payment();");
  await assert.rejects(save(db,original),/synthetic_payment_failure/);
  assert.deepEqual(await receipt(db),before);assert.deepEqual(await lines(db),beforeLines);
  await db.exec('drop trigger reject_payment on pos_sales_receipt_payments');
  const transition=await save(db,(await lines(db)).map(l=>l.ref_detail_type===3?{...l,item_id:'p1',item_code:'P1',ref_detail_type:1,inventory_item_type:1}:l));
  assert.equal(transition.inventoryContentChanged,true);assert.equal((await receipt(db)).inventory_deduction_custom_edit_baseline,null);
  assert.equal(Number((await q(db,'select quantity from inventory'))[0].quantity),10);
  assert.equal((await q(db,'select count(*) n from inventory_logs'))[0].n,1);
 }finally{await db.close();}
});

test('existing modification audit records CUSTOM addition, name/quantity/price/VAT/category edits and deletion exactly once per request',async()=>{
 const db=await database();try{
  const req=randomUUID();await save(db,[...(await lines(db)),custom()],req);
  let records=await q(db,'select * from pos_sales_receipt_modifications order by id');
  assert.deepEqual(records[0].before_state.customLines,[]);
  const added=records[0].after_state.customLines[0];
  assert.ok(added.id);assert.deepEqual({...added,id:null},{id:null,refDetailId:'custom-stable',itemName:'Custom',quantity:2,unitPrice:100,taxRate:0,salesCategory:'food',source:'manual'});
  await save(db,(await lines(db)).map(l=>l.ref_detail_type===3?{...l,item_name:'Changed',quantity:3,unit_price:400,tax_rate:8,raw_json:{appCustomItem:{salesCategory:'beverage'},privateProviderField:'not-an-audit-field'}}:l));
  records=await q(db,'select * from pos_sales_receipt_modifications order by id');
  assert.deepEqual(records[1].before_state.customLines,[added]);
  assert.deepEqual(records[1].after_state.customLines,[{...added,itemName:'Changed',quantity:3,unitPrice:400,taxRate:8,salesCategory:'beverage'}]);
  assert.equal(JSON.stringify(records).includes('privateProviderField'),false);
  const revision=(await receipt(db)).revision;
  await save(db,await lines(db),req);assert.equal((await receipt(db)).revision,revision);
  assert.equal((await q(db,'select count(*) n from pos_sales_receipt_modifications'))[0].n,2);
  await save(db,(await lines(db)).filter(l=>l.ref_detail_type!==3));
  records=await q(db,'select * from pos_sales_receipt_modifications order by id');
  assert.deepEqual(records[2].before_state.customLines,records[1].after_state.customLines);
  assert.deepEqual(records[2].after_state.customLines,[]);
 }finally{await db.close();}
});
