// BABA-NOTIFICATION-UI-REFINE-01-A: one card per audited day and its window by account, on the real page in a browser.
// Deferred fake transport only (no server, no database). Needs PLAYWRIGHT_MODULE_PATH. Captures: a new folder per run.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { ledgerDayText, notificationDetailText } from '../lib/text/notifications.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const CHECK = '/api/notifications/check';
const stubs = {
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,maxWidth:720,margin:"0 auto",fontFamily:"sans-serif"}},children);',
  '@/components/notifications/PushDeviceSettings': 'module.exports=()=>null;',
  '@/components/notifications/NotificationRefreshButton': 'exports.NotificationRefreshButton=props=>require("react").createElement("button",props,"R");',
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.invalidateMonthlyAttendanceSummary=()=>{};',
};
const NAMES = { store_cash: '매장 현금', baba_corporate_bank: '바바 법인계좌', cho_personal_custody: '개인(Cho)' };
const review = (id, detail, { date = '2026-12-31', body = '일반 운영경비 미반영\n시트 345,000₫ / APP 미확인', ...extra } = {}) => ({ id, typeCode: 'ledger.inventory_purchase_review', domain: 'ledger', severity: 'warning', status: 'open',
  titleKo: '장부 검토 필요', titleVi: 'Cần kiểm tra sổ sách', bodyKo: `${date} · ${body}`, bodyVi: `${date} · Chi phí vận hành · Chưa ghi sổ\nSheet 345,000₫ / APP chưa xác định`, subjectType: 'ledger_sheet_review', subjectId: String(id), href: '/admin/ledger/entries?month=2026-12',
  firstObservedAt: '2026-12-31T23:10:00Z', lastObservedAt: '2026-12-31T23:10:00Z', resolvedAt: null, readAt: null, check: null, checkVersion: String(id).padStart(32, 'a'), detail: { source: 'sheet', date, party: null, accountNames: NAMES, ...detail }, ...extra });
const expense = (id, account, sheet, more = {}, extra) => review(id, { kind: 'transaction', area: 'expense', account: { sheet: account, app: account },
  facts: { kind: 'transaction', amount: { sheet, app: null }, differences: { amount: { sheet, app: null } } }, ...more }, extra);
const CASH = { account: 'store_cash', sheet: 12095200, app: 13455200, explained: 295000, residual: -1655000, through: '2026-12-31', at: '2026-12-31T23:05:00Z' };
const info = { description: 'QA 12월 31일 얼음 및 소모품 구매 아주 긴 거래 내용 설명', party: { kind: 'partner', id: 3, name: 'QA Công ty TNHH Thương mại Dịch vụ Hoàng Phương' }, source: 'sheet2026:tab20261231:line-ice', evidence: ['evidence:photo-20261231-001'],
  processing: { status: 'failed', reason: 'timeout', at: '2026-12-31T23:05:00Z', attempts: [{ at: '2026-12-31T22:58:00Z', result: 'failed', ref: 'workflow:run-20270101-0600' }] } };
const day = [
  expense(85, 'store_cash', 345000, { info, balances: [CASH] }),
  review(84, { kind: 'account', area: null, account: { sheet: 'store_cash', app: 'store_cash' }, balances: [CASH], facts: { kind: 'account', account: 'store_cash', residual: -1655000 } },
    { body: '매장 현금 · 차액 원인 미확인\n시트 12,095,200₫ / APP 13,455,200₫ · 미확인 차액 -1,655,000₫' }),
  expense(83, 'cho_personal_custody', 90000),
  review(82, { kind: 'transaction', area: 'transfer', account: { sheet: 'store_cash>cho_personal_custody', app: 'store_cash>baba_corporate_bank' }, facts: { kind: 'transaction', amount: { sheet: 500000, app: 500000 }, differences: { account: { sheet: 'store_cash>cho_personal_custody', app: 'store_cash>baba_corporate_bank' } } } }),
];
const done = expense(81, 'store_cash', 50000, { balances: [CASH] }, { status: 'resolved', resolvedAt: '2027-01-01T01:00:00Z', checkVersion: null });
const other = expense(70, 'store_cash', 20000, {}, { date: '2026-12-25' });

async function reply(page, part, body, { status = 200, method = 'GET' } = {}) {
  await page.waitForFunction(([part, method]) => window.qa.requests.some(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method), [part, method]);
  await page.evaluate(([part, body, status, method]) => {
    const r = window.qa.requests.find(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method);
    r.done = true; r.resolve(Response.json(body, { status }));
  }, [part, body, status, method]);
}
const list = (page, items, more = {}) => reply(page, '/api/notifications?', { ok: true, available: true, items, nextBeforeId: null, ...more });
async function open(page, items, more, { lang = 'ko', width = 390 } = {}) {
  await page.setViewportSize({ width, height: 760 }); await page.reload();
  await page.evaluate(lang => { localStorage.setItem('baba_user', JSON.stringify({ id: 1, role: 'owner' })); window.qa.lang = lang; window.qa.pathname = '/notifications'; window.fetch = window.qa.fetch; window.mount(); }, lang);
  await list(page, items, more);
}
const dialog = page => page.locator('[data-notification-detail-dialog]');
const cards = page => page.locator('[data-ledger-day-card]').evaluateAll(n => n.map(x => [x.dataset.ledgerDayCard, x.querySelector('[data-notification-detail]').innerText, x.dataset.status]));
const requests = page => page.evaluate(() => window.qa.requests.map(r => `${r.init?.method ?? 'GET'} ${r.url}`));
const section = (page, key) => dialog(page).locator(`[data-ledger-account="${key}"]`);
const CASH_KEY = 'account:store_cash|store_cash', RED = 'rgb(220, 38, 38)';

test('KO/VI at 320, 390 and 1280 px: one card a day, folded accounts, figures of the check and every detail of a transaction', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs), { page, errors = [] } = fixture;
  try {
    mkdirSync('.local', { recursive: true }); const shots = mkdtempSync('.local/notification-ledger-day-');
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const t = ledgerDayText[lang], ko = lang === 'ko', fits = async what => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${lang} ${width} ${what}`);
      await open(page, [...day, other], { related: [done], relatedComplete: true }, { lang, width });
      await page.locator('[data-ledger-day-card]').first().waitFor();
      assert.deepEqual(await cards(page), [['2026-12-31', `${ko ? '12/31' : '31/12'} · ${t.open(4, 5, false)}`, 'open'], ['2026-12-25', `${ko ? '12/25' : '25/12'} · ${t.open(1, 1, false)}`, 'open']]);
      await page.screenshot({ path: `${shots}/${lang}-${width}-cards.png` }); await fits('cards');
      const before = (await requests(page)).length;
      await page.locator('[data-ledger-day-card]').first().locator('[data-notification-detail]').click(); await dialog(page).waitFor();
      assert.deepEqual(await dialog(page).locator('[data-ledger-account]').evaluateAll(n => n.map(x => x.dataset.ledgerAccount)),
        [CASH_KEY, 'account:cho_personal_custody|cho_personal_custody', 'pair:store_cash>cho_personal_custody|store_cash>baba_corporate_bank']);
      assert.equal(await dialog(page).locator('[data-ledger-item]').count(), 0, 'folded at first');
      const figures = await section(page, CASH_KEY).locator('dd').allInnerTexts();
      assert.deepEqual(figures, ['12,095,200₫', '13,455,200₫', '-1,360,000₫', '+295,000₫', '-1,655,000₫']);
      assert.equal(await section(page, CASH_KEY).locator('dd').last().evaluate(n => getComputedStyle(n).color), RED);
      assert.ok((await dialog(page).innerText()).includes(t.then) && (await dialog(page).innerText()).includes(t.noBalance));
      await page.screenshot({ path: `${shots}/${lang}-${width}-folded.png` });
      await section(page, CASH_KEY).locator('[aria-expanded]').click();
      assert.deepEqual(await dialog(page).locator('[data-ledger-item]').evaluateAll(n => n.map(x => [x.dataset.ledgerItem, x.dataset.status])), [['85', 'open'], ['84', 'open'], ['81', 'resolved']]);
      const rows = Object.fromEntries(await dialog(page).locator('[data-ledger-item="85"] [data-detail-row]').evaluateAll(n => n.map(x => [x.dataset.detailRow, x.innerText])));
      for (const key of ['date', 'party', 'issue', 'sheet', 'app', 'description', 'records', 'processing', 'reason', 'attempts', 'source', 'evidence']) assert.ok(rows[key], `${key} ${JSON.stringify(rows)}`);
      assert.notEqual(rows.issue, rows.reason); if (ko) assert.equal(rows.reason, '응답 시간 초과');
      assert.equal(await dialog(page).locator('[data-ledger-item="85"] [data-processing]').count(), 0);
      assert.equal(await dialog(page).locator('[data-ledger-item="81"] [data-processing="none"]').innerText(), t.noProcessing);
      assert.ok(await dialog(page).evaluate(n => n.scrollWidth <= innerWidth && [...n.querySelectorAll('dd, dt, button, p')].every(x => x.scrollWidth <= x.clientWidth + 1)), `${lang} ${width} window text`);
      for (const box of await dialog(page).locator('button').evaluateAll(n => n.map(x => x.getBoundingClientRect().height))) assert.ok(box >= 44);
      await page.screenshot({ path: `${shots}/${lang}-${width}-unfolded.png` });
      await page.keyboard.press('Escape'); await dialog(page).waitFor({ state: 'detached' });
      assert.equal((await requests(page)).length, before, 'the window asks for nothing');
    }
    assert.deepEqual(errors, []);
  } finally { await fixture.close(); }
});

test('a single notification is confirmed in its own window and the day comes back as it was left; there is no confirmation for the day', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs), { page } = fixture, t = notificationDetailText.ko;
  try {
    await open(page, day, { related: [done], relatedComplete: true });
    await page.locator('[data-ledger-day-card] [data-notification-detail]').click(); await dialog(page).waitFor();
    assert.equal(await dialog(page).getByRole('button', { name: t.complete }).count(), 0);
    await section(page, CASH_KEY).locator('[aria-expanded]').click();
    await dialog(page).locator('[data-ledger-item="85"] button').click();
    await dialog(page).getByRole('button', { name: t.complete }).waitFor();
    // Keeping it: back to the day, still unfolded.
    await dialog(page).getByRole('button', { name: t.keep }).click();
    await dialog(page).locator('[data-ledger-item="85"] button').click();
    await dialog(page).getByRole('button', { name: t.complete }).click();
    assert.deepEqual(await page.evaluate(() => window.qa.requests.filter(r => r.init?.method === 'POST').map(r => JSON.parse(r.init.body))), [{ id: 85, typeCode: 'ledger.inventory_purchase_review', version: day[0].checkVersion }]);
    const check = { at: '2027-01-01T03:00:00Z', by: 'QA Owner' };
    await reply(page, CHECK, { ok: true, available: true, already: false, check }, { method: 'POST' });
    const item = dialog(page).locator('[data-ledger-item="85"]'); await item.waitFor();
    assert.equal(await item.getAttribute('data-status'), 'resolved'); assert.ok((await item.innerText()).includes(t.cardChecked));
    assert.ok((await dialog(page).innerText()).includes('미해결 3건 / 전체 5건')); assert.ok((await dialog(page).innerText()).includes(t.saved));
    // The refresh behind it: the same answer from the server.
    await reply(page, '/api/notifications/summary', { ok: true, available: true, unreadCount: 0, openCount: 3 });
    await list(page, day.slice(1), { related: [{ ...day[0], status: 'resolved', check, checkVersion: null }, done], relatedComplete: true });
    await page.waitForFunction(() => window.qa.requests.every(r => r.done)); await page.waitForTimeout(150);
    assert.equal(await item.getAttribute('data-status'), 'resolved'); assert.ok((await dialog(page).innerText()).includes('미해결 3건 / 전체 5건'));
  } finally { await fixture.close(); }
});

test('pages and tabs: the day is whole at once, loaded pages add no second card; with the old DB a count is never more than known', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs), { page } = fixture;
  const pos = { ...day[0], id: 90, typeCode: 'sales.payment_mismatch', domain: 'sales', titleKo: 'POS', titleVi: 'POS', bodyKo: 'x', bodyVi: 'x', detail: null, subjectType: 'x' };
  const internal = { ...day[0], id: 60, subjectType: 'inventory_log', titleKo: '입고 장부 검토 필요', bodyKo: '2026-12-31 · QA', detail: null, checkVersion: null };
  try {
    await open(page, [pos, day[0], internal], { nextBeforeId: 60, related: [...day.slice(1), done], relatedComplete: true });
    await page.locator('[data-ledger-day-card]').waitFor();
    assert.deepEqual(await cards(page), [['2026-12-31', '12/31 · 미해결 4건 / 전체 5건', 'open']]);
    assert.equal(await page.locator('[data-notification-id]').count(), 3, 'other notifications keep their own card');
    await page.getByRole('button', { name: /더 보기/ }).click();
    await list(page, day.slice(1), { related: [day[0], done], relatedComplete: true });
    await page.getByRole('button', { name: /더 보기/ }).waitFor({ state: 'detached' });
    assert.deepEqual(await cards(page), [['2026-12-31', '12/31 · 미해결 4건 / 전체 5건', 'open']]);
    // Before the migration.
    await open(page, [pos, ...day.slice(0, 2)], { nextBeforeId: 84 }); await page.locator('[data-ledger-day-card]').waitFor();
    assert.deepEqual(await cards(page), [['2026-12-31', '12/31 · 미해결 2건 이상', 'open']]);
    await page.getByRole('button', { name: /더 보기/ }).click(); await list(page, day.slice(2));
    await page.getByText('12/31 · 미해결 4건', { exact: true }).waitFor();
    assert.equal((await cards(page)).length, 1);
    // Only resolved ones: nothing claims to be open.
    await open(page, [done], { related: [], relatedComplete: true }); await page.locator('[data-ledger-day-card]').waitFor();
    assert.deepEqual(await cards(page), [['2026-12-31', '12/31 · 전체 1건 모두 해결', 'resolved']]);
  } finally { await fixture.close(); }
});
