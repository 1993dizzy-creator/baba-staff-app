// BABA-SECURITY-API-AUTH-01: POS mapping / keg tracking / category group / product APIs trust only
// the signed server session. A request actorUsername can neither grant a role nor change the
// recorded actor, and a failed gate touches no business table and calls no internal sync.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadTs, authHarness, nextMock } from './helpers/sales-auth-harness.mjs';

const ALL = ['owner', 'master', 'manager', 'leader'];
const SALES = ['owner', 'master', 'manager'];
const MAPPING_ID_WRITE = ['owner', 'master', 'leader'];
const ROLES = ['owner', 'master', 'manager', 'leader', 'staff'];
const AUTH_CODES = ['RELOGIN_REQUIRED', 'SESSION_CONFIG_ERROR', 'FORBIDDEN'];
const SECRET_FIXTURE = 'fixture-only-pos-admin-secret';

const routes = [
  ['app/api/pos/products/route.ts', 'GET', SALES],
  ['app/api/admin/pos/products/sync/route.ts', 'POST', SALES],
  ['app/api/pos/products/rebuild-from-receipts/route.ts', 'POST', ['owner', 'master']],
  ['app/api/admin/pos/mappings/route.ts', 'GET', ALL],
  ['app/api/admin/pos/mappings/route.ts', 'POST', ALL],
  ['app/api/admin/pos/mappings/reconcile/route.ts', 'POST', ALL],
  ['app/api/admin/pos/mappings/validation/route.ts', 'GET', ALL],
  ['app/api/admin/pos/mappings/[id]/route.ts', 'POST', MAPPING_ID_WRITE],
  ['app/api/admin/pos/mappings/[id]/route.ts', 'PATCH', ALL],
  ['app/api/admin/pos/mappings/[id]/route.ts', 'DELETE', MAPPING_ID_WRITE],
  ['app/api/admin/pos/mappings/[id]/recipes/route.ts', 'GET', ALL],
  ['app/api/admin/pos/mappings/[id]/recipes/route.ts', 'POST', ALL],
  ['app/api/admin/pos/mappings/[id]/recipes/[recipeId]/route.ts', 'PATCH', ALL],
  ['app/api/admin/pos/mappings/[id]/recipes/[recipeId]/route.ts', 'DELETE', ALL],
  ['app/api/admin/inventory/keg-tracking-mappings/route.ts', 'GET', ALL],
  ['app/api/admin/inventory/keg-tracking-mappings/route.ts', 'POST', ALL],
  ['app/api/admin/inventory/keg-tracking-mappings/[id]/route.ts', 'PATCH', ALL],
  ['app/api/admin/inventory/keg-tracking-mappings/[id]/route.ts', 'DELETE', ALL],
  ['app/api/admin/sales/category-groups/route.ts', 'GET', SALES],
  ['app/api/admin/sales/category-groups/route.ts', 'POST', SALES],
];

// Business database double: records every table access and write payload.
function fakeDb(rows = {}) {
  const ops = [];
  return {
    ops,
    writes: () => ops.flatMap((op) => op.calls.filter(([name]) => ['insert', 'upsert', 'update', 'delete'].includes(name)).map(([name, args]) => ({ table: op.table, name, payload: args[0] }))),
    from(table) {
      const op = { table, calls: [] };
      ops.push(op);
      const chain = new Proxy({}, {
        get(_, key) {
          if (key === 'then') {
            const value = { data: rows[table]?.list ?? [], error: null, count: 0 };
            return (resolve, reject) => Promise.resolve(value).then(resolve, reject);
          }
          if (key === 'single' || key === 'maybeSingle') {
            return async () => {
              const one = rows[table]?.one;
              return { data: typeof one === 'function' ? one(op) : one ?? null, error: null };
            };
          }
          return (...args) => { op.calls.push([key, args]); return chain; };
        },
      });
      return chain;
    },
  };
}

function load(path, harness, db) {
  const supabase = { supabaseServer: db };
  const mappingAdmin = loadTs('lib/pos/mapping-admin.ts', { 'server-only': {}, '@/lib/auth/server-auth': harness.auth, '@/lib/supabase/server': supabase });
  return loadTs(path, { 'next/server': nextMock, '@/lib/auth/server-auth': harness.auth, '@/lib/supabase/server': supabase, '@/lib/pos/mapping-admin': mappingAdmin });
}

const forgedBody = { actorUsername: 'owner', actorId: 1, role: 'owner', categoryName: 'Beer', groupType: 'drink', posProductId: 7, inventoryItemId: 9, quantityPerPosUnit: 500 };
function request(method) {
  const url = 'http://local/api?actorUsername=owner&query=beer&posProductId=7';
  return method === 'GET' ? new Request(url, { method }) : new Request(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(forgedBody) });
}

async function call(path, method, harness, db = fakeDb()) {
  const api = load(path, harness, db);
  const context = { params: Promise.resolve({ id: '10', recipeId: '20' }) };
  const log = console.error; console.error = () => {};
  try {
    const response = await api[method](request(method), context).catch(() => Response.json({}, { status: 599 }));
    const body = await response.clone().json().catch(() => ({}));
    return { status: response.status, error: body.error, code: body.code, body };
  } finally { console.error = log; }
}

async function withEnv(fn) {
  const old = { session: process.env.BABA_SESSION_SECRET, pos: process.env.POS_ADMIN_SECRET, fetch: globalThis.fetch };
  process.env.BABA_SESSION_SECRET = 'fixture-only-session-secret-32-bytes';
  process.env.POS_ADMIN_SECRET = SECRET_FIXTURE;
  const fetches = [];
  globalThis.fetch = async (url, init) => { fetches.push({ url: String(url), init }); return Response.json({ ok: true, synced: 1 }); };
  try { return await fn(fetches); } finally {
    for (const [key, name] of [['session', 'BABA_SESSION_SECRET'], ['pos', 'POS_ADMIN_SECRET']]) { if (old[key] === undefined) delete process.env[name]; else process.env[name] = old[key]; }
    globalThis.fetch = old.fetch;
  }
}

test('every target route and method rejects missing, forged, expired, inactive and login-disabled sessions with 401 and no side effects', () => withEnv(async (fetches) => {
  for (const [path, method] of routes) {
    const label = `${method} ${path}`;
    const cases = {
      missing: () => authHarness(),
      forged: () => { const h = authHarness(); h.setToken('owner.forged'); return h; },
      tampered: () => { const h = authHarness(); const [, sig] = h.sign().split('.'); h.setToken(`${Buffer.from(JSON.stringify({ v: 2, uid: '1', iat: 1, refreshedAt: 1, exp: 9e9, absoluteExp: 9e9 })).toString('base64url')}.${sig}`); return h; },
      expired: () => { const h = authHarness(); h.setToken(h.tokens.createServerSessionToken(3, Math.floor(Date.now() / 1000) - 40 * 86400)); return h; },
      inactive: () => { const h = authHarness(); h.setActor({ is_active: false, role: 'owner' }); h.sign(); return h; },
      loginDisabled: () => { const h = authHarness(); h.setActor({ app_login_enabled: false, role: 'owner' }); h.sign(); return h; },
    };
    for (const [name, make] of Object.entries(cases)) {
      const db = fakeDb(); const before = fetches.length;
      assert.deepEqual(await call(path, method, make(), db).then(({ status, error }) => ({ status, error })), { status: 401, error: 'RELOGIN_REQUIRED' }, `${label} ${name}`);
      assert.equal(db.ops.length, 0, `${label} ${name} must not touch business tables`);
      assert.equal(fetches.length, before, `${label} ${name} must not call an internal sync`);
    }
  }
}));

test('roles follow the existing per-method lists: denied roles get 403 despite a forged owner actorUsername, allowed roles pass the gate', () => withEnv(async (fetches) => {
  for (const [path, method, allowed] of routes) {
    for (const role of ROLES) {
      const h = authHarness(); h.setActor({ role, username: `real-${role}` }); h.sign();
      const db = fakeDb(); const before = fetches.length;
      const result = await call(path, method, h, db);
      if (allowed.includes(role)) {
        assert.ok(!AUTH_CODES.includes(result.error), `${method} ${path} ${role} must pass (got ${JSON.stringify(result)})`);
      } else {
        assert.deepEqual({ status: result.status, error: result.error }, { status: 403, error: 'FORBIDDEN' }, `${method} ${path} ${role}`);
        assert.equal(db.ops.length, 0, `${method} ${path} ${role} denied must not touch business tables`);
        assert.equal(fetches.length, before, `${method} ${path} ${role} denied must not call an internal sync`);
      }
    }
  }
}));

test('manager keeps general mapping, recipe and keg access but stays denied for mapping [id] POST/DELETE', () => withEnv(async () => {
  const h = () => { const x = authHarness(); x.setActor({ role: 'manager', username: 'real-manager' }); x.sign(); return x; };
  for (const method of ['POST', 'DELETE']) assert.equal((await call('app/api/admin/pos/mappings/[id]/route.ts', method, h())).status, 403, method);
  for (const [path, method] of [['app/api/admin/pos/mappings/[id]/route.ts', 'PATCH'], ['app/api/admin/pos/mappings/route.ts', 'POST'], ['app/api/admin/pos/mappings/[id]/recipes/route.ts', 'POST'], ['app/api/admin/inventory/keg-tracking-mappings/route.ts', 'POST'], ['app/api/admin/pos/products/sync/route.ts', 'POST']]) {
    const r = await call(path, method, h());
    assert.ok(![401, 403].includes(r.status), `${method} ${path} manager (got ${r.status})`);
  }
  const leader = authHarness(); leader.setActor({ role: 'leader' }); leader.sign();
  assert.equal((await call('app/api/admin/pos/products/sync/route.ts', 'POST', leader)).status, 403, 'leader cannot sync products');
  assert.equal((await call('app/api/admin/sales/category-groups/route.ts', 'POST', leader)).status, 403, 'leader cannot edit category groups');
}));

test('writes record the session user, never the forged actorUsername', () => withEnv(async () => {
  const manager = authHarness(); manager.setActor({ role: 'manager', username: 'real-manager' }); manager.sign();
  const groups = fakeDb({ pos_category_group_mappings: { one: { id: 1 } } });
  const saved = await call('app/api/admin/sales/category-groups/route.ts', 'POST', manager, groups);
  assert.equal(saved.status, 200, JSON.stringify(saved));
  assert.deepEqual(groups.writes().map((w) => [w.table, w.name, w.payload.updated_by]), [['pos_category_group_mappings', 'upsert', 'real-manager']]);

  const leader = authHarness(); leader.setActor({ role: 'leader', username: 'real-leader' }); leader.sign();
  const keg = fakeDb({
    inventory: { one: { id: 9, item_name: 'Keg', unit: 'keg', package_content_quantity: 20000, package_content_unit: 'ml' } },
    inventory_keg_tracking_mappings: { one: { id: 5, inventory_item_id: 9, target_type: 'product', pos_product_id: 7, quantity_per_pos_unit: 500, unit: 'ml', is_active: true } },
  });
  const created = await call('app/api/admin/inventory/keg-tracking-mappings/route.ts', 'POST', leader, keg);
  assert.equal(created.status, 201, JSON.stringify(created));
  assert.deepEqual(keg.writes().map((w) => [w.table, w.name, w.payload.updated_by]), [['inventory_keg_tracking_mappings', 'insert', 'real-leader']]);
  for (const db of [groups, keg]) assert.ok(!JSON.stringify(db.writes()).includes('"owner"'), 'forged actor must not be recorded');
}));

test('product sync forwards the session user to the secret-guarded internal sync and keeps that contract', () => withEnv(async (fetches) => {
  const manager = authHarness(); manager.setActor({ role: 'manager', username: 'real-manager' }); manager.sign();
  const result = await call('app/api/admin/pos/products/sync/route.ts', 'POST', manager);
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(fetches.length, 1);
  assert.match(fetches[0].url, /\/api\/pos\/products\/sync-from-cukcuk$/);
  assert.equal(fetches[0].init.headers['x-pos-admin-secret'], SECRET_FIXTURE);
  assert.equal(JSON.parse(fetches[0].init.body).actorUsername, 'real-manager');
}));

test('no target route resolves its actor from a request username; the internal sync keeps its secret guard first', () => {
  for (const path of new Set(routes.map(([p]) => p)).add('lib/pos/mapping-admin.ts')) {
    const source = readFileSync(path, 'utf8');
    assert.doesNotMatch(source, /(?:body|searchParams)\??\.(?:actorUsername|get\("actorUsername"\))/, path);
    assert.doesNotMatch(source, /\.eq\("username"/, path);
  }
  const internal = readFileSync('app/api/pos/products/sync-from-cukcuk/route.ts', 'utf8');
  const post = internal.slice(internal.indexOf('export async function POST'));
  assert.ok(post.indexOf('requirePosAdminSecret(req)') >= 0 && post.indexOf('requirePosAdminSecret(req)') < post.indexOf('req.json()'), 'internal sync authenticates the shared secret before reading the body');
});
