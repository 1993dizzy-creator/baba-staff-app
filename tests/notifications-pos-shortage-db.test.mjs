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
