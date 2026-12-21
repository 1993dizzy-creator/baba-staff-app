// BABA-NOTIFICATION-09-EXPANSION (+FIX): seven work types on the common notification system, on an
// isolated PGlite with the shared chain (tests/helpers/work-notification-fixture.mjs). Synthetic rows only.
// The real early-leave context function is used; the inventory projection decision (unchanged, covered by
// its own suites) is a test stand-in driven by a table. Contention on a real server: see
// notifications-work-expansion-concurrency.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { U } from './helpers/notification-fixture.mjs';
import { WORK_MIGRATION as MIGRATION, WORK_TYPES, workChainBefore, agePolicySql } from './helpers/work-notification-fixture.mjs';

const KEY = 'B' + 'A'.repeat(86);
const AUTH = 'C'.repeat(22);

async function setup({ apply = true } = {}) {
  const db = new PGlite();
  for (const sql of workChainBefore) await db.exec(sql);
  if (apply) await db.exec(MIGRATION);
  return db;
}
const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
async function call(db, fn, ...args) {
  await db.exec('set role service_role');
  try {
    const params = args.map((v, i) => `$${i + 1}${Array.isArray(v) ? (v.length === 0 || typeof v[0] === 'number' ? '::bigint[]' : '::text[]') : v && typeof v === 'object' ? '::jsonb' : ''}`).join(',');
    return (await db.query(`select public.${fn}(${params}) r`, args.map(v => v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v))).rows[0].r;
  } finally { await db.exec('reset role'); }
}
const today = async db => (await rows(db, "select ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date::text d"))[0].d;
const policy = async (db, type, { enabled = true, pushEnabled = false, rules } = {}) => {
  const [p] = await rows(db, 'select revision,rules from notification_private.policies where type_code=$1', [type]);
  return call(db, 'notification_policy_update_v1', U.owner, type, p.revision,
    { enabled, inAppEnabled: true, pushEnabled, rules: rules ?? p.rules });
};
/** ON, then the install and the ON moment are moved back (facts written now are after both). */
const on = async (db, type, { interval = '1 day', ...options } = {}) => {
  assert.equal((await policy(db, type, options)).status, 'ok');
  await db.exec(agePolicySql(type, interval));
};
const sync = async (db, type, subject) => (await call(db, 'notification_work_sync_v1', type, subject));
const one = async (db, type, subject) => {
  const result = await sync(db, type, subject);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  return result.results.find(r => r.type === type);
};
const candidates = async (db, { force = true, limit = 50, types = null, lease = null } = {}) =>
  (await call(db, 'notification_work_candidates_v1', limit, force, types, ...(lease ? [lease] : [])));
const events = (db, type) => rows(db, `select n.id::int,n.subject_id,n.status,n.dedupe_key,n.title_ko,n.body_ko,n.body_vi,n.href,n.occurred_at,
  n.resolution_reason,(select array_agg(r.user_id::int order by r.user_id) from notification_private.recipients r where r.notification_id=n.id) users
  from notification_private.notifications n where n.type_code=$1 order by n.id`, [type]);
const subject = (db, type, id) => rows(db, 'select generation,active,state,policy_revision,occurred_at,cleared_at from notification_private.work_subjects where type_code=$1 and subject_id=$2', [type, id]).then(r => r[0]);
const markCount = async (db, type, id) => (await rows(db, 'select count(*)::int n from notification_private.work_marks where type_code=$1 and subject_id=$2', [type, id]))[0].n;
const list = async (db, user) => (await call(db, 'notification_list_v1', user, 'all', null, 30)).items;
/** Replaces a common function by a stub for a while (same signature), returning a restore function. */
async function stub(db, name, body) {
  const [{ args }] = await rows(db, `select pg_get_function_identity_arguments(p.oid) args from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname=$1`, [name]);
  await db.exec(`alter function public.${name}(${args}) rename to ${name}_real;
    create function public.${name}(${args}) returns jsonb language sql as $$ ${body} $$;`);
  return () => db.exec(`drop function public.${name}(${args}); alter function public.${name}_real(${args}) rename to ${name};`);
}

test('09-EXPANSION install: seven types OFF (in-app ON, push OFF), areas, other policies untouched, no install scan', async t => {
  const db = await setup({ apply: false });
  const day = await today(db);
  // Existing work at install: nothing is scanned, recorded or sent.
  await db.exec(`insert into public.inventory values (1,'Lime','Chanh','bar','kg',1,2,true,true,null);
    insert into public.pos_sales_receipts values (100,'cukcuk',1,false,null,now()-interval '2 hours','${day}','R100',250000,now());`);
  const before = await rows(db, 'select * from notification_private.policies order by type_code');
  const areasBefore = await rows(db, 'select * from notification_private.type_push_areas order by type_code');
  const started = performance.now();
  await db.exec(MIGRATION);
  t.diagnostic(`install ${(performance.now() - started).toFixed(0)} ms (PGlite)`);
  const types = await rows(db, `select t.code,t.domain,t.access_roles,p.enabled,p.in_app_enabled,p.push_enabled,a.area_code
    from notification_private.types t join notification_private.policies p on p.type_code=t.code
    left join notification_private.type_push_areas a on a.type_code=t.code where t.code = any($1) order by t.code`, [WORK_TYPES]);
  assert.equal(types.length, 7);
  for (const row of types) assert.deepEqual([row.enabled, row.in_app_enabled, row.push_enabled], [false, true, false], row.code);
  assert.deepEqual(Object.fromEntries(types.map(r => [r.code, r.area_code])), {
    'attendance.early_leave_review': 'ATT', 'attendance.missing_checkout': 'ATT',
    'inventory.low_stock': 'INV', 'ledger.inventory_purchase_pending': 'LEDGER', 'ledger.inventory_purchase_review': 'LEDGER',
    'partner.supplier_payment_unconfirmed': null, 'sales.pos_unpaid_long': 'SALES',
  });
  assert.deepEqual(types.find(r => r.code === 'inventory.low_stock').access_roles, ['owner', 'master', 'manager', 'leader']);
  assert.deepEqual(types.find(r => r.code === 'sales.pos_unpaid_long').access_roles, ['owner', 'master', 'manager']);
  assert.deepEqual(await rows(db, 'select * from notification_private.policies where not (type_code = any($1)) order by type_code', [WORK_TYPES]), before);
  assert.deepEqual(await rows(db, 'select * from notification_private.type_push_areas where not (type_code = any($1)) order by type_code', [WORK_TYPES]), areasBefore);
  assert.equal((await rows(db, 'select count(*)::int n from notification_private.notifications'))[0].n, 0);
  assert.equal((await rows(db, 'select count(*)::int n from notification_private.work_subjects'))[0].n, 0, 'no install-time baseline scan');
  // Work that existed at install stays silent after ON (fact time before the install).
  assert.equal((await policy(db, 'sales.pos_unpaid_long')).status, 'ok');
  const result = await one(db, 'sales.pos_unpaid_long', 100);
  assert.deepEqual([result.status, result.reason], ['disabled', 'before_install']);
});

test('09-EXPANSION a mismatched baseline refuses the whole migration', async () => {
  const db = await setup({ apply: false });
  await db.exec(`create or replace function notification_private.pos_inventory_event_allowed(p_id bigint,p_type text,p_role text,p_part text)
    returns boolean language sql stable as $$ select true $$`);
  await assert.rejects(db.exec(MIGRATION), /Unexpected work notification baseline/);
  await db.exec('rollback');
  assert.equal((await rows(db, "select to_regprocedure('public.notification_work_sync_v1(text,bigint)') f"))[0].f, null);
  assert.equal((await rows(db, "select count(*)::int n from notification_private.types where code='inventory.low_stock'"))[0].n, 0);
});

test('09-EXPANSION occurrence, recurrence, resolution, access and no retroactive send', async t => {
  const db = await setup();
  const day = await today(db);
  const yesterday = (await rows(db, 'select ($1::date - 1)::text d', [day]))[0].d;
  await db.exec(`insert into public.inventory values (1,'Lime','Chanh','bar','kg',10,2,true,true,null),(2,'Beef','Bò','kitchen','kg',10,2,true,true,null);
    insert into public.ledger_parties values (1,'Supplier A');`);

  await t.test('OFF occurrence, then cleared and recurring between two sweeps after ON: a new occurrence (A-2)', async () => {
    await db.exec('update public.inventory set quantity = 1 where id = 2'); // low while OFF
    const off = await one(db, 'inventory.low_stock', 2);
    assert.deepEqual([off.status, off.reason], ['disabled', 'policy']);
    await on(db, 'inventory.low_stock');
    assert.equal((await one(db, 'inventory.low_stock', 2)).status, 'disabled', 'the OFF occurrence stays silent after ON');
    // Restocked and low again with no sweep in between.
    await db.exec('update public.inventory set quantity = 9 where id = 2');
    await db.exec('update public.inventory set quantity = 0 where id = 2');
    const result = await one(db, 'inventory.low_stock', 2);
    assert.equal(result.status, 'created', JSON.stringify(result));
    assert.equal(result.previous.status, 'cleared', 'the OFF occurrence ended at the recorded clear');
    assert.equal((await subject(db, 'inventory.low_stock', 2)).generation, 2);
    assert.equal(await markCount(db, 'inventory.low_stock', 2), 0, 'transitions consumed with the decision');
  });

  await t.test('low stock: part-scoped leaders, kept while low, not resolved by reading, resolved, recurrence', async () => {
    await db.exec('update public.inventory set quantity = 2 where id = 1'); // <= 2
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'created');
    const [event] = (await events(db, 'inventory.low_stock')).filter(e => e.subject_id === '1');
    assert.equal(event.dedupe_key, 'work:1:1');
    assert.equal(event.body_ko, 'Lime\n알림 시 2 kg · 기준 2 kg', 'the stock when first notified, labelled so');
    assert.equal(event.body_vi, 'Chanh\nLúc thông báo 2 kg · Mức tối thiểu 2 kg');
    assert.equal(event.href, '/inventory?itemId=1');
    assert.deepEqual(event.users, [U.owner, U.master, U.masterNull, U.managerHall, U.leaderBar]);
    assert.equal((await list(db, U.leaderKitchen)).filter(i => i.subjectId === '1').length, 0);
    assert.equal((await list(db, U.staffBar)).length, 0);
    await db.exec('update public.inventory set quantity = 1 where id = 1'); // still low: no transition
    assert.equal(await markCount(db, 'inventory.low_stock', 1), 0);
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'observed');
    await call(db, 'notification_mark_read_v1', U.owner, event.id);
    assert.equal((await events(db, 'inventory.low_stock')).find(e => e.id === event.id).status, 'open', 'reading is not a resolution');
    await db.exec("update public.inventory set part='kitchen' where id=1");
    assert.equal((await list(db, U.leaderBar)).filter(i => i.subjectId === '1').length, 0, 'part changed: the bar leader no longer sees it');
    await db.exec("update public.inventory set part='bar' where id=1");
    await db.exec('update public.inventory set quantity = 9 where id = 1');
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'resolved');
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'obsolete', 'late repeat');
    await db.exec('update public.inventory set quantity = 0 where id = 1');
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'created');
    assert.deepEqual((await events(db, 'inventory.low_stock')).filter(e => e.subject_id === '1').map(e => [e.dedupe_key, e.status]),
      [['work:1:1', 'resolved'], ['work:1:2', 'open']]);
  });

  await t.test('resolution and recurrence between two sweeps are both kept (A-1, A-3)', async () => {
    await db.exec('update public.inventory set quantity = 5 where id = 1');
    await db.exec('update public.inventory set quantity = 1 where id = 1');
    const [{ reopenedAt }] = await rows(db, "select max(marked_at) \"reopenedAt\" from notification_private.work_marks where subject_id=1 and edge='open'");
    const result = await one(db, 'inventory.low_stock', 1);
    assert.equal(result.status, 'created');
    assert.equal(result.previous.status, 'resolved');
    const lime = (await events(db, 'inventory.low_stock')).filter(e => e.subject_id === '1');
    assert.deepEqual(lime.map(e => [e.dedupe_key, e.status]), [['work:1:1', 'resolved'], ['work:1:2', 'resolved'], ['work:1:3', 'open']]);
    assert.equal(new Date(lime[2].occurred_at).toISOString(), new Date(reopenedAt).toISOString(), 'starts at the recorded transition');
    await db.exec('update public.inventory set is_active = false where id = 1');
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'resolved', 'deactivated item: no longer work');
  });

  await t.test('early leave review: created after ON, decision resolves, revoke recurs; both between two sweeps', async () => {
    // Fixed times yesterday (independent of the time the suite runs); ON three days ago.
    await on(db, 'attendance.early_leave_review', { interval: '3 days' });
    const [rec] = await rows(db, `insert into public.attendance_records(user_id,work_date,status,check_in_at)
      values (4,'${yesterday}','working',('${yesterday}'::date + time '17:00') at time zone 'Asia/Ho_Chi_Minh') returning id::int`);
    await db.exec(`update public.attendance_records set status='done', check_out_at=('${yesterday}'::date + time '17:30') at time zone 'Asia/Ho_Chi_Minh' where id=${rec.id}`);
    assert.ok((await candidates(db)).items.some(i => i.type === 'attendance.early_leave_review' && Number(i.subject) === rec.id));
    const created = await one(db, 'attendance.early_leave_review', rec.id);
    assert.equal(created.status, 'created', JSON.stringify(created));
    const [event] = await events(db, 'attendance.early_leave_review');
    assert.match(event.body_ko, /^Manager Hall · \d{4}-\d{2}-\d{2} · \d+분\n조퇴 기록을 검토해 주세요\.$/);
    assert.deepEqual(event.users, [U.owner, U.master, U.masterNull]);
    const [{ ctx }] = await rows(db, `select public.attendance_early_leave_context_v1(r) ctx from public.attendance_records r where id=$1`, [rec.id]);
    const decide = () => db.exec(`insert into public.attendance_record_manual_overrides(attendance_record_id,override_metric,override_action,decision_threshold_at,decision_grace_minutes)
      values (${rec.id},'early_leave','use_effective','${ctx.normalCheckoutThresholdAt}',0)`);
    const revoke = () => db.exec(`update public.attendance_record_manual_overrides set revoked_at=clock_timestamp() where attendance_record_id=${rec.id} and revoked_at is null`);
    await decide();
    assert.equal((await one(db, 'attendance.early_leave_review', rec.id)).status, 'resolved');
    await revoke();
    assert.equal((await one(db, 'attendance.early_leave_review', rec.id)).status, 'created');
    // Decided and revoked again with no sweep in between.
    await decide();
    await revoke();
    const both = await one(db, 'attendance.early_leave_review', rec.id);
    assert.deepEqual([both.previous?.status, both.status], ['resolved', 'created']);
    assert.deepEqual((await events(db, 'attendance.early_leave_review')).map(e => [e.dedupe_key, e.status]),
      [[`work:${rec.id}:1`, 'resolved'], [`work:${rec.id}:2`, 'resolved'], [`work:${rec.id}:3`, 'open']]);
  });

  await t.test('missing check-out: due fact time; resolved by the check-out; a removed check-out reopens it', async () => {
    assert.equal((await policy(db, 'attendance.missing_checkout')).status, 'ok');
    // Due last night, ON only now: never sent.
    const [late] = await rows(db, `insert into public.attendance_records(user_id,work_date,status,check_in_at)
      values (12,'${yesterday}','working',('${yesterday}'::date + time '17:00') at time zone 'Asia/Ho_Chi_Minh') returning id::int`);
    assert.ok((await candidates(db)).items.some(i => i.type === 'attendance.missing_checkout' && Number(i.subject) === late.id));
    assert.equal((await one(db, 'attendance.missing_checkout', late.id)).status, 'disabled');
    const [working] = await rows(db, `insert into public.attendance_records(user_id,work_date,status,check_in_at)
      values (7,'${day}','working',now()) returning id::int`);
    assert.equal((await one(db, 'attendance.missing_checkout', working.id)).status, 'obsolete', 'not due yet');
    await db.exec(agePolicySql('attendance.missing_checkout', '3 days'));
    const [due] = await rows(db, `insert into public.attendance_records(user_id,work_date,status,check_in_at)
      values (6,'${yesterday}','working',('${yesterday}'::date + time '17:00') at time zone 'Asia/Ho_Chi_Minh') returning id::int`);
    assert.equal((await one(db, 'attendance.missing_checkout', due.id)).status, 'created');
    const [event] = (await events(db, 'attendance.missing_checkout')).filter(e => e.subject_id === String(due.id));
    assert.equal(event.body_ko, `Leader Kitchen · ${yesterday}\n퇴근 기록을 확인해 주세요.`);
    const [{ expected }] = await rows(db, `select (('${yesterday}'::date + 1) + time '01:30') at time zone 'Asia/Ho_Chi_Minh' expected`);
    assert.equal(new Date(event.occurred_at).toISOString(), new Date(expected).toISOString(), 'close + 30 min, not the discovery');
    await db.exec(`update public.attendance_records set check_out_at = now(), status='done' where id=${due.id}`);
    assert.equal((await one(db, 'attendance.missing_checkout', due.id)).status, 'resolved');
    // An admin removes the check-out: missing again from that moment (after the resolution).
    await db.exec(`update public.attendance_records set check_out_at = null, status='working' where id=${due.id}`);
    const reopened = await one(db, 'attendance.missing_checkout', due.id);
    assert.equal(reopened.status, 'created', JSON.stringify(reopened));
    assert.equal((await subject(db, 'attendance.missing_checkout', due.id)).generation, 2);
  });

  await t.test('purchases: OFF -> ON and re-projection never send retroactively; pending -> review; unknown keeps (D)', async () => {
    // A purchase saved while both types were OFF, still under review after ON.
    await db.exec(`insert into public.inventory_logs(id,item_name,item_name_vi,business_date,reason,created_at) values (650,'Oil','Dầu','${day}','purchase',now()-interval '2 hours');
      insert into public.ledger_inventory_projection_status values (650,'review_required','QUANTITY_MISMATCH',now()-interval '2 hours');
      insert into public.test_projection values (650,'review','${day}');`);
    assert.equal((await policy(db, 'ledger.inventory_purchase_pending')).status, 'ok');
    assert.equal((await policy(db, 'ledger.inventory_purchase_review')).status, 'ok');
    // Re-projection: only metadata moves (the status timestamp).
    await db.exec("update public.ledger_inventory_projection_status set updated_at = now() where inventory_log_id = 650");
    assert.ok((await candidates(db)).items.some(i => Number(i.subject) === 650), 'a changed source is re-checked');
    const review = (await sync(db, 'ledger.inventory_purchase_review', 650)).results;
    assert.deepEqual(review.map(r => [r.type, r.status, r.reason ?? null]), [
      ['ledger.inventory_purchase_pending', 'obsolete', null], ['ledger.inventory_purchase_review', 'disabled', 'policy']]);
    assert.deepEqual(await events(db, 'ledger.inventory_purchase_review'), [], 'no retroactive review notification');
    assert.ok(!(await candidates(db)).items.some(i => Number(i.subject) === 650), 'unchanged source: not re-evaluated');
    // New purchase after ON: pending, then a correction makes it a review (one resolution, one occurrence).
    await db.exec(agePolicySql('ledger.inventory_purchase_pending') + agePolicySql('ledger.inventory_purchase_review'));
    await db.exec(`insert into public.inventory_logs(id,item_name,item_name_vi,business_date,reason) values (600,'Rice','Gạo','${day}','purchase');
      insert into public.ledger_candidates(source_type,source_key,status) values ('inventory_purchase_log','inventory-log:600','pending');
      insert into public.test_projection values (600,'pending','${day}');`);
    assert.ok((await candidates(db)).items.some(i => i.type === 'ledger.inventory_purchase_pending' && Number(i.subject) === 600));
    assert.deepEqual((await sync(db, 'ledger.inventory_purchase_pending', 600)).results.map(r => [r.type, r.status]), [
      ['ledger.inventory_purchase_pending', 'created'], ['ledger.inventory_purchase_review', 'obsolete']]);
    const [pending] = await events(db, 'ledger.inventory_purchase_pending');
    assert.equal(pending.body_ko, `Rice · ${day}\n장부내역에서 입고를 확정해 주세요.`);
    await db.exec("update public.test_projection set state='unknown' where root=600");
    assert.deepEqual((await sync(db, 'ledger.inventory_purchase_review', 600)).results.map(r => r.status), ['unknown', 'unknown']);
    assert.equal((await events(db, 'ledger.inventory_purchase_pending'))[0].status, 'open', 'unknown decides nothing');
    await db.exec(`insert into public.inventory_logs(id,item_name,business_date,reason,correction_of_inventory_log_id) values (601,'Rice','${day}','purchase',600);
      update public.test_projection set state='review' where root=600;`);
    assert.deepEqual((await sync(db, 'ledger.inventory_purchase_review', 600)).results.map(r => [r.type, r.status]), [
      ['ledger.inventory_purchase_pending', 'resolved'], ['ledger.inventory_purchase_review', 'created']]);
    assert.ok((await events(db, 'ledger.inventory_purchase_review'))[0].href.endsWith('&inventoryProjection=1'));
    await db.exec("update public.test_projection set state='failed' where root=600");
    assert.deepEqual((await sync(db, 'ledger.inventory_purchase_pending', 600)).results.map(r => r.status), ['obsolete', 'resolved']);
    // Back to review without a new purchase or correction (re-projection only): not a new occurrence.
    await db.exec("update public.test_projection set state='review' where root=600");
    const again = (await sync(db, 'ledger.inventory_purchase_review', 600)).results.find(r => r.type === 'ledger.inventory_purchase_review');
    assert.deepEqual([again.status, again.reason], ['disabled', 'fact_time_not_after_resolution']);
  });

  await t.test('POS unpaid: one notification per receipt, never hidden by the business-day close check (B)', async () => {
    await on(db, 'sales.pos_unpaid_long', { interval: '2 hours' });
    await db.exec(`insert into public.pos_sales_receipts values (101,'cukcuk',1,false,now()-interval '40 minutes',now()-interval '50 minutes','${day}','R101',120000,now()),
      (102,'cukcuk',1,false,now()-interval '10 minutes',now()-interval '10 minutes','${day}','R102',1000,now()),
      (104,'cukcuk',1,false,now()-interval '35 minutes',now()-interval '35 minutes','${day}','R104',8000,now());
      insert into public.pos_sales_business_day_close_checks(business_date,closure_id,detail_snapshot) values ('${day}',null,'{"failureCode":"pending_payment"}');`);
    // The close notification type is OFF here and has other recipients: no effect on the receipts.
    const found = (await candidates(db)).items.filter(i => i.type === 'sales.pos_unpaid_long').map(i => Number(i.subject));
    assert.ok(found.includes(101) && found.includes(104) && !found.includes(102), JSON.stringify(found));
    assert.equal((await one(db, 'sales.pos_unpaid_long', 101)).status, 'created');
    assert.equal((await one(db, 'sales.pos_unpaid_long', 104)).status, 'created', 'another receipt of the same day');
    assert.equal((await one(db, 'sales.pos_unpaid_long', 102)).status, 'obsolete');
    const posEvents = await events(db, 'sales.pos_unpaid_long');
    assert.equal(posEvents.length, 2);
    assert.deepEqual(posEvents[0].users, [U.owner, U.master, U.masterNull, U.managerHall]);
    assert.equal(posEvents[0].body_ko, `영업일 ${day} · 영수증 R101 · 120,000\n30분 이상 결제되지 않은 영수증을 확인해 주세요.`);
    await db.exec('update public.pos_sales_receipts set payment_status = 3 where id = 101');
    assert.equal((await one(db, 'sales.pos_unpaid_long', 101)).status, 'resolved');
    assert.equal((await events(db, 'sales.pos_unpaid_long')).find(e => e.subject_id === '104').status, 'open');
  });

  await t.test('supplier payment unconfirmed: APP only; amount labelled as when first notified', async () => {
    assert.equal((await policy(db, 'partner.supplier_payment_unconfirmed', { pushEnabled: true })).status, 'invalid_input');
    await on(db, 'partner.supplier_payment_unconfirmed');
    await db.exec(`insert into public.ledger_transactions values (901,'confirmed','inventory_purchase_candidate','{"paymentVerification":"pending"}','${day}');
      insert into public.ledger_payables(id,expense_transaction_id,party_id,original_amount,status) values (71,901,1,200000,'unpaid');`);
    await assert.rejects(db.exec("update notification_private.policies set push_enabled = true where type_code = 'partner.supplier_payment_unconfirmed'"),
      /supplier_payment_work_no_push/);
    await db.exec(`insert into notification_private.push_subscriptions(user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
      values (1,1790000000,repeat('1',43),1,'https://fcm.googleapis.com/fcm/send/work-1','${KEY}','${AUTH}',now()+interval '2 days')`);
    assert.ok((await candidates(db)).items.some(i => i.type === 'partner.supplier_payment_unconfirmed' && Number(i.subject) === 71));
    assert.equal((await one(db, 'partner.supplier_payment_unconfirmed', 71)).status, 'created');
    const [event] = await events(db, 'partner.supplier_payment_unconfirmed');
    assert.equal(event.body_ko, `Supplier A · ${day} · 알림 시 잔액 200,000\n미납금 현황의 기타에서 결제를 확인해 주세요.`);
    assert.equal(event.body_vi, `Supplier A · ${day} · Còn nợ lúc thông báo 200,000\nVui lòng kiểm tra thanh toán ở mục Khác của công nợ.`);
    assert.deepEqual(await rows(db, 'select id from notification_private.push_deliveries where notification_id=$1', [event.id]), []);
    await db.exec(`insert into public.ledger_transactions values (902,'confirmed','payment',null,'${day}');
      insert into public.ledger_payable_allocations(payable_id,payment_transaction_id,allocated_amount) values (71,902,150000)`);
    assert.equal((await one(db, 'partner.supplier_payment_unconfirmed', 71)).status, 'observed', 'partly paid is still outstanding');
    await db.exec('insert into public.ledger_payable_allocations(payable_id,payment_transaction_id,allocated_amount) values (71,902,50000)');
    assert.equal((await one(db, 'partner.supplier_payment_unconfirmed', 71)).status, 'resolved');
  });
});

test('09-EXPANSION-FIX failed creation or resolution keeps the evidence and the notification; retry recovers (A-4, A-5)', async () => {
  const db = await setup();
  await db.exec("insert into public.inventory values (3,'Cola','Cola','hall','can',10,5,true,true,null)");
  await on(db, 'inventory.low_stock');
  await db.exec('update public.inventory set quantity = 4 where id = 3');
  const [{ markedAt }] = await rows(db, 'select marked_at "markedAt" from notification_private.work_marks where subject_id=3');
  // Creation fails (the common upsert answers without a decision).
  let restore = await stub(db, 'notification_upsert_v2', `select '{"status":"busy"}'::jsonb`);
  assert.equal((await one(db, 'inventory.low_stock', 3)).status, 'retry');
  await restore();
  assert.equal(await markCount(db, 'inventory.low_stock', 3), 1, 'the transition is kept for the retry');
  assert.equal(await subject(db, 'inventory.low_stock', 3), undefined, 'no half-recorded generation');
  assert.equal((await one(db, 'inventory.low_stock', 3)).status, 'created');
  const [event] = await events(db, 'inventory.low_stock');
  assert.equal(new Date(event.occurred_at).toISOString(), new Date(markedAt).toISOString(), 'fact time of the original transition');
  // Resolution fails: the notification stays open, the subject active, the clear transition kept.
  await db.exec('update public.inventory set quantity = 9 where id = 3');
  restore = await stub(db, 'notification_resolve_v1', `select '{"status":"forbidden"}'::jsonb`);
  assert.equal((await one(db, 'inventory.low_stock', 3)).status, 'retry');
  await restore();
  assert.equal((await events(db, 'inventory.low_stock'))[0].status, 'open');
  assert.equal((await subject(db, 'inventory.low_stock', 3)).active, true);
  assert.equal(await markCount(db, 'inventory.low_stock', 3), 1);
  assert.equal((await one(db, 'inventory.low_stock', 3)).status, 'resolved');
  assert.equal((await events(db, 'inventory.low_stock'))[0].status, 'resolved');
  // A resolution failing inside a between-sweeps recurrence keeps both transitions.
  await db.exec('update public.inventory set quantity = 1 where id = 3');
  assert.equal((await one(db, 'inventory.low_stock', 3)).status, 'created');
  await db.exec('update public.inventory set quantity = 9 where id = 3; update public.inventory set quantity = 2 where id = 3;');
  restore = await stub(db, 'notification_resolve_v1', `select '{"status":"forbidden"}'::jsonb`);
  assert.equal((await one(db, 'inventory.low_stock', 3)).status, 'retry');
  await restore();
  assert.equal(await markCount(db, 'inventory.low_stock', 3), 2);
  const recovered = await one(db, 'inventory.low_stock', 3);
  assert.deepEqual([recovered.previous?.status, recovered.status], ['resolved', 'created']);
  assert.deepEqual((await events(db, 'inventory.low_stock')).map(e => e.status), ['resolved', 'resolved', 'open']);
});

test('09-EXPANSION-FIX candidates: hard cap, interleaved sources, unchanged non-target work not re-evaluated (C)', async () => {
  const db = await setup();
  const day = await today(db);
  for (const type of WORK_TYPES) await on(db, type);
  await db.exec(`
    insert into public.inventory select g,'Item '||g,null,'bar','ea',10,5,true,true,null from generate_series(1,60) g;
    update public.inventory set quantity = 1;
    insert into public.inventory_logs(id,item_name,business_date,reason) select 1000+g,'P'||g,'${day}','purchase' from generate_series(1,30) g;
    insert into public.ledger_inventory_projection_status select 1000+g,'failed','X',now() from generate_series(1,30) g;
    insert into public.test_projection select 1000+g,'failed','${day}' from generate_series(1,30) g;
    insert into public.pos_sales_receipts select 2000+g,'cukcuk',1,false,now()-interval '40 minutes',now()-interval '40 minutes','${day}','R'||g,1000,now() from generate_series(1,10) g;
    insert into public.ledger_parties values (1,'S');
    insert into public.ledger_transactions select 3000+g,'confirmed','inventory_purchase_log','{"paymentVerification":"pending"}','${day}' from generate_series(1,10) g;
    insert into public.ledger_payables(id,expense_transaction_id,party_id,original_amount,status) select 4000+g,3000+g,1,500,'unpaid' from generate_series(1,10) g;`);
  const first = await candidates(db, { limit: 20 });
  assert.equal(first.items.length, 20, 'never more than the limit');
  const kinds = new Set(first.items.map(i => i.type));
  for (const type of ['inventory.low_stock', 'ledger.inventory_purchase_pending', 'sales.pos_unpaid_long', 'partner.supplier_payment_unconfirmed']) {
    assert.ok(kinds.has(type), `${type} is not starved`);
  }
  // Drain like the sweeps do: every source covered, non-target roots evaluated once.
  const evaluated = new Map();
  let rounds = 0;
  for (; rounds < 30; rounds++) {
    const { items } = await candidates(db, { limit: 20 });
    if (!items.length) break;
    assert.ok(items.length <= 20);
    for (const item of items) {
      const key = `${item.type}:${item.subject}`;
      evaluated.set(key, (evaluated.get(key) ?? 0) + 1);
      await sync(db, item.type, Number(item.subject));
    }
  }
  assert.ok(rounds < 30, 'drained');
  assert.equal((await rows(db, 'select count(*)::int n from notification_private.work_marks'))[0].n, 0, 'all transitions consumed');
  for (let g = 1; g <= 30; g++) assert.equal(evaluated.get(`ledger.inventory_purchase_pending:${1000 + g}`), 1, `failed root ${1000 + g} evaluated once`);
  assert.equal((await candidates(db, { limit: 20 })).items.length, 0, 'nothing left to re-evaluate now');
  // A changed source is re-checked.
  await db.exec("update public.ledger_inventory_projection_status set updated_at = clock_timestamp() where inventory_log_id = 1007");
  assert.deepEqual((await candidates(db, { limit: 20 })).items, [{ type: 'ledger.inventory_purchase_pending', subject: 1007 }]);
  await sync(db, 'ledger.inventory_purchase_pending', 1007);
  // Typed calls (write paths): only those types, under their group lease; invalid types refused.
  await db.exec('update public.inventory set quantity = 9 where id = 1');
  const taken = await candidates(db, { force: false, types: ['inventory.low_stock'] });
  assert.deepEqual(taken.items, [{ type: 'inventory.low_stock', subject: 1 }]);
  assert.match(taken.lease, /^[0-9a-f-]{36}$/);
  assert.equal((await candidates(db, { force: false, types: ['inventory.low_stock'] })).status, 'throttled', 'held by the first run');
  const pos = await candidates(db, { force: false, types: ['sales.pos_unpaid_long'] });
  assert.equal(pos.status, 'ok', 'other groups are independent');
  assert.deepEqual(await call(db, 'notification_work_release_v1', ['inventory.low_stock'], taken.lease), { status: 'ok', again: true }, 'the throttled write asks for one more pass');
  assert.deepEqual(await call(db, 'notification_work_release_v1', ['sales.pos_unpaid_long'], pos.lease), { status: 'ok', again: false });
  const retaken = await candidates(db, { force: false, types: ['inventory.low_stock'] });
  assert.equal(retaken.status, 'ok', 'free again after release');
  await call(db, 'notification_work_release_v1', ['inventory.low_stock'], retaken.lease);
  assert.equal((await candidates(db, { force: false })).status, 'ok');
  assert.equal((await candidates(db, { force: false })).status, 'throttled');
  assert.equal((await candidates(db, { types: ['attendance.leave_request_pending'] })).status, 'invalid_input');
  // Current work comes back for its periodic re-check, least recently checked first.
  await db.exec("update notification_private.work_checks set checked_at = now() - interval '1 hour' where type_code='sales.pos_unpaid_long' and subject_id=2003");
  assert.deepEqual((await candidates(db, { limit: 2 })).items, [{ type: 'inventory.low_stock', subject: 1 }, { type: 'sales.pos_unpaid_long', subject: 2003 }],
    'marks and the stalest current work interleaved');
});

test('09-EXPANSION push gates: enqueue, claim and pre-send follow the current work and policy', async () => {
  const db = await setup();
  await db.exec(`insert into public.inventory values (5,'Ice','Đá','bar','bag',10,3,true,true,null);
    insert into notification_private.push_subscriptions(user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
    values (1,1790000000,repeat('1',43),1,'https://fcm.googleapis.com/fcm/send/work-1','${KEY}','${AUTH}',now()+interval '2 days'),
      (5,1790000000,repeat('5',43),1,'https://fcm.googleapis.com/fcm/send/work-5','${KEY}','${AUTH}',now()+interval '2 days'),
      (6,1790000000,repeat('6',43),1,'https://fcm.googleapis.com/fcm/send/work-6','${KEY}','${AUTH}',now()+interval '2 days');
    insert into notification_private.push_devices(device_hash,issued_ms,generation,nonce,user_id,session_iat)
    select repeat(u::text,43),1000,1,repeat('n',22),u,1790000000 from unnest(array[1,5,6]) u`);
  await on(db, 'inventory.low_stock', { pushEnabled: true });
  await db.exec('update public.inventory set quantity = 3 where id = 5');
  assert.equal((await one(db, 'inventory.low_stock', 5)).status, 'created');
  const [event] = await events(db, 'inventory.low_stock');
  assert.deepEqual((await rows(db, 'select user_id::int from notification_private.push_deliveries where notification_id=$1 order by user_id', [event.id])).map(r => r.user_id),
    [U.owner, U.leaderBar]);
  const claim = await call(db, 'notification_push_claim_v1', event.id, 10, 90);
  assert.equal(claim.items.length, 2);
  for (const item of claim.items) {
    assert.deepEqual(await call(db, 'notification_push_device_preference_ready_v1', item.deliveryId, item.claimToken), { send: true });
  }
  // Business resolved between claim and send (no sweep yet): the recorded clear stops it.
  await db.exec('update public.inventory set quantity = 8 where id = 5');
  for (const item of claim.items) {
    assert.deepEqual(await call(db, 'notification_work_push_ready_v1', item.deliveryId, item.claimToken), { send: false });
  }
  await one(db, 'inventory.low_stock', 5);
  await db.exec('update public.inventory set quantity = 1 where id = 5');
  assert.equal((await one(db, 'inventory.low_stock', 5)).status, 'created');
  const second = (await events(db, 'inventory.low_stock'))[1];
  const [{ revision }] = await rows(db, "select revision from notification_private.policies where type_code='inventory.low_stock'");
  assert.equal((await call(db, 'notification_policy_update_v1', U.owner, 'inventory.low_stock', revision,
    { enabled: true, inAppEnabled: true, pushEnabled: true, rules: { groups: [{ roles: ['owner', 'master', 'manager', 'leader'], parts: [] }], userIds: [] } })).status, 'ok');
  assert.equal((await call(db, 'notification_push_claim_v1', second.id, 10, 90)).items.length, 0);
  assert.deepEqual((await rows(db, 'select distinct last_error from notification_private.push_deliveries where notification_id=$1', [second.id])).map(r => r.last_error), ['resolved']);
});

test('09-EXPANSION a failing mark never fails the business write; no fact time stays silent; input guard', async () => {
  const db = await setup();
  await db.exec("insert into public.inventory values (7,'Salt','Muối','kitchen','kg',10,2,true,true,null)");
  await db.exec('alter table notification_private.work_marks add constraint test_reject check (subject_id < 0) not valid');
  await db.exec('update public.inventory set quantity = 1 where id = 7');
  assert.equal(Number((await rows(db, 'select quantity from public.inventory where id=7'))[0].quantity), 1);
  assert.equal((await rows(db, 'select count(*)::int n from notification_private.work_marks'))[0].n, 0);
  await db.exec('alter table notification_private.work_marks drop constraint test_reject');
  await on(db, 'inventory.low_stock');
  const result = await one(db, 'inventory.low_stock', 7);
  assert.deepEqual([result.status, result.reason], ['disabled', 'no_fact_time']);
  assert.equal((await call(db, 'notification_work_sync_v1', 'attendance.leave_request_pending', 1)).status, 'invalid_input');
  assert.equal((await call(db, 'notification_work_sync_v1', 'inventory.low_stock', 0)).status, 'invalid_input');
});

test('09-EXPANSION-FIX business, payroll, ledger and partner source rows are never written by the work functions', async () => {
  const db = await setup();
  const day = await today(db);
  for (const type of WORK_TYPES) await on(db, type);
  await db.exec(`insert into public.inventory values (9,'Egg','Trứng','kitchen','ea',8,5,true,true,null);
    insert into public.inventory_logs(id,item_name,business_date,reason) values (700,'Egg','${day}','purchase');
    insert into public.ledger_candidates(source_type,source_key,status) values ('inventory_purchase_log','inventory-log:700','pending');
    insert into public.test_projection values (700,'pending','${day}');
    insert into public.pos_sales_receipts values (110,'cukcuk',1,false,now()-interval '40 minutes',null,'${day}','R110',1,now());
    insert into public.ledger_parties values (2,'P');
    insert into public.ledger_transactions values (910,'confirmed','inventory_purchase_log','{"paymentVerification":"pending"}','${day}');
    insert into public.ledger_payables(id,expense_transaction_id,party_id,original_amount,status) values (80,910,2,100,'unpaid');
    insert into public.payroll_employee_payments(user_id,amount) values (8,1000);
    insert into public.attendance_records(user_id,work_date,status,check_in_at) values (8,'${day}','working',now()-interval '1 hour');
    update public.inventory set quantity = 0 where id = 9;`);
  const tables = ['attendance_records', 'attendance_record_manual_overrides', 'inventory', 'inventory_logs', 'ledger_candidates',
    'ledger_inventory_projection_status', 'ledger_transactions', 'ledger_payables', 'ledger_payable_allocations', 'ledger_parties',
    'pos_sales_receipts', 'pos_sales_business_day_close_checks', 'payroll_employee_payments'];
  const snapshot = async () => {
    const out = {};
    for (const table of tables) out[table] = (await rows(db, `select coalesce(md5(string_agg(x::text, '|' order by x::text)),'') h from public.${table} x`))[0].h;
    return out;
  };
  const before = await snapshot();
  for (let i = 0; i < 3; i++) for (const item of (await candidates(db)).items) await sync(db, item.type, Number(item.subject));
  assert.ok((await rows(db, 'select count(*)::int n from notification_private.notifications'))[0].n >= 3);
  assert.deepEqual(await snapshot(), before);
  // Static: every write in the migration targets the notification schema.
  const writes = [...MIGRATION.matchAll(/\b(insert\s+into|update|delete\s+from)\s+([a-z_]+\.[a-z_]+)/gi)].map(m => m[2]);
  assert.ok(writes.length > 10);
  assert.deepEqual([...new Set(writes.filter(t => !t.startsWith('notification_private.')))], []);
});

test('09-EXPANSION-FINAL undecided work is found again through candidates after a growing delay, bounded (1)', async () => {
  const db = await setup();
  const day = await today(db);
  await on(db, 'inventory.low_stock');
  await on(db, 'ledger.inventory_purchase_pending');
  await on(db, 'ledger.inventory_purchase_review');
  const has = async (type, subject) => (await candidates(db)).items.some(i => i.type === type && Number(i.subject) === subject);
  const ageCheck = (key, subject, minutes) => db.exec(`update notification_private.work_checks set checked_at = now() - interval '${minutes} minutes'
    where type_code = '${key}' and subject_id = ${subject}`);
  const check = async (key, subject) => (await rows(db, 'select failures from notification_private.work_checks where type_code=$1 and subject_id=$2', [key, subject]))[0];

  // Low stock: creation fails once.
  await db.exec("insert into public.inventory values (31,'Tea','Trà','bar','box',10,5,true,true,null)");
  await db.exec('update public.inventory set quantity = 1 where id = 31');
  assert.ok(await has('inventory.low_stock', 31));
  let restore = await stub(db, 'notification_upsert_v2', `select '{"status":"busy"}'::jsonb`);
  assert.equal((await one(db, 'inventory.low_stock', 31)).status, 'retry');
  await restore();
  assert.equal((await check('inventory.low_stock', 31)).failures, 1);
  assert.ok(!(await has('inventory.low_stock', 31)), 'not again at once (no tight loop)');
  await ageCheck('inventory.low_stock', 31, 1);
  assert.ok(await has('inventory.low_stock', 31), 'found again after 1 minute without any source change');
  assert.equal((await one(db, 'inventory.low_stock', 31)).status, 'created');
  assert.equal((await check('inventory.low_stock', 31)).failures, 0);

  // Purchase root: pending resolves, the review half fails; the root comes back for the review.
  await db.exec(`insert into public.inventory_logs(id,item_name,business_date,reason) values (800,'Milk','${day}','purchase');
    insert into public.ledger_inventory_projection_status values (800,'pending','X',now());
    insert into public.test_projection values (800,'pending','${day}');`);
  assert.ok(await has('ledger.inventory_purchase_pending', 800));
  assert.equal((await sync(db, 'ledger.inventory_purchase_pending', 800)).results[0].status, 'created');
  assert.ok(!(await has('ledger.inventory_purchase_pending', 800)), 'decided and unchanged: not re-evaluated');
  await db.exec(`insert into public.inventory_logs(id,item_name,business_date,reason,correction_of_inventory_log_id) values (801,'Milk','${day}','purchase',800);
    update public.test_projection set state = 'review' where root = 800;`);
  restore = await stub(db, 'notification_upsert_v2', `select case when $1 = 'ledger.inventory_purchase_review' then '{"status":"busy"}'::jsonb
    else public.notification_upsert_v2_real($1,$2,$3,$4) end`);
  assert.deepEqual((await sync(db, 'ledger.inventory_purchase_pending', 800)).results.map(r => r.status), ['resolved', 'retry']);
  await restore();
  assert.equal((await check('ledger.inventory_purchase_pending', 800)).failures, 1, 'one group check, undecided');
  assert.ok(!(await has('ledger.inventory_purchase_pending', 800)));
  await ageCheck('ledger.inventory_purchase_pending', 800, 1);
  assert.ok(await has('ledger.inventory_purchase_pending', 800), 'found again with no source change');
  assert.deepEqual((await sync(db, 'ledger.inventory_purchase_pending', 800)).results.map(r => r.status), ['obsolete', 'created']);
  assert.ok(!(await has('ledger.inventory_purchase_pending', 800)) && !(await has('ledger.inventory_purchase_review', 800)));

  // Unknown (projection undecidable) is undecided too; the delay doubles, and stops after 8 failures.
  // Sources last changed an hour ago (the retry clock alone decides below).
  await db.exec(`insert into public.inventory_logs(id,item_name,business_date,reason,created_at) values (900,'Salt','${day}','purchase',now()-interval '1 hour');
    insert into public.ledger_inventory_projection_status values (900,'failed','X',now()-interval '1 hour');
    insert into public.test_projection values (900,'unknown','${day}');`);
  assert.deepEqual((await sync(db, 'ledger.inventory_purchase_pending', 900)).results.map(r => r.status), ['unknown', 'unknown']);
  await db.exec("update notification_private.work_checks set failures = 3 where subject_id = 900");
  await ageCheck('ledger.inventory_purchase_pending', 900, 3);
  assert.ok(!(await has('ledger.inventory_purchase_pending', 900)), 'third failure waits 4 minutes');
  await ageCheck('ledger.inventory_purchase_pending', 900, 4);
  assert.ok(await has('ledger.inventory_purchase_pending', 900));
  await db.exec("update notification_private.work_checks set failures = 9 where subject_id = 900");
  await ageCheck('ledger.inventory_purchase_pending', 900, 50);
  assert.ok(!(await has('ledger.inventory_purchase_pending', 900)), 'no endless retry');
  await db.exec('update public.ledger_inventory_projection_status set updated_at = clock_timestamp() where inventory_log_id = 900');
  assert.ok(await has('ledger.inventory_purchase_pending', 900), 'a source change brings it back');
});

test('09-EXPANSION-FINAL successful resolving writes decide their subjects at once; open count drops (2)', async () => {
  const db = await setup();
  const day = await today(db);
  for (const type of ['sales.pos_unpaid_long', 'partner.supplier_payment_unconfirmed', 'ledger.inventory_purchase_pending', 'ledger.inventory_purchase_review']) await on(db, type);
  await db.exec(`insert into public.pos_sales_receipts values (120,'cukcuk',1,false,now()-interval '40 minutes',null,'${day}','R120',5000,now());
    insert into public.ledger_parties values (5,'Chợ B'),(6,'Other');
    insert into public.ledger_transactions values (950,'confirmed','inventory_purchase_log','{"paymentVerification":"pending"}','${day}'),
      (951,'confirmed','inventory_purchase_log','{"paymentVerification":"pending"}','${day}');
    insert into public.ledger_payables(id,expense_transaction_id,party_id,original_amount,status) values (90,950,5,700,'unpaid'),(91,951,6,800,'unpaid');
    insert into public.inventory_logs(id,item_name,business_date,reason) values (960,'Fish','${day}','purchase'),(970,'Ice','${day}','purchase');
    insert into public.ledger_candidates(source_type,source_key,status) values ('inventory_purchase_log','inventory-log:960','pending');
    insert into public.test_projection values (960,'pending','${day}'),(970,'review','${day}');
    insert into public.ledger_inventory_projection_status values (970,'review_required','X',now());`);
  for (const item of (await candidates(db)).items) await sync(db, item.type, Number(item.subject));
  const open = async () => (await call(db, 'notification_unread_count_v1', U.owner)).openCount;
  assert.equal(await open(), 5);
  // All four were just checked: the periodic re-check would skip them for 2 minutes.
  const all = (await candidates(db)).items;
  assert.deepEqual(all, []);

  // POS payment completed.
  await db.exec('update public.pos_sales_receipts set payment_status = 3 where id = 120');
  assert.deepEqual((await candidates(db)).items, [], 'the 2-minute rule alone would wait');
  let result = await call(db, 'notification_work_sync_targets_v1', 'pos_receipt', [120]);
  assert.deepEqual(result.results.map(r => [r.type, r.subject, r.sync.results[0].status]), [['sales.pos_unpaid_long', 120, 'resolved']]);
  assert.equal(await open(), 4);
  // Supplier payment confirmed for party 5 only.
  await db.exec(`insert into public.ledger_transactions values (952,'confirmed','payment',null,'${day}');
    insert into public.ledger_payable_allocations(payable_id,payment_transaction_id,allocated_amount) values (90,952,700);`);
  result = await call(db, 'notification_work_sync_targets_v1', 'payable_party', [5]);
  assert.deepEqual(result.results.map(r => [r.subject, r.sync.results[0].status]), [[90, 'resolved']]);
  assert.equal(await open(), 3);
  // Purchase confirmed through its ledger candidate.
  const [{ id: candidateId }] = await rows(db, "select id::int from public.ledger_candidates where source_key = 'inventory-log:960'");
  await db.exec("update public.test_projection set state = 'clear' where root = 960; update public.ledger_candidates set status = 'confirmed'");
  result = await call(db, 'notification_work_sync_targets_v1', 'ledger_candidate', [candidateId]);
  assert.deepEqual(result.results[0].sync.results.map(r => r.status), ['resolved', 'obsolete']);
  assert.equal(await open(), 2);
  // Purchase review completed through the correction log of the review screen.
  await db.exec(`insert into public.inventory_logs(id,item_name,business_date,reason,correction_of_inventory_log_id) values (971,'Ice','${day}','purchase',970);
    update public.test_projection set state = 'clear' where root = 970;`);
  result = await call(db, 'notification_work_sync_targets_v1', 'purchase_log', [971, 970]);
  assert.deepEqual(result.results.map(r => [r.subject, r.sync.results.map(x => x.status)]), [[970, ['obsolete', 'resolved']]], 'one root, decided once');
  assert.equal(await open(), 1);
  assert.equal((await events(db, 'partner.supplier_payment_unconfirmed')).find(e => e.subject_id === '91').status, 'open', 'other party untouched');
  for (const bad of [['other', [1]], ['pos_receipt', []], ['pos_receipt', [0]], ['pos_receipt', Array.from({ length: 21 }, (_, i) => i + 1)]]) {
    assert.equal((await call(db, 'notification_work_sync_targets_v1', ...bad)).status, 'invalid_input');
  }
});

test('09-EXPANSION-FINAL-2 lease ownership: a late release or round of an expired lease never touches a newer one (3)', async () => {
  const db = await setup();
  const types = ['inventory.low_stock'];
  const first = await candidates(db, { force: false, types });
  assert.equal(first.status, 'ok');
  // The first run is delayed past its 30-second lease; a new run takes the group.
  await db.exec("update notification_private.work_gates set started_at = now() - interval '31 seconds'");
  const second = await candidates(db, { force: false, types });
  assert.equal(second.status, 'ok');
  assert.notEqual(second.lease, first.lease);
  // The delayed first run: its next round and its release are refused, the new lease stays.
  assert.equal((await candidates(db, { force: false, types, lease: first.lease })).status, 'lease_lost');
  assert.deepEqual(await call(db, 'notification_work_release_v1', types, first.lease), { status: 'not_owner', again: false });
  assert.equal((await candidates(db, { force: false, types })).status, 'throttled', 'still held by the second run');
  assert.equal((await candidates(db, { force: false, types, lease: second.lease })).status, 'ok', 'its own later round');
  assert.deepEqual(await call(db, 'notification_work_release_v1', types, second.lease), { status: 'ok', again: true }, 'the throttled write reaches the owner');
  assert.equal((await candidates(db, { force: false, types, lease: second.lease })).status, 'lease_lost', 'released');
  assert.equal((await call(db, 'notification_work_release_v1', types, null)).status, 'invalid_input');
});

test('09-EXPANSION-FINAL-2 used-up failures never block for good: a change restarts the count, current work stays re-checked (2)', async () => {
  const db = await setup();
  const day = await today(db);
  for (const type of ['ledger.inventory_purchase_pending', 'ledger.inventory_purchase_review', 'inventory.low_stock']) await on(db, type);
  const has = async (type, subject) => (await candidates(db)).items.some(i => i.type === type && Number(i.subject) === subject);
  const failures = async (key, subject) => (await rows(db, 'select failures from notification_private.work_checks where type_code=$1 and subject_id=$2', [key, subject]))[0].failures;
  // A purchase root that used up its retries (unknown 9 times), sources last changed an hour ago.
  await db.exec(`insert into public.inventory_logs(id,item_name,business_date,reason,created_at) values (900,'Salt','${day}','purchase',now()-interval '1 hour');
    insert into public.ledger_inventory_projection_status values (900,'failed','X',now()-interval '1 hour');
    insert into public.test_projection values (900,'unknown','${day}');`);
  await sync(db, 'ledger.inventory_purchase_pending', 900);
  await db.exec("update notification_private.work_checks set failures = 9, checked_at = now() - interval '50 minutes' where subject_id = 900");
  assert.ok(!(await has('ledger.inventory_purchase_pending', 900)), 'used up, unchanged');
  // A new source change: picked, the count restarts; a new failure is retried from the first delay.
  await db.exec('update public.ledger_inventory_projection_status set updated_at = clock_timestamp() where inventory_log_id = 900');
  assert.ok(await has('ledger.inventory_purchase_pending', 900));
  assert.equal(await failures('ledger.inventory_purchase_pending', 900), 0, 'picked for a change: earlier failures no longer count');
  await sync(db, 'ledger.inventory_purchase_pending', 900);
  assert.equal(await failures('ledger.inventory_purchase_pending', 900), 1);
  await db.exec("update notification_private.work_checks set checked_at = now() - interval '1 minute' where subject_id = 900");
  await db.exec("update public.ledger_inventory_projection_status set updated_at = now() - interval '2 hours' where inventory_log_id = 900");
  assert.ok(await has('ledger.inventory_purchase_pending', 900), 'retried after 1 minute, not blocked by the old count');

  // An active (open) notification whose re-checks kept failing is still re-checked, at least hourly.
  await db.exec("insert into public.inventory values (41,'Oil','Dầu','bar','l',10,5,true,true,null)");
  await db.exec('update public.inventory set quantity = 1 where id = 41');
  assert.equal((await one(db, 'inventory.low_stock', 41)).status, 'created');
  await db.exec("update notification_private.work_checks set failures = 9, checked_at = now() - interval '30 minutes' where subject_id = 41");
  assert.ok(!(await has('inventory.low_stock', 41)), 'not more often than hourly');
  await db.exec("update notification_private.work_checks set checked_at = now() - interval '61 minutes' where subject_id = 41");
  assert.ok(await has('inventory.low_stock', 41), 'hourly re-check of current work');
  assert.equal(await failures('inventory.low_stock', 41), 0);
  await db.exec('update public.inventory set quantity = 9 where id = 41');
  assert.equal((await one(db, 'inventory.low_stock', 41)).status, 'resolved');
});

test('09-EXPANSION-FINAL-2 a resolved subject the targets call cannot decide now keeps a transition for later sweeps (1)', async () => {
  const db = await setup();
  const day = await today(db);
  await on(db, 'sales.pos_unpaid_long', { interval: '2 hours' });
  await db.exec(`insert into public.pos_sales_receipts values (130,'cukcuk',1,false,now()-interval '40 minutes',null,'${day}','R130',5000,now())`);
  assert.equal((await one(db, 'sales.pos_unpaid_long', 130)).status, 'created');
  await db.exec('update public.pos_sales_receipts set payment_status = 3 where id = 130');
  // The subject is busy (another synchronization holds it) when the paying write's targets run.
  const restore = await stub(db, 'notification_work_sync_v1', `select '{"status":"busy"}'::jsonb`);
  const result = await call(db, 'notification_work_sync_targets_v1', 'pos_receipt', [130]);
  await restore();
  assert.deepEqual(result.results[0].sync, { status: 'busy', marked: true });
  assert.equal((await events(db, 'sales.pos_unpaid_long'))[0].status, 'open');
  // Within the 2-minute re-check window, a later sweep finds it through the transition and resolves it.
  const found = (await candidates(db)).items;
  assert.deepEqual(found, [{ type: 'sales.pos_unpaid_long', subject: 130 }]);
  assert.equal((await one(db, 'sales.pos_unpaid_long', 130)).status, 'resolved');
  assert.equal(await markCount(db, 'sales.pos_unpaid_long', 130), 0);
});
