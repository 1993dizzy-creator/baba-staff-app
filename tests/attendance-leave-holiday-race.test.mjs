import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { assertNameMarks, maintenanceFixture, attendanceStubs } from './non-ledger-maintenance-browser.mjs';

const options={skip:!process.env.PLAYWRIGHT_MODULE_PATH};
const holiday=date=>({id:1,holidayDate:date,nameKo:'공휴일',nameVi:'Ngày lễ',internalPayMultiplier:2});
async function waitMonths(page,count) {
  await page.waitForFunction(count=>window.qa.requests.length===count,count);
}
async function settle(page,index,date,failure=false) {
  await page.evaluate(({index,date,failure})=>{
    const request=window.qa.requests[index];
    if(failure)request.reject(new TypeError('late failure'));
    else request.resolve(Response.json({ok:true,holidays:[date]}));
  },{index,date:holiday(date),failure});
}
test('leave holiday markers survive A late success/failure after B; rapid month navigation and departure are safe',options,async()=>{
  const f=await maintenanceFixture('app/(protected)/attendance/leave/page.tsx',{
    ...attendanceStubs,
    '@/lib/auth/client-session': `exports.attendanceFetch=(url)=>url.includes('/holidays?')?window.qa.fetch(url):Promise.resolve(Response.json({ok:true,users:[],records:[]}));`,
  });
  try {for(const failure of [false,true]) {
    const {page}=f;await page.reload();
    await page.evaluate(()=>{window.qa.query='month=2026-10';window.mount();});
    await waitMonths(page,1);
    await page.getByRole('button',{name:'›',exact:true}).click();await waitMonths(page,2);
    await settle(page,1,'2026-11-01');await page.getByText('2X',{exact:true}).waitFor();
    await settle(page,0,'2026-10-01',failure);await page.waitForTimeout(30);
    assert.equal(await page.getByText('2X',{exact:true}).count(),1);
    assert.equal(await page.getByRole('alert').count(),0);
    // B -> C -> D -> C while C's first request is still pending (deduped).
    await page.getByRole('button',{name:'›',exact:true}).click();await waitMonths(page,3);
    await page.getByRole('button',{name:'›',exact:true}).click();await waitMonths(page,4);
    await page.getByRole('button',{name:'‹',exact:true}).click();
    await settle(page,2,'2026-12-01');await page.getByText('2X',{exact:true}).waitFor();
    await settle(page,3,'2027-01-01',failure);await page.waitForTimeout(30);
    assert.equal(await page.getByText('2X',{exact:true}).count(),1);
    // A current-month failure still omits only the optional holiday layer.
    await page.getByRole('button',{name:'›',exact:true}).click();await waitMonths(page,5);
    await settle(page,4,'2027-01-01',true);await page.waitForTimeout(30);
    assert.equal(await page.getByText('2X',{exact:true}).count(),0);
    assert.equal(await page.getByRole('alert').count(),0);
    await page.getByRole('button',{name:'›',exact:true}).click();await waitMonths(page,6);
    await page.evaluate(()=>window.unmount());await settle(page,5,'2027-02-01',failure);
    assert.equal(await page.locator('#root').textContent(),'');
  }} finally {await f.close();}
});

test('leave: same-named employees are told apart on the day, in the summary and at birthdays, KO/VI at 320, 390 and 1280 px',options,async()=>{
  const stubs={...attendanceStubs,'@/lib/auth/client-session':'exports.attendanceFetch=(url)=>window.qa.answer(url);'}; delete stubs['@/components/employee/EmployeeNameWithLevel'];
  const f=await maintenanceFixture('app/(protected)/attendance/leave/page.tsx',stubs,{css:'*{box-sizing:border-box}'});
  const long='Nguyễn Hoàng Phương Trinh Bảo',row=(id,name)=>({id,name,username:`u${id}`,role:'staff',part:'hall',position:null,is_active:true,hire_date:'2026-01-01',termination_date:null,attendance_tracking_enabled:true,birthdayMonthDay:id===33?'10-01':null,levelInfo:null});
  const users=[row(30,'giang'),row(33,'giang'),row(41,'An'),row(51,long),row(70,'Nhon')],displayNames={30:'giang (Nguyễn)',33:'giang (Hà)',41:'An (#41)',51:`${long} (Trần)`};
  const records=[30,41,51,70].map(id=>({id,user_id:id,work_date:'2026-10-01',status:'leave',note:null,approval_status:'approved',approved_by:null,approved_at:null,created_at:null}));
  try {
    const {page}=f;mkdirSync('.local/employee-display-ux-fix02/shots',{recursive:true});
    for(const lang of ['ko','vi'])for(const width of [320,390,1280]){
      await page.setViewportSize({width,height:844});await page.reload();
      await page.evaluate(({lang,users,displayNames,records})=>{window.qa.lang=lang;window.qa.query='month=2026-10';window.qa.urls=[];
        window.qa.answer=async url=>{window.qa.urls.push(url);return Response.json({ok:true,...(url.includes('/users?')?{users,displayNames}:url.includes('/records?')?{records}:{holidays:[]})});};window.mount();},{lang,users,displayNames,records});
      await page.getByText('🎂 giang (Hà)',{exact:true}).waitFor();const shown=await page.locator('#root').innerText();
      for(const name of ['giang (Nguyễn)','An (#41)',`${long} (Trần)`,'Nhon'])assert.equal(shown.split(name).length-1,2,`${lang} ${width} ${name}: the day and the summary`);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,`${lang} ${width}`);
      await assertNameMarks(page,['giang (Nguyễn)','An (#41)',`${long} (Trần)`],`${lang} ${width}`);
      assert.equal(await page.evaluate(()=>window.qa.urls.length),3,'users, leave records and holidays, as before');
      await page.screenshot({path:`.local/employee-display-ux-fix02/shots/leave-${lang}-${width}.png`,fullPage:true});
    }
  } finally {await f.close();}
});
