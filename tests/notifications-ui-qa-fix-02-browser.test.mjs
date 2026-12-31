// UI-QA-FIX-02: the real notification center page: the low stock card leads nowhere, the extra-work card is folded at first,
// a refusal is red, and a supplier card names its one item. FIX-03: the POS shortage card, and what is unpaid now. Deferred fake transport only. Needs PLAYWRIGHT_MODULE_PATH.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { extraWorkDialogText } from '../lib/text/extra-work-review.ts';
import { notificationText } from '../lib/text/notifications.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const PAGE = 'app/(protected)/notifications/page.tsx', API = '/part-time-extra-work';
const stubs = {
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,maxWidth:800,margin:"0 auto",fontFamily:"sans-serif"}},children);',
  '@/components/notifications/PushDeviceSettings': 'module.exports=()=>null;',
  './NotificationRefreshButton.module.css': 'module.exports={button:"button"};',
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.invalidateMonthlyAttendanceSummary=()=>{};',
};
const LONG = 'Rượu vang đỏ Château Lafite Rothschild Pauillac Premier Cru Classé 750ml (hộp quà)';
const base = { severity: 'warning', status: 'open', firstObservedAt: '2026-12-30T12:10:00Z', lastObservedAt: '2026-12-30T12:10:00Z', resolvedAt: null, readAt: null };
const work = (id, record, name) => ({ ...base, id, typeCode: 'payroll.extra_work_review', domain: 'payroll', titleKo: '추가근무 검토', titleVi: 'Duyệt làm thêm giờ', bodyKo: `${name} · 2026-12-29 · 112분\n추가근무를 승인하거나 거절해 주세요.`,
  bodyVi: `${name} · 2026-12-29 · 112 phút\nVui lòng duyệt hoặc từ chối giờ làm thêm.`, subjectType: 'attendance_record', subjectId: String(record), href: '/admin/payroll?month=2026-12' });
const review = (id, userId, name, businessDate = '2026-12-29') => ({ attendanceRecordId: id, userId, name, month: '2026-12', businessDate, checkInAt: `${businessDate}T08:55:00Z`, checkOutAt: `${businessDate}T17:52:00Z`, actualMinutes: 537,
  scheduleStartTime: '16:00', scheduleEndTime: '23:00', scheduledMinutes: 420, candidateMinutes: 112, candidateAmount: 50000, status: 'review_required', sourceHash: 'a'.repeat(64), decisionId: null, previousDecision: null, paid: false });
const stock = (id, extra = {}) => ({ ...base, id, typeCode: 'inventory.low_stock', domain: 'inventory', titleKo: '재고 부족', titleVi: 'Tồn kho thấp', bodyKo: '진로\n알림 시 38 Chai · 기준 40 Chai', bodyVi: 'Jinro\nLúc thông báo 38 Chai · Mức tối thiểu 40 Chai',
  subjectType: 'inventory_item', subjectId: '21', href: '/inventory?itemId=21', current: { kind: 'low_stock', quantity: 40, threshold: 40, unit: 'Chai' }, ...extra });
const pos = { ...base, id: 150, typeCode: 'inventory.pos_deduction_pending', domain: 'inventory', titleKo: '재고 부족으로 POS 영수증 미차감', titleVi: 'Hóa đơn POS chưa trừ kho do thiếu hàng', firstObservedAt: '2026-12-30T14:45:31Z', paidAt: '2026-12-30T14:30:04.377+00:00',
  bodyKo: '영업일 2026-12-30 · 영수증 2601008426\nGlenallachie 15: 필요 1 Chai / 현재 0.71 Chai (부족 0.29 Chai) · 상품 [P16]\n재고를 확인하고 입고 또는 재고차감 확인 화면에서 처리해 주세요.',
  bodyVi: 'Ngày kinh doanh 2026-12-30 · Hóa đơn 2601008426\nGlenallachie 15: cần 1 Chai / tồn 0.71 Chai (thiếu 0.29 Chai) · Món [P16]\nVui lòng kiểm tra tồn kho và xử lý bằng cách nhập hàng hoặc tại màn hình kiểm tra trừ kho.',
  subjectType: 'pos_receipt', subjectId: '9782', href: '/admin/sales/receipts?receiptId=9782', detail: { source: 'pos', table: '4', itemCount: 1, items: [{ name: 'Glenallachie 15', unit: 'Chai', shortage: 0.29 }] } };
const posLong = { ...pos, id: 149, paidAt: '2026-12-29T16:58:00Z', detail: { source: 'pos', table: 'BAR9 khu sân vườn tầng hai cạnh cửa sổ', itemCount: 3, items: [LONG, 'B', 'C'].map(name => ({ name, unit: 'Chai', shortage: 0.29 })) } };
const posOld = { ...pos, id: 148, status: 'resolved', paidAt: null, detail: null };
const supplier = (id, party, name, current, extra = {}) => ({ ...base, id, typeCode: 'partner.supplier_payment_unconfirmed', domain: 'partner', severity: 'normal', titleKo: '거래처 결제 확인 필요', titleVi: 'Cần xác nhận thanh toán NCC',
  bodyKo: `${name} · 알림 시 3건 · 잔액 1,953,000₫\n미납금 현황의 기타에서 결제를 확인해 주세요.`, bodyVi: `${name} · Lúc báo 3 phiếu · nợ 1,953,000₫\nVui lòng kiểm tra thanh toán ở mục Khác của công nợ.`,
  subjectType: 'ledger_party', subjectId: String(party), href: '/admin/ledger/payables', current, ...extra });
const paid = (count, item) => ({ kind: 'supplier_payment', count, amount: 800000, ...(item ? { item } : null) });

async function reply(page, part, body, { status = 200, method = 'GET' } = {}) {
  await page.waitForFunction(([part, method]) => window.qa.requests.some(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method), [part, method]);
  await page.evaluate(([part, body, status, method]) => {
    const r = window.qa.requests.find(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method); r.done = true; r.resolve(Response.json(body, { status }));
  }, [part, body, status, method]);
}
const list = (page, items) => reply(page, '/api/notifications?', { ok: true, available: true, items, nextBeforeId: null });
async function start(page, { lang = 'ko', width = 390 } = {}) {
  await page.setViewportSize({ width, height: 900 }); await page.reload();
  await page.evaluate(lang => {
    const Real = Date; window.Date = class extends Real { constructor(...args) { super(...(args.length ? args : ['2026-12-30T13:00:00Z'])); } static now() { return Real.parse('2026-12-30T13:00:00Z'); } };
    localStorage.setItem('baba_user', JSON.stringify({ id: 1, role: 'owner' }));
    window.qa.lang = lang; window.qa.pathname = '/notifications'; window.qa.pushed = []; window.qa.router.push = href => window.qa.pushed.push(href); window.fetch = window.qa.fetch; window.mount();
  }, lang);
}
const card = (page, id) => page.locator(`[data-notification-id="${id}"]`);
const detail = (page, id) => card(page, id).locator('[data-notification-detail]').innerText();
const requests = page => page.evaluate(() => window.qa.requests.length);
const toggle = page => page.locator('[data-extra-work-toggle]');
const panel = page => page.locator('[data-extra-work-review]');
const open = async page => assert.deepEqual([await toggle(page).getAttribute('aria-expanded'), await panel(page).count()], ['true', 1]);
const folded = async page => assert.deepEqual([await toggle(page).getAttribute('aria-expanded'), await panel(page).count()], ['false', 0]);

test('KO/VI at 320, 390 and 1280 px: folded extra work, a low stock card without a target, POS shortages and suppliers', options, async () => {
  const fixture = await maintenanceFixture(PAGE, stubs, { css: 'body{margin:0}' }); const { page } = fixture, shots = process.env.KEEPING_EXPIRY_SCREENSHOTS;
  try {
    if (shots) mkdirSync(shots, { recursive: true });
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const ko = lang === 'ko', t = extraWorkDialogText[lang], where = `${lang} ${width}`;
      await start(page, { lang, width });
      await list(page, [work(170, 3300, 'Nhung'), work(169, 3301, 'Linh'), work(168, 3302, 'Linh'), stock(160), stock(159, { current: null }), stock(158, { status: 'resolved' }), pos, posLong, posOld,
        supplier(140, 10, 'Chợ', paid(1, { ko: '', vi: 'Đũa' })), supplier(139, 3, 'Wow Spirit', { ...paid(4), amount: 2953000 }), supplier(138, 4, 'Kim Dung Hàng Buồm', paid(1, { ko: LONG, vi: LONG })), supplier(137, 5, 'A', paid(1, { ko: '', vi: '' })),
        supplier(136, 6, 'B', paid(0)), supplier(135, 7, 'C', null), supplier(134, 8, 'D', undefined, { status: 'resolved' })]);
      await reply(page, API, { ok: true, reviews: [review(3300, 301, 'Nhung'), review(3301, 302, 'Linh'), review(3302, 302, 'Linh', '2026-12-28')] });
      await toggle(page).waitFor();
      const before = await requests(page);

      // B: folded at first, with its title, month and count; the whole title area and the button fold and unfold it.
      await folded(page);
      const summary = ko ? '2026-12 · 추가근무 검토 3건' : '2026-12 · Duyệt làm thêm giờ 3 mục';
      assert.equal(await detail(page, 170), summary);
      const label = await card(page, 170).locator('[data-notification-title]').innerText();
      assert.equal(await toggle(page).getAttribute('aria-label'), `${t.expand}: ${label} · ${summary}`);
      const size = await toggle(page).boundingBox(); assert.ok(size.width >= 44 && size.height >= 44, where);
      if (shots) await page.screenshot({ path: `${shots}/fix-02-folded-${lang}-${width}.png`, fullPage: true });
      assert.equal(await page.locator('time').evaluateAll(nodes => new Set(nodes.map(n => Math.round(n.getBoundingClientRect().right))).size), 1, 'all times in one line');
      await toggle(page).click(); await open(page);
      assert.equal(await toggle(page).getAttribute('aria-label'), `${t.collapse}: ${label} · ${summary}`);
      if (shots) await page.screenshot({ path: `${shots}/fix-02-unfolded-${lang}-${width}.png`, fullPage: true });
      // Its own rows are not part of the title area.
      await page.locator('[data-extra-work-direct]').first().click({ position: { x: 3, y: 3 } }); await open(page);
      assert.equal(await panel(page).evaluate(n => getComputedStyle(n).cursor), 'default');
      // C: white on red beside white on green; slim to look at, 44 px to touch.
      const face = name => page.locator(`[data-extra-work-${name}="3300"] span`).evaluate(n => { const s = getComputedStyle(n); return [s.backgroundColor, s.color, n.getBoundingClientRect().height <= 32, n.parentElement.getBoundingClientRect().height >= 44, n.parentElement.getBoundingClientRect().width >= 44]; });
      assert.deepEqual([await face('approve'), await face('reject')], [['rgb(21, 128, 61)', 'rgb(255, 255, 255)', true, true, true], ['rgb(220, 38, 38)', 'rgb(255, 255, 255)', true, true, true]], where);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), where);
      await card(page, 170).locator('[data-notification-title]').click(); await folded(page);
      await toggle(page).focus(); await page.keyboard.press('Enter'); await open(page); await page.keyboard.press('Space'); await folded(page);

      // A: nothing to press or to focus, whatever its state; its text stays. Another inventory notification keeps its button.
      for (const id of [160, 159, 158]) {
        assert.equal(await card(page, id).locator('button, a, [tabindex], svg path[d="m9 6 6 6-6 6"]').count(), 0);
        assert.notEqual(await card(page, id).evaluate(n => getComputedStyle(n).cursor), 'pointer');
        await card(page, id).click(); await card(page, id).locator('[data-notification-title]').click();
      }
      assert.deepEqual([await detail(page, 160), await detail(page, 159), await detail(page, 158)], ko
        ? ['진로 · 부족 기준 40병 / 현재 40병', await detail(page, 159), await detail(page, 158)] : ['Jinro · Mức tối thiểu 40 Chai / hiện có 40 Chai', await detail(page, 159), await detail(page, 158)]);
      assert.match(await detail(page, 159), ko ? /현재 재고 확인 불가/ : /Chưa kiểm tra được tồn hiện tại/);
      assert.match(await detail(page, 158), ko ? /알림 시 38/ : /Lúc thông báo 38/);
      // FIX-03 A: paid at, table, item; the shortage red, the stock of that moment not; the notification's own time stays.
      for (const id of [150, 149, 148]) assert.equal(await card(page, id).getByRole('button').count(), 1);
      assert.deepEqual([await detail(page, 150), await detail(page, 149), await detail(page, 148)], ko
        ? ['21:30 · 4번 테이블 · Glenallachie 15\n최초 부족 기록 없음 · 최신 부족 0.29병 / 재고 0.71병', `12/29 23:58 · BAR9 khu sân vườn tầng hai cạnh cửa sổ · ${LONG} 외 2개\n최초 부족 기록 없음 · 최신 부족 0.29병`, '결제시각 확인 불가 · 테이블 미확인 · Glenallachie 15\n최초 부족 기록 없음 · 최신 부족 0.29병 / 재고 0.71병']
        : ['21:30 · Bàn 4 · Glenallachie 15\nKhông có số thiếu ban đầu · Thiếu mới nhất 0.29 Chai / tồn 0.71 Chai', `29/12 23:58 · BAR9 khu sân vườn tầng hai cạnh cửa sổ · ${LONG} và 2 mặt hàng khác\nKhông có số thiếu ban đầu · Thiếu mới nhất 0.29 Chai`, 'Chưa rõ giờ thanh toán · Chưa rõ bàn · Glenallachie 15\nKhông có số thiếu ban đầu · Thiếu mới nhất 0.29 Chai / tồn 0.71 Chai']);
      assert.deepEqual(await card(page, 150).locator('[data-emphasis]').evaluate(n => [n.innerText, getComputedStyle(n).color]), [ko ? '최신 부족 0.29병' : 'Thiếu mới nhất 0.29 Chai', 'rgb(220, 38, 38)']);
      assert.equal(await card(page, 150).locator('time').innerText(), ko ? '12.30 21:45' : '30/12 21:45');

      // D: the item or the number of purchases, with what is unpaid now; a resolved card keeps its stored amount.
      assert.deepEqual(await Promise.all([140, 139, 138, 137, 136, 135, 134].map(id => detail(page, id))), ko
        ? ['Chợ · Đũa · 800,000₫', 'Wow Spirit · 4건 · 2,953,000₫', `Kim Dung Hàng Buồm · ${LONG} · 800,000₫`, 'A · 1건 · 800,000₫', 'B · 현재 확인 대상 없음', 'C · 현재 확인 불가 (알림 당시 3건)', 'D · 당시 3건 · 1,953,000₫']
        : ['Chợ · Đũa · 800,000₫', 'Wow Spirit · 4 phiếu · 2,953,000₫', `Kim Dung Hàng Buồm · ${LONG} · 800,000₫`, 'A · 1 phiếu · 800,000₫', 'B · Hiện không có khoản cần xác nhận', 'C · Chưa kiểm tra được hiện tại (Lúc báo 3 phiếu)', 'D · Lúc báo 3 phiếu · 1,953,000₫']);
      assert.equal(await page.locator('[data-notification-basis]').count(), 6);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), where);

      assert.deepEqual([await requests(page), await page.evaluate(() => window.qa.pushed)], [before, []], 'nothing was read, recorded or opened by all of this');
      await card(page, 140).click();
      await reply(page, '/api/notifications/read', { ok: true, available: true }, { method: 'POST' });
      await page.waitForFunction(() => window.qa.pushed.length === 1);
      assert.deepEqual(await page.evaluate(() => window.qa.pushed), ['/admin/ledger/entries?payableParty=10']);
    }
  } finally { await fixture.close(); }
});

test('the card stays open for what is done inside; a result is seen when it is folded meanwhile; another account starts folded', options, async () => {
  const fixture = await maintenanceFixture(PAGE, stubs, { css: 'body{margin:0}' }); const { page } = fixture, t = extraWorkDialogText.ko;
  const questions = []; page.on('dialog', box => { questions.push(box.message()); return box.dismiss(); });
  const items = [work(170, 3300, 'Nhung'), work(169, 3301, 'Linh'), work(168, 3302, 'Linh')], reviews = [review(3300, 301, 'Nhung'), review(3301, 302, 'Linh'), review(3302, 302, 'Linh', '2026-12-28')];
  const posts = () => page.evaluate(() => window.qa.requests.filter(r => r.init?.method === 'POST').length);
  try {
    await start(page); await list(page, items); await reply(page, API, { ok: true, reviews });
    await toggle(page).click();
    await page.locator('[data-extra-work-reject="3300"]').click();
    assert.equal(questions.length, 1); await open(page); assert.equal(await posts(), 0);
    await panel(page).getByRole('button', { name: /^Linh/ }).click();
    await page.getByRole('dialog').waitFor(); await open(page);
    await page.getByRole('dialog').getByRole('button', { name: t.close, exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' }); await open(page);
    // Sent once although it is folded and unfolded meanwhile; the refusal by the server is not hidden by the fold.
    await page.locator('[data-extra-work-approve="3300"]').click();
    await open(page);
    await toggle(page).click(); await folded(page);
    await toggle(page).click();
    assert.equal(await page.locator('[data-extra-work-approve="3300"]').isDisabled(), true);
    await page.locator('[data-extra-work-approve="3300"]').evaluate(n => n.click());
    assert.equal(await posts(), 1);
    await toggle(page).click(); await folded(page);
    await reply(page, API, { ok: false, code: 'PAYROLL_EMPLOYEE_ALREADY_PAID' }, { method: 'POST', status: 409 });
    await page.locator('[data-extra-work-approval="error"]').waitFor();
    await toggle(page).click();
    assert.equal(await page.locator('[data-extra-work-approval="error"]').count(), 1, 'once: in the card');
    // Another account starts folded.
    await start(page); await list(page, items); await reply(page, API, { ok: true, reviews });
    await toggle(page).click(); await open(page);
    await page.evaluate(() => { localStorage.setItem('baba_user', JSON.stringify({ id: 2, role: 'owner' })); window.dispatchEvent(new Event('baba_user_updated')); });
    await page.waitForFunction(() => !document.querySelector('[data-extra-work-toggle]'));
    await list(page, items);
    await toggle(page).waitFor(); await folded(page);
    assert.equal(await page.getByText(notificationText.ko.empty, { exact: true }).count(), 0);
  } finally { await fixture.close(); }
});
