import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

const css = readFileSync(new URL("../components/work-banner/WorkBanner.module.css", import.meta.url), "utf8");
const leaveUrl = "/api/attendance/leave-pending-summary";
const summaryUrl = "/api/admin/work-summary";
const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };

async function dashboardFixture() {
  // Use the real protected and admin layouts and page. Unrelated protected services
  // are covered by their existing tests and must not affect the leave request count.
  return maintenanceFixture("tests/admin-work-fixture", {
    "../tests/admin-work-fixture": `const {createElement:h}=require("react");
      const Protected=require("@/app/(protected)/layout").default;
      const Admin=require("@/app/(protected)/admin/layout").default;
      const Page=require("@/app/(protected)/admin/page").default;
      const Notifications=require("@/app/(protected)/notifications/page").default;
      const history=require("@/lib/auth/admin-work-history");
      window.qaStartWrite=()=>history.fenceAdminWorkWrite(()=>new Promise(resolve=>{window.qaFinishWrite=resolve}));
      exports.default=()=>h(Protected,null,window.qa.pathname==="/admin"
        ? h(Admin,null,h(Page)) : window.qa.pathname==="/notifications" ? h(Notifications) : h("main",null,"Work"));`,
    "next/link": `const React=require("react"); module.exports=({children,prefetch,...props})=>
      React.createElement("a",{...props,"data-prefetch":String(prefetch)},children);`,
    "@/lib/styles/ui": "exports.ui={pageBg:'#fff',card:{}};",
    "@/lib/language-context": "exports.useLanguage=()=>({lang:window.qa.lang,toggleLang:()=>{}});",
    "@/components/BottomNav": "module.exports=()=>null;",
    "@/components/UserSessionRefresher": "module.exports=()=>null;",
    "@/components/notifications/NotificationBell": `module.exports=()=>require("react").createElement("a",{href:"/notifications"},"Bell");`,
    "@/components/notifications/PushDeviceSync": "module.exports=()=>null;",
    "@/components/notifications/PushDeviceSettings": "module.exports=()=>null;",
    "@/lib/notifications/push-client": "exports.cleanupPushOnLogout=async()=>{};",
  }, { css });
}

async function open(page, user, lang = "ko", hub = false) {
  await page.evaluate(({ user, lang, hub }) => {
    window.qa.lang = lang;
    window.qa.pathname = hub ? "/notifications" : "/admin";
    window.qa.query = hub ? "view=work" : "";
    window.fetch = window.qa.fetch;
    localStorage.setItem("baba_user", JSON.stringify(user));
    window.mount();
  }, { user, lang, hub });
}

async function setActor(page, user) {
  await page.evaluate(user => {
    if (user) localStorage.setItem("baba_user", JSON.stringify(user));
    else localStorage.removeItem("baba_user");
    window.dispatchEvent(new Event("baba_user_updated"));
  }, user);
}

async function settle(page, index, count, status = 200) {
  await page.waitForFunction(({ index, leaveUrl }) => window.qa.requests.filter(row => row.url === leaveUrl)[index], { index, leaveUrl });
  await page.evaluate(({ index, count, status, leaveUrl }) => window.qa.requests.filter(row => row.url === leaveUrl)[index].resolve(Response.json(
    { ok: status === 200, pendingCount: count, oldestWorkDate: "2026-12-09", oldestRecordId: 44 }, { status },
  )), { index, count, status, leaveUrl });
}

test("admin home reuses leave at 320px in KO and VI, with no duplicate read or prefetch", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    await page.setViewportSize({ width: 320, height: 700 });
    for (const [lang, role, regionName] of [["ko", "owner", "업무 현황"], ["vi", "master", "Tình hình công việc"]]) {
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
      const directory = region.locator('[data-work-banner="info"]').filter({ has: page.getByRole("button") });
      const expand = directory.getByRole("button");
      assert.equal(await expand.getAttribute("aria-expanded"), "false");
      await expand.focus();
      await page.keyboard.press("Enter");
      const links = directory.getByRole("link");
      assert.equal(await links.count(), 4);
      assert.equal(await region.locator('a[href="/notifications?view=work"][data-prefetch="false"]').count(), 1);
      assert.ok((await links.evaluateAll(nodes => nodes.every(node => node.dataset.prefetch === "false"))));
      assert.ok((await links.evaluateAll(nodes => nodes.map(node => node.getAttribute("href")))).includes("/admin/ledger/settings?tab=partners&view=pending"));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual(await page.evaluate(() => window.qa.requests.filter(row => row.url === "/api/attendance/leave-pending-summary").map(row => row.url)), [leaveUrl]);
      await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); });
      await settle(page, 1, 1);
      await page.locator('[data-work-banner="pending"]').waitFor();
      await page.evaluate(() => { window.qa.pathname = "/admin"; window.mount(); });
      await settle(page, 2, 0);
      await region.locator('[data-work-banner="pending"]').waitFor({ state: "hidden" });
      assert.deepEqual(await page.evaluate(() => window.qa.requests.filter(row => row.url === "/api/attendance/leave-pending-summary").map(row => row.url)), [leaveUrl, leaveUrl, leaveUrl]);
    }
  } finally { await close(); }
});

test("admin home hides stale leave work on mutation, account round trips, scope denial and logout", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const owner = { id: 1, role: "owner" };
    await open(page, owner);
    const region = page.getByRole("region", { name: "업무 현황" });
    const pending = region.locator('[data-work-banner="pending"]');
    const failure = region.locator('[data-work-banner="failure"]');
    await settle(page, 0, 3);
    await pending.waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event("baba_leave_work_changed")));
    await pending.waitFor({ state: "hidden" });
    await settle(page, 1, 0, 503);
    await failure.getByText(/현재 건수 확인 불가.*마지막 확인.*3건/).waitFor();
    assert.equal(await pending.count(), 0);
    assert.equal(await region.getByText("처리 필요 확인 · 0개 유형").count(), 0);
    assert.ok(await page.getByRole("heading", { name: "관리자 메뉴" }).isVisible());
    await failure.getByRole("button", { name: "새로고침" }).click();
    await page.waitForFunction(() => window.qa.requests.filter(row => row.url === "/api/attendance/leave-pending-summary")[2]);
    await setActor(page, { id: 2, role: "master" });
    await page.waitForFunction(() => window.qa.requests.filter(row => row.url === "/api/attendance/leave-pending-summary")[3]);
    await setActor(page, owner);
    await page.waitForFunction(() => window.qa.requests.filter(row => row.url === "/api/attendance/leave-pending-summary")[4]);
    await settle(page, 2, 77);
    await settle(page, 3, 88);
    await settle(page, 4, null);
    await failure.getByText("휴무 승인대기 응답이 불완전합니다.").waitFor();
    assert.equal(await pending.count(), 0);
    assert.doesNotMatch(await failure.innerText(), /77건|88건/);
    await failure.getByRole("button", { name: "새로고침" }).click();
    await settle(page, 5, 0, 403);
    await failure.waitFor({ state: "hidden" });
    await region.getByText("휴무 승인대기 조회 권한이 없습니다.").waitFor();
    assert.equal(await pending.count(), 0);
    await page.evaluate(() => window.dispatchEvent(new Event("baba_leave_work_changed")));
    await page.waitForFunction(() => window.qa.requests.filter(row => row.url === "/api/attendance/leave-pending-summary")[6]);
    await setActor(page, null);
    await settle(page, 6, 9);
    await region.waitFor({ state: "hidden" });
  } finally { await close(); }
});

test("hub links respect role and part and summary only reads on valid work entries", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    await open(page, { id: 3, role: "manager", part: "bar" }, "ko", true);
    const region = page.getByRole("region", { name: "업무 현황" });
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
    await page.getByRole("heading", { name: "알림", exact: true }).waitFor();
    assert.equal(await page.getByRole("link", { name: "업무 현황", exact: true }).count(), 0);
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url === url).length, summaryUrl), 4);

    await page.evaluate(() => window.qa.setQuery(""));
    await setActor(page, { id: 3, role: "manager", part: "bar" });
    await page.getByRole("link", { name: "알림 이력", exact: true }).waitFor();
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url === url).length, summaryUrl), 4);
    await page.evaluate(() => window.qa.setQuery("view=work"));
    await page.waitForFunction(url => window.qa.requests.filter(row => row.url === url).length === 5, summaryUrl);
    await page.evaluate(() => window.qa.setQuery(""));
    await page.waitForFunction(url => window.qa.requests.filter(row => row.url === url)[4].init.signal.aborted, summaryUrl);
  } finally { await close(); }
});

async function settleSummary(page, index, actor, counts, override = {}) {
  await page.waitForFunction(({ index, summaryUrl }) => window.qa.requests.filter(row => row.url === summaryUrl)[index],
    { index, summaryUrl });
  await page.evaluate(({ index, summaryUrl, actor, counts, override }) => {
    const local = new Date(Date.now() + 7 * 3_600_000);
    const today = local.toISOString().slice(0, 10);
    const business = new Date(local.getTime() - 3 * 3_600_000).toISOString().slice(0, 7) + "-01";
    const keys = ["supplier", "reserves", "bar", "holidays"];
    const work = Object.fromEntries(keys.map((key, i) => [key, typeof counts[i] === "number"
      ? { status: "ready", count: counts[i], checkedAt: new Date().toISOString() }
      : typeof counts[i] === "string" ? { status: counts[i] } : counts[i]]).filter(([, item]) => item !== null));
    const through = new Date(Date.parse(today) + 14 * 86_400_000).toISOString().slice(0, 10);
    window.qa.requests.filter(row => row.url === summaryUrl)[index].resolve(Response.json({
      ok: true, identity: [actor.id, actor.role, actor.part ?? null], work,
      dates: { reserveMonth: business, bar: { today, through }, holidayYear: local.getUTCMonth() >= 10 ? local.getUTCFullYear() + 1 : null },
      units: { supplier: "alias", reserves: "allocation", bar: "keeping", holidays: "year" },
      holidayAccess: ["owner", "master"].includes(actor.role) ? "manage" : "read",
      ...override,
    }));
  }, { index, summaryUrl, actor, counts, override });
}

test("main keeps direct summary links and hides verified zero rows", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    for (const [width, lang] of [[320, "vi"], [1280, "ko"]]) {
      await page.reload();
      await page.setViewportSize({ width, height: 800 });
      await page.clock.setFixedTime(new Date("2026-12-13T12:00:00+07:00"));
      const actor = { id: 1, role: "owner" };
      await open(page, actor, lang);
      const card = page.getByRole("region", { name: lang === "ko" ? "업무 현황" : "Tình hình công việc" });
      await settle(page, 0, 3);
      await settleSummary(page, 0, actor, [12, 0, 4, 1]);
      await card.getByText(lang === "ko" ? "처리 필요 확인 · 3개 유형" : "Đã xác nhận cần xử lý · 3 loại").waitFor();
      assert.equal(await card.getByText(lang === "ko" ? "0건 예정 배정" : "0 khoản phân bổ dự kiến").count(), 0);
      const directory = card.getByRole("button", { name: lang === "ko" ? /업무 화면에서 확인/ : /Xem tại màn hình nghiệp vụ/ });
      await directory.click();
      const directoryLinks = card.locator(`[id="${await directory.getAttribute("aria-controls")}"]`).getByRole("link");
      assert.equal(await directoryLinks.count(), 1);
      assert.equal(await directoryLinks.filter({ hasText: lang === "ko" ? "준비금 확정대기" : "Xác nhận khoản dự phòng" }).count(), 1);
      assert.equal(await card.getByRole("link").count(), 6);
      assert.ok(await card.evaluate(node => [...node.querySelectorAll("strong, a, button")]
        .filter(element => element.getClientRects().length > 0)
        .every(element => element.getBoundingClientRect().right <= innerWidth &&
          (!element.clientWidth || element.scrollWidth <= element.clientWidth))));
      assert.deepEqual(await page.evaluate(() => window.qa.requests.map(row => row.url).sort()), [summaryUrl, leaveUrl]);
    }
    await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); });
    await page.getByText("Work", { exact: true }).waitFor();
    await settle(page, 1, 1);
    await page.evaluate(() => { window.qa.pathname = "/admin"; window.mount(); });
    await settleSummary(page, 1, { id: 1, role: "owner" }, [0, 0, 0, 0]);
    const card = page.getByRole("region", { name: "업무 현황" });
    await card.getByText("업무 확인 중", { exact: true }).waitFor({ state: "hidden" });
    await card.getByText("휴무 승인대기 확인 중", { exact: true }).waitFor();
    assert.equal(await card.getByText("처리 필요 확인 · 0개 유형").count(), 0);
    await settle(page, 2, 0);
    await page.getByText("처리 필요 확인 · 0개 유형").waitFor();
    assert.equal(await card.locator("[data-work-banner]").count(), 1);
    await card.getByRole("button", { name: /업무 화면에서 확인/ }).click();
    assert.equal(await card.getByRole("link").count(), 6);
    assert.equal(await card.getByRole("link", { name: "휴무 승인대기" }).getAttribute("href"), "/attendance/leave");
    assert.equal(await card.getByRole("link", { name: "매장설정 → 공휴일 탭" }).getAttribute("href"),
      "/admin/settings/store?tab=holidays&year=2027");
  } finally { await close(); }
});

test("integrated banners reject stale A-B-A replies and display prior values only after a fresh failed read", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const owner = { id: 1, role: "owner" };
    const other = { id: 2, role: "master" };
    await open(page, owner, "vi");
    await page.waitForFunction(url => window.qa.requests.some(row => row.url === url), summaryUrl);
    await setActor(page, other);
    await page.waitForFunction(url => window.qa.requests.filter(row => row.url === url).length === 2, summaryUrl);
    await setActor(page, owner);
    await settleSummary(page, 0, owner, [777, 0, 0, "out-of-season"]);
    await settleSummary(page, 1, other, [888, 0, 0, "out-of-season"]);
    await settleSummary(page, 2, owner, [13, 0, 0, "out-of-season"]);
    const pending = page.locator('[data-work-banner="pending"]').filter({ hasText: "Nhà cung cấp" });
    await pending.waitFor();
    assert.match(await pending.innerText(), /13/);
    assert.doesNotMatch(await page.locator("body").innerText(), /777|888/);
    assert.equal(await pending.getByRole("link").getAttribute("data-prefetch"), "false");
    await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); });
    await pending.waitFor({ state: "hidden" });
    await page.evaluate(() => { window.qa.pathname = "/notifications"; window.qa.query = "view=work"; window.mount(); });
    await settleSummary(page, 3, owner, ["failed", 2, 0, "out-of-season"]);
    const prior = page.locator('[data-work-banner="follow-up"]').filter({ hasText: "Nhà cung cấp" });
    await prior.getByText(/Lần kiểm tra gần nhất/).waitFor();
    assert.match(await prior.innerText(), /13/);
    assert.equal(await prior.getByRole("link").count(), 0);
    assert.equal(await prior.locator("time").count(), 1);
    await page.getByText(/2 khoản phân bổ dự kiến/).waitFor();
    await setActor(page, null);
    await prior.waitFor({ state: "hidden" });
  } finally { await close(); }
});

test("reentry while a save is unresolved suppresses the unconfirmed result and does not refetch", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const owner = { id: 1, role: "owner" };
    await open(page, owner);
    await settleSummary(page, 0, owner, [16, 0, 0, "out-of-season"]);
    const pending = page.locator('[data-work-banner="pending"]').filter({ hasText: "거래처" });
    await pending.waitFor();
    await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); void window.qaStartWrite(); });
    await pending.waitFor({ state: "hidden" });
    await page.evaluate(() => { window.qa.pathname = "/admin"; window.mount(); });
    await settleSummary(page, 1, owner, [16, 0, 0, "out-of-season"]);
    await page.getByText(/업무 변경 중에는/).waitFor();
    await page.evaluate(() => window.qaFinishWrite());
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url === url).length, summaryUrl), 2);
    assert.equal(await pending.count(), 0);
    await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); });
    await page.getByText("Work", { exact: true }).waitFor();
    await page.evaluate(() => { window.qa.pathname = "/admin"; window.mount(); });
    await settleSummary(page, 2, owner, [15, 0, 0, "out-of-season"]);
    await pending.getByText(/15/).waitFor();
  } finally { await close(); }
});

test("invalid HTTP 200 envelopes and malformed work items fail independently of verified zero and positive work", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    await page.clock.setFixedTime(new Date("2026-12-13T12:00:00+07:00"));
    const owner = { id: 1, role: "owner" };
    const pending = page.locator('[data-work-banner="pending"]');
    const failed = page.locator('[data-work-banner="follow-up"]');
    await open(page, owner, "vi");
    await settleSummary(page, 0, owner, [12, 0, 0, 0]);
    await pending.getByText(/12 tên nhà cung cấp/).waitFor();
    const enter = async () => {
      await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); });
      await page.getByText("Work", { exact: true }).waitFor();
      await page.evaluate(() => { window.qa.pathname = "/admin"; window.mount(); });
    };
    await enter();
    await settleSummary(page, 1, owner, [
      { status: "ready", count: 9, checkedAt: "invalid date" }, 2, 0, "incomplete",
    ]);
    await failed.getByText(/Lần kiểm tra gần nhất/).waitFor();
    assert.equal(await failed.locator("time").count(), 1);
    assert.equal(await failed.getByRole("link").count(), 0);
    assert.equal(await pending.count(), 1);
    await pending.getByText(/2 khoản phân bổ dự kiến/).waitFor();
    await failed.getByText("Dữ liệu gốc về ngày lễ chưa đầy đủ.").waitFor();
    await enter();
    await settleSummary(page, 2, owner, [null, -3, 1.5, 3], {
      units: { supplier: "alias", reserves: "allocation", bar: "wrong", holidays: "year" },
    });
    await failed.first().waitFor();
    assert.equal(await failed.count(), 4);
    assert.equal(await pending.count(), 0);
    for (const [i, malformed] of [
      { work: [] }, { identity: [1, "owner"] }, { dates: {} }, { holidayAccess: "read" },
      { units: null }, { ok: false },
    ].entries()) {
      await enter();
      await settleSummary(page, 3 + i, owner, [8, 0, 0, 0], malformed);
      await failed.getByText("Không thể kiểm tra công việc.", { exact: true }).waitFor();
      assert.equal(await failed.count(), 1);
      assert.equal(await failed.getByRole("link").count(), 0);
      assert.equal(await pending.count(), 0);
    }
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url === url).length, summaryUrl), 9);
  } finally { await close(); }
});

test("holiday HOLD has a neutral icon and is excluded from the actionable count at 320px", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    await page.setViewportSize({ width: 320, height: 780 });
    for (const [role, lang] of [["owner","ko"], ["master","vi"], ["manager","ko"], ["leader","vi"]]) {
      await page.reload();
      await page.clock.setFixedTime(new Date("2026-12-13T12:00:00+07:00"));
      const actor = { id: 1, role, part: "kitchen" };
      const readOnly = role === "manager" || role === "leader";
      await open(page, actor, lang);
      await settleSummary(page, 0, actor, [...Array(3).fill(readOnly ? "forbidden" : 0), 1]);
      if (!readOnly) await settle(page, 0, 0);
      const href = '/admin/settings/store?tab=holidays&year=2027';
      const panel = page.locator('[data-work-banner="info"]')
        .filter({ has: page.locator(`a[href="${href}"]`) });
      const link = panel.getByRole("link");
      await link.waitFor();
      assert.equal(await link.getAttribute("data-prefetch"), "false");
      assert.equal(await panel.getByRole("button").count(), 0);
      assert.match(await panel.locator("strong").innerText(), lang === "ko" ? /생성 보류/ : /Tạm hoãn tạo lịch/);
      assert.match(await panel.innerText(), lang === "ko" ? /실제 생성을 보류/ : /Tạm hoãn tạo lịch/);
      assert.equal((await panel.innerText()).includes(lang === "ko" ? "조회 전용" : "Chỉ xem"), readOnly);
      assert.equal(await panel.locator("svg").evaluate(node => getComputedStyle(node).color), "rgb(55, 65, 81)");
      await page.getByText(lang === "ko" ? "처리 필요 확인 · 0개 유형" : "Đã xác nhận cần xử lý · 0 loại").waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (process.env.ADMIN_WORK_CAPTURE_DIR) {
        await page.screenshot({ path: `${process.env.ADMIN_WORK_CAPTURE_DIR}/final-holidays-${role}-${lang}.png` });
      }
      assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url === url).length, summaryUrl), 1);
    }
  } finally { await close(); }
});

test("crossing the 03:00 business-month boundary hides the old reserve action without another request", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const owner = { id: 1, role: "owner" };
    await page.clock.setFixedTime(new Date("2026-12-01T02:59:59+07:00"));
    await open(page, owner);
    await settleSummary(page, 0, owner, [2, 3, 0, 0]);
    const reserve = page.locator('[data-work-banner="pending"]').filter({ hasText: "준비금" });
    await reserve.getByRole("link").waitFor();
    await page.clock.setFixedTime(new Date("2026-12-01T03:00:00+07:00"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await reserve.waitFor({ state: "hidden" });
    const stale = page.locator('[data-work-banner="info"]').filter({ hasText: "날짜 범위가 변경되었습니다." });
    await stale.waitFor();
    assert.equal(await stale.getByRole("link").count(), 0);
    await page.locator('[data-work-banner="pending"]').getByText(/2개 별칭/).waitFor();
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url === url).length, summaryUrl), 1);
  } finally { await close(); }
});
