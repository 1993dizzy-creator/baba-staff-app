// BABA-NOTIFICATION-02A: open-occurrence lookup migration on an isolated PGlite database
// (01-A + 01-B + 02-A migrations, synthetic staff, no production credentials). Covers privileges,
// input checks, open-only reads (no writes), resolve/recurrence ids, policy OFF and the recipient
// rules + role ceiling of the existing inventory.pos_deduction_pending type.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { baseSql, U, MIGRATION_FILE, PUSH_MIGRATION_FILE, LOOKUP_MIGRATION_FILE } from './helpers/notification-fixture.mjs';
const TYPE = 'inventory.pos_deduction_pending';

async function fixture() {
  const db = new PGlite();
  await db.exec(baseSql);
  for (const file of [MIGRATION_FILE, PUSH_MIGRATION_FILE, LOOKUP_MIGRATION_FILE]) await db.exec(readFileSync(file, 'utf8'));
  return db;
}
const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
async function asRole(db, role, sql, args = []) {
  await db.exec(`set role ${role}`);
  try { return (await db.query(sql, args)).rows; } finally { await db.exec('reset role'); }
}
const lookup = async (db, keys, type = TYPE) => (await asRole(db, 'service_role',
  'select public.notification_open_occurrences_v1($1, $2::text[]) r', [type, keys]))[0].r;
const upsert = async (db, key, extra = {}) => (await asRole(db, 'service_role',
  'select public.notification_upsert_v1($1, $2, $3::jsonb) r',
  [TYPE, key, JSON.stringify({ titleKo: '재고 부족', titleVi: 'Thiếu hàng', bodyKo: 'b', bodyVi: 'b', href: '/admin/sales/receipts?receiptId=1', ...extra })]))[0].r;
const resolve = async (db, id, key) => (await asRole(db, 'service_role',
  'select public.notification_resolve_v1($1, $2, $3, $4, $5::jsonb) r', [id, TYPE, key, 'deduction_applied', '{"receiptId":1}']))[0].r;
const enable = (db, rules = { groups: [{ roles: [], parts: [] }], userIds: [] }) =>
  db.query(`update notification_private.policies set enabled = true, push_enabled = true, rules = $1::jsonb where type_code = $2`,
    [JSON.stringify(rules), TYPE]);

test('lookup: service_role only, no API role can call it', async () => {
  const db = await fixture();
  for (const role of ['anon', 'authenticated']) {
    await assert.rejects(asRole(db, role, `select public.notification_open_occurrences_v1('${TYPE}', array['receipt:1:stock'])`), /permission denied/);
  }
  assert.deepEqual(await lookup(db, ['receipt:1:stock']), { status: 'ok', items: [] });
  const [{ definer }] = await rows(db, `select prosecdef definer from pg_proc where proname = 'notification_open_occurrences_v1'`);
  assert.equal(definer, true);
});

test('lookup: input is validated (null, bad key, more than 200 keys)', async () => {
  const db = await fixture();
  assert.equal((await lookup(db, null)).status, 'invalid_input');
  assert.equal((await lookup(db, ['ok:1', 'bad key'])).status, 'invalid_input');
  assert.equal((await lookup(db, [null])).status, 'invalid_input');
  assert.equal((await lookup(db, Array.from({ length: 201 }, (_, i) => `receipt:${i}:stock`))).status, 'invalid_input');
  assert.equal((await lookup(db, Array.from({ length: 200 }, (_, i) => `receipt:${i}:stock`))).status, 'ok');
  assert.deepEqual(await lookup(db, []), { status: 'ok', items: [] });
});

test('policy OFF (migration default): no event is created, lookup stays empty', async () => {
  const db = await fixture();
  const [{ enabled }] = await rows(db, `select enabled from notification_private.policies where type_code = $1`, [TYPE]);
  assert.equal(enabled, false, 'the 01-A seed keeps the type disabled');
  assert.deepEqual(await upsert(db, 'receipt:1:stock'), { status: 'disabled' });
  assert.deepEqual(await rows(db, 'select id from notification_private.notifications'), []);
  assert.deepEqual((await lookup(db, ['receipt:1:stock'])).items, []);
});

test('lookup returns only OPEN occurrences, writes nothing, and follows resolve + recurrence', async () => {
  const db = await fixture();
  await enable(db);
  const first = await upsert(db, 'receipt:1:stock');
  const other = await upsert(db, 'receipt:2:stock');
  assert.equal(first.status, 'created'); assert.equal(other.status, 'created');
  const before = await rows(db, 'select id, observation_count, last_observed_at, status from notification_private.notifications order by id');
  const found = await lookup(db, ['receipt:1:stock', 'receipt:3:stock', 'receipt:1:stock']);
  assert.equal(found.status, 'ok');
  assert.deepEqual(found.items.map(i => [i.id, i.dedupeKey]), [[first.id, 'receipt:1:stock']]);
  assert.ok(!Number.isNaN(Date.parse(found.items[0].firstObservedAt)));
  assert.deepEqual(await rows(db, 'select id, observation_count, last_observed_at, status from notification_private.notifications order by id'), before, 'read-only');
  // other type with the same key is not returned
  assert.deepEqual((await lookup(db, ['receipt:1:stock'], 'attendance.leave_request_pending')).items, []);

  assert.equal((await resolve(db, first.id, 'receipt:1:stock')).status, 'resolved');
  assert.deepEqual((await lookup(db, ['receipt:1:stock'])).items, []);
  const again = await upsert(db, 'receipt:1:stock');
  assert.equal(again.status, 'created'); assert.ok(again.id > first.id, 'recurrence = new occurrence');
  const recurred = (await lookup(db, ['receipt:1:stock'])).items;
  assert.deepEqual(recurred.map(i => i.id), [again.id]);
  // a delayed resolve of the earlier occurrence never closes the recurrence
  assert.equal((await resolve(db, first.id, 'receipt:1:stock')).status, 'already_resolved');
  assert.deepEqual((await lookup(db, ['receipt:1:stock'])).items.map(i => i.id), [again.id]);
});

test('read state is independent: marking read keeps the event open in the lookup', async () => {
  const db = await fixture();
  await enable(db);
  const created = await upsert(db, 'receipt:9:stock');
  const read = (await asRole(db, 'service_role', 'select public.notification_mark_read_v1($1, $2) r', [U.owner, created.id]))[0].r;
  assert.equal(read.status, 'ok');
  assert.deepEqual((await lookup(db, ['receipt:9:stock'])).items.map(i => i.id), [created.id]);
});

test('recipients: rank/part/person rules within the owner/master/manager/leader ceiling, inactive blocked', async () => {
  const db = await fixture();
  // leaders of the bar part + one explicit staff member (staff is above no ceiling -> still excluded)
  await enable(db, { groups: [{ roles: ['owner', 'master'], parts: [] }, { roles: ['leader'], parts: ['bar'] }], userIds: [U.managerHall, U.staffBar] });
  const created = await upsert(db, 'receipt:5:stock');
  const users = (await rows(db, 'select user_id from notification_private.recipients where notification_id = $1 order by user_id', [created.id]))
    .map(r => Number(r.user_id));
  assert.deepEqual(users, [U.owner, U.master, U.masterNull, U.managerHall, U.leaderBar]);
  // inactive / no-login accounts never become recipients even when every active member is allowed
  const db2 = await fixture();
  await enable(db2);
  const all = await upsert(db2, 'receipt:6:stock');
  const users2 = (await rows(db2, 'select user_id from notification_private.recipients where notification_id = $1 order by user_id', [all.id])).map(r => Number(r.user_id));
  assert.ok(!users2.includes(U.staffKitchenInactive) && !users2.includes(U.staffHallNoLogin));
  assert.ok(users2.every(id => ![U.staffBar, U.staffHall, U.staffNullPart].includes(id)), 'staff are above the ceiling');
});

// ---------------------------------------------------------------------------------------------
// 02-A-FINAL: recovery marker column + notification_occurrence_state_v1
// ---------------------------------------------------------------------------------------------
import { RECOVERY_MIGRATION_FILE, posReceiptsSql } from './helpers/notification-fixture.mjs';

async function recoveryFixture() {
  const db = await fixture();
  await db.exec(posReceiptsSql);
  await db.exec(readFileSync(RECOVERY_MIGRATION_FILE, 'utf8'));
  return db;
}
const state = async (db, items, exclude = [], limit = 0, type = TYPE) => (await asRole(db, 'service_role',
  'select public.notification_occurrence_state_v1($1, $2::jsonb, $3::text[], $4) r', [type, JSON.stringify(items), exclude, limit]))[0].r;
const audit = (db, enabledBefore, enabledAfter, at) => db.query(
  `insert into notification_private.policy_audit (type_code, revision, before_policy, after_policy, actor_user_id, changed_at)
   values ($1, 2, jsonb_build_object('enabled', $2::boolean), jsonb_build_object('enabled', $3::boolean), 1, $4::timestamptz)`,
  [TYPE, enabledBefore, enabledAfter, at]);
const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();

test('recovery migration: nullable marker column without default or index; state RPC is service_role only', async () => {
  const db = await recoveryFixture();
  const [col] = await rows(db, `select is_nullable, column_default, data_type from information_schema.columns
    where table_name = 'pos_sales_receipts' and column_name = 'inventory_deduction_shortage_detected_at'`);
  assert.deepEqual(col, { is_nullable: 'YES', column_default: null, data_type: 'timestamp with time zone' });
  assert.deepEqual(await rows(db, `select indexname from pg_indexes where tablename = 'pos_sales_receipts' and indexdef like '%shortage%'`), []);
  for (const role of ['anon', 'authenticated']) {
    await assert.rejects(asRole(db, role, `select public.notification_occurrence_state_v1('${TYPE}', '[]'::jsonb, array[]::text[], 0)`), /permission denied/);
  }
  await assert.rejects(asRole(db, 'service_role', `select notification_private.policy_enabled_throughout('${TYPE}', now(), now())`), /permission denied/);
  assert.deepEqual(await state(db, []), { status: 'ok', items: [], sweep: [] });
});

test('state RPC: input validation', async () => {
  const db = await recoveryFixture();
  assert.equal((await state(db, [{ key: 'bad key' }])).status, 'invalid_input');
  assert.equal((await state(db, [{ key: 'receipt:1:stock', since: 'not-a-time' }])).status, 'invalid_input');
  assert.equal((await state(db, [{ key: 'receipt:1:stock', since: 5 }])).status, 'invalid_input');
  assert.equal((await state(db, [], ['bad key'])).status, 'invalid_input');
  assert.equal((await state(db, [], [], 101)).status, 'invalid_input');
  assert.equal((await state(db, Array.from({ length: 201 }, (_, i) => ({ key: `receipt:${i}:stock` })))).status, 'invalid_input');
  assert.equal((await state(db, [], [], 0, 'unknown.type')).status, 'invalid_input');
});

test('state RPC: open / newest occurrence per key, read-only', async () => {
  const db = await recoveryFixture();
  await enable(db);
  const a = await upsert(db, 'receipt:1:stock');
  await resolve(db, a.id, 'receipt:1:stock');
  const b = await upsert(db, 'receipt:2:stock');
  const before = await rows(db, 'select * from notification_private.notifications order by id');
  const r = await state(db, [{ key: 'receipt:1:stock', since: null }, { key: 'receipt:2:stock' }, { key: 'receipt:3:stock', since: null }]);
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.items.map(i => [i.key, i.openId, i.latestFirstObservedAt !== null, i.enabledAtSince]), [
    ['receipt:1:stock', null, true, null], ['receipt:2:stock', b.id, true, null], ['receipt:3:stock', null, false, null]]);
  assert.deepEqual(await rows(db, 'select * from notification_private.notifications order by id'), before);
});

test('state RPC: policy enabled throughout the margin window around the detection (audit history)', async () => {
  // no audit at all: the current row decides
  const db = await recoveryFixture();
  assert.equal((await state(db, [{ key: 'receipt:1:stock', since: ago(30) }])).items[0].enabledAtSince, false, 'seed OFF');
  await enable(db);
  assert.equal((await state(db, [{ key: 'receipt:1:stock', since: ago(30) }])).items[0].enabledAtSince, true);

  // OFF until 60 min ago, ON since then
  const db2 = await recoveryFixture();
  await enable(db2); await audit(db2, false, true, ago(60));
  const at = async since => (await state(db2, [{ key: 'receipt:1:stock', since }])).items[0].enabledAtSince;
  assert.equal(await at(ago(90)), false, 'detected while OFF -> never sent later');
  assert.equal(await at(ago(61)), false, 'inside the margin of the ON switch -> conservative');
  assert.equal(await at(ago(30)), true);
  // switched OFF 10 min ago: detections before stay eligible, detections after do not
  await audit(db2, true, false, ago(10));
  await db2.query(`update notification_private.policies set enabled = false where type_code = $1`, [TYPE]);
  assert.equal(await at(ago(30)), true);
  assert.equal(await at(ago(11)), false, 'OFF switch inside the margin');
  assert.equal(await at(ago(5)), false);
});

test('state RPC: sweep returns open occurrences outside the run, bounded', async () => {
  const db = await recoveryFixture();
  await enable(db);
  const ids = [];
  for (let i = 1; i <= 6; i++) ids.push((await upsert(db, `receipt:${i}:stock`)).id);
  await resolve(db, ids[5], 'receipt:6:stock');
  const r = await state(db, [{ key: 'receipt:1:stock' }], ['receipt:2:stock'], 10);
  assert.deepEqual(r.sweep.map(s => s.key).sort(), ['receipt:3:stock', 'receipt:4:stock', 'receipt:5:stock']);
  assert.equal((await state(db, [], [], 2)).sweep.length, 2);
  assert.equal((await state(db, [], [], 0)).sweep.length, 0);
});

// ---------------------------------------------------------------------------------------------
// 02-A-FINAL-2: notification_occurrence_state_v2 (replaces v1; open lookup only, policy since detection)
// ---------------------------------------------------------------------------------------------
import { STATE_V2_MIGRATION_FILE } from './helpers/notification-fixture.mjs';

async function v2Fixture() {
  const db = await recoveryFixture();
  await db.exec(readFileSync(STATE_V2_MIGRATION_FILE, 'utf8'));
  return db;
}
const state2 = async (db, items, exclude = [], limit = 0, type = TYPE) => (await asRole(db, 'service_role',
  'select public.notification_occurrence_state_v2($1, $2::jsonb, $3::text[], $4) r', [type, JSON.stringify(items), exclude, limit]))[0].r;

test('v2 migration: service_role only, v1 dropped, the two earlier migrations stay untouched in history', async () => {
  const db = await v2Fixture();
  for (const role of ['anon', 'authenticated']) {
    await assert.rejects(asRole(db, role, `select public.notification_occurrence_state_v2('${TYPE}', '[]'::jsonb, array[]::text[], 0)`), /permission denied/);
  }
  assert.deepEqual(await rows(db, `select proname from pg_proc where proname like 'notification_occurrence_state_v%' order by 1`), [{ proname: 'notification_occurrence_state_v2' }]);
  const [{ definer }] = await rows(db, `select prosecdef definer from pg_proc where proname = 'notification_occurrence_state_v2'`);
  assert.equal(definer, true);
  assert.deepEqual(await state2(db, []), { status: 'ok', items: [], sweep: [] });
  // input validation is the v1 contract
  assert.equal((await state2(db, [{ key: 'bad key' }])).status, 'invalid_input');
  assert.equal((await state2(db, [{ key: 'receipt:1:stock', since: 'not-a-time' }])).status, 'invalid_input');
  assert.equal((await state2(db, [], [], 101)).status, 'invalid_input');
  assert.equal((await state2(db, Array.from({ length: 201 }, (_, i) => ({ key: `receipt:${i}:stock` })))).status, 'invalid_input');
  assert.equal((await state2(db, [], [], 0, 'unknown.type')).status, 'invalid_input');
});

test('v2: open occurrence only (no history field), read-only, recurrence visible as a new open id', async () => {
  const db = await v2Fixture();
  await enable(db);
  const a = await upsert(db, 'receipt:1:stock');
  await resolve(db, a.id, 'receipt:1:stock');
  const b = await upsert(db, 'receipt:2:stock');
  const before = await rows(db, 'select * from notification_private.notifications order by id');
  const r = await state2(db, [{ key: 'receipt:1:stock', since: null }, { key: 'receipt:2:stock' }, { key: 'receipt:3:stock', since: null }]);
  assert.deepEqual(r.items.map(i => Object.keys(i).sort()), Array(3).fill(['enabledSinceDetection', 'key', 'openFirstObservedAt', 'openId']));
  assert.deepEqual(r.items.map(i => [i.key, i.openId, i.enabledSinceDetection]), [
    ['receipt:1:stock', null, null], ['receipt:2:stock', b.id, null], ['receipt:3:stock', null, null]]);
  assert.deepEqual(await rows(db, 'select * from notification_private.notifications order by id'), before, 'read-only');
  // recurrence seconds after the resolution: a new open occurrence, reported as such
  const again = await upsert(db, 'receipt:1:stock');
  assert.equal((await state2(db, [{ key: 'receipt:1:stock' }])).items[0].openId, again.id);
});

test('v2: policy enabled from the detection up to now (an OFF period after the detection blocks a late send)', async () => {
  const db = await v2Fixture();
  assert.equal((await state2(db, [{ key: 'receipt:1:stock', since: ago(30) }])).items[0].enabledSinceDetection, false, 'seed OFF');
  await enable(db);
  assert.equal((await state2(db, [{ key: 'receipt:1:stock', since: ago(30) }])).items[0].enabledSinceDetection, true);
  // OFF 20 min ago, ON 10 min ago
  await audit(db, true, false, ago(20)); await audit(db, false, true, ago(10));
  const at = async since => (await state2(db, [{ key: 'receipt:1:stock', since }])).items[0].enabledSinceDetection;
  assert.equal(await at(ago(30)), false, 'held through the OFF period -> never sent later');
  assert.equal(await at(ago(15)), false, 'detected while OFF');
  assert.equal(await at(ago(11)), false, 'inside the margin of the ON switch');
  assert.equal(await at(ago(5)), true, 'detected after it was back ON');
  // app clock slightly ahead of the DB: still answered over the margin window
  assert.equal(await at(new Date(Date.now() + 60000).toISOString()), true);
});

test('v2: sweep returns open occurrences outside the run, bounded', async () => {
  const db = await v2Fixture();
  await enable(db);
  const ids = [];
  for (let i = 1; i <= 6; i++) ids.push((await upsert(db, `receipt:${i}:stock`)).id);
  await resolve(db, ids[5], 'receipt:6:stock');
  const r = await state2(db, [{ key: 'receipt:1:stock' }], ['receipt:2:stock'], 10);
  assert.deepEqual(r.sweep.map(s => s.key).sort(), ['receipt:3:stock', 'receipt:4:stock', 'receipt:5:stock']);
  assert.equal((await state2(db, [], [], 2)).sweep.length, 2);
});

test('execution plan: v1 newest-occurrence lookup scans the history per key; v2 uses the open-event index only', async () => {
  const db = await v2Fixture();
  // synthetic history: 30,000 resolved occurrences of several types + 50 open shortage events
  await db.exec(`
    insert into notification_private.notifications (type_code, domain, dedupe_key, severity, title_ko, title_vi, status,
      resolved_at, resolution_reason, policy_revision)
    select case when g % 3 = 0 then '${TYPE}' else (select code from notification_private.types where code <> '${TYPE}' order by code limit 1) end,
      'inventory', 'receipt:' || g || ':stock', 'warning', 't', 't', 'resolved', now(), 'deduction_applied', 1
    from generate_series(1, 30000) g;
    insert into notification_private.notifications (type_code, domain, dedupe_key, severity, title_ko, title_vi, policy_revision)
    select '${TYPE}', 'inventory', 'receipt:' || (100000 + g) || ':stock', 'warning', 't', 't', 1 from generate_series(1, 50) g;
    analyze notification_private.notifications;`);
  const key = 'receipt:999999:stock'; // a receipt without any history (the common "cleared" key)
  const plan = async sql => (await rows(db, `explain (analyze, costs off, timing off, summary off) ${sql}`)).map(r => r['QUERY PLAN']).join('\n');
  const latest = await plan(`select n.first_observed_at from notification_private.notifications n
    where n.type_code = '${TYPE}' and n.dedupe_key = '${key}' order by n.id desc limit 1`);
  const open = await plan(`select n.id, n.first_observed_at from notification_private.notifications n
    where n.type_code = '${TYPE}' and n.dedupe_key = '${key}' and n.status = 'open'`);
  const sweep = await plan(`select n.id from notification_private.notifications n
    where n.type_code = '${TYPE}' and n.status = 'open' order by random() limit 30`);
  const removed = Number(latest.match(/Rows Removed by Filter: (\d+)/)?.[1] ?? 0);
  console.log(`[02A_FINAL2_PLAN] v1-latest-per-key:\n${latest}\n[02A_FINAL2_PLAN] v2-open-per-key:\n${open}\n[02A_FINAL2_PLAN] sweep:\n${sweep}`);
  assert.ok(removed >= 30000, `v1 newest lookup reads the whole history for a key without events (${removed} rows filtered)`);
  assert.match(open, /Index (Only )?Scan using notifications_open_event_unique/);
  assert.doesNotMatch(open, /Seq Scan|Rows Removed by Filter/);
  assert.match(sweep, /notifications_open_event_unique/);
  // the v2 function itself, 200 keys, against that history
  const t0 = performance.now();
  const r = await state2(db, Array.from({ length: 200 }, (_, i) => ({ key: `receipt:${900000 + i}:stock`, since: null })), [], 30);
  const ms = performance.now() - t0;
  assert.equal(r.status, 'ok'); assert.equal(r.sweep.length, 30);
  console.log(`[02A_FINAL2_PLAN] v2 200 keys + sweep 30 over ${30050} rows: ${ms.toFixed(1)} ms`);
});
