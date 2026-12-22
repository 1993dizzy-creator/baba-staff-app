// Isolated Next production build of the real protected header, notification center, store
// settings tab and notification routes + real signed sessions + PGlite (real migration).
// No repository .env is loaded and no external host is reachable from the browser.
// BABA_BROWSER_DEV=1 runs the same checks against `next dev` (React reports style conflicts only in development).
// Test binaries: npm.cmd --cache .local/npm-cache install --prefix .local/browser-qa --no-audit --no-fund playwright@1.65.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync, openSync, closeSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { createServerSessionToken } from '../lib/auth/session-token.ts';
import { notificationHubText, notificationText, notificationSettingsText } from '../lib/text/notifications.ts';
import { baseSql, currentNotificationMigration, openCountMigration, testTypesSql, U, payload } from './helpers/notification-fixture.mjs';

const JSONB = new Set(['p_policy', 'p_payload', 'p_evidence']);

test('notification UI in a real browser: header bell, center, settings tab, DB missing/failure, polling, user switch', { timeout: 300000 }, async t => {
  const root = process.cwd(); const work = path.resolve(process.env.BABA_NOTIFICATION_QA_DIR || '.local/notification-01a'); const preview = path.join(work, 'preview');
  const shots = path.join(work, 'screens'); mkdirSync(shots, { recursive: true }); mkdirSync(path.join(work, 'tmp'), { recursive: true });
  const put = (file, text) => { const target = path.join(preview, file); mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, text); };
  put('package.json', JSON.stringify({ name: 'baba-notification-offline-check', private: true, version: '1.0.0' }));
  put('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', lib: ['dom', 'esnext'], strict: true, noEmit: true, skipLibCheck: true,
    esModuleInterop: true, module: 'esnext', moduleResolution: 'bundler', jsx: 'react-jsx', resolveJsonModule: true, allowImportingTsExtensions: true,
    baseUrl: root, paths: { '@/*': ['./*'] }, plugins: [{ name: 'next' }] }, include: ['**/*.ts', '**/*.tsx', '.next/types/**/*.ts'], exclude: ['node_modules'] }));
  put('next.config.mjs', 'export default { devIndicators:false, experimental:{externalDir:true} };');
  put('postcss.config.mjs', readFileSync('postcss.config.mjs', 'utf8'));
  put('app/layout.tsx', `import {LanguageProvider} from '@/lib/language-context';import '@/app/globals.css';
    export default function Layout({children}:{children:React.ReactNode}){return <html><body><LanguageProvider>{children}</LanguageProvider></body></html>}`);
  // Real protected header + real pages (thin re-exports resolve to repository code).
  put('app/(protected)/layout.tsx', `export {default} from '@/app/(protected)/layout';`);
  put('app/(protected)/notifications/page.tsx', `export {default} from '@/app/(protected)/notifications/page';`);
  put('app/(protected)/admin/layout.tsx', `export {default} from '@/app/(protected)/admin/layout';`);
  put('app/(protected)/admin/page.tsx', `export {default} from '@/app/(protected)/admin/page';`);
  put('app/(protected)/admin/settings/store/page.tsx', `export {default} from '@/app/(protected)/admin/settings/store/page';`);
  put('app/(protected)/work/page.tsx', `export default function Work(){return <main style={{padding:16}}><h1>Business page</h1><p>Existing work screen placeholder</p></main>}`);
  put('app/login/page.tsx', 'export default function Login(){return <main>Offline login boundary</main>}');
  for (const route of ['notifications/route.ts', 'notifications/summary/route.ts', 'notifications/read/route.ts',
    'admin/notification-settings/route.ts', 'admin/store-settings/route.ts']) put('app/api/' + route, readFileSync('app/api/' + route, 'utf8'));
  if (!existsSync(path.join(preview, 'node_modules'))) symlinkSync(path.join(root, 'node_modules'), path.join(preview, 'node_modules'), 'junction');

  const db = new PGlite();
  await db.exec(baseSql); await db.exec(currentNotificationMigration); await db.exec(openCountMigration); await db.exec(testTypesSql);
  const exec = async (fn, args) => {
    const entries = Object.entries(args);
    await db.exec('set role service_role');
    try {
      const sql = `select public.${fn}(${entries.map(([k], i) => `${k} => $${i + 1}${JSONB.has(k) ? '::jsonb' : ''}`).join(',')}) data`;
      return (await db.query(sql, entries.map(([k, v]) => (JSONB.has(k) && v != null ? JSON.stringify(v) : v)))).rows[0].data;
    } finally { await db.exec('reset role'); }
  };
  const policy = async (type, rules, extra = {}) => {
    const [{ revision }] = (await db.query('select revision from notification_private.policies where type_code=$1', [type])).rows;
    assert.equal((await exec('notification_policy_update_v1', { p_actor_user_id: U.owner, p_type_code: type, p_expected_revision: revision,
      p_policy: { enabled: true, inAppEnabled: true, rules, ...extra } })).status, 'ok');
  };
  const seed = (type, key, extra) => exec('notification_upsert_v2', { p_occurred_at: null, p_type_code: type, p_dedupe_key: key, p_payload: payload(extra) });
  // Owner: 34 system + 1 sales notifications with mixed severities/states; leader bar: 105; staff no part: 0.
  await policy('system.test_all', { groups: [], userIds: [U.owner] });
  for (let i = 0; i < 34; i++) {
    await seed('system.test_all', `own:${i}`, { severity: ['urgent', 'warning', 'normal'][i % 3], titleKo: `테스트 알림 ${i + 1}`, titleVi: `Thông báo thử ${i + 1}`,
      bodyKo: i === 33 ? '긴 본문 '.repeat(40) : `본문 ${i + 1}`, bodyVi: i === 33 ? 'Nội dung rất dài để kiểm tra xuống dòng '.repeat(8) : `Nội dung ${i + 1}`,
      href: i === 33 ? '/admin/settings/store' : '/work' });
  }
  const own30 = (await db.query("select id::int id from notification_private.notifications where dedupe_key='own:30'")).rows[0].id;
  await exec('notification_resolve_v1', { p_notification_id: own30, p_type_code: 'system.test_all', p_dedupe_key: 'own:30', p_reason: 'business_resolved', p_evidence: null });
  await seed('sales.test_manager', 'sales:1', { titleKo: '매출 확인 필요', titleVi: 'Cần kiểm tra doanh thu', href: '/work' });
  await policy('system.test_all', { groups: [], userIds: [U.leaderBar] });
  for (let i = 0; i < 105; i++) await seed('system.test_all', `bar:${i}`);
  // Display re-checks the CURRENT policy, so the final rule must still cover both audiences.
  await policy('system.test_all', { groups: [], userIds: [U.owner, U.leaderBar] });

  let mode = 'db'; const rpcLog = []; let queue = Promise.resolve();
  // Test-side DB writes share the transport's serial queue (one PGlite connection, role switching).
  const inQueue = fn => { const run = queue.then(fn); queue = run.catch(() => {}); return run; };
  const transport = http.createServer((req, res) => {
    queue = queue.then(async () => {
      res.setHeader('Content-Type', 'application/json');
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/rest/v1/users') {
          const id = Number(url.searchParams.get('id')?.replace('eq.', ''));
          res.end(JSON.stringify((await db.query('select * from public.users where id=$1', [id])).rows)); return;
        }
        const fn = url.pathname.replace('/rest/v1/rpc/', '');
        let text = ''; for await (const chunk of req) text += chunk;
        if (fn === 'store_business_date_for_timestamp_v1') { res.end(JSON.stringify('2026-11-26')); return; }
        if (fn === 'store_get_settings_overview_v1') { res.end(JSON.stringify({ businessDate: '2026-11-26', latestRevision: 0, current: null, scheduled: null })); return; }
        if (!/^notification_[a-z_]+_v1$/.test(fn)) { res.statusCode = 404; res.end('{}'); return; }
        rpcLog.push(fn);
        if (mode === 'missing') { res.statusCode = 404; res.end(JSON.stringify({ code: 'PGRST202', message: 'Could not find the function' })); return; }
        if (mode === 'error') { res.statusCode = 500; res.end(JSON.stringify({ code: '57014', message: 'canceling statement due to statement timeout' })); return; }
        res.end(JSON.stringify(await exec(fn, JSON.parse(text || '{}'))));
      } catch (e) { res.statusCode = 400; res.end(JSON.stringify({ code: e.code ?? 'XX000', message: 'offline fixture error' })); }
    }).catch(() => { res.statusCode = 500; res.end('{}'); });
  });
  await new Promise(resolve => transport.listen(0, '127.0.0.1', resolve)); const transportPort = transport.address().port;
  const secret = 'offline-notification-browser-session-secret-32'; const oldSecret = process.env.BABA_SESSION_SECRET;
  process.env.BABA_SESSION_SECRET = secret;
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    TEMP: path.join(work, 'tmp'), TMP: path.join(work, 'tmp'), NEXT_TELEMETRY_DISABLED: '1',
    NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${transportPort}`, SUPABASE_SERVICE_ROLE_KEY: 'offline-synthetic-key',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'offline-synthetic-key', BABA_SESSION_SECRET: secret };
  const next = path.resolve('node_modules/next/dist/bin/next'); const buildLog = path.join(work, 'preview-build.log');
  let server, browser; let descriptor; const devMode = process.env.BABA_BROWSER_DEV === '1';
  try {
    if (!devMode) {
      descriptor = openSync(buildLog, 'w');
      const build = spawnSync(process.execPath, [next, 'build', '--webpack'], { cwd: preview, env, windowsHide: true, stdio: ['ignore', descriptor, descriptor], timeout: 240000 });
      closeSync(descriptor); descriptor = undefined;
      assert.equal(build.status, 0, readFileSync(buildLog, 'utf8').slice(-6000));
      t.diagnostic('isolated notification Next production build PASS');
    }
    const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
    const serverLog = openSync(path.join(work, 'preview-server.log'), 'w');
    server = spawn(process.execPath, [next, devMode ? 'dev' : 'start', ...(devMode ? ['--webpack'] : []), '--hostname', '127.0.0.1', '--port', String(port)], { cwd: preview, env, windowsHide: true, stdio: ['ignore', serverLog, serverLog] });
    closeSync(serverLog);
    const origin = `http://127.0.0.1:${port}`;
    for (let n = 0; n < (devMode ? 2400 : 200); n++) { try { if ((await fetch(origin + '/login')).ok) break; } catch {} await new Promise(resolve => setTimeout(resolve, 50)); }
    const { chromium } = await import(pathToFileURL(path.resolve(
      process.env.PLAYWRIGHT_MODULE_PATH || '.local/browser-qa/node_modules/playwright', 'index.mjs',
    )).href);
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const errors = []; const consoleErrors = [];
    const NAMES = { [U.owner]: ['Owner A', 'owner'], [U.leaderBar]: ['Leader Bar', 'leader'], [U.staffNullPart]: ['Staff NoPart', 'staff'], [U.master]: ['Master B', 'master'] };
    async function open(userId, { lang = 'ko', width = 390, path: target = '/work', clock = false } = {}) {
      const context = await browser.newContext({ viewport: { width, height: 860 }, locale: lang === 'ko' ? 'ko-KR' : 'vi-VN' });
      await context.addCookies([{ name: 'baba_session', value: createServerSessionToken(userId), url: origin }]);
      const [name, role] = NAMES[userId];
      await context.addInitScript(user => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('baba_user', JSON.stringify(user)); sessionStorage.setItem('seeded', '1'); } },
        { id: userId, name, role, language: lang });
      const page = await context.newPage(); page.on('pageerror', e => errors.push(e.message));
      // Resource 404s are routes/assets the isolated preview does not copy (logo, /api/session, leave summary).
      page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) consoleErrors.push(m.text()); }); page.on('dialog', d => d.accept());
      await page.route('**/*', route => { const u = new URL(route.request().url()); return u.hostname !== '127.0.0.1' && u.protocol !== 'data:' ? route.abort() : route.continue(); });
      if (clock) await page.clock.install();
      await page.goto(origin + target);
      return { page, context };
    }
    const bell = (page, lang = 'ko') => page.locator(`a[href="/notifications"][aria-label^="${notificationText[lang].bellLabel}"]`);
    const fits = async (page, label) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), label + ' horizontal overflow');
    const headerHeight = page => page.evaluate(() => document.querySelector('header').getBoundingClientRect().height);

    await t.test('work hub route, tabs, history navigation and one read per explicit entry at 320px', async () => {
      for (const lang of ['ko', 'vi']) {
        const { page, context } = await open(U.owner, { lang, width: 320, path: '/login', clock: true });
        try {
          const labels = notificationHubText[lang];
          const leaveDetail = '/attendance/leave?date=2026-12-09&recordId=44';
          const holidays = '/admin/settings/store?tab=holidays&year=2027';
          let workReads = 0, leaveReads = 0;
          await page.clock.setFixedTime(new Date('2026-12-13T12:00:00+07:00'));
          await page.route(/\/api\/admin\/work-summary(?:\?details=1)?$/, route => {
            workReads++;
            const checkedAt = '2026-12-13T05:00:00.000Z';
            return route.fulfill({ json: {
              ok: true, identity: [U.owner, 'owner', null],
              dates: { reserveMonth: '2026-12-01', bar: { today: '2026-12-13', through: '2026-12-27' }, holidayYear: 2027 },
              units: { supplier: 'alias', reserves: 'allocation', bar: 'keeping', holidays: 'year' }, holidayAccess: 'manage',
              work: {
                supplier: { status: 'ready', count: 4, checkedAt }, reserves: { status: 'failed' },
                bar: { status: 'ready', count: 0, checkedAt }, holidays: { status: 'ready', count: 1, checkedAt },
              },
            } });
          });
          await page.route(/\/api\/attendance\/leave-pending-summary(?:\?details=1)?$/, route => {
            leaveReads++;
            return route.fulfill({ json: { ok: true, pendingCount: 2, oldestWorkDate: '2026-12-09', oldestRecordId: 44 } });
          });
          const region = page.getByRole('region', { name: labels.work });
          const nav = page.getByRole('navigation', { name: labels.navigation });
          const workTab = nav.getByRole('link', { name: labels.work });
          const historyTab = nav.getByRole('link', { name: labels.history });
          const hold = page.locator(`a[href="${holidays}"]`);
          const leave = page.locator(`a[href="${leaveDetail}"]`);
          const expand = async link => {
            const banner = region.locator('[data-work-banner]').filter({ has: link });
            await banner.locator('button[aria-expanded="false"]').press('Enter');
            await link.waitFor();
          };
          await page.goto(origin + '/admin');
          await region.getByText(lang === 'ko' ? '확인 필요' : 'Cần kiểm tra', { exact: true }).waitFor();
          await region.getByRole('status').filter({ hasText: lang === 'ko' ? '일부 미확인' : 'Chưa xác nhận một số mục' }).waitFor();
          const mainCounts = region.getByRole('listitem');
          await mainCounts.nth(1).waitFor();
          assert.deepEqual(await mainCounts.locator(':scope > span:not([class])').allTextContents(), ['2', '4']);
          assert.equal(await region.getByRole('link').count(), 1);
          assert.equal(await region.locator('[data-work-banner], [aria-expanded]').count(), 0);
          await fits(page, `admin-work-summary-${lang}`);
          assert.equal(workReads, 1);
          assert.equal(leaveReads, 1);
          const leaveAtMain = leaveReads;
          const hubLink = region.getByRole('link', { name: labels.openWork });
          assert.equal(await hubLink.locator('svg[aria-hidden="true"]').count(), 1);
          await hubLink.press('Enter');
          await page.waitForURL('**/notifications?view=work');
          await expand(hold);
          await expand(leave);
          await expand(page.locator('a[href="/admin/ledger/settings?tab=partners&view=pending"]'));
          assert.equal(await workTab.getAttribute('aria-current'), 'page');
          assert.equal(workReads, 2);
          assert.equal(leaveReads, leaveAtMain + 1);
          assert.equal(await page.locator(`a[href="${leaveDetail}"]`).count(), 1);
          assert.equal(await page.getByTestId('notification-badge').textContent(), '34');
          assert.equal(await region.getByRole('button', { name: /업무 화면에서 확인|Xem tại màn hình nghiệp vụ/ }).count(), 0);
          assert.equal(await region.locator('a[href="/admin/sales"], a[href="/admin/ledger/entries"], a[href="/admin/users"]').count(), 0);
          await fits(page, `work-hub-${lang}`);
          const poll = page.waitForResponse('**/api/notifications/summary');
          await page.clock.fastForward(120_001);
          await poll;
          assert.equal(workReads, 2);

          const documentToken = await page.evaluate(() => {
            const token = crypto.randomUUID();
            window.qaNotificationsDocument = token;
            return token;
          });
          await historyTab.click();
          await page.waitForURL('**/notifications');
          await page.getByRole('heading', { name: notificationText[lang].title, exact: true }).waitFor();
          await page.locator('main li').first().waitFor();
          assert.equal(await page.evaluate(() => window.qaNotificationsDocument), documentToken);
          assert.equal(await leave.count(), 0);
          assert.equal(await page.locator('[data-work-banner]').count(), 0);
          await fits(page, `notification-history-${lang}`);
          assert.equal(await historyTab.getAttribute('aria-current'), 'page');
          assert.equal(workReads, 2);
          assert.equal(leaveReads, leaveAtMain + 1);

          await page.goBack();
          await page.waitForURL('**/notifications?view=work');
          await expand(hold);
          assert.equal(workReads, 3);
          const bellDocument = page.waitForRequest(request =>
            request.isNavigationRequest() && new URL(request.url()).pathname === '/notifications');
          await bell(page, lang).click();
          await bellDocument;
          await page.waitForURL('**/notifications');
          await page.getByRole('heading', { name: notificationText[lang].title, exact: true }).waitFor();
          await page.locator('main li').first().waitFor();
          assert.equal(workReads, 3);

          await page.goto(origin + '/notifications?view=work');
          await expand(hold);
          assert.equal(workReads, 4);
          await hold.click();
          await page.waitForURL(`**${holidays}`);
          assert.equal(workReads, 4);
        } finally { await context.close(); }
      }
      const staff = await open(U.staffNullPart);
      try {
        let workReads = 0;
        await staff.page.route(/\/api\/admin\/work-summary(?:\?details=1)?$/, route => {
          workReads++;
          return route.fulfill({ status: 403, json: {} });
        });
        await staff.page.goto(origin + '/notifications?view=work');
        await staff.page.getByText(notificationText.ko.empty, { exact: true }).waitFor();
        assert.equal(await staff.page.getByRole('navigation', { name: notificationHubText.ko.navigation }).count(), 0);
        assert.equal(workReads, 0);
      } finally { await staff.context.close(); }
    });

    // 09-STATUS: the badge counts visible UNRESOLVED notifications (owner: 35 events, 1 resolved -> 34).
    await t.test('header bell: open-count badge per user (34 / 99+ / hidden), KO/VI, 320–1280 px, header height unchanged', async () => {
      for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
        const { page, context } = await open(U.owner, { lang, width });
        await page.getByTestId('notification-badge').waitFor();
        assert.equal(await page.getByTestId('notification-badge').textContent(), '34');
        assert.equal(await headerHeight(page), 54);
        await fits(page, `${lang}-${width}`);
        const flag = await page.getByText(lang === 'ko' ? '🇰🇷' : '🇻🇳').boundingBox();
        const b = await bell(page, lang).boundingBox();
        assert.ok(b.x > flag.x && b.y >= 0 && b.y + b.height <= 54, 'bell inside the header, right of the language toggle');
        await page.screenshot({ path: path.join(shots, `header-${lang}-${width}.png`), clip: { x: 0, y: 0, width, height: 120 } });
        await context.close();
      }
      const leader = await open(U.leaderBar);
      await leader.page.getByTestId('notification-badge').waitFor();
      assert.equal(await leader.page.getByTestId('notification-badge').textContent(), '99+');
      await leader.page.screenshot({ path: path.join(shots, 'header-ko-390-99plus.png'), clip: { x: 0, y: 0, width: 390, height: 120 } });
      await leader.context.close();
      const staff = await open(U.staffNullPart);
      await bell(staff.page).waitFor();
      assert.equal(await staff.page.getByTestId('notification-badge').count(), 0, 'no badge at 0 open');
      await staff.context.close();
      // A server without the 09-STATUS migration answers without openCount: no number, never unreadCount.
      const old = await open(U.owner, { path: '/login' });
      await old.page.route('**/api/notifications/summary', route => route.fulfill({ json: { ok: true, available: true, unreadCount: 7, capped: false } }));
      await old.page.goto(origin + '/work');
      await bell(old.page).waitFor();
      await new Promise(r => setTimeout(r, 300));
      assert.equal(await old.page.getByTestId('notification-badge').count(), 0, 'missing openCount shows no number');
      await old.context.close();
    });

    // 09-EXPANSION-REFINE: the grouped supplier payment card on the real page (stored wording of 20261222083500).
    await t.test('supplier payment card: two rows with count and amount, no extra request, opens the payables month', async () => {
      const name = 'Kim Dung Hàng Buồm';
      for (const [lang, width] of [['ko', 320], ['vi', 320], ['ko', 400], ['vi', 400]]) {
        const { page, context } = await open(U.owner, { lang, width, path: '/login' });
        const requests = [];
        page.on('request', request => { const url = new URL(request.url()); if (url.pathname.startsWith('/api/')) requests.push(url.pathname); });
        await page.route(url => url.pathname === '/api/notifications', async route => {
          const response = await route.fetch(); const json = await response.json();
          if (json.items?.[0]) json.items = [{ ...json.items[0], typeCode: 'partner.supplier_payment_unconfirmed', domain: 'partner', severity: 'normal',
            titleKo: '거래처 결제 확인 필요', titleVi: 'Cần xác nhận thanh toán NCC',
            bodyKo: `${name} · 알림 시 5건 · 잔액 3,270,000₫\n미납금 현황의 기타에서 결제를 확인해 주세요.`,
            bodyVi: `${name} · Lúc báo 5 phiếu · nợ 3,270,000₫\nVui lòng kiểm tra thanh toán ở mục Khác của công nợ.`,
            href: '/admin/ledger/payables?month=2026-12' }];
          await route.fulfill({ response, json });
        });
        await page.goto(origin + '/notifications');
        const card = page.locator('li').first(); await card.waitFor();
        const label = lang === 'ko' ? '거래처 - 결제 확인 필요' : 'NCC - Cần xác nhận trả tiền';
        await card.getByText(label, { exact: true }).waitFor();
        assert.equal(await card.locator('[data-notification-detail]').innerText(),
          lang === 'ko' ? `${name} · 알림 시 5건 · 잔액 3,270,000₫` : `${name} · Lúc báo 5 phiếu · nợ 3,270,000₫`);
        const height = (await card.boundingBox()).height;
        t.diagnostic(`supplier payment card ${lang}-${width}: ${height}px`);
        assert.ok(height <= (width === 320 ? 112 : 92), `${lang}-${width} ${height}`);
        await fits(page, `supplier-payment-${lang}-${width}`);
        await page.screenshot({ path: path.join(shots, `supplier-payment-${lang}-${width}.png`) });
        assert.ok(requests.every(p => p.startsWith('/api/notifications') || p === '/api/session'), requests.join(','));
        await card.getByRole('button', { name: `${notificationText[lang].open}: ${lang === 'ko' ? '거래처 결제 확인 필요' : 'Cần xác nhận thanh toán NCC'}`, exact: true }).click();
        await page.waitForURL(url => url.pathname === '/admin/ledger/payables' && url.search === '?month=2026-12');
        await context.close();
      }
    });

    await t.test('center: all/open/resolved tabs, severity/time, no read UI, load more, open-count badge, safe navigation (mobile + PC)', async () => {
      for (const [lang, width] of [['ko', 320], ['vi', 320], ['ko', 400], ['vi', 400], ['ko', 1280], ['vi', 1280]]) {
        const { page, context } = await open(U.owner, { lang, width, path: '/notifications' });
        const copy = notificationText[lang];
        await page.getByRole('heading', { name: copy.title, exact: true }).waitFor();
        await page.locator('li').first().waitFor();
        assert.equal(await page.locator('li').count(), 30, 'first page = 30');
        // 09-STATUS: All / Unresolved / Resolved; the default is the server's unresolved (open) list.
        assert.deepEqual(await page.getByRole('navigation', { name: copy.title }).getByRole('button').allInnerTexts(),
          [copy.tabs.all, copy.tabs.open, copy.tabs.resolved]);
        assert.equal(await page.getByRole('button', { name: copy.tabs.open, exact: true }).getAttribute('aria-pressed'), 'true');
        const card = page.locator('li').filter({ has: page.getByText(lang === 'ko' ? '테스트 알림 34' : 'Thông báo thử 34', { exact: true }) });
        // 09-B-1: severity = icon tile label/colour, open = arrow button. 09-STATUS: no read dot or read button.
        await card.getByRole('img', { name: copy.severity.urgent, exact: true }).waitFor();
        assert.equal(await card.getByRole('img').count(), 1, 'only the severity icon (no unread dot)');
        assert.equal(await card.getByRole('button').count(), 1, 'only the work-screen arrow (no read button)');
        assert.equal(await page.getByRole('button', { name: /^(모두 읽음|Đọc tất cả|읽음|Đã đọc)$/ }).count(), 0, 'no mark-all / read buttons');
        assert.equal(await card.getByText(copy.severity.urgent, { exact: true }).count(), 0, 'no separate severity row');
        await card.getByRole('button', { name: `${copy.open}: ${lang === 'ko' ? '테스트 알림 34' : 'Thông báo thử 34'}`, exact: true }).waitFor();
        // A typical card (short body) stays about 3 lines; a long body is shown whole: never clipped or overflowing.
        const typical = page.locator('li').filter({ has: page.getByText(lang === 'ko' ? '테스트 알림 33' : 'Thông báo thử 33', { exact: true }) });
        const typicalHeight = (await typical.boundingBox()).height;
        await page.screenshot({ path: path.join(shots, `center-${lang}-${width}.png`), fullPage: false });
        t.diagnostic(`09-B card height ${lang}-${width}: ${typicalHeight}px`);
        // 09-UI-FINAL: two rows (~60-70 px); a long Vietnamese title may wrap once at 320 px.
        assert.ok(typicalHeight <= (lang === 'vi' ? 90 : 72), `${lang}-${width} slim card height ${typicalHeight}`);
        const clipped = await card.evaluate(li => [li, ...li.querySelectorAll('div, span, time')]
          .filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1).map(el => `${el.tagName}:${el.scrollWidth}>${el.clientWidth}:${[...el.children].map(c => `${c.tagName}@${Math.round(c.getBoundingClientRect().left - el.getBoundingClientRect().left)}+${Math.round(c.getBoundingClientRect().width)}`).join(',')}`));
        assert.deepEqual(clipped, [], `${lang}-${width} long text not clipped horizontally`);
        // 09-UI-FINAL: the state sits under the icon; an unknown/test type keeps its own title and body.
        assert.equal(await card.locator('[data-notification-status]').innerText(), copy.cardStatus.open);
        assert.equal(await card.locator('[data-notification-detail]').innerText(), lang === 'ko' ? '긴 본문 '.repeat(40).trim() : 'Nội dung rất dài để kiểm tra xuống dòng '.repeat(8).trim());
        assert.ok(await card.locator('time[datetime]').textContent());
        const refresh = page.getByRole('main').getByRole('button', { name: copy.refresh, exact: true });
        assert.equal(await refresh.locator('svg[aria-hidden="true"]').count(), 1);
        assert.equal((await refresh.innerText()).trim(), '');
        await fits(page, `center-${lang}-${width}`);
        await page.screenshot({ path: path.join(shots, `center-${lang}-${width}.png`), fullPage: false });
        await page.getByRole('button', { name: copy.loadMore, exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('li').length === 34);
        assert.equal(await page.locator('li[data-status="resolved"]').count(), 0, 'All tab = unresolved only');
        await page.getByRole('button', { name: copy.tabs.resolved, exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('li').length === 1);
        await page.locator('li [data-notification-status]').filter({ hasText: copy.cardStatus.resolved }).first().waitFor();
        assert.deepEqual(await page.locator('li [data-notification-status]').allInnerTexts(), [copy.cardStatus.resolved]);
        await page.screenshot({ path: path.join(shots, `center-${lang}-${width}-resolved.png`) });
        await fits(page, `center-${lang}-${width}-resolved`);
        // All = open + resolved history from the server "all" filter (paged the same way).
        await page.getByRole('button', { name: copy.tabs.all, exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('li').length === 30);
        await page.getByRole('button', { name: copy.loadMore, exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('li').length === 35);
        assert.equal(await page.locator('li[data-status="resolved"]').count(), 1);
        await fits(page, `center-${lang}-${width}-all`);
        await page.getByRole('button', { name: copy.tabs.open, exact: true }).click();
        await card.waitFor();
        assert.ok((await page.locator('li [data-notification-status]').allInnerTexts()).every(text => text === copy.cardStatus.open));
        await context.close();
      }
      const { page, context } = await open(U.owner, { path: '/notifications' });
      const copy = notificationText.ko;
      const badgeText = () => page.getByTestId('notification-badge').textContent();
      await page.locator('li').first().waitFor();
      await page.waitForFunction(() => document.querySelector('[data-testid="notification-badge"]')?.textContent === '34');
      // Opening the work screen still records the read (history), but the open count does not change.
      const target = (await db.query("select id::int id from notification_private.notifications where dedupe_key='own:33'")).rows[0].id;
      await page.locator('li', { hasText: '테스트 알림 34' }).getByRole('button', { name: `${copy.open}: 테스트 알림 34`, exact: true }).click();
      await page.waitForURL(origin + '/admin/settings/store');
      const readAt = (await inQueue(() => db.query('select read_at from notification_private.recipients where notification_id=$1 and user_id=$2', [target, U.owner]))).rows[0].read_at;
      assert.ok(readAt, 'read history recorded on open');
      await page.goto(origin + '/notifications');
      await page.locator('li').first().waitFor();
      await page.getByTestId('notification-badge').waitFor();
      assert.equal(await badgeText(), '34', 'a read but unresolved notification still counts');
      const resolvedState = (await db.query("select count(*)::int n from notification_private.notifications where status='resolved'")).rows[0].n;
      assert.equal(resolvedState, 1, 'reading never resolves');
      // A real resolution lowers it on the existing refresh path (no extra request type).
      await inQueue(() => exec('notification_resolve_v1', { p_notification_id: target, p_type_code: 'system.test_all', p_dedupe_key: 'own:33', p_reason: 'business_resolved', p_evidence: null }));
      await page.getByRole('main').getByRole('button', { name: copy.refresh, exact: true }).click();
      await page.waitForFunction(() => document.querySelector('[data-testid="notification-badge"]')?.textContent === '33');
      await page.getByRole('button', { name: copy.tabs.resolved, exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('li').length === 2);
      assert.equal(await badgeText(), '33', 'tabs do not change the badge');
      await context.close();
    });

    await t.test('center follows the 120 s poll, manual refresh, role change and denial', async () => {
      const copy = notificationText.ko;
      const { page, context } = await open(U.master, { path: '/notifications', clock: true });
      const refresh = page.getByRole('main').getByRole('button', { name: copy.refresh, exact: true });
      await page.locator('li').first().waitFor();
      const titles = () => page.locator('li').evaluateAll(items => items.map(li => li.querySelector('[data-notification-title]')?.textContent));
      const before = await page.locator('li').count();
      // New event arrives while the center is open: shown after the next poll without navigation.
      await inQueue(() => seed('sales.test_manager', 'live:1', { titleKo: '실시간 신규 알림', titleVi: 'Thông báo mới', href: '/work' }));
      await page.clock.runFor(121_000);
      await page.getByText('실시간 신규 알림', { exact: true }).waitFor();
      assert.equal((await titles())[0], '실시간 신규 알림');
      assert.equal(await page.locator('li').count(), before + 1);
      // Manual refresh.
      await inQueue(() => seed('sales.test_manager', 'live:2', { titleKo: '수동 새로고침 알림', titleVi: 'Làm mới thủ công', href: '/work' }));
      const refreshRequests = [];
      const record = request => {
        const pathname = new URL(request.url()).pathname;
        if (pathname === '/api/notifications' || pathname === '/api/notifications/summary') refreshRequests.push(pathname);
      };
      page.on('request', record);
      await refresh.click();
      await page.getByText('수동 새로고침 알림', { exact: true }).waitFor();
      page.off('request', record);
      assert.deepEqual(refreshRequests, ['/api/notifications/summary', '/api/notifications']);
      // Same user loses the manager-level ceiling (master -> leader): those items disappear on the next poll.
      await inQueue(() => db.query("update public.users set role='leader' where id=$1", [U.master]));
      await page.clock.runFor(121_000);
      await page.waitForFunction(() => !document.body.textContent.includes('수동 새로고침 알림'));
      assert.equal(await page.getByText('실시간 신규 알림', { exact: true }).count(), 0);
      await inQueue(() => db.query("update public.users set role='master' where id=$1", [U.master]));
      await refresh.click();
      await page.getByText('수동 새로고침 알림', { exact: true }).waitFor();
      // Account deactivated: the next refresh is denied and the list is cleared, not kept.
      await inQueue(() => db.query('update public.users set is_active=false where id=$1', [U.master]));
      await page.clock.runFor(121_000);
      await page.getByText(copy.denied).waitFor();
      assert.equal(await page.locator('li').count(), 0, 'no earlier notifications remain on screen');
      assert.equal(await page.getByText(copy.actionFailed).count(), 0, 'earlier action errors are cleared too');
      assert.equal(await page.getByTestId('notification-badge').count(), 0, 'no stale badge');
      await page.screenshot({ path: path.join(shots, 'center-denied-ko-390.png') });
      await inQueue(() => db.query('update public.users set is_active=true where id=$1', [U.master]));
      await context.close();
    });

    await t.test('settings tab: owner/master edit BAR leader rule with preview; leader never sees the tab', async () => {
      for (const [lang, width] of [['ko', 390], ['vi', 1280]]) {
        const { page, context } = await open(U.master, { lang, width, path: '/admin/settings/store' });
        const copy = notificationSettingsText[lang];
        await page.getByRole('button', { name: copy.tab, exact: true }).click();
        await page.getByTestId('notification-area-INV').getByTestId('notification-area-toggle').click(); // 04A: areas start folded
        await page.getByText(copy.typeNames['inventory.pos_deduction_pending'], { exact: true }).waitFor();
        await fits(page, `settings-${lang}-${width}`);
        await page.screenshot({ path: path.join(shots, `settings-${lang}-${width}.png`), fullPage: true });
        await context.close();
      }
      const { page, context } = await open(U.owner, { path: '/admin/settings/store' });
      const copy = notificationSettingsText.ko;
      await page.getByRole('button', { name: copy.tab, exact: true }).click();
      await page.getByTestId('notification-area-INV').getByTestId('notification-area-toggle').click(); // 04A: areas start folded
      const card = page.getByTestId('notification-type-inventory.pos_deduction_pending');
      const enabled = card.getByRole('switch', { name: copy.enabled, exact: true });
      if (!(await enabled.isChecked())) await enabled.click();
      assert.equal(await enabled.isChecked(), true);
      await card.getByTestId('notification-details-toggle').click();
      await card.getByRole('button', { name: copy.removeGroup }).click();
      await card.getByRole('button', { name: `+ ${copy.addGroup}` }).click();
      const group = card.getByTestId('rule-group-0');
      await group.getByTestId('rule-roles-toggle').click();
      await group.getByTestId('rule-roles').getByRole('checkbox', { name: '리더', exact: true }).check();
      await group.getByTestId('rule-parts-toggle').click();
      await group.getByTestId('rule-parts').getByRole('checkbox', { name: 'Bar', exact: true }).check();
      await card.getByTestId('recipient-preview').getByText('Leader Bar', { exact: true }).waitFor();
      await card.getByRole('button', { name: copy.save, exact: true }).click();
      await page.getByText(copy.saved).waitFor();
      await page.screenshot({ path: path.join(shots, 'settings-ko-390-saved.png'), fullPage: true });
      const [saved] = (await db.query("select enabled, rules from notification_private.policies where type_code='inventory.pos_deduction_pending'")).rows;
      assert.equal(saved.enabled, true);
      assert.deepEqual(saved.rules, { groups: [{ roles: ['leader'], parts: ['bar'] }], userIds: [] });
      assert.equal(await card.getByTestId('rule-positions').count(), 0, 'rank is chosen once (role), no separate legacy position row');
      await context.close();
      const leader = await open(U.leaderBar, { path: '/admin/settings/store' });
      await leader.page.getByRole('button', { name: '공휴일', exact: true }).waitFor();
      assert.equal(await leader.page.getByRole('button', { name: copy.tab, exact: true }).count(), 0);
      await leader.context.close();
    });

    await t.test('store settings tabs: KO/VI × 320–1280 px, 4 tabs (owner/master) / 3 tabs (leader) equal, unclipped, underline kept; checklist toggles log no console errors', async () => {
      const navTabs = page => page.locator('nav button').evaluateAll(buttons => buttons.map(b => {
        const r = b.getBoundingClientRect(); const cs = getComputedStyle(b);
        return { text: b.textContent, left: r.left, right: r.right, top: r.top, width: r.width,
          clipped: b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1,
          underline: cs.borderBottomStyle === 'solid' && cs.borderBottomWidth === '3px' ? cs.borderBottomColor : null,
          sides: [cs.borderTopWidth, cs.borderLeftWidth, cs.borderRightWidth] };
      }));
      const checkTabs = (tabs, count, label) => {
        assert.equal(tabs.length, count, label + ' tab count');
        for (const [i, tab] of tabs.entries()) {
          assert.equal(tab.clipped, false, `${label} "${tab.text}" clipped`);
          assert.ok(Math.abs(tab.width - tabs[0].width) <= 1, `${label} equal width`);
          assert.ok(Math.abs(tab.top - tabs[0].top) <= 1, `${label} one row`);
          if (i > 0) assert.ok(tab.left >= tabs[i - 1].right - 0.5, `${label} no overlap`);
          assert.deepEqual(tab.sides, ['0px', '0px', '0px'], `${label} only the bottom border`);
        }
      };
      for (const lang of ['ko', 'vi']) for (const width of [320, 360, 390, 414, 1280]) {
        const label = `${lang}-${width}`; const copy = notificationSettingsText[lang];
        const { page, context } = await open(U.master, { lang, width, path: '/admin/settings/store' });
        await page.getByRole('button', { name: copy.tab, exact: true }).click();
        await page.getByTestId('notification-area-INV').getByTestId('notification-area-toggle').click(); // 04A: areas start folded
        await page.getByText(copy.typeNames['inventory.pos_deduction_pending'], { exact: true }).waitFor();
        const tabs = await navTabs(page);
        checkTabs(tabs, 4, label);
        assert.deepEqual(tabs.map(tab => tab.underline), ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)', 'rgb(17, 24, 39)'], `${label} active underline`);
        await fits(page, `tabs-${label}`);
        await page.screenshot({ path: path.join(shots, `store-tabs-${label}.png`), clip: { x: 0, y: 0, width, height: 320 } });
        await context.close();
        const leader = await open(U.leaderBar, { lang, width, path: '/admin/settings/store' });
        await leader.page.locator('nav button').first().waitFor();
        const leaderTabs = await navTabs(leader.page);
        checkTabs(leaderTabs, 3, `leader-${label}`);
        assert.equal(leaderTabs.some(tab => tab.text === copy.tab), false, 'leader never sees the notification tab');
        await fits(leader.page, `leader-tabs-${label}`);
        await leader.page.screenshot({ path: path.join(shots, `store-tabs-leader-${label}.png`), clip: { x: 0, y: 0, width, height: 320 } });
        await leader.context.close();
      }
      const before = consoleErrors.length;
      const { page, context } = await open(U.master, { path: '/admin/settings/store' });
      const copy = notificationSettingsText.ko;
      await page.getByRole('button', { name: copy.tab, exact: true }).click();
      await page.getByTestId('notification-area-INV').getByTestId('notification-area-toggle').click(); // 04A: areas start folded
      const card = page.getByTestId('notification-type-inventory.pos_deduction_pending');
      await card.getByTestId('notification-details-toggle').click();
      await card.getByTestId('notification-people-toggle').click();
      await card.getByRole('button', { name: `+ ${copy.addGroup}` }).click();
      const group = card.getByTestId('rule-group-1');
      // Checklist items (role / part) and people rows; each toggled repeatedly.
      const items = [['rule-roles', '리더'], ['rule-parts', 'Bar'], [null, 'Leader Bar']];
      for (const [list, name] of items) {
        if (list) await group.getByTestId(`${list}-toggle`).click();
        const item = list ? group.getByTestId(list).locator('label').filter({ hasText: new RegExp(`^${name}$`) })
          : card.getByTestId('notification-people-list').locator('label').filter({ hasText: name });
        for (let n = 0; n < 6; n++) {
          await item.click();
          assert.equal(await item.locator('input').isChecked(), n % 2 === 0);
          if (list) assert.equal(await item.evaluate(l => getComputedStyle(l).borderTopColor), n % 2 === 0 ? 'rgb(17, 24, 39)' : 'rgb(229, 231, 235)', 'selected / unselected border kept');
        }
      }
      await page.screenshot({ path: path.join(shots, 'settings-ko-390-checklist-toggle.png'), fullPage: true });
      await new Promise(r => setTimeout(r, 300));
      assert.deepEqual(consoleErrors.slice(before), [], 'no console errors while toggling checklists');
      await context.close();
    });

    await t.test('polling: 120 s while visible, stopped in background, refreshed on return', async () => {
      const { page, context } = await open(U.owner, { clock: true });
      await page.getByTestId('notification-badge').waitFor();
      const count = () => rpcLog.filter(fn => fn === 'notification_unread_count_v1').length;
      const start = count();
      await page.clock.runFor(121_000);
      await page.waitForFunction(() => true); await new Promise(r => setTimeout(r, 300));
      assert.equal(count(), start + 1, 'one poll after 120 s');
      await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
      await page.clock.runFor(480_000); await new Promise(r => setTimeout(r, 300));
      assert.equal(count(), start + 1, 'no polling in the background');
      await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
      await new Promise(r => setTimeout(r, 500));
      assert.ok(count() >= start + 2, 'refresh on return to the app');
      await context.close();
    });

    await t.test('logout and user switch never show the previous user count', async () => {
      const { page, context } = await open(U.owner);
      await page.getByTestId('notification-badge').waitFor();
      await page.locator('header svg circle').locator('xpath=ancestor::div[1]').click();
      await page.getByRole('button', { name: '로그아웃', exact: true }).click();
      await page.waitForURL(origin + '/login');
      await context.addCookies([{ name: 'baba_session', value: createServerSessionToken(U.staffNullPart), url: origin }]);
      await page.evaluate(() => localStorage.setItem('baba_user', JSON.stringify({ id: 12, name: 'Staff NoPart', role: 'staff', language: 'ko' })));
      await page.goto(origin + '/work');
      await bell(page).waitFor();
      assert.equal(await page.getByTestId('notification-badge').count(), 0, 'new user (0 open) sees no stale badge');
      await context.close();
    });

    await t.test('DB not installed: bell hidden, pages render; DB failure: pages render, center shows error not "empty"', async () => {
      mode = 'missing';
      let s = await open(U.owner);
      await s.page.getByRole('heading', { name: 'Business page' }).waitFor();
      await new Promise(r => setTimeout(r, 800));
      assert.equal(await bell(s.page).count(), 0, 'bell hidden while not installed');
      assert.equal(await headerHeight(s.page), 54);
      await s.page.screenshot({ path: path.join(shots, 'db-missing-header-ko-390.png'), clip: { x: 0, y: 0, width: 390, height: 200 } });
      await s.page.goto(origin + '/notifications');
      await s.page.getByText(notificationText.ko.notInstalled).waitFor();
      await s.page.goto(origin + '/admin/settings/store');
      await s.page.getByRole('button', { name: notificationSettingsText.ko.tab, exact: true }).click();
      await s.page.getByText(notificationSettingsText.ko.notInstalled).waitFor();
      await s.context.close();
      mode = 'error';
      s = await open(U.owner);
      await s.page.getByRole('heading', { name: 'Business page' }).waitFor();
      await new Promise(r => setTimeout(r, 800));
      assert.equal(await s.page.getByTestId('notification-badge').count(), 0, 'no fake 0 / count on failure');
      await s.page.goto(origin + '/notifications');
      await s.page.getByText(notificationText.ko.error).waitFor();
      assert.equal(await s.page.getByText(notificationText.ko.empty).count(), 0);
      await s.page.screenshot({ path: path.join(shots, 'db-error-center-ko-390.png') });
      await s.context.close();
      mode = 'db';
    });
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    await browser?.close().catch(() => {});
    if (server && server.exitCode === null) { server.kill(); await new Promise(resolve => server.once('exit', resolve)); }
    await new Promise(resolve => transport.close(resolve));
    await db.close();
    if (oldSecret === undefined) delete process.env.BABA_SESSION_SECRET; else process.env.BABA_SESSION_SECRET = oldSecret;
  }
});
