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
  const state = { user, logout: false, subscribed: true, unsubscribed: 0, unsubscribeFails: false };
  const subscription = { endpoint: ENDPOINT, unsubscribe: async () => { if (state.unsubscribeFails) return false; state.unsubscribed++; state.subscribed = false; return true; }, toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: 'p', auth: 'a' } }) };
  const store = new Map(optIn ? [['baba_push_opt_in', optIn]] : []);
  const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  const saved = { window: globalThis.window, fetch: globalThis.fetch, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), Notification: globalThis.Notification };
  globalThis.window = { localStorage, isSecureContext: true, PushManager: function PushManager() {}, Notification: function Notification() {},
    matchMedia: () => ({ matches: false }), dispatchEvent: () => true };
  globalThis.Notification = { permission: 'granted', requestPermission: async () => 'granted' };
  const pushManager = { getSubscription: async () => (state.subscribed ? subscription : null), subscribe: async () => { state.subscribed = true; return subscription; } };
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/140', maxTouchPoints: 5,
    serviceWorker: { getRegistration: () => (state.holdRegistration ? new Promise(r => { state.releaseRegistration = () => r({ pushManager }); }) : Promise.resolve({ pushManager })), register: async () => ({ pushManager }), ready: Promise.resolve({}) } }, configurable: true });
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

test('turn off while a sync waits: local unsubscribe at once; queued sync dropped; server unsubscribe keeps its order', async t => {
  const { client, server, state, mark, store } = setup(t);
  const a = client.syncPushDevice('ko');
  await until(() => server.posts.length === 1);
  const b = client.syncPushDevice('vi'); // queued
  const off = await client.disablePushOnThisDeviceDetailed();
  assert.deepEqual([off.result, off.local], ['off', 'unsubscribed'], 'device off without waiting for the open sync');
  assert.equal(state.unsubscribed, 1);
  assert.equal(store.get('baba_push_opt_in'), undefined, 'opt-out recorded immediately');
  await settle();
  assert.equal(server.posts.length, 1, 'server unsubscribe does not overtake the open sync');
  server.posts[0].apply();
  await until(() => server.posts.length === 2);
  assert.equal(server.posts[1].body.action, 'unsubscribe', 'queued vi sync was dropped (operation changed)');
  server.posts[1].apply();
  assert.equal(await off.server, 'revoked');
  await Promise.all([a, b]);
  assert.equal(mark(), null, 'the old sync answer did not cache a success');
  assert.deepEqual(server.applied, [['sync', 'ko'], ['unsubscribe', null]]);
  assert.equal(state.unsubscribed, 1, 'only the turn-off unsubscribed locally');
});

test('09-FINAL: sync open for 300 s -> turn off is immediate, stays off after the late answer, re-enable works', async t => {
  const { client, server, state, mark, store } = setup(t);
  const old = client.syncPushDevice('ko');
  await until(() => server.posts.length === 1);
  t.mock.timers.tick(300000); await settle();
  const off = await client.disablePushOnThisDeviceDetailed();
  assert.deepEqual([off.result, off.local], ['off', 'unsubscribed'], 'OFF does not depend on the 300 s request');
  assert.equal(state.subscribed, false, 'browser subscription really removed');
  // Panel check (same path as PushDeviceSettings): no subscription -> "off" at once, no request.
  assert.equal(await client.syncPushDevice('ko', true), 'off');
  assert.equal(server.posts.length, 1, 'only the old sync is open; the server unsubscribe still waits its turn');
  // The old request finally answers "registered": nothing is re-enabled or cached.
  server.posts[0].apply();
  await old;
  await until(() => server.posts.length === 2);
  assert.equal(server.posts[1].body.action, 'unsubscribe');
  server.posts[1].apply();
  assert.equal(await off.server, 'revoked');
  assert.deepEqual([state.subscribed, store.get('baba_push_opt_in'), mark(), server.row], [false, undefined, null, 'revoked'], 'still off');
  assert.equal(await client.syncPushDevice('ko'), 'off');
  assert.equal(server.posts.length, 2, 'no subscribe / re-register after the late answer');
  // Re-enable afterwards works normally.
  const on = client.enablePushOnThisDevice({ publicKey: 'AQID', lang: 'vi' });
  await until(() => server.posts.length === 3);
  assert.deepEqual([server.posts[2].body.action, server.posts[2].body.lang], ['subscribe', 'vi']);
  server.posts[2].apply();
  assert.equal(await on, 'on');
  assert.deepEqual([state.subscribed, store.get('baba_push_opt_in'), server.row, server.lang], [true, '8', 'active', 'vi']);
});

test('09-FINAL: re-enable while the server unsubscribe is still queued: the old OFF is skipped, ON stays active', async t => {
  const { client, server, store } = setup(t);
  const old = client.syncPushDevice('ko');
  await until(() => server.posts.length === 1);
  const off = await client.disablePushOnThisDeviceDetailed();
  assert.equal(off.result, 'off');
  const on = client.enablePushOnThisDevice({ publicKey: 'AQID', lang: 'ko' });
  await settle();
  assert.equal(server.posts.length, 1);
  server.posts[0].apply(); await old;
  await until(() => server.posts.length === 2);
  server.posts[1].apply();
  assert.equal(await on, 'on');
  assert.equal(await off.server, 'skipped', 'newer turn-on owns the device: the old unsubscribe is not sent');
  await settle();
  assert.deepEqual(server.applied.map(x => x[0]), ['sync', 'subscribe']);
  assert.deepEqual([server.row, store.get('baba_push_opt_in')], ['active', '8']);
});

test('09-FINAL op stamp: a newer ON (other tab, same endpoint) completes, then the delayed old OFF resumes -> it changes nothing', async t => {
  const { client, server, state, store, mark } = setup(t);
  const old = client.syncPushDevice('ko');
  await until(() => server.posts.length === 1);
  state.unsubscribeFails = true; // endpoint stays the same, as a later ON in another tab would reuse it
  let offDone = null; const off = client.disablePushOnThisDeviceDetailed().then(o => (offDone = o));
  await settle();
  assert.equal(store.get('baba_push_opt_in'), undefined);
  // Another tab of the same account turns the device ON and finishes (shared op stamp, opt-in, cache).
  store.set('baba_push_op', 'other-tab-on'); store.set('baba_push_opt_in', '8');
  store.set('baba_push_synced', JSON.stringify({ key: `8:ko:${ENDPOINT}`, state: 'on', at: Date.now() }));
  server.row = 'active';
  // The delayed old OFF resumes when the earlier sync settles.
  server.posts[0].apply(); await old;
  await until(() => offDone !== null);
  await settle();
  assert.equal(server.posts.length, 1, 'old server unsubscribe not sent');
  assert.deepEqual([offDone.result, offDone.local, await offDone.server], ['error', 'failed', 'skipped'], 'not reported as off');
  assert.deepEqual([server.row, store.get('baba_push_opt_in'), mark()], ['active', '8', `8:ko:${ENDPOINT}`], 'newer ON, opt-in and cache kept');
  await off;
});

test('09-FINAL op stamp: a newer ON completes while the old OFF is still reading the subscription -> opt-in, cache and subscription kept', async t => {
  const { client, server, state, store, mark } = setup(t);
  state.holdRegistration = true;
  const off = client.disablePushOnThisDeviceDetailed();
  await until(() => typeof state.releaseRegistration === 'function');
  store.set('baba_push_op', 'other-tab-on'); store.set('baba_push_opt_in', '8');
  store.set('baba_push_synced', JSON.stringify({ key: `8:ko:${ENDPOINT}`, state: 'on', at: Date.now() }));
  state.holdRegistration = false; state.releaseRegistration();
  const outcome = await off;
  await settle();
  assert.deepEqual([outcome.result, outcome.local, outcome.server], ['error', 'not_current', null]);
  assert.deepEqual([store.get('baba_push_opt_in'), mark(), state.unsubscribed, server.posts.length], ['8', `8:ko:${ENDPOINT}`, 0, 0]);
});

test('09-FINAL: repeated turn-off sends one server unsubscribe; local failure is "off" only after server confirmation', async t => {
  const { client, server, state } = setup(t);
  const old = client.syncPushDevice('ko');
  await until(() => server.posts.length === 1);
  state.unsubscribeFails = true;
  let first = null; const p1 = client.disablePushOnThisDeviceDetailed().then(o => (first = o));
  await settle(); // first turn-off reached its (failed) local step and waits for the server
  const p2 = client.disablePushOnThisDeviceDetailed(); // repeated click while the server unsubscribe is pending
  await settle();
  assert.equal(first, null, 'local unsubscribe failed: not reported as off while the server has not confirmed');
  server.posts[0].apply(); await old;
  await until(() => server.posts.length === 2);
  server.posts[1].apply();
  const [o1, o2] = await Promise.all([p1, p2]);
  assert.deepEqual([o1.result, o1.local, o2.result], ['off', 'failed', 'off']);
  await settle();
  assert.equal(server.posts.filter(p => p.body.action === 'unsubscribe').length, 1, 'no duplicate server unsubscribe');
  // Both fail -> error, never shown as off.
  const fail = client.disablePushOnThisDeviceDetailed();
  await until(() => server.posts.length === 3);
  server.posts[2].apply({ ok: false, code: 'X' });
  const o3 = await fail;
  assert.deepEqual([o3.result, o3.local, await o3.server], ['error', 'failed', 'failed']);
  // The repeated click (newer OFF) owned the pending request, so it was still sent once (checked above).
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
