// BABA-NOTIFICATION-04A settings routes over a signed server session, RPCs executed on PGlite with the
// real migrations: the settings GET carries the upper push switches (or reports them not installed
// on a DB without 04A, while the type settings keep working), the push-scope PUT is owner/master
// only with strict validation, revision conflicts, DB-pending and failure answers, and never touches
// a per-type policy. Upper writes require a saved, Push-enabled child type.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { loadTs, authHarness, nextMock } from './helpers/sales-auth-harness.mjs';
import { baseSql, testTypesSql, U, MIGRATION_FILE, PUSH_MIGRATION_FILE, SCOPE_MIGRATION_FILE } from './helpers/notification-fixture.mjs';
import * as types from '../lib/notifications/types.ts';
import * as rules from '../lib/notifications/rules.ts';

const ORDER = {
  notification_policy_list_v1: ['p_actor_user_id'],
  notification_policy_update_v1: ['p_actor_user_id', 'p_type_code', 'p_expected_revision', 'p_policy'],
  notification_push_scope_list_v1: ['p_actor_user_id'],
  notification_push_scope_update_v1: ['p_actor_user_id', 'p_scope_code', 'p_expected_revision', 'p_push_enabled'],
};
const JSONB = new Set(['p_policy']);

async function database({ with04A = true } = {}) {
  const db = new PGlite();
  await db.exec(baseSql); await db.exec(readFileSync(MIGRATION_FILE, 'utf8')); await db.exec(testTypesSql);
  await db.exec(readFileSync(PUSH_MIGRATION_FILE, 'utf8'));
  if (with04A) await db.exec(readFileSync(SCOPE_MIGRATION_FILE, 'utf8'));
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
  const supabaseServer = {
    rpc(name, args) {
      calls.push(name);
      const run = async () => {
        if (mode === 'error') return { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } };
        if (mode === 'scope-error' && name.startsWith('notification_push_scope_')) return { data: null, error: { code: '57014', message: 'timeout' } };
        try { return { data: await execRpc(db, name, args), error: null }; }
        catch (e) { return { data: null, error: { code: e.code, message: e.message } }; }
      };
      return { abortSignal: () => run() };
    },
  };
  const server = loadTs('lib/notifications/server.ts', {
    'server-only': {}, 'next/server': nextMock, '@/lib/auth/server-auth': h.auth,
    '@/lib/supabase/server': { supabaseServer }, './types.ts': types,
    './push/server.ts': { schedulePushDispatch() { return false; } },
  });
  const mocks = { '@/lib/notifications/server': server, '@/lib/notifications/types': types, '@/lib/notifications/rules': rules };
  const routes = {
    settings: loadTs('app/api/admin/notification-settings/route.ts', mocks),
    scope: loadTs('app/api/admin/notification-settings/push-scope/route.ts', mocks),
  };
  const send = async (route, method, body) => {
    const init = { method, ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) };
    const response = await routes[route][method](new Request('https://offline.invalid/api/x', init));
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  return {
    calls, send, setMode(v) { mode = v; },
    login(id, role, extra = {}) { h.setActor({ id, role, is_active: true, app_login_enabled: true, ...extra }); h.sign(id); },
    logout() { h.setToken(undefined); },
  };
}
const withSecret = async fn => {
  const old = process.env.BABA_SESSION_SECRET;
  process.env.BABA_SESSION_SECRET = 'offline-notification-session-secret-32-chars';
  try { await fn(); } finally { if (old === undefined) delete process.env.BABA_SESSION_SECRET; else process.env.BABA_SESSION_SECRET = old; }
};
const policies = async db => (await db.query('select type_code, enabled, in_app_enabled, push_enabled, rules, revision from notification_private.policies order by 1')).rows;

test('settings GET: type settings + upper switches in two parallel RPCs; scope PUT saves one switch only', () => withSecret(async () => {
  const db = await database();
  try {
    const a = harness(db);
    a.login(U.master, 'master');
    const got = await a.send('settings', 'GET');
    assert.equal(got.status, 200);
    assert.deepEqual(a.calls.sort(), ['notification_policy_list_v1', 'notification_push_scope_list_v1'], 'one extra RPC per settings load');
    assert.equal(got.body.pushScopes.available, true);
    assert.deepEqual(got.body.pushScopes.scopes.map(s => s.code), ['ALL', ...types.NOTIFICATION_PUSH_AREAS]);
    assert.ok(got.body.pushScopes.scopes.every(s => s.pushEnabled === true && s.revision === 1));
    // This database fixture has the original type seeds. The display fallback also knows B1.
    const installedTypes = Object.fromEntries(got.body.pushScopes.typeAreas.filter(x => x.areaCode).map(x => [x.typeCode, x.areaCode]));
    assert.deepEqual(installedTypes, {
      'attendance.leave_request_pending': types.NOTIFICATION_TYPE_AREAS['attendance.leave_request_pending'],
      'inventory.pos_deduction_pending': types.NOTIFICATION_TYPE_AREAS['inventory.pos_deduction_pending'],
    });
    assert.equal(types.NOTIFICATION_TYPE_AREAS['ledger.inventory_projection_failed'], 'LEDGER');
    assert.ok(got.body.pushScopes.typeAreas.some(x => x.typeCode === 'system.test_all' && x.areaCode === null), 'unmapped test type reported as such');
    assert.equal(got.headers.get('Cache-Control'), 'private, no-store, max-age=0');

    a.calls.length = 0;
    for (const scope of ['ALL', 'INV', 'PARTNER']) {
      const blocked = await a.send('scope', 'PUT', { scope, expectedRevision: 1, pushEnabled: false });
      assert.deepEqual([blocked.status, blocked.body.code], [409, 'PUSH_SCOPE_NO_CONFIGURED_TYPES']);
    }
    assert.ok(!a.calls.includes('notification_push_scope_update_v1'));
    assert.deepEqual((await a.send('settings', 'GET')).body.pushScopes.audit, []);

    const settings = {
      typeCode: 'inventory.pos_deduction_pending', expectedRevision: 1, enabled: true, inAppEnabled: true,
      pushEnabled: true, rules: { groups: [{roles: ['owner', 'master']}] },
    };
    const initialAudit = got.body.audit;
    assert.equal((await a.send('settings', 'PUT', settings)).body.revision, 2);
    const before = await policies(db);
    a.calls.length = 0;
    const noChange = await a.send('settings', 'PUT', {
      ...settings, expectedRevision: 2, rules: { groups: [{roles: ['master', 'owner', 'owner']}] },
    });
    assert.deepEqual([noChange.status, noChange.body.revision, noChange.body.changed], [200, 2, false]);
    assert.deepEqual(a.calls, ['notification_policy_list_v1']);
    assert.equal((await a.send('settings', 'PUT', settings)).body.code, 'VERSION_CONFLICT');
    const policyAudit = (await a.send('settings', 'GET')).body.audit;
    assert.equal(policyAudit.length, initialAudit.length + 1);
    assert.deepEqual(policyAudit.slice(1), initialAudit);
    a.calls.length = 0;
    const off = await a.send('scope', 'PUT', { scope: 'INV', expectedRevision: 1, pushEnabled: false });
    assert.deepEqual([off.status, off.body.ok, off.body.revision, off.body.changed, off.body.pushEnabled], [200, true, 2, true, false]);
    assert.deepEqual(a.calls, ['notification_policy_list_v1', 'notification_push_scope_list_v1', 'notification_push_scope_update_v1']);
    assert.deepEqual(await policies(db), before, 'per-type policies untouched');
    const stale = await a.send('scope', 'PUT', { scope: 'INV', expectedRevision: 1, pushEnabled: true });
    assert.deepEqual([stale.status, stale.body.code, stale.body.latestRevision], [409, 'VERSION_CONFLICT', 2]);
    assert.equal((await a.send('scope', 'PUT', { scope: 'NOPE_AREA', expectedRevision: 1, pushEnabled: true })).status, 400);
    for (const bad of [{ scope: 'all', expectedRevision: 1, pushEnabled: true }, { scope: 'ALL', expectedRevision: 0, pushEnabled: true },
      { scope: 'ALL', expectedRevision: '1', pushEnabled: true }, { scope: 'ALL', expectedRevision: 1, pushEnabled: 'false' },
      { scope: 'ALL', expectedRevision: 1, pushEnabled: true, typeCode: 'inventory.pos_deduction_pending' }, { scope: 'ALL', expectedRevision: 1 },
      [], 'x', null]) {
      assert.equal((await a.send('scope', 'PUT', bad)).status, 400, JSON.stringify(bad));
    }
    const listed = (await a.send('settings', 'GET')).body.pushScopes;
    assert.deepEqual(listed.scopes.find(s => s.code === 'INV'), { ...listed.scopes.find(s => s.code === 'INV'), pushEnabled: false, revision: 2, updatedByName: 'Master B' });
    assert.deepEqual(listed.audit.map(x => [x.scopeCode, x.pushEnabled, x.revision, x.actorName]), [['INV', false, 2, 'Master B']]);
    const unchanged = await a.send('scope', 'PUT', { scope: 'INV', expectedRevision: 2, pushEnabled: false });
    assert.deepEqual([unchanged.status, unchanged.body.revision, unchanged.body.changed], [200, 2, false]);
    assert.deepEqual((await a.send('settings', 'GET')).body.pushScopes.audit, listed.audit);
    assert.equal((await a.send('scope', 'PUT', { scope: 'ALL', expectedRevision: 1, pushEnabled: false })).body.revision, 2);
    assert.equal((await a.send('scope', 'PUT', { scope: 'ALL', expectedRevision: 2, pushEnabled: true })).body.revision, 3);
    assert.equal((await a.send('scope', 'PUT', { scope: 'INV', expectedRevision: 2, pushEnabled: true })).body.revision, 3);
    assert.deepEqual(await policies(db), before);
  } finally { await db.close(); }
}));

test('scope PUT: owner/master only, server-derived role; staff never reaches the RPC', () => withSecret(async () => {
  const db = await database();
  try {
    const a = harness(db);
    a.logout();
    assert.equal((await a.send('scope', 'PUT', { scope: 'ALL', expectedRevision: 1, pushEnabled: false })).status, 401);
    for (const [id, role] of [[U.managerHall, 'manager'], [U.leaderBar, 'leader'], [U.staffBar, 'staff']]) {
      a.login(id, role);
      assert.equal((await a.send('scope', 'PUT', { scope: 'ALL', expectedRevision: 1, pushEnabled: false })).status, 403, role);
    }
    a.login(U.owner, 'owner', { is_active: false });
    assert.equal((await a.send('scope', 'PUT', { scope: 'ALL', expectedRevision: 1, pushEnabled: false })).status, 401, 'inactive');
    assert.equal(a.calls.length, 0);
    // A forged role in the session cache does not matter: the RPC re-derives it from users.
    a.login(U.managerHall, 'owner');
    const forged = await a.send('scope', 'PUT', { scope: 'ALL', expectedRevision: 1, pushEnabled: false });
    assert.equal(forged.status, 403);
    assert.equal((await db.query("select push_enabled from notification_private.push_scopes where code='ALL'")).rows[0].push_enabled, true);
  } finally { await db.close(); }
}));

test('DB without 04A: type settings keep working, upper switches reported not installed (never as applied); failures distinct', () => withSecret(async () => {
  const db = await database({ with04A: false });
  try {
    const a = harness(db);
    a.login(U.owner, 'owner');
    const got = await a.send('settings', 'GET');
    assert.equal(got.status, 200);
    assert.ok(got.body.types.length >= 2);
    assert.deepEqual(got.body.pushScopes, { available: false, reason: 'not_installed' });
    const put = await a.send('scope', 'PUT', { scope: 'ALL', expectedRevision: 1, pushEnabled: false });
    assert.deepEqual([put.status, put.body.code], [503, 'NOTIFICATIONS_DB_PENDING']);
    const saved = await a.send('settings', 'PUT', { typeCode: 'system.test_all', expectedRevision: 1, enabled: true, inAppEnabled: true, pushEnabled: true, rules: { groups: [] } });
    assert.deepEqual([saved.status, saved.body.revision], [200, 2], 'per-type save unchanged');
  } finally { await db.close(); }
  const db2 = await database();
  try {
    const a = harness(db2);
    a.login(U.owner, 'owner');
    a.setMode('scope-error');
    const got = await a.send('settings', 'GET');
    assert.equal(got.status, 200, 'a scope read failure never hides the type settings');
    assert.deepEqual(got.body.pushScopes, { available: false, reason: 'failed' });
    const put = await a.send('scope', 'PUT', { scope: 'ALL', expectedRevision: 1, pushEnabled: false });
    assert.deepEqual([put.status, put.body.code], [503, 'NOTIFICATION_SETTINGS_PRECHECK_FAILED']);
    assert.ok(!a.calls.includes('notification_push_scope_update_v1'), 'a failed precheck cannot write');
    a.setMode('error');
    assert.equal((await a.send('settings', 'GET')).status, 503);
  } finally { await db2.close(); }
}));
