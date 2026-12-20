// BABA-NOTIFICATION-09-A-2: device push language follows the latest app language even when sync
// answers are slow or the server applies requests out of order (real push-client module, Node).
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTs } from './helpers/sales-auth-harness.mjs';

function setup(userKey = { value: '8' }) {
  const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/lang', unsubscribe: async () => true, toJSON: () => ({}) };
  const store = new Map([['baba_push_opt_in', '8']]);
  const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  const saved = { window: globalThis.window, fetch: globalThis.fetch, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), Notification: globalThis.Notification };
  globalThis.window = { localStorage, isSecureContext: true, PushManager: function PushManager() {}, Notification: function Notification() {},
    matchMedia: () => ({ matches: false }), dispatchEvent: () => true };
  globalThis.Notification = { permission: 'granted' };
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/140', maxTouchPoints: 5,
    serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }) } }, configurable: true });
  // Test-controlled server: each POST is held until the test applies it; applied order = server order.
  const server = { lang: null, inFlight: 0, maxInFlight: 0, posts: [] };
  globalThis.fetch = (url, init) => {
    const body = JSON.parse(init.body);
    const entry = { body };
    server.posts.push(entry); server.inFlight++; server.maxInFlight = Math.max(server.maxInFlight, server.inFlight);
    return new Promise(resolve => {
      entry.apply = () => {
        server.lang = body.lang; server.inFlight--;
        resolve(Response.json({ ok: true, available: true, device: 'registered' }));
      };
    });
  };
  const client = loadTs('lib/notifications/push-client.ts', {
    './client.ts': { readCachedUserKey: () => userKey.value },
    '../auth/session-logout-fence.ts': { isSessionLogoutInProgress: () => false, registerSessionCheck: () => () => {} },
  });
  const restore = () => {
    globalThis.window = saved.window; globalThis.fetch = saved.fetch; globalThis.Notification = saved.Notification;
    if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator); else delete globalThis.navigator;
  };
  return { client, server, store, restore };
}
const until = async cond => { for (let i = 0; i < 200 && !cond(); i++) await new Promise(r => setTimeout(r, 2)); assert.ok(cond(), 'condition reached'); };
const settle = () => new Promise(r => setTimeout(r, 20));

test('ko -> vi while the ko sync is still pending: never two syncs in flight, the latest language wins', async () => {
  const { client, server, restore } = setup();
  try {
    const ko = client.syncPushDevice('ko');
    await until(() => server.posts.length === 1);
    const vi = client.syncPushDevice('vi');
    await settle();
    assert.equal(server.posts.length, 1, 'vi waits for the in-flight ko request instead of overlapping it');
    // Even if the vi request could have been applied first, it is only sent after ko was applied.
    server.posts[0].apply();
    await until(() => server.posts.length === 2);
    server.posts[1].apply();
    assert.deepEqual(await Promise.all([ko, vi]), ['on', 'on']);
    assert.equal(server.lang, 'vi', 'server device language = latest app language');
    assert.equal(server.maxInFlight, 1);
    assert.deepEqual(server.posts.map(p => [p.body.action, p.body.lang, p.body.expectUserId]), [['sync', 'ko', 8], ['sync', 'vi', 8]]);
  } finally { restore(); }
});

test('ko -> vi -> ko quickly: the superseded middle sync sends nothing; final language ko; repeated same language is reused', async () => {
  const { client, server, restore } = setup();
  try {
    const first = client.syncPushDevice('ko');
    await until(() => server.posts.length === 1);
    const middle = client.syncPushDevice('vi');
    const last = client.syncPushDevice('ko', true);
    server.posts[0].apply();
    await until(() => server.posts.length === 2);
    server.posts[1].apply();
    assert.deepEqual(await Promise.all([first, middle, last]), ['on', 'on', 'on'], 'superseded caller gets the newest result');
    assert.deepEqual(server.posts.map(p => p.body.lang), ['ko', 'ko'], 'vi was superseded before it was sent');
    assert.equal(server.lang, 'ko');
    // App re-entry with the same language inside the reuse window: no extra request.
    assert.equal(await client.syncPushDevice('ko'), 'on');
    assert.equal(server.posts.length, 2);
    // Re-entry after a language change: one request with the new language.
    const again = client.syncPushDevice('vi');
    await until(() => server.posts.length === 3);
    server.posts[2].apply();
    assert.equal(await again, 'on');
    assert.equal(server.lang, 'vi');
  } finally { restore(); }
});

test('account switch while a sync is pending: the queued sync of the new account carries only its own id', async () => {
  const user = { value: '8' };
  const { client, server, restore } = setup(user);
  try {
    const a = client.syncPushDevice('ko');
    await until(() => server.posts.length === 1);
    user.value = '9';
    const b = client.syncPushDevice('vi');
    server.posts[0].apply();
    assert.equal(await a, 'off', 'answer for the previous account is not applied locally');
    await until(() => server.posts.length === 2);
    server.posts[1].apply();
    await b;
    assert.deepEqual(server.posts.map(p => [p.body.lang, p.body.expectUserId]), [['ko', 8], ['vi', 9]]);
    assert.equal(server.maxInFlight, 1);
  } finally { restore(); }
});
