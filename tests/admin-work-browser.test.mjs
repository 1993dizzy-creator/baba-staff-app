import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

const css = readFileSync(new URL("../components/work-banner/WorkBanner.module.css", import.meta.url), "utf8");
const leaveUrl = "/api/attendance/leave-pending-summary";
const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };

async function dashboardFixture() {
  // Use the real protected and admin layouts and page. Unrelated protected services
  // are covered by their existing tests and must not affect the leave request count.
  return maintenanceFixture("tests/admin-work-fixture", {
    "../tests/admin-work-fixture": `const {createElement:h}=require("react");
      const Protected=require("@/app/(protected)/layout").default;
      const Admin=require("@/app/(protected)/admin/layout").default;
      const Page=require("@/app/(protected)/admin/page").default;
      exports.default=()=>h(Protected,null,window.qa.pathname==="/admin"
        ? h(Admin,null,h(Page)) : h("main",null,"Work"));`,
    "next/link": `const React=require("react"); module.exports=({children,prefetch,...props})=>
      React.createElement("a",{...props,"data-prefetch":String(prefetch)},children);`,
    "@/lib/styles/ui": "exports.ui={pageBg:'#fff',card:{}};",
    "@/lib/language-context": "exports.useLanguage=()=>({lang:window.qa.lang,toggleLang:()=>{}});",
    "@/components/Container": "module.exports=({children})=>children;",
    "@/components/BottomNav": "module.exports=()=>null;",
    "@/components/UserSessionRefresher": "module.exports=()=>null;",
    "@/components/notifications/NotificationBell": `module.exports=()=>require("react").createElement("a",{href:"/notifications"},"Bell");`,
    "@/components/notifications/PushDeviceSync": "module.exports=()=>null;",
    "@/lib/notifications/client": "exports.resetNotificationSummary=()=>{};",
    "@/lib/notifications/push-client": "exports.cleanupPushOnLogout=async()=>{};",
  }, { css });
}

async function open(page, user, lang = "ko") {
  await page.evaluate(({ user, lang }) => {
    window.qa.lang = lang;
    window.qa.pathname = "/admin";
    window.fetch = window.qa.fetch;
    localStorage.setItem("baba_user", JSON.stringify(user));
    window.mount();
  }, { user, lang });
}

async function setActor(page, user) {
  await page.evaluate(user => {
    if (user) localStorage.setItem("baba_user", JSON.stringify(user));
    else localStorage.removeItem("baba_user");
    window.dispatchEvent(new Event("baba_user_updated"));
  }, user);
}

async function settle(page, index, count, status = 200) {
  await page.waitForFunction(index => window.qa.requests[index], index);
  await page.evaluate(({ index, count, status }) => window.qa.requests[index].resolve(Response.json(
    { ok: status === 200, pendingCount: count, oldestWorkDate: "2026-12-09", oldestRecordId: 44 }, { status },
  )), { index, count, status });
}

test("admin home reuses leave at 320px in KO and VI, with no duplicate read or prefetch", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    await page.setViewportSize({ width: 320, height: 700 });
    for (const [lang, role, regionName] of [["ko", "owner", "미처리 업무"], ["vi", "master", "Việc chưa xử lý"]]) {
      await page.reload();
      await open(page, { id: 1, role }, lang);
      const region = page.getByRole("region", { name: regionName });
      await region.waitFor();
      await settle(page, 0, 3);
      const pending = region.locator('[data-work-banner="pending"]');
      await pending.waitFor();
      assert.equal(await page.locator('[data-work-banner="pending"]').count(), 1);
      assert.equal(await pending.getByRole("link").getAttribute("href"), "/attendance/leave?date=2026-12-09&recordId=44");
      assert.equal(await pending.getByRole("link").getAttribute("data-prefetch"), "false");
      const directory = region.locator('[data-work-banner="info"]');
      const expand = directory.getByRole("button");
      assert.equal(await expand.getAttribute("aria-expanded"), "false");
      await expand.focus();
      await page.keyboard.press("Enter");
      const links = directory.getByRole("link");
      assert.equal(await links.count(), 12);
      assert.ok((await links.evaluateAll(nodes => nodes.every(node => node.dataset.prefetch === "false"))));
      assert.ok((await links.evaluateAll(nodes => nodes.map(node => node.getAttribute("href")))).includes("/admin/ledger/settings?tab=partners&view=pending"));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual(await page.evaluate(() => window.qa.requests.map(row => row.url)), [leaveUrl]);
      await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); });
      await settle(page, 1, 1);
      await page.locator('[data-work-banner="pending"]').waitFor();
      await page.evaluate(() => { window.qa.pathname = "/admin"; window.mount(); });
      await settle(page, 2, 0);
      await region.locator('[data-work-banner="pending"]').waitFor({ state: "hidden" });
      assert.deepEqual(await page.evaluate(() => window.qa.requests.map(row => row.url)), [leaveUrl, leaveUrl, leaveUrl]);
    }
  } finally { await close(); }
});

test("admin home hides stale leave work on mutation, account round trips, scope denial and logout", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const owner = { id: 1, role: "owner" };
    await open(page, owner);
    const region = page.getByRole("region", { name: "미처리 업무" });
    const pending = region.locator('[data-work-banner="pending"]');
    const failure = region.locator('[data-work-banner="failure"]');
    await settle(page, 0, 3);
    await pending.waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event("baba_leave_work_changed")));
    await pending.waitFor({ state: "hidden" });
    await settle(page, 1, 0, 503);
    await failure.getByText(/현재 건수 확인 불가.*마지막 확인.*3건/).waitFor();
    assert.equal(await pending.count(), 0);
    assert.ok(await page.getByRole("heading", { name: "관리자 메뉴" }).isVisible());
    await failure.getByRole("button", { name: "새로고침" }).click();
    await page.waitForFunction(() => window.qa.requests[2]);
    await setActor(page, { id: 2, role: "master" });
    await page.waitForFunction(() => window.qa.requests[3]);
    await setActor(page, owner);
    await page.waitForFunction(() => window.qa.requests[4]);
    await settle(page, 2, 77);
    await settle(page, 3, 88);
    await settle(page, 4, null);
    await failure.getByText("휴무 승인대기 응답이 불완전합니다.").waitFor();
    assert.equal(await pending.count(), 0);
    assert.doesNotMatch(await failure.innerText(), /77건|88건/);
    await failure.getByRole("button", { name: "새로고침" }).click();
    await settle(page, 5, 0, 403);
    await failure.waitFor({ state: "hidden" });
    assert.equal(await pending.count(), 0);
    await page.evaluate(() => window.dispatchEvent(new Event("baba_leave_work_changed")));
    await page.waitForFunction(() => window.qa.requests[6]);
    await setActor(page, null);
    await settle(page, 6, 9);
    await region.waitFor({ state: "hidden" });
  } finally { await close(); }
});

test("management links respect role and part without reading work for Manager or Leader", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    await open(page, { id: 3, role: "manager", part: "bar" });
    const region = page.getByRole("region", { name: "미처리 업무" });
    const expand = region.getByRole("button");
    const urls = () => region.getByRole("link").evaluateAll(nodes => nodes.map(node => node.getAttribute("href")));
    await expand.click();
    assert.deepEqual(await urls(), ["/admin/sales", "/admin/sales", "/admin/settings/store"]);
    await setActor(page, { id: 4, role: "leader", part: "bar" });
    await expand.click();
    assert.deepEqual(await urls(), ["/admin/sales/monthly", "/bar/keeping", "/admin/settings/store"]);
    await setActor(page, { id: 4, role: "leader", part: "kitchen" });
    await expand.click();
    assert.deepEqual(await urls(), ["/admin/sales/monthly", "/admin/settings/store"]);
    await setActor(page, { id: 4, role: "leader", part: "cleaning" });
    await expand.click();
    assert.deepEqual(await urls(), ["/admin/settings/store"]);
    await setActor(page, { id: 4, role: "staff", part: "bar" });
    await region.waitFor({ state: "hidden" });
    assert.deepEqual(await page.evaluate(() => window.qa.requests), []);
  } finally { await close(); }
});
