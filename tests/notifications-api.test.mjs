// Notification API routes over a signed server session, with RPCs executed on PGlite (real
// migration). Covers auth (logged out / inactive / role), cross-user and id tampering, body
// validation, owner/master settings, DB-not-installed and DB-failure behavior, cache headers,
// and the absence of any browser route that creates or resolves notifications.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { loadTs, authHarness, nextMock } from './helpers/sales-auth-harness.mjs';
import { baseSql, currentNotificationMigration, openCountMigration, testTypesSql, U, payload } from './helpers/notification-fixture.mjs';
import { LEDGER, MANAGER, MASTER, OWNER, POS, manualCheckFixture } from './helpers/manual-check-fixture.mjs';
import * as types from '../lib/notifications/types.ts';
import * as permissions from '../lib/bar/permissions.ts';
import { BAR_LEADER, BAR_STAFF, HALL_LEADER, keepingCheckFixture } from './helpers/keeping-check-fixture.mjs';
import * as rules from '../lib/notifications/rules.ts';

const ORDER = {
  notification_unread_count_v1: ['p_actor_user_id'],
  notification_list_v1: ['p_actor_user_id', 'p_filter', 'p_before_id', 'p_limit'],
  notification_mark_read_v1: ['p_actor_user_id', 'p_notification_id'],
  notification_mark_all_read_v1: ['p_actor_user_id', 'p_up_to_id'],
  notification_policy_list_v1: ['p_actor_user_id'],
  notification_policy_update_v1: ['p_actor_user_id', 'p_type_code', 'p_expected_revision', 'p_policy'],
  notification_upsert_v2: ['p_type_code', 'p_dedupe_key', 'p_payload', 'p_occurred_at'],
  notification_resolve_v1: ['p_notification_id', 'p_type_code', 'p_dedupe_key', 'p_reason', 'p_evidence'],
  notification_manual_check_v1: ['p_actor_user_id', 'p_notification_id', 'p_type_code', 'p_version'],
};
const JSONB = new Set(['p_policy', 'p_payload', 'p_evidence']);

async function database() {
  const db = new PGlite();
  await db.exec(baseSql); await db.exec(currentNotificationMigration); await db.exec(testTypesSql);
  return db;
}
async function execRpc(db, name, args) {
  const keys = ORDER[name];
  await db.exec('set role service_role');
  try {
    const sql = `select public.${name}(${keys.map((k, i) => `$${i + 1}${JSONB.has(k) ? '::jsonb' : ''}`).join(',')}) r`;
    return (await db.query(sql, keys.map(k => (JSONB.has(k) && args[k] != null ? JSON.stringify(args[k]) : args[k] ?? null)))).rows[0].r;
  } finally { await db.exec('reset role'); }
}

function harness(db) {
  const h = authHarness();
  const calls = [];
  let mode = 'db';
  const keepings = { reads: [], fail: false };
  const supabaseServer = {
    // KEEPING-01: the one read of the customers of a page.
    from(table) {
      assert.equal(table, 'bar_keepings');
      const query = { select(columns) { assert.equal(columns, 'id,customer_name'); return query; }, eq(...args) { assert.deepEqual(args, ['status', 'active']); return query; },
        in(column, ids) { assert.equal(column, 'id'); query.ids = ids; keepings.reads.push(ids); return query; },
        abortSignal: async () => (keepings.fail ? { data: null, error: { message: 'down' } }
          : { data: (await db.query("select id,customer_name from public.bar_keepings where status = 'active' and id = any($1)", [query.ids])).rows, error: null }) };
      return query;
    },
    rpc(name, args) {
      calls.push(name);
      if (name === 'notification_upsert_v2') assert.equal(args.p_occurred_at, null, 'real-time writer sends explicit NULL');
      const run = async () => {
        if (mode === 'missing') return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };
        if (mode === 'error') return { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } };
        if (mode === 'throw') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
        try { return { data: await execRpc(db, name, args), error: null }; }
        catch (e) { return { data: null, error: { code: e.code, message: e.message } }; }
      };
      return { abortSignal: () => run() };
    },
  };
  const server = loadTs('lib/notifications/server.ts', {
    'server-only': {}, 'next/server': nextMock, '@/lib/auth/server-auth': h.auth,
    '@/lib/supabase/server': { supabaseServer }, './types.ts': types, './push/server.ts': { schedulePushDispatch() {} },
  });
  // The present values have their own test (notifications-current-values).
  const mocks = { '@/lib/notifications/server': server, '@/lib/notifications/current-values': { readCurrentValues: async () => new Map(), readPaidTimes: async items => new Map(items.flatMap(i => (i.typeCode === POS ? [[i.id, i.subjectId === null ? null : `paid ${i.subjectId}`]] : []))) }, '@/lib/notifications/types': types, '@/lib/notifications/rules': rules, '@/lib/bar/permissions': permissions };
  const routes = {
    summary: loadTs('app/api/notifications/summary/route.ts', mocks),
    list: loadTs('app/api/notifications/route.ts', mocks),
    read: loadTs('app/api/notifications/read/route.ts', mocks),
    settings: loadTs('app/api/admin/notification-settings/route.ts', mocks),
    check: loadTs('app/api/notifications/check/route.ts', mocks),
  };
  const send = async (route, method, { query = '', body } = {}) => {
    const init = { method, ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) };
    const response = await routes[route][method](new Request(`https://offline.invalid/api/x${query}`, init));
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  return {
    h, calls, keepings, server, send, setMode(v) { mode = v; },
    login(id, role, extra = {}) { h.setActor({ id, role, is_active: true, app_login_enabled: true, ...extra }); h.sign(id); },
    logout() { h.setToken(undefined); },
  };
}
const withSecret = async fn => {
  const old = process.env.BABA_SESSION_SECRET;
  process.env.BABA_SESSION_SECRET = 'offline-notification-session-secret-32-chars';
  try { await fn(); } finally { if (old === undefined) delete process.env.BABA_SESSION_SECRET; else process.env.BABA_SESSION_SECRET = old; }
};
const seed = async (db, key, extra) => execRpc(db, 'notification_upsert_v2', { p_type_code: 'system.test_all', p_dedupe_key: key, p_payload: payload(extra) });

test('logged out, inactive and login-disabled sessions are refused by every route', () => withSecret(async () => {
  const db = await database();
  try {
    const a = harness(db);
    const all = [['summary', 'GET'], ['list', 'GET'], ['read', 'POST', { id: 1 }], ['settings', 'GET'], ['settings', 'PUT',
      { typeCode: 'system.test_all', expectedRevision: 1, enabled: true, inAppEnabled: true, rules: { groups: [] } }],
      ['check', 'POST', { id: 1, typeCode: POS, version: 'a'.repeat(32) }]];
    for (const [route, method, body] of all) assert.equal((await a.send(route, method, { body })).status, 401, `${route} ${method} logged out`);
    a.login(U.staffBar, 'staff', { is_active: false });
    for (const [route, method, body] of all) assert.equal((await a.send(route, method, { body })).status, 401, `${route} inactive`);
    a.login(U.staffBar, 'staff', { app_login_enabled: false });
    assert.equal((await a.send('summary', 'GET')).status, 401);
    assert.equal(a.calls.length, 0, 'no RPC reached without a valid actor');
  } finally { await db.close(); }
}));

test('own notifications only: summary, list, read, mark-all; other ids and extra fields are refused', () => withSecret(async () => {
  const db = await database();
  try {
    const a = harness(db);
    await execRpc(db, 'notification_policy_update_v1', { p_actor_user_id: U.owner, p_type_code: 'system.test_all', p_expected_revision: 1,
      p_policy: { enabled: true, inAppEnabled: true, rules: { groups: [{ roles: ['staff'], parts: ['bar'] }] } } });
    const mine = await seed(db, 'mine');
    await execRpc(db, 'notification_policy_update_v1', { p_actor_user_id: U.owner, p_type_code: 'system.test_all', p_expected_revision: 2,
      p_policy: { enabled: true, inAppEnabled: true, rules: { groups: [{ roles: ['staff'] }] } } });
    const shared = await seed(db, 'shared');
    await execRpc(db, 'notification_policy_update_v1', { p_actor_user_id: U.owner, p_type_code: 'system.test_all', p_expected_revision: 3,
      p_policy: { enabled: true, inAppEnabled: true, rules: { groups: [{ roles: ['staff'] }], userIds: [U.owner] } } });
    const ownerOnly = await execRpc(db, 'notification_upsert_v2', { p_type_code: 'sales.test_manager', p_dedupe_key: 'owner', p_payload: payload() });

    a.login(U.staffBar, 'staff');
    const summary = await a.send('summary', 'GET');
    assert.equal(summary.status, 200);
    assert.deepEqual(summary.body, { ok: true, available: true, unreadCount: 2, capped: false });
    assert.equal(summary.headers.get('Cache-Control'), 'private, no-store, max-age=0');
    assert.equal(summary.headers.get('Vary'), 'Cookie');
    const list = await a.send('list', 'GET', { query: '?filter=unread&user_id=1&role=owner' });
    assert.deepEqual(list.body.items.map(i => i.id), [shared.id, mine.id], 'client-supplied identity params are ignored');
    assert.equal((await a.send('read', 'POST', { body: { id: ownerOnly.id } })).status, 404, 'manager type is outside staff access');
    assert.equal((await a.send('read', 'POST', { body: { id: 999999 } })).status, 404);
    for (const body of [{ id: mine.id, userId: U.owner }, { id: '1' }, { id: -1 }, { all: true }, { all: true, upToId: 5, userId: 1 }, [], 'x']) {
      assert.equal((await a.send('read', 'POST', { body })).status, 400, JSON.stringify(body));
    }
    const read = await a.send('read', 'POST', { body: { id: mine.id } });
    assert.equal(read.status, 200); assert.ok(read.body.item.readAt);
    assert.equal(read.body.item.status, 'open', 'reading does not resolve');
    assert.equal((await a.send('summary', 'GET')).body.unreadCount, 1);

    a.login(U.staffHall, 'staff');
    assert.equal((await a.send('read', 'POST', { body: { id: mine.id } })).status, 404, 'not a recipient of the bar-only event');
    assert.deepEqual((await a.send('summary', 'GET')).body.unreadCount, 1, 'staff hall: only the shared one');
    const all = await a.send('read', 'POST', { body: { all: true, upToId: shared.id } });
    assert.deepEqual([all.status, all.body.updated], [200, 1]);
    a.login(U.staffBar, 'staff');
    assert.equal((await a.send('summary', 'GET')).body.unreadCount, 1, "another user's mark-all never touches mine");
    assert.equal((await a.send('list', 'GET', { query: '?filter=bogus' })).status, 400);
    assert.equal((await a.send('list', 'GET', { query: '?before=0' })).status, 400);
    assert.equal((await a.send('list', 'GET', { query: '?before=abc' })).status, 400);
  } finally { await db.close(); }
}));

test('settings: owner/master only; validation; revision conflict; staff never reaches the RPC', () => withSecret(async () => {
  const db = await database();
  try {
    const a = harness(db);
    for (const [id, role] of [[U.managerHall, 'manager'], [U.leaderBar, 'leader'], [U.staffBar, 'staff']]) {
      a.login(id, role);
      assert.equal((await a.send('settings', 'GET')).status, 403, role);
      assert.equal((await a.send('settings', 'PUT', { body: { typeCode: 'system.test_all', expectedRevision: 1, enabled: true, inAppEnabled: true, rules: { groups: [] } } })).status, 403);
    }
    assert.equal(a.calls.length, 0);
    a.login(U.master, 'master');
    const got = await a.send('settings', 'GET');
    assert.equal(got.status, 200);
    assert.ok(got.body.types.some(t => t.code === 'attendance.leave_request_pending'));
    assert.ok(got.body.staff.every(s => ![U.staffKitchenInactive, U.staffHallNoLogin].includes(s.id)));
    const body = { typeCode: 'inventory.pos_deduction_pending', expectedRevision: 1, enabled: true, inAppEnabled: true,
      rules: { groups: [{ roles: ['leader'], parts: ['bar'] }, { roles: ['manager'] }], userIds: [U.owner] } };
    for (const bad of [{ ...body, pushEnabled: 'yes' }, { ...body, rules: { groups: [{ parts: ['garden'] }] } }, { ...body, expectedRevision: 0 },
      { ...body, rules: { groups: [{ positions: ['owner'] }] } },
      { ...body, typeCode: 'Bad Code' }, { ...body, rules: { groups: [], userIds: ['1'] } }, { ...body, enabled: 'true' }]) {
      assert.equal((await a.send('settings', 'PUT', { body: bad })).status, 400, JSON.stringify(bad));
    }
    const saved = await a.send('settings', 'PUT', { body });
    assert.deepEqual([saved.status, saved.body.revision], [200, 2]);
    a.login(U.owner, 'owner');
    const stale = await a.send('settings', 'PUT', { body });
    assert.deepEqual([stale.status, stale.body.code, stale.body.latestRevision], [409, 'VERSION_CONFLICT', 2]);
    // A forged role in the cached user does not matter: the DB re-derives it.
    a.login(U.managerHall, 'owner');
    await db.query("update public.users set role='manager' where id=$1", [U.managerHall]);
    const forged = await a.send('settings', 'GET');
    assert.equal(forged.status, 403, 'server reads role from users, RPC re-checks it');
  } finally { await db.close(); }
}));

test('DB not installed: feature reports unavailable instead of 0; failures are 503, never a zero count', () => withSecret(async () => {
  const db = await database();
  try {
    const a = harness(db);
    a.login(U.owner, 'owner');
    a.setMode('missing');
    assert.deepEqual((await a.send('summary', 'GET')).body, { ok: true, available: false });
    assert.deepEqual((await a.send('list', 'GET')).body, { ok: true, available: false });
    assert.deepEqual((await a.send('settings', 'GET')).body, { ok: true, available: false });
    const put = await a.send('settings', 'PUT', { body: { typeCode: 'system.test_all', expectedRevision: 1, enabled: true, inAppEnabled: true, rules: { groups: [] } } });
    assert.deepEqual([put.status, put.body.code], [503, 'NOTIFICATIONS_DB_PENDING']);
    const input = { typeCode: 'system.test_all', dedupeKey: 'k', titleKo: 'a', titleVi: 'b' };
    for (const [mode, status] of [['missing', 'not_installed'], ['error', 'failed'], ['throw', 'failed']]) {
      a.setMode(mode);
      const before = a.calls.length;
      assert.deepEqual(await a.server.upsertNotification(input), { status });
      assert.deepEqual(a.calls.slice(before), ['notification_upsert_v2'], mode);
    }
    for (const mode of ['error', 'throw']) {
      a.setMode(mode);
      const failed = await a.send('summary', 'GET');
      assert.equal(failed.status, 503, mode);
      assert.equal(failed.body.ok, false);
      assert.ok(!('unreadCount' in failed.body), 'a failure is never reported as a count');
      assert.equal((await a.send('list', 'GET')).status, 503);
    }
  } finally { await db.close(); }
}));

test('server-internal writer validates before the DB; no browser route can create or resolve notifications', () => withSecret(async () => {
  const db = await database();
  try {
    const a = harness(db);
    const bad = await a.server.upsertNotification({ typeCode: 'system.test_all', dedupeKey: 'k', titleKo: 'a', titleVi: 'b', href: 'https://evil.test' });
    assert.deepEqual(bad, { status: 'invalid_input' });
    assert.equal(a.calls.length, 0);
    const created = await a.server.upsertNotification({ typeCode: 'system.test_all', dedupeKey: 'writer:1', titleKo: '알림', titleVi: 'TB', href: '/admin/sales' });
    assert.equal(created.status, 'created');
    assert.deepEqual(a.calls, ['notification_upsert_v2']);
    assert.equal((await db.query('select occurred_at from notification_private.notifications where id = $1', [created.id])).rows[0].occurred_at, null);
    assert.equal((await a.server.upsertNotification({ typeCode: 'system.test_all', dedupeKey: 'writer:1', titleKo: '알림', titleVi: 'TB' })).status, 'observed');
    assert.deepEqual(await a.server.resolveNotification({ notificationId: created.id, typeCode: 'system.test_all', dedupeKey: 'writer:1', reason: 'business_resolved' }), { status: 'resolved', id: created.id });
    const recur = await a.server.upsertNotification({ typeCode: 'system.test_all', dedupeKey: 'writer:1', titleKo: '알림', titleVi: 'TB' });
    assert.equal(recur.status, 'created');
    const late = await a.server.resolveNotification({ notificationId: created.id, typeCode: 'system.test_all', dedupeKey: 'writer:1', reason: 'business_resolved' });
    assert.equal(late.status, 'already_resolved', 'late call for the first occurrence leaves the recurrence open');
    const callsBefore = a.calls.length;
    assert.deepEqual(await a.server.resolveNotification({ typeCode: 'system.test_all', dedupeKey: 'writer:1', reason: 'business_resolved' }), { status: 'invalid_input' });
    assert.equal(a.calls.length, callsBefore, 'an occurrence id is required before reaching the DB');
    // No route file references the writer RPCs or helpers.
    const files = [];
    const walk = dir => { for (const name of readdirSync(dir)) { const p = path.join(dir, name); if (statSync(p).isDirectory()) walk(p); else files.push(p); } };
    walk('app');
    const offenders = files.filter(f => /\.(ts|tsx)$/.test(f) && /notification_upsert_v[12]|notification_resolve_v1|upsertNotification|resolveNotification/.test(readFileSync(f, 'utf8')));
    assert.deepEqual(offenders, []);
  } finally { await db.close(); }
}));

// 09-STATUS: one summary request = one RPC. openCount is added only when the DB returns it; the old
// keys keep their meaning; reading does not change openCount, resolving does.
test('summary: openCount (unresolved) next to the unchanged unreadCount, one RPC, before/after the migration', () => withSecret(async () => {
  const before = await database();
  const after = await database();
  await after.exec(openCountMigration);
  try {
    for (const db of [before, after]) {
      await execRpc(db, 'notification_policy_update_v1', { p_actor_user_id: U.owner, p_type_code: 'system.test_all', p_expected_revision: 1,
        p_policy: { enabled: true, inAppEnabled: true, rules: { groups: [{ roles: ['staff'] }] } } });
    }
    const a = harness(before);
    a.login(U.staffBar, 'staff');
    await seed(before, 'x:1');
    assert.deepEqual((await a.send('summary', 'GET')).body, { ok: true, available: true, unreadCount: 1, capped: false }, 'not applied: no openCount key');

    const b = harness(after);
    b.login(U.staffBar, 'staff');
    const one = await seed(after, 'x:1'); await seed(after, 'x:2'); const three = await seed(after, 'x:3');
    const summary = await b.send('summary', 'GET');
    assert.deepEqual(summary.body, { ok: true, available: true, unreadCount: 3, capped: false, openCount: 3, openCapped: false });
    assert.deepEqual(b.calls, ['notification_unread_count_v1'], 'one RPC per summary request');
    assert.equal((await b.send('read', 'POST', { body: { id: one.id } })).status, 200);
    assert.deepEqual((await b.send('summary', 'GET')).body, { ok: true, available: true, unreadCount: 2, capped: false, openCount: 3, openCapped: false },
      'reading changes unreadCount only');
    await execRpc(after, 'notification_resolve_v1', { p_notification_id: three.id, p_type_code: 'system.test_all', p_dedupe_key: 'x:3', p_reason: 'business_resolved' });
    assert.deepEqual((await b.send('summary', 'GET')).body, { ok: true, available: true, unreadCount: 2, capped: false, openCount: 2, openCapped: false },
      'a resolved (still unread) event leaves the open count');
    // Other account: own read history, same visibility rules.
    b.login(U.staffHall, 'staff');
    assert.deepEqual((await b.send('summary', 'GET')).body, { ok: true, available: true, unreadCount: 3, capped: false, openCount: 2, openCapped: false });
    b.setMode('error');
    assert.equal((await b.send('summary', 'GET')).status, 503, 'a failure is never a 0 count');
  } finally { await before.close(); await after.close(); }
}));

test('10E-UI confirmation route: session actor, ledger and POS for administrators only, forged or stale targets refused, a failure is never a success', () => withSecret(async () => {
  const f = await manualCheckFixture(), { db } = f;
  try {
    const a = harness(db);
    await f.publish(f.run(300, [f.item('cash', 'store_cash', 6140000, 6182900)])); await f.shortage(9612);
    const [pos, ledger] = await f.list(OWNER);
    const body = item => ({ id: item.id, typeCode: item.typeCode, version: item.checkVersion });
    const send = async value => { const r = await a.send('check', 'POST', { body: value }); return [r.status, r.body]; };
    const saved = async () => (await db.query('select actor_user_id::int actor from notification_private.manual_checks')).rows.map(r => r.actor);
    for (const role of ['manager', 'leader', 'staff']) { a.login(MANAGER, role); assert.equal((await send(body(pos)))[0], 403, role); }
    a.login(OWNER, 'owner');
    for (const bad of ['x', [], {}, { ...body(pos), actorId: 1 }, { ...body(pos), id: '1' }, { ...body(pos), id: -1 }, { ...body(pos), version: 'x' }, { ...body(pos), version: 'a'.repeat(33) },
      { id: pos.id, typeCode: POS }, { ...body(pos), typeCode: 'y'.repeat(2000) }]) assert.equal((await send(bad))[0], 400, JSON.stringify(bad).slice(0, 60));
    for (const typeCode of Object.keys(types.NOTIFICATION_TYPE_AREAS).filter(c => c !== LEDGER && c !== POS && c !== types.KEEPING_NOTIFICATION_TYPE)) {
      assert.deepEqual(await send({ ...body(pos), typeCode }), [400, { ok: false, code: 'UNSUPPORTED_TYPE' }]);
    }
    assert.deepEqual(a.calls, [], 'all of that is refused before the DB');
    assert.equal((await send({ ...body(pos), id: 99999 }))[0], 404);
    assert.equal((await send({ ...body(ledger), version: pos.checkVersion }))[0], 409);
    assert.equal((await send({ ...body(ledger), typeCode: POS }))[0], 400);
    for (const mode of ['error', 'throw']) { a.setMode(mode); const [status, json] = await send(body(ledger)); assert.deepEqual([status, json.ok], [503, false], mode); }
    a.setMode('missing'); assert.notEqual((await send(body(ledger)))[1].available, true, 'DB not migrated: not a success');
    a.setMode('db'); assert.deepEqual(await saved(), []);
    a.login(MASTER, 'master');
    const [status, first] = await send(body(ledger));
    assert.deepEqual([status, first.ok, first.available, first.already], [200, true, true, false]);
    a.login(OWNER, 'owner');
    assert.deepEqual((await send(body(ledger)))[1], { ...first, already: true });
    assert.deepEqual(await saved(), [MASTER]);
    await db.query("update notification_private.notifications set status='resolved',resolved_at=now(),resolution_reason='deduction_applied' where id=$1", [pos.id]);
    assert.deepEqual(await send(body(pos)), [409, { ok: false, code: 'ALREADY_RESOLVED' }]);
    // UI-QA-FIX-03: the list says when the receipt was paid, on the POS item alone.
    a.login(OWNER, 'owner');
    const listed = (await a.send('list', 'GET')).body.items;
    assert.ok(listed.some(i => i.typeCode === POS) && listed.some(i => i.typeCode === LEDGER));
    for (const i of listed) assert.equal(i.paidAt, i.typeCode === POS ? 'paid 9612' : undefined);
  } finally { await db.close(); }
}));

test('KEEPING-01: a keeping is confirmed by owner, master or the BAR leader; the customer comes in one read, for those only', () => withSecret(async () => {
  const s = await keepingCheckFixture(), { db } = s;
  try {
    const a = harness(db);
    for (const id of [1, 2, 3]) { await s.add(id, '2028-06-20'); await s.sync(id); }
    await db.exec("update public.bar_keepings set customer_name = ' QA Khách ' || id || ' '");
    const as = { owner: () => a.login(OWNER, 'owner'), leader: () => a.login(BAR_LEADER, 'leader', { part: 'bar' }), staff: () => a.login(BAR_STAFF, 'staff', { part: 'bar' }), hall: () => a.login(HALL_LEADER, 'leader', { part: 'hall' }) };
    const list = async (filter = 'open') => (await a.send('list', 'GET', { query: `?filter=${filter}` })).body.items.filter(i => i.typeCode === types.KEEPING_NOTIFICATION_TYPE);
    const send = async (item, extra = {}) => { const r = await a.send('check', 'POST', { body: { id: item.id, typeCode: item.typeCode, version: item.checkVersion, ...extra } }); return [r.status, r.body.code ?? r.body.already]; };
    as.leader();
    const items = await list();
    assert.deepEqual(items.map(i => i.customerName), ['QA Khách 3', 'QA Khách 2', 'QA Khách 1']); assert.equal(a.keepings.reads.length, 1, 'one read for the page');
    assert.equal((await a.send('list', 'GET', { query: '?filter=keeping_open' })).status, 400, 'the filter of the BAR screen is not public');
    const calls = a.calls.length;
    for (const role of ['staff', 'hall']) { as[role](); assert.deepEqual(await send(items[0]), [403, 'FORBIDDEN'], role); }
    assert.equal(a.calls.length, calls, 'refused before the DB');
    for (const role of ['staff', 'hall']) { as[role](); assert.deepEqual(await list(), []); } assert.equal(a.keepings.reads.length, 1);
    as.leader(); assert.deepEqual(await send(items[0], { typeCode: LEDGER }), [403, 'FORBIDDEN'], 'the ledger stays with owner and master');
    assert.deepEqual(await send(items[0], { version: 'a'.repeat(32) }), [409, 'VERSION_CONFLICT']);
    a.setMode('error'); assert.equal((await send(items[0]))[0], 503); a.setMode('db'); assert.deepEqual(await s.audit(), []);
    assert.deepEqual(await send(items[0]), [200, false]); as.owner(); assert.deepEqual(await send(items[0]), [200, true]);
    assert.deepEqual((await list()).map(i => i.customerName), ['QA Khách 2', 'QA Khách 1']);
    assert.equal((await list('all')).find(i => i.id === items[0].id).customerName, 'QA Khách 3', 'confirmed, the keeping goes on');
    // Over, gone or unreadable: no name, and the list is still served.
    await db.exec("update public.bar_keepings set status = 'closed' where id = 2"); await s.sync(2);
    assert.equal('customerName' in (await list('resolved')).find(i => i.subjectId === '2'), false);
    a.keepings.fail = true; assert.deepEqual((await list()).map(i => [i.subjectId, 'customerName' in i]), [['1', false]]);

    const read = await a.server.readKeepingNotifications(OWNER);
    assert.deepEqual([read.status, [...read.items].map(([id, n]) => [id, n.expiresAt, n.checked])], ['ok', [[3, '2028-06-20', true], [1, '2028-06-20', false]]]);
    a.setMode('error'); assert.deepEqual(await a.server.readKeepingNotifications(OWNER), { status: 'failed' });
    a.setMode('missing'); assert.deepEqual(await a.server.readKeepingNotifications(OWNER), { status: 'unsupported' });
    // More than one page: read to the end, in batches of 50.
    a.setMode('db'); for (let id = 10; id < 65; id++) { await s.add(id, '2028-06-20'); await s.sync(id); }
    const from = a.calls.length, many = await a.server.readKeepingNotifications(OWNER);
    assert.deepEqual([many.items.size, a.calls.length - from], [57, 2]);
  } finally { await db.close(); }
}));

test('KEEPING-01: before the migration the list, the names and the BAR screen work and nothing can be confirmed', () => withSecret(async () => {
  const s = await keepingCheckFixture({ migrate: false }), { db } = s;
  try {
    const a = harness(db);
    await s.add(1, '2028-06-20'); await s.sync(1); a.login(OWNER, 'owner');
    const [item] = (await a.send('list', 'GET', { query: '?filter=open' })).body.items.filter(i => i.typeCode === types.KEEPING_NOTIFICATION_TYPE);
    assert.deepEqual([item.customerName, item.checkVersion ?? null], ['QA customer', null]);
    assert.deepEqual(await a.server.readKeepingNotifications(OWNER), { status: 'unsupported' });
    assert.equal((await a.send('check', 'POST', { body: { id: item.id, typeCode: item.typeCode, version: 'a'.repeat(32) } })).body.ok, false);
  } finally { await db.close(); }
}));
