// DB-PERF-05-A-FINAL-2: logout fence for client /api/session checks (real modules, Node).
// Browser-level proof over real HTTP: tests/user-session-cookie-race-browser.test.mjs (S4*).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { loadTs } from './helpers/sales-auth-harness.mjs';

test('fence aborts registered checks before logout, refuses new ones, and a login ends it', () => {
  const fence = loadTs('lib/auth/session-logout-fence.ts');
  const events = []; const saved = globalThis.window;
  globalThis.window = { dispatchEvent: event => events.push(event.type) };
  try {
    const a = new AbortController(), b = new AbortController();
    fence.registerSessionCheck(a); const releaseB = fence.registerSessionCheck(b); releaseB();
    fence.beginSessionLogout();
    assert.equal(a.signal.aborted, true, 'in-flight check aborted');
    assert.equal(b.signal.aborted, false, 'a released check is untouched');
    assert.deepEqual(events, ['baba_logout_started']);
    assert.equal(fence.isSessionLogoutInProgress(), true);
    const late = new AbortController(); fence.registerSessionCheck(late);
    assert.equal(late.signal.aborted, true, 'no new check while logging out');
    fence.endSessionLogout();
    const next = new AbortController(); fence.registerSessionCheck(next);
    assert.equal(next.signal.aborted, false, 'after the next login checks work again');
  } finally { globalThis.window = saved; }
});

test('push PUSH_DEVICE_INIT recovery: an in-flight /api/session is cancelled by logout; none is sent during logout', async () => {
  const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/fence', unsubscribe: async () => true, toJSON: () => ({}) };
  const store = new Map();
  const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  const saved = { window: globalThis.window, fetch: globalThis.fetch, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator') };
  globalThis.window = { localStorage, isSecureContext: true, PushManager: function PushManager() {}, Notification: function Notification() {},
    matchMedia: () => ({ matches: false }), dispatchEvent: () => true };
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140', maxTouchPoints: 0,
    serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }) } }, configurable: true });
  const sessions = []; let posts = 0;
  globalThis.fetch = (url, init) => {
    if (url === '/api/session') {
      const entry = { aborted: Boolean(init?.signal?.aborted) }; sessions.push(entry);
      return new Promise((resolve, reject) => {
        if (entry.aborted) { reject(new DOMException('aborted', 'AbortError')); return; }
        init.signal.addEventListener('abort', () => { entry.aborted = true; reject(new DOMException('aborted', 'AbortError')); });
        entry.resolve = () => resolve(new Response('{}'));
      });
    }
    posts++;
    return Promise.resolve(Response.json({ ok: false, code: 'PUSH_DEVICE_INIT' }, { status: 409 }));
  };
  try {
    const fence = loadTs('lib/auth/session-logout-fence.ts');
    const client = loadTs('lib/notifications/push-client.ts', { './client.ts': { readCachedUserKey: () => '8' }, '../auth/session-logout-fence.ts': fence });
    const pending = client.disablePushOnThisDevice();
    for (let i = 0; i < 50 && sessions.length === 0; i++) await new Promise(r => setTimeout(r, 2));
    assert.equal(sessions.length, 1, 'recovery /api/session started');
    fence.beginSessionLogout();
    assert.equal(sessions[0].aborted, true, 'logout cancelled the recovery check before its response');
    await pending;
    const postsBefore = posts;
    await client.disablePushOnThisDevice();
    assert.equal(sessions.length, 2);
    assert.equal(sessions[1].aborted, true, 'during logout the recovery check is aborted before it is sent');
    assert.ok(posts > postsBefore);
  } finally {
    globalThis.window = saved.window; globalThis.fetch = saved.fetch;
    if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator); else delete globalThis.navigator;
  }
});

test('every client /api/session caller registers with the fence; logout starts the fence first', () => {
  for (const file of ['components/UserSessionRefresher.tsx', 'components/AttendanceSessionGuard.tsx', 'lib/notifications/push-client.ts']) {
    const source = readFileSync(file, 'utf8');
    assert.match(source, /registerSessionCheck\(/, file);
    assert.match(source, /fetch\("\/api\/session"/, file);
  }
  // No other client code calls /api/session (server routes and tests excluded).
  const found = execFileSync('git', ['grep', '-l', 'fetch("/api/session"', '--', 'app', 'components', 'lib'], { encoding: 'utf8' }).trim().split('\n').sort();
  assert.deepEqual(found, ['components/AttendanceSessionGuard.tsx', 'components/UserSessionRefresher.tsx', 'lib/notifications/push-client.ts']);
  const layout = readFileSync('app/(protected)/layout.tsx', 'utf8');
  assert.match(layout, /const handleLogout = async \(\) => \{[\s\S]*?beginSessionLogout\(\);[\s\S]*?await fetch\("\/api\/logout"/);
  assert.match(readFileSync('app/login/page.tsx', 'utf8'), /localStorage\.setItem\("baba_user"[\s\S]*?endSessionLogout\(\)/);
});
