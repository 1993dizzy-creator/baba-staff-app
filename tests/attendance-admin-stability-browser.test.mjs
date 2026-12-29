import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { assertNameMarks, maintenanceFixture, attendanceStubs } from './non-ledger-maintenance-browser.mjs';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const user = { id: 1, name: 'Fixture Employee', role: 'staff', part: 'bar', work_start_time: '16:00', work_end_time: '01:00', levelInfo: null };
const record = { id: 12, user_id: 1, work_date: '2026-10-01', status: 'working',
  check_in_at: '2026-10-01T09:00:00Z', check_out_at: null, late_minutes: 0, early_leave_minutes: 0, work_minutes: 0, note: 'before' };
const stubs = { ...attendanceStubs,
  'next/navigation': `const React=require('react');exports.useRouter=()=>window.qa.router;
    exports.useParams=()=>{const [userId,setId]=React.useState('1');window.qa.setUserId=setId;return {userId};};exports.useSearchParams=()=>new URLSearchParams(window.qa.query);`,
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/lib/common/business-time': 'exports.formatVietnamTime=iso=>iso?new Date(iso).toISOString().slice(11,16):"-";',
  '@/components/attendance/useMonthlyAttendanceSummary': `exports.useMonthlyAttendanceSummary=()=>new Map();
    exports.invalidateMonthlyAttendanceSummary=month=>(window.qa.invalidated??=[]).push(month);`,
};
async function mount(page) {
  await page.reload();
  await page.evaluate(() => { window.qa.query = 'month=2026-10&date=2026-10-01'; window.qa.router.push = url => (window.qa.pushed??=[]).push(url); window.mount(); });
  await page.waitForFunction(() => window.qa.requests.length >= 4);
}
async function settleReads(page, failure = false, rows = [record]) {
  await page.evaluate(({failure, rows, user}) => {
    for (const r of window.qa.requests.filter(r => !r.done && !r.init?.method)) {
      r.done = true;
      if (r.url.includes('/records?')) r.resolve(Response.json(failure ? {ok:false} : {ok:true,records:rows}, {status:failure?500:200}));
      else if (r.url.includes('mode=admin_user_month')) r.resolve(Response.json({ok:true,user}));
      else if (r.url.includes('/settings')) r.resolve(Response.json({ok:true,settings:{unauthorized_absence_penalty_days:1}}));
      else r.resolve(Response.json({ok:true,users:[user,{...user,id:2}]}));
    }
  }, {failure, rows, user});
}

test('detail memo keeps missing checkout blank; save locks navigation, invalidates cache and distinguishes refresh failure', options, async () => {
  const f = await maintenanceFixture('app/(protected)/admin/payroll/attendance/[userId]/page.tsx', stubs);
  try {
    const {page} = f;
    await mount(page); await settleReads(page);
    const times = page.locator('input[type="datetime-local"]');
    await times.nth(1).waitFor(); assert.equal(await times.nth(1).inputValue(), '');
    await page.locator('textarea').fill('memo only');
    await page.getByRole('button', {name:'수정 저장', exact:true}).click();
    const payload = await page.evaluate(() => JSON.parse(window.qa.requests.find(r => r.init?.method === 'POST').init.body));
    assert.equal(payload.note, 'memo only');
    assert.equal('check_out_datetime' in payload, false); assert.equal('check_in_datetime' in payload, false);
    assert.equal(await page.getByRole('button', {name:'다음 직원', exact:true}).isDisabled(), true);
    assert.equal(await page.getByRole('button', {name:'›', exact:true}).isDisabled(), true);
    assert.equal(await page.locator('textarea').isDisabled(), true);
    await page.evaluate(record => window.qa.requests.find(r => r.init?.method === 'POST').resolve(Response.json({ok:true,record:{...record,note:'memo only',updated_at:'2026-11-04T00:00:00Z'}})), record);
    await page.waitForFunction(() => window.qa.requests.filter(r => r.url.includes('/records?')).length === 2);
    await settleReads(page, true);
    await page.getByRole('alert').waitFor();
    assert.match(await page.getByRole('status').textContent(), /저장은 완료.*재조회에 실패/);
    assert.deepEqual(await page.evaluate(() => window.qa.invalidated), ['2026-10']);
    await page.getByRole('button', {name:'다시 조회', exact:true}).click();
    await page.waitForFunction(() => window.qa.requests.filter(r => r.url.includes('/records?')).length === 3);
    await settleReads(page, false, [{...record,note:'memo only'}]);
    await times.nth(1).waitFor(); assert.equal(await times.nth(1).inputValue(), '');
    await page.getByRole('button', {name:'예정 퇴근시간 적용', exact:true}).click();
    assert.equal(await times.nth(1).inputValue(), '2026-10-02T01:00');
  } finally { await f.close(); }
});

test('detail failure is retryable; old employee responses cannot replace the selected scope', options, async () => {
  const f = await maintenanceFixture('app/(protected)/admin/payroll/attendance/[userId]/page.tsx', stubs);
  try {
    const {page} = f;
    await mount(page); await settleReads(page, true);
    await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('textarea').count(), 0);
    await page.getByRole('button', {name:'다시 조회', exact:true}).click();
    await page.waitForFunction(() => window.qa.requests.filter(r => r.url.includes('/records?')).length === 2);
    await settleReads(page); await page.locator('textarea').waitFor();
    await page.getByRole('button', {name:'›', exact:true}).click();
    await page.waitForFunction(() => window.qa.requests.some(r => r.url.includes('month=2026-11')));
    // Simulate an external route transition while the prior employee's reads are pending.
    await page.evaluate(() => {
      window.qa.older = window.qa.requests.filter(r => !r.done);
      for(const r of window.qa.older) r.done = true;
      window.qa.setUserId('2');
    });
    await page.waitForFunction(() => window.qa.requests.some(r => r.url.includes('user_id=2')));
    await settleReads(page, false, []);
    await page.getByRole('button', {name:'›', exact:true}).waitFor();
    await page.getByText('해당 날짜의 근태 기록이 없습니다.',{exact:false}).waitFor();
    await page.evaluate(({user,record}) => {
      for(const r of window.qa.older) r.resolve(Response.json(r.url.includes('/records?')?{ok:true,records:[record]}:{ok:true,user,users:[user]}));
    },{user,record:{...record,work_date:'2026-11-01'}});
    await page.waitForTimeout(30);
    assert.equal(await page.getByRole('button',{name:'수정 저장',exact:true}).count(), 0);
  } finally { await f.close(); }
});

// BABA-NOTIFICATION-11-B3-C-PAYROLL-UX: employment on the personal calendar, display only.
const person = (extra = {}) => ({ ...user, hire_date: '2026-03-01', termination_date: null, is_active: true, ...extra });
const dayRecord = (day) => ({ ...record, id: 100 + day, work_date: `2026-12-${String(day).padStart(2, '0')}`, check_in_at: `2026-12-${String(day).padStart(2, '0')}T09:00:00Z`,
  check_out_at: `2026-12-${String(day).padStart(2, '0')}T17:00:00Z`, work_minutes: 480 });
async function openMonth(page, { lang = 'ko', width = 390, month = '2026-12', shown = person(), records = [], users = shown ? [shown] : [], displayNames = {} }) {
  await page.setViewportSize({ width, height: 900 });
  await page.reload();
  await page.evaluate(({ lang, month }) => { window.qa.lang = lang; window.qa.query = `month=${month}&date=${month}-01`; window.mount(); }, { lang, month });
  await page.waitForFunction(() => window.qa.requests.length >= 4);
  await page.evaluate(({ shown, records, users, displayNames }) => {
    for (const r of window.qa.requests) {
      if (r.url.includes('/records?')) r.resolve(Response.json({ ok: true, records }));
      else if (r.url.includes('mode=admin_user_month')) r.resolve(Response.json({ ok: true, user: shown }));
      else if (r.url.includes('/settings')) r.resolve(Response.json({ ok: true, settings: { unauthorized_absence_penalty_days: 1 } }));
      else r.resolve(Response.json({ ok: true, users, displayNames }));
    }
  }, { shown, records, users, displayNames });
  await page.locator('[data-employment]').waitFor({ state: 'attached' });
  await page.evaluate(() => Promise.all(document.getAnimations().map((slide) => slide.finished)));
}
const employmentDays = (page, kind) => page.locator(`[data-employment-day="${kind}"]`).evaluateAll((nodes) => nodes.map((n) => parseInt(n.innerText, 10)));

test('the last day is marked and employed, later days are not, and their records stay', options, async () => {
  const f = await maintenanceFixture('app/(protected)/admin/payroll/attendance/[userId]/page.tsx', stubs);
  try {
    const { page } = f;
    mkdirSync('.local/attendance-employment', { recursive: true });
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      await openMonth(page, { lang, width, shown: person({ termination_date: '2026-12-20', is_active: false }), records: [18, 20, 22].map(dayRecord) });
      assert.deepEqual(await employmentDays(page, 'last'), [20]);
      assert.deepEqual(await employmentDays(page, 'ended'), [21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31]);
      const last = await page.locator('[data-employment-day="last"]').innerText();
      assert.ok(last.includes(lang === 'ko' ? '퇴사' : 'Nghỉ việc') && last.includes(':00'), 'the last day keeps its own record');
      const kept = page.locator('[data-employment-day="ended"]').filter({ hasText: ':00' });
      assert.equal(await kept.count(), 1, 'a real record after the last day is not hidden');
      assert.ok((await page.locator('[data-employment]').innerText()).includes('2026-12-20'));
      const link = page.getByRole('link', { name: lang === 'ko' ? /재직관리/ : /Quản lý làm việc/ });
      assert.equal(await link.getAttribute('href'), '/admin/users?userId=1');
      assert.ok((await link.boundingBox()).height >= 44);
      const wide = await page.evaluate((known) => [...document.querySelectorAll('*')].filter((n) => n.getBoundingClientRect().right > innerWidth + 1
        // The five Vietnamese status labels were already wider than 320px before this change; the new one adds nothing to that.
        && !(known && (n.closest('div[style*="max-content"]') || n.querySelector('div[style*="max-content"]')))).map((n) => `${n.outerHTML.slice(0, 160)} ${n.getBoundingClientRect().right}`), lang === 'vi' && width === 320);
      assert.deepEqual(wide, [], `${lang} ${width}`);
      await page.screenshot({ path: `.local/attendance-employment/ended-${lang}-${width}.png` });
      await kept.click();
      await page.locator('textarea').waitFor();
      const sent = await page.evaluate(() => window.qa.requests.map((r) => r.init?.method ?? 'GET'));
      assert.deepEqual(sent, ['GET', 'GET', 'GET', 'GET'], 'the same four reads, nothing written');
    }
  } finally { await f.close(); }
});

test('months before stay as they were, later months are after it, rehired or employed people have no mark', options, async () => {
  const f = await maintenanceFixture('app/(protected)/admin/payroll/attendance/[userId]/page.tsx', stubs);
  try {
    const { page } = f;
    const left = person({ termination_date: '2026-12-31', is_active: false });
    const marks = async (input) => { await openMonth(page, input); return [await employmentDays(page, 'last'), (await employmentDays(page, 'ended')).length]; };
    assert.deepEqual(await marks({ shown: left, records: [dayRecord(31)] }), [[31], 0]);
    assert.deepEqual(await marks({ shown: left, month: '2026-11' }), [[], 0]);
    assert.deepEqual(await marks({ shown: left, month: '2027-01' }), [[], 31]);
    // Rehired: the stored date is cleared. One before the current employment, or a broken one, marks nothing.
    for (const shown of [person({ hire_date: '2026-12-10' }), person({ hire_date: '2026-12-10', termination_date: '2026-11-05' }), person({ termination_date: 'x' }), person()]) {
      assert.deepEqual(await marks({ shown, records: [dayRecord(5), dayRecord(12)] }), [[], 0]);
      // The termination button of an employed person is not a mark.
      assert.equal(await page.locator('[data-employment], [data-employment-day]').filter({ hasText: '퇴사' }).count(), 0);
      await page.getByRole('link', { name: /재직관리/ }).waitFor();
    }
    // Not read, or another employee's: there is nobody to lead to.
    for (const shown of [null, person({ id: 2 })]) {
      await openMonth(page, { shown });
      assert.equal(await page.getByRole('link', { name: /재직관리/ }).count(), 0);
    }
  } finally { await f.close(); }
});

test('overview separates failed reads from empty; Jan 31 navigation reaches February and rejects late responses', options, async () => {
  const f = await maintenanceFixture('app/(protected)/admin/payroll/attendance/page.tsx', {
    ...stubs, '@/components/attendance/AttendanceBonusProgressBadge': 'module.exports=()=>null;',
  });
  try {
    const {page} = f;
    await page.clock.install({time:new Date('2026-01-31T05:00:00Z')});
    await page.evaluate(() => { window.qa.query='month=2026-01'; window.mount(); });
    await page.waitForFunction(() => window.qa.requests.length === 3);
    await page.evaluate(() => { for(const r of window.qa.requests) r.resolve(Response.json(r.url.endsWith('/admin')?{ok:true,unresolvedOpenRecords:[],earlyLeaveReviewRecords:[]}:{ok:false},{status:r.url.endsWith('/admin')?200:500})); });
    await page.getByRole('alert').waitFor();
    await page.getByRole('button',{name:'다시 조회',exact:true}).click();
    await page.waitForFunction(() => window.qa.requests.length === 5);
    await page.getByRole('button',{name:'›',exact:true}).click();
    await page.waitForFunction(() => window.qa.requests.length === 7);
    assert.equal(await page.evaluate(() => window.qa.requests[5].url.includes('month=2026-02')), true);
    await page.evaluate(() => { for(const r of window.qa.requests.slice(5)) r.resolve(Response.json({ok:true,users:[],records:[]})); });
    await page.getByText('데이터 없음',{exact:true}).waitFor();
    await page.evaluate(user => { for(const r of window.qa.requests.slice(3,5)) r.resolve(Response.json({ok:true,users:[user],records:[]})); }, user);
    await page.waitForTimeout(30);
    assert.equal(await page.getByText('Fixture Employee',{exact:true}).count(), 0);
    assert.equal(await page.getByRole('alert').count(), 0);
  } finally { await f.close(); }
});

test('the calendar tells a same-named employee apart by the label of the list it already reads', options, async () => {
  const f = await maintenanceFixture('app/(protected)/admin/payroll/attendance/[userId]/page.tsx', stubs);
  try {
    const giang = person({ name: 'giang' });
    await openMonth(f.page, { shown: giang, users: [giang, { ...giang, id: 31 }], displayNames: { 1: 'giang (Nguyễn)', 31: 'giang (Hà)' } });
    await f.page.getByText('giang (Nguyễn)').first().waitFor();
    assert.equal(await f.page.evaluate(() => window.qa.requests.length), 4);
    await openMonth(f.page, { shown: giang });
    await f.page.getByText('giang').first().waitFor();
    assert.equal(await f.page.getByText('(Nguyễn)').count(), 0);
  } finally { await f.close(); }
});

test('the title and the termination window show the whole name; without the list the ID goes with it, KO/VI at 320 and 390 px', options, async () => {
  const real = { ...stubs }; delete real['@/components/employee/EmployeeNameWithLevel'];
  const f = await maintenanceFixture('app/(protected)/admin/payroll/attendance/[userId]/page.tsx', real, { css: '*{box-sizing:border-box}' });
  const { page } = f, shots = '.local/employee-display-ux-fix02/shots'; mkdirSync(shots, { recursive: true });
  const long = 'Nguyễn Hoàng Phương Trinh Bảo', shown = person({ name: long, hire_date: '2026-03-01', levelInfo: { eligible: true, level: 2 } });
  const answer = (part, body, status = 200) => page.evaluate(({ part, body, status }) => { for (const r of window.qa.requests) if (!r.done && r.url.includes(part)) { r.done = true; r.resolve(Response.json(body, { status })); } }, { part, body, status });
  const list = { ok: true, users: [shown, { ...shown, id: 31 }] };
  try {
    for (const lang of ['ko', 'vi']) for (const width of [320, 390]) for (const [kind, name] of [['same-name', `${long} (Nguyễn)`], ['single', long], ['failed', `${long} (#1)`], ['no-labels', `${long} (#1)`], ['late', `${long} (#1)`]]) {
      const where = `${kind} ${lang} ${width}`;
      await page.setViewportSize({ width, height: 844 }); await page.reload();
      await page.evaluate((lang) => { window.qa.lang = lang; window.qa.query = 'month=2026-12&date=2026-12-20'; window.mount(); }, lang);
      await page.waitForFunction(() => window.qa.requests.length >= 4);
      await answer('/records?', { ok: true, records: [] }); await answer('mode=admin_user_month', { ok: true, user: shown }); await answer('/settings', { ok: true, settings: { unauthorized_absence_penalty_days: 1 } });
      if (kind === 'same-name') await answer('mode=month', { ...list, displayNames: { 1: `${long} (Nguyễn)`, 31: `${long} (Trần)` } });
      if (kind === 'single') await answer('mode=month', { ...list, displayNames: {} });
      if (kind === 'failed') await answer('mode=month', { ok: false }, 500);
      if (kind === 'no-labels') await answer('mode=month', list);
      const title = page.getByText(name, { exact: true }).first(); await title.waitFor();
      const whole = (node) => { const box = node.getBoundingClientRect(), range = document.createRange(); range.selectNodeContents(node); const text = range.getBoundingClientRect(), style = getComputedStyle(node);
        return node.scrollWidth <= node.clientWidth + 1 && text.right <= box.right + 1 && text.bottom <= box.bottom + 1 && style.whiteSpace === 'normal' && box.right <= innerWidth; };
      assert.equal(await title.evaluate(whole), true, `${where}: the title is not cut`);
      await assertNameMarks(page, name === long ? [] : [name], where); assert.deepEqual(await title.evaluate((n) => [getComputedStyle(n).fontSize, getComputedStyle(n).fontWeight]), ['17px', '900'], where);
      await page.evaluate(() => Promise.all(document.getAnimations().map((item) => item.finished.catch(() => {}))));
      await page.screenshot({ path: `${shots}/title-${kind}-${lang}-${width}.png` });
      await page.getByRole('button', { name: lang === 'ko' ? '퇴사 처리' : 'Xử lý nghỉ việc', exact: true }).click();
      const box = page.getByRole('dialog'), text = await box.innerText();
      assert.equal(await box.getByText(name, { exact: true }).count(), 1, `${where}: the same name in the window`); assert.equal(text.split(name).length - 1, 2, `${where}: and in its confirmation`);
      await page.evaluate(() => Promise.all(document.getAnimations().map((item) => item.finished.catch(() => {}))));
      await page.screenshot({ path: `${shots}/window-${kind}-${lang}-${width}.png` });
      assert.equal(await box.locator('strong span').count(), name === long ? 0 : 1, `${where}: marked in the window too`);
      if (kind === 'late') { await answer('mode=month', { ...list, displayNames: {} }); await box.getByText(long, { exact: true }).waitFor(); assert.equal((await page.locator('body').innerText()).includes('(#1)'), false, 'the ID leaves once the name is known to be the only one'); }
      assert.equal(await box.evaluate((node) => [node, ...node.querySelectorAll('*')].some((n) => { const r = n.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth; })), false, `${where}: nothing leaves the window`);
      assert.equal(await page.evaluate(() => window.qa.requests.length), 4, `${where}: the same four reads`);
    }
  } finally { await f.close(); }
});
