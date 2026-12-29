import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { attendanceText } from '../lib/text/attendance.ts';
import { assertNameMarks, maintenanceFixture, attendanceStubs } from './non-ledger-maintenance-browser.mjs';

const options={skip:!process.env.PLAYWRIGHT_MODULE_PATH};
const user={id:'1',name:'Fixture Employee',username:'fixture',role:'staff',part:'bar',position:null,is_active:true,work_start_time:null,work_end_time:null,levelInfo:null};
const record={id:1,user_id:'1',work_date:'2026-10-01',status:'working',check_in_at:'2026-10-01T09:00:00Z',check_out_at:null,approval_status:null};
const copy={ko:{retry:'다시 시도',empty:'데이터 없음',users:'직원 목록을 불러오지 못했습니다.',records:'근태 기록을 불러오지 못했습니다.',before:'출근전',working:'근무중',stale:'최신 조회에 실패했습니다.'},
  vi:{retry:'Thử lại',empty:'Không có dữ liệu',users:'Không thể tải danh sách nhân viên.',records:'Không thể tải dữ liệu chấm công.',before:'Chưa vào ca',working:'Đang làm',stale:'Lần tải mới nhất không thành công.'}};
async function mount(page,lang) {
  await page.reload();
  await page.evaluate(lang=>{window.qa.lang=lang;window.fetch=(...args)=>window.qa.fetch(...args);window.mount();},lang);
  await page.waitForFunction(()=>window.qa.requests.filter(r=>!r.url.includes('/monthly-summary')).length===2);
}
async function settle(page,kind,index,data,mode='success') {
  await page.evaluate(({kind,index,data,mode})=>{
    const request=window.qa.requests.filter(r=>r.url.includes('/'+kind))[index];
    if(mode==='network')request.reject(new TypeError('fixture network failure'));
    else if(mode==='json')request.resolve(new Response('<html>',{status:502}));
    else request.resolve(Response.json(data,{status:mode==='http'?500:mode==='401'?401:200}));
  },{kind,index,data,mode});
}
const users=(rows=[user])=>({ok:true,users:rows});
const records=(rows=[])=>({ok:true,records:rows,summaryRevision:'fixture'});

test('staff requests one initial monthly summary after a successful records response', options, async () => {
  const stubs = { ...attendanceStubs };
  delete stubs['@/components/attendance/useMonthlyAttendanceSummary'];
  const f = await maintenanceFixture('app/(protected)/attendance/staff/page.tsx', stubs);
  try {
    for (const rows of [[record], []]) {
      await mount(f.page, 'ko');
      await settle(f.page, 'users', 0, users());
      await settle(f.page, 'records', 0, records(rows));
      await f.page.getByText(rows.length ? copy.ko.working : copy.ko.before, { exact: true }).waitFor();
      await f.page.waitForFunction(() => window.qa.requests.some(r => r.url.includes('/monthly-summary') && !r.init.signal.aborted));
      const requests = await f.page.evaluate(() => window.qa.requests.filter(r => r.url.includes('/monthly-summary')).map(r => r.url));
      assert.deepEqual(requests, ['/api/attendance/monthly-summary?month=2026-10&scope=staff_current']);
    }
  } finally {
    await f.close();
  }
});

test('monthly summary waits through initial retry and drops obsolete account, role and month requests', options, async () => {
  const stubs = {
    ...attendanceStubs,
    '@/lib/supabase/auth': 'exports.getUser=()=>window.qa.user ?? {id:99,role:"owner"};exports.isAdmin=user=>user?.role==="owner";',
    '@/lib/common/business-time': 'exports.getBusinessDate=()=>window.qa.date ?? "2026-10-01";',
    '@/components/attendance/AttendancePerfectScoreBadge': 'module.exports=({show})=>show?"Fixture badge":null;',
  };
  delete stubs['@/components/attendance/useMonthlyAttendanceSummary'];
  const f = await maintenanceFixture('app/(protected)/attendance/staff/page.tsx', stubs);
  const { page } = f;
  const count = kind => page.evaluate(kind => window.qa.requests.filter(r => r.url.includes('/' + kind)).length, kind);
  const waitForCount = (kind, n) => page.waitForFunction(
    ([kind, n]) => window.qa.requests.filter(r => r.url.includes('/' + kind)).length === n, [kind, n]
  );
  try {
    await mount(page, 'ko');
    await settle(page, 'users', 0, users());
    await settle(page, 'records', 0, null, 'network');
    const retry = page.getByRole('alert').getByRole('button');
    await retry.waitFor();
    assert.equal(await count('monthly-summary'), 0);
    await retry.click();
    await waitForCount('records', 2);
    await settle(page, 'records', 1, records());
    await waitForCount('monthly-summary', 1);

    const changes = [
      { user: { id: 100, role: 'owner' }, date: '2026-10-01' },
      { user: { id: 100, role: 'staff' }, date: '2026-10-01' },
      { user: { id: 100, role: 'staff' }, date: '2026-11-01' },
    ];
    for (const [index, change] of changes.entries()) {
      await page.evaluate(({ user, date }) => {
        Object.assign(window.qa, { user, date });
        window.dispatchEvent(new StorageEvent('storage', { key: 'baba_user' }));
      }, change);
      await waitForCount('records', index + 3);
      await page.waitForFunction(i => window.qa.requests.filter(r => r.url.includes('/monthly-summary'))[i].init.signal.aborted, index);
      await settle(page, 'monthly-summary', index, { summaries: [{ userId: 1, perfectAttendanceCurrent: true }] });
      assert.equal(await page.getByText('Fixture badge').count(), 0);
      assert.equal(await count('monthly-summary'), index + 1);
      await settle(page, 'records', index + 2, records());
      await waitForCount('monthly-summary', index + 2);
    }
    assert.match(await page.evaluate(() => window.qa.requests.at(-1).url), /month=2026-11&scope=staff_current$/);
    await settle(page, 'monthly-summary', 3, { summaries: [{ userId: 1, perfectAttendanceCurrent: true }] });
    await page.getByText('Fixture badge').waitFor();
  } finally {
    await f.close();
  }
});

test('staff distinguishes users-only, records-only and combined initial failures from empty results in KO/VI; retries recover',options,async()=>{
  const f=await maintenanceFixture('app/(protected)/attendance/staff/page.tsx',attendanceStubs);
  try {for(const lang of ['ko','vi'])for(const failed of ['users','records','both']) {
    const {page}=f,t=copy[lang];await mount(page,lang);
    await settle(page,'users',0,failed==='records'?users():{ok:false},failed==='records'?'success':'http');
    await settle(page,'records',0,records(),failed==='users'?'success':'json');
    const alert=page.getByRole('alert');await alert.waitFor();
    if(failed!=='records')assert.match(await alert.textContent(),new RegExp(t.users));
    if(failed!=='users')assert.match(await alert.textContent(),new RegExp(t.records));
    assert.equal(await page.getByText(t.empty,{exact:true}).count(),0);
    assert.equal(await page.getByText(t.before,{exact:true}).count(),0);
    assert.equal(await page.getByRole('button').filter({hasText:'Fixture Employee'}).count(),0);
    const initialCount=2;
    await page.getByRole('button',{name:t.retry,exact:true}).click();
    await page.waitForFunction(n=>window.qa.requests.length===n,initialCount+(failed==='both'?2:1));
    assert.equal(await page.getByRole('alert').getByRole('button').isDisabled(),true);
    if(failed!=='records')await settle(page,'users',1,users());
    if(failed!=='users')await settle(page,'records',1,records());
    await page.getByRole('button').filter({hasText:'Fixture Employee'}).waitFor();
    assert.equal(await page.getByRole('alert').count(),0);
    assert.equal(await page.getByText(t.before,{exact:true}).count(),1);
    // A successful empty staff response keeps the existing empty-state wording.
    await mount(page,lang);await settle(page,'users',0,users([]));await settle(page,'records',0,records());
    await page.getByText(t.empty,{exact:true}).waitFor();assert.equal(await page.getByRole('alert').count(),0);
  }} finally {await f.close();}
});

test('staff refresh failures retain prior records with a stale notice; failed retry remains retryable and later success clears it',options,async()=>{
  const f=await maintenanceFixture('app/(protected)/attendance/staff/page.tsx',attendanceStubs);
  try {for(const lang of ['ko','vi']) {
    const {page}=f,t=copy[lang];await mount(page,lang);
    await settle(page,'users',0,users());await settle(page,'records',0,records([record]));
    await page.getByText(t.working,{exact:true}).waitFor();
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(()=>window.qa.requests.length===3);
    await settle(page,'records',1,null,'network');await page.getByRole('alert').waitFor();
    assert.match(await page.getByRole('alert').textContent(),new RegExp(t.stale));
    assert.equal(await page.getByText(t.working,{exact:true}).count(),1);
    await page.getByRole('button',{name:t.retry,exact:true}).click();
    await page.waitForFunction(()=>window.qa.requests.length===4);
    await settle(page,'records',2,{ok:false},'http');
    await page.getByRole('button',{name:t.retry,exact:true}).waitFor();
    await page.getByRole('button',{name:t.retry,exact:true}).click();
    await page.waitForFunction(()=>window.qa.requests.length===5);
    await settle(page,'records',3,records());await page.getByText(t.before,{exact:true}).waitFor();
    assert.equal(await page.getByRole('alert').count(),0);
    assert.equal(await page.getByText(t.working,{exact:true}).count(),0);
    assert.equal(await page.evaluate(()=>window.qa.requests.filter(r=>r.url.includes('/users')).length),1);
  }} finally {await f.close();}
});

test('staff keeps the real attendanceFetch 401 flow: bilingual alert, session removal, return path and login redirect',options,async()=>{
  const f=await maintenanceFixture('app/(protected)/attendance/staff/page.tsx',attendanceStubs);
  try {
    const {page}=f,dialogs=[];
    page.on('dialog',async dialog=>{dialogs.push(dialog.message());await dialog.dismiss();});
    await page.route('**/login',route=>route.fulfill({contentType:'text/html',body:'<div>Fixture Login</div>'}));
    await page.evaluate(()=>{
      history.replaceState(null,'','/attendance/staff?fixture=1');
      localStorage.setItem('baba_user','fixture');window.fetch=(...args)=>window.qa.fetch(...args);window.mount();
    });
    await page.waitForFunction(()=>window.qa.requests.length===2);
    await settle(page,'users',0,{ok:false},'401');
    await page.waitForURL('**/login');
    assert.equal(dialogs.length,1);assert.match(dialogs[0],/로그인/);assert.match(dialogs[0],/đăng nhập/);
    assert.equal(await page.evaluate(()=>localStorage.getItem('baba_user')),null);
    assert.equal(await page.evaluate(()=>sessionStorage.getItem('baba_session_return_path')),'/attendance/staff?fixture=1');
  } finally {await f.close();}
});

test('today: same-named employees are told apart in the list and the action window, KO/VI at 320, 390 and 1280 px', options, async () => {
  const stubs = { ...attendanceStubs }; delete stubs['@/components/employee/EmployeeNameWithLevel'];
  const f = await maintenanceFixture('app/(protected)/attendance/staff/page.tsx', stubs, { css: '*{box-sizing:border-box}' });
  const long = 'Nguyễn Hoàng Phương Trinh Bảo', row = (id, name) => ({ ...user, id, name, username: `u${id}` });
  const displayNames = { 30: 'giang (Nguyễn)', 33: 'giang (Hà)', 41: 'An (#41)', 51: `${long} (Trần)` };
  try {
    const { page } = f; mkdirSync('.local/employee-display-ux-fix02/shots', { recursive: true });
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 844 }); await mount(page, lang);
      await settle(page, 'users', 0, { ...users([row(30, 'giang'), row(33, 'giang'), row(41, 'An'), row(51, long), row(70, 'Nhon')]), displayNames }); await settle(page, 'records', 0, records());
      for (const name of [...Object.values(displayNames), 'Nhon']) await page.getByText(name, { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${lang} ${width}`);
      await page.getByRole('button').filter({ hasText: 'giang (Hà)' }).click();
      await page.getByRole('button', { name: attendanceText[lang].updateCheckIn, exact: true }).click();
      assert.equal(await page.getByText('giang (Hà)', { exact: true }).count(), 2, 'the row and its window');
      await assertNameMarks(page, Object.values(displayNames), `${lang} ${width}`);
      await page.screenshot({ path: `.local/employee-display-ux-fix02/shots/today-${lang}-${width}.png` });
      assert.equal(await page.evaluate(() => window.qa.requests.length), 2, 'nothing more is read or sent');
    }
  } finally { await f.close(); }
});
