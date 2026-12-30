// BABA-NOTIFICATION-10D: the real notification center page with its attendance decisions in a browser.
// 10E-UI: the same panel, now in the window a card opens; nothing is read before that. Captures: a new folder per run.
// Deferred fake transport only (no server, no database). Needs PLAYWRIGHT_MODULE_PATH.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { attendanceReviewText, notificationDetailText } from '../lib/text/notifications.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const API = '/api/attendance/admin';
const stubs = {
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,maxWidth:720,margin:"0 auto",fontFamily:"sans-serif"}},children);',
  '@/components/notifications/PushDeviceSettings': 'module.exports=()=>null;',
  '@/components/notifications/NotificationRefreshButton': 'exports.NotificationRefreshButton=props=>require("react").createElement("button",props,"R");',
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.invalidateMonthlyAttendanceSummary=month=>{(window.qa.invalidated??=[]).push(month);};',
};
const EARLY = 'attendance.early_leave_review', MISSING = 'attendance.missing_checkout';
const card = (id, typeCode, subjectId, extra = {}) => ({ id, typeCode, domain: 'attendance', severity: 'warning',
  ...(typeCode === EARLY
    ? { titleKo: '조퇴 검토', titleVi: 'Xem xét về sớm', bodyKo: 'Nguyễn Thị Thanh Hằng · 2026-12-21 · 60분\n조퇴 기록을 검토해 주세요.', bodyVi: 'Nguyễn Thị Thanh Hằng · 2026-12-21 · 60 phút\nVui lòng xem xét lượt về sớm.' }
    : { titleKo: '미퇴근', titleVi: 'Chưa chấm công ra', bodyKo: 'Khoi · 2026-12-21\n퇴근 기록을 확인해 주세요.', bodyVi: 'Khoi · 2026-12-21\nVui lòng kiểm tra giờ ra.' }),
  subjectType: 'attendance_record', subjectId: String(subjectId), href: '/admin/payroll/attendance/8?month=2026-12&date=2026-12-21',
  status: 'open', ...(typeCode === EARLY ? { current: { kind: 'early_leave', minutes: 90 } } : null), firstObservedAt: '2026-12-21T18:30:00Z', lastObservedAt: '2026-12-21T18:30:00Z', resolvedAt: null, readAt: null, ...extra });
const early = (id, extra = {}) => ({ id, user_id: 8, work_date: '2026-12-21', rawEarlyLeaveMinutes: 120, effectiveEarlyLeaveMinutes: 60,
  actualCheckOutAt: '2026-12-21T16:00:00Z', storeAverageCheckOutAt: '2026-12-21T17:05:00Z', storeCheckOutCount: 8, storeOpenCount: 1, sourceVersion: '2026-12-21T16:00:00.123456+00:00', user: { id: 8 }, ...extra });
const missing = (id, extra = {}) => ({ id, user_id: 9, work_date: '2026-12-21', check_in_at: '2026-12-21T09:02:00Z', auto_close_at: '2026-12-21T16:30:00Z', updated_at: '2026-12-21T09:02:00.654321+00:00', user: { id: 9 }, ...extra });

/** Opens the window of card `show` (first by default); `reviews` answers the read this starts. */
async function open(page, { lang = 'ko', width = 390, items, reviews, show = items[0]?.id }) {
  await page.setViewportSize({ width, height: 800 });
  await page.reload();
  await page.evaluate(lang => {
    localStorage.setItem('baba_user', JSON.stringify({ id: 1, role: 'owner' }));
    window.qa.lang = lang; window.qa.pathname = '/notifications';
    window.fetch = window.qa.fetch;
    window.mount();
  }, lang);
  await list(page, items);
  if (show) await openCard(page, show, reviews);
}
async function openCard(page, id, reviews) {
  await page.locator(`[data-notification-id="${id}"] button`).click();
  await dialog(page).waitFor();
  if (reviews) await reply(page, API, { ok: true, ...reviews });
}
const dialog = page => page.locator('[data-notification-detail-dialog]');
const close = async page => { await dialog(page).locator('header button').click(); await dialog(page).waitFor({ state: 'detached' }); };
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
const panel = page => dialog(page).locator('[data-attendance-review]');

test('cards in KO/VI at 320, 390 and 1280 px: contents, equal buttons, no overflow, one read per opened window', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture;
  try {
    mkdirSync('.local', { recursive: true });
    const shots = mkdtempSync('.local/notification-10d-');
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const t = attendanceReviewText[lang];
      const reviews = { earlyLeaveReviewRecords: [early(11), early(12, { storeOpenCount: 0 })], unresolvedOpenRecords: [missing(13)] };
      await open(page, { lang, width, items: [card(1, EARLY, 11), card(2, EARLY, 12), card(3, MISSING, 13), card(4, EARLY, 14, { status: 'resolved' })], show: null });
      await page.locator('[data-notification-id="4"]').waitFor();
      assert.equal(await page.locator('li [data-attendance-review]').count(), 0, 'no decision outside the window');
      assert.equal(await reads(page, API), 0, 'nothing is read before a click');
      await openCard(page, 1, reviews);
      await panel(page).getByRole('button').first().waitFor();
      const text = await panel(page).innerText();
      for (const part of [t.staffCheckOut, '23:00', t.averageCheckOut, '00:05', t.averagePending(1), t.useRaw, t.deduct(120), t.useEffective, t.deduct(60)]) {
        assert.ok(text.includes(part), `${lang} ${part}: ${text}`);
      }
      // The existing decision alone resolves it: no confirmation buttons, and no assumed standard check-out time.
      const { complete, keep } = notificationDetailText[lang];
      for (const name of [complete, keep]) assert.equal(await dialog(page).getByRole('button', { name, exact: true }).count(), 0);
      assert.doesNotMatch(await dialog(page).innerText(), /기준|quy định/i);
      assert.equal(await page.locator('[data-notification-id="1"] [data-notification-title]').innerText(),
        lang === 'ko' ? '근태 - 조퇴 판정 검토' : 'Chấm công - Xét duyệt về sớm');
      assert.equal(await page.locator('[data-notification-id="1"] [data-notification-detail]').innerText(),
        lang === 'ko' ? 'Nguyễn Thị Thanh Hằng · 12/21 · 조퇴 1시간 30분' : 'Nguyễn Thị Thanh Hằng · 21/12 · Về sớm 1 giờ 30 phút');
      const [left, right] = await panel(page).getByRole('button').evaluateAll(nodes => nodes.map(n => ({ box: n.getBoundingClientRect().toJSON(), css: n.style.cssText })));
      await page.screenshot({ path: `${shots}/${lang}-${width}-early.png` });
      assert.equal(left.css, right.css);
      for (const key of ['width', 'height', 'top']) assert.ok(Math.abs(left.box[key] - right.box[key]) < 0.5, `${lang} ${width} ${key}`);
      assert.ok(left.box.height >= 44);
      await close(page); await openCard(page, 2, reviews);
      await panel(page).getByRole('button').first().waitFor();
      assert.equal(await panel(page).locator('[data-average-pending]').count(), 0);
      await close(page); await openCard(page, 3, reviews);
      await panel(page).getByRole('button').waitFor();
      const gone = await panel(page).innerText();
      for (const name of [complete, keep]) assert.equal(await dialog(page).getByRole('button', { name, exact: true }).count(), 0);
      for (const part of [t.checkIn, '16:02', t.checkOutRecord, t.notRecorded, t.plannedCheckOut, '23:30', t.correctCheckOut]) assert.ok(gone.includes(part), part);
      assert.equal(await page.locator('[data-notification-id="4"] button').count(), 1, 'a resolved card has only the open arrow');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${lang} ${width} overflow`);
      assert.equal(await reads(page, API), 3);
      await page.screenshot({ path: `${shots}/${lang}-${width}-missing.png` });
    }
    // Without an unresolved attendance card nothing extra is read.
    await open(page, { items: [card(4, EARLY, 14, { status: 'resolved' }), card(5, 'attendance.leave_request_pending', 15)], show: null });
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
    await panel(page).getByRole('button', { name: t.useEffective }).evaluate(node => { node.click(); node.click(); });
    assert.deepEqual(await posted(page), [{ action: 'resolve_early_leave', attendance_id: 11, selection: 'use_effective', lang: 'ko',
      expected: { version: '2026-12-21T16:00:00.123456+00:00', userId: 8, workDate: '2026-12-21', checkOutAt: '2026-12-21T16:00:00Z', rawMinutes: 120, effectiveMinutes: 60,
        storeAverageCheckOutAt: '2026-12-21T17:05:00Z', storeCheckOutCount: 8, storeOpenCount: 1 } }]);
    assert.equal(await panel(page).getByRole('button', { name: t.useRaw }).isDisabled(), true);
    // The window cannot be left while the answer is on its way.
    assert.equal(await dialog(page).locator('header button').isDisabled(), true);
    await page.keyboard.press('Escape');
    assert.equal(await dialog(page).count(), 1);
    assert.equal(await page.getByText(t.saved).count(), 0, 'no success before the answer');
    await reply(page, API, { ok: true, record: {} }, { method: 'POST' });
    await page.getByText(t.saved).waitFor();
    assert.equal(await panel(page).getByRole('button').count(), 0);
    await summary(page, 1); await list(page, [items[1]]);
    assert.equal(await reads(page, API), 1, 'nothing else is in this window, so nothing is read again');
    await page.locator('[data-notification-id="1"]').waitFor({ state: 'detached' });
    await close(page); await openCard(page, 3, { earlyLeaveReviewRecords: [], unresolvedOpenRecords: [missing(13)] });
    assert.deepEqual(await page.evaluate(() => window.qa.invalidated), ['2026-12']);

    // Missing check-out: nothing is sent when the confirmation is cancelled.
    let answer = false; const asked = [];
    page.on('dialog', box => { asked.push(box.message()); return answer ? box.accept() : box.dismiss(); });
    await panel(page).getByRole('button').click();
    assert.deepEqual([asked, (await posted(page)).length], [[t.confirmCheckOut('23:30')], 1]);
    answer = true;
    await panel(page).getByRole('button').click();
    assert.deepEqual((await posted(page))[1], { action: 'auto_close_missing_checkout', attendance_id: 13, user_id: 9, work_date: '2026-12-21', lang: 'ko',
      expected: { version: '2026-12-21T09:02:00.654321+00:00', userId: 9, workDate: '2026-12-21', checkInAt: '2026-12-21T09:02:00Z', checkOutAt: '2026-12-21T16:30:00Z' } });
    // Changed meanwhile: the server's message, the new time, and the card stays unresolved.
    await reply(page, API, { ok: false, code: 'REVIEW_CHANGED', message: '변경됨' }, { method: 'POST', status: 409 });
    await reply(page, API, { ok: true, earlyLeaveReviewRecords: [], unresolvedOpenRecords: [missing(13, { auto_close_at: '2026-12-21T16:00:00Z' })] });
    await panel(page).getByText('변경됨').waitFor();
    assert.ok((await panel(page).innerText()).includes('23:00'));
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
      await panel(page).getByRole('button', { name: t.useRaw }).click();
      await reply(page, API, body, { method: 'POST', ...answer });
      // The change was in fact saved: the current state shows nothing left to do, still without a success text.
      await reply(page, API, nothing);
      await panel(page).getByText(t.unknown).waitFor();
      await panel(page).getByRole('button').first().waitFor({ state: 'detached' });
      assert.equal(await page.getByText(t.saved).count(), 0);
    }
    await open(page, { items, reviews });
    await panel(page).getByRole('button', { name: t.useRaw }).click();
    await reply(page, API, { ok: false, message: '권한이 없습니다.' }, { method: 'POST', status: 403 });
    await reply(page, API, { ok: true, ...reviews });
    await panel(page).getByText('권한이 없습니다.').waitFor();
    assert.equal(await panel(page).getByRole('button').count(), 2);

    await open(page, { items });
    await reply(page, API, { ok: false }, { status: 500 });
    await panel(page).getByText(t.loadFailed).waitFor();
    assert.equal((await panel(page).innerText()).includes('차감'), false, 'unknown values are never shown as 0');
    await panel(page).getByRole('button', { name: t.retry }).click();
    await reply(page, API, nothing);
    await panel(page).getByText(t.nothing).waitFor();
    assert.equal(await panel(page).getByRole('button').count(), 0);

    // The reference changed or could not be read: the latest card with a new choice, nothing reported as saved.
    for (const [status, code, shown] of [[409, 'REVIEW_CHANGED', '00:20'], [503, 'REVIEW_UNAVAILABLE', '00:05']]) {
      await open(page, { items, reviews });
      await panel(page).getByRole('button', { name: t.useEffective }).click();
      await reply(page, API, { ok: false, code, message: code }, { method: 'POST', status });
      await reply(page, API, { ok: true, unresolvedOpenRecords: [], earlyLeaveReviewRecords: [shown === '00:20'
        ? early(11, { storeAverageCheckOutAt: '2026-12-21T17:20:00Z', storeCheckOutCount: 9, storeOpenCount: 0 }) : early(11)] });
      await panel(page).getByText(code).waitFor();
      assert.ok((await panel(page).innerText()).includes(shown));
      assert.deepEqual([await panel(page).getByRole('button').count(), (await posted(page)).length], [2, 1], 'no automatic second decision');
    }
    // The current state cannot be read after a refusal: no buttons.
    await open(page, { items, reviews });
    await panel(page).getByRole('button', { name: t.useRaw }).click();
    await reply(page, API, { ok: false, code: 'REVIEW_CHANGED', message: 'x' }, { method: 'POST', status: 409 });
    await reply(page, API, { ok: false }, { status: 500 });
    await panel(page).getByText(t.loadFailed).waitFor();
    assert.equal(await panel(page).getByRole('button', { name: t.useRaw }).count(), 0);

    // Manual refresh after a failed read: one new read, not one more from the list refresh it starts.
    await open(page, { items });
    await reply(page, API, { ok: false }, { status: 500 });
    await panel(page).getByText(t.loadFailed).waitFor();
    await page.getByRole('button', { name: '새로고침', includeHidden: true }).evaluate(node => node.click());
    for (let i = await reads(page, '/api/notifications/summary'); i > 0; i -= 1) await summary(page, 1);
    await list(page, items);
    await reply(page, API, { ok: true, ...reviews });
    await panel(page).getByRole('button', { name: t.useRaw }).waitFor();
    assert.equal(await reads(page, API), 2);

    // An answer for the previous user is dropped.
    await open(page, { items });
    await page.waitForFunction(() => window.qa.requests.some(r => r.url.includes('/api/attendance/admin')));
    await page.evaluate(() => { localStorage.setItem('baba_user', JSON.stringify({ id: 2, role: 'staff' })); });
    await reply(page, API, { ok: true, ...reviews });
    await page.waitForTimeout(100);
    assert.equal(await panel(page).getByRole('button', { name: t.useRaw }).count(), 0);
  } finally { await fixture.close(); }
});

// Single center: one list at every address, the keeping / holiday cards, and a whole card as the target.
const hubItem = (id, typeCode, ko, vi, href, extra = {}) => ({ id, typeCode, domain: 'system', severity: 'normal',
  titleKo: ko[0], bodyKo: ko[1], titleVi: vi[0], bodyVi: vi[1], subjectType: 'x', subjectId: String(id), href, status: 'open',
  firstObservedAt: '2026-12-28T01:00:00Z', lastObservedAt: '2026-12-28T01:00:00Z', resolvedAt: null, readAt: null, ...extra });
const keepingItem = (id, name, date, extra) => hubItem(id, 'bar.keeping_expiry',
  ['BAR 키핑 만료 확인', `${name} · ${date}\n키핑 만료일을 확인해 주세요.`], ['Kiểm tra hạn lưu giữ tại BAR', `${name} · ${date}\nVui lòng kiểm tra hạn lưu giữ.`], `/bar/keeping/${id}`, extra);
const LONG_NAME = 'Glenfiddich 18 Years Small Batch Reserve Single Malt Scotch Whisky 700ml';
const hubItems = [
  keepingItem(1, LONG_NAME, '2026-12-27'), keepingItem(2, 'Macallan 12', '2026-12-28'), keepingItem(3, 'Hennessy VSOP', '2027-01-11'), keepingItem(4, 'Jameson', '-'),
  hubItem(5, 'system.holiday_unprepared', ['공휴일 미준비', '2027년 BABA 공휴일이 저장되지 않았습니다.\n점포설정에서 공휴일을 준비해 주세요.'],
    ['Chưa chuẩn bị ngày lễ', 'Chưa lưu ngày lễ BABA năm 2027.\nVui lòng chuẩn bị ngày lễ trong cài đặt cửa hàng.'], '/admin/settings/store?tab=holidays&year=2027', { severity: 'warning' }),
  hubItem(6, 'partner.supplier_registration_pending', ['거래처 등록대기', 'Công ty TNHH Thực phẩm An Liên · 거래처 등록을 확인해 주세요.'],
    ['Nhà cung cấp chờ đăng ký', 'Công ty TNHH Thực phẩm An Liên · Vui lòng kiểm tra đăng ký.'], '/admin/ledger/settings?tab=partners&view=pending'),
  hubItem(7, 'system.unknown', ['안내', '연결 화면 없음'], ['Thông báo', 'Không có màn hình'], null),
  keepingItem(8, 'Absolut', '2026-12-20', { status: 'resolved', resolvedAt: '2026-12-28T02:00:00Z' }),
];
async function openHub(page, { lang, width, query = '', next = null }) {
  await page.setViewportSize({ width, height: 800 });
  await page.reload();
  await page.clock.setFixedTime(new Date('2026-12-28T12:00:00+07:00'));
  await page.evaluate(([lang, query]) => {
    localStorage.setItem('baba_user', JSON.stringify({ id: 1, role: 'owner' }));
    Object.assign(window.qa, { lang, query, pathname: '/notifications', pushed: [] });
    window.qa.router.push = href => window.qa.pushed.push(href);
    window.fetch = window.qa.fetch;
    window.mount();
  }, [lang, query]);
  await reply(page, '/api/notifications?', { ok: true, available: true, items: hubItems, nextBeforeId: next });
  await page.locator('[data-notification-id]').first().waitFor();
}

test('single center in KO/VI at 320, 390 and 1280 px: the same list at both addresses, new types, no overflow, cards of 44 px or more', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture;
  try {
    mkdirSync('.local', { recursive: true });
    const shots = mkdtempSync('.local/notification-center-');
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const seen = [];
      for (const query of ['', 'view=work']) {
        await openHub(page, { lang, width, query });
        if (!query) await page.screenshot({ path: `${shots}/center-${lang}-${width}.png`, fullPage: true });
        assert.equal(await page.locator('nav button').count(), 3, 'all / open / resolved');
        assert.equal(await page.locator('nav a, [data-work-banner]').count(), 0);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        assert.ok((await page.locator('[data-notification-id]').evaluateAll(cards => cards.map(card => card.getBoundingClientRect().height))).every(height => height >= 44));
        assert.equal(await page.evaluate(() => window.qa.requests.filter(r => /work-summary|leave-pending-summary/.test(r.url)).length), 0);
        seen.push(await page.locator('ul').innerText());
      }
      assert.equal(seen[0], seen[1]);
      const detail = id => page.locator(`[data-notification-id="${id}"] [data-notification-detail]`).innerText();
      assert.equal(await detail(1), lang === 'ko' ? `${LONG_NAME} · 26-12-27 · 만료` : `${LONG_NAME} · 27/12/2026 · Đã hết hạn`);
      assert.match(await detail(2), lang === 'ko' ? /오늘 만료$/ : /Hết hạn hôm nay$/);
      assert.match(await detail(3), lang === 'ko' ? /14일 남음$/ : /còn 14 ngày$/);
      assert.match(await detail(4), lang === 'ko' ? /만료일 확인 필요$/ : /Cần kiểm tra hạn$/);
      assert.match(await detail(5), /2027/);
    }
  } finally { await fixture.close(); }
});

test('a touch anywhere on a card opens it once, also touched twice or on two cards; no link, no action; next page by its last id', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture;
  try {
    const pushed = count => page.waitForFunction(count => window.qa.pushed.length === count, count).then(() => page.evaluate(() => window.qa.pushed));
    const opened = () => reads(page, '/nothing').then(() => page.evaluate(() => window.qa.requests.filter(r => r.url.includes('/api/notifications/read')).length));
    const answer = () => reply(page, '/api/notifications/read', { ok: true }, { method: 'POST' });
    await openHub(page, { lang: 'ko', width: 320, next: 8 });
    const part = (id, name) => page.locator(`[data-notification-id="${id}"] [data-notification-${name}]`);
    await part(7, 'title').click();
    assert.equal(await opened(), 0);
    await part(1, 'detail').dblclick();
    await part(2, 'title').click();
    assert.equal(await opened(), 1, 'one at a time');
    await answer();
    assert.deepEqual(await pushed(1), ['/bar/keeping/1']);
    await part(3, 'status').click(); await answer();
    assert.equal((await pushed(2))[1], '/bar/keeping/3');
    await page.locator('[data-notification-id="5"] button').click(); await answer();
    assert.equal((await pushed(3))[2], '/admin/settings/store?tab=holidays&year=2027', 'the arrow opens it once too');
    assert.equal(await opened(), 3);
    await page.locator('ul + button').click();
    assert.match(await page.evaluate(() => window.qa.requests.filter(r => r.url.includes('/api/notifications?')).at(-1).url), /[?&]before=8(&|$)/);
    await reply(page, '/api/notifications?', { ok: true, available: true, items: [keepingItem(9, 'Next', '2026-12-28')], nextBeforeId: null });
    await page.locator('[data-notification-id="9"]').waitFor();
    assert.equal(await page.locator('[data-notification-id]').count(), 9);
  } finally { await fixture.close(); }
});
