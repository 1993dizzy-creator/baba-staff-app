// BABA-NOTIFICATION-10E-UI: ledger review and POS shortage cards and their window in a browser, on the real page.
// Deferred fake transport only (no server, no database). Needs PLAYWRIGHT_MODULE_PATH. Captures: a new folder per run.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { unfoldExtraWork } from './helpers/unfold-extra-work.mjs';
import { notificationDetailText, notificationText } from '../lib/text/notifications.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const CHECK = '/api/notifications/check';
const stubs = {
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,maxWidth:720,margin:"0 auto",fontFamily:"sans-serif"}},children);',
  '@/components/notifications/PushDeviceSettings': 'module.exports=()=>null;',
  '@/components/notifications/NotificationRefreshButton': 'exports.NotificationRefreshButton=props=>require("react").createElement("button",props,"R");',
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.invalidateMonthlyAttendanceSummary=()=>{};',
};
const base = { severity: 'warning', status: 'open', firstObservedAt: '2026-12-24T00:10:00Z', lastObservedAt: '2026-12-24T00:10:00Z', resolvedAt: null, readAt: null, check: null };
const V = n => String(n).padStart(32, 'a');
const won = n => `${String(Math.abs(n)).replace(/\B(?=(\d{3})+$)/g, ',')}₫`;
const ledger = (id, account, sheet, app, extra = {}) => {
  const gap = sheet - app, sign = gap > 0 ? '+' : '-';
  return { ...base, id, typeCode: 'ledger.inventory_purchase_review', domain: 'ledger', titleKo: '장부 검토 필요', titleVi: 'Cần kiểm tra sổ sách',
    bodyKo: `2026-12-23 · POS 매출·수금 금액 불일치\n시트 ${won(sheet)} / APP ${won(app)} · 차액 ${sign}${won(gap)}`,
    bodyVi: `2026-12-23 · Doanh thu POS · Lệch số tiền\nSheet ${won(sheet)} / APP ${won(app)} · Lệch ${sign}${won(gap)}`,
    subjectType: 'ledger_review_case', subjectId: String(id), href: '/admin/ledger?month=2026-12', checkVersion: V(id),
    detail: { source: 'sheet', kind: 'transaction', area: 'sales', date: '2026-12-23', party: null, account: { sheet: account, app: account },
      accountNames: { store_cash: '매장 현금', cho_personal_custody: '개인(Cho)' }, facts: { amount: { sheet, app }, differences: { amount: { sheet, app } } } }, ...extra };
};
const pos = (id, extra = {}) => ({ ...base, id, typeCode: 'inventory.pos_deduction_pending', domain: 'inventory', titleKo: '재고 부족으로 POS 영수증 미차감', titleVi: 'Hóa đơn POS chưa trừ kho do thiếu hàng',
  bodyKo: '영업일 2026-12-21 · 영수증 2601008260\nSông Cái Floral Gin: 필요 0.071 Chai / 현재 0 Chai (부족 0.071 Chai)\n재고를 확인하고 입고 또는 재고차감 확인 화면에서 처리해 주세요.',
  bodyVi: 'Ngày kinh doanh 2026-12-21 · Hóa đơn 2601008260\nSông Cái Floral Gin: cần 0.071 Chai / tồn 0 Chai (thiếu 0.071 Chai)\nVui lòng kiểm tra tồn kho và xử lý bằng cách nhập hàng hoặc tại màn hình kiểm tra trừ kho.',
  subjectType: 'pos_receipt', subjectId: '9612', href: '/admin/sales/receipts?receiptId=9612', checkVersion: V(id), detail: { source: 'pos', table: 'BAR9', items: null }, ...extra });

async function reply(page, part, body, { status = 200, method = 'GET', fail = false } = {}) {
  await page.waitForFunction(([part, method]) => window.qa.requests.some(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method), [part, method]);
  await page.evaluate(([part, body, status, method, fail]) => {
    const r = window.qa.requests.find(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method);
    r.done = true;
    if (fail) r.reject(new TypeError('network')); else r.resolve(Response.json(body, { status }));
  }, [part, body, status, method, fail]);
}
const list = (page, items) => reply(page, '/api/notifications?', { ok: true, available: true, items, nextBeforeId: null });
/** The refresh of badge and list that follows an answer. */
async function refreshed(page, items) {
  await reply(page, '/api/notifications/summary', { ok: true, available: true, unreadCount: 0, openCount: items.length });
  await list(page, items);
}
async function open(page, { lang = 'ko', width = 390, items }) {
  await page.setViewportSize({ width, height: 760 });
  await page.reload();
  await page.evaluate(unfoldExtraWork);
  await page.evaluate(lang => {
    localStorage.setItem('baba_user', JSON.stringify({ id: 1, role: 'owner' }));
    window.qa.lang = lang; window.qa.pathname = '/notifications'; window.qa.pushed = []; window.qa.router.push = href => window.qa.pushed.push(href);
    window.fetch = window.qa.fetch; window.mount();
  }, lang);
  await list(page, items);
}
const requests = page => page.evaluate(() => window.qa.requests.map(r => `${r.init?.method ?? 'GET'} ${r.url.split('?')[0]}`));
const posted = page => page.evaluate(() => window.qa.requests.filter(r => r.init?.method === 'POST').map(r => [r.url, JSON.parse(r.init.body)]));
const dialog = page => page.locator('[data-notification-detail-dialog]');
const actions = page => dialog(page).locator('button:not(header button)');
const gone = page => dialog(page).waitFor({ state: 'detached' });
const cardOf = (page, id) => page.locator(`[data-notification-id="${id}"]`);
const detail = (page, id) => cardOf(page, id).locator('[data-notification-detail]').innerText();
const show = async (page, id) => { await cardOf(page, id).locator('[data-notification-detail]').click(); await dialog(page).waitFor(); };
const rows = page => dialog(page).locator('[data-detail-row]').evaluateAll(nodes => nodes.map(n => [n.dataset.detailRow, n.innerText, getComputedStyle(n).color]));
const RED = 'rgb(220, 38, 38)';

test('KO/VI at 320, 390 and 1280 px: the cards, the red figures and the read-only windows', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture;
  try {
    mkdirSync('.local', { recursive: true });
    const shots = mkdtempSync('.local/notification-10e-ui-');
    const many = pos(5, { detail: { source: 'pos', table: null, itemCount: 31, items: Array.from({ length: 24 }, (_, n) => ({ name: `QA Rượu vang đỏ tên rất dài ${n + 1}`, unit: 'Chai', shortage: n + 0.5 })) } });
    // Several problems of one event, two long accounts and large amounts.
    const wide = ledger(15, 'a', 123456789000, 987654321000);
    Object.assign(wide.detail, { party: 'QA Công ty TNHH Thương mại Dịch vụ Hoàng Phương', account: { sheet: 'x', app: 'y' }, accountNames: { x: 'QA Tài khoản ngân hàng dài', y: 'QA 개인 보관금 계좌(Nguyễn)' } });
    Object.assign(wide.detail.facts.differences, { paymentStatus: { sheet: 'paid', app: 'partial' }, account: { sheet: 'x', app: 'y' }, businessDate: { sheet: '2026-12-22', app: '2026-12-23' } });
    // An account balance below zero, with its unexplained part.
    const negative = ledger(16, 'store_cash', -6140000, -6182900, { bodyKo: '2026-12-23 · 매장 현금 · 차액 원인 미확인\n시트 -6,140,000₫ / APP -6,182,900₫ · 미확인 차액 +42,900₫',
      bodyVi: '2026-12-23 · Tiền mặt · Chưa rõ nguyên nhân lệch\nSheet -6,140,000₫ / APP -6,182,900₫ · Lệch chưa rõ +42,900₫' });
    Object.assign(negative.detail, { kind: 'account', area: null, facts: { kind: 'account', account: 'store_cash', residual: 42900 } });
    const items = [ledger(14, 'cho_personal_custody', 1374000, 1374400), ledger(13, 'store_cash', 6140000, 6182900), pos(6), many, wide, negative];
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const t = notificationDetailText[lang], ko = lang === 'ko', at = `${lang} ${width}`;
      await open(page, { lang, width, items });
      await cardOf(page, 14).waitFor();
      assert.deepEqual([await detail(page, 14), await detail(page, 13), await detail(page, 6)], ko ? [
        '12/23 · 개인(Cho) · -400₫\n시트 1,374,000₫ / APP 1,374,400₫',
        '12/23 · 매장 현금 · -42,900₫\n시트 6,140,000₫ / APP 6,182,900₫',
        '결제시각 확인 불가 · BAR9 · Sông Cái Floral Gin\n최초 부족 기록 없음 · 최신 부족 0.071병 / 재고 0병'] : [
        '23/12 · Cho · -400₫\nSheet 1,374,000₫ / APP 1,374,400₫',
        '23/12 · Tiền mặt · -42,900₫\nSheet 6,140,000₫ / APP 6,182,900₫',
        'Chưa rõ giờ thanh toán · BAR9 · Sông Cái Floral Gin\nKhông có số thiếu ban đầu · Thiếu mới nhất 0.071 Chai / tồn 0 Chai']);
      assert.deepEqual(await page.locator('[data-emphasis]').evaluateAll(n => n.slice(0, 3).map(x => [x.innerText, getComputedStyle(x).color])),
        [['-400₫', RED], ['-42,900₫', RED], [ko ? '최신 부족 0.071병' : 'Thiếu mới nhất 0.071 Chai', RED]], at);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at} overflow`);
      await page.screenshot({ path: `${shots}/${lang}-${width}-cards.png` });
      assert.ok(await page.locator('[data-notification-detail]').evaluateAll(n => n.every(x => x.scrollWidth <= x.clientWidth + 1)), `${at} card text`);
      assert.equal(await detail(page, 16), ko ? '12/23 · 매장 현금 · 미확인 차액 +42,900₫\n시트 -6,140,000₫ / APP -6,182,900₫' : '23/12 · Tiền mặt · Lệch chưa rõ +42,900₫\nSheet -6,140,000₫ / APP -6,182,900₫');
      assert.deepEqual(await cardOf(page, 16).locator('[data-emphasis]').evaluateAll(n => n.map(x => [x.innerText, getComputedStyle(x).color])), [['+42,900₫', RED]], at);
      const before = await requests(page);

      await show(page, 16);
      assert.deepEqual((await rows(page)).filter(r => r[2] === RED).map(r => r.slice(0, 2)), [['residual', '+42,900₫']]);
      await page.screenshot({ path: `${shots}/${lang}-${width}-negative.png` });
      await page.keyboard.press('Escape'); await gone(page);

      await show(page, 15);
      const all = Object.fromEntries((await rows(page)).map(r => [r[0], r[1]]));
      assert.deepEqual(Object.keys(all), ['date', 'accountSheet', 'accountApp', 'area', 'party', 'issue', 'sheet', 'app', 'gap', 'paymentStatus', 'businessDate']);
      assert.equal(all.issue.split(' · ').length, 4, `${at} every problem of the event`);
      assert.ok(await dialog(page).evaluate(n => n.scrollWidth <= innerWidth && [...n.querySelectorAll('dd, dt')].every(x => x.scrollWidth <= x.clientWidth + 1)), `${at} window text`);
      await page.screenshot({ path: `${shots}/${lang}-${width}-several.png` });
      await page.keyboard.press('Escape'); await gone(page);

      await show(page, 14);
      const seen = await rows(page);
      assert.deepEqual(seen.filter(r => ['sheet', 'app', 'gap'].includes(r[0])).map(r => r[1]), ['1,374,000₫', '1,374,400₫', '-400₫']);
      assert.ok(seen.some(r => r[1] === (ko ? '개인(Cho)' : 'Cho')) && seen.find(r => r[0] === 'gap')[2] === RED);
      assert.deepEqual(await actions(page).allInnerTexts(), [t.keep, t.complete]);
      assert.equal(await dialog(page).locator('a').count(), 0, 'no way to a ledger or stock screen');
      for (const box of await actions(page).evaluateAll(n => n.map(x => x.getBoundingClientRect().toJSON()))) {
        assert.ok(box.height >= 44 && box.right <= width && box.bottom <= 760, at);
      }
      await page.screenshot({ path: `${shots}/${lang}-${width}-ledger.png` });
      await actions(page).first().click(); await gone(page);

      await show(page, 6);
      assert.deepEqual((await rows(page)).map(r => r[0]), ['date', 'table']);
      assert.match((await dialog(page).locator('[data-short-item]').innerText()).replace(/\s+/g, ' '),
        ko ? /^Sông Cái Floral Gin 0\.071병 부족$/ : /^Sông Cái Floral Gin Thiếu 0\.071 Chai$/);
      assert.doesNotMatch(await dialog(page).innerText(), /2601008260|알림 시|lúc báo/);
      await page.screenshot({ path: `${shots}/${lang}-${width}-pos.png` });
      await page.keyboard.press('Escape'); await gone(page);

      // Many items: all listed, the window scrolls inside and both buttons stay reachable.
      await show(page, 5);
      assert.equal(await dialog(page).locator('[data-short-item]').count(), 24);
      assert.equal((await rows(page)).find(r => r[0] === 'table')[1], ko ? '테이블 미확인' : 'Chưa rõ bàn');
      assert.ok((await dialog(page).innerText()).includes(t.moreItems(7)), 'items that are not listed are counted');
      assert.match(await detail(page, 5), ko ? /외 30개/ : /và 30 mặt hàng khác/);
      const last = await actions(page).last().boundingBox();
      assert.ok(last.y + last.height <= 760, `${at} footer visible`);
      assert.ok(await dialog(page).evaluate(n => n.scrollWidth <= innerWidth));
      await page.screenshot({ path: `${shots}/${lang}-${width}-many.png` });
      await dialog(page).locator('header button').click(); await gone(page);

      // FINAL-QA-FIX-01: a POS window reads its receipt, once per opening; nothing else is read or sent.
      assert.deepEqual([await requests(page), await page.evaluate(() => window.qa.pushed)], [[...before, ...Array(2).fill('GET /api/admin/sales/receipts/9612')], []], 'open, keep, Escape and close send nothing');
      assert.equal(await cardOf(page, 14).getAttribute('data-status'), 'open');
    }
  } finally { await fixture.close(); }
});

test('confirming: one request per double click, resolved only after the answer; refusals and losses stay unresolved', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture; const t = notificationDetailText.ko;
  try {
    const items = [ledger(14, 'cho_personal_custody', 1374000, 1374400), pos(6)];
    const complete = () => dialog(page).getByRole('button', { name: t.complete });
    await open(page, { items });
    await show(page, 14);
    await complete().evaluate(n => { n.click(); n.click(); });
    assert.deepEqual(await posted(page), [[CHECK, { id: 14, typeCode: 'ledger.inventory_purchase_review', version: V(14) }]]);
    await page.keyboard.press('Escape');
    assert.deepEqual([await dialog(page).count(), await page.getByText(t.saved).count(), await cardOf(page, 14).count()], [1, 0, 1], 'nothing is claimed before the answer');
    const check = { at: '2026-12-24T03:00:00Z', by: 'QA Owner' };
    await reply(page, CHECK, { ok: true, available: true, already: false, check }, { method: 'POST' });
    await page.getByText(t.saved).waitFor();
    assert.deepEqual([await dialog(page).count(), await cardOf(page, 14).count()], [0, 0]);
    await refreshed(page, [items[1]]);
    // Resolved tab: who and when, no buttons.
    await page.getByRole('button', { name: notificationText.ko.tabs.resolved, exact: true }).click();
    await list(page, [{ ...items[0], status: 'resolved', check, checkVersion: null }]);
    await show(page, 14);
    assert.ok((await dialog(page).innerText()).includes('QA Owner'));
    assert.equal(await actions(page).count(), 0);

    for (const [answer, body, message] of [[{ fail: true }, null, t.unknown], [{ status: 503 }, { ok: false, code: 'NOTIFICATIONS_UNAVAILABLE' }, t.unknown],
      [{ status: 403 }, { ok: false, code: 'FORBIDDEN' }, t.forbidden], [{ status: 409 }, { ok: false, code: 'VERSION_CONFLICT' }, t.changed],
      [{ status: 409 }, { ok: false, code: 'ALREADY_RESOLVED' }, t.ended], [{ status: 200 }, { ok: true, available: false }, t.failed]]) {
      await open(page, { items });
      await show(page, 6);
      await complete().click();
      await reply(page, CHECK, body, { method: 'POST', ...answer });
      await dialog(page).getByText(message).waitFor();
      assert.deepEqual([await page.getByText(t.saved).count(), await cardOf(page, 6).getAttribute('data-status'), (await posted(page)).length], [0, 'open', 1], message);
      // The newest content replaces the window's; a further confirmation is for that content.
      await refreshed(page, [items[0], pos(6, { checkVersion: V(77), detail: { source: 'pos', table: 'HALL2', items: null } })]);
      await dialog(page).getByText('HALL2').waitFor();
      await complete().click();
      assert.equal((await posted(page))[1][1].version, V(77));
    }
    // Another account on this device: nothing is sent for it, its predecessor's window goes away.
    await open(page, { items });
    await show(page, 6);
    await page.evaluate(() => localStorage.setItem('baba_user', JSON.stringify({ id: 2, role: 'staff' })));
    await complete().click();
    assert.deepEqual(await posted(page), []);
    await page.evaluate(() => window.dispatchEvent(new Event('baba_user_updated')));
    await gone(page);
  } finally { await fixture.close(); }
});

test('without the DB migration, without the right to confirm, unknown sources, and a type with its own work screen', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture; const t = notificationDetailText.ko;
  try {
    const old = item => { const copy = { ...item }; for (const key of ['detail', 'check', 'checkVersion']) delete copy[key]; return copy; };
    const other = { ...base, id: 3, typeCode: 'sales.payment_mismatch', domain: 'sales', titleKo: 'POS 결제 불일치', titleVi: 'x', bodyKo: 'x', bodyVi: 'x',
      subjectType: 'x', subjectId: '1', href: '/admin/sales/receipts?receiptId=1' };
    await open(page, { items: [old(ledger(14, 'store_cash', 1000, 1400)), old(pos(6)), other, pos(7, { checkVersion: null, detail: null }), ledger(8, 'store_cash', 1000, 1400, { detail: null })] });
    await show(page, 14);
    assert.deepEqual([await actions(page).allInnerTexts(), await dialog(page).getByText(t.notReady).count()], [[t.keep], 1]);
    assert.ok(!(await dialog(page).innerText()).includes('매장 현금'));
    await page.keyboard.press('Escape'); await gone(page);
    await show(page, 7);
    assert.deepEqual(await actions(page).allInnerTexts(), [t.close], 'read only for those who may not confirm');
    await page.keyboard.press('Escape'); await gone(page);
    assert.match(await detail(page, 7), /테이블 미확인/);
    assert.match(await detail(page, 8), /미확인/);
    await cardOf(page, 3).locator('button').click();
    await reply(page, '/api/notifications/read', { ok: true, available: true, item: {} }, { method: 'POST' });
    await page.waitForFunction(() => window.qa.pushed.length === 1);
    assert.deepEqual([await page.evaluate(() => window.qa.pushed), await dialog(page).count()], [['/admin/sales/receipts?receiptId=1'], 0], 'other types keep their link');
  } finally { await fixture.close(); }
});
