// BABA-NOTIFICATION-09-EXPANSION: seven work types on the common notification system, on an isolated
// PGlite (01-A + 01-B + 04A, the installed POS 02B notification functions, device preferences, 09-STATUS
// open count, then the new migration). Synthetic staff and business rows; no production DB.
// The real early-leave context function is used; the inventory projection decision (unchanged, covered by
// its own suites) is a test stand-in driven by a table.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { baseSql, currentNotificationMigration, openCountMigration, U } from './helpers/notification-fixture.mjs';

const read = file => readFileSync(new URL('../supabase/migrations/' + file, import.meta.url), 'utf8');
export const WORK_MIGRATION_FILE = '20261221150929_notification_work_expansion.sql';
const MIGRATION = read(WORK_MIGRATION_FILE);
const pos = read('20261204153851_pos_inventory_work_status.sql');
const earlyLeave = read('20261001061230_add_early_leave_admin_selection.sql');
const supplier = read('20261206120638_supplier_alias_work_notifications.sql');
const supplierDomain = supplier.slice(supplier.indexOf('alter table notification_private.types'), supplier.indexOf('alter table notification_private.policies'));
const devicePrefs = read('20261218101720_notification_push_device_preferences.sql');
export const WORK_TYPES = ['attendance.early_leave_review', 'attendance.missing_checkout', 'ledger.inventory_purchase_pending',
  'ledger.inventory_purchase_review', 'inventory.low_stock', 'sales.pos_unpaid_long', 'partner.supplier_payment_unconfirmed'];
const KEY = 'B' + 'A'.repeat(86);
const AUTH = 'C'.repeat(22);

const schema = `
alter table public.users add column work_end_time text;
update public.users set work_end_time = '23:00';
create table public.attendance_records(id bigint generated always as identity primary key, user_id bigint not null,
  work_date date not null, status text not null, check_in_at timestamptz, check_out_at timestamptz,
  updated_at timestamptz default now(), unique(user_id, work_date));
create table public.attendance_record_manual_overrides(id bigint generated always as identity primary key,
  attendance_record_id bigint not null, override_metric text not null, override_action text not null,
  created_at timestamptz default now(), revoked_at timestamptz, decision_threshold_at timestamptz, decision_grace_minutes integer);
create table public.store_setting_versions(id bigint primary key, business_day_cutoff_time time, effective_from_business_date date, state text);
create table public.store_attendance_policies(setting_version_id bigint, early_leave_grace_minutes integer);
create table public.store_business_hours(setting_version_id bigint, weekday smallint, is_closed boolean, close_time time);
create table public.store_business_day_overrides(business_date date, actual_close_time time, state text);
create table public.employee_work_schedule_versions(id bigint, user_id bigint, end_time time, effective_from date, effective_to date);
create table public.inventory(id bigint primary key, item_name text, item_name_vi text, part text, unit text,
  quantity numeric, low_stock_threshold numeric, low_stock_enabled boolean, is_active boolean);
create table public.pos_sales_receipts(id bigint primary key, source text, payment_status integer, is_canceled boolean,
  status_changed_at timestamptz, ref_date timestamptz, business_date date, ref_no text, final_amount numeric, updated_at timestamptz);
create table public.pos_sales_business_day_close_checks(id bigint generated always as identity, business_date date,
  closure_id bigint, detail_snapshot jsonb);
create table public.inventory_logs(id bigint primary key, created_at timestamptz default now(), item_name text, item_name_vi text,
  business_date date, correction_of_inventory_log_id bigint, reason text, source text, change_quantity numeric);
create table public.ledger_candidates(id bigint generated always as identity, source_type text, source_key text,
  status text, created_at timestamptz default now(), updated_at timestamptz default now());
create table public.ledger_inventory_projection_status(inventory_log_id bigint primary key, status text, code text,
  updated_at timestamptz default now());
create table public.ledger_parties(id bigint primary key, name text);
create table public.ledger_transactions(id bigint primary key, status text, source_type text, source_snapshot jsonb, business_date date);
create table public.ledger_payables(id bigint primary key, expense_transaction_id bigint, party_id bigint,
  original_amount numeric, status text, created_at timestamptz default now());
create table public.ledger_payable_allocations(id bigint generated always as identity, payable_id bigint,
  payment_transaction_id bigint, allocated_amount numeric);
-- Stand-in for notification_private.inventory_projection_work (20261206102535, unchanged).
create table public.test_projection(root bigint primary key, state text, focus_date date);
`;
const projectionStub = `
create function notification_private.inventory_projection_work(p_root bigint)
returns table(state text, focus_id bigint, focus_date date, failure_audit_id bigint)
language plpgsql stable set search_path = pg_catalog, public as $$
begin
  select coalesce(t.state,'unknown'), p_root, t.focus_date, null into state, focus_id, focus_date, failure_audit_id
  from (select 1) one left join public.test_projection t on t.root = p_root;
  return next;
end $$;`;

async function setup({ apply = true } = {}) {
  const db = new PGlite();
  await db.exec(baseSql);
  await db.exec(schema);
  await db.exec(currentNotificationMigration);
  // Installed by 20261206120638 (supplier alias): the partner domain and its owner/master ceiling.
  await db.exec(supplierDomain);
  await db.exec('begin;\n' + pos.slice(pos.indexOf('-- Scope is captured')));
  await db.exec(devicePrefs);
  await db.exec(openCountMigration);
  await db.exec(earlyLeave.slice(earlyLeave.indexOf('create function public.attendance_early_leave_context_v1'),
    earlyLeave.indexOf('create function public.attendance_early_leave_contexts_v1')));
  await db.exec(projectionStub);
  if (apply) await db.exec(MIGRATION);
  return db;
}
const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
async function call(db, fn, ...args) {
  await db.exec('set role service_role');
  try {
    const params = args.map((v, i) => `$${i + 1}${v && typeof v === 'object' ? '::jsonb' : ''}`).join(',');
    return (await db.query(`select public.${fn}(${params}) r`, args.map(v => v && typeof v === 'object' ? JSON.stringify(v) : v))).rows[0].r;
  } finally { await db.exec('reset role'); }
}
const today = async db => (await rows(db, "select ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date::text d"))[0].d;
const policy = async (db, type, { enabled = true, pushEnabled = false, rules } = {}) => {
  const [p] = await rows(db, 'select revision,rules from notification_private.policies where type_code=$1', [type]);
  return call(db, 'notification_policy_update_v1', U.owner, type, p.revision,
    { enabled, inAppEnabled: true, pushEnabled, rules: rules ?? p.rules });
};
const sync = async (db, type, subject) => (await call(db, 'notification_work_sync_v1', type, subject));
const one = async (db, type, subject) => {
  const result = await sync(db, type, subject);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  return result.results.find(r => r.type === type);
};
const candidates = async (db, force = true) => (await call(db, 'notification_work_candidates_v1', 50, force));
const events = (db, type) => rows(db, `select n.id::int,n.subject_id,n.status,n.dedupe_key,n.title_ko,n.body_ko,n.href,n.occurred_at,
  n.resolution_reason,(select array_agg(r.user_id::int order by r.user_id) from notification_private.recipients r where r.notification_id=n.id) users
  from notification_private.notifications n where n.type_code=$1 order by n.id`, [type]);
const subject = (db, type, id) => rows(db, 'select generation,active,state,policy_revision from notification_private.work_subjects where type_code=$1 and subject_id=$2', [type, id]).then(r => r[0]);
const list = async (db, user) => (await call(db, 'notification_list_v1', user, 'all', null, 30)).items;

test('09-EXPANSION install: seven types OFF (in-app ON, push OFF), areas, other policies untouched', async () => {
  const db = await setup({ apply: false });
  const before = await rows(db, 'select * from notification_private.policies order by type_code');
  const areasBefore = await rows(db, 'select * from notification_private.type_push_areas order by type_code');
  await db.exec(MIGRATION);
  const types = await rows(db, `select t.code,t.domain,t.access_roles,p.enabled,p.in_app_enabled,p.push_enabled,a.area_code
    from notification_private.types t join notification_private.policies p on p.type_code=t.code
    left join notification_private.type_push_areas a on a.type_code=t.code where t.code = any($1) order by t.code`, [WORK_TYPES]);
  assert.equal(types.length, 7);
  for (const row of types) {
    assert.equal(row.enabled, false, row.code);
    assert.equal(row.in_app_enabled, true, row.code);
    assert.equal(row.push_enabled, false, row.code);
  }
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
  const db = await setup({ apply: false });
  const day = await today(db);
  const yesterday = (await rows(db, 'select ($1::date - 1)::text d', [day]))[0].d;
  // Existing work at install: one subject per type.
  await db.exec(`
    insert into public.inventory values (1,'Lime','Chanh','bar','kg',1,2,true,true),(2,'Beef','Bò','kitchen','kg',10,2,true,true),
      (3,'Cola','Cola','hall','can',0,5,true,null);
    insert into public.attendance_records(user_id,work_date,status,check_in_at,check_out_at) values
      (8,'${yesterday}','done',('${yesterday}'::date + time '17:00') at time zone 'Asia/Ho_Chi_Minh',('${yesterday}'::date + time '21:00') at time zone 'Asia/Ho_Chi_Minh'),
      (9,'${yesterday}','working',('${yesterday}'::date + time '17:00') at time zone 'Asia/Ho_Chi_Minh',null);
    insert into public.pos_sales_receipts values (100,'cukcuk',1,false,null,now()-interval '2 hours','${day}','R100',250000,now());
    insert into public.inventory_logs(id,item_name,item_name_vi,business_date,reason) values (500,'Lime','Chanh','${day}','purchase'),(501,'Beef','Bò','${day}','purchase');
    insert into public.ledger_candidates(source_type,source_key,status) values ('inventory_purchase_log','inventory-log:500','pending'),('inventory_purchase_log','inventory-log:501','pending');
    insert into public.test_projection values (500,'pending','${day}'),(501,'review','${day}');
    insert into public.ledger_parties values (1,'Supplier A');
    insert into public.ledger_transactions values (900,'confirmed','inventory_purchase_candidate','{"paymentVerification":"pending"}','${day}');
    insert into public.ledger_payables values (70,900,1,300000,'unpaid',now()-interval '1 day');`);
  await db.exec(MIGRATION);

  await t.test('install stamps existing work as disabled generation 0', async () => {
    const stamped = await rows(db, 'select type_code,subject_id::int,generation,state from notification_private.work_subjects order by type_code,subject_id');
    assert.deepEqual(stamped.map(r => `${r.type_code}:${r.subject_id}:${r.generation}:${r.state}`), [
      'attendance.early_leave_review:1:0:disabled', 'attendance.missing_checkout:2:0:disabled',
      'inventory.low_stock:1:0:disabled', 'inventory.low_stock:3:0:disabled',
      'ledger.inventory_purchase_pending:500:0:disabled', 'ledger.inventory_purchase_review:501:0:disabled',
      'partner.supplier_payment_unconfirmed:70:0:disabled', 'sales.pos_unpaid_long:100:0:disabled',
    ]);
    assert.deepEqual((await candidates(db)).items.filter(i => i.type !== undefined && !(['inventory.low_stock', 'attendance.early_leave_review',
      'attendance.missing_checkout', 'ledger.inventory_purchase_pending', 'ledger.inventory_purchase_review',
      'partner.supplier_payment_unconfirmed', 'sales.pos_unpaid_long'].includes(i.type))), []);
    for (const type of WORK_TYPES) assert.deepEqual(await events(db, type), [], type);
  });

  await t.test('OFF: business transitions are recorded as disabled, never sent after ON', async () => {
    await db.exec('update public.inventory set quantity = 1 where id = 2'); // Beef: low while OFF
    assert.equal((await one(db, 'inventory.low_stock', 2)).status, 'disabled');
    assert.equal((await policy(db, 'inventory.low_stock')).status, 'ok');
    assert.equal((await one(db, 'inventory.low_stock', 2)).status, 'disabled', 'still the OFF occurrence');
    assert.deepEqual(await events(db, 'inventory.low_stock'), []);
    // Existing (install) work stays silent after ON.
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'disabled');
  });

  await t.test('low stock: occurrence after ON, part-scoped leaders, kept while low, resolved, recurrence', async () => {
    await db.exec('update public.inventory set quantity = 5 where id = 1'); // Lime restocked: clears install work
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'cleared', 'install work closed without a notification');
    assert.equal((await subject(db, 'inventory.low_stock', 1)).active, false);
    await db.exec('update public.inventory set quantity = 2 where id = 1'); // low again (<= 2)
    const created = await one(db, 'inventory.low_stock', 1);
    assert.equal(created.status, 'created', JSON.stringify(created));
    const [event] = await events(db, 'inventory.low_stock');
    assert.equal(event.dedupe_key, 'work:1:1');
    assert.equal(event.title_ko, '재고 부족');
    assert.equal(event.body_ko, 'Lime\n현재 2 kg · 기준 2 kg');
    assert.equal(event.href, '/inventory?itemId=1');
    // owner, master(x2), manager and only the bar leader (the item's part).
    assert.deepEqual(event.users, [U.owner, U.master, U.masterNull, U.managerHall, U.leaderBar]);
    assert.equal((await list(db, U.leaderBar)).length, 1);
    assert.equal((await list(db, U.leaderKitchen)).length, 0);
    assert.equal((await list(db, U.staffBar)).length, 0);
    await db.exec('update public.inventory set quantity = 1 where id = 1'); // still low: no transition, no mark
    assert.equal((await rows(db, "select count(*)::int n from notification_private.work_marks where type_code='inventory.low_stock' and subject_id=1"))[0].n, 0);
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'observed');
    // Reading or opening is not a resolution.
    await call(db, 'notification_mark_read_v1', U.owner, event.id);
    assert.equal((await events(db, 'inventory.low_stock'))[0].status, 'open');
    // Part change: the bar leader no longer sees it; the kitchen leader is not a recipient either.
    await db.exec("update public.inventory set part='kitchen' where id=1");
    assert.equal((await list(db, U.leaderBar)).length, 0);
    await db.exec("update public.inventory set part='bar' where id=1");
    await db.exec('update public.inventory set quantity = 9 where id = 1');
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'resolved');
    const [resolved] = await events(db, 'inventory.low_stock');
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.resolution_reason, 'work_no_longer_pending');
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'obsolete', 'late repeat');
    await db.exec('update public.inventory set quantity = 0 where id = 1');
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'created');
    assert.deepEqual((await events(db, 'inventory.low_stock')).map(e => [e.dedupe_key, e.status]), [['work:1:1', 'resolved'], ['work:1:2', 'open']]);
    // Deactivated item: no longer low-stock work.
    await db.exec('update public.inventory set is_active = false where id = 1');
    assert.equal((await one(db, 'inventory.low_stock', 1)).status, 'resolved');
  });

  await t.test('early leave review: created after ON, resolved by the decision, recurs after revoke', async () => {
    assert.equal((await policy(db, 'attendance.early_leave_review')).status, 'ok');
    const [rec] = await rows(db, `insert into public.attendance_records(user_id,work_date,status,check_in_at)
      values (4,'${day}','working',('${day}'::date + time '17:00') at time zone 'Asia/Ho_Chi_Minh') returning id::int`);
    // The early check-out happens after the type was turned ON.
    await db.exec(`update public.attendance_records set status='done', check_out_at=greatest(now(),('${day}'::date + time '17:30') at time zone 'Asia/Ho_Chi_Minh') where id=${rec.id}`);
    const items = (await candidates(db)).items;
    assert.ok(items.some(i => i.type === 'attendance.early_leave_review' && Number(i.subject) === rec.id));
    const created = await one(db, 'attendance.early_leave_review', rec.id);
    assert.equal(created.status, 'created', JSON.stringify(created));
    const [event] = await events(db, 'attendance.early_leave_review');
    assert.match(event.body_ko, /^Manager Hall · \d{4}-\d{2}-\d{2} · \d+분\n조퇴 기록을 검토해 주세요\.$/);
    assert.match(event.href, new RegExp(`^/admin/payroll/attendance/4\\?month=\\d{4}-\\d{2}&date=${day}$`));
    assert.deepEqual(event.users, [U.owner, U.master, U.masterNull]);
    const [{ ctx }] = await rows(db, `select public.attendance_early_leave_context_v1(r) ctx from public.attendance_records r where id=$1`, [rec.id]);
    await db.exec(`insert into public.attendance_record_manual_overrides(attendance_record_id,override_metric,override_action,decision_threshold_at,decision_grace_minutes)
      values (${rec.id},'early_leave','use_effective','${ctx.normalCheckoutThresholdAt}',0)`);
    assert.equal((await one(db, 'attendance.early_leave_review', rec.id)).status, 'resolved');
    await db.exec(`update public.attendance_record_manual_overrides set revoked_at=now() where attendance_record_id=${rec.id}`);
    assert.equal((await one(db, 'attendance.early_leave_review', rec.id)).status, 'created');
    assert.deepEqual((await events(db, 'attendance.early_leave_review')).map(e => e.dedupe_key), [`work:${rec.id}:1`, `work:${rec.id}:2`]);
    // Check-out time edited earlier than the ON (pre-existing fact): the next occurrence stays silent.
    assert.equal((await one(db, 'attendance.early_leave_review', 1)).status, 'disabled');
  });

  await t.test('missing check-out: due after close + 30 min, resolved by the check-out', async () => {
    assert.equal((await policy(db, 'attendance.missing_checkout')).status, 'ok');
    // A record that became due before the type was ON is never sent.
    const [late] = await rows(db, `insert into public.attendance_records(user_id,work_date,status,check_in_at)
      values (12,'${yesterday}','working',('${yesterday}'::date + time '17:00') at time zone 'Asia/Ho_Chi_Minh') returning id::int`);
    assert.ok((await candidates(db)).items.some(i => i.type === 'attendance.missing_checkout' && Number(i.subject) === late.id));
    assert.equal((await one(db, 'attendance.missing_checkout', late.id)).status, 'disabled');
    // Today's open record is not due yet (close + 30 min is after now).
    const [working] = await rows(db, `insert into public.attendance_records(user_id,work_date,status,check_in_at)
      values (7,'${day}','working',now()) returning id::int`);
    assert.equal((await one(db, 'attendance.missing_checkout', working.id)).status, 'obsolete');
    // Simulate the clock: the type was ON before yesterday's close (test-only policy age).
    await db.exec("update notification_private.policies set updated_at = now() - interval '3 days' where type_code='attendance.missing_checkout'");
    const [due] = await rows(db, `insert into public.attendance_records(user_id,work_date,status,check_in_at)
      values (6,'${yesterday}','working',('${yesterday}'::date + time '17:00') at time zone 'Asia/Ho_Chi_Minh') returning id::int`);
    const created = await one(db, 'attendance.missing_checkout', due.id);
    assert.equal(created.status, 'created');
    const [event] = (await events(db, 'attendance.missing_checkout')).filter(e => e.subject_id === String(due.id));
    assert.equal(event.title_ko, '미퇴근');
    assert.equal(event.body_ko, `Leader Kitchen · ${yesterday}\n퇴근 기록을 확인해 주세요.`);
    // Fact time is the review time (close 01:00 next day + 30 min), not the discovery time.
    const [{ expected }] = await rows(db, `select (('${yesterday}'::date + 1) + time '01:30') at time zone 'Asia/Ho_Chi_Minh' expected`);
    assert.equal(new Date(event.occurred_at).toISOString(), new Date(expected).toISOString());
    await db.exec(`update public.attendance_records set check_out_at = now(), status='done' where id=${due.id}`);
    assert.ok((await rows(db, `select 1 from notification_private.work_marks where type_code='attendance.missing_checkout' and subject_id=${due.id}`)).length);
    assert.equal((await one(db, 'attendance.missing_checkout', due.id)).status, 'resolved');
  });

  await t.test('purchases: pending -> review is one resolution and one occurrence; unknown changes nothing', async () => {
    assert.equal((await policy(db, 'ledger.inventory_purchase_pending')).status, 'ok');
    assert.equal((await policy(db, 'ledger.inventory_purchase_review')).status, 'ok');
    await db.exec(`insert into public.inventory_logs(id,item_name,item_name_vi,business_date,reason) values (600,'Rice','Gạo','${day}','purchase');
      insert into public.ledger_candidates(source_type,source_key,status) values ('inventory_purchase_log','inventory-log:600','pending');
      insert into public.test_projection values (600,'pending','${day}');`);
    assert.ok((await candidates(db)).items.some(i => i.type === 'ledger.inventory_purchase_pending' && Number(i.subject) === 600));
    const first = await sync(db, 'ledger.inventory_purchase_pending', 600);
    assert.deepEqual(first.results.map(r => [r.type, r.status]), [
      ['ledger.inventory_purchase_pending', 'created'], ['ledger.inventory_purchase_review', 'obsolete']]);
    const [pending] = await events(db, 'ledger.inventory_purchase_pending');
    assert.equal(pending.body_ko, `Rice · ${day}\n장부내역에서 입고를 확정해 주세요.`);
    assert.equal(pending.href, `/admin/ledger/entries?month=${day.slice(0, 7)}&inventoryLogId=600&sourceKey=inventory-log%3A600`);
    await db.exec("update public.test_projection set state='unknown' where root=600");
    assert.deepEqual((await sync(db, 'ledger.inventory_purchase_review', 600)).results.map(r => r.status), ['unknown', 'unknown']);
    assert.equal((await events(db, 'ledger.inventory_purchase_pending'))[0].status, 'open');
    await db.exec("update public.test_projection set state='review' where root=600; update public.ledger_candidates set updated_at=now() where source_key='inventory-log:600'");
    const moved = await sync(db, 'ledger.inventory_purchase_review', 600);
    assert.deepEqual(moved.results.map(r => [r.type, r.status]), [
      ['ledger.inventory_purchase_pending', 'resolved'], ['ledger.inventory_purchase_review', 'created']]);
    const [review] = await events(db, 'ledger.inventory_purchase_review');
    assert.ok(review.href.endsWith('&inventoryProjection=1'));
    // The projection failure belongs to the existing failed type: both purchase types clear.
    await db.exec("update public.test_projection set state='failed' where root=600");
    assert.deepEqual((await sync(db, 'ledger.inventory_purchase_pending', 600)).results.map(r => r.status), ['obsolete', 'resolved']);
  });

  await t.test('POS unpaid >= 30 min: created, close-hold covered dates suppressed, resolved when paid', async () => {
    assert.equal((await policy(db, 'sales.pos_unpaid_long')).status, 'ok');
    await db.exec("update notification_private.policies set updated_at = now() - interval '2 hours' where type_code='sales.pos_unpaid_long'");
    await db.exec(`insert into public.pos_sales_receipts values (101,'cukcuk',1,false,now()-interval '40 minutes',now()-interval '50 minutes','${day}','R101',120000,now()),
      (102,'cukcuk',1,false,now()-interval '10 minutes',now()-interval '10 minutes','${day}','R102',1000,now()),
      (103,'cukcuk',1,false,null,now()-interval '45 minutes','${yesterday}','R103',5000,now())`);
    await db.exec(`insert into public.pos_sales_business_day_close_checks(business_date,closure_id,detail_snapshot) values ('${yesterday}',null,'{"failureCode":"pending_payment"}')`);
    const found = (await candidates(db)).items.filter(i => i.type === 'sales.pos_unpaid_long').map(i => Number(i.subject));
    assert.ok(found.includes(101) && found.includes(103), JSON.stringify(found));
    assert.ok(!found.includes(102), 'R102 is not 30 minutes old');
    assert.equal((await one(db, 'sales.pos_unpaid_long', 100)).status, 'disabled', 'R100 is install work (re-checked, never sent)');
    assert.equal((await one(db, 'sales.pos_unpaid_long', 101)).status, 'created');
    assert.equal((await one(db, 'sales.pos_unpaid_long', 102)).status, 'obsolete');
    assert.equal((await one(db, 'sales.pos_unpaid_long', 103)).status, 'suppressed', 'already covered by the close hold');
    const [event] = await events(db, 'sales.pos_unpaid_long');
    assert.deepEqual(event.users, [U.owner, U.master, U.masterNull, U.managerHall]);
    assert.equal(event.body_ko, `영업일 ${day} · 영수증 R101 · 120,000\n30분 이상 결제되지 않은 영수증을 확인해 주세요.`);
    await db.exec('update public.pos_sales_receipts set payment_status = 3 where id = 101');
    assert.equal((await one(db, 'sales.pos_unpaid_long', 101)).status, 'resolved');
  });

  await t.test('supplier payment unconfirmed: APP only end to end', async () => {
    const off = await policy(db, 'partner.supplier_payment_unconfirmed', { pushEnabled: true });
    assert.equal(off.status, 'invalid_input', 'push can never be saved for the APP-only type');
    assert.equal((await policy(db, 'partner.supplier_payment_unconfirmed')).status, 'ok');
    await db.exec(`insert into public.ledger_transactions values (901,'confirmed','inventory_purchase_candidate','{"paymentVerification":"pending"}','${day}');
      insert into public.ledger_payables values (71,901,1,200000,'unpaid',now());`);
    // The channel cannot be forced ON at the DB level either.
    await assert.rejects(db.exec("update notification_private.policies set push_enabled = true where type_code = 'partner.supplier_payment_unconfirmed'"),
      /supplier_payment_work_no_push/);
    await db.exec(`insert into notification_private.push_subscriptions(user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
      values (1,1790000000,repeat('1',43),1,'https://fcm.googleapis.com/fcm/send/work-1','${KEY}','${AUTH}',now()+interval '2 days')`);
    assert.ok((await candidates(db)).items.some(i => i.type === 'partner.supplier_payment_unconfirmed' && Number(i.subject) === 71));
    const created = await one(db, 'partner.supplier_payment_unconfirmed', 71);
    assert.equal(created.status, 'created');
    const [event] = await events(db, 'partner.supplier_payment_unconfirmed');
    assert.equal(event.body_ko, `Supplier A · ${day} · 200,000\n미납금 현황의 기타에서 결제를 확인해 주세요.`);
    assert.deepEqual(await rows(db, 'select id from notification_private.push_deliveries where notification_id=$1', [event.id]), []);
    await db.exec(`insert into public.ledger_transactions values (902,'confirmed','payment',null,'${day}');
      insert into public.ledger_payable_allocations(payable_id,payment_transaction_id,allocated_amount) values (71,902,150000)`);
    assert.equal((await one(db, 'partner.supplier_payment_unconfirmed', 71)).status, 'observed', 'partly paid is still outstanding');
    await db.exec('insert into public.ledger_payable_allocations(payable_id,payment_transaction_id,allocated_amount) values (71,902,50000)');
    assert.equal((await one(db, 'partner.supplier_payment_unconfirmed', 71)).status, 'resolved');
  });
});

test('09-EXPANSION push gates: enqueue, claim and pre-send follow the current work and policy', async () => {
  const db = await setup();
  await db.exec(`insert into public.inventory values (5,'Ice','Đá','bar','bag',10,3,true,true);
    insert into notification_private.push_subscriptions(user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
    values (1,1790000000,repeat('1',43),1,'https://fcm.googleapis.com/fcm/send/work-1','${KEY}','${AUTH}',now()+interval '2 days'),
      (5,1790000000,repeat('5',43),1,'https://fcm.googleapis.com/fcm/send/work-5','${KEY}','${AUTH}',now()+interval '2 days'),
      (6,1790000000,repeat('6',43),1,'https://fcm.googleapis.com/fcm/send/work-6','${KEY}','${AUTH}',now()+interval '2 days');
    insert into notification_private.push_devices(device_hash,issued_ms,generation,nonce,user_id,session_iat)
    select repeat(u::text,43),1000,1,repeat('n',22),u,1790000000 from unnest(array[1,5,6]) u`);
  assert.equal((await policy(db, 'inventory.low_stock', { pushEnabled: true })).status, 'ok');
  await db.exec('update public.inventory set quantity = 3 where id = 5');
  assert.equal((await one(db, 'inventory.low_stock', 5)).status, 'created');
  const [event] = await events(db, 'inventory.low_stock');
  // Owner and the bar leader have devices; the kitchen leader is not a recipient.
  assert.deepEqual((await rows(db, 'select user_id::int from notification_private.push_deliveries where notification_id=$1 order by user_id', [event.id])).map(r => r.user_id),
    [U.owner, U.leaderBar]);
  const claim = await call(db, 'notification_push_claim_v1', event.id, 10, 90);
  assert.equal(claim.items.length, 2);
  assert.equal(claim.items[0].checkDevicePreference, true);
  for (const item of claim.items) {
    assert.deepEqual(await call(db, 'notification_push_device_preference_ready_v1', item.deliveryId, item.claimToken), { send: true });
  }
  // Business resolved between claim and send: the pre-send check refuses.
  await db.exec('update public.inventory set quantity = 8 where id = 5');
  for (const item of claim.items) {
    assert.deepEqual(await call(db, 'notification_work_push_ready_v1', item.deliveryId, item.claimToken), { send: false });
  }
  // Recurrence, then a policy change before the send: claim skips it.
  await one(db, 'inventory.low_stock', 5);
  await db.exec('update public.inventory set quantity = 1 where id = 5');
  assert.equal((await one(db, 'inventory.low_stock', 5)).status, 'created');
  const second = (await events(db, 'inventory.low_stock'))[1];
  await db.exec("update notification_private.push_deliveries set status='pending', next_attempt_at=now() where notification_id=$1", [second.id]).catch(() => {});
  const [{ revision }] = await rows(db, "select revision from notification_private.policies where type_code='inventory.low_stock'");
  assert.equal((await call(db, 'notification_policy_update_v1', U.owner, 'inventory.low_stock', revision,
    { enabled: true, inAppEnabled: true, pushEnabled: true, rules: { groups: [{ roles: ['owner', 'master', 'manager', 'leader'], parts: [] }], userIds: [] } })).status, 'ok');
  const later = await call(db, 'notification_push_claim_v1', second.id, 10, 90);
  assert.equal(later.items.length, 0);
  assert.deepEqual((await rows(db, 'select distinct last_error from notification_private.push_deliveries where notification_id=$1', [second.id])).map(r => r.last_error), ['resolved']);
});

test('09-EXPANSION a failing mark never fails the business write; concurrent sync is busy', async () => {
  const db = await setup();
  await db.exec("insert into public.inventory values (7,'Salt','Muối','kitchen','kg',10,2,true,true)");
  await db.exec('alter table notification_private.work_marks add constraint test_reject check (subject_id < 0) not valid');
  await db.exec('update public.inventory set quantity = 1 where id = 7');
  assert.equal(Number((await rows(db, 'select quantity from public.inventory where id=7'))[0].quantity), 1);
  assert.equal((await rows(db, 'select count(*)::int n from notification_private.work_marks'))[0].n, 0);
  await db.exec('alter table notification_private.work_marks drop constraint test_reject');
  // Without a mark there is no fact time: recorded silently, never notified.
  assert.equal((await policy(db, 'inventory.low_stock')).status, 'ok');
  const result = await one(db, 'inventory.low_stock', 7);
  assert.equal(result.status, 'disabled');
  assert.equal(result.reason, 'no_fact_time');
  // Input guard.
  assert.equal((await call(db, 'notification_work_sync_v1', 'attendance.leave_request_pending', 1)).status, 'invalid_input');
  assert.equal((await call(db, 'notification_work_sync_v1', 'inventory.low_stock', 0)).status, 'invalid_input');
  // Shared gate for write paths.
  assert.equal((await candidates(db, false)).status, 'ok');
  assert.equal((await candidates(db, false)).status, 'throttled');
  assert.equal((await candidates(db, true)).status, 'ok');
});
