// BABA-NOTIFICATION-09-A-2(-FIX): device push language follows the latest app language; earlier,
// slow or answer-lost requests never overtake a newer one, never leave a reusable success behind,
// and never undo a newer turn on/off, account switch or logout (real push-client module, Node).
// setTimeout runs on mock timers: "slow" means minutes of mock time with the request still open.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTs } from './helpers/sales-auth-harness.mjs';

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/lang';
const tick = () => new Promise(r => setImmediate(r));
const until = async (cond, label = 'condition') => { for (let i = 0; i < 500 && !cond(); i++) await tick(); assert.ok(cond(), label); };
const settle = async () => { for (let i = 0; i < 30; i++) await tick(); };

function setup(t, { user = '8', optIn = '8' } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = { user, logout: false, subscribed: true, unsubscribed: 0 };
  const subscription = { endpoint: ENDPOINT, unsubscribe: async () => { state.unsubscribed++; state.subscribed = false; return true; }, toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: 'p', auth: 'a' } }) };
  const store = new Map(optIn ? [['baba_push_opt_in', optIn]] : []);
  const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  const saved = { window: globalThis.window, fetch: globalThis.fetch, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), Notification: globalThis.Notification };
  globalThis.window = { localStorage, isSecureContext: true, PushManager: function PushManager() {}, Notification: function Notification() {},
    matchMedia: () => ({ matches: false }), dispatchEvent: () => true };
  globalThis.Notification = { permission: 'granted', requestPermission: async () => 'granted' };
  const pushManager = { getSubscription: async () => (state.subscribed ? subscription : null), subscribe: async () => { state.subscribed = true; return subscription; } };
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/140', maxTouchPoints: 5,
    serviceWorker: { getRegistration: async () => ({ pushManager }), register: async () => ({ pushManager }), ready: Promise.resolve({}) } }, configurable: true });
  // Test-controlled server. Every request is held until the test settles it; "applied" = server order.
  const server = { lang: null, row: 'active', inFlight: 0, maxInFlight: 0, posts: [], sessions: [], applied: [] };
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    if (url === '/api/session') {
      const s = { ok: () => resolve(new Response('{}', { status: 200 })) };
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      server.sessions.push(s); return;
    }
    const body = JSON.parse(init.body);
    const entry = { body };
    server.posts.push(entry); server.inFlight++; server.maxInFlight = Math.max(server.maxInFlight, server.inFlight);
    const apply = () => {
      server.applied.push([body.action, body.lang ?? null]);
      if (body.action === 'unsubscribe') server.row = 'revoked';
      if (body.action === 'subscribe') { server.row = 'active'; server.lang = body.lang; }
      if (body.action === 'sync' && server.row === 'active' && body.lang) server.lang = body.lang;
    };
    const done = () => { server.inFlight--; };
    entry.apply = (json = { ok: true, available: true, device: server.row === 'active' ? 'registered' : 'missing', revoked: 1 }) => {
      apply(); done(); resolve(Response.json(body.action === 'sync' && server.row !== 'active' ? { ok: true, available: true, device: 'missing' } : json));
    };
    entry.lose = () => { apply(); done(); reject(new TypeError('Failed to fetch')); }; // applied, answer lost
    entry.init = () => { done(); resolve(Response.json({ ok: false, code: 'PUSH_DEVICE_INIT' }, { status: 409 })); };
  });
  const client = loadTs('lib/notifications/push-client.ts', {
    './client.ts': { readCachedUserKey: () => state.user },
    '../auth/session-logout-fence.ts': { isSessionLogoutInProgress: () => state.logout, registerSessionCheck: () => () => {} },
  });
  t.after(() => {
    globalThis.window = saved.window; globalThis.fetch = saved.fetch; globalThis.Notification = saved.Notification;
    if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator); else delete globalThis.navigator;
  });
  const mark = () => JSON.parse(store.get('baba_push_synced') ?? 'null')?.key ?? null;
  return { client, server, state, store, mark };
}

test('ko -> vi while ko stays open for minutes: vi is not sent until ko really settled; latest language wins', async t => {
  const { client, server, mark } = setup(t);
  const ko = client.syncPushDevice('ko');
  await until(() => server.posts.length === 1);
  const vi = client.syncPushDevice('vi');
  for (const ms of [15000, 60000, 300000]) { t.mock.timers.tick(ms); await settle(); }
  assert.equal(server.posts.length, 1, 'no timeout releases the queue: vi never overlaps the open ko request');
  server.posts[0].apply(); // ko finally lands late
  await until(() => server.posts.length === 2, 'vi sent after ko settled');
  server.posts[1].apply();
  assert.deepEqual(await Promise.all([ko, vi]), ['on', 'on']);
  assert.equal(server.lang, 'vi');
  assert.equal(server.maxInFlight, 1);
  assert.equal(mark(), `8:vi:${ENDPOINT}`, 'only the newest confirmed language is cached');
});

test('ko -> vi -> ko with the normal force=false path: superseded vi sends nothing; final ko; no stale reuse', async t => {
  const { client, server, mark } = setup(t);
  const a = client.syncPushDevice('ko');
  await until(() => server.posts.length === 1);
  const b = client.syncPushDevice('vi');
  const c = client.syncPushDevice('ko');
  server.posts[0].apply();
  await settle();
  // ko(1) was superseded by vi while in flight -> its success is not cached; ko(3) therefore sends again.
  await until(() => server.posts.length === 2);
  assert.deepEqual(server.posts.map(p => p.body.lang), ['ko', 'ko'], 'vi never sent');
  server.posts[1].apply();
  assert.deepEqual(await Promise.all([a, b, c]), ['on', 'on', 'on']);
  assert.equal(server.lang, 'ko');
  assert.equal(mark(), `8:ko:${ENDPOINT}`);
  // App re-entry with the same language inside the 10-minute window: reused, no request.
  assert.equal(await client.syncPushDevice('ko'), 'on');
  assert.equal(server.posts.length, 2);
  // ko -> vi -> ko where vi IS sent: the final ko is not answered from an old ko mark.
  const d = client.syncPushDevice('vi');
  await until(() => server.posts.length === 3);
  const e = client.syncPushDevice('ko');
  server.posts[2].apply();
  await until(() => server.posts.length === 4);
  assert.equal(server.posts[3].body.lang, 'ko');
  server.posts[3].apply();
  await Promise.all([d, e]);
  assert.equal(server.lang, 'ko');
});

test('answer lost after the server applied the change: no success is cached, the next sync sends again', async t => {
  const { client, server, mark } = setup(t);
  const first = client.syncPushDevice('vi');
  await until(() => server.posts.length === 1);
  server.posts[0].apply();
  assert.equal(await first, 'on');
  assert.equal(mark(), `8:vi:${ENDPOINT}`);
  const ko = client.syncPushDevice('ko');
  await until(() => server.posts.length === 2);
  assert.equal(mark(), null, 'the vi success is dropped before ko is sent');
  server.posts[1].lose(); // server now has ko, but the browser never learns it
  assert.equal(await ko, 'off');
  assert.equal(server.lang, 'ko');
  assert.equal(mark(), null, 'unclear outcome is not cached');
  // Switching back to vi within 10 minutes must NOT be answered from the earlier vi success.
  const back = client.syncPushDevice('vi');
  await until(() => server.posts.length === 3);
  server.posts[2].apply();
  assert.equal(await back, 'on');
  assert.equal(server.lang, 'vi');
});

test('turn off while a sync waits: the queued sync sends nothing; unsubscribe waits for the open request; old answer changes nothing', async t => {
  const { client, server, state, mark, store } = setup(t);
  const a = client.syncPushDevice('ko');
  await until(() => server.posts.length === 1);
  const b = client.syncPushDevice('vi'); // queued
  const off = client.disablePushOnThisDevice();
  await settle();
  assert.equal(server.posts.length, 1, 'unsubscribe does not overtake the open sync');
  assert.equal(store.get('baba_push_opt_in'), undefined, 'opt-out recorded immediately');
  server.posts[0].apply();
  await until(() => server.posts.length === 2);
  assert.equal(server.posts[1].body.action, 'unsubscribe', 'queued vi sync was dropped (operation changed)');
  server.posts[1].apply();
  assert.equal(await off, 'off');
  await Promise.all([a, b]);
  assert.equal(mark(), null, 'the old sync answer did not cache a success');
  assert.deepEqual(server.applied, [['sync', 'ko'], ['unsubscribe', null]]);
  assert.equal(state.unsubscribed, 1, 'only the turn-off unsubscribed locally');
});

test('turn on while a sync waits: queued sync dropped, subscribe sent after the open request, opt-in kept', async t => {
  const { client, server, store } = setup(t, { optIn: null });
  const a = client.syncPushDevice('ko');
  await until(() => server.posts.length === 1);
  const b = client.syncPushDevice('ko', true);
  const on = client.enablePushOnThisDevice({ publicKey: 'AQID', lang: 'vi' });
  await settle();
  assert.equal(server.posts.length, 1);
  // The old sync answers "missing" + no opt-in: it must NOT unsubscribe the device being turned on.
  server.posts[0].apply({ ok: true, available: true, device: 'missing' });
  await until(() => server.posts.length === 2);
  assert.deepEqual([server.posts[1].body.action, server.posts[1].body.lang], ['subscribe', 'vi']);
  server.posts[1].apply();
  assert.equal(await on, 'on');
  await Promise.all([a, b]);
  assert.equal(store.get('baba_push_opt_in'), '8');
  assert.equal(server.lang, 'vi');
  assert.equal(server.posts.length, 2, 'no extra request');
});

test('a late turn-on answer never re-enables after a newer turn-off', async t => {
  const { client, server, store } = setup(t, { optIn: null });
  const on = client.enablePushOnThisDevice({ publicKey: 'AQID', lang: 'ko' });
  await until(() => server.posts.length === 1);
  const off = client.disablePushOnThisDevice();
  server.posts[0].apply();
  await until(() => server.posts.length === 2);
  server.posts[1].apply();
  assert.equal(await on, 'user_changed');
  assert.equal(await off, 'off');
  assert.equal(store.get('baba_push_opt_in'), undefined, 'opt-out kept');
  assert.deepEqual(server.applied.map(x => x[0]), ['subscribe', 'unsubscribe']);
});

test('account switch and logout while syncs wait: nothing is sent for the previous account, nothing unsubscribed', async t => {
  const { client, server, state } = setup(t);
  const a = client.syncPushDevice('ko');
  await until(() => server.posts.length === 1);
  const queuedOld = client.syncPushDevice('vi'); // queued for user 8
  state.user = '9';
  const b = client.syncPushDevice('vi'); // user 9
  server.posts[0].apply({ ok: true, available: true, device: 'foreign' });
  assert.equal(await a, 'off');
  await until(() => server.posts.length === 2);
  assert.deepEqual(server.posts.map(p => [p.body.lang, p.body.expectUserId]), [['ko', 8], ['vi', 9]], 'user 8 vi never sent');
  assert.equal(state.unsubscribed, 0, 'old answer (foreign) did not unsubscribe the next account');
  // Logout while user 9's request is open and another sync is queued.
  const queued = client.syncPushDevice('ko');
  state.logout = true;
  await client.cleanupPushOnLogout();
  server.posts[1].apply();
  await Promise.all([queuedOld, b, queued]);
  await settle();
  assert.equal(server.posts.length, 2, 'nothing sent during logout');
  assert.equal(server.maxInFlight, 1);
});

test('PUSH_DEVICE_INIT: the retry runs inside the queue; a sync superseded during recovery does not retry', async t => {
  const { client, server } = setup(t);
  const ko = client.syncPushDevice('ko');
  await until(() => server.posts.length === 1);
  server.posts[0].init();
  await until(() => server.sessions.length === 1);
  const vi = client.syncPushDevice('vi');
  server.sessions[0].ok();
  await until(() => server.posts.length === 2);
  assert.deepEqual(server.posts.map(p => p.body.lang), ['ko', 'vi'], 'superseded ko retry skipped; vi follows');
  server.posts[1].apply();
  assert.deepEqual(await Promise.all([ko, vi]), ['on', 'on']);
  assert.equal(server.lang, 'vi');
  // Not superseded: exactly one retry after a real initialisation.
  const again = client.syncPushDevice('ko');
  await until(() => server.posts.length === 3);
  server.posts[2].init();
  await until(() => server.sessions.length === 2);
  server.sessions[1].ok();
  await until(() => server.posts.length === 4);
  server.posts[3].apply();
  assert.equal(await again, 'on');
  assert.equal(server.lang, 'ko');
  assert.equal(server.maxInFlight, 1);
});

test('normal use: one request per change, reuse window unchanged, duplicate calls share one request', async t => {
  const { client, server } = setup(t);
  const x = client.syncPushDevice('ko'); const y = client.syncPushDevice('ko');
  await until(() => server.posts.length === 1);
  server.posts[0].apply();
  assert.deepEqual(await Promise.all([x, y]), ['on', 'on']);
  for (let i = 0; i < 3; i++) assert.equal(await client.syncPushDevice('ko'), 'on');
  assert.equal(server.posts.length, 1, 'reloads within 10 minutes reuse the confirmed result');
});
