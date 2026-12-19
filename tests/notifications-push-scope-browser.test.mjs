// BABA-NOTIFICATION-04A settings UI in a real browser: isolated Next production build of the real store
// settings page + notification routes, real signed sessions, PGlite with the real 01-A + 01-B + 04A
// migrations. No repository .env is loaded and no external host is reachable from the browser.
// Covers: store-wide switch + 10 fixed area cards (folded by default, empty areas marked), KO/VI x
// 320 / 400 px without overflow, saving ALL / area switches (server state shown, per-type
// settings untouched), "paused by upper switch" vs the type's own OFF, revision conflict, and a DB
// without 04A (switches disabled with a pending notice, type settings still usable).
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
import { notificationSettingsText } from '../lib/text/notifications.ts';
import { NOTIFICATION_PUSH_AREAS } from '../lib/notifications/types.ts';
import { baseSql, testTypesSql, U, MIGRATION_FILE, PUSH_MIGRATION_FILE, SCOPE_MIGRATION_FILE } from './helpers/notification-fixture.mjs';

const JSONB = new Set(['p_policy', 'p_payload', 'p_evidence']);
const POS = 'inventory.pos_deduction_pending';

test('04A push scope settings UI in a real browser', { timeout: 300000 }, async t => {
  const root = process.cwd(); const work = path.resolve('.local/notification-04a'); const preview = path.join(work, 'preview');
  const shots = path.join(work, 'screens'); mkdirSync(shots, { recursive: true }); mkdirSync(path.join(work, 'tmp'), { recursive: true });
  const put = (file, text) => { const target = path.join(preview, file); mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, text); };
  put('package.json', JSON.stringify({ name: 'baba-notification-04a-offline-check', private: true, version: '1.0.0' }));
  put('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', lib: ['dom', 'esnext'], strict: true, noEmit: true, skipLibCheck: true,
    esModuleInterop: true, module: 'esnext', moduleResolution: 'bundler', jsx: 'react-jsx', resolveJsonModule: true, allowImportingTsExtensions: true,
    baseUrl: root, paths: { '@/*': ['./*'] }, plugins: [{ name: 'next' }] }, include: ['**/*.ts', '**/*.tsx', '.next/types/**/*.ts'], exclude: ['node_modules'] }));
  put('next.config.mjs', 'export default { devIndicators:false, experimental:{externalDir:true} };');
  put('postcss.config.mjs', readFileSync('postcss.config.mjs', 'utf8'));
  put('app/layout.tsx', `import {LanguageProvider} from '@/lib/language-context';import '@/app/globals.css';
    export default function Layout({children}:{children:React.ReactNode}){return <html><body><LanguageProvider>{children}</LanguageProvider></body></html>}`);
  put('app/(protected)/layout.tsx', `export {default} from '@/app/(protected)/layout';`);
  put('app/(protected)/admin/layout.tsx', `export {default} from '@/app/(protected)/admin/layout';`);
  put('app/(protected)/admin/settings/store/page.tsx', `export {default} from '@/app/(protected)/admin/settings/store/page';`);
  put('app/login/page.tsx', 'export default function Login(){return <main>Offline login boundary</main>}');
  for (const route of ['notifications/summary/route.ts', 'admin/notification-settings/route.ts', 'admin/notification-settings/push-scope/route.ts',
    'admin/store-settings/route.ts']) put('app/api/' + route, readFileSync('app/api/' + route, 'utf8'));
  if (!existsSync(path.join(preview, 'node_modules'))) symlinkSync(path.join(root, 'node_modules'), path.join(preview, 'node_modules'), 'junction');

  const db = new PGlite();
  await db.exec(baseSql); await db.exec(readFileSync(MIGRATION_FILE, 'utf8')); await db.exec(testTypesSql);
  await db.exec(readFileSync(PUSH_MIGRATION_FILE, 'utf8')); await db.exec(readFileSync(SCOPE_MIGRATION_FILE, 'utf8'));
  const exec = async (fn, args) => {
    const entries = Object.entries(args);
    await db.exec('set role service_role');
    try {
      const sql = `select public.${fn}(${entries.map(([k], i) => `${k} => $${i + 1}${JSONB.has(k) ? '::jsonb' : ''}`).join(',')}) data`;
      return (await db.query(sql, entries.map(([k, v]) => (JSONB.has(k) && v != null ? JSON.stringify(v) : v)))).rows[0].data;
    } finally { await db.exec('reset role'); }
  };
  // POS shortage type: enabled with its own push ON, so an upper OFF shows as "paused", not as the type's OFF.
  assert.equal((await exec('notification_policy_update_v1', { p_actor_user_id: U.owner, p_type_code: POS, p_expected_revision: 1,
    p_policy: { enabled: true, inAppEnabled: true, pushEnabled: true, rules: { groups: [{ roles: ['owner', 'master'] }], userIds: [] } } })).status, 'ok');

  let mode = 'db'; const rpcLog = []; let queue = Promise.resolve();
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
        if (fn === 'store_business_date_for_timestamp_v1') { res.end(JSON.stringify('2026-12-02')); return; }
        if (fn === 'store_get_settings_overview_v1') { res.end(JSON.stringify({ businessDate: '2026-12-02', latestRevision: 0, current: null, scheduled: null })); return; }
        if (!/^notification_[a-z_]+_v1$/.test(fn)) { res.statusCode = 404; res.end('{}'); return; }
        rpcLog.push(fn);
        // DB without 04A: the push-scope functions do not exist (PostgREST answers PGRST202).
        if (mode === 'no04a' && fn.startsWith('notification_push_scope_')) { res.statusCode = 404; res.end(JSON.stringify({ code: 'PGRST202', message: 'Could not find the function' })); return; }
        res.end(JSON.stringify(await exec(fn, JSON.parse(text || '{}'))));
      } catch (e) { res.statusCode = 400; res.end(JSON.stringify({ code: e.code ?? 'XX000', message: 'offline fixture error' })); }
    }).catch(() => { res.statusCode = 500; res.end('{}'); });
  });
  await new Promise(resolve => transport.listen(0, '127.0.0.1', resolve)); const transportPort = transport.address().port;
  const secret = 'offline-notification-04a-session-secret-32ch'; const oldSecret = process.env.BABA_SESSION_SECRET;
  process.env.BABA_SESSION_SECRET = secret;
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    TEMP: path.join(work, 'tmp'), TMP: path.join(work, 'tmp'), NEXT_TELEMETRY_DISABLED: '1',
    NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${transportPort}`, SUPABASE_SERVICE_ROLE_KEY: 'offline-synthetic-key',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'offline-synthetic-key', BABA_SESSION_SECRET: secret };
  const next = path.resolve('node_modules/next/dist/bin/next'); const buildLog = path.join(work, 'preview-build.log');
  let server, browser; let descriptor;
  try {
    descriptor = openSync(buildLog, 'w');
    const build = spawnSync(process.execPath, [next, 'build', '--webpack'], { cwd: preview, env, windowsHide: true, stdio: ['ignore', descriptor, descriptor], timeout: 240000 });
    closeSync(descriptor); descriptor = undefined;
    assert.equal(build.status, 0, readFileSync(buildLog, 'utf8').slice(-6000));
    t.diagnostic('isolated 04A Next production build PASS');
    const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
    const serverLog = openSync(path.join(work, 'preview-server.log'), 'w');
    server = spawn(process.execPath, [next, 'start', '--hostname', '127.0.0.1', '--port', String(port)], { cwd: preview, env, windowsHide: true, stdio: ['ignore', serverLog, serverLog] });
    closeSync(serverLog);
    const origin = `http://127.0.0.1:${port}`;
    for (let n = 0; n < 200; n++) { try { if ((await fetch(origin + '/login')).ok) break; } catch {} await new Promise(resolve => setTimeout(resolve, 50)); }
    const { chromium } = await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE_PATH || '.local/browser-qa/node_modules/playwright', 'index.mjs')).href);
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const errors = []; const consoleErrors = [];
    const NAMES = { [U.owner]: ['Owner A', 'owner'], [U.master]: ['Master B', 'master'], [U.leaderBar]: ['Leader Bar', 'leader'] };
    async function open(userId, { lang = 'ko', width = 390 } = {}) {
      const context = await browser.newContext({ viewport: { width, height: 860 }, locale: lang === 'ko' ? 'ko-KR' : 'vi-VN' });
      await context.addCookies([{ name: 'baba_session', value: createServerSessionToken(userId), url: origin }]);
      const [name, role] = NAMES[userId];
      await context.addInitScript(user => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('baba_user', JSON.stringify(user)); sessionStorage.setItem('seeded', '1'); } },
        { id: userId, name, role, language: lang });
      const page = await context.newPage(); page.on('pageerror', e => errors.push(e.message));
      page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) consoleErrors.push(m.text()); });
      await page.route('**/*', route => { const u = new URL(route.request().url()); return u.hostname !== '127.0.0.1' && u.protocol !== 'data:' ? route.abort() : route.continue(); });
      await page.goto(origin + '/admin/settings/store');
      await page.getByRole('button', { name: notificationSettingsText[lang].tab, exact: true }).click();
      await page.getByTestId('notification-push-all').waitFor();
      return { page, context };
    }
    const fits = async (page, label) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), label + ' horizontal overflow');
    const area = (page, code) => page.getByTestId(`notification-area-${code}`);
    const scopeSwitch = (page, code) => page.getByTestId(`push-scope-switch-${code}`);
    const scopeDb = async code => (await inQueue(() => db.query('select push_enabled, revision from notification_private.push_scopes where code=$1', [code]))).rows[0];
    const policyDb = async () => (await inQueue(() => db.query('select enabled, in_app_enabled, push_enabled, rules, revision from notification_private.policies where type_code=$1', [POS]))).rows[0];

    await t.test('layout: store-wide switch + 10 fixed areas, folded by default, empty areas marked; KO/VI x 320/400', async () => {
      for (const lang of ['ko', 'vi']) for (const width of [320, 400]) {
        const copy = notificationSettingsText[lang];
        const { page, context } = await open(lang === 'ko' ? U.owner : U.master, { lang, width });
        await page.getByText(copy.allPushTitle, { exact: true }).waitFor();
        for (const code of NOTIFICATION_PUSH_AREAS) {
          await area(page, code).getByText(copy.areaNames[code], { exact: true }).waitFor();
          const configured = ['ALL', 'INV'].includes(code);
          assert.equal(await scopeSwitch(page, code).isChecked(), configured, `${code} displays OFF without configured types`);
          assert.equal(await scopeSwitch(page, code).isDisabled(), !configured);
        }
        assert.equal(await page.getByTestId(`notification-type-${POS}`).count(), 0, 'area details folded by default');
        assert.match(await area(page, 'INV').getByTestId('notification-area-summary').textContent(), new RegExp(copy.areaActive.replace('{active}', '1').replace('{total}', '1')));
        assert.match(await area(page, 'SALES').getByTestId('notification-area-summary').textContent(), new RegExp(copy.areaEmpty));
        assert.match(await area(page, 'ATT').getByTestId('notification-area-summary').textContent(), new RegExp(copy.scopeNoConfigured));
        // Test-only types without an area are listed apart and marked as never pushed.
        await page.getByTestId('notification-area-unmapped').getByText(copy.unmappedNote, { exact: true }).waitFor();
        await fits(page, `layout-${lang}-${width}`);
        await page.screenshot({ path: path.join(shots, `areas-${lang}-${width}.png`), fullPage: true });
        await area(page, 'INV').getByTestId('notification-area-toggle').click();
        await page.getByTestId(`notification-type-${POS}`).waitFor();
        assert.equal(await area(page, 'PARTNER').getByTestId('notification-area-toggle').getAttribute('aria-expanded'), 'false');
        assert.equal(await page.getByTestId('push-scope-policy-PARTNER').count(), 0);
        await area(page, 'PARTNER').getByText(copy.areaEmpty, { exact: false }).waitFor();
        await fits(page, `open-${lang}-${width}`);
        await page.screenshot({ path: path.join(shots, `areas-open-${lang}-${width}.png`), fullPage: true });
        await context.close();
      }
    });

    await t.test('ALL / area OFF pause the type without changing it; ON restores; server state shown', async () => {
      const copy = notificationSettingsText.ko;
      const before = await policyDb();
      const { page, context } = await open(U.owner);
      await area(page, 'INV').getByTestId('notification-area-toggle').click();
      const card = page.getByTestId(`notification-type-${POS}`);
      await card.getByTestId('notification-push-effective').getByText(copy.pushEligible, { exact: false }).waitFor();
      await scopeSwitch(page, 'ALL').click();
      await card.getByTestId('notification-push-effective').getByText(copy.pushPausedByAll, { exact: false }).waitFor();
      assert.equal((await scopeDb('ALL')).push_enabled, false);
      await card.getByTestId('notification-details-toggle').click();
      assert.equal(await card.getByRole('switch', { name: copy.push, exact: true }).isChecked(), true, 'the type keeps its own push ON');
      assert.equal(await card.getByRole('switch', { name: copy.push, exact: true }).isDisabled(), false, 'still editable while paused');
      await card.getByTestId('notification-push-effective').getByText(copy.pushPausedByAll, { exact: false }).waitFor();
      assert.equal(await card.getByRole('link', { name: copy.resumeAll }).getAttribute('href'), '#notification-push-switch-ALL', 'recovery link kept');
      await page.screenshot({ path: path.join(shots, 'paused-all-ko-390.png'), fullPage: true });
      await scopeSwitch(page, 'INV').click();
      await card.getByTestId('notification-push-effective').getByText(copy.pushPausedByBoth, { exact: false }).waitFor();
      assert.equal((await scopeDb('INV')).push_enabled, false);
      assert.equal(await card.getByRole('link', { name: copy.resumeAll }).getAttribute('href'), '#notification-push-switch-ALL');
      assert.equal(await card.getByRole('link', { name: copy.resumeArea }).getAttribute('href'), '#notification-push-switch-INV');
      await scopeSwitch(page, 'ALL').click();
      await card.getByTestId('notification-push-effective').getByText(copy.pushPausedByArea, { exact: false }).waitFor();
      await scopeSwitch(page, 'INV').click();
      // 08-A-UX-FINAL-3: once nothing blocks it, the open card shows no status block (the switch says it);
      // the folded card summary still states the effective result.
      await page.waitForFunction(() => !document.querySelector('[data-testid="notification-body"] [data-testid="notification-push-effective"]'));
      assert.equal(await card.getByRole('link', { name: copy.resumeAll }).count(), 0);
      assert.equal(await card.getByRole('switch', { name: copy.push, exact: true }).isChecked(), true);
      await card.getByTestId('notification-details-toggle').click();
      await card.getByTestId('notification-push-effective').getByText(copy.pushEligible, { exact: false }).waitFor();
      assert.deepEqual(await policyDb(), before, 'per-type policy untouched by every upper change');
      assert.deepEqual([(await scopeDb('ALL')).revision, (await scopeDb('INV')).revision], [3, 3]);
      await context.close();
    });

    await t.test('08-A-UX-FINAL-3: channel switches show the effective state; stored values kept; KO/VI x 320/400', async () => {
      const policyRequests = [];
      // KO/VI layout: new labels, no repeated status block, short condition help.
      for (const lang of ['ko', 'vi']) for (const width of [320, 400]) {
        const copy = notificationSettingsText[lang];
        const { page, context } = await open(lang === 'ko' ? U.owner : U.master, { lang, width });
        await area(page, 'INV').getByTestId('notification-area-toggle').click();
        const card = page.getByTestId(`notification-type-${POS}`);
        await card.getByTestId('notification-details-toggle').click();
        const body = card.getByTestId('notification-body');
        await body.getByRole('switch', { name: copy.inApp, exact: true }).waitFor();
        await body.getByText(copy.inApp, { exact: true }).waitFor();
        await body.getByText(copy.push, { exact: true }).waitFor();
        assert.equal(await body.getByTestId('notification-push-effective').count(), 0, 'normal state: no status block');
        for (const gone of lang === 'ko'
          ? ['현재 발송 상태', '알림센터 표시 켜짐', '휴대폰 알림', '앱의 알림센터에서 확인합니다.', '직원이 알림을 허용한 기기에서 앱을 닫아도 받을 수 있습니다.', '조건 그룹', '업무 접근 가능 권한', '직급(권한)']
          : ['Trạng thái gửi hiện tại', 'Trung tâm thông báo', 'Thông báo điện thoại', 'Nhóm điều kiện', 'Chức vụ (quyền)']) {
          assert.equal(await body.getByText(gone).count(), 0, `${lang}: "${gone}" removed`);
        }
        assert.equal(await body.getByText(/\((AND|OR)\)/).count(), 0, `${lang}: no AND/OR wording`);
        await body.getByText(copy.groups, { exact: true }).waitFor();
        await body.getByText(`${copy.accessCeiling}:`, { exact: false }).waitFor();
        await body.getByTestId('rule-group-0').getByText(copy.roles, { exact: true }).waitFor();
        await body.getByRole('button', { name: copy.conditionHelp }).click();
        for (const line of copy.groupHelp) await body.getByText(line, { exact: true }).waitFor();
        await fits(page, `channels-${lang}-${width}`);
        await page.screenshot({ path: path.join(shots, `ux-final-3-${lang}-${width}.png`), fullPage: true });
        // Type OFF: both channels grey OFF + disabled, display only; ON restores the stored values.
        page.on('request', r => { if (r.url().includes('/api/admin/notification-settings')) policyRequests.push(`${r.method()} ${lang}${width}`); });
        const seen = policyRequests.length;
        await card.getByRole('switch', { name: copy.enabled }).click();
        for (const name of [copy.inApp, copy.push]) {
          const sw = body.getByRole('switch', { name, exact: true });
          assert.equal(await sw.isChecked(), false, `${name} shown OFF while the type is OFF`);
          assert.equal(await sw.isDisabled(), true, `${name} disabled while the type is OFF`);
          assert.equal(await sw.getAttribute('data-stored'), 'true', `${name} stored value kept`);
        }
        await fits(page, `type-off-${lang}-${width}`);
        await page.waitForTimeout(300); // let the switch colour transition finish for the capture
        await page.screenshot({ path: path.join(shots, `ux-final-3-type-off-${lang}-${width}.png`), fullPage: true });
        await card.getByRole('switch', { name: copy.enabled }).click();
        for (const name of [copy.inApp, copy.push]) assert.equal(await body.getByRole('switch', { name, exact: true }).isChecked(), true, `${name} restored`);
        assert.equal(await card.getByText(copy.unsaved, { exact: true }).count(), 0, 'OFF -> ON without save = no change');
        assert.equal(policyRequests.length, seen, 'toggling the display sends no request');
        await context.close();
      }

      const copy = notificationSettingsText.ko;
      const { page, context } = await open(U.owner, { width: 400 });
      page.on('request', r => { if (r.url().includes('/api/admin/notification-settings')) policyRequests.push(r.method()); });
      await area(page, 'INV').getByTestId('notification-area-toggle').click();
      const card = page.getByTestId(`notification-type-${POS}`);
      await card.getByTestId('notification-details-toggle').click();
      const body = card.getByTestId('notification-body');
      const inApp = body.getByRole('switch', { name: copy.inApp, exact: true });
      const push = body.getByRole('switch', { name: copy.push, exact: true });
      const save = async () => { await card.getByRole('button', { name: copy.save, exact: true }).click(); await card.getByText(copy.saved).waitFor(); };
      const start = (await policyDb()).revision;
      // FINAL-3 follow-up: expanded notes follow the draft (recipient preview), not the saved type.
      // Saved rules have recipients; the unsaved draft has none -> both notes, nothing saved.
      const notes = body.getByTestId('notification-push-effective');
      assert.equal(await notes.count(), 0, 'saved rules have recipients: no note');
      await body.getByRole('button', { name: copy.removeGroup }).first().click();
      await card.getByText(copy.unsaved, { exact: true }).waitFor();
      await body.getByTestId('recipient-preview').getByText(copy.previewNone, { exact: true }).waitFor();
      await notes.getByText(copy.inAppNoRecipients, { exact: true }).waitFor();
      await notes.getByText(copy.pushNoRecipients, { exact: true }).waitFor();
      await page.screenshot({ path: path.join(shots, 'ux-final-3-draft-no-recipients-ko-400.png'), fullPage: true });
      // Unsaved type OFF: greyed channels and no note; ON again: the draft notes return.
      await card.getByRole('switch', { name: copy.enabled }).click();
      assert.equal(await notes.count(), 0, 'draft type OFF: no note');
      await card.getByRole('switch', { name: copy.enabled }).click();
      await notes.getByText(copy.pushNoRecipients, { exact: true }).waitFor();
      // Unsaved push OFF: only the in-app note remains.
      await push.click();
      assert.equal(await notes.getByText(copy.pushNoRecipients, { exact: true }).count(), 0);
      await notes.getByText(copy.inAppNoRecipients, { exact: true }).waitFor();
      await push.click();
      await card.getByRole('button', { name: copy.discard, exact: true }).click();
      assert.equal(await notes.count(), 0, 'discard returns to the saved state');
      assert.equal((await policyDb()).revision, start, 'nothing saved by draft edits');
      // Saving the type OFF keeps the stored channels; ON again restores them.
      await card.getByRole('switch', { name: copy.enabled }).click(); await save();
      assert.deepEqual(Object.values(await policyDb()).slice(0, 3), [false, true, true], 'type OFF saved, channels kept');
      assert.equal(await inApp.isChecked(), false); assert.equal(await push.isDisabled(), true);
      await card.getByRole('switch', { name: copy.enabled }).click(); await save();
      assert.deepEqual(Object.values(await policyDb()).slice(0, 3), [true, true, true], 'channels restored');
      assert.equal(await inApp.isChecked(), true); assert.equal(await push.isChecked(), true);
      // Each channel separately.
      await inApp.click(); await save();
      assert.equal((await policyDb()).in_app_enabled, false);
      await inApp.click(); await save();
      assert.equal((await policyDb()).in_app_enabled, true);
      await push.click(); await save();
      assert.equal((await policyDb()).push_enabled, false);
      // No configured Push type left: INV/ALL are only shown OFF (saved ON) and must not block a new Push setting.
      assert.equal(await scopeSwitch(page, 'INV').isChecked(), false);
      assert.equal((await scopeDb('INV')).push_enabled, true);
      assert.equal(await push.isDisabled(), false, 'new Push setting allowed');
      await push.click();
      assert.equal(await body.getByTestId('notification-push-effective').count(), 0, 'display-only OFF is not shown as a pause');
      await page.screenshot({ path: path.join(shots, 'ux-final-3-no-configured-ko-400.png'), fullPage: true });
      await save();
      assert.equal((await policyDb()).push_enabled, true);
      assert.equal(await scopeSwitch(page, 'INV').isChecked(), true);
      assert.equal((await policyDb()).revision, start + 6);
      // Paused + type OFF: grey OFF, no pause notice; ON again shows the pause and its recovery link.
      await scopeSwitch(page, 'ALL').click();
      await body.getByTestId('notification-push-effective').getByText(copy.pushPausedByAll, { exact: true }).waitFor();
      await page.waitForTimeout(300); // let the switch colour transition finish for the capture
      await page.screenshot({ path: path.join(shots, 'ux-final-3-paused-ko-400.png'), fullPage: true });
      await card.getByRole('switch', { name: copy.enabled }).click();
      assert.equal(await body.getByTestId('notification-push-effective').count(), 0);
      assert.equal(await push.isChecked(), false);
      await card.getByRole('switch', { name: copy.enabled }).click();
      await body.getByRole('link', { name: copy.resumeAll }).waitFor();
      await scopeSwitch(page, 'ALL').click();
      await page.waitForFunction(() => !document.querySelector('[data-testid="notification-body"] [data-testid="notification-push-effective"]'));
      assert.deepEqual([(await scopeDb('ALL')).push_enabled, (await scopeDb('INV')).push_enabled], [true, true]);
      // Requests only on save / upper switch (counted after the first load): 6 type + 2 scope PUTs, each followed by one reload.
      assert.deepEqual([policyRequests.filter(m => m === 'PUT').length, policyRequests.filter(m => m === 'GET').length], [8, 8]);
      await context.close();
    });

    await t.test('revision conflict: another admin saved first -> message + the actual saved state', async () => {
      const copy = notificationSettingsText.vi;
      const { page, context } = await open(U.master, { lang: 'vi', width: 1280 });
      // Another admin turns INV off after this page loaded.
      const { revision } = await scopeDb('INV');
      assert.equal((await inQueue(() => exec('notification_push_scope_update_v1', { p_actor_user_id: U.owner, p_scope_code: 'INV', p_expected_revision: revision, p_push_enabled: false }))).status, 'ok');
      assert.equal(await scopeSwitch(page, 'INV').isChecked(), true, 'switch holds the last read state');
      await scopeSwitch(page, 'INV').click();
      await area(page, 'INV').getByText(copy.scopeConflict).waitFor();
      assert.equal(await scopeSwitch(page, 'INV').isChecked(), false, 'reloaded to the saved state');
      assert.equal((await scopeDb('INV')).revision, revision + 1, 'the stale save never applied');
      await page.screenshot({ path: path.join(shots, 'conflict-vi-1280.png'), fullPage: true });
      await context.close();
    });

    await t.test('DB without 04A: switches disabled with the pending notice; type settings still grouped and savable', async () => {
      mode = 'no04a';
      try {
        for (const lang of ['ko', 'vi']) {
          const copy = notificationSettingsText[lang];
          const { page, context } = await open(U.owner, { lang, width: 390 });
          await page.getByTestId('push-scope-unavailable').getByText(copy.scopePending).waitFor();
          for (const code of ['ALL', ...NOTIFICATION_PUSH_AREAS]) {
            assert.equal(await scopeSwitch(page, code).isDisabled(), true, `${code} disabled`);
            assert.equal(await scopeSwitch(page, code).getAttribute('aria-checked'), 'false', `${code} never shown as applied`);
          }
          await area(page, 'INV').getByTestId('notification-area-toggle').click();
          const card = page.getByTestId(`notification-type-${POS}`);
          await card.waitFor();
          await card.getByTestId('notification-push-effective').getByText(copy.pushUnknown, { exact: false }).waitFor();
          assert.equal(await page.getByTestId('notification-area-unmapped').getByText(copy.unmappedNote, { exact: true }).count(), 0);
          await fits(page, `no04a-${lang}`);
          await page.screenshot({ path: path.join(shots, `no04a-${lang}-390.png`), fullPage: true });
          if (lang === 'ko') {
            await card.getByTestId('notification-details-toggle').click();
            const inAppSwitch = card.getByRole('switch', { name: copy.inApp, exact: true });
            assert.equal(await inAppSwitch.isChecked(), true);
            // Unknown upper state: the stored switches are shown as they are (not a normal OFF) + the unknown notice.
            assert.equal(await card.getByRole('switch', { name: copy.push, exact: true }).isChecked(), true);
            await card.getByTestId('notification-body').getByTestId('notification-push-effective').getByText(copy.pushUnknown, { exact: true }).waitFor();
            await inAppSwitch.click();
            assert.equal(await inAppSwitch.isChecked(), false);
            await card.getByRole('button', { name: copy.save, exact: true }).click();
            await card.getByText(copy.saved).waitFor();
            assert.equal((await policyDb()).in_app_enabled, false);
          }
          await context.close();
        }
      } finally { mode = 'db'; }
    });

    await t.test('08-C: reserve type registered OFF in LEDGER; existing type untouched; KO/VI x 320/400', async () => {
      const RESERVE = 'ledger.reserve_allocation_pending';
      // The exact registration statements of the 08-C migration (types / policies / type_push_areas).
      const migration = readFileSync('supabase/migrations/20261219094044_ledger_reserve_work_notifications.sql', 'utf8');
      const registration = migration.match(/insert into notification_private\.types[\s\S]*?'LEDGER',true\);/)[0];
      const before = await policyDb();
      await inQueue(() => db.exec(registration));
      for (const lang of ['ko', 'vi']) for (const width of [320, 400]) {
        const copy = notificationSettingsText[lang];
        const { page, context } = await open(lang === 'ko' ? U.owner : U.master, { lang, width });
        // Only an OFF type in LEDGER: the area reads as having no push-configured type (existing rule).
        assert.match(await area(page, 'LEDGER').getByTestId('notification-area-summary').textContent(), new RegExp(copy.scopeNoConfigured));
        assert.equal(await scopeSwitch(page, 'LEDGER').isDisabled(), true);
        await area(page, 'LEDGER').getByTestId('notification-area-toggle').click();
        const card = page.getByTestId(`notification-type-${RESERVE}`);
        await card.getByText(copy.typeNames[RESERVE], { exact: true }).waitFor();
        await card.getByTestId('notification-details-toggle').click();
        await card.getByText(copy.typeTriggers[RESERVE], { exact: true }).waitFor();
        assert.equal(await card.getByRole('switch', { name: copy.enabled }).isChecked(), false, 'registered OFF');
        for (const name of [copy.inApp, copy.push]) {
          const sw = card.getByRole('switch', { name, exact: true });
          assert.equal(await sw.isChecked(), false, `${name} shows the effective OFF`);
          assert.equal(await sw.isDisabled(), true);
        }
        assert.equal(await card.getByText(copy.inAppOnlyChannel, { exact: true }).count(), 0, 'push-capable type');
        await fits(page, `reserve-${lang}-${width}`);
        await page.screenshot({ path: path.join(shots, `08c-reserve-${lang}-${width}.png`), fullPage: true });
        await context.close();
      }
      assert.deepEqual(await policyDb(), before, 'existing type policy unchanged');
      const reserve = (await inQueue(() => db.query('select enabled,in_app_enabled,push_enabled,rules from notification_private.policies where type_code=$1', [RESERVE]))).rows[0];
      assert.deepEqual(reserve, { enabled: false, in_app_enabled: true, push_enabled: false, rules: { groups: [{ roles: ['owner', 'master'], parts: [] }], userIds: [] } });
    });

    await t.test('leader never sees the notification settings tab', async () => {
      const context = await browser.newContext({ viewport: { width: 390, height: 860 } });
      await context.addCookies([{ name: 'baba_session', value: createServerSessionToken(U.leaderBar), url: origin }]);
      await context.addInitScript(user => localStorage.setItem('baba_user', JSON.stringify(user)), { id: U.leaderBar, name: 'Leader Bar', role: 'leader', language: 'ko' });
      const page = await context.newPage();
      await page.route('**/*', route => { const u = new URL(route.request().url()); return u.hostname !== '127.0.0.1' && u.protocol !== 'data:' ? route.abort() : route.continue(); });
      await page.goto(origin + '/admin/settings/store');
      await page.locator('nav button').first().waitFor();
      assert.equal(await page.getByRole('button', { name: notificationSettingsText.ko.tab, exact: true }).count(), 0);
      await context.close();
    });

    assert.deepEqual(errors, [], 'no page errors');
    assert.deepEqual(consoleErrors, [], 'no console errors');
    assert.ok(!rpcLog.some(fn => /claim|upsert|resolve/.test(fn)), 'the settings screen never touches events or the queue');
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    await browser?.close().catch(() => {});
    if (server && server.exitCode === null) { server.kill(); await new Promise(resolve => server.once('exit', resolve)); }
    await new Promise(resolve => transport.close(resolve));
    await db.close();
    if (oldSecret === undefined) delete process.env.BABA_SESSION_SECRET; else process.env.BABA_SESSION_SECRET = oldSecret;
  }
});
