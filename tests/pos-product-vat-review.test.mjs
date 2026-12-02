import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import ts from 'typescript';
const sql=readFileSync('supabase/migrations/20261201163439_pos_product_receipt_vat_review.sql','utf8');
const fix=readFileSync('supabase/migrations/20261201171305_fix_pos_product_vat_regular_type6.sql','utf8');
async function fixture({applyFix=true}={}){
 const db=new PGlite();
 await db.exec(`create role anon; create role authenticated; create role service_role;
 create table pos_products(id bigint primary key,source text,branch_id text,pos_item_id text,item_code text,is_active boolean,tax_rate numeric,tax_name text,tax_amount numeric,updated_at timestamptz);
 create table pos_sales_receipts(source text,ref_id text,branch_id text,ref_date timestamptz,is_modified boolean,is_canceled boolean,payment_status integer);
 insert into pos_products values(1,'cukcuk','branch','item','ETC3',true,10,'VAT',0,now());
 insert into pos_sales_receipts values('cukcuk','r1','branch','2026-12-01T12:00Z',false,false,3),('cukcuk','r2','branch','2026-12-01T13:00Z',false,false,3);`);
 await db.exec(sql);if(applyFix)await db.exec(fix);return db;
}
const line=(ref='r1',rate=8,extra={})=>({source:'cukcuk',receipt_ref_id:ref,item_id:'item',item_code:'ETC3',quantity:1,final_amount:100,is_canceled:false,payment_status:3,tax_rate:rate,is_option:false,parent_ref_detail_id:null,ref_detail_type:1,inventory_item_type:1,raw_json:{TaxRate:rate},...extra});
const observe=(db,lines)=>db.query('select observe_pos_product_vat($1::jsonb)',[JSON.stringify(lines)]);
const product=async db=>(await db.query('select * from pos_products where id=1')).rows[0];
const confirm=(db,rate=8,expected=10,time=null)=>db.query("select confirm_pos_product_vat(1,$1,$2,$3,'owner','Owner approved POS evidence')",[rate,expected,time]);

test('CUSTOM-02 type 3/9 direct entries never influence master VAT, even with a forged catalog identity',async()=>{
 const db=await fixture();try{
 for(const source of ['cukcuk','manual']){
   for(const identity of [{item_id:null,item_code:null},{item_id:'item',item_code:'ETC3'}]){
     await observe(db,['r1','r2'].map(ref=>line(ref,5,{source,...identity,ref_detail_type:3,inventory_item_type:9,
       raw_json:{TaxRate:5,appCustomItem:{source:'app',salesCategory:'food'}}})));
   }
 }
 assert.equal((await db.query('select count(*) n from pos_product_vat_evidence')).rows[0].n,0);
 assert.equal(Number((await product(db)).tax_rate),10);
 assert.equal((await product(db)).tax_rate_conflict,false);
 }finally{await db.close()}
});

test('regular type 6 sales detect VAT mismatch and require two receipts plus explicit confirmation',async()=>{
 const db=await fixture();try{
 await observe(db,[line('r1',8,{inventory_item_type:6})]);
 assert.equal((await product(db)).tax_rate_conflict,true);
 assert.equal(Number((await product(db)).tax_rate),10);
 await assert.rejects(confirm(db),/insufficient/);
 await observe(db,[line('r2',8,{inventory_item_type:6})]);
 await confirm(db);
 const p=await product(db);
 assert.equal(Number(p.tax_rate),8);assert.equal(p.tax_rate_conflict,false);
 assert.equal(p.tax_rate_source,'receipt_confirmed');
 assert.equal((await db.query('select count(*) n from pos_product_vat_reviews')).rows[0].n,1);
 }finally{await db.close()}
});

test('type 6 options/components, manual, canceled, modified and uncertain mappings never provide VAT evidence',async()=>{
 const db=await fixture();try{
 for(const extra of [{is_option:true},{parent_ref_detail_id:'parent'},{ref_detail_type:2},
   {source:'manual'},{item_id:null},{item_id:'free-text'},{item_code:'different'},
   {is_canceled:true},{payment_status:1},{quantity:0},{quantity:-1},{raw_json:{}}]){
   await observe(db,[line('r1',8,{inventory_item_type:6,...extra}),line('r2',8,{inventory_item_type:6,...extra})]);
   assert.equal((await db.query('select count(*) n from pos_product_vat_evidence')).rows[0].n,0,JSON.stringify(extra));
   assert.equal((await product(db)).tax_rate_conflict,false);
 }
 for(const change of ["is_modified=true","is_canceled=true","payment_status=1","branch_id='other'"]){
   await db.exec('begin; update pos_sales_receipts set '+change);
   await observe(db,[line('r1',8,{inventory_item_type:6}),line('r2',8,{inventory_item_type:6})]);
   assert.equal((await db.query('select count(*) n from pos_product_vat_evidence')).rows[0].n,0,change);
   await db.exec('rollback');
 }
 await assert.rejects(confirm(db),/insufficient/);
 }finally{await db.close()}
});

test('type 6 options with a different VAT cannot contaminate a regular sale of the same product',async()=>{
 const db=await fixture();try{
 const rows=['r1','r2'].flatMap(ref=>[
   line(ref,8,{inventory_item_type:6}),
   line(ref,10,{inventory_item_type:6,is_option:true}),
   line(ref,10,{inventory_item_type:6,parent_ref_detail_id:'parent'}),
   line(ref,10,{inventory_item_type:6,ref_detail_type:2,is_option:true}),
 ]);
 await observe(db,rows);
 assert.deepEqual((await db.query('select rates from pos_product_vat_evidence order by receipt_ref_id')).rows.map(r=>r.rates.map(Number)),[[8],[8]]);
 await confirm(db);assert.equal(Number((await product(db)).tax_rate),8);
 }finally{await db.close()}
});

test('type 6 mixed regular rates remain blocked and old receipts cannot replace the confirmed rate',async()=>{
 const db=await fixture();try{
 await observe(db,[line('r1',8,{inventory_item_type:6}),line('r1',10,{inventory_item_type:6}),line('r2',8,{inventory_item_type:6})]);
 await assert.rejects(confirm(db),/mixed/);
 await db.exec("update pos_products set tax_rate=8,tax_rate_source='agent_export',tax_rate_updated_at=now(),tax_rate_conflict=false");
 await observe(db,[line('r1',10,{inventory_item_type:6}),line('r2',10,{inventory_item_type:6})]);
 assert.equal((await product(db)).tax_rate_conflict,false);assert.equal(Number((await product(db)).tax_rate),8);
 await assert.rejects(confirm(db,10,8,(await product(db)).tax_rate_updated_at),/insufficient/);
 }finally{await db.close()}
});

test('follow-up upgrades the original function without backfill or changing evidence, review procedure or privileges',async()=>{
 const db=await fixture({applyFix:false});try{
 await observe(db,[line('r1',8,{inventory_item_type:6}),line('r2',8,{inventory_item_type:6})]);
 assert.equal((await db.query('select count(*) n from pos_product_vat_evidence')).rows[0].n,0,'reproduces the original defect');
 await observe(db,[line()]);
 const before=(await db.query('select * from pos_product_vat_evidence')).rows;
 const contracts=()=>db.query("select oid,proname,prosecdef,proconfig,proacl from pg_proc where proname in ('observe_pos_product_vat','confirm_pos_product_vat','protect_confirmed_pos_product_vat') order by proname");
 const contractBefore=(await contracts()).rows;
 const confirmBefore=(await db.query("select pg_get_functiondef('confirm_pos_product_vat(bigint,numeric,numeric,timestamptz,text,text)'::regprocedure) as definition")).rows;
 await db.exec(fix);
 assert.deepEqual((await db.query('select * from pos_product_vat_evidence')).rows,before);
 assert.deepEqual((await contracts()).rows,contractBefore);
 assert.deepEqual((await db.query("select pg_get_functiondef('confirm_pos_product_vat(bigint,numeric,numeric,timestamptz,text,text)'::regprocedure) as definition")).rows,confirmBefore);
 await observe(db,[line('r2',8,{inventory_item_type:6})]);await confirm(db);
 assert.equal(Number((await product(db)).tax_rate),8);
 }finally{await db.close()}
});
test('single exception flags review; two distinct native receipts allow explicit confirmation and preserve history',async()=>{
 const db=await fixture();try{
 await observe(db,[line()]);await observe(db,[line()]);
 assert.equal(Number((await product(db)).tax_rate),10);assert.equal((await product(db)).tax_rate_conflict,true);
 await assert.rejects(confirm(db),/insufficient/);
 await observe(db,[line('r2')]);await confirm(db);
 const p=await product(db);assert.equal(Number(p.tax_rate),8);assert.equal(p.tax_rate_source,'receipt_confirmed');assert.equal(p.tax_rate_conflict,false);
 assert.equal((await db.query('select count(*) n from pos_product_vat_reviews')).rows[0].n,1);
 assert.equal((await db.query('select count(*) n from pos_sales_receipts')).rows[0].n,2);
 await assert.rejects(confirm(db),/stale/);
 }finally{await db.close()}
});
test('mixed receipt, option, cancellation, APP source, uncertain product/branch mapping are not confirmations',async()=>{
 const db=await fixture();try{
 for(const extra of [{source:'manual'},{is_option:true},{parent_ref_detail_id:'parent'},{is_canceled:true},{quantity:-1},{item_id:'unknown'},{item_code:'wrong'},{ref_detail_type:2},{raw_json:{}}]){
 await observe(db,[line('r1',8,extra)]);
 assert.equal((await db.query('select count(*) n from pos_product_vat_evidence')).rows[0].n,0);
 }
 await db.exec("update pos_sales_receipts set is_modified=true where ref_id='r1'");await observe(db,[line()]);
 assert.equal((await db.query('select count(*) n from pos_product_vat_evidence')).rows[0].n,0);
 await db.exec("update pos_sales_receipts set is_modified=false where ref_id='r1'");
 await observe(db,[line('r1',8),line('r1',10),line('r2',8)]);await assert.rejects(confirm(db),/mixed/);
 }finally{await db.close()}
});
test('old evidence and untimestamped catalog sync never overwrite a confirmed/manual rate',async()=>{
 const db=await fixture();try{
 await db.exec("update pos_products set tax_rate=8,tax_rate_source='agent_export',tax_rate_updated_at=now()");
 await observe(db,[line('r1',10),line('r2',10)]);
 assert.equal((await product(db)).tax_rate_conflict,false);
 await db.exec("update pos_products set tax_rate=10,tax_name='old',tax_amount=10");
 assert.equal(Number((await product(db)).tax_rate),8);assert.equal((await product(db)).tax_name,'VAT');
 await assert.rejects(confirm(db,10,8,(await product(db)).tax_rate_updated_at),/insufficient/);
 }finally{await db.close()}
});
test('duplicates across branches are isolated and ambiguous stable IDs are excluded',async()=>{
 const db=await fixture();try{
 await db.exec("insert into pos_products values(2,'cukcuk','other','item','ETC3',true,10,'VAT',0,now(),null,null,false)");
 await observe(db,[line()]);assert.equal((await db.query('select count(*) n from pos_product_vat_evidence')).rows[0].n,1);
 await db.exec("delete from pos_product_vat_evidence; update pos_products set branch_id='branch' where id=2");
 await observe(db,[line()]);assert.equal((await db.query('select count(*) n from pos_product_vat_evidence')).rows[0].n,0);
 }finally{await db.close()}
});
test('unapplied migration and observation failure do not interrupt ingestion',async()=>{
 const code=ts.transpile(readFileSync('lib/pos/cukcuk/product-vat-observation.ts','utf8'),{module:ts.ModuleKind.ESNext});
 const {observeProductVat}=await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
 for(const [error,result] of [[null,'recorded'],[{code:'PGRST202',message:'missing'},'migration_pending'],[{code:'42883',message:'missing'},'migration_pending'],[{code:'other',message:'failed'},'failed']]){
 assert.equal(await observeProductVat({rpc:async()=>({error})},[line()]),result);
 }
});
