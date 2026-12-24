// BABA-NOTIFICATION-10E: the real notification center page with extra-work decisions and the shorter POS shortage
// card in a browser. Deferred fake transport only (no server, no database). Needs PLAYWRIGHT_MODULE_PATH.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { extraWorkReviewText } from '../lib/text/notifications.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const API = '/api/admin/payroll/part-time-extra-work';
const stubs = {
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,maxWidth:720,margin:"0 auto",fontFamily:"sans-serif"}},children);',
  '@/components/notifications/PushDeviceSettings': 'module.exports=()=>null;',
  '@/components/notifications/NotificationRefreshButton': 'exports.NotificationRefreshButton=props=>require("react").createElement("button",props,"R");',
  '@/components/work-banner/AdminWork': 'exports.useAdminWorkScope=()=>null;exports.notificationWorkHref="/notifications?view=work";exports.AdminWork=()=>null;',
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
  await page.evaluate(lang => {
    localStorage.setItem('baba_user', JSON.stringify({ id: 1, role: 'owner' }));
    window.qa.lang = lang; window.qa.pathname = '/notifications'; window.fetch = window.qa.fetch; window.mount();
  }, lang);
  await list(page, items);
  if (reviews) await reply(page, API, { ok: true, reviews });
}
const urls = (page, method = 'GET') => page.evaluate(([part, method]) => window.qa.requests.filter(r => r.url.includes(part) && (r.init?.method ?? 'GET') === method)
  .map(r => (method === 'GET' ? r.url : JSON.parse(r.init.body))), [API, method]);
const panel = (page, id) => page.locator(`[data-notification-id="${id}"] [data-extra-work-review]`);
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
      await panel(page, 2).getByRole('button').first().waitFor();
      const text = (await panel(page, 1).innerText()).replaceAll('.', ',');
      for (const part of [t.actual, '18:00–00:45', t.duration(405), t.contract, '18:00–00:00', t.duration(360), t.candidate, t.duration(45), t.amount, '26,250', t.approve, t.reject]) {
        assert.ok(text.includes(part), `${lang} ${part}: ${text}`);
      }
      assert.ok((await panel(page, 2).innerText()).includes(t.previous.approved));
      assert.equal(await panel(page, 3).getByRole('button').count(), 0, 'paid: no decision');
      assert.ok((await panel(page, 3).innerText()).includes(t.paid));
      assert.equal(await page.locator('[data-notification-id="1"] [data-notification-title]').innerText(), lang === 'ko' ? '급여 - 추가근무 검토' : 'Lương - Duyệt làm thêm giờ');
      assert.equal(await detail(page, 1), lang === 'ko' ? 'Nguyễn Thị Thanh Hằng · 26-12-22' : 'Nguyễn Thị Thanh Hằng · 22/12/2026');
      assert.equal(await detail(page, 5), lang === 'ko' ? '영업일 26-12-22\nBia Tiger · 4 lon 부족 · 외 1개'
        : 'Ngày KD 22/12/2026\nBia Tiger · thiếu 4 lon · và 1 mặt hàng khác');
      const [left, right] = await panel(page, 1).getByRole('button').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()));
      for (const key of ['width', 'height', 'top']) assert.ok(Math.abs(left[key] - right[key]) < 0.5, `${lang} ${width} ${key}`);
      assert.ok(left.height >= 44);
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
    await panel(page, 1).getByRole('button', { name: t.approve }).evaluate(n => { n.click(); n.click(); });
    assert.deepEqual(await urls(page, 'POST'), [{ month: '2026-12', attendanceRecordId: 11, decision: 'approved', sourceHash: 'a'.repeat(64), expected: { decisionId: null } }]);
    assert.equal(await panel(page, 2).getByRole('button', { name: t.reject }).isDisabled(), true);
    assert.equal(await page.getByText(t.saved).count(), 0);
    await reply(page, API, { ok: true, decision: {} }, { method: 'POST' });
    await page.getByText(t.saved).waitFor();
    await reply(page, API, { ok: true, reviews: [review(12, { status: 'stale', decisionId: 7, previousDecision: 'rejected' })] });
    await panel(page, 2).getByRole('button', { name: t.reject }).click();
    assert.deepEqual((await urls(page, 'POST'))[1].expected, { decisionId: 7 });
    // Another administrator or a corrected record: the new values, a new choice.
    await reply(page, API, { ok: false, code: 'PAYROLL_EXTRA_WORK_STALE' }, { method: 'POST', status: 409 });
    await reply(page, API, { ok: true, reviews: [review(12, { candidateMinutes: 55 })] });
    await panel(page, 2).getByText(t.changed).waitFor();
    assert.ok((await panel(page, 2).innerText()).includes('55분'));
    assert.equal((await urls(page, 'POST')).length, 2, 'no automatic second decision');

    for (const [body, answer, message] of [[null, { fail: true }, t.unknown], [{ ok: false, code: 'PAYROLL_EXTRA_WORK_DECISION_FAILED' }, { status: 500 }, t.unknown],
      [{ ok: false, code: 'PAYROLL_EXTRA_WORK_UNAVAILABLE' }, { status: 503 }, t.unavailable], [{ ok: false, code: 'PAYROLL_EMPLOYEE_ALREADY_PAID' }, { status: 409 }, t.paid],
      [{ ok: false, code: 'FORBIDDEN' }, { status: 403 }, t.forbidden]]) {
      await open(page, { items: [card(1, 11)], reviews: [review(11)] });
      await panel(page, 1).getByRole('button', { name: t.approve }).click();
      await reply(page, API, body, { method: 'POST', ...answer });
      await reply(page, API, { ok: true, reviews: [review(11)] });
      await panel(page, 1).getByText(message).waitFor();
      assert.deepEqual([await page.getByText(t.saved).count(), await panel(page, 1).getByRole('button').count(),
        await page.locator('[data-notification-id="1"]').getAttribute('data-status')], [0, 2, 'open']);
    }
    await open(page, { items: [card(1, 11)] });
    await reply(page, API, { ok: false }, { status: 500 });
    await panel(page, 1).getByText(t.loadFailed).waitFor();
    assert.equal(await panel(page, 1).getByRole('button', { name: t.approve }).count(), 0);
    await panel(page, 1).getByRole('button', { name: t.retry }).click();
    await reply(page, API, { ok: true, reviews: [] });
    await panel(page, 1).getByText(t.nothing).waitFor();
    assert.equal(await panel(page, 1).getByRole('button').count(), 0);
  } finally { await fixture.close(); }
});
