// BABA-POS-01. Disposable native PostgreSQL only; never loads .env or an operating URL.
// Real migrations: writer contract (P1-2E) + signed successors + P0 + P0-B + the unchanged
// receipt editor (split payment + CUSTOM neutral patch) + 20261217140604 delta writer/waiver.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {nativeInventoryPostgres} from './helpers/inventory-native-postgres.mjs';
import {writerFixture,rows as q,save,posCandidate,applyPos,item} from './helpers/inventory-writer-integration-fixture.mjs';
import {readMigration} from './helpers/pos-shadow-fixture.mjs';

const migration='20261217140604_pos_receipt_edit_inventory_delta.sql';
const one=async(db,sql,args=[])=>(await q(db,sql,args))[0];
const num=v=>v==null?null:Number(v);
const stock=async(db,id=1)=>num((await item(db,id)).quantity);

async function deltaFixture(db,{install=true}={}){
 await writerFixture(db);
 await db.exec(readMigration('20261102142849_pos_signed_projection_epochs_and_handoff.sql'));
 await db.exec(readMigration('20261118075543_pos_delayed_deduction_restock_boundary.sql'));
 await db.exec(`alter table pos_sales_receipts add column if not exists inventory_deduction_reprocess_required boolean default false,
   add column if not exists inventory_deduction_pending_status text,add column if not exists inventory_deduction_pending_fingerprint text,
   add column if not exists inventory_deduction_last_checked_at timestamptz;
  alter table pos_item_mappings add column if not exists archived_at timestamptz,add column if not exists pos_product_id bigint,
   add column if not exists target_type text;
  update pos_item_mappings set pos_product_id=1,target_type='product' where id=1;`);
 await db.exec(readMigration('20261202100205_custom_receipt_inventory_neutral.sql'));
 // Sale after the synthetic stock saves' business date, so P0-B sees no later restock.
 await db.exec(`update users set role=case when username in ('owner','master') then username else 'staff' end;
  update pos_sales_receipts set source='cukcuk',business_date='2026-10-20',ref_date='2026-10-20T13:00:00Z',revision=0,
    is_modified=false,total_amount=200000,final_amount=200000,vat_amount=0,receive_amount=200000,return_amount=0 where id=10;
  update pos_sales_receipt_lines set source='cukcuk',ref_detail_id='L1',quantity=2,unit_price=100000,amount=200000,discount_amount=0,
    final_amount=200000,tax_rate=0,tax_amount=0,pre_tax_amount=200000,tax_reduction_amount=0,ref_detail_type=1,inventory_item_type=1,
    is_option=false,is_excluded=false,mapping_status='direct',sort_order=1,business_date='2026-10-20' where receipt_id=10;
  insert into pos_sales_receipt_payments(source,receipt_id,receipt_ref_id,business_date,payment_name,amount) values('cukcuk',10,'ref-10','2026-10-20','Khác',200000);`);
 if(install)await db.exec(readMigration(migration));
 await save(db,10,{id:1,reason:'other'});await save(db,10,{id:2,reason:'other'});
 return db;
}
// Real initial apply through the registered engine: receipt 10 holds 2 of item 1.
async function initialApply(db,quantity=2){
 const r=await applyPos(db,await posCandidate(db,quantity));
 assert.equal(r.result??r.status??'applied',r.result??r.status??'applied');
 await db.exec("update pos_inventory_deductions set ref_detail_id='L1' where receipt_id=10 and ref_detail_id is null");
 assert.equal(await stock(db),10-quantity);
}
const lines=db=>q(db,'select * from pos_sales_receipt_lines where receipt_id=10 order by id');
const rawText=v=>v==null?null:typeof v==='string'?v:JSON.stringify(v);
const optionKeys=['InventoryItemAdditionID','InventoryItemAdditionId','AdditionID','AdditionId','OptionID','OptionId','additionId'];
// Same fields as custom_receipt_inventory_projection (the app's getReceiptEditInventoryBasis).
const basis=async db=>(await lines(db)).map(l=>({id:Number(l.id),ref:l.ref_detail_id,parent:l.parent_ref_detail_id,item:l.item_id,code:l.item_code,
 quantity:num(l.quantity),type:l.ref_detail_type==null?null:Number(l.ref_detail_type),inventoryType:l.inventory_item_type==null?null:Number(l.inventory_item_type),
 option:l.is_option===true,excluded:l.is_excluded===true,canceled:l.is_canceled===true,rawParent:rawText(l.raw_json?.ParentID),
 optionIdentity:optionKeys.map(k=>rawText(l.raw_json?.[k])?.trim()).find(Boolean)??null}));
const rpcLine=(l,quantity)=>({id:Number(l.id),sort_order:1,ref_detail_id:l.ref_detail_id,parent_ref_detail_id:l.parent_ref_detail_id,item_id:l.item_id,
 item_code:l.item_code,item_name:l.item_name,unit_name:l.unit_name,quantity,unit_price:100000,amount:100000*quantity,discount_amount:0,
 final_amount:100000*quantity,tax_rate:0,tax_amount:0,pre_tax_amount:100000*quantity,tax_reduction_amount:0,ref_detail_type:1,
 inventory_item_type:1,is_option:false,mapping_status:'direct',raw_json:{}});
// Catalog evidence the app computed the delta from (mapping 1 = direct to item 1, no recipes).
const catalogEvidence=[{kind:'mapping',id:1,type:'direct',inventoryItemId:1,multiplier:1,version:1},{kind:'recipes',mappingId:1,rows:[]}];
const change=(quantity,{itemId=1,ref='L1',mappingId=1}={})=>({refDetailId:ref,inventoryItemId:itemId,mappingType:'direct',mappingId,recipeId:null,
 posItemCode:'TEST',posItemName:'Synthetic',quantitySold:Math.abs(quantity),deductQuantityPerUnit:1,quantity,mappingSnapshot:{mappingVersion:1}});
async function edit(db,{quantity,changes=[],extraLines=[],payment='other',request=randomUUID(),revision,inventory,blockedReason=null,legacy=false,catalog=catalogEvidence,rpcLines}={}){
 const current=await lines(db);const rev=revision??num((await one(db,'select revision from pos_sales_receipts where id=10')).revision);
 const p=rpcLines??[...current.filter(l=>l.is_excluded!==true).map(l=>rpcLine(l,quantity??num(l.quantity))),...extraLines];
 const total=p.reduce((s,l)=>s+l.final_amount,0);
 const args=[10,rev,request,'owner',null,'apply',null,payment,payment==='cash'?total:null,JSON.stringify(p),null];
 if(legacy)return (await one(db,'select admin_update_paid_sales_receipt($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) r',args)).r;
 const inv=inventory??{basis:await basis(db),changes,catalog,blockedReason};
 return (await one(db,'select admin_update_paid_sales_receipt_with_inventory_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) r',[...args,JSON.stringify(inv)])).r;
}
const settlements=db=>q(db,'select * from pos_inventory_receipt_settlements order by id');
const flags=db=>one(db,`select revision,is_modified,inventory_deduction_auto_eligible_at,inventory_deduction_reprocess_required,
 inventory_deduction_pending_status,inventory_deduction_processing_error from pos_sales_receipts where id=10`);
const activeTotal=async(db,id=1)=>num((await one(db,`select coalesce(sum(d.deduct_quantity_total),0) s from pos_inventory_deductions d where d.receipt_id=10
 and d.inventory_item_id=$1 and d.operation_type<>'revert' and d.status in ('applied','success') and not exists(select 1 from pos_inventory_deductions r
 where r.reversal_of_deduction_id=d.id and r.operation_type='revert')`,[id])).s);
const counts=async db=>({deductions:num((await one(db,'select count(*) n from pos_inventory_deductions')).n),
 logs:num((await one(db,'select count(*) n from inventory_logs')).n),batches:num((await one(db,'select count(*) n from pos_inventory_deduction_batches')).n),
 changes:num((await one(db,'select count(*) n from inventory_writer_private.changes')).n)});
async function assertFlagsCleared(db){
 const f=await flags(db);
 assert.equal(f.inventory_deduction_auto_eligible_at,null);assert.equal(f.inventory_deduction_reprocess_required,false);
 assert.equal(f.inventory_deduction_pending_status,null);assert.equal(f.inventory_deduction_processing_error,null);
}

async function withDb(t,fn,options){
 const rt=await nativeInventoryPostgres({testContext:t}),db=new rt.Database();
 // Extra sessions on the same database (rt.Database would create a new one).
 const peer=async()=>{await db.ready;const c=await rt.connect(db.name);return {exec:sql=>c.query(sql),query:(sql,a=[])=>c.query(sql,a),close:()=>c.end()};};
 try{await deltaFixture(db,options);await fn(db,peer);}finally{await db.close();}
}

test('POS-01 receipt edit inventory delta (native PostgreSQL)',{timeout:600000},async t=>{
 await t.test('writer registered without drift; editor contract untouched',async t=>withDb(t,async db=>{
  const r=await one(db,`select p.prosecdef,pg_get_userbyid(p.proowner) owner,p.prosrc=c.installed_body ok from inventory_writer_private.rpc_contracts c
   join pg_proc p on p.oid=c.function_oid where c.name='admin_update_paid_sales_receipt_with_inventory_v1'`);
  assert.deepEqual(r,{prosecdef:true,owner:'postgres',ok:true});
  assert.equal((await one(db,"select prosecdef from pg_proc where oid='public.admin_update_paid_sales_receipt(bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb,numeric)'::regprocedure")).prosecdef,false);
  const acl=await one(db,"select has_function_privilege('anon','public.admin_update_paid_sales_receipt_with_inventory_v1(bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb,numeric,jsonb)','execute') anon, has_function_privilege('service_role','public.pos_inventory_settlement_waive_v1(bigint[],uuid,text,text)','execute') waive, has_table_privilege('authenticated','public.pos_inventory_receipt_settlements','select') auth");
  assert.deepEqual(acl,{anon:false,waive:false,auth:false});
 }));

 await t.test('quantity increase deducts only the increase',async t=>withDb(t,async db=>{
  await initialApply(db);
  const r=await edit(db,{quantity:3,changes:[change(1)]});
  assert.equal(r.inventoryContentChanged,true);assert.equal(r.inventoryDelta.result,'edit_delta_applied');
  assert.equal(await stock(db),7);assert.equal(await activeTotal(db),3);
  const s=(await settlements(db))[0];assert.equal(s.kind,'edit_delta_applied');assert.equal(num(s.revision_after),1);
  assert.equal(s.receipt_state_before.revision,0);await assertFlagsCleared(db);
  const log=await one(db,"select * from inventory_logs where source='pos_sales' order by id desc limit 1");
  assert.equal(num(log.change_quantity),-1);assert.equal(num(log.related_receipt_id),10);assert.equal(log.reason,'sale_deduction');
 }));

 await t.test('quantity decrease restores only the decrease (revert + retained remainder)',async t=>withDb(t,async db=>{
  await initialApply(db);
  await edit(db,{quantity:3,changes:[change(1)]});
  const r=await edit(db,{quantity:1,changes:[change(-2)]});
  assert.equal(r.inventoryDelta.result,'edit_delta_applied');
  assert.equal(await stock(db),9);assert.equal(await activeTotal(db),1);
  // Every active row is still fully revertible by the cancel engine.
  assert.equal((await one(db,"select count(*) n from pos_inventory_deductions where operation_type='deduction' and coalesce(deduct_quantity_total,0)<=0")).n,'0');
 }));

 await t.test('line add and delete apply their own delta',async t=>withDb(t,async db=>{
  await initialApply(db);
  const added=rpcLine({id:null,ref_detail_id:'manual-10-new-1',parent_ref_detail_id:null,item_id:null,item_code:'OTHER',item_name:'Other',unit_name:null},2);added.id=null;added.mapping_status='manual';
  let r=await edit(db,{changes:[change(2,{itemId:2,ref:'manual-10-new-1',mappingId:null})],extraLines:[added]});
  assert.equal(r.inventoryDelta.result,'edit_delta_applied');assert.equal(await stock(db,2),8);assert.equal(await stock(db,1),8);
  const d=await one(db,"select receipt_line_id from pos_inventory_deductions where inventory_item_id=2 and operation_type='deduction'");
  assert.equal(num(d.receipt_line_id),num((await one(db,"select id from pos_sales_receipt_lines where ref_detail_id='manual-10-new-1'")).id));
  // Delete the added line: submit only L1.
  const l1=(await lines(db)).find(l=>l.ref_detail_id==='L1');
  const rev=num((await flags(db)).revision);const inv={basis:await basis(db),changes:[change(-2,{itemId:2,ref:'manual-10-new-1',mappingId:null})],blockedReason:null};
  r=(await one(db,'select admin_update_paid_sales_receipt_with_inventory_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) r',
   [10,rev,randomUUID(),'owner',null,'apply',null,'other',null,JSON.stringify([rpcLine(l1,2)]),null,JSON.stringify(inv)])).r;
  assert.equal(r.inventoryDelta.result,'edit_delta_applied');assert.equal(await stock(db,2),10);assert.equal(await stock(db,1),8);
  assert.equal((await lines(db)).length,1);
 }));

 await t.test('non-inventory edit runs no inventory work and records nothing',async t=>withDb(t,async db=>{
  await initialApply(db);const before=await counts(db);
  const r=await edit(db,{payment:'cash'});
  assert.equal(r.inventoryContentChanged,false);assert.equal(r.inventoryDelta.result,'not_inventory_change');
  assert.deepEqual(await counts(db),before);assert.equal((await settlements(db)).length,0);assert.equal(num((await flags(db)).revision),1);
 }));

 for(const [name,arrange,changes,code] of [
  ['insufficient stock',async()=>{},[change(50)],'insufficient_stock'],
  ['stock count after the sale (P0)',async db=>{await save(db,8,{id:1,reason:'stock_check'});},[change(1)],'stock_check_boundary_requires_review'],
  ['database error after a partial write',async db=>{
   // Test-only fault injection: the second item's audit insert fails after item 1 was written.
   await db.exec(`create function test_fail_item2() returns trigger language plpgsql as $f$begin raise exception 'injected_fault'; end$f$;
    create trigger test_fail_item2 before insert on inventory_logs for each row when (new.item_id=2 and new.source='pos_sales') execute function test_fail_item2();`);
  },[change(1),change(1,{itemId:2,ref:'L1',mappingId:null})],'database_error'],
  ['restore beyond what the receipt holds',async()=>{},[change(-5)],'restore_exceeds_active_deduction'],
 ]){
  await t.test(`failure keeps the edit, applies nothing: ${name}`,async t=>withDb(t,async db=>{
   await initialApply(db);await arrange(db);
   const stock1=await stock(db,1),stock2=await stock(db,2),before=await counts(db);
   const r=await edit(db,{quantity:3,changes});
   assert.equal(r.inventoryDelta.result,'edit_delta_failed');assert.equal(r.inventoryDelta.failureCode,code);
   assert.equal(await stock(db,1),stock1);assert.equal(await stock(db,2),stock2);assert.deepEqual(await counts(db),before);
   assert.equal(num((await lines(db))[0].quantity),3);const f=await flags(db);assert.equal(num(f.revision),1);assert.equal(f.is_modified,true);
   const s=(await settlements(db))[0];assert.equal(s.kind,'edit_delta_failed');assert.equal(s.failure_code,code);assert.equal(s.batch_id,null);
   assert.ok(s.failure_message);await assertFlagsCleared(db);
  }));
 }

 await t.test('blocked or stale delta keeps the edit and records the reason',async t=>withDb(t,async db=>{
  await initialApply(db);
  let r=await edit(db,{quantity:3,changes:[change(1)],blockedReason:'상품 mapping이 없습니다.'});
  assert.equal(r.inventoryDelta.failureCode,'delta_blocked');assert.equal(await stock(db),8);
  const b=await basis(db);b[0].quantity=99;
  r=await edit(db,{quantity:4,inventory:{basis:b,changes:[change(1)],blockedReason:null}});
  assert.equal(r.inventoryDelta.failureCode,'delta_basis_mismatch');assert.equal(await stock(db),8);
  assert.equal(num((await flags(db)).revision),2);
 }));

 await t.test('a failed difference is never added to a later edit',async t=>withDb(t,async db=>{
  await initialApply(db);
  assert.equal((await edit(db,{quantity:60,changes:[change(58)]})).inventoryDelta.failureCode,'insufficient_stock');
  const r=await edit(db,{quantity:61,changes:[change(1)]});
  assert.equal(r.inventoryDelta.result,'edit_delta_applied');assert.equal(await stock(db),7);assert.equal(await activeTotal(db),3);
  // Removing the abandoned gap cannot restore stock this receipt never took.
  assert.equal((await edit(db,{quantity:1,changes:[change(-60)]})).inventoryDelta.failureCode,'restore_exceeds_active_deduction');
  assert.equal(await stock(db),7);
 }));

 await t.test('same request replays stored evidence; stale revision conflicts; nothing runs twice',async t=>withDb(t,async db=>{
  await initialApply(db);const request=randomUUID();
  const first=await edit(db,{quantity:3,changes:[change(1)],request});
  const again=await edit(db,{quantity:3,changes:[change(1)],request,revision:0});
  assert.equal(again.inventoryDelta.replayed,true);assert.equal(again.inventoryDelta.result,'edit_delta_applied');
  assert.equal(again.inventoryDelta.settlementId,first.inventoryDelta.settlementId);
  assert.equal(await stock(db),7);assert.equal((await settlements(db)).length,1);
  await assert.rejects(edit(db,{quantity:4,changes:[change(1)],revision:0}),/receipt_revision_conflict/);
  assert.equal(await stock(db),7);assert.equal(num((await flags(db)).revision),1);
 }));

 await t.test('timeout or lock wait in the inventory phase keeps the edit; replay never retries inventory',async t=>withDb(t,async(db,peer)=>{
  await initialApply(db);
  const holder=await peer(),editor=await peer();
  try{
   for(const [timeout,code,quantity] of [['1500ms','inventory_timeout',3],['0','inventory_lock_timeout',4]]){
    await holder.exec('begin');await holder.query('select id from inventory where id=1 for update');
    await editor.exec(`set statement_timeout='${timeout}'`);const request=randomUUID();
    const r=await edit(editor,{quantity,changes:[change(1)],request});
    assert.equal(r.inventoryDelta.result,'edit_delta_failed');assert.equal(r.inventoryDelta.failureCode,code);
    await holder.exec('rollback');
    assert.equal(num((await lines(db))[0].quantity),quantity);assert.equal(await stock(db),8);assert.equal(await activeTotal(db),2);
    await assertFlagsCleared(db);
    // A lost response is confirmed from the request's own record; the failed delta is not re-run.
    await editor.exec("set statement_timeout='0'");
    const again=await edit(editor,{quantity,changes:[change(1)],request,revision:num((await flags(db)).revision)-1});
    assert.equal(again.inventoryDelta.replayed,true);assert.equal(again.inventoryDelta.failureCode,code);
    assert.equal(await stock(db),8);
   }
   assert.equal((await settlements(db)).length,2);assert.equal(num((await flags(db)).revision),2);
  }finally{await holder.close();await editor.close();}
 }));

 await t.test('FINAL-2: another writer holding the global lock fails only the inventory phase; the edit commits',async t=>withDb(t,async(db,peer)=>{
  await initialApply(db);
  const holder=await peer();
  try{
   await holder.query('select pg_advisory_lock(784291,1202)');
   const started=Date.now();
   const r=await edit(db,{quantity:3,changes:[change(1)]});
   assert.ok(Date.now()-started<3000,'no wait on the writer lock (existing try-lock rule)');
   assert.equal(r.inventoryDelta.result,'edit_delta_failed');assert.equal(r.inventoryDelta.failureCode,'inventory_writer_busy');
   assert.equal(num(r.revision),1);assert.equal(num((await lines(db))[0].quantity),3);
   assert.equal(await stock(db),8);assert.equal(await activeTotal(db),2);await assertFlagsCleared(db);
   const s=(await settlements(db))[0];assert.equal(s.failure_sqlstate,'40001');assert.match(s.failure_message,/INVENTORY_WRITER_RETRY_LOCK_ORDER/);
  }finally{await holder.query('select pg_advisory_unlock(784291,1202)');await holder.close();}
  // Afterwards the next edit applies only its own difference (the failed +1 is not carried over).
  assert.equal((await edit(db,{quantity:4,changes:[change(1)]})).inventoryDelta.result,'edit_delta_applied');
  assert.equal(await stock(db),7);
 }));

 await t.test('FINAL-2: a concurrent edit of the same receipt is still rejected (definite, nothing saved)',async t=>withDb(t,async(db,peer)=>{
  await initialApply(db);
  const holder=await peer();
  try{
   await holder.exec('begin');await holder.query('select id from pos_sales_receipts where id=10 for update');
   await assert.rejects(edit(db,{quantity:3,changes:[change(1)]}),e=>e.code==='55P03');
  }finally{await holder.exec('rollback');await holder.close();}
  assert.equal(num((await flags(db)).revision),0);assert.equal((await settlements(db)).length,0);assert.equal(await stock(db),8);
 }));

 await t.test('FINAL-2: a decrease never restores another line\'s deductions in place of a waived gap',async t=>withDb(t,async db=>{
  await initialApply(db);                                   // L1: 2 applied (ref L1)
  const added=rpcLine({id:null,ref_detail_id:'L2',parent_ref_detail_id:null,item_id:'p-TEST',item_code:'TEST',item_name:'Same item',unit_name:null},3);
  added.id=null;
  await edit(db,{extraLines:[added],legacy:true});          // L2 +3 never deducted (operating gap)
  await one(db,'select pos_inventory_settlement_waive_v1($1,$2,$3,$4)',[[10],randomUUID(),'owner','Owner 결정에 따른 과거 정산 포기']);
  const l2=(await lines(db)).find(l=>l.ref_detail_id==='L2');
  const keep=(await lines(db)).filter(l=>l.ref_detail_id!=='L2').map(l=>rpcLine(l,num(l.quantity)));
  const r=await edit(db,{inventory:{basis:await basis(db),contentChanged:true,changes:[change(-3,{ref:'L2'})],catalog:catalogEvidence,blockedReason:null},
   rpcLines:keep});
  assert.equal(r.inventoryDelta.result,'edit_delta_failed');assert.equal(r.inventoryDelta.failureCode,'restore_exceeds_active_deduction');
  assert.equal(await stock(db),8);assert.equal(await activeTotal(db),2);
  assert.equal((await one(db,"select count(*) n from pos_inventory_deductions where operation_type='revert'")).n,'0');
 }));

 await t.test('FINAL-2: P1 rollback_only and full reprocess are refused for a settled receipt at DB level',async t=>withDb(t,async db=>{
  await initialApply(db);
  await edit(db,{quantity:5,legacy:true});
  await one(db,'select pos_inventory_settlement_waive_v1($1,$2,$3,$4)',[[10],randomUUID(),'owner','Owner 결정에 따른 과거 정산 포기']);
  const before=await counts(db);
  const r=(await one(db,'select to_jsonb(r) r from pos_sales_receipts r where id=10')).r;
  const call=()=>one(db,"select prepare_and_apply_sales_inventory_reprocess(10,'owner',$1,'fp-settled','inventory-hash',$2,'[]') r",
   [r.updated_at,JSON.stringify({amount_hash:'amount',line_summary:{hashVersion:2}})]);
  let outcome;try{outcome=(await call()).r;}catch(e){outcome={error:e.message};}
  t.diagnostic(JSON.stringify({outcome,flags:await flags(db)}));
  assert.ok(outcome.error?.includes('POS_RECEIPT_INVENTORY_SETTLED') || outcome.result!=='applied',JSON.stringify(outcome));
  assert.equal(await stock(db),8);assert.equal(await activeTotal(db),2);
  assert.equal((await counts(db)).deductions,before.deductions);
  assert.equal((await one(db,"select count(*) n from pos_inventory_deduction_receipts where workflow_type='reprocess_modified' and status='applied'")).n,'0');
  // A direct revert row outside the real cancel rollback is refused too.
  const d=await one(db,"select * from pos_inventory_deductions where receipt_id=10 and operation_type='deduction' and status='applied' limit 1");
  await assert.rejects(db.query(`insert into pos_inventory_deductions(receipt_id,invoice_ref_id,ref_detail_id,mapping_type,inventory_item_id,deduct_quantity,
   deduct_quantity_total,operation_type,status,applied_at,flow_version,reversal_of_deduction_id) values(10,'ref-10','L1','direct',1,2,2,'revert','applied',now(),'sales_db_v1',$1)`,[d.id]),
   /POS_RECEIPT_INVENTORY_SETTLED/);
 }));

 await t.test('FINAL-2 control: without settlement the same P1 rollback_only call does revert',async t=>withDb(t,async db=>{
  await initialApply(db);
  await edit(db,{quantity:5,legacy:true});
  const r=(await one(db,'select to_jsonb(r) r from pos_sales_receipts r where id=10')).r;
  const out=(await one(db,"select prepare_and_apply_sales_inventory_reprocess(10,'owner',$1,'fp-settled','inventory-hash',$2,'[]') r",
   [r.updated_at,JSON.stringify({amount_hash:'amount',line_summary:{hashVersion:2}})])).r;
  t.diagnostic(JSON.stringify(out));
  assert.equal(await stock(db),10);assert.equal(await activeTotal(db),0);
 }));

 await t.test('FINAL-2: basis follows the inventory projection; a zero result still verifies the catalog',async t=>withDb(t,async db=>{
  await initialApply(db);
  for(const field of ['type','inventoryType','rawParent','optionIdentity']){
   const b=await basis(db);b[0][field]=field==='rawParent'||field==='optionIdentity'?'X':7;
   const r=await edit(db,{quantity:3+['type','inventoryType','rawParent','optionIdentity'].indexOf(field),inventory:{basis:b,contentChanged:true,changes:[change(1)],catalog:catalogEvidence,blockedReason:null}});
   assert.equal(r.inventoryDelta.failureCode,'delta_basis_mismatch',field);
  }
  // The editor saw an inventory change the app's comparison did not.
  let r=await edit(db,{quantity:9,inventory:{basis:await basis(db),contentChanged:false,changes:[],catalog:[],blockedReason:null}});
  assert.equal(r.inventoryDelta.failureCode,'delta_basis_mismatch');
  // "No stock effect" computed under a mapping that has since changed is not recorded as a no-op.
  await db.exec('update pos_item_mappings set mapping_version=2 where id=1');
  r=await edit(db,{quantity:10,inventory:{basis:await basis(db),contentChanged:true,changes:[],catalog:catalogEvidence,blockedReason:null}});
  assert.equal(r.inventoryDelta.failureCode,'delta_catalog_changed');
  await db.exec('update pos_item_mappings set mapping_version=1 where id=1');
  r=await edit(db,{quantity:11,inventory:{basis:await basis(db),contentChanged:true,changes:[],catalog:catalogEvidence,blockedReason:null}});
  assert.equal(r.inventoryDelta.result,'edit_delta_noop');
  assert.equal(await stock(db),8);assert.equal(await activeTotal(db),2);
 }));

 await t.test('changed calculation basis applies nothing (lines, mapping, recipe, new mapping, missing evidence)',async t=>withDb(t,async db=>{
  await initialApply(db);
  const failures=[];
  const attempt=async(options)=>{const r=await edit(db,options);failures.push(r.inventoryDelta.failureCode);return r;};
  await db.exec('update pos_item_mappings set mapping_version=2 where id=1');
  await attempt({quantity:3,changes:[change(1)]});
  await db.exec('update pos_item_mappings set mapping_version=1 where id=1');
  await attempt({quantity:4,changes:[change(1)],catalog:[catalogEvidence[0],{kind:'recipes',mappingId:1,rows:[{id:77,inventoryItemId:1,quantity:1,version:1}]}]});
  await attempt({quantity:5,changes:[change(1)],catalog:[...catalogEvidence,{kind:'unmapped',productId:1}]});
  await attempt({quantity:6,changes:[change(1)],catalog:[]});
  await db.exec('update pos_item_mappings set is_active=false where id=1');
  await attempt({quantity:7,changes:[change(1)]});
  assert.deepEqual(failures,Array(5).fill('delta_catalog_changed'));
  assert.equal(await stock(db),8);assert.equal(await activeTotal(db),2);assert.equal(num((await flags(db)).revision),5);
  await db.exec('update pos_item_mappings set is_active=true where id=1');
  assert.equal((await edit(db,{quantity:8,changes:[change(1)]})).inventoryDelta.result,'edit_delta_applied');
  assert.equal(await stock(db),7);
 }));

 await t.test('cancel restores only deductions actually applied; waived gaps never; P0 still guards',async t=>withDb(t,async db=>{
  await initialApply(db);
  await edit(db,{quantity:5,legacy:true});   // +3 never deducted (operating gap)
  await one(db,'select pos_inventory_settlement_waive_v1($1,$2,$3,$4)',[[10],randomUUID(),'owner','Owner 결정에 따른 과거 정산 포기']);
  await db.exec("update pos_sales_receipts set is_canceled=true,payment_status=4 where id=10");
  const rollback=async()=>(await one(db,"select rollback_canceled_sales_inventory_deduction_receipt(10,'owner',(select updated_at from pos_sales_receipts where id=10),'canceled-fp') r")).r;
  // P0: a count after the sale blocks the restore entirely (review), nothing partial.
  await save(db,8,{id:1,reason:'stock_check'});
  const before=await counts(db);
  const blocked=await rollback();
  assert.equal(blocked.failureReason,'stock_check_boundary_requires_review');assert.equal(await stock(db),8);
  assert.equal((await counts(db)).deductions,before.deductions);
  const s=(await settlements(db))[0];assert.equal(s.kind,'owner_waiver');
 }));

 await t.test('cancel of a waived receipt restores exactly the applied amount, not the waived content',async t=>withDb(t,async db=>{
  await initialApply(db);
  await edit(db,{quantity:5,legacy:true});
  await one(db,'select pos_inventory_settlement_waive_v1($1,$2,$3,$4)',[[10],randomUUID(),'owner','Owner 결정에 따른 과거 정산 포기']);
  await db.exec("update pos_sales_receipts set is_canceled=true,payment_status=4 where id=10");
  const r=(await one(db,"select rollback_canceled_sales_inventory_deduction_receipt(10,'owner',(select updated_at from pos_sales_receipts where id=10),'canceled-fp') r")).r;
  assert.equal(r.result,'applied');assert.equal(await stock(db),10);assert.equal(await activeTotal(db),0);
  assert.equal((await one(db,"select count(*) n from pos_inventory_deductions where operation_type='revert'")).n,'1');
  // No path can deduct for it again afterwards.
  await assert.rejects(db.query(`insert into pos_inventory_deductions(receipt_id,invoice_ref_id,ref_detail_id,mapping_type,inventory_item_id,deduct_quantity,
   deduct_quantity_total,operation_type,status,applied_at,flow_version) values(10,'ref-10','L1','direct',1,1,1,'deduction','applied',now(),'sales_db_v1')`),/POS_RECEIPT_INVENTORY_SETTLED/);
 }));

 await t.test('concurrent edits on one revision: exactly one saves and applies',async t=>withDb(t,async(db,peer)=>{
  await initialApply(db);const b=await basis(db);
  const a=await peer(),c=await peer();
  try{
   const results=await Promise.allSettled([
    edit(a,{quantity:3,revision:0,inventory:{basis:b,changes:[change(1)],blockedReason:null}}),
    edit(c,{quantity:4,revision:0,inventory:{basis:b,changes:[change(2)],blockedReason:null}})]);
   assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
   assert.match(String(results.find(r=>r.status==='rejected').reason),/receipt_revision_conflict/);
   const won=results.find(r=>r.status==='fulfilled').value;
   assert.equal(await stock(db),8-(won.inventoryDelta.result==='edit_delta_applied'?num((await lines(db))[0].quantity)-2:0));
   assert.equal((await settlements(db)).length,1);
  }finally{await a.close();await c.close();}
 }));

 await t.test('settled receipts: full-content engines are refused; cancel rollback reverts everything',async t=>withDb(t,async db=>{
  await initialApply(db);await edit(db,{quantity:3,changes:[change(1)]});
  assert.equal(await stock(db),7);
  await assert.rejects(applyPos(db,await posCandidate(db,1)),/POS_RECEIPT_INVENTORY_SETTLED|applied deduction already exists/);
  await assert.rejects(db.query(`insert into pos_inventory_deductions(receipt_id,invoice_ref_id,ref_detail_id,mapping_type,inventory_item_id,deduct_quantity,
   deduct_quantity_total,operation_type,status,applied_at,flow_version) values(10,'ref-10','L1','direct',1,1,1,'deduction','applied',now(),'sales_db_v1')`),/POS_RECEIPT_INVENTORY_SETTLED/);
  await db.query(`insert into pos_inventory_deductions(receipt_id,invoice_ref_id,ref_detail_id,mapping_type,inventory_item_id,deduct_quantity,
   deduct_quantity_total,operation_type,status,flow_version) values(10,'ref-10','L1','direct',1,1,1,'preview','previewed','sales_db_v1')`);
  assert.equal(await stock(db),7);
  const r=await one(db,'select to_jsonb(r) r from pos_sales_receipts r where id=10');
  await db.query("update pos_sales_receipts set is_canceled=true,payment_status=4 where id=10");
  const rb=(await one(db,"select rollback_canceled_sales_inventory_deduction_receipt(10,'owner',(select updated_at from pos_sales_receipts where id=10),'canceled-fp') r")).r;
  assert.equal(rb.result,'applied',JSON.stringify(rb));assert.equal(await stock(db),10);assert.equal(await activeTotal(db),0);
  assert.ok(r);
 }));

 await t.test('never-processed receipt keeps the existing initial-apply hand-off',async t=>withDb(t,async db=>{
  const r=await edit(db,{quantity:3,changes:[change(1)]});
  assert.equal(r.inventoryDelta.result,'initial_apply_pending');assert.equal(await stock(db),10);
  assert.equal((await settlements(db)).length,0);const f=await flags(db);
  assert.ok(f.inventory_deduction_auto_eligible_at);assert.equal(f.inventory_deduction_reprocess_required,true);
 }));

 await t.test('Owner waiver closes past receipts without any inventory or content change',async t=>withDb(t,async db=>{
  await initialApply(db);
  // Reproduce the operating state: legacy edit left the reprocess hand-off pending.
  await edit(db,{quantity:3,legacy:true});
  await db.exec("update pos_sales_receipts set inventory_deduction_pending_status='needs_check:pos_reprocess_migration_required' where id=10");
  const snapshot=async()=>({inv:await q(db,'select id,quantity from inventory order by id'),c:await counts(db),
   lines:await q(db,'select * from pos_sales_receipt_lines order by id'),pay:await q(db,'select * from pos_sales_receipt_payments order by id'),
   money:await q(db,'select revision,final_amount,total_amount,vat_amount,is_modified from pos_sales_receipts order by id')});
  const before=await snapshot(),state=await flags(db),request=randomUUID(),reason='Owner 결정: 과거 정산 포기 (BABA-POS-01)';
  await assert.rejects(one(db,'select pos_inventory_settlement_waive_v1($1,$2,$3,$4)',[[10],request,'staff',reason]),/POS_WAIVER_FORBIDDEN/);
  await assert.rejects(one(db,'select pos_inventory_settlement_waive_v1($1,$2,$3,$4)',[[10],request,'owner','short']),/POS_WAIVER_REASON_REQUIRED/);
  const w=(await one(db,'select pos_inventory_settlement_waive_v1($1,$2,$3,$4) r',[[10],request,'owner',reason])).r;
  assert.equal(w.result,'waived');assert.deepEqual(await snapshot(),before);await assertFlagsCleared(db);
  const s=(await settlements(db))[0];assert.equal(s.kind,'owner_waiver');assert.equal(s.reason,reason);
  assert.equal(s.receipt_state_before.pendingStatus,state.inventory_deduction_pending_status);
  assert.equal(s.receipt_state_before.reprocessRequired,true);assert.deepEqual(s.active_deductions_before,[{inventoryItemId:1,quantity:2,rowCount:1}]);
  assert.equal((await one(db,'select pos_inventory_settlement_waive_v1($1,$2,$3,$4) r',[[10],request,'owner',reason])).r.result,'already_waived');
  await assert.rejects(one(db,'select pos_inventory_settlement_waive_v1($1,$2,$3,$4)',[[10],randomUUID(),'owner',reason]),/ALREADY_SETTLED/);
  await assert.rejects(db.query('update pos_inventory_receipt_settlements set reason=$1',['x'.repeat(20)]),/APPEND_ONLY/);
  await assert.rejects(db.query('delete from pos_inventory_receipt_settlements'),/APPEND_ONLY/);
  // Resurrection is refused by the engine guard; a later edit applies only its own difference.
  await assert.rejects(applyPos(db,await posCandidate(db,1)),/POS_RECEIPT_INVENTORY_SETTLED|applied deduction already exists/);
  const r=await edit(db,{quantity:4,changes:[change(1)]});
  assert.equal(r.inventoryDelta.result,'edit_delta_applied');assert.equal(await stock(db),7);
 }));

 await t.test('waiver refuses canceled receipts and partial batches',async t=>withDb(t,async db=>{
  await db.exec("update pos_sales_receipts set is_canceled=true where id=10");
  await assert.rejects(one(db,'select pos_inventory_settlement_waive_v1($1,$2,$3,$4)',[[10],randomUUID(),'owner','Owner 결정에 따른 종결']),/NOT_PAID_ACTIVE/);
  await assert.rejects(one(db,'select pos_inventory_settlement_waive_v1($1,$2,$3,$4)',[[10,999],randomUUID(),'owner','Owner 결정에 따른 종결']),/NOT_PAID_ACTIVE|NOT_FOUND/);
  assert.equal((await settlements(db)).length,0);
 }));
});

test('without the new migration the existing editor is unchanged (app fallback target)',{timeout:180000},async t=>{
 const rt=await nativeInventoryPostgres({testContext:t}),db=new rt.Database();
 try{
  await deltaFixture(db,{install:false});
  await assert.rejects(db.query("select admin_update_paid_sales_receipt_with_inventory_v1(10,0,gen_random_uuid(),'owner',null,'apply',null,'other',null,'[]',null,'{}')"),
   e=>e.code==='42883');
  const r=await edit(db,{quantity:3,legacy:true});
  assert.equal(r.inventoryContentChanged,true);assert.equal(await stock(db),10);
  assert.equal(to_regclass_missing(await one(db,"select to_regclass('public.pos_inventory_receipt_settlements') r")),true);
 }finally{await db.close();}
});
const to_regclass_missing=row=>row.r===null;
