import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import ts from 'typescript';
import {PGlite} from '@electric-sql/pglite';
import {baseSql, currentNotificationMigration, payload, U} from './helpers/notification-fixture.mjs';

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
 alter table inventory add column item_name_vi text, add column part text;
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

function loader(dbClient, {realMappingValidation = false} = {}){
 const cache=new Map(),native=createRequire(import.meta.url);
 function load(file){
  file=path.resolve(file);if(cache.has(file))return cache.get(file).exports;
  const m={exports:{}};cache.set(file,m);
  const source=ts.transpileModule(read(file),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
  new Function('require','module','exports',source)(name=>{
   if(name==='server-only')return {};
   if(name==='@/lib/supabase/server')return {supabaseServer:dbClient};
   if(!realMappingValidation && name==='@/lib/pos/mapping-validation')return {validatePosMappings:async()=>({summary:{}})};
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

const workMigration = read('supabase/migrations/20261204153851_pos_inventory_work_status.sql');
const workOptimization = read('supabase/migrations/20261221104744_optimize_pos_inventory_work_canceled_candidates.sql');
const posShortage = 'inventory.pos_deduction_pending';
const adminScope = { scope: 'admin' };
const barScope = { scope: 'part', part: 'bar' };

async function workDatabase() {
  const db = await database();
  await db.exec(baseSql);
  await db.exec(currentNotificationMigration);
  await db.exec(`alter table pos_inventory_deductions add column deduct_quantity_total numeric, add column deduct_quantity numeric;
   alter table pos_inventory_deduction_receipts add column error_message text;
   update pos_inventory_deductions set deduct_quantity = 1;
   update inventory set part = 'bar', item_name = 'Bar ingredient';
   grant select on all tables in schema public to service_role;`);
  return db;
}

async function notificationCall(db, fn, ...args) {
  const params = args.map((item, index) => item && typeof item === 'object' ? `$${index+1}::jsonb` : `$${index+1}`);
  await db.exec('set role service_role');
  try {
    return (await q(db, `select public.${fn}(${params.join(',')}) result`,
      args.map(item => item && typeof item === 'object' ? JSON.stringify(item) : item)))[0].result;
  } finally {
    await db.exec('reset role');
  }
}

test('02B: snapshot uses unified history, attributes composite work by target, and retains old business days', async t => {
  const db = await workDatabase();
  try {
    await db.exec(workMigration);
    await db.exec(workOptimization);
    const client = pgliteClient(db);
    let oldRequests = 0, oldRows = 0, oldBytes = 0;
    const load = loader({ ...client, from(table) {
      const query = client.from(table);
      const then = query.then;
      query.then = (resolve) => then((result) => {
        oldRequests++;
        oldRows += result.data?.length ?? 0;
        oldBytes += Buffer.byteLength(JSON.stringify(result.data));
        return resolve(result);
      });
      return query;
    } }, {realMappingValidation:true});
    const evaluate = load('lib/sales/inventory-work-status-server.ts').evaluateInventoryWork;
    const getSnapshot = () => notificationCall(db, 'pos_inventory_work_snapshot_v1');
    const readWork = async (scope = adminScope) => evaluate(await getSnapshot(), scope);
    await db.exec(`
      delete from pos_inventory_deductions;
      update inventory set quantity = 1.5;
      update pos_sales_receipts set inventory_deduction_auto_eligible_at = now(), ref_no='FINANCIAL-REF';
      update pos_sales_receipt_lines set quantity = 2;
    `);
    const started = performance.now();
    const old = await load('lib/sales/inventory-deduction-unified-preview.ts').buildUnifiedInventoryDeductionPreview(bounds);
    const oldMs = performance.now() - started;
    const newStarted = performance.now();
    const snapshot = await getSnapshot();
    const actual = evaluate(snapshot, adminScope);
    t.diagnostic(JSON.stringify({ baseline: { requests: oldRequests, rows: oldRows, dbBytes: oldBytes,
      responseBytes: Buffer.byteLength(JSON.stringify({ok:true,preview:old})), ms: Math.round(oldMs) },
      work: { requests: 1, rows: Object.values(snapshot).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0),
        dbBytes: Buffer.byteLength(JSON.stringify(snapshot)), responseBytes: Buffer.byteLength(JSON.stringify({ok:true,status:actual})),
        ms: Math.round(performance.now() - newStarted) } }));
    assert.equal(old.receipts[0].stockShortage, true);
    assert.equal(actual.entries[0].items[0].shortage, old.receipts[0].stockShortageItems[0].shortageQuantity);

    await db.exec(`insert into inventory(id,quantity,item_name,code,unit,part) values(2,0,'Kitchen ingredient','I2','unit','kitchen'),
      (3,0,'Unknown ingredient','I3','unit',null);
      update pos_item_mappings set mapping_type = 'recipe' where id=1;
      insert into pos_item_mapping_recipes values(1,1,1,1,true,true,1),(2,1,2,1,true,true,1),(3,1,3,1,true,true,1);
      insert into pos_sales_receipt_lines(id,receipt_id,quantity,is_option,is_excluded,ref_detail_type,inventory_item_type,item_id,item_code)
        values(200,1,1,false,false,1,1,'UNMAPPED','UNMAPPED');
      insert into pos_sales_receipts(id,ref_id,source,business_date,payment_status,inventory_deduction_auto_eligible_at)
        values(2,'payment','cukcuk','2026-05-01',1,null),(4,'custom-only','manual','2026-05-01',3,now());
      insert into pos_sales_receipt_lines(id,receipt_id,quantity,ref_detail_type,inventory_item_type,is_option)
        values(400,4,1,3,9,false);
    `);
    const work = await readWork();
    assert.deepEqual([work.count, work.waitingCount], [1, 0]);
    assert.equal(work.entries.some(entry => entry.receiptId === 2), false);
    assert.equal(work.entries.some(entry => entry.receiptId === 4), false);
    const composite = work.entries.find(entry => entry.receiptId === 1);
    assert.deepEqual(new Set(composite.reasons), new Set(['shortage', 'blocked']));
    assert.equal(composite.items.length, 3);
    const bar = await readWork(barScope);
    assert.deepEqual([bar.count, bar.waitingCount], [1, 0]);
    assert.deepEqual(Object.keys(bar.entries[0]), ['businessDate', 'items', 'reasons', 'execution']);
    assert.deepEqual(bar.entries[0].items.map(item => item.name), ['Bar ingredient']);
    assert.doesNotMatch(JSON.stringify(bar), /Kitchen ingredient|Unknown ingredient|FINANCIAL-REF|receiptId|blocked/);
    assert.equal((await readWork({ scope: 'part', part: null })).count, 0);
    await db.exec(`delete from pos_sales_receipt_lines where id=200;
      update inventory set quantity=10;
      insert into pos_sales_receipts(id,source,ref_id,business_date,payment_status,inventory_deduction_auto_eligible_at)
       values(3,'cukcuk','other-paid','2026-09-29',3,now());
      insert into pos_sales_receipt_lines(id,receipt_id,quantity,ref_detail_type,inventory_item_type,item_id,item_code)
       values(300,3,9,1,1,'p1','P1');`);
    const batch = await getSnapshot();
    for (const id of [1, 3]) {
      const individual = { ...batch, receipts: batch.receipts.filter(r => r.id === id), lines: batch.lines.filter(l => l.receipt_id === id) };
      assert.deepEqual(evaluate(batch, adminScope).entries.find(r => r.receiptId === id),
        evaluate(individual, adminScope).entries[0]);
    }
    assert.deepEqual((await readWork(barScope)).entries.map(entry => entry.reasons), [['deduction'], ['deduction']]);
    await db.exec("update pos_sales_receipts set inventory_deduction_processing_error='stock_check_boundary_requires_review' where id=1");
    // 11-A: held by the physical-count boundary with nothing short is reviewed in the receipt, another error stays.
    assert.deepEqual((await readWork(barScope)).entries.map(entry => entry.reasons), [['deduction']]);
    await db.exec("update pos_sales_receipts set inventory_deduction_processing_error='admin_edit_failed' where id=1");
    assert.deepEqual((await readWork(barScope)).entries[0].reasons, ['blocked']);
    await db.exec('update pos_sales_receipts set inventory_deduction_processing_error=null where id=1');
    // Sufficient stock alone leaves both paid receipts pending. A current applied workflow clears one.
    const fp = await seedApplied(db, load);
    await db.exec(`update pos_sales_receipts set inventory_deduction_pending_status='needs_check:insufficient_stock' where id=1;
      insert into pos_inventory_deductions(id,receipt_id,invoice_ref_id,inventory_item_id,status,operation_type,inventory_log_id,deduct_quantity)
       values(4,1,'receipt-1',1,'applied','deduction',4,2);`);
    assert.equal((await readWork()).entries.some(entry => entry.receiptId === 1), false);
    await save(db, [...await lines(db), custom()]);
    assert.equal((await readWork()).entries.some(entry => entry.receiptId === 1), false);
    await db.exec(`update pos_sales_receipt_lines set quantity=20 where id=1;
      update pos_sales_receipts set inventory_deduction_reprocess_required=true where id=1;`);
    const reprocess = (await readWork()).entries.find(entry => entry.receiptId === 1);
    assert.deepEqual(new Set(reprocess.reasons), new Set(['shortage', 'reprocessHeld']));
    assert.equal(reprocess.items.find(item => item.name === 'Bar ingredient').shortage, 8);
    await db.exec('update pos_sales_receipts set is_canceled=true where id=1');
    assert.deepEqual((await readWork()).entries.find(entry => entry.receiptId === 1).reasons, ['rollback']);
    const canceled = load('lib/sales/inventory-deduction-fingerprint.ts').getReceiptContentFingerprint(
      fingerprintInput(await receipt(db), await lines(db)));
    await db.query(`insert into pos_inventory_deduction_receipts values(2,1,'applied','rollback_canceled',$1,now(),now(),now());
      `, [canceled]);
    await db.exec(`insert into pos_inventory_deductions(id,receipt_id,inventory_item_id,status,operation_type,inventory_log_id,reversal_of_deduction_id,deduct_quantity)
      values(5,1,1,'applied','revert',5,4,2);`);
    assert.equal((await readWork()).entries.some(entry => entry.receiptId === 1), false);
    assert.notEqual(canceled, fp);
    const toDay = load('lib/store-settings/business-time-core.ts').calculateStoreBusinessDate;
    assert.equal(toDay('2026-09-29T02:59:59+07:00'), composite.businessDate);
    assert.equal(toDay('2026-09-29T03:00:00+07:00'), '2026-09-29');
  } finally { await db.close(); }
});

test('02B: more than 1000 rows per collection, explicit overflow and service-only access', async () => {
  const db = await workDatabase();
  try {
    await db.exec(workMigration);
    await db.exec(workOptimization);
    await db.exec(`update pos_sales_receipts set inventory_deduction_pending_status='old' where id=1;
      insert into pos_sales_receipts(id,ref_id,source,business_date,payment_status,inventory_deduction_auto_eligible_at)
        select i,'queued-'||i,'cukcuk','2026-05-02',3,now() from generate_series(2,1002) i;
      insert into pos_inventory_deduction_receipts
        select i,1,'applied','initial_apply',null,now(),now(),now() from generate_series(2,1002) i;
      insert into pos_inventory_deductions(id,receipt_id,status,inventory_log_id)
        select i,1,'applied',i from generate_series(2,1002) i;
      insert into pos_sales_receipt_lines(id,receipt_id) select i,1 from generate_series(2,1002) i;`);
    const snapshot = await notificationCall(db, 'pos_inventory_work_snapshot_v1');
    assert.deepEqual([snapshot.receipts.length,snapshot.lines.length,snapshot.deductions.length,snapshot.workflows.length],
      [1002,1002,1002,1001]);
    for (const role of ['anon','authenticated']) {
      await db.exec(`set role ${role}`);
      await assert.rejects(db.query('select pos_inventory_work_snapshot_v1()'), /permission denied/);
      await db.exec('reset role');
    }
    await db.exec(`insert into pos_sales_receipts(id,ref_id,source,business_date,payment_status,inventory_deduction_auto_eligible_at)
      select i,'queued-'||i,'cukcuk','2026-05-02',3,now() from generate_series(1003,5001) i;`);
    assert.deepEqual(await notificationCall(db, 'pos_inventory_work_snapshot_v1'), {status:'overflow'});
  } finally { await db.close(); }
});

test('02B-FINAL: paid queue, durable reprocess holds and active cancel can be candidates; historical and unpaid receipts cannot', async t => {
  const db = await workDatabase();
  try {
    await db.exec(workMigration);
    await db.exec(workOptimization);
    await db.exec(`
      create index pos_sales_receipts_auto_deduction_eligible_idx on pos_sales_receipts
        (inventory_deduction_auto_eligible_at,inventory_deduction_last_checked_at,id)
        where inventory_deduction_auto_eligible_at is not null;
      create index pos_inventory_deduction_receipts_receipt_idx on pos_inventory_deduction_receipts(receipt_id,status);
      create index pos_inventory_deductions_receipt_id_idx on pos_inventory_deductions(receipt_id);
      create index pos_receipt_lines_receipt_id_fixture on pos_sales_receipt_lines(receipt_id);
      update pos_sales_receipts set inventory_deduction_auto_eligible_at=now(), inventory_deduction_last_checked_at=null where id=1;
      delete from pos_inventory_deductions;
      insert into pos_sales_receipts(id,ref_id,source,business_date,payment_status,inventory_deduction_auto_eligible_at)
        values (2,'unpaid','cukcuk','2026-05-27',1,now()),(3,'unflagged-cancel','cukcuk','2026-07-01',3,null),
          (4,'durable-hold','cukcuk','2026-07-02',3,null);
      update pos_sales_receipts set is_canceled=true where id=3;
      insert into pos_inventory_deductions(id,receipt_id,inventory_item_id,status,operation_type,inventory_log_id,deduct_quantity)
        values(10,3,1,'applied','deduction',10,2);
      insert into pos_inventory_deduction_receipts(id,receipt_id,status,workflow_type,receipt_content_fingerprint,error_message)
        values(8,4,'failed','reprocess_modified','test-fingerprint','legacy_metadata_missing');
      insert into pos_sales_receipts(id,ref_id,source,business_date,payment_status)
        select i,'historical-'||i,'cukcuk','2026-10-15',3 from generate_series(100,4978) i;
      insert into pos_sales_receipt_lines(id,receipt_id,item_code,item_id,quantity,ref_detail_type,inventory_item_type)
        select 10000+i.id*3+n,i.id,'P1','p1',1,1,1 from pos_sales_receipts i
        cross join generate_series(0,2) n where i.id between 100 and 4978;
      insert into pos_sales_receipts(id,ref_id,source,business_date,payment_status,inventory_deduction_pending_status)
        select i,'flagged-'||i,'cukcuk','2026-09-01',3,'old-pending' from generate_series(10,16) i;
      insert into pos_sales_receipt_lines(id,receipt_id,item_code,item_id,quantity,ref_detail_type,inventory_item_type)
        select 40000+i,i,'P1','p1',1,1,1 from generate_series(10,16) i;
      analyze;
    `);
    const load = loader(pgliteClient(db));
    const evaluate = load('lib/sales/inventory-work-status-server.ts').evaluateInventoryWork;
    const functionBody = workOptimization.match(/as \$\$\r?\n(\s*with reprocess_holds[\s\S]+?)\r?\n\$\$;/)[1];
    const plan = (await q(db,'explain (analyze,buffers,format json) '+functionBody))[0]['QUERY PLAN'][0];
    const started = performance.now();
    const snapshot = await notificationCall(db,'pos_inventory_work_snapshot_v1');
    const status = evaluate(snapshot,adminScope,true);
    const diagnostic = {
      candidates: snapshot.receipts.length, historicalReceipts:4879, historicalLines:14637, requests:1,
      relatedRows:Object.fromEntries(Object.entries(snapshot).filter(([key,value])=>key!=='receipts'&&Array.isArray(value)).map(([key,value])=>[key,value.length])),
      dbBytes: Buffer.byteLength(JSON.stringify(snapshot)), responseBytes:Buffer.byteLength(JSON.stringify({ok:true,status})),
      planningMs:plan['Planning Time'], dbExecutionMs:plan['Execution Time'], totalMs:Number((performance.now()-started).toFixed(1)),
    };
    const nodes = [];
    function summarize(node) {
      if (node['Relation Name']) nodes.push({ type:node['Node Type'], relation:node['Relation Name'],
        index:node['Index Name'], returned:node['Actual Rows'], loops:node['Actual Loops'] });
      (node.Plans ?? []).forEach(summarize);
    }
    summarize(plan.Plan);
    t.diagnostic(JSON.stringify({ ...diagnostic, planNodes:nodes }));
    assert.deepEqual(snapshot.receipts.map(r=>r.id).sort((a,b)=>a-b),[1,3,4,10,11,12,13,14,15,16]);
    assert.equal(status.entries.find(r=>r.receiptId===1).execution,'available');
    assert.equal(status.entries.find(r=>r.receiptId===3).items[0].restore,2);
    assert.equal(status.entries.some(r=>r.receiptId===4),false,'stale execution fingerprint does not prove a current hold');
    await db.exec(`insert into pos_inventory_deductions(id,receipt_id,status,operation_type,inventory_log_id,reversal_of_deduction_id)
      values(11,3,'applied','revert',11,10);
      insert into pos_inventory_deduction_receipts(id,receipt_id,status,workflow_type,receipt_content_fingerprint)
      values(9,4,'applied','reprocess_modified','completed');`);
    assert.ok((await notificationCall(db,'pos_inventory_work_snapshot_v1')).receipts.every(r=>r.id!==3&&r.id!==4));
  } finally { await db.close(); }
});

test('05-D: modern and legacy cancellation matches preserve the snapshot, work scopes and function ACL', async () => {
  const db = await workDatabase();
  try {
    await db.exec(workMigration);
    await db.exec(`
      insert into pos_sales_receipts(id,ref_id,source,business_date,payment_status,is_canceled) values
        (2,'modern','cukcuk','2026-12-20',3,true), (3,'legacy','cukcuk','2026-12-20',3,true),
        (4,'restored','cukcuk','2026-12-20',3,true), (5,'failed-reversal','cukcuk','2026-12-20',3,true),
        (6,'belongs-to-modern','cukcuk','2026-12-20',3,true), (7,null,'cukcuk','2026-12-20',3,true),
        (8,'','cukcuk','2026-12-20',3,true), (9,'not-canceled','cukcuk','2026-12-20',3,false),
        (10,'failed-deduction','cukcuk','2026-12-20',3,true);
      insert into pos_inventory_deductions(id,receipt_id,invoice_ref_id,inventory_item_id,status,operation_type,reversal_of_deduction_id,deduct_quantity) values
        (2,2,'belongs-to-modern',1,'applied','deduct',null,2),
        (3,null,'legacy',1,'success','deduct',null,3),
        (4,null,'restored',1,'applied','deduct',null,4),
        (5,null,'failed-reversal',1,'applied','deduct',null,5),
        (7,null,null,1,'applied','deduct',null,7),
        (8,null,'',1,'applied','deduct',null,8),
        (9,null,'not-canceled',1,'applied','deduct',null,9),
        (10,null,'failed-deduction',1,'failed','deduct',null,10),
        (11,null,'modern',1,'applied','deduct',null,1),
        (12,4,'restored',1,'success','revert',4,4),
        (13,5,'failed-reversal',1,'failed','revert',5,5);`);
    const metadata = () => q(db, `select oid,proowner,proacl::text,provolatile,prosecdef,proconfig
      from pg_proc where oid = 'public.pos_inventory_work_snapshot_v1()'::regprocedure`);
    const contract = await metadata();
    const before = await notificationCall(db, 'pos_inventory_work_snapshot_v1');
    assert.deepEqual(before.receipts.map(r => r.id), [2,3,5,8]);
    assert.deepEqual(before.deductions.map(d => [d.id,d.receipt_id]), [[2,2],[3,3],[5,5],[8,8],[11,2]]);

    await db.exec(workOptimization);
    const after = await notificationCall(db, 'pos_inventory_work_snapshot_v1');
    assert.deepEqual(await metadata(), contract);
    assert.deepEqual(after, before);
    const evaluate = loader(pgliteClient(db))('lib/sales/inventory-work-status-server.ts').evaluateInventoryWork;
    const admin = evaluate(after, adminScope, true);
    assert.deepEqual(admin, evaluate(before, adminScope, true));
    assert.equal(admin.entries.find(r => r.receiptId === 3).items[0].restore, 3);
    const part = evaluate(after, barScope, true);
    assert.deepEqual(part, evaluate(before, barScope, true));
    assert.equal(part.count, 4);
    assert.ok(part.entries.every(entry => !('receiptId' in entry) && !('refNo' in entry)));
    assert.equal(evaluate(after, { scope: 'part', part: 'kitchen' }, true).count, 0);
  } finally { await db.close(); }
});

test('02B-FINAL: reprocess retains the old target across parts and distinguishes gate, zero and unknown stock', async () => {
  const db = await workDatabase();
  try {
    await db.exec(workMigration);
    await db.exec(workOptimization);
    const load = loader(pgliteClient(db));
    const evaluate = load('lib/sales/inventory-work-status-server.ts').evaluateInventoryWork;
    await seedApplied(db,load);
    await db.exec(`
      insert into inventory(id,quantity,item_name,unit,part) values(2,10,'Kitchen target','unit','kitchen');
      update pos_item_mappings set inventory_item_id=2 where id=1;
      update pos_sales_receipt_lines set quantity=2 where id=1;
      update pos_sales_receipts set inventory_deduction_reprocess_required=true where id=1;`);
    const get = () => notificationCall(db,'pos_inventory_work_snapshot_v1');
    const snap = await get();
    const bar = evaluate(snap,barScope,true).entries[0];
    const kitchenScope = {scope:'part',part:'kitchen'};
    const kitchen = evaluate(snap,kitchenScope,true).entries[0];
    assert.deepEqual(bar.items.map(({name,required,restore})=>({name,required,restore})),
      [{name:'Bar ingredient',required:0,restore:1}]);
    assert.deepEqual(kitchen.items.map(({name,required,restore})=>({name,required,restore})),
      [{name:'Kitchen target',required:2,restore:0}]);
    assert.equal(bar.execution,'available');
    assert.deepEqual(bar.reasons,['reprocess']);
    const held = evaluate(snap,barScope,false).entries[0];
    assert.deepEqual(held.reasons,['reprocessHeld']);
    assert.equal(held.execution,'held');
    const fp=load('lib/sales/inventory-deduction-fingerprint.ts').getReceiptContentFingerprint(fingerprintInput(await receipt(db),await lines(db)));
    await db.query(`update pos_sales_receipts set inventory_deduction_pending_fingerprint=$1,
      inventory_deduction_pending_status='needs_check:pos_reprocess_migration_required' where id=1`,[fp]);
    assert.equal(evaluate(await get(),barScope,true).entries[0].execution,'held');
    await db.exec('update inventory set quantity=0 where id=2');
    const zero=evaluate(await get(),kitchenScope,true).entries[0].items[0];
    assert.equal(zero.available,0);
    assert.equal(zero.shortage,2);
    await db.exec('update inventory set quantity=null where id=2');
    const unknown=evaluate(await get(),kitchenScope,true).entries[0].items[0];
    assert.equal(unknown.available,null);
    assert.equal(unknown.shortage,null);
    assert.deepEqual(unknown.reasons,['quantityUnknown','reprocessHeld']);
    assert.doesNotMatch(JSON.stringify(kitchen),/Bar ingredient|receiptId|refNo/);
    await db.exec(`update pos_sales_receipts set inventory_deduction_reprocess_required=false,
      inventory_deduction_pending_status=null,inventory_deduction_pending_fingerprint=null where id=1;`);
    await db.query(`insert into pos_inventory_deduction_receipts(id,receipt_id,status,workflow_type,receipt_content_fingerprint,error_message)
      values(9,1,'failed','reprocess_modified',$1,'legacy_metadata_missing')`,[fp]);
    assert.equal(evaluate(await get(),barScope,true).entries[0].execution,'held');
  } finally { await db.close(); }
});

test('02B: notification scope gates recipient fan-out, list, read, click and delayed Push', async () => {
  const db = await workDatabase();
  try {
    const create = (key, inventoryTargets) => notificationCall(db, 'notification_upsert_v2', posShortage, key,
      payload({ href: '/admin/sales/receipts?receiptId=42', bodyKo: 'private POS details', ...inventoryTargets }), new Date().toISOString());
    const read = (id) => notificationCall(db, 'notification_list_v1', id, 'all', null, 30);
    const open = (id, event) => notificationCall(db, 'notification_push_open_v1', id, event);
    await db.exec(`update notification_private.policies set enabled=true,in_app_enabled=true,push_enabled=true,
        rules='{"groups":[{"roles":["owner","leader"],"parts":[]}],"userIds":[6,8]}'
      where type_code='${posShortage}';
      insert into notification_private.push_subscriptions(user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
        select id,1790000000,repeat(id::text,43),1,'https://fcm.googleapis.com/fcm/send/'||id,
         'B'||repeat('A',86),repeat('C',22),now()+interval '2 days' from users where id in (1,5,6,7);
      insert into inventory(id,quantity,item_name,part) values(2,0,'Kitchen','kitchen'),(3,0,'Unknown',null);`);
    const old = await create('receipt:41:stock');
    assert.equal((await read(U.leaderBar)).items.length, 1);
    const existingDeliveries = (await q(db, 'select count(*) n from notification_private.push_deliveries'))[0].n;
    await db.exec(workMigration);
    assert.equal((await q(db, 'select count(*) n from notification_private.push_deliveries'))[0].n, existingDeliveries);
    assert.equal((await read(U.leaderBar)).items.length, 0);
    assert.equal((await open(U.leaderBar, old.id)).status, 'not_found');
    const targets = { inventoryTargets: [{id:1,part:'bar'},{id:2,part:'kitchen'},{id:3,part:'hall'}] };
    const event = await create('receipt:42:stock',targets);
    assert.equal(event.status, 'created');
    assert.deepEqual((await q(db, 'select user_id from notification_private.recipients where notification_id=$1 order by user_id', [event.id])).map(row => Number(row.user_id)), [1,5,6]);
    assert.equal((await create('receipt:42:stock',targets)).id, event.id);
    assert.match((await read(U.owner)).items[0].bodyKo, /private/);
    const bar = (await read(U.leaderBar)).items[0];
    assert.equal(bar.subjectId, null);
    assert.doesNotMatch(JSON.stringify(bar), /private|receiptId/);
    assert.equal(bar.href, '/admin/sales/monthly#pos-inventory-work');
    assert.equal((await open(U.leaderBar, event.id)).href, bar.href);
    assert.equal((await open(U.leaderHall, event.id)).status, 'not_found');
    assert.equal((await notificationCall(db,'notification_mark_read_v1',U.leaderBar,event.id)).item.href, bar.href);
    assert.equal((await read(U.leaderBar)).items[0].status,'open');
    await db.exec(`update users set part='hall' where id=5;
      update inventory set part='hall' where id=2;`);
    assert.equal((await read(U.leaderBar)).items.length, 0);
    assert.equal((await open(U.leaderKitchen, event.id)).status, 'not_found');
    assert.equal((await notificationCall(db,'notification_mark_all_read_v1',U.leaderKitchen,event.id)).updated, 0);
    assert.equal((await notificationCall(db,'notification_unread_count_v1',U.leaderKitchen)).unreadCount, 0);
    const push = await notificationCall(db,'notification_push_claim_v1',event.id,12,90);
    assert.deepEqual(push.items.map(item => item.endpoint.split('/').at(-1)), ['1']);
    assert.equal(push.skipped,2);
    assert.doesNotMatch(JSON.stringify(push), /private POS details|receiptId/);
  } finally { await db.close(); }
});
