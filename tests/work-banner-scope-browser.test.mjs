import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { offlineUiBase } from './helpers/offline-ui-base.mjs';
import { overview, order } from './helpers/table-overview-fixture.mjs';
import { projectTableDetail } from '../lib/sales/table-detail.ts';
import { salesCloseText } from '../lib/text/sales-close.ts';
import { tablesText } from '../lib/text/tables.ts';

const base = offlineUiBase();
const require = createRequire(import.meta.url);
const skip = !base || !process.env.PLAYWRIGHT_MODULE_PATH;
const day = '2026-10-20';
const user = { id: 1, name: 'Offline QA', role: 'owner', part: 'hall', language: 'ko' };

async function browserFixture(run, profile = user) {
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.QA_BROWSER_PATH ||
    'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(value => localStorage.setItem('baba_user', JSON.stringify(value)), profile);
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(base).origin) return route.abort();
      if (url.pathname === '/api/session') return route.fulfill({ json: { authenticated: true, user: profile } });
      if (url.pathname.startsWith('/api/')) return route.fulfill({ json: { ok: true } });
      return route.continue();
    });
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

function switchScope(page, ...users) {
  return page.evaluate(profiles => {
    for (const profile of profiles) {
      localStorage.setItem('baba_user', JSON.stringify(profile));
      window.dispatchEvent(new Event('baba_user_updated'));
    }
  }, users);
}

test('POS role round trip discards confirmation; a late close does not drive the new scope', { skip, timeout: 90000 }, async () => {
  await browserFixture(async page => {
    const text = salesCloseText.ko;
    const writeStarted = Promise.withResolvers(), finishWrite = Promise.withResolvers(), writeSent = Promise.withResolvers();
    let reads = 0, posts = 0, salesReads = 0;
    await page.route('**/api/admin/sales/today?*', route => {
      salesReads++;
      return route.fulfill({ json: { ok: true, businessDate: day } });
    });
    await page.route('**/api/admin/sales/close-status?*', route => {
      reads++;
      return route.fulfill({ json: { ok: true, businessDate: day, businessPhase: 'past', canClose: true,
        sourceValid: true, closeEligibilityReason: 'eligible', ledgerProjection: { status: 'not_closed' },
        pendingPayments: { count: 0 }, pendingHoldDates: [] } });
    });
    await page.route('**/api/admin/sales/close', async route => {
      posts++;
      writeStarted.resolve();
      await finishWrite.promise;
      await route.fulfill({ json: { ok: true } });
      writeSent.resolve();
    });
    await page.goto(base + '/admin/sales?businessDate=' + day);
    const close = page.getByRole('button', { name: text.close, exact: true });
    const confirm = page.getByRole('dialog', { name: text.manualCloseConfirmTitle });
    await close.click();
    await confirm.waitFor();
    const initialReads = reads;
    await switchScope(page, { ...user, role: 'manager', part: 'kitchen' }, user);
    await confirm.waitFor({ state: 'hidden' });
    await close.click();
    assert.equal(reads, initialReads + 1, 'one close-status read for the newly rendered scope');
    await confirm.getByRole('button', { name: text.proceedClose }).click();
    await writeStarted.promise;
    await switchScope(page, { ...user, id: 2 });
    await confirm.waitFor({ state: 'hidden' });
    const working = page.getByRole('button', { name: text.working, exact: true });
    await working.waitFor();
    await switchScope(page, user);
    await working.waitFor();
    const counts = [reads, salesReads];
    finishWrite.resolve();
    await writeSent.promise;
    await close.waitFor();
    assert.equal(await page.getByText(text.done, { exact: true }).count(), 0);
    assert.equal(await confirm.count(), 0);
    assert.equal(posts, 1);
    assert.equal(salesReads, counts[1], 'old close did not reload sales');
    assert.equal(reads, counts[0], 'old close did not reload status');
    console.log(JSON.stringify({ screen: 'pos', initialReads, reads, posts }));
  });
});

test('table round trip aborts old overview and detail and discards delayed cleaning feedback', { skip, timeout: 90000 }, async () => {
  await browserFixture(async page => {
    const t = tablesText.ko;
    const initial = overview({ orders: [order('paid', 'A1', { status: 4 })] });
    const tile = { ...initial.tables.find(row => row.name === 'A1'), state: 'paid', orders: [] };
    const board = { ...initial, tables: initial.tables.map(row => row.id === tile.id ? tile : row) };
    const detail = { ...projectTableDetail({ table: tile, catalog: board.tables, overview: board,
      orders: [], receipts: [], now: new Date(board.serverNow), historyFrom: board.businessDate }), table: tile,
      cleaning: { enabled: true, reason: 'ready', token: { businessDate: board.businessDate, receiptId: 1, evidenceKey: 'a'.repeat(32) } } };
    const overviewStarted = Promise.withResolvers(), finishOverview = Promise.withResolvers();
    const detailStarted = Promise.withResolvers(), finishDetail = Promise.withResolvers();
    const cleanStarted = Promise.withResolvers(), finishClean = Promise.withResolvers();
    let reads = 0, details = 0, posts = 0, mode = 'healthy', holdDetail = true;
    await page.route('**/api/tables', async route => {
      reads++;
      if (mode === 'held') {
        overviewStarted.resolve();
        await finishOverview.promise;
        return route.fulfill({ status: 403, json: {} }).catch(() => {});
      }
      if (mode === 'failed') return route.fulfill({ status: 503, json: {} });
      return route.fulfill({ json: { ok: true, overview: board } });
    });
    await page.route('**/api/tables/*/detail', async route => {
      details++;
      if (holdDetail) {
        detailStarted.resolve();
        await finishDetail.promise;
        return route.fulfill({ status: 403, json: {} }).catch(() => {});
      }
      return route.fulfill({ json: { ok: true, detail } });
    });
    await page.route('**/api/tables/*/clean', async route => {
      posts++;
      cleanStarted.resolve();
      await finishClean.promise;
      return route.fulfill({ status: 401, json: {} });
    });
    await page.goto(base + '/tables');
    const button = page.getByRole('button', { name: /^A1 ·/ });
    const refresh = page.getByRole('button', { name: t.refresh, exact: true });
    const sheet = page.getByRole('dialog');
    await button.click();
    await detailStarted.promise;
    const beforeSwitch = reads;
    holdDetail = false;
    await page.evaluate(([oldValue, newValue]) => {
      // Another tab wrote B and restored A before these events reached this tab.
      window.dispatchEvent(new StorageEvent('storage', { key: 'baba_user', oldValue, newValue }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'baba_user', oldValue: newValue, newValue: oldValue }));
    }, [JSON.stringify(user), JSON.stringify({ ...user, id: 2 })]);
    await sheet.waitFor({ state: 'hidden' });
    finishDetail.resolve();
    await button.waitFor();
    assert.equal(reads, beforeSwitch + 1);
    mode = 'held';
    await refresh.click();
    await overviewStarted.promise;
    mode = 'healthy';
    await switchScope(page, { ...user, role: 'manager', part: 'kitchen' }, user);
    await button.click();
    finishOverview.resolve();
    await sheet.getByRole('button', { name: t.clean }).click();
    await cleanStarted.promise;
    const beforeCleanSwitch = reads;
    await switchScope(page, { ...user, id: 2 }, user);
    await sheet.waitFor({ state: 'hidden' });
    await button.waitFor();
    const stableReads = reads;
    const cleanResponse = page.waitForResponse(response => response.url().endsWith('/clean'));
    finishClean.resolve();
    await cleanResponse;
    mode = 'failed';
    await refresh.click();
    await page.getByText(t.refreshDelayedTitle, { exact: true }).waitFor();
    assert.equal(stableReads, beforeCleanSwitch + 1);
    assert.equal(reads, stableReads + 1, 'late cleaning feedback caused no extra refresh');
    assert.equal(details, 2);
    assert.equal(posts, 1);
    assert.equal(new URL(page.url()).pathname, '/tables');
    await mkdir('.qa-review/work-banner-scope', { recursive: true });
    await page.screenshot({ path: '.qa-review/work-banner-scope/tables-ko-delayed.png' });
    console.log(JSON.stringify({ screen: 'tables', reads, details, posts }));
  });
});
