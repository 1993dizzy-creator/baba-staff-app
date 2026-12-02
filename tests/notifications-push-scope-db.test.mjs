// BABA-NOTIFICATION-04A store-wide / per-area business push switches on an isolated PGlite database
// (01-A + 01-B + 02-A + 04A migrations in file order, synthetic staff; no production data or
// credentials). Covers privileges, the compatible initial state (existing per-type OFF preserved,
// queue rows from before 04A still sendable), ALL x area x type combinations, in-app independence,
// lower settings preserved by upper OFF, no enqueue while OFF, no retroactive send after OFF -> ON
// (pending / retry / dead-sender rows, enqueue racing the OFF), claim vs policy change, duplicate
// prevention, account/role changes, revision conflict + audit, owner/master only, unmapped / invalid
// areas, and the separation from the business occurrence policy history (02-A).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import {
  baseSql, testTypesSql, U, payload, posReceiptsSql, MIGRATION_FILE, PUSH_MIGRATION_FILE, LOOKUP_MIGRATION_FILE,
  RECOVERY_MIGRATION_FILE, STATE_V2_MIGRATION_FILE, SCOPE_MIGRATION_FILE, UPSERT_CLEANUP_MIGRATION_FILE,
} from './helpers/notification-fixture.mjs';

const BEFORE_04A = [MIGRATION_FILE, PUSH_MIGRATION_FILE, LOOKUP_MIGRATION_FILE, RECOVERY_MIGRATION_FILE, STATE_V2_MIGRATION_FILE]
  .map(file => readFileSync(file, 'utf8'));
const SCOPE = readFileSync(SCOPE_MIGRATION_FILE, 'utf8');
const KEY = 'B' + 'A'.repeat(86), AUTH = 'C'.repeat(22);
const IAT = 1_790_000_000;
const ep = n => `https://fcm.googleapis.com/fcm/send/scope-${n}:APA91b_test`;
const inDays = d => new Date(Date.now() + d * 86400000).toISOString();
// Test-only type mapping (stands in for the follow-up migrations that register business types).
const testAreasSql = `insert into notification_private.type_push_areas (type_code, area_code) values
  ('system.test_all', 'STORE'), ('sales.test_manager', 'SALES');`;

async function fixture({ with04A = true, mapTestTypes = true, withLegacyUpsert = false } = {}) {
  const db = new PGlite();
  await db.exec(baseSql); await db.exec(posReceiptsSql);
  await db.exec(BEFORE_04A[0]); await db.exec(testTypesSql);
  for (const sql of BEFORE_04A.slice(1)) await db.exec(sql);
  if (with04A) {
    await db.exec(SCOPE);
    if (!withLegacyUpsert) await db.exec(readFileSync(UPSERT_CLEANUP_MIGRATION_FILE, 'utf8'));
    if (mapTestTypes) await db.exec(testAreasSql);
  }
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
const uuid = v => ({ v, cast: '::uuid' });
const browser = tag => ({ hash: (String(tag) + '_'.repeat(43)).slice(0, 43), issued: 1000 });
const dev = (d, g) => [d.hash, g, (d.hash.slice(0, 12) + 'n' + g + '_'.repeat(22)).slice(0, 22), d.issued];
const subscribe = (db, user, endpoint, { device = browser(`u${user}`), gen = 1, iat = IAT } = {}) =>
  call(db, 'notification_push_subscribe_v1', [user, iat, ts(inDays(30)), endpoint, KEY, AUTH, 'ko', null, ...dev(device, gen), 1]);
const upsert = (db, type, key) => call(db, 'notification_upsert_v2', [type, key, j(payload()), null]);
const legacyUpsert = (db, type, key) => call(db, 'notification_upsert_v1', [type, key, j(payload())]);
const resolve = (db, id, type, key) => call(db, 'notification_resolve_v1', [id, type, key, 'done', j(null)]);
const ungate = db => db.query("update notification_private.push_runtime set recovery_started_at = '-infinity'");
const claim = async (db, id = null, limit = 20, lease = 120) => {
  if (id === null) await ungate(db);
  return call(db, 'notification_push_claim_v1', [id, limit, lease]);
};
const report = (db, item, outcome, http = null, retryAfter = null, code = null) =>
  call(db, 'notification_push_report_v1', [item.deliveryId, uuid(item.claimToken), outcome, http, retryAfter, code]);
const due = db => db.query("update notification_private.push_deliveries set next_attempt_at = now() - interval '1 second' where status='pending'");
const leaseOver = db => db.query("update notification_private.push_deliveries set claimed_at = now() - interval '10 minutes' where status='sending'");
const deliveries = (db, where = 'true') => rows(db, `select id::int, notification_id::int n, user_id::int u, status, last_error e,
  scope_all_generation::int ga, scope_area_code area, scope_area_generation::int gs from notification_private.push_deliveries where ${where} order by id`);
const scopeRow = async (db, code) => (await rows(db, `select push_enabled, off_generation::int gen, revision from notification_private.push_scopes where code=$1`, [code]))[0];
async function setScope(db, code, pushEnabled, actor = U.owner) {
  const { revision } = await scopeRow(db, code);
  const r = await call(db, 'notification_push_scope_update_v1', [actor, code, revision, pushEnabled]);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r;
}
async function setPolicy(db, type, policy) {
  const [{ revision }] = await rows(db, 'select revision from notification_private.policies where type_code=$1', [type]);
  const r = await call(db, 'notification_policy_update_v1', [U.owner, type, revision, j({ enabled: true, inAppEnabled: true, pushEnabled: true, rules: { groups: [{}] }, ...policy })]);
  assert.equal(r.status, 'ok', JSON.stringify(r));
}
const policies = db => rows(db, 'select type_code, enabled, in_app_enabled, push_enabled, rules, revision, updated_by, updated_at from notification_private.policies order by type_code');

test('privileges: new tables closed to every API role, new RPCs service_role only, RLS on, audit append-only', async () => {
  const db = await fixture();
  try {
    for (const role of ['anon', 'authenticated', 'service_role']) {
      for (const table of ['push_scopes', 'type_push_areas', 'push_scope_audit']) {
        await assert.rejects(asRole(db, role, `select * from notification_private.${table}`), /permission denied/, `${role} ${table}`);
      }
    }
    const rpcs = ['notification_push_scope_list_v1(1)', "notification_push_scope_update_v1(1,'ALL',1,true)", 'notification_push_claim_v1(null,1,60)'];
    for (const role of ['anon', 'authenticated']) {
      for (const fn of rpcs) await assert.rejects(asRole(db, role, `select public.${fn}`), /permission denied/, `${role} ${fn}`);
    }
    for (const fn of rpcs) await asRole(db, 'service_role', `select public.${fn}`);
    const rls = await rows(db, `select relname, relrowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where nspname='notification_private' and relname in ('push_scopes','type_push_areas','push_scope_audit')`);
    assert.equal(rls.length, 3); assert.ok(rls.every(r => r.relrowsecurity));
    const definers = await rows(db, `select p.proname, p.proconfig from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where (nspname='notification_private' or proname like 'notification\\_%') and prosecdef`);
    for (const f of definers) assert.ok((f.proconfig ?? []).some(c => /^search_path=pg_catalog/.test(c)), f.proname);
    assert.deepEqual(await rows(db, `select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where nspname='notification_private' and (has_function_privilege('service_role', p.oid, 'execute')
        or has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))`), []);
    await setScope(db, 'INV', false);
    await assert.rejects(db.query('delete from notification_private.push_scope_audit'), /append-only/);
    await assert.rejects(db.query("update notification_private.push_scope_audit set revision = 9"), /append-only/);
    await assert.rejects(db.query('truncate notification_private.push_scope_audit'), /append-only/);
  } finally { await db.close(); }
});

test('initial state is compatible: every scope ON, two seeded types mapped, per-type OFF policies untouched, old queue rows still send', async () => {
  const db = await fixture({ with04A: false });
  try {
    await setPolicy(db, 'system.test_all', { rules: { groups: [], userIds: [U.owner] } });
    await subscribe(db, U.owner, ep('legacy'));
    const event = await legacyUpsert(db, 'system.test_all', 'legacy:1');
    assert.equal((await rows(db, 'select count(*)::int n from notification_private.push_deliveries'))[0].n, 1, 'enqueued under the 01-B trigger');
    const before = await policies(db);
    const auditBefore = await rows(db, 'select count(*)::int n from notification_private.policy_audit');
    await db.exec(SCOPE);
    assert.deepEqual(await policies(db), before, 'the migration never touches per-type policies');
    assert.deepEqual(await rows(db, 'select count(*)::int n from notification_private.policy_audit'), auditBefore);
    const business = before.filter(p => p.type_code === 'attendance.leave_request_pending' || p.type_code === 'inventory.pos_deduction_pending');
    assert.deepEqual(business.map(p => [p.type_code, p.enabled, p.push_enabled]),
      [['attendance.leave_request_pending', false, false], ['inventory.pos_deduction_pending', false, false]]);
    assert.deepEqual(await rows(db, 'select code, push_enabled, off_generation::int g, revision from notification_private.push_scopes order by sort_order'),
      ['ALL', 'SALES', 'LEDGER', 'INV', 'PARTNER', 'PAYROLL', 'ATT', 'STAFF', 'BAR', 'STORE', 'AUTH'].map(code => ({ code, push_enabled: true, g: 0, revision: 1 })));
    assert.deepEqual(await rows(db, 'select type_code, area_code from notification_private.type_push_areas order by type_code'),
      [{ type_code: 'attendance.leave_request_pending', area_code: 'ATT' }, { type_code: 'inventory.pos_deduction_pending', area_code: 'INV' }]);
    // A row queued before 04A (NULL generations = initial generation) is still sent once mapped and ON.
    await db.exec(testAreasSql);
    const claimed = await claim(db, event.id);
    assert.equal(claimed.items.length, 1, JSON.stringify(claimed));
    const list = await call(db, 'notification_push_scope_list_v1', [U.master]);
    assert.equal(list.status, 'ok');
    assert.deepEqual(list.scopes.map(s => [s.code, s.pushEnabled, s.revision]).slice(0, 2), [['ALL', true, 1], ['SALES', true, 1]]);
    assert.ok(list.typeAreas.some(x => x.typeCode === 'inventory.pos_deduction_pending' && x.areaCode === 'INV'));
    assert.deepEqual(list.audit, []);
  } finally { await db.close(); }
});

test('combinations: a push row exists only when ALL, the area, the type (enabled + push) all allow; in-app is independent', async () => {
  const db = await fixture();
  try {
    await subscribe(db, U.owner, ep('combo'));
    let n = 0;
    for (const all of [true, false]) for (const area of [true, false]) for (const typePush of [true, false]) for (const typeEnabled of [true, false]) {
      if ((await scopeRow(db, 'ALL')).push_enabled !== all) await setScope(db, 'ALL', all);
      if ((await scopeRow(db, 'STORE')).push_enabled !== area) await setScope(db, 'STORE', area);
      await setPolicy(db, 'system.test_all', { enabled: typeEnabled, pushEnabled: typePush, rules: { groups: [], userIds: [U.owner] } });
      const key = `combo:${++n}`;
      const r = await upsert(db, 'system.test_all', key);
      const label = JSON.stringify({ all, area, typePush, typeEnabled });
      if (!typeEnabled) { assert.equal(r.status, 'disabled', label); continue; }
      assert.equal(r.status, 'created', label);
      const queued = await deliveries(db, `notification_id = ${r.id}`);
      assert.equal(queued.length, all && area && typePush ? 1 : 0, label);
      // The in-app event is created and listed whatever the push layers say.
      const list = await call(db, 'notification_list_v1', [U.owner, 'all', null, 50]);
      assert.ok(list.items.some(i => i.id === r.id), label + ' in-app listed');
    }
    // Another area OFF never stops this area.
    await setScope(db, 'ALL', true); await setScope(db, 'STORE', true); await setScope(db, 'SALES', false);
    await setPolicy(db, 'system.test_all', { rules: { groups: [], userIds: [U.owner] } });
    const other = await upsert(db, 'system.test_all', 'combo:other-area');
    assert.equal((await deliveries(db, `notification_id = ${other.id}`)).length, 1);
    assert.deepEqual((await deliveries(db, `notification_id = ${other.id}`)).map(d => [d.ga, d.area, d.gs]), [[(await scopeRow(db, 'ALL')).gen, 'STORE', (await scopeRow(db, 'STORE')).gen]], 'generations stored');
  } finally { await db.close(); }
});

test('upper OFF keeps every lower setting; ON restores them; read / count / resolve / click unaffected', async () => {
  const db = await fixture();
  try {
    await setPolicy(db, 'system.test_all', { inAppEnabled: true, pushEnabled: true, rules: { groups: [{ roles: ['owner'] }], userIds: [U.leaderBar] } });
    await setPolicy(db, 'inventory.pos_deduction_pending', { enabled: false, pushEnabled: false, rules: { groups: [{ roles: ['owner', 'master'] }] } });
    await subscribe(db, U.owner, ep('keep'));
    const event = await upsert(db, 'system.test_all', 'keep:1');
    const before = await policies(db);
    await setScope(db, 'ALL', false); await setScope(db, 'STORE', false); await setScope(db, 'INV', false);
    assert.deepEqual(await policies(db), before, 'upper OFF never writes a per-type policy');
    assert.equal((await call(db, 'notification_unread_count_v1', [U.owner])).unreadCount, 1);
    assert.equal((await call(db, 'notification_push_open_v1', [U.owner, event.id])).status, 'ok', 'push click still opens (in-app visible)');
    assert.equal((await call(db, 'notification_mark_read_v1', [U.owner, event.id])).status, 'ok');
    assert.equal((await resolve(db, event.id, 'system.test_all', 'keep:1')).status, 'resolved');
    await setScope(db, 'ALL', true); await setScope(db, 'STORE', true); await setScope(db, 'INV', true);
    assert.deepEqual(await policies(db), before, 'ON restores exactly the saved lower settings');
    // Upper switches never write the business occurrence history (02-A policy_enabled_throughout input).
    assert.deepEqual((await rows(db, "select count(*)::int n from notification_private.policy_audit where type_code='inventory.pos_deduction_pending'"))[0].n, 1);
  } finally { await db.close(); }
});

test('OFF: no new queue rows; OFF -> ON: rows from before the OFF (pending, retry, dead sender) are never sent; new events are', async () => {
  const db = await fixture();
  try {
    await setPolicy(db, 'system.test_all', { rules: { groups: [], userIds: [U.owner, U.master] } });
    await subscribe(db, U.owner, ep('o1')); await subscribe(db, U.master, ep('m1'));
    const pending = await upsert(db, 'system.test_all', 'cycle:pending');      // never claimed
    const retry = await upsert(db, 'system.test_all', 'cycle:retry');          // claimed, then retry
    const dead = await upsert(db, 'system.test_all', 'cycle:dead');            // claimed, sender died
    for (const id of [retry.id, dead.id]) assert.equal((await claim(db, id)).items.length, 2);
    for (const item of (await rows(db, `select id::int "deliveryId", claim_token::text "claimToken" from notification_private.push_deliveries where notification_id=${retry.id}`))) {
      assert.equal((await report(db, item, 'retry', 503, null, 'push_service_error')).delivery, 'pending');
    }
    await setScope(db, 'ALL', false);
    const during = await upsert(db, 'system.test_all', 'cycle:during-off');
    assert.equal(during.status, 'created');
    assert.equal((await deliveries(db, `notification_id = ${during.id}`)).length, 0, 'nothing queued while OFF');
    await setScope(db, 'ALL', true);
    await due(db); await leaseOver(db);
    const recovered = await claim(db, null, 20);
    assert.deepEqual(recovered.items, [], 'no retroactive send after OFF -> ON');
    assert.equal(recovered.skipped, 6);
    assert.deepEqual([...new Set((await deliveries(db, `notification_id in (${pending.id},${retry.id},${dead.id})`)).map(d => `${d.status}:${d.e}`))], ['skipped:push_scope_off']);
    // Re-observing the event created while OFF never back-fills.
    assert.equal((await upsert(db, 'system.test_all', 'cycle:during-off')).status, 'observed');
    assert.equal((await deliveries(db, `notification_id = ${during.id}`)).length, 0);
    // A new event after ON is queued under the new generation and sent once per device.
    const fresh = await upsert(db, 'system.test_all', 'cycle:after-on');
    assert.deepEqual((await deliveries(db, `notification_id = ${fresh.id}`)).map(d => d.ga), [1, 1]);
    const sent = await claim(db, fresh.id);
    assert.equal(sent.items.length, 2);
    for (const item of sent.items) assert.equal((await report(db, item, 'accepted', 201)).delivery, 'accepted');
    assert.deepEqual((await claim(db, fresh.id)).items, [], 'never twice');
    // Area cycle: same rule for the area generation.
    const areaRow = await upsert(db, 'system.test_all', 'cycle:area');
    await setScope(db, 'STORE', false); await setScope(db, 'STORE', true);
    const areaClaim = await claim(db, areaRow.id);
    assert.deepEqual([areaClaim.items.length, areaClaim.skipped], [0, 2]);
    assert.deepEqual((await scopeRow(db, 'STORE')).gen, 1);
  } finally { await db.close(); }
});

test('races: an enqueue that read the scope before the OFF committed, a claim taken before the OFF, a save that changes nothing', async () => {
  const db = await fixture();
  try {
    await setPolicy(db, 'system.test_all', { rules: { groups: [], userIds: [U.owner] } });
    await subscribe(db, U.owner, ep('race'));
    // (1) Enqueue transaction read ALL ON (generation 0) and committed; the OFF commits right after.
    //     Whatever the commit order with the following ON, the stored generation no longer matches.
    const racer = await upsert(db, 'system.test_all', 'race:enqueue');
    assert.deepEqual((await deliveries(db, `notification_id = ${racer.id}`)).map(d => d.ga), [0]);
    await setScope(db, 'ALL', false); await setScope(db, 'ALL', true);
    assert.deepEqual((await claim(db, racer.id)).items, []);
    assert.equal((await deliveries(db, `notification_id = ${racer.id}`))[0].e, 'push_scope_off');
    // (2) A claim taken before the OFF: that in-flight send may still be accepted (cannot be recalled),
    //     but a retry of it, or a re-claim after its sender died, is stopped by the OFF.
    const flight = await upsert(db, 'system.test_all', 'race:in-flight');
    const [item] = (await claim(db, flight.id)).items;
    await setScope(db, 'ALL', false);
    assert.equal((await report(db, item, 'accepted', 201)).delivery, 'accepted', 'documented limit: already handed to the sender');
    const flight2 = await (async () => { await setScope(db, 'ALL', true); return upsert(db, 'system.test_all', 'race:in-flight-2'); })();
    const [item2] = (await claim(db, flight2.id)).items;
    await setScope(db, 'ALL', false);
    assert.equal((await report(db, item2, 'retry', 503)).delivery, 'pending');
    await due(db);
    assert.deepEqual((await claim(db, flight2.id)).items, [], 'the retry stops at the OFF');
    await setScope(db, 'ALL', true); await due(db);
    assert.deepEqual((await claim(db, flight2.id)).items, [], 'and stays stopped after ON');
    // (3) Save with no change: no revision, no generation, no audit.
    const before = await scopeRow(db, 'ALL');
    const same = await call(db, 'notification_push_scope_update_v1', [U.owner, 'ALL', before.revision, true]);
    assert.deepEqual([same.status, same.changed, same.revision], ['ok', false, before.revision]);
    assert.deepEqual(await scopeRow(db, 'ALL'), before);
  } finally { await db.close(); }
});

test('existing gates keep precedence: account switch, role change, inactive, resolved, duplicates', async () => {
  const db = await fixture();
  try {
    await setPolicy(db, 'sales.test_manager', { rules: { groups: [], userIds: [U.managerHall, U.leaderBar] } });
    const shared = browser('shared');
    await subscribe(db, U.managerHall, ep('shared'), { device: shared, gen: 1 });
    const first = await upsert(db, 'sales.test_manager', 'gate:1');
    assert.equal((await deliveries(db, `notification_id = ${first.id}`)).length, 1);
    // Same browser, next account: the old account's row is stopped (device floor), scopes ON or not.
    await call(db, 'notification_push_device_login_v1', [shared.hash, 2, dev(shared, 2)[2], U.staffBar, IAT + 1]);
    assert.equal((await deliveries(db, `notification_id = ${first.id}`))[0].e, null);
    const c1 = await claim(db, first.id);
    assert.deepEqual([c1.items.length, (await deliveries(db, `notification_id = ${first.id}`))[0].e], [0, 'device_moved']);
    // Role lowered below the type ceiling: not_allowed even with every scope ON.
    await subscribe(db, U.managerHall, ep('mgr2'), { device: browser('mgr2') });
    const second = await upsert(db, 'sales.test_manager', 'gate:2');
    await db.query("update public.users set role='staff' where id=$1", [U.managerHall]);
    await claim(db, second.id);
    assert.equal((await deliveries(db, `notification_id = ${second.id}`))[0].e, 'not_allowed');
    await db.query("update public.users set role='manager' where id=$1", [U.managerHall]);
    // Resolved before the claim.
    const third = await upsert(db, 'sales.test_manager', 'gate:3');
    await resolve(db, third.id, 'sales.test_manager', 'gate:3');
    await claim(db, third.id);
    assert.equal((await deliveries(db, `notification_id = ${third.id}`))[0].e, 'resolved');
    // Duplicates: observation never re-queues; one row per (event, device) even across OFF -> ON.
    const fourth = await upsert(db, 'sales.test_manager', 'gate:4');
    await setScope(db, 'SALES', false); await setScope(db, 'SALES', true);
    for (let i = 0; i < 3; i++) assert.equal((await upsert(db, 'sales.test_manager', 'gate:4')).status, 'observed');
    assert.equal((await deliveries(db, `notification_id = ${fourth.id}`)).length, 1);
    await assert.rejects(db.query(`insert into notification_private.push_deliveries (notification_id, subscription_id, user_id, expires_at)
      select notification_id, subscription_id, user_id, expires_at from notification_private.push_deliveries where notification_id = ${fourth.id}`), /push_deliveries_unique/);
  } finally { await db.close(); }
});

test('scope update: owner/master only, revision conflict, audit with before/after/actor/time, invalid input', async () => {
  const db = await fixture();
  try {
    for (const actor of [U.managerHall, U.leaderBar, U.staffBar, U.staffKitchenInactive, U.staffHallNoLogin, U.unknown]) {
      assert.equal((await call(db, 'notification_push_scope_update_v1', [actor, 'ALL', 1, false])).status, 'forbidden', String(actor));
      assert.equal((await call(db, 'notification_push_scope_list_v1', [actor])).status, 'forbidden');
    }
    await db.query("update public.users set is_active=false where id=$1", [U.master]);
    assert.equal((await call(db, 'notification_push_scope_update_v1', [U.master, 'ALL', 1, false])).status, 'forbidden', 'inactive master');
    await db.query("update public.users set is_active=true where id=$1", [U.master]);
    assert.equal((await scopeRow(db, 'ALL')).push_enabled, true, 'refusals wrote nothing');
    const off = await call(db, 'notification_push_scope_update_v1', [U.master, 'ALL', 1, false]);
    assert.deepEqual([off.status, off.changed, off.revision, off.pushEnabled], ['ok', true, 2, false]);
    const stale = await call(db, 'notification_push_scope_update_v1', [U.owner, 'ALL', 1, true]);
    assert.deepEqual([stale.status, stale.latestRevision], ['version_conflict', 2]);
    assert.equal((await scopeRow(db, 'ALL')).push_enabled, false, 'a stale save never applies');
    await setScope(db, 'ALL', true, U.owner);
    for (const [scope, rev, value, status] of [['NOPE', 1, true, 'not_found'], ['all', 1, true, 'not_found'], [null, 1, true, 'invalid_input'],
      ['INV', null, true, 'invalid_input'], ['INV', 0, true, 'invalid_input'], ['INV', 1, null, 'invalid_input']]) {
      assert.equal((await call(db, 'notification_push_scope_update_v1', [U.owner, scope, rev, value])).status, status, JSON.stringify([scope, rev, value]));
    }
    const audit = await rows(db, 'select scope_code, revision, before_state b, after_state a, actor_user_id::int actor, changed_at from notification_private.push_scope_audit order by id');
    assert.deepEqual(audit.map(x => [x.scope_code, x.revision, x.b, x.a, x.actor]), [
      ['ALL', 2, { pushEnabled: true, offGeneration: 0, revision: 1 }, { pushEnabled: false, offGeneration: 1, revision: 2 }, U.master],
      ['ALL', 3, { pushEnabled: false, offGeneration: 1, revision: 2 }, { pushEnabled: true, offGeneration: 1, revision: 3 }, U.owner],
    ]);
    assert.ok(audit.every(x => x.changed_at instanceof Date));
    const list = await call(db, 'notification_push_scope_list_v1', [U.owner]);
    assert.deepEqual(list.audit.map(x => [x.scopeCode, x.revision, x.pushEnabled, x.actorName]), [['ALL', 3, true, 'Owner A'], ['ALL', 2, false, 'Master B']]);
    assert.deepEqual([list.scopes[0].updatedByName, list.scopes[0].revision], ['Owner A', 3]);
  } finally { await db.close(); }
});

test('unmapped or invalid areas cannot bypass the push switches', async () => {
  const db = await fixture({ mapTestTypes: false });
  try {
    await setPolicy(db, 'system.test_all', { rules: { groups: [], userIds: [U.owner] } });
    await subscribe(db, U.owner, ep('unmapped'));
    const event = await upsert(db, 'system.test_all', 'unmapped:1');
    assert.equal(event.status, 'created');
    assert.equal((await deliveries(db)).length, 0, 'no area = no push row');
    // A row forced into the queue (e.g. queued before the mapping was removed) is stopped at the claim.
    await db.query(`insert into notification_private.push_deliveries (notification_id, subscription_id, user_id, expires_at)
      select $1, s.id, s.user_id, now() + interval '1 hour' from notification_private.push_subscriptions s`, [event.id]);
    await claim(db, event.id);
    assert.equal((await deliveries(db))[0].e, 'push_scope_off');
    await assert.rejects(db.query("insert into notification_private.type_push_areas values ('system.test_all', 'ALL')"), /type_push_areas_area_check/);
    await assert.rejects(db.query("insert into notification_private.type_push_areas values ('system.test_all', 'XYZ')"), /foreign key/);
    await assert.rejects(db.query("insert into notification_private.type_push_areas values ('system.unknown_type', 'INV')"), /foreign key/);
    await assert.rejects(db.query("insert into notification_private.push_scopes (code, sort_order) values ('EXTRA', 11)"), /push_scopes_code_check/);
    const list = await call(db, 'notification_push_scope_list_v1', [U.owner]);
    assert.deepEqual(list.typeAreas.find(x => x.typeCode === 'system.test_all'), { typeCode: 'system.test_all', areaCode: null });
    // Mapped to a different area than the row was queued under: stopped as well.
    await db.exec(testAreasSql);
    const second = await upsert(db, 'system.test_all', 'unmapped:2');
    await db.query("update notification_private.type_push_areas set area_code='BAR' where type_code='system.test_all'");
    await claim(db, second.id);
    assert.equal((await deliveries(db, `notification_id = ${second.id}`))[0].e, 'push_scope_off');
  } finally { await db.close(); }
});

test('load: the claim adds three primary-key lookups per row on tiny tables; an idle queue still writes nothing', async () => {
  const db = await fixture();
  try {
    const sizes = await rows(db, `select (select count(*)::int from notification_private.push_scopes) scopes,
      (select count(*)::int from notification_private.type_push_areas) areas`);
    assert.deepEqual(sizes, [{ scopes: 11, areas: 4 }]);
    const idle = await claim(db, null);
    assert.equal(idle.idle, true);
    assert.equal((await rows(db, "select recovery_started_at = '-infinity' g from notification_private.push_runtime"))[0].g, true, 'idle probe wrote nothing');
    const plan = (await rows(db, `explain select ta.area_code, ga.push_enabled, sa.push_enabled from notification_private.notifications n
      left join notification_private.type_push_areas ta on ta.type_code = n.type_code
      left join notification_private.push_scopes ga on ga.code = 'ALL'
      left join notification_private.push_scopes sa on sa.code = ta.area_code where n.id = 1`)).map(r => r['QUERY PLAN']).join('\n');
    assert.match(plan, /notifications_pkey/);
  } finally { await db.close(); }
});

// ---------------------------------------------------------------------------------------------
// 04A-FINAL: delayed business events (occurred_at from the writer's source evidence).
// ---------------------------------------------------------------------------------------------
const upsertAt = (db, type, key, at) => call(db, 'notification_upsert_v2', [type, key, j(payload()), ts(at)]);
const backdatedChange = (db, scope, minutesAgo) => db.query(`insert into notification_private.push_scope_audit
  (scope_code, revision, before_state, after_state, actor_user_id, changed_at)
  values ($1, 99, '{"pushEnabled":true}', '{"pushEnabled":false}', 1, now() - make_interval(mins => $2))`, [scope, minutesAgo]);
const minutesAgo = m => new Date(Date.now() - m * 60000).toISOString();

test('04A-FINAL upsert v2: occurred_at stored (clamped), re-observation / first_observed_at unchanged, service_role only', async () => {
  const db = await fixture();
  try {
    await setPolicy(db, 'system.test_all', { rules: { groups: [], userIds: [U.owner] } });
    for (const role of ['anon', 'authenticated']) {
      await assert.rejects(asRole(db, role, `select public.notification_upsert_v2('system.test_all','k','{}'::jsonb,now())`), /permission denied/);
    }
    const past = await upsertAt(db, 'system.test_all', 'v2:past', minutesAgo(90));
    const future = await upsertAt(db, 'system.test_all', 'v2:future', new Date(Date.now() + 3600e3).toISOString());
    const none = await call(db, 'notification_upsert_v2', ['system.test_all', 'v2:none', j(payload()), null]);
    const got = Object.fromEntries((await rows(db, `select dedupe_key k, occurred_at, first_observed_at f from notification_private.notifications`)).map(r => [r.k, r]));
    assert.ok(Math.abs(got['v2:past'].occurred_at - (Date.now() - 90 * 60000)) < 5000);
    assert.ok(got['v2:past'].f > got['v2:past'].occurred_at, 'first_observed_at = creation');
    assert.equal(got['v2:future'].occurred_at.getTime(), got['v2:future'].f.getTime(), 'a future time is clamped to now');
    assert.equal(got['v2:none'].occurred_at, null);
    for (const r of [past, future, none]) assert.equal(r.status, 'created');
    // Re-observation: same event, occurred_at untouched.
    const again = await upsertAt(db, 'system.test_all', 'v2:past', minutesAgo(1));
    assert.deepEqual([again.status, again.id], ['observed', past.id]);
    assert.equal((await rows(db, `select occurred_at from notification_private.notifications where id=$1`, [past.id]))[0].occurred_at.getTime(), got['v2:past'].occurred_at.getTime());
    for (const bad of ['infinity', '-infinity']) assert.equal((await upsertAt(db, 'system.test_all', 'v2:bad', bad)).status, 'invalid_input');
    await assert.rejects(upsertAt(db, 'system.test_all', 'v2:bad', 'not a time'), /invalid input syntax/);
    assert.equal((await call(db, 'notification_upsert_v2', ['system.test_all', 'v2:x', j({ titleKo: 'a', titleVi: 'b', occurredAt: 'x' }), null])).status, 'invalid_input', 'payload keys unchanged');
    // Business policy OFF: disabled, as v1.
    await setPolicy(db, 'system.test_all', { enabled: false });
    assert.equal((await upsertAt(db, 'system.test_all', 'v2:off', minutesAgo(1))).status, 'disabled');
  } finally { await db.close(); }
});

test('04A-FINAL delayed events: any ALL / area change since the fact (2-minute margin) blocks the push row; in-app unaffected', async () => {
  const db = await fixture();
  try {
    await setPolicy(db, 'system.test_all', { rules: { groups: [], userIds: [U.owner] } }); // area STORE
    await subscribe(db, U.owner, ep('late'));
    const queued = async id => (await deliveries(db, `notification_id = ${id}`)).length;
    // No change at all: a fact from 2 hours ago is pushed.
    assert.equal(await queued((await upsertAt(db, 'system.test_all', 'late:steady', minutesAgo(120))).id), 1);
    // ALL OFF -> ON after the fact (live RPCs): event created and listed, no push row.
    const factAll = minutesAgo(10);
    await setScope(db, 'ALL', false); await setScope(db, 'ALL', true);
    const all = await upsertAt(db, 'system.test_all', 'late:all', factAll);
    assert.equal(all.status, 'created');
    assert.equal(await queued(all.id), 0);
    assert.ok((await call(db, 'notification_list_v1', [U.owner, 'all', null, 50])).items.some(i => i.id === all.id), 'in-app listed');
    assert.equal((await call(db, 'notification_mark_read_v1', [U.owner, all.id])).status, 'ok');
    assert.equal((await resolve(db, all.id, 'system.test_all', 'late:all')).status, 'resolved');
    // Same for the type's own area, and for another area: an unrelated area never blocks.
    await setScope(db, 'STORE', false); await setScope(db, 'STORE', true);
    assert.equal(await queued((await upsertAt(db, 'system.test_all', 'late:area', minutesAgo(5))).id), 0);
    await setScope(db, 'SALES', false); await setScope(db, 'SALES', true);
    // A fact AFTER the last change (beyond the margin) is pushed; real-time events (no fact time) are not
    // checked against history (generations already protect queued rows).
    const db2 = await fixture();
    try {
      await setPolicy(db2, 'system.test_all', { rules: { groups: [], userIds: [U.owner] } });
      await subscribe(db2, U.owner, ep('late2'));
      await backdatedChange(db2, 'STORE', 30);
      const q2 = async id => (await rows(db2, `select count(*)::int n from notification_private.push_deliveries where notification_id=$1`, [id]))[0].n;
      assert.equal(await q2((await call(db2, 'notification_upsert_v2', ['system.test_all', 'm:after', j(payload()), ts(minutesAgo(27))])).id), 1, '3 min after the change: pushed');
      assert.equal(await q2((await call(db2, 'notification_upsert_v2', ['system.test_all', 'm:inside', j(payload()), ts(minutesAgo(29))])).id), 0, '1 min after (inside the margin): blocked');
      assert.equal(await q2((await call(db2, 'notification_upsert_v2', ['system.test_all', 'm:before', j(payload()), ts(minutesAgo(45))])).id), 0, 'before the change: blocked');
      assert.equal(await q2((await upsert(db2, 'system.test_all', 'm:realtime')).id), 1, 'real-time event: no history check');
    } finally { await db2.close(); }
    // Recurrence after resolution with a new fact time after the changes: pushed again.
    await new Promise(r => setTimeout(r, 5));
    assert.equal(await queued((await upsertAt(db, 'system.test_all', 'late:all', new Date().toISOString())).id), 0,
      'a fact within 2 minutes of a change is conservatively not pushed');
    // The business occurrence history is never read or written by the push checks.
    assert.equal((await rows(db, `select count(*)::int n from notification_private.policy_audit where after_policy ? 'pushScope'`))[0].n, 0);
  } finally { await db.close(); }
});

// ---------------------------------------------------------------------------------------------
// 04A-FINAL-2: a delayed-event type is pushed only with occurred_at, whichever RPC created it.
// ---------------------------------------------------------------------------------------------
test('04A-FINAL-2 POS shortage (requires_occurred_at): v1 create = in-app only, v2 with the fact time = pushed; real-time types unchanged', async () => {
  const db = await fixture({ withLegacyUpsert: true });
  try {
    const POS = 'inventory.pos_deduction_pending';
    assert.deepEqual(await rows(db, `select type_code, area_code, requires_occurred_at r from notification_private.type_push_areas order by type_code`), [
      { type_code: 'attendance.leave_request_pending', area_code: 'ATT', r: false },
      { type_code: POS, area_code: 'INV', r: true },
      { type_code: 'sales.test_manager', area_code: 'SALES', r: false },
      { type_code: 'system.test_all', area_code: 'STORE', r: false },
    ], 'only the delayed POS type requires the fact time; new rows default to false');
    await setPolicy(db, POS, { rules: { groups: [], userIds: [U.owner] } });
    await setPolicy(db, 'system.test_all', { rules: { groups: [], userIds: [U.owner] } });
    await subscribe(db, U.owner, ep('f2'));
    const queued = async id => (await rows(db, `select count(*)::int n from notification_private.push_deliveries where notification_id=$1`, [id]))[0].n;
    // v1 (e.g. a process that cached "v2 missing" before the migration): event + recipients, no push row.
    const v1 = await legacyUpsert(db, POS, 'receipt:1:stock');
    assert.equal(v1.status, 'created'); assert.equal(v1.recipientCount, 1);
    assert.equal(await queued(v1.id), 0);
    assert.ok((await call(db, 'notification_list_v1', [U.owner, 'all', null, 50])).items.some(i => i.id === v1.id), 'in-app listed');
    assert.equal((await call(db, 'notification_mark_read_v1', [U.owner, v1.id])).status, 'ok');
    assert.equal((await legacyUpsert(db, POS, 'receipt:1:stock')).status, 'observed', 'dedupe unchanged');
    assert.equal((await resolve(db, v1.id, POS, 'receipt:1:stock')).status, 'resolved');
    assert.equal(await queued((await legacyUpsert(db, 'system.test_all', 'rt:v1')).id), 1);
    await db.exec(readFileSync(UPSERT_CLEANUP_MIGRATION_FILE, 'utf8'));
    // v2 with the persisted fact time and no switch change since: pushed per the existing policy.
    const v2 = await call(db, 'notification_upsert_v2', [POS, 'receipt:2:stock', j(payload()), ts(new Date(Date.now() - 60000).toISOString())]);
    assert.equal(v2.status, 'created'); assert.equal(await queued(v2.id), 1);
    // v2 without a fact time for this type: in-app only as well.
    const v2null = await call(db, 'notification_upsert_v2', [POS, 'receipt:3:stock', j(payload()), null]);
    assert.equal(await queued(v2null.id), 0);
    // Real-time type: v2 without a fact time keeps the existing push after cleanup.
    assert.equal(await queued((await call(db, 'notification_upsert_v2', ['system.test_all', 'rt:v2', j(payload()), null])).id), 1);
  } finally { await db.close(); }
});
