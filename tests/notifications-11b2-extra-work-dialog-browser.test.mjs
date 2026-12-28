// BABA-NOTIFICATION-11-B2: the shared extra-work review window on the real payroll page and the real notification
// center, against a fake transport with the server's own rules (hash, active decision, paid lock). No server, no
// database. Needs PLAYWRIGHT_MODULE_PATH; BABA_11B2_SHOTS=<folder> keeps screenshots.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { attendanceStubs, maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { extraWorkDialogText } from '../lib/text/extra-work-review.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const shots = process.env.BABA_11B2_SHOTS;
const API = '/api/admin/payroll/part-time-extra-work';
const PAYROLL = 'app/(protected)/admin/payroll/page.tsx';
const CENTER = 'app/(protected)/notifications/page.tsx';
const css = ['components/work-banner/WorkBanner.module.css', 'components/LoadingState.module.css'].map((file) => readFileSync(file, 'utf8')).join('\n')
  + '\nbody{margin:0;font-family:Arial,sans-serif}';
const { '@/components/LoadingState': _loading, '@/lib/common/business-time': _time, ...shared } = attendanceStubs;
const common = {
  ...shared,
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,maxWidth:720,margin:"0 auto"}},children);',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.invalidateMonthlyAttendanceSummary=()=>{};',
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.fetch(...args);',
  '@/lib/supabase/auth': 'exports.getUser=()=>JSON.parse(localStorage.getItem("baba_user"));exports.isAdmin=(user=exports.getUser())=>["owner","master"].includes(user?.role);',
};
const payrollStubs = {
  ...common,
  './bulk-payroll-payment.module.css': 'module.exports={};',
  '@/components/employee/EmployeeNameWithLevel': 'exports.EmployeeLevelDisabledBadgeScope=({children})=>children;',
  '@/components/payroll/CompensationCard': 'exports.CombinedPartTotal=()=>null;exports.payrollReviewAnchorId=id=>"r"+id;exports.CompensationCard=()=>null;',
};
const centerStubs = {
  ...common,
  '@/components/notifications/PushDeviceSettings': 'module.exports=()=>null;',
  '@/components/notifications/NotificationRefreshButton': 'exports.NotificationRefreshButton=props=>require("react").createElement("button",{...props,"data-refresh":true},"R");',
  '@/components/work-banner/AdminWork': 'exports.useAdminWorkScope=()=>null;exports.notificationWorkHref="/w";exports.AdminWork=()=>null;',
};

const HASH = 'a'.repeat(64);
/** n records of one employee; dates run backwards to prove the window sorts them. */
const records = (userId, name, n) => Array.from({ length: n }, (_, i) => {
  const day = String(n - i).padStart(2, '0');
  return { attendanceRecordId: userId * 100 + i, userId, name, month: '2026-12', businessDate: `2026-12-${day}`,
    checkInAt: `2026-12-${day}T11:00:00Z`, checkOutAt: `2026-12-${day}T17:45:00Z`, actualMinutes: 405, scheduleStartTime: '18:00', scheduleEndTime: '00:00',
    scheduledMinutes: 360, candidateMinutes: 45, candidateAmount: 26250, beforeScheduleMinutes: 0, afterScheduleMinutes: 45, excludedBeforeOpenMinutes: 0,
    excludedAfterCloseMinutes: 0, status: 'review_required', sourceHash: HASH, decisionId: null, previousDecision: null, decidedByMe: null, paid: false };
});
const stale = (record, previousDecision = 'approved') => Object.assign(record, { status: 'stale', decisionId: 7, previousDecision });

async function start(page, { lang = 'ko', width = 390, path = '/admin/payroll', items = [], data, hold = false, readFails = 0 }) {
  await page.setViewportSize({ width, height: 844 });
  await page.reload();
  await page.evaluate(({ lang, path, items, data, hold, readFails }) => {
    localStorage.setItem('baba_user', JSON.stringify({ id: 1, role: 'owner' }));
    window.qa.lang = lang; window.qa.pathname = path; window.qa.query = 'month=2026-12'; window.qa.router.push = () => {};
    const srv = window.srv = { records: data, items, denied: false, log: [], active: 0, peak: 0, script: {}, readFails, held: [], hold, next: 900 };
    const json = (body, status = 200) => Response.json(body, { status });
    const overview = (month) => ({ ok: true, month, future: false, monthClosed: false, paymentBatch: null, employees: month !== '2026-12' ? [] : [...new Set(srv.records.map((r) => r.userId))].map((userId) => {
      const own = srv.records.filter((r) => r.userId === userId);
      return { userId, name: own[0].name, username: 'u' + userId, part: 'hall', role: 'staff', calculationStatus: 'calculable', contract: { payType: 'hourly', calculationBasis: 'attendance' },
        payment: null, warningCodes: [], tax: { status: 'not_applicable', warningCodes: [] }, amounts: { combinedSalary: 1, currentAmount: 1, netPayoutAmount: 1 }, partTimeExtraWork: own };
    }) });
    window.fetch = async (url, init) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(init.body) : null;
      srv.log.push({ url, method, body });
      if (url.startsWith('/api/admin/payroll/overview')) return json(overview(url.slice(-7)));
      if (url === '/api/notifications/summary') return json({ ok: true, available: true, unreadCount: 0, openCount: srv.items.length });
      if (url.startsWith('/api/notifications?') && srv.denied) return json({ ok: false }, 403);
      if (url.startsWith('/api/notifications?')) return json({ ok: true, available: true, items: srv.items, nextBeforeId: null });
      if (method === 'GET') {
        if (srv.readFails > 0) { srv.readFails -= 1; return json({ ok: false }, 500); }
        const ids = new URL(url, location.origin).searchParams.get('attendanceIds').split(',').map(Number);
        return json({ ok: true, reviews: srv.records.filter((r) => ids.includes(r.attendanceRecordId) || srv.extra === r.attendanceRecordId) });
      }
      srv.active += 1; srv.peak = Math.max(srv.peak, srv.active);
      try {
        await new Promise((resolve) => (srv.hold ? srv.held.push(resolve) : setTimeout(resolve, 2)));
        const record = srv.records.find((r) => r.attendanceRecordId === body.attendanceRecordId);
        const script = srv.script[body.attendanceRecordId]; delete srv.script[body.attendanceRecordId];
        // The window gives up first; the server saves it later (srv.late) or, with its own limit, never.
        if (script === 'late' || script === 'never') { if (script === 'late') srv.late = () => Object.assign(record, { status: body.decision, decisionId: srv.next++, decidedByMe: true }); throw new DOMException('timeout', 'TimeoutError'); }
        if (script === 'changed') Object.assign(record, { sourceHash: 'b'.repeat(64), candidateMinutes: 55 });
        if (script === 'paid') return json({ ok: false, code: 'PAYROLL_EMPLOYEE_ALREADY_PAID' }, 409);
        // Lock timeout, deadlock or serialization: rolled back, but nothing proves another value.
        if (script === 'locked') return json({ ok: false, code: 'PAYROLL_EXTRA_WORK_STALE', changed: false }, 409);
        if (script === 'old server') return json({ ok: false, code: 'PAYROLL_EXTRA_WORK_STALE' }, 409);
        if (script === 'unavailable') return json({ ok: false, code: 'PAYROLL_EXTRA_WORK_UNAVAILABLE' }, 503);
        if (record.sourceHash !== body.sourceHash || record.decisionId !== body.expected.decisionId) return json({ ok: false, code: 'PAYROLL_EXTRA_WORK_STALE', changed: true }, 409);
        Object.assign(record, { status: body.decision, previousDecision: body.decision, decisionId: srv.next++, decidedByMe: true });
        srv.items = srv.items.filter((item) => item.subjectId !== String(record.attendanceRecordId));
        if (script === 'lost') throw new TypeError('network');
        return json({ ok: true });
      } finally { srv.active -= 1; }
    };
    window.mount();
  }, { lang, path, items, data, hold, readFails });
}
const log = (page, part, method = 'GET') => page.evaluate(([part, method]) => window.srv.log.filter((r) => r.url.startsWith(part) && r.method === method), [part, method]);
const counts = async (page) => ({ overview: (await log(page, '/api/admin/payroll/overview')).length, reads: (await log(page, API)).length, posts: (await log(page, API, 'POST')).length,
  list: (await log(page, '/api/notifications?')).length, summary: (await log(page, '/api/notifications/summary')).length });
const dialog = (page) => page.getByRole('dialog');
const row = (page, id) => page.locator(`[data-extra-work-row="${id}"]`);
const button = (page, name) => dialog(page).getByRole('button', { name, exact: true });
const checkbox = (page, id) => row(page, id).getByRole('checkbox');
/** 11-B2-UI: a single day is selected and confirmed like any other selection. */
async function decide(page, id, decision, lang = 'ko') {
  const t = extraWorkDialogText[lang];
  await checkbox(page, id).check();
  await button(page, decision === 'approved' ? t.approveSelected : t.rejectSelected).click();
  await button(page, t.confirmRun[decision]).click();
}
/** The details of one day, opened and closed again. */
async function detail(page, id) {
  const toggle = row(page, id).locator('button[aria-expanded]');
  await toggle.click(); const text = await row(page, id).locator('[data-extra-work-detail]').innerText(); await toggle.click();
  assert.equal(await row(page, id).locator('[data-extra-work-detail]').count(), 0);
  return text;
}
const result = async (page) => { await page.locator('[data-extra-work-result]').waitFor(); return page.locator('[data-extra-work-result] strong').innerText(); };
async function openBanner(page, lang, name) {
  const banner = page.locator('[data-work-banner="pending"]').filter({ hasText: lang === 'ko' ? '추가근무 확인 필요' : 'Cần kiểm tra làm thêm giờ' });
  await banner.locator('.toggle').click();
  if (name) { await banner.getByRole('button', { name }).click(); await page.locator('[data-extra-work-row]').first().waitFor(); }
  return banner;
}
const fits = (page) => page.evaluate(() => {
  const root = document.querySelector('[role=dialog]') ?? document.body;
  const wide = [...root.querySelectorAll('*')].filter((n) => n.clientWidth > 1 && n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).display !== 'inline' && getComputedStyle(n).overflowX !== 'auto').map((n) => n.outerHTML.slice(0, 120));
  return { page: document.documentElement.scrollWidth <= innerWidth, wide };
});
async function shot(page, name) { if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: `${shots}/${name}.png` }); } }
const LONG = 'Nguyễn Hoàng Thị Thanh Hằng Phương Anh';
const team = () => { const mixed = records(3, 'Thành', 3); stale(mixed[0]); return [...records(1, 'Linh H', 1), ...records(2, LONG, 1), ...mixed, ...records(4, 'Sơn', 25)]; };

for (const lang of ['ko', 'vi']) test(`payroll banner and window ${lang}: one full-width row per employee, zero hidden, 25 records inside the window at 320/390/1280`, options, async () => {
  const fixture = await maintenanceFixture(PAYROLL, payrollStubs, { css }); const { page } = fixture; const t = extraWorkDialogText[lang];
  try {
    for (const width of [320, 390, 1280]) {
      await start(page, { lang, width, data: team() });
      const banner = await openBanner(page, lang);
      const names = await banner.locator('[data-extra-work-employees] button').evaluateAll((nodes) => nodes.map((n) => ({ label: n.getAttribute('aria-label'), lines: [...n.querySelectorAll('strong, strong + span')].map((line) => line.textContent), arrow: n.querySelectorAll('svg').length,
        height: n.getBoundingClientRect().height, width: n.getBoundingClientRect().width, list: n.closest('ul').getBoundingClientRect().width, separated: getComputedStyle(n.parentElement).borderTopWidth, clipped: n.scrollWidth > n.clientWidth })));
      assert.ok(names.every(({ height, width, list, arrow, lines, label }) => height >= 44 && Math.abs(width - list) < 1 && arrow === 1 && lines.join(' · ') === label), JSON.stringify(names));
      assert.deepEqual(names.map(({ separated }) => separated), ['0px', '1px', '1px', '1px']);
      assert.ok(!(await banner.innerText()).includes('2026-12'), 'the month is already the month of the page');
      assert.deepEqual(names.map(({ label }) => label).sort(), [`Linh H · ${t.pending} 1`, `${LONG} · ${t.pending} 1`, `Sơn · ${t.pending} 25`, `Thành · ${t.pending} 2 · ${t.stale} 1`].sort());
      assert.ok(names.every(({ clipped }) => !clipped));
      assert.deepEqual(await fits(page), { page: true, wide: [] });
      await shot(page, `after-banner-${lang}-${width}`);
      await banner.getByRole('button', { name: /^Sơn/ }).click();
      await row(page, 424).waitFor();
      const dates = await page.locator('[data-extra-work-row]').evaluateAll((nodes) => nodes.map((n) => Number(n.dataset.extraWorkRow)));
      assert.deepEqual(dates, Array.from({ length: 25 }, (_, i) => 424 - i), 'by date');
      const summary = await page.locator('[data-extra-work-summary]').innerText();
      for (const part of ['2026-12', `18:00–00:00 (${t.duration(360)})`, t.count(25)]) assert.ok(summary.includes(part), summary);
      assert.ok(!summary.includes(t.stale));
      // 11-B2-UI: a day is two lines (three for Vietnamese at 320 px), its only button opens the details.
      const heights = await page.locator('[data-extra-work-row]').evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().height));
      assert.ok(Math.max(...heights) <= (lang === 'vi' && width === 320 ? 64 : 56), `${lang} ${width} ${Math.max(...heights)}`);
      assert.equal(await row(page, 424).getByRole('button').count(), 1);
      const touch = await row(page, 424).locator('label, button').evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().height));
      assert.ok(touch.every((height) => height >= 44), String(touch));
      const text = await row(page, 424).innerText();
      for (const part of ['18:00–00:45', t.duration(405), `+${t.duration(45)}`, '26,250 ₫']) assert.ok(text.includes(part), text);
      assert.equal(await dialog(page).getByRole('checkbox', { checked: true }).count(), 0, 'nothing selected');
      assert.equal(await button(page, t.approveSelected).isDisabled(), true);
      assert.deepEqual(await fits(page), { page: true, wide: [] });
      assert.ok(await dialog(page).evaluate((n) => n.getBoundingClientRect().bottom <= innerHeight && n.children[1].scrollHeight > n.children[1].clientHeight), 'scrolls inside');
      await dialog(page).getByRole('checkbox', { name: t.selectAll }).check();
      assert.ok((await page.locator('[data-extra-work-totals]').innerText()).includes(`${t.selected(25)} · ${t.duration(1125)} · 656,250 ₫`));
      await shot(page, `after-window-25-${lang}-${width}`);
      await button(page, t.approveSelected).click();
      assert.ok((await page.locator('[data-extra-work-confirm]').innerText()).includes(t.confirm.approved(25)));
      await shot(page, `after-confirm-${lang}-${width}`);
      await button(page, t.back).click();
      assert.equal((await counts(page)).posts, 0, 'nothing sent before the confirmation');
      await page.keyboard.press('Escape');
      await dialog(page).waitFor({ state: 'detached' });
      assert.deepEqual(await counts(page), { overview: 1, reads: 1, posts: 0, list: 0, summary: 0 });
      await banner.getByRole('button', { name: /^Thành/ }).click();
      await row(page, 300).waitFor();
      const re = id => row(page, id).innerText();
      // Selected or not, opening the details changes neither the selection nor the requests.
      assert.ok((await re(300)).includes(t.stale) && !(await re(301)).includes(t.stale));
      const seen = await counts(page);
      await checkbox(page, 301).check();
      assert.ok((await detail(page, 300)).includes(t.previous.approved));
      assert.ok((await detail(page, 301)).includes(`${t.after} ${t.duration(45)}`));
      assert.deepEqual([await checkbox(page, 300).isChecked(), await checkbox(page, 301).isChecked()], [false, true]);
      assert.deepEqual(await counts(page), seen);
      await row(page, 300).locator('button[aria-expanded]').click();
      assert.deepEqual(await fits(page), { page: true, wide: [] });
      assert.ok((await page.locator('[data-extra-work-summary]').innerText()).includes(t.stale));
      await shot(page, `after-window-mixed-${lang}-${width}`);
    }
  } finally { await fixture.close(); }
});

test('payroll: 1, 3, 20 and 25 records are decided one after another, with one month read at the end', options, async () => {
  const fixture = await maintenanceFixture(PAYROLL, payrollStubs, { css }); const { page } = fixture; const t = extraWorkDialogText.ko;
  try {
    for (const [n, decision] of [[1, 'approved'], [3, 'rejected'], [20, 'approved'], [25, 'rejected']]) {
      await start(page, { data: [...records(4, 'Sơn', n), ...records(5, 'Nhon', 1)] });
      const banner = await openBanner(page, 'ko', /^Sơn/);
      await dialog(page).getByRole('checkbox', { name: t.selectAll }).check();
      await button(page, decision === 'approved' ? t.approveSelected : t.rejectSelected).click();
      await button(page, t.confirmRun[decision]).evaluate((node) => { node.click(); node.click(); });
      assert.equal(await result(page), `${t.outcome.saved} ${n}`);
      const posts = await log(page, API, 'POST');
      assert.equal(posts.length, n);
      assert.equal(new Set(posts.map(({ body }) => body.attendanceRecordId)).size, n, 'no record twice');
      assert.ok(posts.every(({ body }) => !('more' in body)));
      assert.ok(posts.every(({ body }) => body.decision === decision && body.sourceHash === HASH && body.expected.decisionId === null && body.month === '2026-12'));
      assert.equal(await page.evaluate(() => window.srv.peak), 1, 'one request at a time');
      assert.equal(await page.getByText(t.decided[decision], { exact: true }).count(), n);
      assert.deepEqual(await counts(page), { overview: 1, reads: 1, posts: n, list: 0, summary: 0 });
      await dialog(page).getByRole('button', { name: t.close }).last().click();
      await banner.locator('.toggle[aria-expanded=false]').click(); // hidden while the month is read, then collapsed as before
      await banner.getByText('Nhon').waitFor();
      assert.equal(await banner.getByText('Sơn').count(), 0);
      assert.deepEqual(await counts(page), { overview: 2, reads: 1, posts: n, list: 0, summary: 1 });
    }
  } finally { await fixture.close(); }
});

test('payroll: changed, paid, unavailable and lost answers are told apart, stop the rest and are never sent again', options, async () => {
  const fixture = await maintenanceFixture(PAYROLL, payrollStubs, { css }); const { page } = fixture; const t = extraWorkDialogText.ko;
  const all = async (script, more = {}) => {
    const data = records(4, 'Sơn', 6); stale(data[5], 'rejected');
    await start(page, { data });
    await openBanner(page, 'ko', /^Sơn/);
    await page.evaluate(([script, more]) => Object.assign(window.srv, { script }, more), [script, more]);
    await dialog(page).getByRole('checkbox', { name: t.selectAll }).check();
    await button(page, t.approveSelected).click();
    await button(page, t.confirmRun.approved).click();
    return result(page);
  };
  const ready = (id) => page.waitForFunction((id) => document.querySelector(`[data-extra-work-row="${id}"] input`)?.disabled === false, id);
  try {
    // By date the order is 405 (re-decision), 404 ... 400.
    assert.equal(await all({ 404: 'changed', 402: 'paid' }), `${t.outcome.saved} 2 · ${t.outcome.review} 1 · ${t.outcome.failed} 1 · ${t.outcome.skipped} 2`);
    await ready(404);
    assert.deepEqual((await log(page, API, 'POST')).map(({ body }) => [body.attendanceRecordId, body.expected.decisionId]), [[405, 7], [404, null], [403, null], [402, null]]);
    assert.equal((await counts(page)).reads, 2, 'one read of the current values');
    assert.ok((await row(page, 404).innerText()).includes('+55분') && (await row(page, 404).innerText()).includes(t.changed));
    assert.ok((await row(page, 402).innerText()).includes(t.paid));
    assert.ok((await row(page, 401).innerText()).includes(t.outcome.skipped));
    assert.ok((await row(page, 405).innerText()).includes(t.decided.approved));
    assert.equal(await dialog(page).getByRole('checkbox', { checked: true }).count(), 0, 'a new choice is needed');
    await shot(page, 'after-result-partial-ko-390');
    // The changed record can be decided again, with its new hash.
    await decide(page, 404, 'approved');
    await row(page, 404).getByText(t.decided.approved).waitFor();
    assert.equal((await log(page, API, 'POST')).at(-1).body.sourceHash, 'b'.repeat(64));

    // The answer is lost after the server saved it: the read shows the decision, nothing is sent again.
    await all({ 404: 'lost' });
    await row(page, 404).getByText(t.decided.approved).waitFor();
    assert.equal(await result(page), `${t.outcome.saved} 1 · ${t.outcome.recorded} 1 · ${t.outcome.skipped} 4`, 'in force, but not counted as a success of the request');
    assert.ok((await row(page, 404).innerText()).includes(t.recorded));
    assert.equal((await counts(page)).posts, 2);

    // Rolled back without proof of a change: the series ends, nothing more is sent.
    for (const script of ['locked', 'old server']) {
      assert.equal(await all({ 404: script }), `${t.outcome.saved} 1 · ${t.outcome.failed} 1 · ${t.outcome.skipped} 4`, script);
      await ready(404);
      assert.ok((await row(page, 404).innerText()).includes(t.unavailable));
      assert.equal((await counts(page)).posts, 2, script);
    }

    // The read after it fails: nothing can be decided until it works.
    assert.equal(await all({ 405: 'unavailable' }, { readFails: 1 }), `${t.outcome.failed} 1 · ${t.outcome.skipped} 5`);
    await dialog(page).getByText(t.readAgain).waitFor();
    assert.equal(await checkbox(page, 405).isDisabled(), true);
    assert.equal(await dialog(page).getByRole('checkbox', { name: t.selectAll }).isDisabled(), true);
    await button(page, t.retry).click();
    await ready(405);
    assert.equal((await counts(page)).posts, 1);
  } finally { await fixture.close(); }
});

for (const lang of ['ko', 'vi']) test(`payroll ${lang}: a decision without an answer is never settled by time alone, also in a new window`, options, async () => {
  const fixture = await maintenanceFixture(PAYROLL, payrollStubs, { css }); const { page } = fixture; const t = extraWorkDialogText[lang];
  const begin = async (script) => {
    await start(page, { lang, width: 320, data: records(4, 'Sơn', 4) }); await openBanner(page, lang, /^Sơn/);
    await page.evaluate((script) => { window.srv.script = script; const real = performance.now.bind(performance); window.ahead = 0; performance.now = () => real() + window.ahead; }, script);
    await dialog(page).getByRole('checkbox', { name: t.selectAll }).check();
    await button(page, t.approveSelected).click(); await button(page, t.confirmRun.approved).click();
    await page.locator('[data-extra-work-unconfirmed]').waitFor();
  };
  const locked = async () => {
    assert.equal(await row(page, 402).getByRole('checkbox').count(), 0);
    assert.equal(await page.locator('[data-extra-work-unconfirmed] span').innerText(), t.unconfirmed(1));
    assert.equal(await dialog(page).getByText(t.allDone, { exact: true }).count(), 0);
  };
  const again = async () => { const reads = (await counts(page)).reads; await button(page, t.retry).click();
    await page.waitForFunction((n) => window.srv.log.filter((r) => r.method === 'GET' && r.url.includes('attendanceIds=')).length > n, reads); await page.waitForTimeout(50); };
  try {
    // By date: 403 saved, 402 no answer, 401 and 400 not sent.
    await begin({ 402: 'late' });
    assert.equal(await result(page), `${t.outcome.saved} 1 · ${t.outcome.unknown} 1 · ${t.outcome.skipped} 2`);
    await locked(); await shot(page, `unconfirmed-${lang}-320`); assert.deepEqual(await fits(page), { page: true, wide: [] });
    for (const id of [401, 400]) assert.equal(await checkbox(page, id).isEnabled(), true, 'the others are free');
    await again(); await locked();
    await page.waitForTimeout(300); assert.deepEqual([(await counts(page)).posts, (await counts(page)).reads], [2, 3], 'nothing by itself');
    // Closed and opened again: still locked. Select-all does not take it.
    await dialog(page).getByRole('button', { name: t.close }).last().click(); await dialog(page).waitFor({ state: 'detached' });
    await page.waitForFunction(() => window.srv.log.filter((r) => r.url.startsWith('/api/admin/payroll/overview')).length === 2);
    const banner = page.locator('[data-work-banner="pending"]').filter({ hasText: lang === 'ko' ? '추가근무 확인 필요' : 'Cần kiểm tra làm thêm giờ' });
    if (!(await banner.getByRole('button', { name: /^Sơn/ }).count())) await banner.locator('.toggle').click();
    await banner.getByRole('button', { name: /^Sơn/ }).click(); await page.locator('[data-extra-work-unconfirmed]').waitFor();
    await locked(); assert.ok((await row(page, 402).innerText()).includes(t.unconfirmedRow));
    await dialog(page).getByRole('checkbox', { name: t.selectAll }).check(); assert.ok((await page.locator('[data-extra-work-totals]').innerText()).includes(t.selected(2)));
    // The server saves it after all: the next read shows it.
    await page.evaluate(() => window.srv.late()); await again();
    await row(page, 402).getByText(t.decided.approved).waitFor(); assert.equal(await page.locator('[data-extra-work-unconfirmed]').count(), 0);
    assert.equal((await counts(page)).posts, 2);

    // Late, seen in the same window: told, not counted as a success.
    await begin({ 402: 'late' }); await page.evaluate(() => window.srv.late()); await again();
    await row(page, 402).getByText(t.decided.approved).waitFor();
    assert.equal(await result(page), `${t.outcome.saved} 1 · ${t.outcome.recorded} 1 · ${t.outcome.skipped} 2`);

    // Another administrator (same or opposite decision), a changed source: never a success of this request.
    for (const [change, text] of [[{ status: 'approved', decisionId: 77, decidedByMe: false }, t.decidedByOther], [{ status: 'rejected', decisionId: 77, decidedByMe: false }, t.decidedByOther],
      [{ status: 'rejected', decisionId: 77, decidedByMe: true }, t.lostChanged], [{ status: 'approved', decisionId: 77, decidedByMe: true, sourceHash: 'c'.repeat(64) }, t.lostChanged]]) {
      await begin({ 402: 'never' });
      await page.evaluate((change) => Object.assign(window.srv.records.find((r) => r.attendanceRecordId === 402), change), change); await again();
      await row(page, 402).getByText(text).waitFor(); assert.equal(await result(page), `${t.outcome.saved} 1 · ${t.outcome.review} 1 · ${t.outcome.skipped} 2`);
    }

    // Still undecided a minute later: may be chosen again, but nobody claims that it was not saved.
    await begin({ 402: 'late' });
    await page.evaluate(() => { window.ahead = 50_000; }); await again(); await locked();
    await page.evaluate(() => { window.ahead = 61_000; }); await again();
    await checkbox(page, 402).waitFor(); assert.equal(await page.locator('[data-extra-work-reopened]').innerText(), t.reopened(1));
    assert.equal(await result(page), `${t.outcome.saved} 1 · ${t.outcome.unknown} 1 · ${t.outcome.skipped} 2`);
    await shot(page, `reopened-${lang}-320`); assert.deepEqual(await fits(page), { page: true, wide: [] });
    // It is saved only now, after that read: the new decision is refused, and the first one is shown.
    await page.evaluate(() => window.srv.late()); await decide(page, 402, 'rejected', lang); await row(page, 402).getByText(t.changed).waitFor();
    await row(page, 402).getByText(t.decided.approved).waitFor();
    assert.equal(await result(page), `${t.outcome.review} 1`); assert.equal((await counts(page)).posts, 3);
  } finally { await fixture.close(); }
});

test('payroll: stop, a month change and another account end the series; the contract of each day is shown', options, async () => {
  const fixture = await maintenanceFixture(PAYROLL, payrollStubs, { css }); const { page } = fixture; const t = extraWorkDialogText.ko;
  const release = () => page.evaluate(() => window.srv.held.shift()());
  const begin = async () => {
    const data = records(4, 'Sơn', 4);
    Object.assign(data[3], { scheduleStartTime: '17:00', scheduleEndTime: '23:00', candidateMinutes: 105, beforeScheduleMinutes: 20, afterScheduleMinutes: 105 });
    await start(page, { data, hold: true });
    await openBanner(page, 'ko', /^Sơn/);
    await dialog(page).getByRole('checkbox', { name: t.selectAll }).check();
    await button(page, t.approveSelected).click();
    await button(page, t.confirmRun.approved).click();
    await page.waitForFunction(() => window.srv.held.length === 1);
  };
  try {
    await begin();
    assert.ok((await page.locator('[data-extra-work-summary]').innerText()).includes(t.contractVaries));
    assert.ok((await detail(page, 403)).includes(`${t.contractRow} 17:00–23:00`) && (await detail(page, 400)).includes(`${t.contractRow} 18:00–00:00`));
    assert.ok((await detail(page, 403)).includes(`${t.beforeExcluded} 20분`));
    await page.keyboard.press('Escape');
    assert.equal(await dialog(page).count(), 1, 'stays open while a decision is on its way');
    await button(page, t.stop).click();
    await release();
    assert.equal(await result(page), `${t.outcome.saved} 1 · ${t.outcome.skipped} 3`);
    assert.equal((await counts(page)).posts, 1);

    await begin();
    await page.evaluate(() => { window.qa.query = 'month=2026-11'; window.qa.setQuery(window.qa.query); });
    await dialog(page).waitFor({ state: 'detached' });
    await release();
    await page.waitForTimeout(100);
    assert.equal((await counts(page)).posts, 1, 'nothing more after the month changed');

    await begin();
    await page.evaluate(() => { localStorage.setItem('baba_user', JSON.stringify({ id: 2, role: 'owner' })); window.dispatchEvent(new Event('baba_user_updated')); });
    await dialog(page).waitFor({ state: 'detached' });
    await release();
    await page.waitForTimeout(100);
    assert.equal((await counts(page)).posts, 1, 'nothing more for another account');
  } finally { await fixture.close(); }
});

const notification = (record, id) => ({ id, typeCode: 'payroll.extra_work_review', domain: 'payroll', severity: 'warning', status: 'open', titleKo: '추가근무 검토', titleVi: 'Duyệt làm thêm giờ',
  bodyKo: `${record.name} · ${record.businessDate} · 45분\n추가근무를 승인하거나 거절해 주세요.`, bodyVi: `${record.name} · ${record.businessDate} · 45 phút\nVui lòng duyệt hoặc từ chối giờ làm thêm.`,
  firstObservedAt: '2026-12-22T20:17:00Z', lastObservedAt: '2026-12-22T20:17:00Z', resolvedAt: null, readAt: null, subjectType: 'attendance_record', subjectId: String(record.attendanceRecordId), href: '/admin/payroll?month=2026-12' });

test('notification center: employees of the open notifications only, the same window, one list and badge read', options, async () => {
  const fixture = await maintenanceFixture(CENTER, centerStubs, { css }); const { page } = fixture;
  try {
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const t = extraWorkDialogText[lang];
      const data = team();
      // One of Sơn's records has no notification for this account: it must not be offered here.
      const items = data.filter((r) => r.attendanceRecordId !== 400).map((r, i) => notification(r, 1000 - i));
      await start(page, { lang, width, path: '/notifications', data, items });
      const list = page.locator('[data-extra-work-employees]');
      await list.waitFor();
      assert.equal(await page.locator('[data-notification-id]').count(), 1, 'one card for the month');
      assert.deepEqual((await list.getByRole('button').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('aria-label')))).sort(),
        [`Linh H · ${t.pending} 1`, `${LONG} · ${t.pending} 1`, `Sơn · ${t.pending} 24`, `Thành · ${t.pending} 2 · ${t.stale} 1`].sort());
      const rows = await list.getByRole('button').evaluateAll((nodes) => nodes.map((n) => [n.getBoundingClientRect().height >= 44, Math.abs(n.getBoundingClientRect().width - n.closest('ul').getBoundingClientRect().width) < 1]));
      assert.ok(rows.flat().every(Boolean), 'the same full-width rows');
      assert.deepEqual(await fits(page), { page: true, wide: [] });
      await shot(page, `after-center-${lang}-${width}`);
      const before = await counts(page);
      assert.equal(before.reads, 1, 'one read for all notifications');
      await list.getByRole('button', { name: /^Sơn/ }).click();
      await row(page, 424).waitFor();
      assert.equal(await row(page, 400).count(), 0);
      assert.deepEqual(await fits(page), { page: true, wide: [] });
      await shot(page, `after-center-window-${lang}-${width}`);
      await dialog(page).getByRole('checkbox', { name: t.selectAll }).check();
      await button(page, t.approveSelected).click();
      await button(page, t.confirmRun.approved).click();
      assert.equal(await result(page), `${t.outcome.saved} 24`);
      assert.deepEqual(await counts(page), { ...before, posts: 24 }, 'no list or badge read per record');
      await dialog(page).getByRole('button', { name: t.close }).last().click();
      await page.waitForFunction((n) => window.srv.log.filter((r) => r.url.startsWith('/api/notifications?')).length === n, before.list + 1);
      await page.waitForFunction(() => !document.querySelector('[data-extra-work-employees]').textContent.includes('Sơn'));
      assert.deepEqual(await counts(page), { ...before, posts: 24, list: before.list + 1, summary: before.summary + 1 });
      assert.equal(await list.getByRole('button').count(), 3);
    }
  } finally { await fixture.close(); }
});

test('notification center: a changed record and a failed read stay open; the window survives a list refresh', options, async () => {
  const fixture = await maintenanceFixture(CENTER, centerStubs, { css }); const { page } = fixture; const t = extraWorkDialogText.ko;
  try {
    const data = records(4, 'Sơn', 2);
    const items = data.map((r, i) => notification(r, 1000 - i));
    await start(page, { path: '/notifications', data, items });
    await page.locator('[data-extra-work-employees] button').click();
    await page.evaluate(() => { window.srv.script[401] = 'changed'; });
    await decide(page, 401, 'rejected');
    assert.equal(await result(page), `${t.outcome.review} 1`);
    // Resolved elsewhere meanwhile: the window and its result are still there, but nothing can be sent.
    const refresh = () => page.evaluate(() => document.querySelector('[data-refresh]').click());
    await page.evaluate(() => { window.saved = window.srv.items; window.srv.items = []; });
    await refresh();
    await page.locator('[data-notification-id]').waitFor({ state: 'detached' });
    assert.equal(await dialog(page).count(), 1);
    assert.ok((await row(page, 401).innerText()).includes(t.ended));
    assert.equal(await dialog(page).getByRole('checkbox').count(), 0);
    // The same notification is on the list again (a failed or partial read before).
    await page.evaluate(() => { window.srv.items = window.saved; });
    await refresh();
    await decide(page, 401, 'rejected');
    await row(page, 401).getByText(t.decided.rejected).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('[data-extra-work-employees]').getByText(`${t.pending} 1`).waitFor();

    await start(page, { path: '/notifications', data, items, readFails: 1 });
    await page.getByText(t.loadFailed).waitFor();
    assert.equal(await page.locator('[data-extra-work-employees]').count(), 0);
    assert.ok((await page.locator('[data-extra-work-review]').innerText()).includes('Sơn · 26-12-02'), 'the stored text stays readable');
    await page.getByRole('button', { name: t.retry, exact: true }).click();
    await page.locator('[data-extra-work-employees]').waitFor();
  } finally { await fixture.close(); }
});

test('payroll: a record that moved to another employee or month, or was not asked for, is neither shown nor sent', options, async () => {
  const fixture = await maintenanceFixture(PAYROLL, payrollStubs, { css }); const { page } = fixture; const t = extraWorkDialogText.ko;
  const move = (id, change) => page.evaluate(([id, change]) => Object.assign(window.srv.records.find((r) => r.attendanceRecordId === id), change), [id, change]);
  const shown = () => page.locator('[data-extra-work-row]').evaluateAll((nodes) => nodes.map((n) => Number(n.dataset.extraWorkRow)));
  try {
    await start(page, { data: [...records(4, 'Sơn', 4), ...records(5, 'Nhon', 1)] });
    const banner = page.locator('[data-work-banner="pending"]').filter({ hasText: '추가근무 확인 필요' });
    await banner.locator('.toggle').click();
    // Between the month read and the window: one record is another employee's, one is in another month; the answer also holds a record nobody asked for.
    await move(403, { userId: 5, name: 'Nhon' }); await move(402, { month: '2026-11' });
    await page.evaluate(() => { window.srv.extra = 500; });
    await banner.getByRole('button', { name: /^Sơn/ }).click();
    await row(page, 401).waitFor();
    assert.deepEqual(await shown(), [401, 400]);
    assert.ok(!(await dialog(page).innerText()).includes('Nhon'));
    await dialog(page).getByText(t.unread(2)).waitFor();
    // While it is open: the next read says 400 is another employee's. Its row keeps the old values and takes no decision.
    await page.evaluate(() => { window.srv.script[401] = 'changed'; });
    await move(400, { userId: 5, name: 'Nhon', candidateMinutes: 99 });
    await decide(page, 401, 'approved');
    await row(page, 400).getByText(t.gone).waitFor();
    assert.ok((await row(page, 400).innerText()).includes('+45분'));
    assert.equal(await checkbox(page, 400).count(), 0);
    await dialog(page).getByRole('checkbox', { name: t.selectAll }).check();
    await button(page, t.approveSelected).click();
    await button(page, t.confirmRun.approved).click();
    await row(page, 401).getByText(t.decided.approved).waitFor();
    assert.deepEqual((await log(page, API, 'POST')).map(({ body }) => body.attendanceRecordId), [401, 401]);
    // The month is read again on closing, so the banner no longer counts the moved records for this employee.
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.srv.log.filter((r) => r.url.includes('/overview')).length === 2);
  } finally { await fixture.close(); }
});

test('notification center: a new notification about a decided record is new work, never hidden or decided as the old one', options, async () => {
  const fixture = await maintenanceFixture(CENTER, centerStubs, { css }); const { page } = fixture; const t = extraWorkDialogText.ko;
  // The attendance changes after the decision: the server opens another notification for the same record.
  const recur = () => page.evaluate((item) => {
    const record = window.srv.records.find((r) => r.attendanceRecordId === 401);
    Object.assign(record, { status: 'stale', sourceHash: 'c'.repeat(64), candidateMinutes: 50 });
    window.srv.items = [item, ...window.srv.items];
  }, notification(records(4, 'Sơn', 2)[1], 2000));
  const begin = async () => {
    const data = records(4, 'Sơn', 2);
    await start(page, { path: '/notifications', data, items: data.map((r, i) => notification(r, 1000 - i)) });
    await page.locator('[data-extra-work-employees] button').click();
    await decide(page, 401, 'approved');
    await row(page, 401).getByText(t.decided.approved).waitFor();
    await recur();
  };
  const reopened = async () => {
    await page.locator('[data-extra-work-employees]').getByText(`${t.pending} 1 · ${t.stale} 1`).waitFor();
    await page.locator('[data-extra-work-employees] button:enabled').click();
    assert.ok((await row(page, 401).innerText()).includes('+50분'), 'the current values, not those of the first decision');
    await decide(page, 401, 'rejected');
    await row(page, 401).getByText(t.decided.rejected).waitFor();
    const last = (await log(page, API, 'POST')).at(-1).body;
    assert.deepEqual([last.attendanceRecordId, last.sourceHash, last.expected.decisionId], [401, 'c'.repeat(64), 900]);
  };
  try {
    // It arrives with the list read on closing.
    await begin();
    await page.keyboard.press('Escape');
    await reopened();

    // It arrives while the window is open, and the window reads the record again.
    await begin();
    await page.evaluate(() => document.querySelector('[data-refresh]').click());
    await page.locator('[data-notification-id="2000"]').waitFor();
    await page.evaluate(() => { window.srv.script[400] = 'changed'; });
    await decide(page, 400, 'approved');
    await row(page, 401).getByText(t.ended).waitFor();
    assert.equal(await checkbox(page, 401).count(), 0);
    await page.keyboard.press('Escape');
    await reopened();
  } finally { await fixture.close(); }
});

test('notification center: ended notifications and a lost permission stop a running series', options, async () => {
  const fixture = await maintenanceFixture(CENTER, centerStubs, { css }); const { page } = fixture; const t = extraWorkDialogText.ko;
  const begin = async () => {
    const data = records(4, 'Sơn', 4);
    await start(page, { path: '/notifications', data, items: data.map((r, i) => notification(r, 1000 - i)), hold: true });
    await page.locator('[data-extra-work-employees] button').click();
    await dialog(page).getByRole('checkbox', { name: t.selectAll }).check();
    await button(page, t.approveSelected).click();
    await button(page, t.confirmRun.approved).click();
    await page.waitForFunction(() => window.srv.held.length === 1);
  };
  const refresh = () => page.evaluate(() => document.querySelector('[data-refresh]').click());
  const release = () => page.evaluate(() => { window.srv.hold = false; window.srv.held.shift()(); });
  try {
    // Order: 403, 402, 401, 400. The notifications of 402 and 401 end while 403 is on its way.
    await begin();
    await page.evaluate(() => { window.srv.items = window.srv.items.filter((item) => !['401', '402'].includes(item.subjectId)); });
    await refresh();
    await page.waitForFunction(() => document.querySelector('[data-notification-detail]').textContent.includes('2건'));
    await release();
    assert.equal(await result(page), `${t.outcome.saved} 2 · ${t.outcome.skipped} 2`);
    assert.deepEqual((await log(page, API, 'POST')).map(({ body }) => body.attendanceRecordId), [403, 400]);
    assert.ok((await row(page, 402).innerText()).includes(t.ended));

    await begin();
    await page.evaluate(() => { window.srv.denied = true; });
    await refresh();
    await dialog(page).waitFor({ state: 'detached' });
    await release();
    await page.waitForTimeout(100);
    assert.equal((await counts(page)).posts, 1, 'nothing more without permission');
  } finally { await fixture.close(); }
});
