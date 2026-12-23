// BABA-NOTIFICATION-10D: the real notification center page with its attendance decision cards in a browser.
// Deferred fake transport only (no server, no database). Needs PLAYWRIGHT_MODULE_PATH.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { attendanceReviewText } from '../lib/text/notifications.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const API = '/api/attendance/admin';
const stubs = {
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,maxWidth:720,margin:"0 auto",fontFamily:"sans-serif"}},children);',
  '@/components/notifications/PushDeviceSettings': 'module.exports=()=>null;',
  '@/components/notifications/NotificationRefreshButton': 'exports.NotificationRefreshButton=props=>require("react").createElement("button",props,"R");',
  '@/components/work-banner/AdminWork': 'exports.useAdminWorkScope=()=>null;exports.notificationWorkHref="/notifications?view=work";exports.AdminWork=()=>null;',
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.invalidateMonthlyAttendanceSummary=month=>{(window.qa.invalidated??=[]).push(month);};',
};
const EARLY = 'attendance.early_leave_review', MISSING = 'attendance.missing_checkout';
const card = (id, typeCode, subjectId, extra = {}) => ({ id, typeCode, domain: 'attendance', severity: 'warning',
  ...(typeCode === EARLY
    ? { titleKo: '조퇴 검토', titleVi: 'Xem xét về sớm', bodyKo: 'Nguyễn Thị Thanh Hằng · 2026-12-21 · 60분\n조퇴 기록을 검토해 주세요.', bodyVi: 'Nguyễn Thị Thanh Hằng · 2026-12-21 · 60 phút\nVui lòng xem xét lượt về sớm.' }
    : { titleKo: '미퇴근', titleVi: 'Chưa chấm công ra', bodyKo: 'Khoi · 2026-12-21\n퇴근 기록을 확인해 주세요.', bodyVi: 'Khoi · 2026-12-21\nVui lòng kiểm tra giờ ra.' }),
  subjectType: 'attendance_record', subjectId: String(subjectId), href: '/admin/payroll/attendance/8?month=2026-12&date=2026-12-21',
  status: 'open', firstObservedAt: '2026-12-21T18:30:00Z', lastObservedAt: '2026-12-21T18:30:00Z', resolvedAt: null, readAt: null, ...extra });
const early = (id, extra = {}) => ({ id, user_id: 8, work_date: '2026-12-21', rawEarlyLeaveMinutes: 120, effectiveEarlyLeaveMinutes: 60,
  actualCheckOutAt: '2026-12-21T16:00:00Z', storeAverageCheckOutAt: '2026-12-21T17:05:00Z', storeCheckOutCount: 8, storeOpenCount: 1, sourceVersion: '2026-12-21T16:00:00.123456+00:00', user: { id: 8 }, ...extra });
const missing = (id, extra = {}) => ({ id, user_id: 9, work_date: '2026-12-21', check_in_at: '2026-12-21T09:02:00Z', auto_close_at: '2026-12-21T16:30:00Z', updated_at: '2026-12-21T09:02:00.654321+00:00', user: { id: 9 }, ...extra });

async function open(page, { lang = 'ko', width = 390, items, reviews }) {
  await page.setViewportSize({ width, height: 800 });
  await page.reload();
  await page.evaluate(lang => {
    localStorage.setItem('baba_user', JSON.stringify({ id: 1, role: 'owner' }));
    window.qa.lang = lang; window.qa.pathname = '/notifications';
    window.fetch = window.qa.fetch;
    window.mount();
  }, lang);
  await list(page, items);
  if (reviews) await reply(page, API, { ok: true, ...reviews });
}
const reads = (page, part) => page.evaluate(part => window.qa.requests.filter(r => r.url.includes(part) && (r.init?.method ?? 'GET') === 'GET').length, part);
async function reply(page, part, body, { status = 200, method = 'GET', fail = false } = {}) {
  await page.waitForFunction(([part, method]) => window.qa.requests.some(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method), [part, method]);
  await page.evaluate(([part, body, status, method, fail]) => {
    const r = window.qa.requests.find(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method);
    r.done = true;
    if (fail) r.reject(new TypeError('network')); else r.resolve(Response.json(body, { status }));
  }, [part, body, status, method, fail]);
}
const list = (page, items) => reply(page, '/api/notifications?', { ok: true, available: true, items, nextBeforeId: null });
const summary = (page, openCount) => reply(page, '/api/notifications/summary', { ok: true, available: true, unreadCount: 0, openCount });
const posted = page => page.evaluate(() => window.qa.requests.filter(r => r.init?.method === 'POST' && r.url.includes('/api/attendance/admin')).map(r => JSON.parse(r.init.body)));
const panel = (page, id) => page.locator(`[data-notification-id="${id}"] [data-attendance-review]`);

test('cards in KO/VI at 320, 390 and 1280 px: contents, equal buttons, no overflow, one read for all cards', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture;
  try {
    mkdirSync('.local/notification-10d', { recursive: true });
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const t = attendanceReviewText[lang];
      await open(page, { lang, width, items: [card(1, EARLY, 11), card(2, EARLY, 12), card(3, MISSING, 13), card(4, EARLY, 14, { status: 'resolved' })],
        reviews: { earlyLeaveReviewRecords: [early(11), early(12, { storeOpenCount: 0 })], unresolvedOpenRecords: [missing(13)] } });
      await panel(page, 3).getByRole('button').waitFor();
      const text = await panel(page, 1).innerText();
      for (const part of [t.staffCheckOut, '23:00', t.averageCheckOut, '00:05', t.averagePending(1), t.useRaw, t.deduct(120), t.useEffective, t.deduct(60)]) {
        assert.ok(text.includes(part), `${lang} ${part}: ${text}`);
      }
      assert.equal(await panel(page, 2).locator('[data-average-pending]').count(), 0);
      assert.equal(await page.locator('[data-notification-id="1"] [data-notification-title]').innerText(),
        lang === 'ko' ? '근태 - 조퇴 판정 검토' : 'Chấm công - Xét duyệt về sớm');
      assert.equal(await page.locator('[data-notification-id="1"] [data-notification-detail]').innerText(),
        lang === 'ko' ? 'Nguyễn Thị Thanh Hằng · 26-12-21' : 'Nguyễn Thị Thanh Hằng · 21/12/2026');
      const [left, right] = await panel(page, 1).getByRole('button').evaluateAll(nodes => nodes.map(n => ({ box: n.getBoundingClientRect().toJSON(), css: n.style.cssText })));
      assert.equal(left.css, right.css);
      for (const key of ['width', 'height', 'top']) assert.ok(Math.abs(left.box[key] - right.box[key]) < 0.5, `${lang} ${width} ${key}`);
      assert.ok(left.box.height >= 44);
      const gone = await panel(page, 3).innerText();
      for (const part of [t.checkIn, '16:02', t.checkOutRecord, t.notRecorded, t.plannedCheckOut, '23:30', t.correctCheckOut]) assert.ok(gone.includes(part), part);
      assert.equal(await page.locator('[data-notification-id="4"] button').count(), 1, 'a resolved card has only the open arrow');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${lang} ${width} overflow`);
      assert.equal(await reads(page, API), 1);
      await page.screenshot({ path: `.local/notification-10d/${lang}-${width}.png` });
    }
    // Without an unresolved attendance card nothing extra is read.
    await open(page, { items: [card(4, EARLY, 14, { status: 'resolved' }), card(5, 'attendance.leave_request_pending', 15)] });
    await page.locator('[data-notification-id="5"]').waitFor();
    assert.equal(await reads(page, API), 0);
  } finally { await fixture.close(); }
});

test('decisions: one request per double click, seen values sent, resolved only after success, then list and badge refresh', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture; const t = attendanceReviewText.ko;
  try {
    const items = [card(1, EARLY, 11), card(3, MISSING, 13)];
    await open(page, { items, reviews: { earlyLeaveReviewRecords: [early(11)], unresolvedOpenRecords: [missing(13)] } });
    await panel(page, 1).getByRole('button', { name: t.useEffective }).evaluate(node => { node.click(); node.click(); });
    assert.deepEqual(await posted(page), [{ action: 'resolve_early_leave', attendance_id: 11, selection: 'use_effective', lang: 'ko',
      expected: { version: '2026-12-21T16:00:00.123456+00:00', userId: 8, workDate: '2026-12-21', checkOutAt: '2026-12-21T16:00:00Z', rawMinutes: 120, effectiveMinutes: 60,
        storeAverageCheckOutAt: '2026-12-21T17:05:00Z', storeCheckOutCount: 8, storeOpenCount: 1 } }]);
    assert.equal(await panel(page, 3).getByRole('button').isDisabled(), true);
    assert.equal(await page.getByText(t.saved).count(), 0, 'no success before the answer');
    await reply(page, API, { ok: true, record: {} }, { method: 'POST' });
    await page.getByText(t.saved).waitFor();
    assert.equal(await panel(page, 1).getByRole('button').count(), 0);
    await reply(page, API, { ok: true, earlyLeaveReviewRecords: [], unresolvedOpenRecords: [missing(13)] });
    await summary(page, 1); await list(page, [items[1]]);
    await page.locator('[data-notification-id="1"]').waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => window.qa.invalidated), ['2026-12']);

    // Missing check-out: nothing is sent when the confirmation is cancelled.
    let answer = false; const asked = [];
    page.on('dialog', dialog => { asked.push(dialog.message()); return answer ? dialog.accept() : dialog.dismiss(); });
    await panel(page, 3).getByRole('button').click();
    assert.deepEqual([asked, (await posted(page)).length], [[t.confirmCheckOut('23:30')], 1]);
    answer = true;
    await panel(page, 3).getByRole('button').click();
    assert.deepEqual((await posted(page))[1], { action: 'auto_close_missing_checkout', attendance_id: 13, user_id: 9, work_date: '2026-12-21', lang: 'ko',
      expected: { version: '2026-12-21T09:02:00.654321+00:00', userId: 9, workDate: '2026-12-21', checkInAt: '2026-12-21T09:02:00Z', checkOutAt: '2026-12-21T16:30:00Z' } });
    // Changed meanwhile: the server's message, the new time, and the card stays unresolved.
    await reply(page, API, { ok: false, code: 'REVIEW_CHANGED', message: '변경됨' }, { method: 'POST', status: 409 });
    await reply(page, API, { ok: true, earlyLeaveReviewRecords: [], unresolvedOpenRecords: [missing(13, { auto_close_at: '2026-12-21T16:00:00Z' })] });
    await panel(page, 3).getByText('변경됨').waitFor();
    assert.ok((await panel(page, 3).innerText()).includes('23:00'));
    assert.equal(await page.locator('[data-notification-id="3"]').getAttribute('data-status'), 'open');
  } finally { await fixture.close(); }
});

test('network loss, refusal, failed read, already handled and user switch never look like a success', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture; const t = attendanceReviewText.ko;
  try {
    const items = [card(1, EARLY, 11)];
    const reviews = { earlyLeaveReviewRecords: [early(11)], unresolvedOpenRecords: [] };
    const nothing = { ok: true, earlyLeaveReviewRecords: [], unresolvedOpenRecords: [] };
    for (const [answer, body] of [[{ fail: true }, null], [{ status: 500 }, { ok: false, message: 'x' }]]) {
      await open(page, { items, reviews });
      await panel(page, 1).getByRole('button', { name: t.useRaw }).click();
      await reply(page, API, body, { method: 'POST', ...answer });
      // The change was in fact saved: the current state shows nothing left to do, still without a success text.
      await reply(page, API, nothing);
      await panel(page, 1).getByText(t.unknown).waitFor();
      await panel(page, 1).getByRole('button').first().waitFor({ state: 'detached' });
      assert.equal(await page.getByText(t.saved).count(), 0);
    }
    await open(page, { items, reviews });
    await panel(page, 1).getByRole('button', { name: t.useRaw }).click();
    await reply(page, API, { ok: false, message: '권한이 없습니다.' }, { method: 'POST', status: 403 });
    await reply(page, API, { ok: true, ...reviews });
    await panel(page, 1).getByText('권한이 없습니다.').waitFor();
    assert.equal(await panel(page, 1).getByRole('button').count(), 2);

    await open(page, { items });
    await reply(page, API, { ok: false }, { status: 500 });
    await panel(page, 1).getByText(t.loadFailed).waitFor();
    assert.equal((await panel(page, 1).innerText()).includes('차감'), false, 'unknown values are never shown as 0');
    await panel(page, 1).getByRole('button', { name: t.retry }).click();
    await reply(page, API, nothing);
    await panel(page, 1).getByText(t.nothing).waitFor();
    assert.equal(await panel(page, 1).getByRole('button').count(), 0);

    // The reference changed or could not be read: the latest card with a new choice, nothing reported as saved.
    for (const [status, code, shown] of [[409, 'REVIEW_CHANGED', '00:20'], [503, 'REVIEW_UNAVAILABLE', '00:05']]) {
      await open(page, { items, reviews });
      await panel(page, 1).getByRole('button', { name: t.useEffective }).click();
      await reply(page, API, { ok: false, code, message: code }, { method: 'POST', status });
      await reply(page, API, { ok: true, unresolvedOpenRecords: [], earlyLeaveReviewRecords: [shown === '00:20'
        ? early(11, { storeAverageCheckOutAt: '2026-12-21T17:20:00Z', storeCheckOutCount: 9, storeOpenCount: 0 }) : early(11)] });
      await panel(page, 1).getByText(code).waitFor();
      assert.ok((await panel(page, 1).innerText()).includes(shown));
      assert.deepEqual([await panel(page, 1).getByRole('button').count(), (await posted(page)).length], [2, 1], 'no automatic second decision');
    }
    // The current state cannot be read after a refusal: no buttons.
    await open(page, { items, reviews });
    await panel(page, 1).getByRole('button', { name: t.useRaw }).click();
    await reply(page, API, { ok: false, code: 'REVIEW_CHANGED', message: 'x' }, { method: 'POST', status: 409 });
    await reply(page, API, { ok: false }, { status: 500 });
    await panel(page, 1).getByText(t.loadFailed).waitFor();
    assert.equal(await panel(page, 1).getByRole('button', { name: t.useRaw }).count(), 0);

    // Manual refresh after a failed read: one new read, not one more from the list refresh it starts.
    await open(page, { items });
    await reply(page, API, { ok: false }, { status: 500 });
    await panel(page, 1).getByText(t.loadFailed).waitFor();
    await page.getByRole('button', { name: '새로고침' }).click();
    for (let i = await reads(page, '/api/notifications/summary'); i > 0; i -= 1) await summary(page, 1);
    await list(page, items);
    await reply(page, API, { ok: true, ...reviews });
    await panel(page, 1).getByRole('button', { name: t.useRaw }).waitFor();
    assert.equal(await reads(page, API), 2);

    // An answer for the previous user is dropped.
    await open(page, { items });
    await page.waitForFunction(() => window.qa.requests.some(r => r.url.includes('/api/attendance/admin')));
    await page.evaluate(() => { localStorage.setItem('baba_user', JSON.stringify({ id: 2, role: 'staff' })); });
    await reply(page, API, { ok: true, ...reviews });
    await page.waitForTimeout(100);
    assert.equal(await panel(page, 1).getByRole('button', { name: t.useRaw }).count(), 0);
  } finally { await fixture.close(); }
});
