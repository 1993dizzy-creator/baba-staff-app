// UI-QA B: the early-leave window as `next dev` renders it (development React, StrictMode) and as production does:
// the read always ends in the values or in an error that can be retried. Deferred fake transport only.
// Needs PLAYWRIGHT_MODULE_PATH.
import assert from 'node:assert/strict';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { attendanceReviewText } from '../lib/text/notifications.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const API = '/api/attendance/admin';
const stubs = {
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",null,children);',
  '@/components/notifications/PushDeviceSettings': 'module.exports=()=>null;',
  '@/components/notifications/NotificationRefreshButton': 'exports.NotificationRefreshButton=props=>require("react").createElement("button",props,"R");',
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.invalidateMonthlyAttendanceSummary=()=>{};',
};
const item = { id: 70, typeCode: 'attendance.early_leave_review', domain: 'attendance', severity: 'warning', titleKo: '조퇴 검토', titleVi: 'Xem xét về sớm',
  bodyKo: 'QA · 2026-12-30 · 240분\n조퇴 기록을 검토해 주세요.', bodyVi: 'QA · 2026-12-30 · 240 phút\nVui lòng xem xét lượt về sớm.',
  subjectType: 'attendance_record', subjectId: '3343', href: null, status: 'open', firstObservedAt: '2026-12-30T12:10:00Z', lastObservedAt: '2026-12-30T12:10:00Z', resolvedAt: null, readAt: null };
const answer = { ok: true, unresolvedOpenRecords: [], earlyLeaveReviewRecords: [{ id: 3343, user_id: 8, work_date: '2026-12-30', rawEarlyLeaveMinutes: 240, effectiveEarlyLeaveMinutes: 240,
  actualCheckOutAt: '2026-12-30T12:00:00Z', storeAverageCheckOutAt: '2026-12-30T17:00:00Z', storeCheckOutCount: 5, storeOpenCount: 0, sourceVersion: 'v', user: { id: 8 } }] };
const dialog = page => page.locator('[data-notification-detail-dialog]');
const reads = page => page.evaluate(api => window.qa.requests.filter(r => r.url.includes(api)).length, API);
/** Answers every read that is waiting (in StrictMode the first one belongs to a mount that was thrown away). */
async function reply(page, part, { body, fail = false, status = 200 }) {
  await page.waitForFunction(part => window.qa.requests.some(r => !r.done && r.url.includes(part)), part);
  await page.evaluate(([part, body, fail, status]) => {
    for (const r of window.qa.requests) if (!r.done && r.url.includes(part)) { r.done = true; if (fail) r.reject(new DOMException('t', 'TimeoutError')); else r.resolve(Response.json(body, { status })); }
  }, [part, body ?? null, fail, status]);
}
async function start(page) {
  await page.reload();
  await page.evaluate(() => { localStorage.setItem('baba_user', JSON.stringify({ id: 1, role: 'owner' })); window.qa.pathname = '/notifications'; window.fetch = window.qa.fetch; window.mount(); });
  await reply(page, '/api/notifications?', { body: { ok: true, available: true, items: [item], nextBeforeId: null } });
  await page.locator('[data-notification-id="70"]').waitFor();
}
const open = async page => { await page.locator('[data-notification-id="70"] button').first().click(); await dialog(page).waitFor(); };

for (const strict of [true, false]) test(`early-leave window (${strict ? 'development, StrictMode' : 'production'}): values, timeout, server error, retry, close and reopen`, options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs, { strict });
  const { page } = fixture; const t = attendanceReviewText.ko;
  const decide = () => dialog(page).getByRole('button', { name: new RegExp(t.useRaw) });
  try {
    await start(page);
    await open(page);
    await reply(page, API, { body: answer });
    await decide().waitFor();
    assert.ok(await reads(page) <= (strict ? 2 : 1));
    for (const failure of [{ fail: true }, { body: { ok: false }, status: 500 }]) {
      await start(page);
      await open(page);
      await reply(page, API, failure);
      await dialog(page).getByText(t.loadFailed).waitFor();
      assert.equal(await dialog(page).getByText(t.loading).count(), 0);
      const before = await reads(page);
      await dialog(page).getByRole('button', { name: t.retry }).click();
      await dialog(page).getByText(t.loading).waitFor();
      assert.equal(await reads(page), before + 1, 'one read per retry');
      await reply(page, API, { body: answer });
      await decide().waitFor();
    }
    // Closed while it is read: the late answer changes nothing, a new window reads for itself.
    await start(page);
    await open(page);
    await page.keyboard.press('Escape');
    await dialog(page).waitFor({ state: 'detached' });
    await reply(page, API, { body: { ok: false } });
    await open(page);
    await reply(page, API, { body: answer });
    await decide().waitFor();
  } finally { await fixture.close(); }
});
