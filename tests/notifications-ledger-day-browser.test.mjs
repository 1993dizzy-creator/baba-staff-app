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
  '@/components/notifications/NotificationRefreshButton': 'exports.NotificationRefreshButton=()=>require("react").createElement("button",{"data-refresh":true,onClick:()=>void require("@/lib/notifications/client").refreshNotificationSummary("manual")},"R");',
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
const info = { description: 'QA 12월 31일 얼음 및 소모품 구매 아주 긴 거래 내용 설명', party: { kind: 'partner', id: 3, name: 'QA Công ty TNHH Thương mại Dịch vụ Hoàng Phương', basis: 'reported' }, source: 'sheet2026:tab20261231:line-ice', evidence: ['evidence:photo-20261231-001'],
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

/** The numbers of a day as the DB gives them. */
const sum = (open, total, extra = {}) => ({ date: '2026-12-31', open, total, severity: open ? 'warning' : null, latestAt: '2026-12-31T23:10:00Z', changedAt: '2026-12-31T23:10:00Z', ...extra });
/** As the route sends them in a list. */
const bare = item => ({ ...item, detail: undefined });
async function reply(page, part, body, { status = 200, method = 'GET' } = {}) {
  await page.waitForFunction(([part, method]) => window.qa.requests.some(r => !r.done && !r.init?.signal?.aborted && r.url.includes(part) && (r.init?.method ?? 'GET') === method), [part, method]);
  await page.evaluate(([part, body, status, method]) => {
    const r = window.qa.requests.find(r => !r.done && !r.init?.signal?.aborted && r.url.includes(part) && (r.init?.method ?? 'GET') === method);
    r.done = true; r.resolve(Response.json(body, { status }));
  }, [part, body, status, method]);
}
const list = (page, items, more = {}) => reply(page, '/api/notifications?days=1&filter=', { ok: true, available: true, items, nextBeforeId: null, ...more });
const dayUrl = '/api/notifications?days=1&filter=ledger_day%3A2026-12-31';
const answer = (page, items, more = {}, options) => reply(page, dayUrl, { ok: true, available: true, items, nextBeforeId: null, ledgerDays: [sum(4, 5)], ...more }, options);
const DAYS = { ledgerDays: [sum(4, 5)] };
const openDay = async page => { await page.locator('[data-ledger-day-card="2026-12-31"] [data-notification-detail]').click(); await dialog(page).waitFor(); };
const text = page => dialog(page).innerText();
const settled = page => page.waitForFunction(() => window.qa.requests.every(r => r.done || r.init?.signal?.aborted));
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
      await open(page, [...day, other].map(bare), { ledgerDays: [sum(4, 5), sum(1, 1, { date: '2026-12-25' })] }, { lang, width });
      await page.locator('[data-ledger-day-card]').first().waitFor();
      assert.deepEqual(await cards(page), [['2026-12-31', `${ko ? '12/31' : '31/12'} · ${t.open(4, 5, false)}`, 'open'], ['2026-12-25', `${ko ? '12/25' : '25/12'} · ${t.open(1, 1, false)}`, 'open']]);
      await page.screenshot({ path: `${shots}/${lang}-${width}-cards.png` }); await fits('cards');
      const before = (await requests(page)).length;
      await openDay(page);
      assert.deepEqual([await dialog(page).locator('[data-ledger-reading]').innerText(), await dialog(page).locator('[data-ledger-account]').count(), (await text(page)).includes(t.open(4, 5, false))], [t.loading, 0, true]);
      await answer(page, [...day, done]); await section(page, CASH_KEY).waitFor();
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
      for (const key of ['date', 'partyReported', 'issue', 'sheet', 'app', 'description', 'records', 'processing', 'reason', 'attempts', 'source', 'evidence']) assert.ok(rows[key], `${key} ${JSON.stringify(rows)}`);
      assert.notEqual(rows.issue, rows.reason); if (ko) assert.equal(rows.reason, '응답 시간 초과');
      assert.equal(await dialog(page).locator('[data-ledger-item="85"] [data-processing]').count(), 0);
      assert.equal(await dialog(page).locator('[data-ledger-item="81"] [data-processing="none"]').innerText(), t.noProcessing);
      assert.ok(await dialog(page).evaluate(n => n.scrollWidth <= innerWidth && [...n.querySelectorAll('dd, dt, button, p')].every(x => x.scrollWidth <= x.clientWidth + 1)), `${lang} ${width} window text`);
      for (const box of await dialog(page).locator('button').evaluateAll(n => n.map(x => x.getBoundingClientRect().height))) assert.ok(box >= 44);
      await page.screenshot({ path: `${shots}/${lang}-${width}-unfolded.png` });
      await page.keyboard.press('Escape'); await dialog(page).waitFor({ state: 'detached' });
      assert.deepEqual((await requests(page)).slice(before), ['GET /api/notifications?days=1&filter=ledger_day%3A2026-12-31'], 'one read when it is opened, no other');
    }
    assert.deepEqual(errors, []);
  } finally { await fixture.close(); }
});

const DETAIL = notificationDetailText.ko, T = ledgerDayText.ko;
const confirmButton = page => dialog(page).getByRole('button', { name: DETAIL.complete });
const showItem = (page, id) => dialog(page).locator(`[data-ledger-item="${id}"] button`).click();
const with_ = fn => async () => { const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs); try { await fn(fixture.page); } finally { await fixture.close(); } };

test('a single notification is confirmed in its own window; the day comes back as it was left with the newest numbers; no confirmation for the day', options, with_(async page => {
  await open(page, day.map(bare), DAYS); await openDay(page); await answer(page, [...day, done]);
  await section(page, CASH_KEY).locator('[aria-expanded]').click(); assert.equal(await confirmButton(page).count(), 0);
  await showItem(page, 85); await dialog(page).getByRole('button', { name: DETAIL.keep }).click();
  await showItem(page, 85); await confirmButton(page).click();
  assert.deepEqual(await page.evaluate(() => window.qa.requests.filter(r => r.init?.method === 'POST').map(r => JSON.parse(r.init.body))), [{ id: 85, typeCode: 'ledger.inventory_purchase_review', version: day[0].checkVersion }]);
  const check = { at: '2027-01-01T03:00:00Z', by: 'QA Owner' };
  await reply(page, CHECK, { ok: true, available: true, already: false, check }, { method: 'POST' });
  const item = dialog(page).locator('[data-ledger-item="85"]'); await item.waitFor();
  assert.deepEqual([await item.getAttribute('data-status'), (await item.innerText()).includes(DETAIL.cardChecked), (await text(page)).includes('미해결 3건 / 전체 5건'), (await text(page)).includes(DETAIL.saved)], ['resolved', true, true, true]);
  // The refresh behind it says the same: nothing is called old, and nothing more is asked.
  await reply(page, '/api/notifications/summary', { ok: true, available: true, unreadCount: 0, openCount: 3 });
  await list(page, day.slice(1).map(bare), { ledgerDays: [sum(3, 5, { changedAt: check.at })] }); await settled(page); await page.waitForTimeout(150);
  assert.deepEqual([await item.getAttribute('data-status'), await dialog(page).locator('[data-ledger-stale]').count(), (await requests(page)).filter(r => r.includes('ledger_day')).length], ['resolved', 0, 1]);
}));

test('another administrator or the next check in between: said, and read again only when asked; a refused confirmation gets the newest content', options, with_(async page => {
  await open(page, day.map(bare), DAYS); await openDay(page); await answer(page, [...day, done]);
  await section(page, CASH_KEY).locator('[aria-expanded]').click(); await showItem(page, 85); await confirmButton(page).click();
  await reply(page, CHECK, { ok: false, code: 'VERSION_CONFLICT' }, { method: 'POST', status: 409 });
  const newer = { ...day[0], checkVersion: 'b'.repeat(32), detail: { ...day[0].detail, info: { ...info, description: 'QA 새 내용' } } }, later = sum(4, 5, { changedAt: '2027-01-01T02:00:00Z' });
  await answer(page, [newer, ...day.slice(1), done], { ledgerDays: [later] }); await dialog(page).getByText('QA 새 내용').waitFor();
  await confirmButton(page).click();
  assert.equal(await page.evaluate(() => JSON.parse(window.qa.requests.filter(r => r.init?.method === 'POST').at(-1).init.body).version), 'b'.repeat(32), 'a new confirmation is for what is shown now');
  await reply(page, CHECK, { ok: false, code: 'ALREADY_RESOLVED' }, { method: 'POST', status: 409 }); await answer(page, [newer, ...day.slice(1), done], { ledgerDays: [later] });
  await dialog(page).getByRole('button', { name: DETAIL.keep }).click();
  await reply(page, '/api/notifications/summary', { ok: true, available: true, unreadCount: 0, openCount: 2 }).catch(() => {});
  await list(page, day.slice(2).map(bare), { ledgerDays: [sum(2, 5, { changedAt: '2027-01-01T04:00:00Z' })] });
  await dialog(page).locator('[data-ledger-stale]').waitFor(); assert.ok((await text(page)).includes('미해결 2건 / 전체 5건'), 'the head has the newest numbers');
  const asked = (await requests(page)).length; await page.waitForTimeout(200); assert.equal((await requests(page)).length, asked, 'not asked by itself');
  await dialog(page).getByRole('button', { name: T.retry }).click();
  await answer(page, [...day.slice(0, 2).map(i => ({ ...i, status: 'resolved', checkVersion: null })), ...day.slice(2), done], { ledgerDays: [sum(2, 5, { changedAt: '2027-01-01T04:00:00Z' })] });
  await dialog(page).locator('[data-ledger-stale]').waitFor({ state: 'detached' });
  assert.equal(await section(page, CASH_KEY).locator('[aria-expanded]').innerText().then(t => t.includes('3건 해결')), true);
}));

test('more than one page of a day: every one is reached once, a part is called a part, failures are no result', options, with_(async page => {
  const many = Array.from({ length: 130 }, (_, n) => expense(1000 - n, 'store_cash', 1000 + n, {}, n < 120 ? { status: 'resolved', checkVersion: null } : {})), numbers = { ledgerDays: [sum(10, 130)] };
  await open(page, many.slice(120).map(bare), numbers); await openDay(page);
  // Failed: neither zero nor resolved.
  await answer(page, [], {}, { status: 503 }); await dialog(page).getByRole('alert').waitFor();
  assert.ok((await text(page)).includes(T.failed) && (await text(page)).includes('미해결 10건 / 전체 130건')); assert.doesNotMatch(await text(page), /모두 해결| 0건/);
  await dialog(page).getByRole('button', { name: T.retry }).click(); await answer(page, many.slice(0, 50), { nextBeforeId: 951, ...numbers });
  const head = section(page, CASH_KEY).locator('[aria-expanded]'); await head.waitFor();
  assert.ok((await head.innerText()).includes('불러온 50건 중 미해결 0건')); assert.ok((await text(page)).includes('전체 130건 중 50건을 불러왔습니다'));
  const more = dialog(page).locator('[data-ledger-more]'); await more.click(); await answer(page, many.slice(50, 100), { nextBeforeId: 901, ...numbers });
  await dialog(page).getByText('불러온 100건 중 미해결 0건').waitFor(); await more.click(); await answer(page, [], {}, { status: 500 });
  await dialog(page).getByRole('alert').waitFor(); assert.ok((await head.innerText()).includes('불러온 100건'), 'what was read stays, as a part');
  await dialog(page).getByRole('button', { name: T.retry }).click(); await answer(page, many.slice(0, 50), { nextBeforeId: 951, ...numbers });
  for (const [from, next] of [[50, 901], [100, null]]) { await more.click(); await answer(page, many.slice(from, from + 50), { nextBeforeId: next, ...numbers }); await dialog(page).locator('[data-ledger-reading]').waitFor({ state: 'detached' }); }
  assert.ok((await head.innerText()).includes('미해결 10 / 130건')); await head.click();
  assert.deepEqual([await dialog(page).locator('[data-ledger-item]').count(), await more.count(), await dialog(page).locator('[data-ledger-partial]').count()], [130, 0, 0]);
  assert.deepEqual((await requests(page)).filter(r => r.includes('before=')).map(r => r.match(/before=(\d+)/)[1]), ['951', '901', '951', '901']);
}));

test('another account, a closed window and a late answer: nothing of the former one is shown', options, with_(async page => {
  await open(page, day.map(bare), DAYS); await openDay(page);
  await page.keyboard.press('Escape'); await dialog(page).waitFor({ state: 'detached' });
  await page.evaluate(() => { const r = window.qa.requests.find(r => r.url.includes('ledger_day')); r.done = true; r.resolve(Response.json({ ok: true, available: true, items: [], nextBeforeId: null, ledgerDays: [] })); });
  await page.waitForTimeout(100); assert.deepEqual([await dialog(page).count(), (await cards(page))[0][1]], [0, '12/31 · 미해결 4건 / 전체 5건'], 'a late answer changes nothing');
  await openDay(page); await page.evaluate(() => { localStorage.setItem('baba_user', JSON.stringify({ id: 2, role: 'owner' })); window.dispatchEvent(new Event('baba_user_updated')); });
  await dialog(page).waitFor({ state: 'detached' });
  await page.evaluate(items => { const r = window.qa.requests.findLast(r => r.url.includes('ledger_day')); r.done = true; r.resolve(Response.json({ ok: true, available: true, items, nextBeforeId: null, ledgerDays: [] })); }, day);
  await list(page, [], { ledgerDays: [] }); await settled(page); await page.waitForTimeout(100);
  assert.deepEqual([await dialog(page).count(), await cards(page)], [0, []]);
  await open(page, day.map(bare), DAYS); await openDay(page); await reply(page, dayUrl, { ok: false, code: 'FORBIDDEN' }, { status: 403 });
  await dialog(page).waitFor({ state: 'detached' }); assert.deepEqual(await cards(page), [], 'a lost right takes everything away');
}));

test('pages and tabs: one card with exact numbers, a mixed day is never resolved; with the old DB only what is known', options, with_(async page => {
  const pos = { ...day[0], id: 90, typeCode: 'sales.payment_mismatch', domain: 'sales', titleKo: 'POS', titleVi: 'POS', bodyKo: 'x', bodyVi: 'x', detail: null, subjectType: 'x' };
  const internal = { ...day[0], id: 60, subjectType: 'inventory_log', titleKo: '입고 장부 검토 필요', bodyKo: '2026-12-31 · QA', detail: null, checkVersion: null };
  const button = page.getByRole('button', { name: /더 보기/ });
  await open(page, [pos, bare(day[0]), internal], { nextBeforeId: 60, ...DAYS }); await page.locator('[data-ledger-day-card]').waitFor();
  assert.deepEqual([await cards(page), await page.locator('[data-notification-id]').count()], [[['2026-12-31', '12/31 · 미해결 4건 / 전체 5건', 'open']], 3], 'other notifications keep their own card');
  // A page with nothing but that day goes on to the next one.
  await button.click(); await list(page, day.slice(1, 3).map(bare), { nextBeforeId: 59, ...DAYS }); await list(page, [bare(other)], { ledgerDays: [sum(1, 1, { date: '2026-12-25' })] });
  await page.locator('[data-ledger-day-card="2026-12-25"]').waitFor(); assert.deepEqual((await cards(page))[0], ['2026-12-31', '12/31 · 미해결 4건 / 전체 5건', 'open']);
  await open(page, [bare(done)], DAYS); await page.locator('[data-ledger-day-card]').waitFor();
  assert.deepEqual(await cards(page), [['2026-12-31', '12/31 · 미해결 4건 / 전체 5건', 'open']], 'only a resolved one is loaded, the day is not resolved');
  await open(page, [bare(done)], { ledgerDays: [sum(0, 1)] }); await page.locator('[data-ledger-day-card]').waitFor();
  assert.deepEqual(await cards(page), [['2026-12-31', '12/31 · 전체 1건 모두 해결', 'resolved']]);
  // Before the migration.
  await open(page, [pos, ...day.slice(0, 2)], { nextBeforeId: 84 }); await page.locator('[data-ledger-day-card]').waitFor();
  assert.deepEqual(await cards(page), [['2026-12-31', '12/31 · 미해결 2건 이상', 'open']]);
  await openDay(page); assert.ok((await text(page)).includes('불러온 2건 중 미해결 2건')); assert.equal((await requests(page)).some(r => r.includes('ledger_day')), false, 'the old DB is not asked for a day');
  await page.keyboard.press('Escape'); await dialog(page).waitFor({ state: 'detached' });
  await button.click(); await list(page, day.slice(2)); await page.getByText('12/31 · 미해결 4건', { exact: true }).waitFor(); assert.equal((await cards(page)).length, 1);
  await page.getByRole('button', { name: '해결', exact: true }).click(); await list(page, [done]); await page.locator('[data-ledger-day-card][data-status="unknown"]').waitFor();
  assert.deepEqual(await cards(page), [['2026-12-31', '12/31 · 미해결 여부 미확인 · 확인된 해결 1건', 'unknown']]);
  assert.equal(await page.locator('[data-ledger-day-card] [data-notification-status]').innerText(), T.unknownState);
}));

// FIX-02: the list was read again while the window of a day is open, as the bell does (every 120 s, on return, by hand).
const refresh = async page => { await page.locator('[data-refresh]').evaluate(b => b.click()); await reply(page, '/api/notifications/summary', { ok: true, available: true, unreadCount: 0, openCount: 0 }); };
const state = async page => { await settled(page); await page.waitForTimeout(80); const note = dialog(page).locator('[data-ledger-stale]'); return [await note.count() ? await note.getAttribute('data-ledger-stale') : null, await dialog(page).locator('[data-ledger-day]').innerText()]; };
const reload = page => dialog(page).getByRole('button', { name: T.retry, exact: true }).click({ timeout: 3000 });
const pos = id => ({ ...day[0], id, typeCode: 'sales.payment_mismatch', domain: 'sales', titleKo: 'POS', titleVi: 'POS', bodyKo: 'x', bodyVi: 'x', detail: null, subjectType: 'x' });
const closed = day.map(i => ({ ...i, status: 'resolved', checkVersion: null })), checked = (at, n = 5) => ({ ledgerDays: [sum(0, n, { changedAt: at })] }), LATER = '2027-01-01T05:00:00Z';
const PREVIOUS = '12/31 · 이전 조회 기준 미해결 4건 / 전체 5건', dayReads = async page => (await requests(page)).filter(r => r.includes('ledger_day')).length;
async function opened(page, listed = day.map(bare), more = DAYS) { await open(page, listed, more); await openDay(page); await answer(page, [...day, done]); await section(page, CASH_KEY).waitFor(); }

test('the last unresolved one ends by itself or by another administrator: the day leaves the list, what is shown is called earlier, and is read again only when asked', options, with_(async page => {
  for (const [who, rows] of [['by itself', closed], ['another administrator', closed.map((i, n) => (n ? i : { ...i, check: { at: LATER, by: 'QA Master' } }))]]) {
    await opened(page); await section(page, CASH_KEY).locator('[aria-expanded]').click();
    await refresh(page); await list(page, [bare(other)], { ledgerDays: [sum(1, 1, { date: '2026-12-25' })] });
    assert.deepEqual(await state(page), ['unverified', PREVIOUS], who);
    assert.deepEqual([await dialog(page).locator('[data-ledger-item="85"]').getAttribute('data-status'), await dayReads(page)], ['open', 1], 'kept as it was read, nothing asked by itself');
    // Failed: still the earlier state, no zero and nothing resolved.
    await reload(page); await answer(page, [], {}, { status: 503 }); await dialog(page).getByRole('alert').waitFor();
    assert.equal((await state(page))[1], PREVIOUS); assert.doesNotMatch(await text(page), /모두 해결| 0건/); assert.equal(await dialog(page).locator('[data-ledger-item="85"]').count(), 1);
    await reload(page); await answer(page, [...rows, done], checked(LATER));
    assert.deepEqual(await state(page), [null, '12/31 · 전체 5건 모두 해결']); assert.equal(await dialog(page).locator('[data-ledger-item="85"]').getAttribute('data-status'), 'resolved');
    // The next refreshes say nothing else: the whole unresolved list has none of it.
    await refresh(page); await list(page, [bare(other)], { ledgerDays: [sum(1, 1, { date: '2026-12-25' })] });
    assert.deepEqual([await state(page), await dayReads(page)], [[null, '12/31 · 전체 5건 모두 해결'], 3]);
  }
}));

test('out of the pages of the list is not resolved; a failed refresh proves nothing; some resolved and a new one are told as before', options, with_(async page => {
  const button = [pos(99), pos(98)];
  await opened(page, day.map(bare), { ...DAYS, nextBeforeId: 82 });
  await refresh(page); await list(page, button, { nextBeforeId: 98, ledgerDays: [] }); assert.deepEqual(await state(page), ['unverified', PREVIOUS]);
  await reload(page); await answer(page, [...day, done]); assert.deepEqual(await state(page), [null, '12/31 · 미해결 4건 / 전체 5건']);
  await refresh(page); await reply(page, '/api/notifications?days=1&filter=open', { ok: false }, { status: 500 }); assert.deepEqual(await state(page), ['unverified', PREVIOUS]);
  await refresh(page); await list(page, day.map(bare), DAYS); assert.deepEqual(await state(page), [null, '12/31 · 미해결 4건 / 전체 5건'], 'seen again unchanged');
  await refresh(page); await list(page, day.slice(1).map(bare), { ledgerDays: [sum(3, 5, { changedAt: LATER })] }); assert.deepEqual(await state(page), ['changed', '12/31 · 미해결 3건 / 전체 5건']);
  // Read as resolved, but the list does not reach down to it: a reopened one could be below.
  await reload(page); await answer(page, [...closed, done], checked(LATER));
  await refresh(page); await list(page, button, { nextBeforeId: 98, ledgerDays: [] }); assert.deepEqual(await state(page), ['unverified', '12/31 · 이전 조회 기준 전체 5건 모두 해결']);
  await refresh(page); await list(page, button, { nextBeforeId: 60, ledgerDays: [] }); assert.deepEqual(await state(page), [null, '12/31 · 전체 5건 모두 해결']);
  await refresh(page); await list(page, [bare(expense(97, 'store_cash', 1000))], { ledgerDays: [sum(1, 6, { changedAt: '2027-01-01T06:00:00Z' })] }); assert.deepEqual(await state(page), ['changed', '12/31 · 미해결 1건 / 전체 6건']);
}));

test('moved to another day or no longer allowed: no number and nothing resolved is claimed; lost rights and another account close it', options, with_(async page => {
  await opened(page); await refresh(page); await list(page, [bare(other)], { ledgerDays: [sum(5, 5, { date: '2027-01-01' })] }); assert.deepEqual(await state(page), ['unverified', PREVIOUS]);
  await reload(page); await answer(page, [], { ledgerDays: [] });
  assert.deepEqual(await state(page), [null, `12/31 · ${T.absent}`]); assert.ok((await text(page)).includes(T.none)); assert.doesNotMatch(await text(page), /해결|0건/);
  await refresh(page); await list(page, [bare(other)], { ledgerDays: [] }); assert.equal((await state(page))[0], null);
  await refresh(page); await list(page, day.map(bare), DAYS); assert.deepEqual(await state(page), ['changed', '12/31 · 미해결 4건 / 전체 5건'], 'back again');
  await reload(page); await answer(page, [], { ok: false }, { status: 403 }); await dialog(page).waitFor({ state: 'detached' }); assert.deepEqual(await cards(page), []);
  await opened(page); await refresh(page); await list(page, [], { ledgerDays: [] }); assert.equal((await state(page))[0], 'unverified'); await reload(page);
  await page.evaluate(() => { localStorage.setItem('baba_user', JSON.stringify({ id: 2, role: 'owner' })); window.dispatchEvent(new Event('baba_user_updated')); });
  await dialog(page).waitFor({ state: 'detached' }); await list(page, [], { ledgerDays: [] }); await settled(page); assert.deepEqual([await dialog(page).count(), await cards(page)], [0, []]);
}));

test('the own last confirmation: resolved at once and after the refresh, without a warning or another read of the day', options, with_(async page => {
  const last = [day[0], ...closed.slice(1), done];
  await open(page, [bare(day[0])], { ledgerDays: [sum(1, 5)] }); await openDay(page); await answer(page, last, { ledgerDays: [sum(1, 5)] });
  await section(page, CASH_KEY).locator('[aria-expanded]').click(); await showItem(page, 85); await confirmButton(page).click();
  await reply(page, CHECK, { ok: true, available: true, already: false, check: { at: LATER, by: 'QA Owner' } }, { method: 'POST' });
  await dialog(page).locator('[data-ledger-item="85"][data-status="resolved"]').waitFor();
  assert.equal(await dialog(page).locator('[data-ledger-day]').innerText(), '12/31 · 전체 5건 모두 해결');
  await reply(page, '/api/notifications/summary', { ok: true, available: true, unreadCount: 0, openCount: 0 }); await list(page, [], { ledgerDays: [] });
  assert.deepEqual([await state(page), await dayReads(page)], [[null, '12/31 · 전체 5건 모두 해결'], 1]);
}));

test('a first read that fails after the day left the list, more than one page, and KO/VI at 320, 390 and 1280 px', options, with_(async page => {
  await open(page, day.map(bare), DAYS); await openDay(page); await refresh(page); await reply(page, '/api/notifications?days=1&filter=open', { ok: true, available: true, items: [], nextBeforeId: null, ledgerDays: [] }); await answer(page, [], {}, { status: 500 });
  await dialog(page).getByRole('alert').waitFor(); assert.equal((await state(page))[1], PREVIOUS); assert.doesNotMatch(await text(page), / 0건|모두 해결/);
  const many = Array.from({ length: 70 }, (_, n) => expense(1000 - n, 'store_cash', 1000 + n)), numbers = { ledgerDays: [sum(70, 70)] };
  await open(page, many.slice(0, 30).map(bare), { nextBeforeId: 971, ...numbers }); await openDay(page); await answer(page, many.slice(0, 50), { nextBeforeId: 951, ...numbers });
  await refresh(page); await list(page, [], { ledgerDays: [] }); assert.equal((await state(page))[0], 'unverified');
  const more = dialog(page).locator('[data-ledger-more]'); await more.click(); await answer(page, many.slice(50).map(i => ({ ...i, status: 'resolved', checkVersion: null })), { ledgerDays: [sum(0, 70, { changedAt: LATER })] });
  assert.deepEqual(await state(page), ['changed', '12/31 · 전체 70건 모두 해결'], 'the first page is still the earlier one'); await reload(page); await answer(page, many.slice(0, 50), { nextBeforeId: 951, ledgerDays: [sum(70, 70, { changedAt: LATER })] });
  assert.deepEqual([await state(page), await more.count()], [[null, '12/31 · 미해결 70건 / 전체 70건'], 1]);
  const shots = mkdtempSync('.local/notification-ledger-day-stale-');
  for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
    const t = ledgerDayText[lang]; await open(page, day.map(bare), DAYS, { lang, width }); await openDay(page); await answer(page, [...day, done]); await section(page, CASH_KEY).waitFor();
    await refresh(page); await list(page, [], { ledgerDays: [] }); await state(page); const shown = await text(page);
    assert.ok(shown.includes(t.unverified) && shown.includes(t.previous(t.open(4, 5, false))) && shown.includes(t.retry), `${lang} ${width}`);
    assert.ok(await page.evaluate(() => { const d = document.querySelector('[data-notification-detail-dialog]'); return document.documentElement.scrollWidth <= innerWidth && d.scrollWidth <= d.clientWidth; }), `${lang} ${width} fits`);
    await page.screenshot({ path: `${shots}/${lang}-${width}.png` });
  }
}));
