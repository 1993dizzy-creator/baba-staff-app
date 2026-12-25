// BABA-NOTIFICATION-11-B1: one shared page spinner. Real pages and the real LoadingState in a browser,
// deferred fake transport only (no server, no database). Needs PLAYWRIGHT_MODULE_PATH.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { attendanceStubs, maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { commonText } from '../lib/text/common.ts';
import { salesText } from '../lib/text/sales.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const css = ['components/LoadingState.module.css', 'components/work-banner/WorkBanner.module.css'].map(file => readFileSync(file, 'utf8')).join('\n');
const classes = 'module.exports=new Proxy({}, { get: (_, key) => key === "__esModule" ? false : key });';
const shared = { './LoadingState.module.css': classes, '@/components/Container': 'module.exports=({children})=>children;', '@/components/SubNav': 'module.exports=()=>null;',
  '@/lib/supabase/auth': 'exports.getUser=()=>JSON.parse(localStorage.getItem("baba_user"));exports.isAdmin=(user=exports.getUser())=>["owner","master"].includes(user?.role);' };
const attendance = { ...attendanceStubs };
delete attendance['@/components/LoadingState'];
const attendancePage = 'app/(protected)/admin/payroll/attendance/page.tsx';
const attendanceDeps = { ...attendance, ...shared,
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/lib/common/business-time': 'exports.getBusinessDate=()=>"2026-12-24";exports.formatVietnamTime=()=>"-";',
  '@/components/attendance/AttendanceBonusProgressBadge': 'module.exports=()=>null;',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.useMonthlyAttendanceSummary=()=>new Map();exports.invalidateMonthlyAttendanceSummary=()=>{};',
};
const REVIEW = '/api/attendance/admin', USERS = '/api/attendance/users', RECORDS = '/api/attendance/records';
const missing = { ok: true, earlyLeaveReviewRecords: [], unresolvedOpenRecords: [{ id: 1, user_id: 7, work_date: '2026-11-22',
  check_in_at: '2026-11-22T09:05:00Z', auto_close_at: '2026-11-22T18:00:00Z', user: { id: 7, username: 'qa', name: 'QA Review', is_active: true } }] };
const staff = name => ({ ok: true, users: [{ id: 7, name, username: 'qa', role: 'staff', part: 'hall', is_active: true, levelInfo: { eligible: false } }] });

async function answer(page, path, data, status = 200) {
  await page.waitForFunction(path => window.qa.requests.some(r => !r.done && r.url.includes(path)), path);
  await page.evaluate(([path, data, status]) => {
    const r = window.qa.requests.find(r => !r.done && r.url.includes(path));
    r.done = true; r.resolve(Response.json(data, { status }));
  }, [path, data, status]);
}
async function month(page, name) { await answer(page, USERS, staff(name)); await answer(page, RECORDS, { ok: true, records: [] }); }
async function mount(page, { lang = 'ko', query = '', pathname = '/', role = 'owner' } = {}) {
  await page.reload();
  await page.evaluate(({ lang, query, pathname, role }) => {
    localStorage.setItem('baba_user', JSON.stringify({ id: 9, role, username: 'qa' }));
    Object.assign(window.qa, { lang, query, pathname }); window.qa.router.push = () => {};
    window.fetch = window.qa.fetch; window.mount();
  }, { lang, query, pathname, role });
}
const spinners = page => page.locator('[role=status] .spinner');
const banner = page => page.locator('[data-work-banner="pending"]');
const count = page => page.evaluate(() => window.qa.requests.length);
async function run(path, stubs, body) {
  const fixture = await maintenanceFixture(path, stubs, { css });
  try { await body(fixture.page); } finally { await fixture.close(); }
}

test('attendance: one spinner on entry, KO/VI at 320, 390 and 1280 px, month controls kept, reduced motion respected', options, () => run(attendancePage, attendanceDeps, async page => {
  for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await mount(page, { lang, query: 'month=2026-12' });
    await spinners(page).first().waitFor();
    assert.equal(await spinners(page).count(), 1, `${lang} ${width}`);
    assert.equal(await page.getByText(commonText[lang].loading, { exact: true }).count(), 1);
    assert.equal(await page.getByRole('button', { name: '›' }).isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.equal(await count(page), 3, 'the review read and the two month reads, as before');
  }
  assert.notEqual(await spinners(page).evaluate(n => getComputedStyle(n).animationName), 'none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await spinners(page).evaluate(n => getComputedStyle(n).animationName), 'none');
}));

test('attendance: either read may finish first; its data shows at once beside at most one spinner', options, () => run(attendancePage, attendanceDeps, async page => {
  await mount(page, { query: 'month=2026-12' });
  await answer(page, REVIEW, missing);
  await banner(page).waitFor();
  assert.equal(await spinners(page).count(), 1);
  await month(page, 'QA Staff');
  await page.getByText('QA Staff').waitFor();
  assert.equal(await spinners(page).count(), 0);

  await mount(page, { query: 'month=2026-12' });
  await month(page, 'QA Staff');
  await page.getByText('QA Staff').waitFor();
  assert.equal(await spinners(page).count(), 1, 'the review read is still running');
  await answer(page, REVIEW, missing);
  await banner(page).waitFor();
  assert.equal(await spinners(page).count(), 0);
  await banner(page).locator('button[aria-expanded=false]').click();
  assert.equal(await banner(page).getByText('QA Review').isVisible(), true);
}));

test('attendance: one failed read keeps the other data, its own error and its own retry', options, () => run(attendancePage, attendanceDeps, async page => {
  await mount(page, { query: 'month=2026-12' });
  await answer(page, REVIEW, { ok: false }, 500);
  await page.getByRole('alert').waitFor();
  assert.equal(await spinners(page).count(), 1);
  await month(page, 'QA Staff');
  await page.getByText('QA Staff').waitFor();
  assert.equal(await spinners(page).count(), 0);
  assert.equal(await page.getByRole('alert').count(), 1);
  await page.getByRole('button', { name: '다시 조회' }).click();
  await answer(page, REVIEW, missing);
  await banner(page).waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.equal(await count(page), 4, 'the retry reads only the failed part');

  await mount(page, { query: 'month=2026-12' });
  await answer(page, REVIEW, missing);
  await answer(page, USERS, { ok: false }, 500); await answer(page, RECORDS, { ok: true, records: [] });
  await page.getByRole('alert').waitFor();
  assert.equal(await banner(page).count(), 1);
  assert.equal(await spinners(page).count(), 0);
  await page.getByRole('button', { name: '다시 조회' }).click();
  await spinners(page).waitFor();
  await month(page, 'QA Staff');
  await page.getByText('QA Staff').waitFor();
  assert.equal(await count(page), 5);
}));

test('attendance: a late answer of the previous month never replaces the selected month; the banner stays', options, () => run(attendancePage, attendanceDeps, async page => {
  await mount(page, { query: 'month=2026-12' });
  await answer(page, REVIEW, missing);
  await banner(page).waitFor();
  await page.getByRole('button', { name: '‹' }).click();
  await page.waitForFunction(() => window.qa.requests.filter(r => r.url.includes('month=2026-11')).length === 2);
  await month(page, 'QA December');
  await page.waitForTimeout(50);
  assert.equal(await page.getByText('QA December').count(), 0);
  assert.equal(await spinners(page).count(), 1);
  await month(page, 'QA November');
  await page.getByText('QA November').waitFor();
  assert.equal(await banner(page).count(), 1);
  assert.equal(await spinners(page).count(), 0);
  assert.equal(await count(page), 5, 'a month move reads the month only');
}));

const salesDeps = { ...shared, '@/components/sales/PosInventoryWorkBanner': 'exports.PosInventoryWorkBanner=()=>require("react").createElement("p",{id:"work"});',
  '@/components/sales/PosBusinessDayClosePanel': 'module.exports=()=>null;', '@/components/sales/OpenOrdersPanel': 'module.exports=()=>null;' };
test('daily sales: one spinner instead of one per figure; date controls and work banner stay', options, () => run('app/(protected)/admin/sales/page.tsx', salesDeps, async page => {
  await mount(page, { query: 'businessDate=2026-12-24', pathname: '/admin/sales' });
  await spinners(page).waitFor();
  assert.equal(await page.getByText(commonText.ko.loading).count(), 1);
  assert.equal(await page.locator('input[type=date]').isVisible(), true);
  assert.equal(await page.locator('#work').count(), 1);
  await answer(page, '/api/admin/sales/today', { ok: false, error: 'QA failure' }, 500);
  await page.getByText('QA failure').waitFor();
  assert.equal(await spinners(page).count(), 0);
  assert.equal(await count(page), 1);
}));

test('monthly sales: one spinner on entry and month moves; a re-read of the shown month keeps the page', options, () => run('app/(protected)/admin/sales/monthly/page.tsx', salesDeps, async page => {
  const data = month => ({ ok: true, month, days: [], menuSales: { groups: [{ key: 'uncategorized', itemCount: 1 }],
    categories: [{ key: 'c1', name: 'QA Category', groupType: 'uncategorized', amount: 1 }],
    items: [{ groupType: 'uncategorized', categoryKey: 'c1', categoryName: 'QA Category', key: 'q', itemName: 'QA Item', quantity: 1, amount: 1, options: [] }] } });
  await mount(page, { query: 'month=2026-12', pathname: '/admin/sales/monthly' });
  await spinners(page).waitFor();
  assert.equal(await page.getByText(commonText.ko.loading).count(), 1);
  await answer(page, 'month=2026-12', data('2026-12'));
  await spinners(page).waitFor({ state: 'detached' });
  const sections = await page.locator('section').count();
  assert.ok(sections > 3);
  await page.getByRole('button', { name: salesText.ko.monthly.menuSales }).click();
  await page.getByRole('button', { name: new RegExp(`^${salesText.ko.monthly.uncategorized}`) }).first().click();
  await page.getByRole('button', { name: salesText.ko.monthly.assignToFood }).click();
  await answer(page, '/category-groups', { ok: true });
  await page.waitForFunction(() => window.qa.requests.length === 3);
  assert.equal(await spinners(page).count(), 0);
  assert.equal(await page.locator('section').count(), sections);
  await answer(page, 'month=2026-12', data('2026-12'));
  await page.getByRole('button', { name: salesText.ko.monthly.assignToFood }).waitFor();
  await page.locator('input[type=month]').fill('2026-11');
  await spinners(page).waitFor();
  assert.equal(await page.locator('section').count(), 1);
  await answer(page, 'month=2026-11', data('2026-11'));
  await spinners(page).waitFor({ state: 'detached' });
}));

test('card settlements: the page spinner ends in an error when the read fails', options, () => run('app/(protected)/admin/ledger/card-settlements/page.tsx', { ...shared,
  './card-settlements.module.css': classes, './CardDepositForm': 'module.exports=()=>null;', './CardFeeAnalysis': 'module.exports=()=>null;' }, async page => {
  await mount(page, { query: 'month=2026-12', pathname: '/admin/ledger/card-settlements' });
  await spinners(page).waitFor();
  assert.equal(await spinners(page).count(), 1);
  await answer(page, '/card-settlements', { code: 'QA' }, 500);
  await page.getByRole('alert').waitFor();
  assert.equal(await spinners(page).count(), 0);
}));
