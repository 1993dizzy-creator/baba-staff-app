// BABA-NOTIFICATION-11-B3-C-RETIRE-SAFE-FIX-01: ending an employment from the personal attendance calendar, with the real
// page and window in a browser. Every answer is a fixture; nothing leaves the page.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { attendanceStubs, maintenanceFixture } from './non-ledger-maintenance-browser.mjs';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const SHOTS = process.env.QA_SHOT_DIR || '.local/employee-termination';
const PAGE = 'app/(protected)/admin/payroll/attendance/[userId]/page.tsx';
const stubs = { ...attendanceStubs,
  'next/navigation': `const React=require('react');exports.useRouter=()=>window.qa.router;
    exports.useParams=()=>{const [userId,setId]=React.useState('1');window.qa.setUserId=setId;return {userId};};exports.useSearchParams=()=>new URLSearchParams(window.qa.query);`,
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/lib/supabase/auth': 'exports.getUser=()=>({id:99,role:"owner"});exports.isAdmin=user=>user?.role==="owner"||user?.role==="master";',
  '@/lib/common/business-time': 'exports.formatVietnamTime=iso=>iso?new Date(iso).toISOString().slice(11,16):"-";',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.useMonthlyAttendanceSummary=()=>new Map();exports.invalidateMonthlyAttendanceSummary=month=>(window.qa.invalidated??=[]).push(month);',
};
const person = (extra = {}) => ({ id: 1, name: 'Nguyễn Fixture', role: 'staff', part: 'bar', work_start_time: '16:00', work_end_time: '01:00', levelInfo: null, hire_date: '2026-03-01', termination_date: null, is_active: true, ...extra });
const record = (day) => { const date = `2026-12-${String(day).padStart(2, '0')}`; return { id: 100 + day, user_id: 1, work_date: date, status: 'done', check_in_at: `${date}T09:00:00Z`, check_out_at: `${date}T17:00:00Z`, late_minutes: 0, early_leave_minutes: 0, work_minutes: 480, note: '' }; };
const T = {
  ko: { open: '퇴사 처리', manage: /재직관리/, label: '마지막 재직일 (급여 포함)', last: '마지막 재직일', done: '퇴사 처리했습니다.', close: '닫기' },
  vi: { open: 'Xử lý nghỉ việc', manage: /Quản lý làm việc/, label: 'Ngày làm việc cuối cùng (có tính lương)', last: 'ngày làm việc cuối cùng', done: 'Đã xử lý nghỉ việc.', close: 'Đóng' },
};
/** Answers the reads that are waiting; writes are answered one by one in the tests. */
const settle = async (page, { shown = person(), records = [record(18), record(20)], fail = false } = {}) => {
  await page.evaluate(({ shown, records, fail }) => {
    for (const r of window.qa.requests.filter((item) => !item.done && !item.init?.method)) {
      r.done = true;
      if (r.url.includes('/settings')) r.resolve(Response.json({ ok: true, settings: { unauthorized_absence_penalty_days: 1 } }));
      else if (fail) r.resolve(Response.json({ ok: false }, { status: 500 }));
      else if (r.url.includes('/records?')) r.resolve(Response.json({ ok: true, records }));
      else if (r.url.includes('mode=admin_user_month')) r.resolve(Response.json({ ok: true, user: shown }));
      else r.resolve(Response.json({ ok: true, users: [shown, { ...shown, id: 2, name: 'Second', termination_date: null, is_active: true }] }));
    }
  }, { shown, records, fail });
};
const reads = (page, count) => page.waitForFunction((n) => window.qa.requests.filter((r) => !r.init?.method && !r.done).length >= n, count);
const writes = (page) => page.evaluate(() => window.qa.requests.filter((r) => r.init?.method).map((r) => ({ url: r.url, method: r.init.method, body: JSON.parse(r.init.body) })));
const still = (page) => page.evaluate(() => Promise.all(document.getAnimations().map((item) => item.finished.catch(() => {}))));
async function open(page, { lang = 'ko', width = 390, day = 20, ...shown } = {}) {
  await page.setViewportSize({ width, height: 844 });
  await page.reload();
  await page.evaluate(({ lang, day }) => { window.qa.lang = lang; window.qa.query = `month=2026-12&date=2026-12-${day}`; window.mount(); }, { lang, day });
  await reads(page, 4); await settle(page, shown);
  await page.locator('[data-employment]').waitFor({ state: 'attached' }); await still(page);
}
const answer = (page, body, status = 200) => page.evaluate(({ body, status }) => { const r = window.qa.requests.findLast((item) => item.init?.method); r.done = true; r.resolve(Response.json(body, { status })); }, { body, status });
const lose = (page) => page.evaluate(() => { const r = window.qa.requests.findLast((item) => item.init?.method); r.done = true; r.reject(new Error('lost')); });
const sameOrigin = (page) => page.route('**/*', (route) => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
const dialog = (page) => page.getByRole('dialog');
const today = async (page) => { await page.clock.setFixedTime(new Date('2026-12-29T05:00:00Z')); };
async function submit(page, t) {
  await page.getByRole('button', { name: t.open, exact: true }).click();
  await dialog(page).getByRole('checkbox').check();
  await dialog(page).getByRole('button', { name: t.open, exact: true }).click();
  await page.waitForFunction(() => window.qa.requests.some((r) => r.init?.method));
}
const ended = person({ termination_date: '2026-12-20', is_active: false });
const marks = (page, kind) => page.locator(`[data-employment-day="${kind}"]`).evaluateAll((nodes) => nodes.map((node) => parseInt(node.innerText, 10)));

test('KO/VI at 320, 390 and 1280: button, window, new confirmation after a date change, save, mark and grey days', options, async () => {
  const f = await maintenanceFixture(PAGE, stubs);
  try {
    const { page } = f; await sameOrigin(page); await today(page); mkdirSync(SHOTS, { recursive: true });
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const t = T[lang], shot = (name) => page.screenshot({ path: `${SHOTS}/${name}-${lang}-${width}.png` });
      await open(page, { lang, width });
      assert.equal(await page.evaluate(() => window.qa.requests.length), 4, 'opening the calendar reads what it always read');
      const button = page.getByRole('button', { name: t.open, exact: true });
      assert.ok((await button.boundingBox()).height >= 44); assert.ok((await page.getByRole('link', { name: t.manage }).boundingBox()).height >= 44);
      await shot('1-button');
      await button.click();
      const box = dialog(page), save = box.getByRole('button', { name: t.open, exact: true }), date = box.locator('input[type="date"]'), check = box.getByRole('checkbox');
      assert.ok((await box.innerText()).includes(t.label)); assert.ok((await box.innerText()).includes('Nguyễn Fixture'));
      assert.equal(await date.inputValue(), '2026-12-20', 'the selected day'); assert.equal(await save.isDisabled(), true);
      await check.check(); assert.equal(await save.isDisabled(), false);
      await date.fill('2026-12-19'); assert.deepEqual([await check.isChecked(), await save.isDisabled()], [false, true], 'another date asks again');
      await check.check(); await date.fill('2026-12-20'); assert.equal(await check.isChecked(), false, 'and so does going back to the first one');
      for (const wrong of ['2026-12-30', '2026-02-28']) { await date.fill(wrong); assert.deepEqual([await check.count(), await save.isDisabled()], [0, true], wrong); }
      await date.fill('2026-12-20'); await check.check();
      const [sheet, inside] = await page.evaluate(() => { const node = document.querySelector('[role="dialog"]'), rect = node.getBoundingClientRect(); return [{ left: rect.left, right: rect.right, bottom: rect.bottom }, [...node.querySelectorAll('*')].filter((item) => item.getBoundingClientRect().right > rect.right + 1).length]; });
      assert.ok(sheet.left >= 0 && sheet.right <= width && sheet.bottom <= 845); assert.equal(inside, 0, 'nothing leaves the window');
      await shot('2-window');
      await save.click(); await page.waitForFunction(() => window.qa.requests.some((r) => r.init?.method));
      assert.deepEqual(await writes(page), [{ url: '/api/admin/users', method: 'PATCH', body: { action: 'terminate', id: 1, lang, terminationDate: '2026-12-20', confirmed: true, terminationReason: null,
        terminationExpected: { hireDate: '2026-03-01', terminationDate: null, isActive: true, role: 'staff' } } }]);
      await answer(page, { ok: true, user: ended });
      await reads(page, 2); assert.equal(await page.evaluate(() => window.qa.requests.length), 7, 'one save and one refresh of two reads');
      await settle(page, { shown: ended });
      await page.getByText(t.done).waitFor(); await still(page);
      assert.equal(await dialog(page).count(), 0); assert.equal(await page.getByRole('button', { name: t.open, exact: true }).count(), 0, 'no second termination');
      assert.deepEqual([await marks(page, 'last'), await marks(page, 'ended')], [[20], [21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31]]);
      assert.ok((await page.locator('[data-employment-day="last"]').innerText()).includes(':00'), 'the last day keeps its own record');
      assert.ok((await page.locator('[data-employment]').innerText()).includes(t.last));
      await page.getByRole('link', { name: t.manage }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.qa.invalidated), ['2026-12']);
      await shot('3-saved');
    }
  } finally { await f.close(); }
});

test('a refusal keeps the window and its reason; pressing twice saves once; nothing can be left while saving', options, async () => {
  const f = await maintenanceFixture(PAGE, stubs);
  try {
    const { page } = f; await sameOrigin(page); await today(page); mkdirSync(SHOTS, { recursive: true });
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const t = T[lang]; await open(page, { lang, width });
      await page.getByRole('button', { name: t.open, exact: true }).click();
      await dialog(page).getByRole('checkbox').check();
      // Two clicks in one task, before the screen could disable the button.
      await dialog(page).getByRole('button', { name: t.open, exact: true }).evaluate((node) => { node.click(); node.click(); });
      await page.waitForFunction(() => window.qa.requests.some((r) => r.init?.method));
      await page.keyboard.press('Escape'); await page.keyboard.press('Enter');
      const box = dialog(page);
      assert.equal(await box.count(), 1, 'the window stays while saving'); assert.equal((await writes(page)).length, 1);
      for (const control of [box.locator('input[type="date"]'), box.getByRole('checkbox'), box.getByRole('button', { name: t.close, exact: true }).last()]) assert.equal(await control.isDisabled(), true);
      assert.equal(await page.getByRole('button', { name: '›', exact: true }).isDisabled(), true);
      const reason = lang === 'ko' ? '회계확정 또는 지급이 시작된 급여월이 바뀌게 되어 저장할 수 없습니다. (2026-12)' : 'Không thể lưu vì sẽ thay đổi tháng lương đã xác nhận kế toán hoặc đã bắt đầu thanh toán. (2026-12)';
      await answer(page, { ok: false, code: 'TERMINATION_PAYROLL_LOCKED', error: reason }, 409);
      await box.getByRole('alert').waitFor(); assert.equal(await box.getByRole('alert').innerText(), reason);
      await page.screenshot({ path: `${SHOTS}/4-refused-${lang}-${width}.png` });
      assert.equal(await page.evaluate(() => window.qa.requests.length), 5, 'a refusal reads nothing again');
      await box.getByRole('button', { name: t.close, exact: true }).last().click(); assert.equal(await dialog(page).count(), 0);
      await page.getByRole('button', { name: t.open, exact: true }).click(); assert.deepEqual([await dialog(page).getByRole('alert').count(), await dialog(page).getByRole('checkbox').isChecked()], [0, false]);
    }
  } finally { await f.close(); }
});

test('a lost answer is never sent again and never shown as saved; what is stored is read and named', options, async () => {
  const f = await maintenanceFixture(PAGE, stubs);
  try {
    const { page } = f; await sameOrigin(page); await today(page); mkdirSync(SHOTS, { recursive: true });
    const unknown = { ko: '저장 결과 확인 필요', vi: 'Cần kiểm tra kết quả lưu' };
    const cases = [
      ['stored', { shown: ended }, { ko: '현재 마지막 재직일이 2026-12-20로 저장되어', vi: 'Hiện đang lưu ngày làm việc cuối cùng là 2026-12-20' }],
      ['not stored', {}, unknown], ['another date', { shown: person({ termination_date: '2026-12-18', is_active: false }) }, unknown], ['still active', { shown: person({ termination_date: '2026-12-20' }) }, unknown],
      ['another employee', { shown: { ...ended, id: 2 } }, unknown], ['unreadable', { fail: true }, unknown],
    ];
    for (const lang of ['ko', 'vi']) for (const [name, stored, expected] of cases) {
      const t = T[lang]; await open(page, { lang }); await submit(page, t);
      if (name === 'not stored') await answer(page, { ok: false, error: 'internal' }, 500); else await lose(page);
      await reads(page, 1); await settle(page, stored); await reads(page, 2); await settle(page, stored);
      await page.getByText(expected[lang], { exact: false }).waitFor();
      assert.equal(await page.getByText(t.done).count(), 0, `${name}: not claimed as saved`);
      assert.equal(await dialog(page).count(), 0); assert.equal((await writes(page)).length, 1, `${name}: sent once`);
      await still(page);
      if (name === 'unreadable') await page.screenshot({ path: `${SHOTS}/5-unknown-${lang}-390.png` });
    }
    // Another administrator was first, with the very same date: outdated, not "saved".
    await open(page); await submit(page, T.ko);
    await answer(page, { ok: false, code: 'TERMINATION_STALE', error: '직원의 재직 정보가 이미 변경되었습니다. 새로 조회한 뒤 다시 확인해주세요.' }, 409);
    await reads(page, 2); await settle(page, { shown: ended }); await page.getByText('재직 정보가 이미 변경되었습니다', { exact: false }).waitFor();
    assert.equal(await page.getByText(T.ko.done).count(), 0); assert.equal((await writes(page)).length, 1); assert.deepEqual(await marks(page, 'last'), [20]);
  } finally { await f.close(); }
});

test('another employee or month never takes over the window, its date or its confirmation', options, async () => {
  const f = await maintenanceFixture(PAGE, stubs);
  try {
    const { page } = f; await sameOrigin(page); await today(page);
    await open(page);
    await page.getByRole('button', { name: T.ko.open, exact: true }).click();
    await dialog(page).locator('input[type="date"]').fill('2026-12-10'); await dialog(page).getByRole('checkbox').check();
    // The address changes from outside, as the browser's back button does.
    const go = async (id, shown) => { await page.evaluate((value) => window.qa.setUserId(value), String(id)); await reads(page, 2); await settle(page, { shown, records: [] }); await still(page); await page.locator('[data-employment]').waitFor({ state: 'attached' }); };
    await go(2, person({ id: 2, name: 'Second', hire_date: '2026-05-05' }));
    assert.equal(await dialog(page).count(), 0);
    await page.getByRole('button', { name: T.ko.open, exact: true }).click();
    assert.ok((await dialog(page).innerText()).includes('Second')); assert.ok(!(await dialog(page).innerText()).includes('Nguyễn'));
    assert.deepEqual([await dialog(page).locator('input[type="date"]').inputValue(), await dialog(page).getByRole('checkbox').isChecked()], ['2026-12-20', false]);
    await go(1, person());
    assert.equal(await dialog(page).count(), 0, 'it does not open again by itself');
    // An answer that arrives after the change says nothing on the other employee's page and reads nothing for it.
    await submit(page, T.ko); await go(2, person({ id: 2, name: 'Second' }));
    const before = await page.evaluate(() => window.qa.requests.length);
    await answer(page, { ok: true, user: ended }); await page.waitForTimeout(50);
    assert.deepEqual([await page.getByText(T.ko.done).count(), await page.evaluate(() => window.qa.requests.length), await marks(page, 'last')], [0, before, []]);
    await page.getByRole('button', { name: T.ko.open, exact: true }).click(); await dialog(page).waitFor();
    // No button for the accounts the server refuses, and none while the employee could not be read.
    for (const shown of [person({ role: 'owner' }), person({ role: 'master' }), person({ is_active: false }), ended, person({ id: 2 }), null]) {
      await page.reload(); await page.evaluate(() => { window.qa.query = 'month=2026-12&date=2026-12-20'; window.mount(); }); await reads(page, 4);
      await page.evaluate(({ shown }) => { for (const r of window.qa.requests) r.resolve(Response.json(r.url.includes('/records?') ? { ok: true, records: [] } : r.url.includes('mode=admin_user_month') ? { ok: true, user: shown } : r.url.includes('/settings') ? { ok: true, settings: {} } : { ok: true, users: [] })); }, { shown });
      await page.locator('[data-employment]').waitFor({ state: 'attached' });
      assert.equal(await page.getByRole('button', { name: T.ko.open, exact: true }).count(), 0, JSON.stringify(shown));
    }
  } finally { await f.close(); }
});
