// DB-PERF-05-A-FINAL: cookie races of the common session refresh over REAL HTTP.
// Isolated Next production builds of the real protected layout + the real /api/session, /api/login,
// /api/logout and /api/me routes, real signed sessions, PGlite users + real notification/push
// migrations. A local proxy between the browser and Next holds whole /api/session responses
// (status, headers incl. Set-Cookie, body) until the test releases them, so the browser applies
// cookies exactly when the test decides. Same scenarios run against the pre-change code
// (origin/main 9ed3e7d7), the previous review commit (c6f8ccf5) and the current tree
// (refresher, protected layout and attendance guard swapped per variant; the real login page);
// results are written for review.
// No repository .env, no external host, no production data.
// Test binaries: npm.cmd --cache .local/npm-cache install --prefix .local/browser-qa --no-audit --no-fund playwright@1.65.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync, openSync, closeSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { createServerSessionToken } from '../lib/auth/session-token.ts';
import { baseSql, currentNotificationMigration } from './helpers/notification-fixture.mjs';

const enabled = existsSync(path.resolve('.local/browser-qa/node_modules/playwright/index.mjs'));
const DAY = 24 * 60 * 60;
const BASELINE = process.env.REFRESHER_BASELINE_REF || '9ed3e7d7c79b3c3ca6a39456f0a9737c3cb91e61';
const PREVIOUS = 'c6f8ccf543697f85c0e32d958721089b866164d8';
const show = (ref, file) => execFileSync('git', ['show', `${ref}:${file}`], { encoding: 'utf8' });
const decode = value => { try { return JSON.parse(Buffer.from(String(value).split('.')[0], 'base64url').toString('utf8')); } catch { return null; } };

test('session refresh cookie races over real HTTP: baseline, previous and current', { timeout: 1200000, skip: !enabled }, async t => {
  const root = process.cwd(); const work = path.resolve('.local/db-perf-05-a/cookie-race');
  mkdirSync(path.join(work, 'tmp'), { recursive: true });
  const files = ['components/UserSessionRefresher.tsx', 'app/(protected)/layout.tsx', 'components/AttendanceSessionGuard.tsx'];
  const variants = {
    baseline: files.map(file => show(BASELINE, file)),
    previous: files.map(file => show(PREVIOUS, file)),
    current: files.map(file => readFileSync(file, 'utf8')),
  };
  const attendanceLayout = readFileSync('app/(protected)/attendance/layout.tsx', 'utf8');

  const db = new PGlite();
  await db.exec(baseSql); await db.exec(currentNotificationMigration);
  await db.exec(`alter table public.users add column password text; update public.users set password = 'pw' || id;`);
  const exec = async (fn, args) => {
    const entries = Object.entries(args);
    await db.exec('set role service_role');
    try {
      const sql = `select public.${fn}(${entries.map(([k], i) => `${k} => $${i + 1}`).join(',')}) data`;
      return (await db.query(sql, entries.map(([, v]) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v)))).rows[0].data;
    } finally { await db.exec('reset role'); }
  };
  const rpcLog = [];
  let queue = Promise.resolve();
  const transport = http.createServer((req, res) => {
    queue = queue.then(async () => {
      res.setHeader('Content-Type', 'application/json');
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/rest/v1/users') {
          const where = []; const values = [];
          for (const [key, raw] of url.searchParams) {
            if (key === 'select' || !raw.startsWith('eq.')) continue;
            if (!/^[a-z_]+$/.test(key)) throw new Error('bad column');
            values.push(raw.slice(3)); where.push(`${key}::text = $${values.length}`);
          }
          const rows = (await db.query(`select id,username,name,full_name,role,part,position,is_active,app_login_enabled from public.users${where.length ? ' where ' + where.join(' and ') : ''}`, values)).rows;
          res.end(JSON.stringify(rows)); return;
        }
        const fn = url.pathname.replace('/rest/v1/rpc/', '');
        let text = ''; for await (const chunk of req) text += chunk;
        if (!/^notification_[a-z_]+_v1$/.test(fn)) { res.statusCode = 404; res.end('{}'); return; }
        rpcLog.push(fn);
        res.end(JSON.stringify(await exec(fn, JSON.parse(text || '{}'))));
      } catch (e) { res.statusCode = 400; res.end(JSON.stringify({ code: e.code ?? 'XX000', message: 'offline fixture error' })); }
    }).catch(() => { res.statusCode = 500; res.end('{}'); });
  });
  await new Promise(resolve => transport.listen(0, '127.0.0.1', resolve));
  const secret = 'offline-session-race-browser-secret-0123456789'; const oldSecret = process.env.BABA_SESSION_SECRET;
  process.env.BABA_SESSION_SECRET = secret;
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    TEMP: path.join(work, 'tmp'), TMP: path.join(work, 'tmp'), NEXT_TELEMETRY_DISABLED: '1',
    NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${transport.address().port}`, SUPABASE_SERVICE_ROLE_KEY: 'offline-synthetic-key',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'offline-synthetic-key', BABA_SESSION_SECRET: secret };
  const next = path.resolve('node_modules/next/dist/bin/next');
  const { chromium } = await import(pathToFileURL(path.resolve('.local/browser-qa/node_modules/playwright/index.mjs')).href);
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const results = {};
  let server = null, proxy = null;
  try {
    for (const [variant, [refresher, layout, guard]] of Object.entries(variants)) {
      const preview = path.join(work, variant, 'preview');
      const put = (file, text) => { const target = path.join(preview, file); mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, text); };
      put('package.json', JSON.stringify({ name: `baba-session-race-${variant}`, private: true, version: '1.0.0' }));
      put('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', lib: ['dom', 'esnext'], strict: true, noEmit: true, skipLibCheck: true,
        esModuleInterop: true, module: 'esnext', moduleResolution: 'bundler', jsx: 'react-jsx', resolveJsonModule: true, allowImportingTsExtensions: true,
        baseUrl: root, paths: { '@/*': ['./*'] }, plugins: [{ name: 'next' }] }, include: ['**/*.ts', '**/*.tsx', '.next/types/**/*.ts'], exclude: ['node_modules'] }));
      put('next.config.mjs', 'export default { devIndicators:false, experimental:{externalDir:true} };');
      put('postcss.config.mjs', readFileSync('postcss.config.mjs', 'utf8'));
      put('app/layout.tsx', `import {LanguageProvider} from '@/lib/language-context';import '@/app/globals.css';
        export default function Layout({children}:{children:React.ReactNode}){return <html><body><LanguageProvider>{children}</LanguageProvider></body></html>}`);
      // The variant's protected layout, refresher and attendance guard; everything else is the current tree.
      assert.match(layout, /import UserSessionRefresher from "@\/components\/UserSessionRefresher";/);
      put('app/(protected)/UserSessionRefresherVariant.tsx', refresher);
      put('app/(protected)/layout.tsx', layout.replace('import UserSessionRefresher from "@/components/UserSessionRefresher";',
        'import UserSessionRefresher from "./UserSessionRefresherVariant";'));
      put('app/(protected)/attendance/AttendanceSessionGuardVariant.tsx', guard);
      put('app/(protected)/attendance/layout.tsx', attendanceLayout.replace('import AttendanceSessionGuard from "@/components/AttendanceSessionGuard";',
        'import AttendanceSessionGuard from "./AttendanceSessionGuardVariant";'));
      put('app/(protected)/attendance/page.tsx', `export default function Attendance(){return <main style={{padding:16}}><h1>Attendance page</h1></main>}`);
      put('app/(protected)/inventory/page.tsx', `export default function Inventory(){return <main style={{padding:16}}><h1>Inventory page</h1></main>}`);
      put('app/(protected)/work/page.tsx', `import Link from 'next/link';export default function Work(){return <main style={{padding:16}}><h1>Business page</h1><Link href="/work2">next</Link></main>}`);
      put('app/(protected)/work2/page.tsx', `export default function Work2(){return <main style={{padding:16}}><h1>Second page</h1></main>}`);
      put('app/login/page.tsx', readFileSync('app/login/page.tsx', 'utf8'));
      for (const route of ['session/route.ts', 'login/route.ts', 'logout/route.ts', 'me/route.ts']) put('app/api/' + route, readFileSync('app/api/' + route, 'utf8'));
      if (!existsSync(path.join(preview, 'node_modules'))) symlinkSync(path.join(root, 'node_modules'), path.join(preview, 'node_modules'), 'junction');
      const buildLog = path.join(work, `${variant}-build.log`); const descriptor = openSync(buildLog, 'w');
      const build = spawnSync(process.execPath, [next, 'build', '--webpack'], { cwd: preview, env, windowsHide: true, stdio: ['ignore', descriptor, descriptor], timeout: 300000 });
      closeSync(descriptor);
      assert.equal(build.status, 0, readFileSync(buildLog, 'utf8').slice(-6000));
      t.diagnostic(`${variant}: isolated Next production build PASS`);

      const nextPort = await freePort();
      const serverLog = openSync(path.join(work, `${variant}-server.log`), 'w');
      server = spawn(process.execPath, [next, 'start', '--hostname', '127.0.0.1', '--port', String(nextPort)], { cwd: preview, env, windowsHide: true, stdio: ['ignore', serverLog, serverLog] });
      closeSync(serverLog);
      // Holding proxy (browser -> proxy -> Next).
      const hold = { paths: new Set(), fail: new Set(), held: [], log: [] };
      proxy = http.createServer((req, res) => {
        const pathname = new URL(req.url, 'http://x').pathname;
        const entry = { pathname, method: req.method, aborted: false, delivered: false, setCookie: [] };
        hold.log.push(entry);
        if (hold.fail.has(pathname)) { entry.failed = true; req.socket.destroy(); return; }
        res.on('close', () => { if (!res.writableEnded) entry.aborted = true; });
        const upstream = http.request({ host: '127.0.0.1', port: nextPort, path: req.url, method: req.method, headers: req.headers }, upRes => {
          const chunks = []; upRes.on('data', c => chunks.push(c));
          upRes.on('end', () => {
            entry.status = upRes.statusCode; entry.setCookie = [].concat(upRes.headers['set-cookie'] ?? []);
            entry.send = () => {
              if (res.destroyed || entry.aborted) return false;
              res.writeHead(upRes.statusCode, upRes.headers); res.end(Buffer.concat(chunks)); entry.delivered = true; return true;
            };
            if (hold.paths.has(pathname)) hold.held.push(entry); else entry.send();
          });
        });
        upstream.on('error', () => { if (!res.destroyed) { res.statusCode = 502; res.end(); } });
        req.pipe(upstream);
      });
      await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${proxy.address().port}`;
      for (let n = 0; n < 300; n++) { try { if ((await fetch(origin + '/login')).ok) break; } catch {} await sleep(50); }

      const now = Math.floor(Date.now() / 1000);
      // Sessions inside the 7-day refresh window: /api/session re-issues baba_session (Set-Cookie).
      const refreshableToken = uid => createServerSessionToken(uid, now - 24 * DAY);
      const userRow = async id => (await db.query('select id,username,name,role,part,position from public.users where id=$1', [id])).rows[0];
      async function open(uid, { token = refreshableToken(uid), target = '/work' } = {}) {
        const context = await browser.newContext({ viewport: { width: 390, height: 800 } });
        await context.addCookies([{ name: 'baba_session', value: token, url: origin }]);
        const user = { ...(await userRow(uid)), language: 'ko' };
        await context.addInitScript(user => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('baba_user', JSON.stringify(user)); sessionStorage.setItem('seeded', '1'); } }, user);
        const page = await context.newPage(); page.on('dialog', d => d.accept().catch(() => {}));
        await page.route('**/*', route => new URL(route.request().url()).hostname !== '127.0.0.1' ? route.abort() : route.continue());
        await page.goto(origin + target);
        return { context, page };
      }
      const waitHeld = async (n, label) => { for (let i = 0; i < 400 && hold.held.length < n; i++) await sleep(25); assert.ok(hold.held.length >= n, `${variant} ${label}: held ${hold.held.length}/${n}`); };
      const sessionCookie = async context => (await context.cookies(origin)).find(c => c.name === 'baba_session' && c.value) ?? null;
      const meId = async context => { const r = await context.request.get(origin + '/api/me'); return r.status() === 200 ? (await r.json()).user.id : r.status(); };
      const loginInNewTab = async (context, uid) => {
        const page2 = await context.newPage(); await page2.goto(origin + '/login');
        await page2.evaluate(async uid => {
          const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u' + uid, password: 'pw' + uid }) });
          const result = await res.json(); if (!result.ok) throw new Error('login failed');
          localStorage.setItem('baba_user', JSON.stringify(result.user));
        }, uid);
        return page2;
      };
      const logoutViaUi = async page => {
        await page.locator('header svg').last().click();
        await page.getByRole('button', { name: '로그아웃' }).click();
        await page.waitForURL(/\/login$/, { timeout: 15000 });
      };
      const reset = () => { hold.paths.clear(); hold.fail.clear(); hold.held.length = 0; hold.log.length = 0; };
      const sessionsSince = index => hold.log.slice(index).filter(e => e.pathname === '/api/session').length;
      const cachedUserId = page => page.evaluate(() => JSON.parse(localStorage.getItem('baba_user') || 'null')?.id ?? null);
      const openMenuAndLogout = async page => {
        await page.locator('header svg').last().click();
        await page.getByRole('button', { name: '로그아웃' }).click();
      };
      const sessionRequests = () => hold.log.filter(e => e.pathname === '/api/session').length;
      const r = results[variant] = {};

      // S1: logout while the refresher's check is in flight; the response arrives after the
      // logout finished (page already on /login).
      await t.test(`${variant} S1 logout, then late session response`, async () => {
        reset(); hold.paths.add('/api/session');
        const { context, page } = await open(1);
        await waitHeld(1, 'S1');
        assert.ok(hold.held[0].setCookie.some(c => c.startsWith('baba_session=') && !c.startsWith('baba_session=;')), 'held response re-issues the session cookie');
        await logoutViaUi(page);
        await sleep(200);
        const aborted = hold.held[0].aborted; hold.held[0].send(); await sleep(300);
        r.S1 = { refresherRequestAborted: aborted, lateResponseDelivered: hold.held[0].delivered,
          sessionCookieAfterLogout: Boolean(await sessionCookie(context)), meAfterLogout: await meId(context) };
        await context.close();
      });

      // S2: another tab logs in as B while A's check is in flight; A's late response arrives after.
      await t.test(`${variant} S2 other-tab account switch A -> B`, async () => {
        reset(); hold.paths.add('/api/session');
        const { context, page } = await open(1);
        await waitHeld(1, 'S2');
        await loginInNewTab(context, 5);
        await sleep(200);
        const aborted = hold.held[0].aborted; hold.held[0].send(); await sleep(400);
        r.S2 = { refresherRequestAborted: aborted, lateResponseDelivered: hold.held[0].delivered,
          serverActorAfter: await meId(context), tab1CachedUserId: await page.evaluate(() => JSON.parse(localStorage.getItem('baba_user') || 'null')?.id ?? null) };
        await context.close();
      });

      // S3: A's session is no longer valid (401 clears the cookie); B logs in from another tab
      // before A's 401 arrives.
      await t.test(`${variant} S3 late 401 after another tab logged in as B`, async () => {
        reset(); hold.paths.add('/api/session');
        const { context, page } = await open(1, { token: 'invalid.token' });
        await waitHeld(1, 'S3');
        assert.equal(hold.held[0].status, 401);
        await loginInNewTab(context, 5);
        await sleep(200);
        const aborted = hold.held[0].aborted; hold.held[0].send(); await sleep(600);
        r.S3 = { refresherRequestAborted: aborted, lateResponseDelivered: hold.held[0].delivered,
          serverActorAfter: await meId(context), tab1Url: new URL(page.url()).pathname,
          cachedUserId: await page.evaluate(() => JSON.parse(localStorage.getItem('baba_user') || 'null')?.id ?? null) };
        await context.close();
      });

      // S4 (residual, pre-existing): the logout response and the session response arrive
      // back-to-back, before the layout unmounts.
      await t.test(`${variant} S4 logout and session responses back-to-back`, async () => {
        reset(); hold.paths.add('/api/session');
        const { context, page } = await open(1);
        await waitHeld(1, 'S4');
        hold.paths.add('/api/logout');
        const mark = hold.log.length;
        await openMenuAndLogout(page);
        await waitHeld(2, 'S4 logout');
        const logout = hold.held.find(e => e.pathname === '/api/logout'); const session = hold.held.find(e => e.pathname === '/api/session');
        const abortedBeforeLogoutResponse = session.aborted;
        logout.send(); session.send();
        await page.waitForURL(/\/login$/, { timeout: 15000 }).catch(() => {});
        await sleep(300);
        r.S4 = { refresherRequestAborted: abortedBeforeLogoutResponse, lateResponseDelivered: session.delivered,
          sessionCookieAfterLogout: Boolean(await sessionCookie(context)), meAfterLogout: await meId(context),
          cachedUserAfter: await cachedUserId(page), newSessionRequestsDuringLogout: sessionsSince(mark) };
        await context.close();
      });

      // S4r: reversed order: the session response is released first, then the logout response.
      await t.test(`${variant} S4r session response then logout response`, async () => {
        reset(); hold.paths.add('/api/session');
        const { context, page } = await open(1);
        await waitHeld(1, 'S4r');
        hold.paths.add('/api/logout');
        await openMenuAndLogout(page);
        await waitHeld(2, 'S4r logout');
        const logout = hold.held.find(e => e.pathname === '/api/logout'); const session = hold.held.find(e => e.pathname === '/api/session');
        const aborted = session.aborted;
        session.send(); await sleep(150); logout.send();
        await page.waitForURL(/\/login$/, { timeout: 15000 }).catch(() => {});
        await sleep(300);
        r.S4r = { refresherRequestAborted: aborted, lateResponseDelivered: session.delivered,
          sessionCookieAfterLogout: Boolean(await sessionCookie(context)), meAfterLogout: await meId(context), cachedUserAfter: await cachedUserId(page) };
        await context.close();
      });

      // S4d: the logout request is slow; focus, background return and in-app navigation happen
      // while it is pending (the earlier check already completed).
      await t.test(`${variant} S4d focus, visibility and navigation during a slow logout`, async () => {
        reset();
        const { context, page } = await open(1);
        await sleep(600);
        hold.paths.add('/api/logout'); hold.paths.add('/api/session');
        const mark = hold.log.length;
        await openMenuAndLogout(page);
        await waitHeld(1, 'S4d logout');
        await page.evaluate(() => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); });
        await page.evaluate(() => document.querySelector('a[href="/work2"]')?.click());
        await page.waitForURL(/work2/, { timeout: 5000 }).catch(() => {});
        await sleep(400);
        const during = sessionsSince(mark);
        hold.held.filter(e => e.pathname === '/api/session').forEach(e => e.send());
        hold.held.find(e => e.pathname === '/api/logout').send();
        await page.waitForURL(/\/login$/, { timeout: 15000 }).catch(() => {});
        await sleep(300);
        r.S4d = { newSessionRequestsDuringLogout: during, sessionCookieAfterLogout: Boolean(await sessionCookie(context)),
          meAfterLogout: await meId(context), cachedUserAfter: await cachedUserId(page) };
        await context.close();
      });

      // S4f: the logout request fails (network error): local cleanup and the move to /login still
      // happen (existing contract); the server never cleared the cookie in this case.
      await t.test(`${variant} S4f logout request network failure`, async () => {
        reset(); hold.paths.add('/api/session');
        const { context, page } = await open(1);
        await waitHeld(1, 'S4f');
        hold.fail.add('/api/logout');
        const mark = hold.log.length;
        await openMenuAndLogout(page);
        await page.waitForURL(/\/login$/, { timeout: 15000 }).catch(() => {});
        const aborted = hold.held[0].aborted; hold.held[0].send(); await sleep(300);
        r.S4f = { onLoginPage: new URL(page.url()).pathname === '/login', cachedUserAfter: await cachedUserId(page),
          refresherRequestAborted: aborted, newSessionRequestsDuringLogout: sessionsSince(mark),
          sessionCookieAfterLogout: Boolean(await sessionCookie(context)), meAfterLogout: await meId(context) };
        await context.close();
      });

      // S4g: attendance guard check in flight; logout and guard responses arrive back-to-back.
      await t.test(`${variant} S4g attendance guard check and logout`, async () => {
        reset(); hold.paths.add('/api/session');
        const { context, page } = await open(1, { target: '/attendance' });
        await waitHeld(1, 'S4g');
        hold.paths.add('/api/logout');
        await openMenuAndLogout(page);
        await waitHeld(2, 'S4g logout');
        const logout = hold.held.find(e => e.pathname === '/api/logout'); const guard = hold.held.find(e => e.pathname === '/api/session');
        const aborted = guard.aborted;
        logout.send(); guard.send();
        await page.waitForURL(/\/login$/, { timeout: 15000 }).catch(() => {});
        await sleep(300);
        r.S4g = { guardRequestAborted: aborted, lateResponseDelivered: guard.delivered,
          sessionCookieAfterLogout: Boolean(await sessionCookie(context)), meAfterLogout: await meId(context), cachedUserAfter: await cachedUserId(page) };
        await context.close();
      });

      // S5: push device initialisation: the refresher's mount check and the push-client recovery
      // call (/api/session, as lib/notifications/push-client.ts does on PUSH_DEVICE_INIT) overlap.
      await t.test(`${variant} S5 push device init overlaps the refresher check`, async () => {
        reset(); hold.paths.add('/api/session');
        const { context, page } = await open(1);
        await waitHeld(1, 'S5');
        const recovery = page.evaluate(() => fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' }).then(r => r.status));
        await waitHeld(2, 'S5 recovery');
        hold.held[1].send(); await recovery; hold.held[0].send(); await sleep(300);
        const cookies = await context.cookies(origin);
        const device = decode(cookies.find(c => c.name === 'baba_push_device')?.value);
        const session = decode(cookies.find(c => c.name === 'baba_session')?.value);
        hold.paths.clear();
        const after = await page.evaluate(() => fetch('/api/session', { cache: 'no-store' }).then(r => r.status));
        r.S5 = { refresherRequestAborted: hold.held[0].aborted, sessionRequests: sessionRequests(),
          deviceMatchesSession: Boolean(device && session && device.u === Number(session.uid) && device.i === session.iat),
          pushCookieReissuedAfter: hold.log.filter(e => e.pathname === '/api/session').at(-1).setCookie.some(c => c.startsWith('baba_push_device=')), afterStatus: after };
        await context.close();
      });

      // S6: logout and same-user re-login in the same tab: the new session is confirmed at once.
      await t.test(`${variant} S6 same-user re-login confirms the new session`, async () => {
        reset();
        const { context, page } = await open(1);
        await sleep(500);
        await logoutViaUi(page);
        const before = sessionRequests();
        await page.evaluate(async () => {
          const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'u1', password: 'pw1' }) });
          localStorage.setItem('baba_user', JSON.stringify((await res.json()).user));
        });
        await page.goto(origin + '/work'); await sleep(800);
        r.S6 = { sessionRequestsAfterRelogin: sessionRequests() - before, serverActor: await meId(context) };
        await context.close();
      });

      // S6b: logout, then re-login through the real login page in the same document (no reload):
      // the new protected layout confirms the session (the logout fence must not stay closed).
      await t.test(`${variant} S6b same-document re-login through the login page`, async () => {
        reset();
        const { context, page } = await open(8);
        await sleep(600);
        await logoutViaUi(page);
        const mark = hold.log.length;
        await page.locator('input').nth(0).fill('u8');
        await page.locator('input').nth(1).fill('pw8');
        await page.locator('input').nth(1).press('Enter');
        await page.waitForURL(/\/inventory$/, { timeout: 15000 });
        await sleep(800);
        const navigations = await page.evaluate(() => performance.getEntriesByType('navigation').length);
        r.S6b = { sessionRequestsAfterLogin: sessionsSince(mark), serverActor: await meId(context), documentNavigations: navigations };
        await context.close();
      });

      // Navigation count over real HTTP (same account, within 30 minutes).
      await t.test(`${variant} N1 in-app navigation requests`, async () => {
        reset();
        const { context, page } = await open(1, { token: createServerSessionToken(1, now) });
        await sleep(800);
        for (let i = 0; i < 3; i++) { await page.getByRole('link', { name: 'next' }).click().catch(() => {}); await page.waitForURL(/work2/).catch(() => {}); await sleep(300);
          await page.evaluate(() => history.back()); await page.waitForURL(/\/work$/).catch(() => {}); await sleep(300); }
        r.N1 = { sessionRequests: sessionRequests() };
        await context.close();
      });

      server.kill(); await new Promise(resolve => server.once('exit', resolve)); server = null;
      await new Promise(resolve => proxy.close(resolve)); proxy = null;
    }
  } finally {
    await browser.close();
    if (server) { server.kill(); }
    if (proxy) proxy.close();
    await new Promise(resolve => transport.close(resolve));
    await db.close();
    if (oldSecret === undefined) delete process.env.BABA_SESSION_SECRET; else process.env.BABA_SESSION_SECRET = oldSecret;
  }
  writeFileSync(path.join(work, 'cookie-race-results.json'), JSON.stringify(results, null, 2));
  t.diagnostic(JSON.stringify(results));

  // Current refresher: no stale account's cookie or 401 lands after an account change or logout
  // once the layout unmounted; same-account flows are unchanged.
  const c = results.current;
  assert.equal(c.S1.refresherRequestAborted, true); assert.equal(c.S1.sessionCookieAfterLogout, false); assert.equal(c.S1.meAfterLogout, 401);
  assert.equal(c.S2.refresherRequestAborted, true); assert.equal(c.S2.serverActorAfter, 5); assert.equal(c.S2.tab1CachedUserId, 5);
  assert.equal(c.S3.refresherRequestAborted, true); assert.equal(c.S3.serverActorAfter, 5); assert.equal(c.S3.cachedUserId, 5);
  assert.equal(c.S5.refresherRequestAborted, false); assert.equal(c.S5.deviceMatchesSession, true); assert.equal(c.S5.afterStatus, 200);
  assert.equal(c.S6.serverActor, 1); assert.ok(c.S6.sessionRequestsAfterRelogin >= 1);
  // FINAL-2: logout never lets an earlier session response restore the cookie or the user.
  for (const key of ['S4', 'S4r', 'S4d', 'S4g']) {
    assert.equal(c[key].sessionCookieAfterLogout, false, `${key} cookie`);
    assert.equal(c[key].meAfterLogout, 401, `${key} /api/me`);
    assert.equal(c[key].cachedUserAfter, null, `${key} cached user`);
  }
  assert.equal(c.S4.refresherRequestAborted, true);
  assert.equal(c.S4.newSessionRequestsDuringLogout, 0, 'no new check after the logout started');
  assert.equal(c.S4r.refresherRequestAborted, true);
  assert.equal(c.S4d.newSessionRequestsDuringLogout, 0, 'no new check during the logout');
  assert.equal(c.S4g.guardRequestAborted, true);
  assert.equal(c.S4f.onLoginPage, true); assert.equal(c.S4f.cachedUserAfter, null); assert.equal(c.S4f.refresherRequestAborted, true);
  assert.equal(c.S4f.newSessionRequestsDuringLogout, 0);
  assert.equal(c.S6b.serverActor, 8); assert.ok(c.S6b.sessionRequestsAfterLogin >= 1, 'refresh works again after re-login');
  assert.equal(c.S6b.documentNavigations, 1, 'same document (no reload)');
  assert.equal(c.N1.sessionRequests, 1);
  assert.ok(c.N1.sessionRequests <= results.baseline.N1.sessionRequests);
});

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function freePort() {
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve)); return port;
}
