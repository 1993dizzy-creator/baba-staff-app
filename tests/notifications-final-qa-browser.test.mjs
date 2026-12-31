// FINAL-QA-FIX-01 in a browser on the real page: first and latest shortage, the receipt in the window, the one-tap registration.
// Deferred fake transport only (no server, no database). Needs PLAYWRIGHT_MODULE_PATH. Captures: a new folder per run.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { unfoldExtraWork } from './helpers/unfold-extra-work.mjs';
import { posReceiptText, supplierCandidateText } from '../lib/text/notifications.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const stubs = {
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,maxWidth:720,margin:"0 auto",fontFamily:"sans-serif"}},children);',
  '@/components/notifications/PushDeviceSettings': 'module.exports=()=>null;',
  '@/components/notifications/NotificationRefreshButton': 'exports.NotificationRefreshButton=props=>require("react").createElement("button",props,"R");',
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.invalidateMonthlyAttendanceSummary=()=>{};',
};
const base = { severity: 'warning', status: 'open', firstObservedAt: '2026-12-30T14:31:00Z', lastObservedAt: '2026-12-30T15:00:00Z', resolvedAt: null, readAt: null, check: null };
const V = n => String(n).padStart(32, 'a');
const short = (required, stock, name = 'Glenallachie 15') => ({ name, unit: 'Chai', shortage: Number((required - stock).toFixed(3)), required, stock });
const pos = (id, now, extra) => ({ ...base, id, typeCode: 'inventory.pos_deduction_pending', domain: 'inventory', titleKo: '재고 부족으로 POS 영수증 미차감', titleVi: 'Hóa đơn POS chưa trừ kho do thiếu hàng',
  bodyKo: `영업일 2026-12-30 · 영수증 R9782\n${now.name}: 필요 ${now.required} Chai / 현재 ${now.stock} Chai (부족 ${now.shortage} Chai)`,
  bodyVi: `Ngày kinh doanh 2026-12-30 · Hóa đơn R9782\n${now.name}: cần ${now.required} Chai / tồn ${now.stock} Chai (thiếu ${now.shortage} Chai)`,
  subjectType: 'pos_receipt', subjectId: '9782', href: '/admin/sales/receipts?receiptId=9782', checkVersion: V(id), paidAt: '2026-12-30T14:30:00Z', detail: { source: 'pos', table: '4', itemCount: 1, items: [now], ...extra } });
const first = { at: '2026-12-30T14:31:00Z', itemCount: 1, items: [short(1, 0.71)] };
const items = [pos(1, short(1, 0), { first }), pos(2, short(1, 0.71), { first }), pos(3, short(1, 0), { first: null }), { ...pos(4, short(1, 0), {}), subjectType: null, subjectId: null }];
const receipt = { ok: true, receipt: { id: 9782, refNo: 'R9782', refDate: '2026-12-30T14:30:00Z', paymentStatus: 3, isCanceled: false, isModified: false, tableName: '4', totalAmount: 8700000, discountAmount: 0, vatAmount: 0, finalAmount: 9560000 },
  taxSummary: { totalTaxAmount: 860000 }, payments: [], lines: [
    { id: 1, itemName: 'Glenallachie 15 Year Old Single Malt Scotch Whisky 700ml rất dài', unitName: 'Chai', quantity: 1, amount: 5200000, finalAmount: 5200000, isOption: false, parentRefDetailId: null },
    { id: 2, itemName: '모둠 안주', unitName: null, quantity: 2, amount: 3500000, finalAmount: 0, isOption: false, parentRefDetailId: null }] };
const alias = (id, name, current) => ({ ...base, id, typeCode: 'partner.supplier_registration_pending', domain: 'partner', titleKo: '거래처 등록대기', titleVi: 'Nhà cung cấp chờ đăng ký', bodyKo: `${name} · 거래처 등록을 확인해 주세요.`, bodyVi: `${name} · Vui lòng kiểm tra đăng ký.`,
  subjectType: 'supplier_alias', subjectId: String(id), href: `/admin/partners/candidates/${id}`, current: { kind: 'supplier_candidate', ...current } });
const VEG = { partnerType: 'food', subtype: { ko: '채소·과일', vi: 'Rau củ & trái cây' } };
const candidate = (state, extra = {}) => ({ name: 'Trái cây Hoàng Phương', state, version: V(9), duplicatePartner: null, recommendation: { partnerType: 'food', subtypeId: 15, subtypeCode: 'vegetable_fruit', nameKo: VEG.subtype.ko, nameVi: VEG.subtype.vi, mixed: false },
  items: [{ id: 323, itemName: '수박', itemNameVi: 'Dưa hấu', part: 'kitchen', category: '과일', categoryVi: null, isActive: true, received: state !== 'corrected', isDefault: true }], ...extra });
const pending = (state, extra) => ({ ok: true, alias: { status: 'pending', supplierName: 'Trái cây Hoàng Phương' }, candidate: state && candidate(state, extra) });

async function reply(page, part, body, { status = 200, method = 'GET', fail = false } = {}) {
  await page.waitForFunction(([part, method]) => window.qa.requests.some(r => !r.done && !r.init?.signal?.aborted && r.url.includes(part) && (r.init?.method ?? 'GET') === method), [part, method]);
  await page.evaluate(([part, body, status, method, fail]) => {
    const r = window.qa.requests.find(r => !r.done && !r.init?.signal?.aborted && r.url.includes(part) && (r.init?.method ?? 'GET') === method);
    r.done = true;
    if (fail) r.reject(new TypeError('network')); else r.resolve(Response.json(body, { status }));
  }, [part, body, status, method, fail]);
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
  await reply(page, '/api/notifications?', { ok: true, available: true, items, nextBeforeId: null });
}
const dialog = page => page.locator('[data-notification-detail-dialog]');
const cardOf = (page, id) => page.locator(`[data-notification-id="${id}"]`);
const detail = (page, id) => cardOf(page, id).locator('[data-notification-detail]').innerText();
const show = async (page, id) => { await cardOf(page, id).locator('[data-notification-detail]').click(); await dialog(page).waitFor(); };
const close = async page => { await page.keyboard.press('Escape'); await dialog(page).waitFor({ state: 'detached' }); };
const count = (page, part, method = 'GET') => page.evaluate(([part, method]) => window.qa.requests.filter(r => r.url.includes(part) && (r.init?.method ?? 'GET') === method).length, [part, method]);
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const inside = page => dialog(page).evaluate(n => n.scrollWidth <= innerWidth && [...n.querySelectorAll('dd,dt,li,p')].every(x => x.scrollWidth <= x.clientWidth + 1));
const reachable = async (page, width) => { for (const box of await dialog(page).locator('footer button, button[data-candidate-full], button[data-candidate-confirm]').evaluateAll(n => n.map(x => x.getBoundingClientRect().toJSON()))) assert.ok(box.height >= 44 && box.right <= width && box.bottom <= 760, JSON.stringify(box)); };
const squash = text => text.replace(/\s+/g, ' ').trim();

for (const lang of ['ko', 'vi']) test(`${lang} at 320, 390 and 1280 px: cards, the shortage window with its receipt, the registration window`, options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture, ko = lang === 'ko';
  try {
    mkdirSync('.local/final-qa-fix-01', { recursive: true });
    const shots = mkdtempSync('.local/final-qa-fix-01/shots-');
    for (const width of [320, 390, 1280]) {
      const at = `${lang} ${width}`;
      await open(page, { lang, width, items: [...items, alias(42, 'Sinh điểm', { state: 'corrected', ...VEG }), alias(43, 'Trái cây Hoàng Phương', { state: 'ready', ...VEG })] });
      await cardOf(page, 1).waitFor();
      const lines = async id => (await detail(page, id)).split('\n').slice(1);
      assert.deepEqual([await lines(1), await lines(2), await lines(3)], ko
        ? [['최초 부족 0.29병 · 당시 재고 0.71병', '최신 부족 1병'], ['최초 부족 0.29병 · 당시 재고 0.71병'], ['최초 부족 기록 없음 · 최신 부족 1병 / 재고 0병']]
        : [['Thiếu ban đầu 0.29 Chai · Tồn lúc đó 0.71 Chai', 'Thiếu mới nhất 1 Chai'], ['Thiếu ban đầu 0.29 Chai · Tồn lúc đó 0.71 Chai'], ['Không có số thiếu ban đầu · Thiếu mới nhất 1 Chai / tồn 0 Chai']], at);
      assert.equal(await cardOf(page, 1).locator('[data-emphasis]').innerText(), ko ? '최신 부족 1병' : 'Thiếu mới nhất 1 Chai');
      assert.deepEqual([await detail(page, 42), await detail(page, 43)], ko ? ['Sinh điểm\n입고 정정됨 · 기본 거래처 확인 필요', 'Trái cây Hoàng Phương · 추천: 채소·과일']
        : ['Sinh điểm\nĐã sửa lô nhập · cần kiểm tra NCC mặc định', 'Trái cây Hoàng Phương · Gợi ý: Rau củ & trái cây']);
      assert.ok(await fits(page), at);
      assert.equal(await count(page, '/api/admin/'), 0, 'the list reads no receipt and no candidate');
      await page.screenshot({ path: `${shots}/${lang}-${width}-cards.png`, fullPage: true });

      await show(page, 1);
      await reply(page, '/api/admin/sales/receipts/9782', receipt);
      await dialog(page).locator('[data-pos-receipt="ready"]').waitFor();
      assert.equal(await dialog(page).locator('[data-shortage="first"] [data-short-item]').count(), 1);
      assert.match(squash(await dialog(page).locator('[data-shortage="first"]').innerText()), ko ? /필요 1병 \/ 재고 0\.71병.*0\.29병/ : /Cần 1 Chai \/ tồn 0\.71 Chai.*0\.29 Chai/);
      assert.match(squash(await dialog(page).locator('[data-shortage="latest"]').innerText()), ko ? /필요 1병 \/ 재고 0병.*1병/ : /Cần 1 Chai \/ tồn 0 Chai/);
      const rows = Object.fromEntries(await dialog(page).locator('[data-receipt-row]').evaluateAll(n => n.map(x => [x.dataset.receiptRow, x.innerText])));
      assert.deepEqual([rows.refNo, rows.subtotal, rows.vat, rows.total, 'discount' in rows, 'table' in rows], ['R9782', '8,700,000₫', '860,000₫', '9,560,000₫', false, false], at);
      assert.match(rows.paidAt, /21:30/);
      assert.deepEqual((await dialog(page).locator('[data-receipt-line]').allInnerTexts()).map(squash).map(x => x.slice(-10)), ['5,200,000₫', '3,500,000₫']);
      assert.ok(await inside(page), `${at} window`);
      await page.screenshot({ path: `${shots}/${lang}-${width}-pos.png` });
      await close(page);

      await show(page, 43);
      await reply(page, '/aliases/43', pending('ready'));
      await dialog(page).locator('[data-candidate-confirm="register"]').waitFor();
      assert.equal(await dialog(page).locator('[data-candidate-payment]').innerText(), ko ? '미지정' : 'Chưa xác định');
      assert.match(await dialog(page).locator('[data-candidate-class]').innerText(), ko ? /채소·과일/ : /Rau củ & trái cây/);
      assert.equal(await dialog(page).locator('[data-candidate-source]').innerText(), ko ? '실제 입고 · 기본 거래처' : 'Đã nhập · NCC mặc định');
      assert.ok(await inside(page), `${at} registration`); await reachable(page, width);
      await page.screenshot({ path: `${shots}/${lang}-${width}-register.png` });
      await close(page);

      await show(page, 42);
      await reply(page, '/aliases/42', pending('corrected'));
      await dialog(page).locator('[data-candidate-state="corrected"]').waitFor();
      assert.equal(await dialog(page).locator('[data-candidate-confirm]').count(), 0, 'no one-tap registration');
      assert.equal(await dialog(page).locator('[data-candidate-item] a').getAttribute('href'), '/inventory?itemId=323');
      assert.equal(await dialog(page).locator('[data-candidate-source]').innerText(), ko ? '기본 거래처' : 'NCC mặc định');
      assert.ok(await inside(page), `${at} corrected`); await reachable(page, width);
      await page.screenshot({ path: `${shots}/${lang}-${width}-corrected.png` });
      await close(page);
      for (const state of ['mixed', 'no_receipt']) {
        await show(page, 42);
        await reply(page, '/aliases/42', pending(state));
        await dialog(page).locator(`[data-candidate-state="${state}"]`).waitFor();
        assert.equal(await dialog(page).locator('[data-candidate-confirm]').count(), 0, `${at} ${state}: only the full form`);
        assert.ok(await inside(page), `${at} ${state}`); await reachable(page, width);
        await page.screenshot({ path: `${shots}/${lang}-${width}-${state}.png` });
        await close(page);
      }
      assert.equal(await count(page, '/api/admin/', 'PATCH'), 0, 'opening and closing write nothing');
    }
  } finally { await fixture.close(); }
});

test('receipt section: failure, retry, refusal and a leader without a receipt never touch the shortage or its confirmation', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs, { strict: true });
  const { page } = fixture, t = posReceiptText.ko;
  try {
    await open(page, { items });
    await cardOf(page, 1).waitFor();
    await show(page, 1);
    assert.equal(await dialog(page).locator('[data-pos-receipt="loading"]').count(), 1);
    await reply(page, '/receipts/9782', {}, { fail: true });
    await dialog(page).getByText(t.error).waitFor();
    assert.equal(await dialog(page).locator('[data-shortage="first"]').count(), 1);
    await dialog(page).getByRole('button', { name: t.retry }).click();
    await reply(page, '/receipts/9782', { ...receipt, receipt: { ...receipt.receipt, id: 1 } });
    await dialog(page).getByText(t.error).waitFor();
    await dialog(page).getByRole('button', { name: t.retry }).click();
    await reply(page, '/receipts/9782', { ok: false }, { status: 403 });
    await dialog(page).getByText(t.denied).waitFor();
    assert.equal(await dialog(page).getByRole('button', { name: t.retry }).count(), 0);
    await close(page);
    await show(page, 2);
    await reply(page, '/receipts/9782', { ...receipt, receipt: { ...receipt.receipt, isCanceled: true, isModified: true, tableName: '7', discountAmount: 100000 } });
    await dialog(page).locator('[data-receipt-flags]').waitFor();
    assert.equal(await dialog(page).locator('[data-receipt-flags]').innerText(), `${t.canceled} · ${t.modified}`);
    assert.equal(await dialog(page).locator('[data-receipt-row="table"]').innerText(), '7');
    assert.equal(await dialog(page).locator('[data-receipt-row="paidAt"]').innerText(), t.unpaid);
    assert.equal(await dialog(page).locator('[data-shortage="latest"]').count(), 0, 'the same figures once');
    await close(page);
    const before = await count(page, '/api/admin/');
    await show(page, 4);
    assert.equal(await dialog(page).locator('[data-pos-receipt]').count(), 0);
    assert.equal(await count(page, '/api/admin/'), before);
  } finally { await fixture.close(); }
});

test('registration: one request per confirmation; success only after the server said so; changed, lost and finished answers', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture, t = supplierCandidateText.ko;
  const start = async (state = 'ready') => {
    await open(page, { items: [alias(43, 'Trái cây Hoàng Phương', { state, ...VEG })] });
    await cardOf(page, 43).waitFor(); await show(page, 43); await reply(page, '/aliases/43', pending(state));
  };
  const confirm = page.locator('[data-candidate-confirm]');
  try {
    await start(); await confirm.waitFor();
    await confirm.evaluate(n => { n.click(); n.click(); });
    await page.waitForFunction(() => window.qa.requests.some(r => r.init?.method === 'PATCH'));
    assert.equal(await page.getByText(t.done.register).count(), 0, 'nothing is said before the answer');
    assert.deepEqual(await page.evaluate(() => window.qa.requests.filter(r => r.init?.method === 'PATCH').map(r => JSON.parse(r.init.body))), [{ action: 'create_partner', quick: true, version: V(9) }]);
    await page.keyboard.press('Escape');
    assert.equal(await dialog(page).count(), 1, 'stays while it is sent');
    await reply(page, '/aliases/43', { ok: true }, { method: 'PATCH' });
    await page.getByText(t.done.register).waitFor();
    assert.equal(await cardOf(page, 43).count(), 0);

    // Changed since: nothing registered, the new state is shown and blocks.
    await start(); await confirm.click();
    await reply(page, '/aliases/43', { ok: false, code: 'CANDIDATE_CHANGED' }, { method: 'PATCH', status: 409 });
    await reply(page, '/aliases/43', pending('corrected'));
    await dialog(page).getByText(t.changed).waitFor();
    assert.equal(await confirm.count(), 0);
    assert.equal(await cardOf(page, 43).count(), 1);

    // The answer was lost, but it was saved: said once, never sent again.
    await start(); await confirm.click();
    await reply(page, '/aliases/43', {}, { method: 'PATCH', fail: true });
    await reply(page, '/aliases/43', { ok: true, alias: { status: 'linked', supplierName: 'x' }, candidate: null });
    await page.getByText(t.linked).waitFor();
    assert.equal(await count(page, '/aliases/43', 'PATCH'), 1);

    // Lost and not readable either: neither success nor failure is claimed.
    await start(); await confirm.click();
    await reply(page, '/aliases/43', {}, { method: 'PATCH', fail: true });
    await reply(page, '/aliases/43', {}, { fail: true });
    await dialog(page).getByText(t.unknownResult).waitFor();
    assert.equal(await cardOf(page, 43).count(), 1);

    for (const state of ['duplicate', 'no_items', 'unclear', 'unknown']) {
      await start(state);
      await dialog(page).locator(`[data-candidate-state="${state}"]`).waitFor();
      assert.equal(await confirm.count(), 0, state);
    }
    await dialog(page).locator('[data-candidate-full]').click();
    await reply(page, '/api/notifications', { ok: true, readAt: base.lastObservedAt }, { method: 'POST' });
    await page.waitForFunction(() => window.qa.pushed.length === 1);
    assert.deepEqual(await page.evaluate(() => window.qa.pushed), ['/admin/partners/candidates/43']);

    await start('unused'); await confirm.click();
    assert.deepEqual(await page.evaluate(() => window.qa.requests.filter(r => r.init?.method === 'PATCH').map(r => JSON.parse(r.init.body))), [{ action: 'archive', requireUnused: true, version: V(9) }]);
    await reply(page, '/aliases/43', { ok: true }, { method: 'PATCH' });
    await page.getByText(t.done.clean).waitFor();
  } finally { await fixture.close(); }
});
