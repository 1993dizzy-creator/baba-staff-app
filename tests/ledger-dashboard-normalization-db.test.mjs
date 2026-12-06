import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = filename => readFileSync(new URL(`../supabase/migrations/${filename}`, import.meta.url), "utf8");
function part(filename, start, end) {
  const text = migration(filename);
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `${filename}: ${start} → ${end}`);
  return text.slice(from, to);
}
const foundation = "202608210001_create_ledger_v1_foundation.sql";
const close = "202608210008_add_ledger_month_close_corrections.sql";
const fee = "20261001193526_auto_finalize_closed_month_card_fees.sql";
const revenue = "20261202125159_ledger_revenue_reclassification.sql";
const payrollClose = "20261003090000_close_ledger_before_payroll_payment.sql";

async function database(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await installFixture(db);
  t.diagnostic((await db.query("select version()")).rows[0].version);
  return db;
}

async function installFixture(db) {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create table users (id bigint primary key, role text, is_active boolean, app_login_enabled boolean);
    insert into users values (1,'owner',true,true),(2,'staff',true,true),(3,'master',false,true);
  `);
  // Execute the production DDL, constraints, and final month-write guards for
  // the objects touched by these two migrations. Seed only the isolated rows below.
  for (const ddl of [
    part(foundation, "create table public.ledger_fund_accounts", "insert into public.ledger_fund_accounts"),
    part("202608210002_add_ledger_pos_sales_sync.sql", "alter table public.ledger_transactions\n", "create or replace function"),
    part("202608210003_add_inventory_purchase_candidates.sql", "alter table public.ledger_transactions", "create table public.ledger_inventory_category_mappings"),
    part("202608210005_add_ledger_meal_payroll_sync.sql", "alter table public.ledger_transactions drop constraint", "insert into public.ledger_categories"),
    part(close, "create table public.ledger_month_closures", "alter table public.ledger_candidates"),
    part(close, "create or replace function public.ledger_month_is_closed_v1", "create or replace function public.ledger_dated_write_month_guard_v1"),
    part("202608050001_add_employee_payment_batches.sql", "create table public.payroll_payment_batches", "create table public.payroll_employee_payments"),
    part("20261114132205_payroll_selected_employee_payment_safety.sql", "create function public.payroll_lock_months_v1", "do $safety$"),
    part("202608210009_add_owner_settlements.sql", "alter table public.ledger_fund_accounts add column is_business_fund", "\n"),
    part("202608210006_add_ledger_card_settlements.sql", "create table public.ledger_card_reconciliations", "create table public.ledger_card_reconciliation_lines"),
    part("20260927173019_add_card_fee_month_closures.sql", "create table public.ledger_card_fee_closures", "create table public.ledger_card_fee_allocation_lines"),
    part(fee, "alter table public.ledger_card_fee_closures add column", "create function ledger_card_fee_private.finalize_month"),
    part(fee, "create table ledger_card_fee_private.cancellation_permissions", "create function ledger_card_fee_private.cancel_auto_month"),
    part(fee, "create or replace function public.ledger_transaction_month_guard_v1", "create or replace function public.ledger_card_fee_closure_month_guard_v1"),
    part(payrollClose, "create or replace function public.ledger_payroll_finalization_allowed_v1", "create or replace function public.ledger_sync_payroll_company_cost_v2"),
    part(revenue, "create schema ledger_revenue_private", "create function ledger_revenue_private.immutable_event"),
    part(revenue, "create function ledger_revenue_private.lock_month", "create function ledger_revenue_private.source_blocker"),
    part(revenue, "create function ledger_revenue_private.protect_source", "create function ledger_revenue_private.event_result"),
  ]) await db.exec(ddl);
  await db.exec(`
    insert into ledger_categories(id,name,kind,parent_id) values(5,'급여','expense',null),(75,'보험','expense',5),(6,'수입','income',null);
    insert into ledger_fund_accounts(id,code,type,display_name,active_from) values(1,'bank','bank','QA Bank','2026-08-01');
    insert into payroll_payment_batches(id,payroll_month,status,target_employee_count,paid_employee_count,engine_version,
      common_settings_snapshot,started_by,completed_by,completed_at,insurance_remittance_total,employee_insurance_total,
      employer_insurance_total,director_insurance_amount,actual_company_cost_total)
      values(4,'2026-10-01','completed',1,1,'qa','{}',1,1,'2026-11-06',14060000,3727500,7632500,2700000,192116811);
    insert into ledger_transactions (id,operation_id,occurred_at,type,business_date,recognition_month,amount,category_id,status,
      source_type,source_key,source_snapshot,source_fingerprint,source_synced_at,created_by,confirmed_by)
    values (10,gen_random_uuid(),'2026-11-06','expense_recognition','2026-11-06','2026-10-01',192116811,5,'confirmed',
      'payroll_completed_batch','payroll-batch:4:company-cost','{"batch_id":4,"insurance_remittance_total":14060000}','fixture',now(),1,1);
    insert into ledger_transactions (id,operation_id,occurred_at,type,business_date,recognition_month,amount,category_id,created_by,confirmed_by)
    select id,gen_random_uuid(),'2026-11-20','expense','2026-11-20','2026-11-01',amount,75,1,1
      from (values (20,11360000),(21,2700000)) src(id,amount);
    insert into ledger_transactions (id,operation_id,occurred_at,type,business_date,recognition_month,amount,category_id,created_by,confirmed_by)
    values (22,gen_random_uuid(),'2026-11-20','income','2026-11-20','2026-11-01',2000,6,1,1),
      (23,gen_random_uuid(),'2026-11-20','payable_payment','2026-11-20',null,5372000,null,1,1);
    insert into ledger_movements(transaction_id,fund_account_id,amount) values (20,1,-11360000),(21,1,-2700000),(22,1,2000),(23,1,-5372000);
    insert into ledger_audit_logs(id,actor_user_id,action,entity_type,entity_id,after_snapshot,reason)
      values(100,1,'fixture','transaction',20,null,'Wrong audit'),
      (101,1,'fixture','transaction',22,'{"relatedTransactionId":23}','Matched evidence'),
      (102,1,'fixture','transaction',22,'{"relatedTransactionId":21}','Wrong related transaction');
    insert into ledger_month_closures(month,closed_by,preflight_snapshot,summary_snapshot,snapshot_hash)
      values('2026-10-01',1,'{}','{}',repeat('a',64));
  `);
  await db.exec(migration("20261206093721_ledger_dashboard_cash_classifications.sql"));
  await db.exec(migration("20261206093722_ledger_payroll_insurance_duplicate_offset.sql"));
}

const reviewDate = "2026-11-01";
const request = n => `00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const reason = "Owner verified source evidence";
const evidence = { transactionId: 22, relatedTransactionId: 23, kind: "settlement_discount", amount: 2000, auditId: 101, reason };
const closedInsert = "insert into ledger_month_closures(month,closed_by,preflight_snapshot,summary_snapshot,snapshot_hash) values('2026-11-01',1,'{}','{}',repeat('b',64))";

const review = async (db, action, key, payload, actor = 1) => (await db.query(
  "select ledger_dashboard_cash_review_v1($1,$2,$3,$4,$5) as result", [action, reviewDate, request(key), actor, payload])).rows[0].result;

const projection = async db => (await db.query("select ledger_dashboard_cash_projection_v1('2026-11-01','2026-12-01') as result")).rows[0].result;

test("Classification review enforces audit linkage, two-way revenue exclusion, source integrity and monthly sign-off", async t => {
  const db = await database(t);
  assert.deepEqual(await projection(db), { records: [], invalid: 0, review: "pending" });
  assert.equal((await review(db,"register",1,evidence,2)).status, "forbidden");
  assert.equal((await review(db,"register",1,evidence,3)).status, "forbidden");
  for (const auditId of [100,102]) {
    await assert.rejects(review(db,"register",1,{ ...evidence,auditId }), /CASH_AUDIT_SOURCE_MISMATCH/);
  }
  await assert.rejects(review(db,"register",1,{ ...evidence,amount: 1999 }), /CASH_SOURCE_UNAVAILABLE/);
  await db.exec("update ledger_movements set amount=1999 where transaction_id=22");
  await assert.rejects(review(db,"register",1,evidence), /CASH_INELIGIBLE_MOVEMENT/);
  await db.exec("update ledger_movements set amount=2000 where transaction_id=22");
  await db.exec(`insert into ledger_revenue_private.events(request_id,actor_user_id,transaction_id,month,kind,request_payload,data)
    values('${request(9)}',1,22,'2026-11-01','apply','{}','{}');
    insert into ledger_revenue_private.claims values(22,1)`);
  await assert.rejects(review(db,"register",1,evidence), /CASH_SOURCE_UNAVAILABLE/);
  await db.exec("delete from ledger_revenue_private.claims");
  const registered = await review(db,"register",1,evidence);
  assert.equal(registered.status, "registered");
  assert.deepEqual(await review(db,"register",1,evidence), registered);
  await assert.rejects(review(db,"register",1,{ ...evidence,reason: "Another reviewed document" }), /CASH_REQUEST_CONFLICT/);
  await assert.rejects(review(db,"register",2,evidence), /CASH_SOURCE_UNAVAILABLE/);
  await assert.rejects(db.exec("insert into ledger_revenue_private.claims values(23,1)"), /LEDGER_DASHBOARD_CASH_ACTIVE_SOURCE/);
  assert.equal((await projection(db)).review,"pending");
  await assert.rejects(review(db,"review",3,{ reason,classificationIds: [] }), /CASH_REVIEW_SET_CHANGED/);
  await review(db,"review",3,{ reason,classificationIds: [registered.classificationId] });
  assert.equal((await projection(db)).review,"confirmed");
  await db.exec("update ledger_movements set amount=1999 where transaction_id=22");
  assert.deepEqual(await projection(db), { records: [], invalid: 1, review: "stale" });
  await db.exec("update ledger_movements set amount=2000 where transaction_id=22");
  await db.exec("update ledger_transactions set status='cancelled' where id=23");
  assert.equal((await projection(db)).invalid,1);
  await db.exec("update ledger_transactions set status='confirmed' where id=23");
  await db.exec(`insert into ledger_transactions(id,operation_id,occurred_at,business_date,type,amount,correction_of_id,economic_effect_sign,created_by,confirmed_by)
    values(30,gen_random_uuid(),'2026-11-20','2026-11-20','payable_payment',5372000,23,-1,1,1);
    insert into ledger_movements(transaction_id,fund_account_id,amount) values(30,1,5372000)`);
  assert.equal((await projection(db)).invalid,1);
  await db.exec(closedInsert);
  await assert.rejects(review(db,"revoke",4,{ reason,classificationId: registered.classificationId }), /LEDGER_MONTH_CLOSED/);
  await db.exec("delete from ledger_month_closures where month='2026-11-01'");
  const revoked = await review(db,"revoke",4,{ reason,classificationId: registered.classificationId });
  assert.deepEqual(await review(db,"revoke",4,{ reason,classificationId: registered.classificationId }), revoked);
  assert.deepEqual(await projection(db), { records: [], invalid: 0, review: "pending" });
  await review(db,"review",5,{ reason,classificationIds: [] });
  assert.deepEqual(await projection(db), { records: [], invalid: 0, review: "confirmed" });
  const { rows: [access] } = await db.query(`select
    has_function_privilege('authenticated','ledger_dashboard_cash_review_v1(text,date,uuid,bigint,jsonb)','execute') as user_write,
    has_function_privilege('service_role','ledger_dashboard_cash_review_v1(text,date,uuid,bigint,jsonb)','execute') as service_rpc,
    has_table_privilege('service_role','ledger_dashboard_cash_classifications','insert') as direct_write,
    (select count(*)::int from ledger_audit_logs where action like 'dashboard_cash_%') as audit_count`);
  assert.deepEqual(access,{ user_write: false, service_rpc: true, direct_write: false, audit_count: 4 });
});

test("Legacy audit links register a zero-receipt POS writeoff and a corroborated cash discount atomically", async t => {
  const db = await database(t);
  // Model the observed legacy audit shape: the entity is correct and the
  // paired ledger ID is absent as a structured field. POS payments use the
  // deployed bucket snapshot keys from lib/ledger/pos-sales-source.ts.
  await db.exec(`
    create table public.pos_sales_receipts(id bigint primary key,business_date date,payment_status int,is_canceled boolean,receive_amount numeric);
    create table public.pos_sales_receipt_payments(id bigint primary key,receipt_id bigint references pos_sales_receipts(id),business_date date,amount numeric);
    insert into pos_sales_receipts values(8796,'2026-11-07',3,false,0);
    insert into pos_sales_receipt_payments values(9722,8796,'2026-11-07',4604920);
    insert into ledger_fund_accounts(id,code,type,display_name,active_from) values(2,'store_cash','cash','QA Cash','2026-08-01');
    insert into ledger_parties(id,name,type) values(12,'Phương','supplier'),(13,'Other supplier','supplier');
    insert into ledger_transactions(id,operation_id,occurred_at,type,business_date,recognition_month,amount,category_id,
      source_type,source_key,source_snapshot,source_fingerprint,source_synced_at,created_by,confirmed_by)
    select id,gen_random_uuid(),business_date::timestamptz,'sales',business_date,'2026-11-01',9927920,6,
      'pos_sales_daily_payment','pos:'||business_date||':cash',
      '{"bucket":"cash","receiptCount":2,"payments":[{"receiptId":8796,"paymentId":9722,"paymentAmount":4604920,"paymentMethod":"Tiền mặt","receiptFinalAmount":4604920},{"receiptId":8797,"paymentId":9723,"paymentAmount":5323000}]}',
      'fixture',now(),1,1 from (values(4776,date '2026-11-07'),(4777,date '2026-11-08')) sample(id,business_date);
    insert into ledger_transactions(id,operation_id,occurred_at,type,business_date,recognition_month,amount,category_id,party_id,created_by,confirmed_by)
    values(5159,gen_random_uuid(),'2026-11-20','expense','2026-11-20','2026-11-01',4604920,75,null,1,1),
      (5428,gen_random_uuid(),'2026-11-27','payable_payment','2026-11-27',null,5372000,null,12,1,1),
      (5429,gen_random_uuid(),'2026-11-27','payable_payment','2026-11-27',null,5372000,null,12,1,1),
      (5430,gen_random_uuid(),'2026-11-27','payable_payment','2026-11-27',null,5372000,null,13,1,1),
      (5615,gen_random_uuid(),'2026-11-27','income','2026-11-27','2026-11-01',2000,6,12,1,1);
    insert into ledger_movements(transaction_id,fund_account_id,amount)
      values(4776,2,9927920),(4777,2,9927920),(5159,2,-4604920),(5428,2,-5372000),(5429,2,-5372000),(5430,2,-5372000),(5615,2,2000);
    insert into ledger_audit_logs(id,actor_user_id,action,entity_type,entity_id,after_snapshot,reason)
      values(9158,1,'manual_transaction_created','transaction',5159,'{"id":5159,"amount":4604920}','외상포기 POS 영수증 #8796'),
      (9934,1,'manual_transaction_created','transaction',5615,'{"id":5615,"amount":2000,"memo":"Phương #5428 할인 상쇄"}','Phương 정산 할인 2,000₫');
  `);
  const before = (await db.query(`select to_jsonb(a) from ledger_audit_logs a where id in (9158,9934) order by id`)).rows;
  const ledger = () => db.query(`select (select jsonb_agg(to_jsonb(t) order by id) from ledger_transactions t) as transactions,
    (select jsonb_agg(to_jsonb(m) order by id) from ledger_movements m) as movements`).then(result => result.rows);
  const ledgerBefore = await ledger();
  const writeoff = { transactionId: 5159, relatedTransactionId: 4776, auditId: 9158, kind: "noncash_writeoff", amount: 4_604_920,
    legacyEvidence: { receiptId: 8796, paymentId: 9722 }, reason: "Confirmed zero collection against POS source" };
  const discount = { transactionId: 5615, relatedTransactionId: 5428, auditId: 9934, kind: "settlement_discount", amount: 2_000,
    legacyEvidence: { originalPaymentAmount: 5_372_000 }, reason: "Matched legacy audit, supplier, date and cash account" };
  assert.deepEqual(await projection(db), { records: [], invalid: 0, review: "pending" });
  assert.equal((await review(db, "register", 50, writeoff, 2)).status, "forbidden");
  await assert.rejects(review(db, "register", 50, { ...writeoff, auditId: 9934 }), /CASH_AUDIT_SOURCE_MISMATCH/);
  await assert.rejects(review(db, "register", 50, { ...writeoff, relatedTransactionId: 4777 }), /CASH_LEGACY_EVIDENCE_MISMATCH/);
  await assert.rejects(review(db, "register", 50, { ...writeoff, legacyEvidence: { receiptId: 8796, paymentId: 9723 } }), /CASH_LEGACY_EVIDENCE_MISMATCH/);
  await assert.rejects(review(db, "register", 50, { ...writeoff, amount: 4_604_919 }), /CASH_SOURCE_UNAVAILABLE/);
  await db.exec("update pos_sales_receipts set receive_amount=1 where id=8796");
  await assert.rejects(review(db, "register", 50, writeoff), /CASH_LEGACY_EVIDENCE_MISMATCH/);
  await db.exec("update pos_sales_receipts set receive_amount=0 where id=8796");
  await db.exec("update pos_sales_receipt_payments set amount=4604919 where id=9722");
  await assert.rejects(review(db, "register", 50, writeoff), /CASH_LEGACY_EVIDENCE_MISMATCH/);
  await db.exec("update pos_sales_receipt_payments set amount=4604920 where id=9722");
  for (const relatedTransactionId of [5429, 5430]) {
    await assert.rejects(review(db, "register", 51, { ...discount, relatedTransactionId }), /CASH_LEGACY_EVIDENCE_MISMATCH/);
  }
  await assert.rejects(review(db, "register", 51, { ...discount, legacyEvidence: { originalPaymentAmount: 5_370_000 } }), /CASH_LEGACY_EVIDENCE_MISMATCH/);
  await assert.rejects(review(db, "register", 51, { ...discount, legacyEvidence: undefined }), /CASH_AUDIT_SOURCE_MISMATCH/);
  await db.exec("update ledger_movements set fund_account_id=1 where transaction_id=5428");
  await assert.rejects(review(db, "register", 51, discount), /CASH_LEGACY_EVIDENCE_MISMATCH/);
  await db.exec("update ledger_movements set fund_account_id=2 where transaction_id=5428");
  await db.exec(closedInsert);
  await assert.rejects(review(db, "register", 50, writeoff), /LEDGER_MONTH_CLOSED/);
  await assert.rejects(review(db, "register", 51, discount), /LEDGER_MONTH_CLOSED/);
  await db.exec("delete from ledger_month_closures where month='2026-11-01'");
  await db.exec(`alter table ledger_audit_logs add constraint qa_block_legacy_audit check (action<>'dashboard_cash_register')`);
  await assert.rejects(review(db, "register", 50, writeoff), /qa_block_legacy_audit/);
  assert.equal((await projection(db)).records.length, 0);
  assert.equal((await db.query("select count(*)::int as n from ledger_dashboard_cash_review_events")).rows[0].n, 0);
  await db.exec("alter table ledger_audit_logs drop constraint qa_block_legacy_audit");

  for (const [key, input] of [[50, writeoff], [51, discount]]) {
    const added = await review(db, "register", key, input);
    assert.equal(added.status, "registered");
    assert.deepEqual(await review(db, "register", key, input), added);
    await assert.rejects(review(db, "register", key, { ...input, reason: "Changed reason for existing request ID" }), /CASH_REQUEST_CONFLICT/);
    await assert.rejects(review(db, "register", key + 10, input), /CASH_SOURCE_UNAVAILABLE/);
  }
  const projected = (await projection(db)).records;
  assert.deepEqual(projected.map(record => [record.transaction_id, record.related_transaction_id, record.evidence_audit_id, record.amount]),
    [["5159", "4776", "9158", 4_604_920], ["5615", "5428", "9934", 2_000]]);
  const audits = (await db.query("select actor_user_id,after_snapshot->'submission' as submission from ledger_audit_logs where action='dashboard_cash_register' order by id")).rows;
  assert.deepEqual(audits, [{ actor_user_id: 1, submission: writeoff }, { actor_user_id: 1, submission: discount }]);
  assert.deepEqual((await db.query(`select to_jsonb(a) from ledger_audit_logs a where id in (9158,9934) order by id`)).rows, before);
  assert.deepEqual(await ledger(), ledgerBefore);
  await db.exec("update pos_sales_receipts set receive_amount=1 where id=8796");
  const invalid = await projection(db);
  assert.equal(invalid.invalid, 1);
  assert.deepEqual(invalid.records.map(record => record.transaction_id), ["5615"]);
});
test("Insurance correction verifies authority, open month and entire remittance, then writes only costs and audit", async t => {
  const db = await database(t);
  const call = async (ids = [20, 21], actor = 1, evidence = "Owner confirmed remittance statement") => {
    const { rows: [{ result }] } = await db.query(
      "select ledger_offset_payroll_insurance_duplicate_v1($1,$2,$3,$4) as result", [ids, 4, evidence, actor]);
    return result;
  };
  const snapshot = async () => (await db.query(`select
    (select jsonb_agg(to_jsonb(t) order by id) from ledger_transactions t where id >= 10) as originals,
    (select jsonb_agg(to_jsonb(m) order by transaction_id) from ledger_movements m) as movements,
    (select to_jsonb(b) from payroll_payment_batches b where id=4) as batch`)).rows;
  const original = await snapshot();
  for (const actor of [2, 3]) assert.equal((await call([20, 21], actor)).status, "forbidden");
  await assert.rejects(call([20]), /INSURANCE_PAYMENT_MISMATCH/);
  await assert.rejects(call([20, 20]), /INSURANCE_INVALID_PAYMENTS/);
  await assert.rejects(call([20, 21], 1, "no"), /INSURANCE_EVIDENCE_REQUIRED/);
  await db.exec(closedInsert);
  await assert.rejects(call(), /LEDGER_MONTH_CLOSED/);
  await db.exec("delete from ledger_month_closures where month='2026-11-01'");
  await db.exec("alter table ledger_audit_logs add constraint qa_block_second check (entity_id <> 2)");
  await assert.rejects(call(), /qa_block_second/);
  assert.equal((await db.query("select count(*)::int as count from ledger_transactions where source_type='ledger_correction'")).rows[0].count, 0);
  await db.exec("alter table ledger_audit_logs drop constraint qa_block_second");
  assert.deepEqual(await call(), { status: "ok", amount: 14_060_000, recognitionMonth: "2026-11-01" });
  assert.equal((await call([21, 20])).status, "already_offset");
  await assert.rejects(call([20, 21], 1, "Different remittance statement"), /INSURANCE_OFFSET_CONFLICT/);
  assert.deepEqual(await snapshot(), original);
  const { rows: [result] } = await db.query(`select count(*)::int as count,sum(t.amount*t.economic_effect_sign)::int as cost,
    count(a.id)::int as audit_count,count(m.transaction_id)::int as movements
    from ledger_transactions t
    left join ledger_audit_logs a on a.entity_id=t.id and a.action='correction_created'
    left join ledger_movements m on m.transaction_id=t.id where t.source_type='ledger_correction'`);
  assert.deepEqual(result, { count: 2, cost: -14_060_000, audit_count: 2, movements: 0 });
});

test("Native PostgreSQL insurance correction scopes locks and observes payroll-aware close", {
  skip: !process.env.QA_POSTGRES_BIN && "Set local PostgreSQL binary directory for the two-session check",
  timeout: 120_000,
}, async t => {
  const { nativeInventoryPostgres } = await import("./helpers/inventory-native-postgres.mjs");
  const runtime = await nativeInventoryPostgres({ testContext: t });
  t.diagnostic(runtime.version);
  const db = new runtime.Database();
  await installFixture(db);
  const writer = await runtime.connect(db.name);
  const offset = () => db.query("select ledger_offset_payroll_insurance_duplicate_v1(array[20,21]::bigint[],4,$1,1) as result", [reason]);
  const { rows: [session] } = await db.query("select pg_backend_pid() as pid");
  try {
    await db.query("set statement_timeout='4s'");
    await writer.query("begin");
    await writer.query("update ledger_transactions set memo='unrelated work' where id=22");
    await db.query("begin");
    assert.equal((await offset()).rows[0].result.status, "ok");
    const tableLocks = (await db.query(`select mode from pg_locks
      where pid=pg_backend_pid() and relation in ('ledger_transactions'::regclass,'ledger_movements'::regclass,'payroll_payment_batches'::regclass)`)).rows;
    assert.ok(tableLocks.every(row => ["AccessShareLock","RowShareLock","RowExclusiveLock"].includes(row.mode)));
    await db.query("rollback");
    await writer.query("rollback");

    await writer.query("begin");
    await writer.query("update ledger_movements set amount=amount where transaction_id=20");
    await assert.rejects(offset(), { code: "55P03" });
    await writer.query("rollback");

    await writer.query("begin");
    await writer.query(`select public.payroll_lock_months_v1(array['2026-11-01']::date[]);
      select pg_advisory_xact_lock(hashtext('ledger_month_close_serial'));
      select pg_advisory_xact_lock(hashtext('ledger_month_close'),hashtext('2026-11-01'));${closedInsert}`);
    const outcome = offset().then(() => "unexpected success", error => error.message);
    let waiting = false;
    for (let attempt = 0; attempt < 30 && !waiting; attempt += 1) {
      waiting = (await writer.query("select exists(select 1 from pg_locks where pid=$1 and not granted and locktype='advisory') as waiting", [session.pid])).rows[0].waiting;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 15));
    }
    await writer.query("commit");
    assert.ok(waiting, "The insurance call must wait for the payroll-aware close gate");
    assert.equal(await outcome, "LEDGER_MONTH_CLOSED");
    assert.equal((await db.query("select count(*)::int as count from ledger_transactions where source_type='ledger_correction'")).rows[0].count, 0);
  } finally {
    await writer.query("rollback");
  }
});
