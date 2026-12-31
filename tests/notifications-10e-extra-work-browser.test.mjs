// BABA-NOTIFICATION-10E: the real notification center page with extra-work decisions and the shorter POS shortage
// card in a browser. Deferred fake transport only (no server, no database). Needs PLAYWRIGHT_MODULE_PATH.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { unfoldExtraWork } from './helpers/unfold-extra-work.mjs';
import { extraWorkDialogText as extraWorkReviewText } from '../lib/text/extra-work-review.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const API = '/api/admin/payroll/part-time-extra-work';
const stubs = {
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,maxWidth:720,margin:"0 auto",fontFamily:"sans-serif"}},children);',
  '@/components/notifications/PushDeviceSettings': 'module.exports=()=>null;',
  '@/components/notifications/NotificationRefreshButton': 'exports.NotificationRefreshButton=props=>require("react").createElement("button",props,"R");',
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.invalidateMonthlyAttendanceSummary=()=>{};',
};
const base = { severity: 'warning', status: 'open', firstObservedAt: '2026-12-22T20:17:00Z', lastObservedAt: '2026-12-22T20:17:00Z', resolvedAt: null, readAt: null };
const card = (id, subject, extra = {}) => ({ ...base, id, typeCode: 'payroll.extra_work_review', domain: 'payroll', titleKo: '추가근무 검토', titleVi: 'Duyệt làm thêm giờ',
  bodyKo: 'Nguyễn Thị Thanh Hằng · 2026-12-22 · 45분\n추가근무를 승인하거나 거절해 주세요.', bodyVi: 'Nguyễn Thị Thanh Hằng · 2026-12-22 · 45 phút\nVui lòng duyệt hoặc từ chối giờ làm thêm.',
  subjectType: 'attendance_record', subjectId: String(subject), href: '/admin/payroll?month=2026-12', ...extra });
const pos = (id) => ({ ...base, id, typeCode: 'inventory.pos_deduction_pending', domain: 'inventory', titleKo: 'TITLE_KO', titleVi: 'TITLE_VI', subjectType: 'pos_receipt', subjectId: '77', href: '/admin/sales?receipt=77', ...written });
let written = {};

async function reply(page, part, body, { status = 200, method = 'GET', fail = false } = {}) {
  await page.waitForFunction(([part, method]) => window.qa.requests.some(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method), [part, method]);
  await page.evaluate(([part, body, status, method, fail]) => {
    const r = window.qa.requests.find(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method);
    r.done = true;
    if (fail) r.reject(new TypeError('network')); else r.resolve(Response.json(body, { status }));
  }, [part, body, status, method, fail]);
}
const review = (id, extra = {}) => ({ attendanceRecordId: id, userId: 301, name: 'QA', month: '2026-12', businessDate: '2026-12-22', checkInAt: '2026-12-22T11:00:00Z', checkOutAt: '2026-12-22T17:45:00Z', actualMinutes: 405,
  scheduleStartTime: '18:00', scheduleEndTime: '00:00', scheduledMinutes: 360, candidateMinutes: 45, candidateAmount: 26250, status: 'review_required', sourceHash: 'a'.repeat(64), decisionId: null, previousDecision: null, paid: false, ...extra });
const list = (page, items) => reply(page, '/api/notifications?', { ok: true, available: true, items, nextBeforeId: null });
async function open(page, { lang = 'ko', width = 390, items, reviews }) {
  await page.setViewportSize({ width, height: 900 });
  await page.reload();
  await page.evaluate(unfoldExtraWork);
  await page.evaluate(lang => {
    localStorage.setItem('baba_user', JSON.stringify({ id: 1, role: 'owner' }));
    window.qa.lang = lang; window.qa.pathname = '/notifications'; window.fetch = window.qa.fetch; window.mount();
  }, lang);
  await list(page, items);
  if (reviews) await reply(page, API, { ok: true, reviews });
}
const urls = (page, method = 'GET') => page.evaluate(([part, method]) => window.qa.requests.filter(r => r.url.includes(part) && (r.init?.method ?? 'GET') === method)
  .map(r => (method === 'GET' ? r.url : JSON.parse(r.init.body))), [API, method]);
// 11-B2: the cards of one month are one card with the employees; the decision is made in the shared window.
const panel = (page) => page.locator('[data-extra-work-review]');
const row = (page, subject) => page.locator(`[data-extra-work-row="${subject}"]`);
const press = (page, name) => page.getByRole('dialog').getByRole('button', { name, exact: true });
/** 11-B2-UI: one day is selected, then confirmed. Returns the last button, not pressed yet. */
const choose = async (page, subject, decision) => {
  const t = extraWorkReviewText.ko;
  await row(page, subject).getByRole('checkbox').check();
  await press(page, decision === 'approved' ? t.approveSelected : t.rejectSelected).click();
  return press(page, t.confirmRun[decision]);
};
const openWindow = async (page) => { await panel(page).getByRole('button', { name: /^QA · / }).click(); await page.locator('[data-extra-work-row]').first().waitFor(); };
const detail = (page, id) => page.locator(`[data-notification-id="${id}"] [data-notification-detail]`).innerText();

test('KO/VI at 320, 390 and 1280 px: values, equal buttons, POS card, no overflow, one read for all cards', options, async () => {
  // The real writer's text, so the card is tested on what is stored.
  const { loadTs } = await import('./helpers/sales-auth-harness.mjs');
  const item = (id, name, unit, required, current) => ({ inventoryItemId: id, inventoryItemName: name, inventoryUnit: unit, requiredQuantity: required, currentQuantity: current, shortageQuantity: required - current, posItemNames: ['Set'] });
  written = loadTs('lib/notifications/pos-deduction-shortage.ts').buildShortageNotification({ receiptId: 77, businessDate: '2026-12-22', refNo: 'R-0077',
    items: [item(1, 'Bia Tiger', 'lon', 5, 1), item(2, 'Rượu', 'chai', 2, 0)] });
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture;
  try {
    mkdirSync('.local', { recursive: true });
    const shots = mkdtempSync('.local/notification-10e-'); // a new folder per run
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const t = extraWorkReviewText[lang];
      await open(page, { lang, width, items: [card(1, 11), card(2, 12), card(3, 13), card(4, 14, { status: 'resolved' }), pos(5)],
        reviews: [review(11), review(12, { status: 'stale', decisionId: 7, previousDecision: 'approved', candidateMinutes: 90, candidateAmount: 1052500 }), review(13, { paid: true })] });
      await panel(page).getByRole('button', { name: `QA · ${t.pending} 2 · ${t.stale} 1`, exact: true }).waitFor();
      assert.equal(await page.locator('[data-notification-id="1"] [data-notification-title]').innerText(), lang === 'ko' ? '급여 - 검토 필요' : 'Lương - Cần kiểm tra');
      assert.equal(await detail(page, 1), lang === 'ko' ? '2026-12 · 추가근무 검토 3건' : '2026-12 · Duyệt làm thêm giờ 3 mục');
      assert.deepEqual([await page.locator('[data-notification-id="2"]').count(), await page.locator('[data-notification-id="4"]').count()], [0, 1], 'resolved cards stay apart');
      assert.equal(await detail(page, 4), lang === 'ko' ? 'Nguyễn Thị Thanh Hằng · 26-12-22 · 45분 · 추가근무 검토' : 'Nguyễn Thị Thanh Hằng · 22/12/2026 · 45 phút · Duyệt làm thêm giờ');
      assert.equal(await detail(page, 5), lang === 'ko' ? '결제시각 확인 불가 · 테이블 미확인 · Bia Tiger 외 1개\n최초 부족 기록 없음 · 최신 부족 4 lon / 재고 1 lon'
        : 'Chưa rõ giờ thanh toán · Chưa rõ bàn · Bia Tiger và 1 mặt hàng khác\nKhông có số thiếu ban đầu · Thiếu mới nhất 4 lon / tồn 1 lon');
      await page.screenshot({ path: `${shots}/${lang}-${width}-list.png`, fullPage: true });
      await openWindow(page);
      const text = `${await page.locator('[data-extra-work-summary]').innerText()} ${await row(page, 11).innerText()}`.replaceAll('.', ',');
      for (const part of [t.actual, '18:00–00:45', t.duration(405), t.contractTime, '18:00–00:00', t.duration(360), t.duration(45), t.expected, '26,250']) {
        assert.ok(text.includes(part), `${lang} ${part}: ${text}`);
      }
      await row(page, 12).getByRole('button').click();
      assert.ok((await row(page, 12).innerText()).includes(t.previous.approved));
      assert.equal(await row(page, 13).getByRole('checkbox').count(), 0, 'paid: no decision');
      assert.ok((await row(page, 13).innerText()).includes(t.paid));
      const [left, right] = await page.getByRole('dialog').getByRole('button', { name: new RegExp(`^(${extraWorkReviewText[lang].approveSelected}|${extraWorkReviewText[lang].rejectSelected})$`) }).evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()));
      for (const key of ['height', 'top']) assert.ok(Math.abs(left[key] - right[key]) < 0.5, `${lang} ${width} ${key}`);
      assert.ok(left.height >= 36);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${lang} ${width} overflow`);
      assert.deepEqual(await urls(page), [`${API}?attendanceIds=11,12,13`]);
      await page.screenshot({ path: `${shots}/${lang}-${width}.png`, fullPage: true });
    }
    await open(page, { items: [card(4, 14, { status: 'resolved' }), pos(5)] });
    await page.locator('[data-notification-id="5"]').waitFor();
    assert.deepEqual(await urls(page), [], 'no open extra-work card, no read');
  } finally { await fixture.close(); }
});

test('decide once with the seen values; success only after the answer; refusal, loss and failed reads stay open', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture; const t = extraWorkReviewText.ko;
  try {
    await open(page, { items: [card(1, 11), card(2, 12)], reviews: [review(11), review(12, { status: 'stale', decisionId: 7, previousDecision: 'rejected' })] });
    await openWindow(page);
    await (await choose(page, 11, 'approved')).evaluate(n => { n.click(); n.click(); });
    assert.deepEqual(await urls(page, 'POST'), [{ month: '2026-12', attendanceRecordId: 11, decision: 'approved', sourceHash: 'a'.repeat(64), expected: { decisionId: null } }]);
    assert.equal(await row(page, 12).getByRole('checkbox').isDisabled(), true);
    assert.equal(await page.getByText(t.decided.approved).count(), 0);
    await reply(page, API, { ok: true, decision: {} }, { method: 'POST' });
    await row(page, 11).getByText(t.decided.approved).waitFor();
    await (await choose(page, 12, 'rejected')).click();
    assert.deepEqual((await urls(page, 'POST'))[1].expected, { decisionId: 7 });
    // Another administrator or a corrected record: the new values, a new choice.
    await reply(page, API, { ok: false, code: 'PAYROLL_EXTRA_WORK_STALE', changed: true }, { method: 'POST', status: 409 });
    await reply(page, API, { ok: true, reviews: [review(11, { status: 'approved', decisionId: 8 }), review(12, { candidateMinutes: 55 })] });
    await row(page, 12).getByText(t.changed).waitFor();
    assert.ok((await row(page, 12).innerText()).includes('55분'));
    assert.equal((await urls(page, 'POST')).length, 2, 'no automatic second decision');

    for (const [body, answer, message] of [[null, { fail: true }, t.unknown], [{ ok: false, code: 'PAYROLL_EXTRA_WORK_DECISION_FAILED' }, { status: 500 }, t.unknown],
      [{ ok: false, code: 'PAYROLL_EXTRA_WORK_UNAVAILABLE' }, { status: 503 }, t.unavailable], [{ ok: false, code: 'PAYROLL_EMPLOYEE_ALREADY_PAID' }, { status: 409 }, t.paid],
      [{ ok: false, code: 'FORBIDDEN' }, { status: 403 }, t.forbidden]]) {
      // Two, so that the window is the way: a single one is decided on its row (notifications-11b2-extra-work-dialog).
      await open(page, { items: [card(1, 11), card(2, 12)], reviews: [review(11), review(12)] });
      await openWindow(page);
      await (await choose(page, 11, 'approved')).click();
      await reply(page, API, body, { method: 'POST', ...answer });
      await reply(page, API, { ok: true, reviews: [review(11), review(12)] });
      await row(page, 11).getByText(message).waitFor();
      // No proof either way: locked until a later read settles it. A proven refusal can be decided again.
      assert.equal(await page.locator('[data-extra-work-unconfirmed]').count(), message === t.unknown ? 1 : 0);
      assert.deepEqual([await page.getByText(t.decided.approved).count(), await row(page, 11).getByRole('checkbox').count(),
        await page.locator('[data-notification-id="1"]').getAttribute('data-status')], [0, message === t.unknown ? 0 : 1, 'open']);
    }
    await open(page, { items: [card(1, 11)] });
    await reply(page, API, { ok: false }, { status: 500 });
    await panel(page).getByText(t.loadFailed).waitFor();
    assert.equal(await panel(page).getByRole('button', { name: /^QA/ }).count(), 0);
    await panel(page).getByRole('button', { name: t.retry }).click();
    await reply(page, API, { ok: true, reviews: [] });
    await panel(page).getByText(t.nothing).waitFor();
    assert.equal(await panel(page).getByRole('button').count(), 0);
  } finally { await fixture.close(); }
});
