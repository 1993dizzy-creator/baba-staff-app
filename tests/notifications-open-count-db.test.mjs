// BABA-NOTIFICATION-09-STATUS: openCount (visible UNRESOLVED notifications) next to the unchanged
// unreadCount, in the summary RPC and in each push claim item. Isolated PGlite (01-A + 01-B + 04A +
// the new migration), synthetic staff, no production credentials.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { baseSql, testTypesSql, U, payload, MIGRATION_FILE, PUSH_MIGRATION_FILE, SCOPE_MIGRATION_FILE } from './helpers/notification-fixture.mjs';

const OPEN_COUNT_MIGRATION = 'supabase/migrations/20261221111135_notification_open_count_badge.sql';
const KEY = 'B' + 'A'.repeat(86);
const AUTH = 'C'.repeat(22);
const IAT = 1_790_000_000;

async function fixture({ applyOpenCount = true } = {}) {
  const db = new PGlite();
  await db.exec(baseSql); await db.exec(readFileSync(MIGRATION_FILE, 'utf8')); await db.exec(testTypesSql);
  await db.exec(readFileSync(PUSH_MIGRATION_FILE, 'utf8')); await db.exec(readFileSync(SCOPE_MIGRATION_FILE, 'utf8'));
  await db.exec("insert into notification_private.type_push_areas (type_code, area_code) values ('system.test_all', 'STORE'), ('sales.test_manager', 'SALES');");
  if (applyOpenCount) await db.exec(readFileSync(OPEN_COUNT_MIGRATION, 'utf8'));
  return db;
}
const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
async function asRole(db, role, sql, args = []) {
  await db.exec(`set role ${role}`);
  try { return (await db.query(sql, args)).rows; } finally { await db.exec('reset role'); }
}
const call = async (db, fn, args) => (await asRole(db, 'service_role',
  `select public.${fn}(${args.map((a, i) => `$${i + 1}${a?.cast ?? ''}`).join(',')}) r`,
  args.map(a => (a?.cast ? a.v : a))))[0].r;
const j = v => ({ v: v === null ? null : JSON.stringify(v), cast: '::jsonb' });
const ts = v => ({ v, cast: '::timestamptz' });
const upsert = (db, type, key) => call(db, 'notification_upsert_v1', [type, key, j(payload())]);
const resolve = (db, evt, type, key) => call(db, 'notification_resolve_v1', [evt.id, type, key, 'business_resolved', j(null)]);
const counts = db => async user => {
  const r = await call(db, 'notification_unread_count_v1', [user]);
  return [r.unreadCount, r.capped, r.openCount, r.openCapped];
};
async function setPolicy(db, type, policy) {
  const [{ revision }] = await rows(db, 'select revision from notification_private.policies where type_code=$1', [type]);
  const r = await call(db, 'notification_policy_update_v1', [U.owner, type, revision, j({ enabled: true, inAppEnabled: true, rules: { groups: [{}] }, ...policy })]);
  assert.equal(r.status, 'ok', JSON.stringify(r));
}
const subscribe = (db, user, n) => {
  const hash = (`u${user}-${n}` + '_'.repeat(43)).slice(0, 43);
  return call(db, 'notification_push_subscribe_v1', [user, IAT, ts(new Date(Date.now() + 30 * 86400000).toISOString()),
    `https://fcm.googleapis.com/fcm/send/device-${user}-${n}:APA91b_test`, KEY, AUTH, 'ko', null,
    hash, 1, (hash.slice(0, 12) + 'n1' + '_'.repeat(22)).slice(0, 22), 1000, 1]);
};

test('openCount: read open counted, unread resolved excluded, resolution lowers it; unreadCount unchanged', async () => {
  const db = await fixture();
  try {
    const type = 'system.test_all';
    await setPolicy(db, type, { rules: { groups: [], userIds: [U.owner, U.master] } });
    const ev = [];
    for (let i = 1; i <= 4; i++) ev.push(await upsert(db, type, `evt:${i}`));
    const c = counts(db);
    assert.deepEqual(await c(U.owner), [4, false, 4, false]);
    // Reading (also the internal read on opening a work screen) never changes the open count.
    assert.equal((await call(db, 'notification_mark_read_v1', [U.owner, ev[0].id])).status, 'ok');
    assert.deepEqual(await c(U.owner), [3, false, 4, false]);
    // A real resolution lowers it; an unread resolved event stays unread but is not open.
    await resolve(db, ev[2], type, 'evt:3'); await resolve(db, ev[3], type, 'evt:4');
    assert.deepEqual(await c(U.owner), [3, false, 2, false], 'read open counted, unread resolved excluded');
    // Read history is per account: the master's reads/unreads are independent, the open count is shared.
    assert.deepEqual(await c(U.master), [4, false, 2, false]);
    await resolve(db, ev[0], type, 'evt:1'); await resolve(db, ev[1], type, 'evt:2');
    assert.deepEqual(await c(U.owner), [3, false, 0, false], '0 open: badge hidden');
    assert.ok((await rows(db, 'select read_at from notification_private.recipients where notification_id=$1 and user_id=$2', [ev[0].id, U.owner]))[0].read_at,
      'read history kept');
  } finally { await db.close(); }
});

test('openCount: same visibility gates as the list (access ceiling, current in-app policy, recipients only) and the 100 cap', async () => {
  const db = await fixture();
  try {
    const c = counts(db);
    await setPolicy(db, 'sales.test_manager', { rules: { groups: [], userIds: [U.owner, U.staffHall] } });
    await upsert(db, 'sales.test_manager', 'sales:1');
    // staff is above no access ceiling for a manager+ type: never a recipient, never counted.
    assert.deepEqual((await c(U.staffHall)).slice(2), [0, false]);
    assert.deepEqual((await c(U.owner)).slice(2), [1, false]);
    assert.deepEqual((await c(U.leaderBar)).slice(2), [0, false], 'not a recipient');
    // In-app display turned off now: hidden from the list, so not counted.
    await setPolicy(db, 'sales.test_manager', { inAppEnabled: false, rules: { groups: [], userIds: [U.owner, U.staffHall] } });
    assert.deepEqual((await c(U.owner)).slice(2), [0, false]);
    const list = await call(db, 'notification_list_v1', [U.owner, 'open', null, 50]);
    assert.equal(list.items.length, 0, 'list and count agree');
    // Cap: 105 open -> 100 + capped (the UI shows 99+).
    await setPolicy(db, 'system.test_all', { rules: { groups: [], userIds: [U.owner] } });
    for (let i = 0; i < 105; i++) await upsert(db, 'system.test_all', `cap:${i}`);
    assert.deepEqual(await c(U.owner), [100, true, 100, true]);
    assert.equal((await call(db, 'notification_unread_count_v1', [999])).status, 'forbidden', 'unknown actor unchanged');
  } finally { await db.close(); }
});

test('push claim: each item carries openCount (one count per staff member per batch); unreadCount and send gates unchanged', async () => {
  const db = await fixture();
  try {
    const type = 'system.test_all';
    await setPolicy(db, type, { pushEnabled: true, rules: { groups: [], userIds: [U.owner] } });
    await subscribe(db, U.owner, 1); await subscribe(db, U.owner, 2);
    const old = await upsert(db, type, 'old:1');
    await call(db, 'notification_mark_read_v1', [U.owner, old.id]);
    const evt = await upsert(db, type, 'evt:1');
    const claimed = await call(db, 'notification_push_claim_v1', [evt.id, 20, 120]);
    assert.equal(claimed.items.length, 2);
    const summary = await call(db, 'notification_unread_count_v1', [U.owner]);
    for (const item of claimed.items) {
      assert.deepEqual(Object.keys(item).sort(), ['attempt', 'auth', 'claimToken', 'deliveryId', 'endpoint', 'lang', 'leaseSeconds',
        'notificationId', 'openCount', 'p256dh', 'severity', 'ttlSeconds', 'typeCode', 'unreadCount'].sort());
      assert.equal(item.openCount, 2, 'the read open event still counts');
      assert.equal(item.unreadCount, 1, 'unreadCount keeps its meaning');
      assert.equal(item.openCount, summary.openCount, 'payload badge = app badge');
    }
    // A resolved event is still skipped by the unchanged gate (never sent).
    const gone = await upsert(db, type, 'gone:1');
    await resolve(db, gone, type, 'gone:1');
    const skipped = await call(db, 'notification_push_claim_v1', [gone.id, 20, 120]);
    assert.deepEqual([skipped.items.length, skipped.skipped], [0, 2]);
  } finally { await db.close(); }
});

test('migration: only additive keys; without it the RPCs answer exactly as before (old/new app compatibility)', async () => {
  const before = await fixture({ applyOpenCount: false });
  const after = await fixture();
  try {
    for (const db of [before, after]) {
      await setPolicy(db, 'system.test_all', { rules: { groups: [], userIds: [U.owner] } });
      await upsert(db, 'system.test_all', 'k:1');
    }
    const a = await call(before, 'notification_unread_count_v1', [U.owner]);
    const b = await call(after, 'notification_unread_count_v1', [U.owner]);
    assert.deepEqual(a, { status: 'ok', unreadCount: 1, capped: false }, 'not applied: no openCount (the app shows no number)');
    assert.deepEqual(b, { ...a, openCount: 1, openCapped: false }, 'applied: old keys identical, openCount added');
    const idx = await rows(after, "select indexdef from pg_indexes where indexname='notifications_open_id_idx'");
    assert.match(idx[0].indexdef, /WHERE \(status = 'open'::text\)/);
    // Privileges unchanged (CREATE OR REPLACE keeps grants): still service_role only.
    for (const role of ['anon', 'authenticated']) {
      await assert.rejects(asRole(after, role, 'select public.notification_unread_count_v1(1)'), /permission denied/);
      await assert.rejects(asRole(after, role, 'select public.notification_push_claim_v1(null,1,60)'), /permission denied/);
    }
  } finally { await before.close(); await after.close(); }
});
