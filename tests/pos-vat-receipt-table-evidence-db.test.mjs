// Receipt VAT FIX-02 with the production table-cleaning and payment-evidence SQL.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DISPLAY, PROOF, RELEASE, board2242, expire, idOf, run, sql } from './helpers/tables-display-evidence-fixture.mjs';

test('receipt memo migration preserves table fingerprints, paid evidence, cleaning and auto-normal',async()=>{
 await run({after:[DISPLAY,PROOF,RELEASE]},async f=>{
  const {db}=f;
  await db.exec(`alter table pos_sales_receipts
    add column revision bigint not null default 0, add column is_modified boolean, add column modified_at timestamptz,
    add column modified_by text, add column modification_note text, add column tax_override_mode text,
    add column vat_amount numeric, add column calculated_vat_amount numeric, add column calculated_final_amount numeric,
    add column final_amount_override numeric, add column receive_amount numeric, add column return_amount numeric;
   alter table pos_sales_receipt_lines add column item_id text, add column unit_price numeric, add column amount numeric,
    add column discount_amount numeric, add column raw_json jsonb;
   create schema sales_work_private;`);
  const finance=sql('202607170001_add_sales_receipt_financial_overrides.sql');
  await db.exec(finance.slice(finance.indexOf('create table if not exists public.pos_sales_receipt_modifications'),
   finance.indexOf('create or replace function public.admin_update_paid_sales_receipt')));
  const payments=sql('20261210074916_sales_work_notifications.sql');
  await db.exec(payments.slice(payments.indexOf('create function sales_work_private.receipt_header('),
   payments.indexOf('create function sales_work_private.payment_fact(')));
  await db.exec(sql('20261231161805_tables_bill_evidence.sql'));
  const tableRpc=f.adapter.rpc;
  f.adapter.rpc=(name,args)=>name==='tables_bill_evidence_v1'?{abortSignal:async()=>({
   data:(await db.query('select public.tables_bill_evidence_v1($1::bigint[]) as evidence',[args.p_receipts])).rows[0].evidence,error:null,
  })}:tableRpc(name,args);
  await board2242(db,f.day);
  await f.worker.observeVerifiedPayments();
  const cleanId=idOf('8');
  const detail=await f.getDetail(cleanId);
  assert.equal(detail.cleaning.enabled,true);
  await f.service.confirmTableCleaning(cleanId,1,{requestId:randomUUID(),...detail.cleaning.token});
  await expire(f,['BAR6'],15);
  const beforeStates=await f.states();
  assert.deepEqual([beforeStates['8'],beforeStates.BAR6,beforeStates['4']],['idle','idle','paid']);

  const versions=async()=> (await db.query(`select r.id,table_operations_private.receipt_version_v1(r.id) as version,
    sales_work_private.receipt_header(r) as "paymentHeader" from pos_sales_receipts r order by r.id`)).rows;
  const evidence=async()=> {
   const c=await f.auto();
   return {keys:c.keys,observations:c.observations,cleanedTableIds:c.cleanedTableIds,
    invalidations:await f.count('invalidations'),autoInvalidations:await f.count('auto_invalidations')};
  };
  const bill=async()=> (await db.query('select public.tables_bill_evidence_v1(array(select id from pos_sales_receipts)) as bill')).rows[0].bill;
  const originalVersions=await versions(), originalEvidence=await evidence(), originalBill=await bill();
  assert.ok(originalBill.length>0);
  await db.exec(sql('20261231175730_pos_sales_receipt_note_only.sql'));
  assert.deepEqual(await versions(),originalVersions);
  assert.deepEqual(await evidence(),originalEvidence);
  assert.deepEqual(await bill(),originalBill);
  const memoReceipt=detail.cleaning.token.receiptId;
  const memo=await db.query("select public.admin_update_paid_sales_receipt_note_v1($1,0,0,$2,'owner','memo only') as r",[memoReceipt,randomUUID()]);
  assert.equal(memo.rows[0].r.noteRevision,1);
  assert.deepEqual(await versions(),originalVersions);
  assert.deepEqual(await evidence(),originalEvidence);
  assert.deepEqual(await bill(),originalBill);
  assert.deepEqual(await f.states(),beforeStates);

  await db.exec('begin');
  try {
   for(const change of [
    'update pos_sales_receipts set final_amount=final_amount+1 where id=$1',
    'update pos_sales_receipts set is_canceled=true where id=$1',
    "insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,quantity,final_amount,is_canceled) values (9999,$1,'cukcuk','new line',1,10,false)",
   ]){
    await db.exec('savepoint edit_fact');
    await db.query(change,[memoReceipt]);
    assert.notDeepEqual(await versions(),originalVersions);
    assert.ok(await f.count('invalidations')>originalEvidence.invalidations,change);
    assert.ok(await f.count('auto_invalidations')>originalEvidence.autoInvalidations,change);
    await db.exec('rollback to savepoint edit_fact');
   }
  } finally { await db.exec('rollback'); }
 });
});
