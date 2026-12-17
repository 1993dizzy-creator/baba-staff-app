import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { attendanceStubs, maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

const css = readFileSync(new URL("../components/work-banner/WorkBanner.module.css", import.meta.url), "utf8");
const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };

test("leave work banner at 320px in KO and VI: exact target, stale result, scope fence and verified zero", options, async () => {
  const fixture = await maintenanceFixture("components/attendance/LeavePendingBanner.tsx", {
    "./WorkBanner.module.css": "module.exports=new Proxy({}, {get:(_,key)=>key==='__esModule'?false:key});",
    "@/lib/supabase/auth": "exports.getUser=()=>window.qa.user;exports.isAdmin=()=>['owner','master'].includes(window.qa.user?.role);",
  }, { exportName: "LeavePendingBanner", css });
  try {
    const { page } = fixture;
    await page.setViewportSize({ width: 320, height: 700 });
    for (const [lang, label, role] of [["ko", "확인", "owner"], ["vi", "Xem", "master"]]) {
      await page.reload();
      await page.evaluate(({lang, role}) => {
        window.qa.lang = lang;
        window.qa.user = { id: 1, role };
        window.fetch = window.qa.fetch;
        window.mount();
      }, { lang, role });
      const settle = async (index, count, status = 200) => {
        await page.waitForFunction(index => window.qa.requests[index], index);
        await page.evaluate(({index,count,status}) => window.qa.requests[index].resolve(Response.json(
          { ok: status === 200, pendingCount: count, oldestWorkDate: "2026-10-21", oldestRecordId: 44 }, { status }
        )), { index, count, status });
      };
      const pending = page.locator('[data-work-banner="pending"]');
      const failure = page.locator('[data-work-banner="failure"]');
      await settle(0, 3);
      await pending.waitFor();
      assert.equal(await pending.getByRole("link", { name: label }).count(), 0);
      await pending.locator("[aria-expanded=false]").press("Enter");
      assert.equal(await pending.getByRole("link", {name:label}).getAttribute("href"), "/attendance/leave?date=2026-10-21&recordId=44");
      assert.equal(await pending.locator("[aria-expanded]").getAttribute("aria-expanded"), "true");
      assert.equal(await page.evaluate(() => window.qa.requests.length), 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
      if (process.env.LEAVE_QA_SCREENSHOTS) await page.screenshot({path:`${process.env.LEAVE_QA_SCREENSHOTS}/leave-banner-${lang}-320.png`});
      const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("baba_leave_work_changed")));
      await refresh();
      await settle(1, 0, 503);
      await failure.waitFor();
      await failure.locator("[aria-expanded=false]").click();
      assert.match(await failure.innerText(), /3/);
      assert.equal(await pending.count(), 0);
      assert.equal(await failure.getByRole("link", { name: label }).getAttribute("href"),
        "/attendance/leave?date=2026-10-21&recordId=44");
      await refresh();
      await page.waitForFunction(() => window.qa.requests[2]);
      await page.evaluate(() => {
        window.qa.user = { id: 2, role: "leader", part: "bar" };
        window.dispatchEvent(new Event("baba_user_updated"));
      });
      await pending.waitFor({state:"hidden"});
      await failure.waitFor({state:"hidden"});
      await settle(2, 7);
      assert.equal(await pending.count(), 0);
      await page.evaluate(role => {
        window.qa.user = { id: 3, role };
        window.dispatchEvent(new Event("baba_user_updated"));
      }, role);
      await settle(3, 0, 503);
      await failure.waitFor();
      assert.equal(await pending.count(), 0);
      await refresh();
      await settle(4, 0);
      await failure.waitFor({state:"hidden"});
      assert.equal(await pending.count(), 0);
      assert.equal(await page.evaluate(() => window.qa.requests.length), 5);
      await page.evaluate(() => { window.qa.pathname = "/attendance"; window.mount(); });
      await settle(5, 1);
      await pending.waitFor();
      await page.evaluate(() => { window.qa.pathname = "/attendance/leave"; window.mount(); });
      await settle(6, 0);
      await pending.waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => window.qa.requests.length), 7);
    }
  } finally { await fixture.close(); }
});

test("attendance summary only loads below the leave tabs after session verification", options, async () => {
  const fixture = await maintenanceFixture("tests/attendance-leave-route-fixture", {
    ...attendanceStubs,
    "../tests/attendance-leave-route-fixture": `const React=require('react');
      const Layout=require('@/app/(protected)/attendance/layout').default;
      const LeavePage=require('@/app/(protected)/attendance/leave/page').default;
      exports.default=()=>React.createElement(Layout,null,window.qa.pathname==='/attendance/leave'
        ? React.createElement(LeavePage)
        : React.createElement('div', {'data-attendance-page':window.qa.pathname}));`,
    "@/components/Container": `const React=require('react');module.exports=({children})=>React.createElement('main',null,children);`,
    "@/components/SubNav": `const React=require('react');module.exports=()=>React.createElement('nav',{'data-attendance-tabs':true});`,
    "@/lib/supabase/auth": `exports.getUser=()=>window.qa.user;
      exports.isAdmin=(user=window.qa.user)=>user?.role==='owner';`,
    "@/lib/auth/client-session": `exports.attendanceFetch=async()=>Response.json({ok:true,users:[],records:[],holidays:[]});`,
  }, { css });
  try {
    const { page } = fixture;
    const navigate = pathname => page.evaluate(pathname => {
      window.qa.pathname = pathname;
      window.mount();
    }, pathname);
    const respond = (index, body) => page.evaluate(({index, body}) => {
      window.qa.requests[index].resolve(Response.json(body));
    }, {index, body});
    await page.evaluate(() => {
      window.qa.user = { id: 1, role: "owner" };
      window.fetch = window.qa.fetch;
    });
    await page.setViewportSize({ width: 320, height: 850 });
    await navigate("/attendance");
    await page.waitForFunction(() => window.qa.requests.length === 1);
    await navigate("/attendance/leave");
    assert.deepEqual(await page.evaluate(() => window.qa.requests.map(req => req.url)), ["/api/session"]);
    await navigate("/attendance");
    await respond(0, { authenticated: true, user: { id: 1, role: "owner", name: "QA", username: "qa" } });
    await page.locator('[data-attendance-page="/attendance"]').waitFor({ state: "attached" });
    await navigate("/attendance/staff");
    await page.locator('[data-attendance-page="/attendance/staff"]').waitFor({ state: "attached" });
    assert.deepEqual(await page.evaluate(() => window.qa.requests.map(req => req.url)), ["/api/session"]);
    const pending = page.locator('[data-work-banner="pending"]');
    await navigate("/attendance/leave");
    await page.waitForFunction(() => window.qa.requests.length === 2);
    await respond(1, { ok: true, pendingCount: 1 });
    await page.locator('main > [data-attendance-tabs] + div [data-work-banner="pending"]').waitFor();
    await pending.locator('button[aria-expanded=false]').click();
    assert.match(await pending.getByRole("link").getAttribute("href"), /^\/attendance\/leave/);
    await pending.locator('button[aria-expanded=true]').click();
    assert.equal(await page.evaluate(() => window.qa.requests.length), 2);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await navigate("/attendance/staff");
    await pending.waitFor({ state: "hidden" });
    await navigate("/attendance/leave");
    await page.waitForFunction(() => window.qa.requests.length === 3);
    await respond(2, { ok: true, pendingCount: 0 });
    await pending.waitFor({ state: "hidden" });
    assert.deepEqual(await page.evaluate(() => window.qa.requests.map(req => req.url)),
      ["/api/session", "/api/attendance/leave-pending-summary", "/api/attendance/leave-pending-summary"]);
  } finally { await fixture.close(); }
});

test("leave calendar follows a second notification on the same page and ignores an earlier month response", options, async () => {
  const fixture = await maintenanceFixture("app/(protected)/attendance/leave/page.tsx", {
    ...attendanceStubs,
    "@/lib/auth/client-session": `exports.attendanceFetch=(url)=>url.includes('scope=leave_month')?window.qa.fetch(url):
      Promise.resolve(Response.json({ok:true,users:[{id:88,name:'Synthetic',role:'staff',is_active:true}],holidays:[]}));`,
  });
  try {
    const {page} = fixture;
    await page.evaluate(() => {
      window.qa.query = "date=2026-10-21&recordId=44";
      window.mount();
    });
    await page.waitForFunction(() => window.qa.requests.length === 1);
    await page.evaluate(() => window.qa.setQuery("date=2026-11-17&recordId=55"));
    await page.waitForFunction(() => window.qa.requests.length === 2);
    const settle = (index, date, id) => page.evaluate(({index,date,id}) => {
      window.qa.requests[index].resolve(Response.json({ok:true,records:[
        {id,user_id:88,status:"leave",work_date:date,approval_status:null,note:null},
      ]}));
    }, { index, date, id });
    await settle(1,"2026-11-17",55);
    await page.locator('[aria-current="true"]').filter({hasText:"Synthetic"}).waitFor();
    await settle(0,"2026-10-21",44);
    assert.equal(await page.locator('[aria-current="true"]').filter({hasText:"Synthetic"}).count(),1);
    await page.evaluate(() => window.qa.setQuery("date=2026-11-17&recordId=999"));
    await page.locator('[aria-current="true"]').filter({hasText:"Synthetic"}).waitFor({state:"hidden"});
    assert.equal(await page.evaluate(() => window.qa.requests.length),2);
  } finally { await fixture.close(); }
});
