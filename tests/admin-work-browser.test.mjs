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
    "./NotificationRefreshButton.module.css": 'module.exports={button:"notificationRefreshButton"};',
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
  await page.waitForFunction(({ index, leaveUrl }) => window.qa.requests.filter(row => row.url.split("?")[0] === leaveUrl)[index], { index, leaveUrl });
  await page.evaluate(({ index, count, status, leaveUrl }) => window.qa.requests.filter(row => row.url.split("?")[0] === leaveUrl)[index].resolve(Response.json(
    { ok: status === 200, pendingCount: count, oldestWorkDate: "2026-12-09", oldestRecordId: 44 }, { status },
  )), { index, count, status, leaveUrl });
}

test("admin home reuses leave at 320px in KO and VI, with no duplicate read or prefetch", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    await page.setViewportSize({ width: 320, height: 700 });
    for (const [lang, role, regionName, linkName, attention, zero] of [
      ["ko", "owner", "업무 현황", "알림센터 바로가기", "확인 필요", "확인 필요 없음"],
      ["vi", "master", "Tình hình công việc", "Mở trung tâm thông báo", "Cần kiểm tra", "Không cần kiểm tra"],
    ]) {
      await page.reload();
      await page.clock.setFixedTime(new Date("2026-12-13T12:00:00+07:00"));
      const actor = { id: 1, role };
      await open(page, actor, lang);
      const region = page.getByRole("region", { name: regionName });
      await region.waitFor();
      await settle(page, 0, 3);
      await settleSummary(page, 0, actor, [12, 4, 2, 1]);
      await region.getByText(attention, { exact: true }).waitFor();
      const counts = region.getByRole("listitem");
      await counts.nth(3).waitFor();
      assert.deepEqual(await counts.locator(":scope > span:not([class])").allTextContents(), ["3", "12", "4", "2"]);
      assert.deepEqual(await counts.locator("svg").evaluateAll(icons => icons.map(icon => getComputedStyle(icon).color)),
        ["rgb(180, 83, 9)", "rgb(100, 116, 139)", "rgb(180, 83, 9)", "rgb(100, 116, 139)"]);
      assert.match(await counts.first().getAttribute("title"), lang === "ko" ? /휴무 승인대기 · 3건/ : /Đơn nghỉ chờ duyệt · 3 đơn/);
      const link = region.getByRole("link", { name: linkName, exact: true });
      assert.equal(await link.getAttribute("href"), "/notifications?view=work");
      assert.equal(await link.getAttribute("data-prefetch"), "false");
      assert.equal(await link.locator('svg[aria-hidden="true"]').count(), 1);
      assert.equal(await region.getByRole("link").count(), 1);
      assert.equal(await region.locator("[data-work-banner], [aria-expanded]").count(), 0);
      assert.equal(await page.locator("[data-work-banner]").count(), 0);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual(await page.evaluate(() => window.qa.requests.map(row => row.url).sort()), [summaryUrl, leaveUrl]);
      for (const path of ["/admin/sales", "/admin/pos", "/admin/ledger", "/admin/payroll",
        "/admin/payroll/attendance", "/admin/payroll/attendance/41", "/bar/keeping"]) {
        await page.evaluate(path => {
          window.qa.pathname = path;
          window.mount();
          return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }, path);
        assert.equal(await page.locator("[data-work-banner]").count(), 0);
        assert.deepEqual(await page.evaluate(() => window.qa.requests.map(row => row.url).sort()), [summaryUrl, leaveUrl]);
      }
      await page.evaluate(() => { window.qa.pathname = "/admin"; window.mount(); });
      await settle(page, 1, 0);
      await settleSummary(page, 1, actor, [0, 0, 0, 0]);
      await region.getByText(zero, { exact: true }).waitFor();
      assert.equal(await counts.count(), 0);
      assert.equal(await page.locator("[data-work-banner]").count(), 0);
      assert.deepEqual(await page.evaluate(() => window.qa.requests.filter(row => row.url.split("?")[0] === "/api/attendance/leave-pending-summary").map(row => row.url)), [leaveUrl, leaveUrl]);
    }
  } finally { await close(); }
});

test("hub hides stale leave work on mutation, account round trips, scope denial and logout", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const owner = { id: 1, role: "owner" };
    await open(page, owner, "ko", true);
    const region = page.getByRole("region", { name: "업무 현황" });
    const pending = region.locator('[data-work-banner="pending"]');
    const failure = region.locator('[data-work-banner="failure"]');
    await settle(page, 0, 3);
    await pending.waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event("baba_leave_work_changed")));
    await pending.waitFor({ state: "hidden" });
    await settle(page, 1, 0, 503);
    await failure.locator("button[aria-expanded=false]").click();
    await failure.getByText(/현재 건수 확인 불가.*마지막 확인.*3건/).waitFor();
    assert.equal(await pending.count(), 0);
    assert.equal(await region.getByText("처리 필요 확인 · 0개 유형").count(), 0);
    assert.ok(await page.getByRole("heading", { name: "업무 현황" }).isVisible());
    await failure.getByRole("button", { name: "새로고침" }).click();
    await page.waitForFunction(() => window.qa.requests.filter(row => row.url.split("?")[0] === "/api/attendance/leave-pending-summary")[2]);
    await setActor(page, { id: 2, role: "master" });
    await page.waitForFunction(() => window.qa.requests.filter(row => row.url.split("?")[0] === "/api/attendance/leave-pending-summary")[3]);
    await setActor(page, owner);
    await page.waitForFunction(() => window.qa.requests.filter(row => row.url.split("?")[0] === "/api/attendance/leave-pending-summary")[4]);
    await settle(page, 2, 77);
    await settle(page, 3, 88);
    await settle(page, 4, null);
    await failure.getByText("휴무 승인대기 응답이 불완전합니다.").waitFor();
    await failure.locator("button[aria-expanded=false]").click();
    assert.equal(await pending.count(), 0);
    assert.doesNotMatch(await failure.innerText(), /77건|88건/);
    await failure.getByRole("button", { name: "새로고침" }).click();
    await settle(page, 5, 0, 403);
    await failure.waitFor({ state: "hidden" });
    await region.getByText("휴무 승인대기 조회 권한이 없습니다.").waitFor();
    assert.equal(await pending.count(), 0);
    await page.evaluate(() => window.dispatchEvent(new Event("baba_leave_work_changed")));
    await page.waitForFunction(() => window.qa.requests.filter(row => row.url.split("?")[0] === "/api/attendance/leave-pending-summary")[6]);
    await setActor(page, null);
    await settle(page, 6, 9);
    await region.waitFor({ state: "hidden" });
  } finally { await close(); }
});

test("hub has no generic directory, and summary only reads on valid work entries", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    await open(page, { id: 3, role: "manager", part: "bar" }, "ko", true);
    const region = page.getByRole("region", { name: "업무 현황" });
    for (const [index, actor] of [
      { id: 3, role: "manager", part: "bar" },
      { id: 4, role: "leader", part: "bar" },
      { id: 4, role: "leader", part: "kitchen" },
      { id: 4, role: "leader", part: "cleaning" },
    ].entries()) {
      await setActor(page, actor);
      await page.waitForFunction(({ url, count }) =>
        window.qa.requests.filter(row => row.url.split("?")[0] === url).length === count,
      { url: summaryUrl, count: index + 1 });
      await region.getByRole("heading", { name: "업무 현황" }).waitFor();
      assert.equal(await region.getByRole("button", { name: /업무 화면에서 확인/ }).count(), 0);
      assert.equal(await region.getByRole("link").count(), 0);
    }
    await setActor(page, { id: 4, role: "staff", part: "bar" });
    await region.waitFor({ state: "hidden" });
    await page.getByRole("heading", { name: "알림", exact: true }).waitFor();
    assert.equal(await page.getByRole("link", { name: "업무 현황", exact: true }).count(), 0);
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length, summaryUrl), 4);

    await page.evaluate(() => window.qa.setQuery(""));
    await setActor(page, { id: 3, role: "manager", part: "bar" });
    await page.getByRole("link", { name: "알림 이력", exact: true }).waitFor();
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length, summaryUrl), 4);
    await page.evaluate(() => window.qa.setQuery("view=work"));
    await page.waitForFunction(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length === 5, summaryUrl);
    await page.evaluate(() => window.qa.setQuery(""));
    await page.waitForFunction(url => window.qa.requests.filter(row => row.url.split("?")[0] === url)[4].init.signal.aborted, summaryUrl);
  } finally { await close(); }
});

async function settleSummary(page, index, actor, counts, override = {}) {
  await page.waitForFunction(({ index, summaryUrl }) => window.qa.requests.filter(row => row.url.split("?")[0] === summaryUrl)[index],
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
    window.qa.requests.filter(row => row.url.split("?")[0] === summaryUrl)[index].resolve(Response.json({
      ok: true, identity: [actor.id, actor.role, actor.part ?? null], work,
      dates: { reserveMonth: business, bar: { today, through }, holidayYear: local.getUTCMonth() >= 10 ? local.getUTCFullYear() + 1 : null },
      units: { supplier: "alias", reserves: "allocation", bar: "keeping", holidays: "year" },
      holidayAccess: ["owner", "master"].includes(actor.role) ? "manage" : "read",
      ...override,
    }));
  }, { index, summaryUrl, actor, counts, override });
}

test("main distinguishes loading, partial and failed reads without showing stale counts or zero", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const actor = { id: 1, role: "owner" };
    for (const [counts, leaveStatus, notice, confirmed] of [
      [[0, 0, 0, "incomplete"], 200, "일부 미확인", []],
      [[0, 0, 0, 0], 503, "일부 미확인", []],
      [[5, "failed", 0, 1], 200, "일부 미확인", ["5"]],
      [null, 200, "조회 실패", []],
    ]) {
      await page.reload();
      await page.clock.setFixedTime(new Date("2026-12-13T12:00:00+07:00"));
      await open(page, actor);
      const card = page.getByRole("region", { name: "업무 현황" });
      await card.getByText("업무 확인 중", { exact: true }).waitFor();
      assert.equal(await card.getByText("확인 필요 없음", { exact: true }).count(), 0);
      if (counts) {
        await settleSummary(page, 0, actor, counts);
      } else {
        await page.waitForFunction(url => window.qa.requests.some(row => row.url.split("?")[0] === url), summaryUrl);
        await page.evaluate(url => window.qa.requests.find(row => row.url.split("?")[0] === url).resolve(Response.json({}, { status: 503 })), summaryUrl);
      }
      await settle(page, 0, 0, leaveStatus);
      await card.getByRole("status").filter({ hasText: notice }).waitFor();
      assert.equal(await card.getByText("확인 필요 없음", { exact: true }).count(), 0);
      assert.deepEqual(await card.getByRole("listitem").locator(":scope > span:not([class])").allTextContents(), confirmed);
      assert.equal(await card.locator("[data-work-banner], [aria-expanded]").count(), 0);
      assert.equal(await card.getByRole("link", { name: "알림센터 바로가기" }).getAttribute("href"), "/notifications?view=work");
      assert.deepEqual(await page.evaluate(() => window.qa.requests.map(row => row.url).sort()), [summaryUrl, leaveUrl]);
    }
  } finally { await close(); }
});

test("integrated banners reject stale A-B-A replies and display prior values only after a fresh failed read", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const owner = { id: 1, role: "owner" };
    const other = { id: 2, role: "master" };
    await open(page, owner, "vi", true);
    await page.waitForFunction(url => window.qa.requests.some(row => row.url.split("?")[0] === url), summaryUrl);
    await setActor(page, other);
    await page.waitForFunction(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length === 2, summaryUrl);
    await setActor(page, owner);
    await settleSummary(page, 0, owner, [777, 0, 0, "out-of-season"]);
    await settleSummary(page, 1, other, [888, 0, 0, "out-of-season"]);
    await settleSummary(page, 2, owner, [13, 0, 0, "out-of-season"]);
    const pending = page.locator('[data-work-banner="pending"]').filter({ hasText: "Nhà cung cấp" });
    await pending.waitFor();
    assert.match(await pending.innerText(), /13/);
    assert.doesNotMatch(await page.locator("body").innerText(), /777|888/);
    await pending.locator("button[aria-expanded=false]").click();
    assert.equal(await pending.getByRole("link").getAttribute("data-prefetch"), "false");
    await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); });
    await pending.waitFor({ state: "hidden" });
    await page.evaluate(() => { window.qa.pathname = "/notifications"; window.qa.query = "view=work"; window.mount(); });
    await settleSummary(page, 3, owner, ["failed", 2, 0, "out-of-season"]);
    const prior = page.locator('[data-work-banner="follow-up"]').filter({ hasText: "Nhà cung cấp" });
    await prior.locator("button[aria-expanded=false]").click();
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
    await open(page, owner, "ko", true);
    await settleSummary(page, 0, owner, [16, 0, 0, "out-of-season"]);
    const pending = page.locator('[data-work-banner="pending"]').filter({ hasText: "거래처" });
    await pending.waitFor();
    await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); void window.qaStartWrite(); });
    await pending.waitFor({ state: "hidden" });
    await page.evaluate(() => { window.qa.pathname = "/notifications"; window.mount(); });
    await settleSummary(page, 1, owner, [16, 0, 0, "out-of-season"]);
    await page.getByText(/업무 변경 중에는/).waitFor();
    await page.evaluate(() => window.qaFinishWrite());
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length, summaryUrl), 2);
    assert.equal(await pending.count(), 0);
    await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); });
    await page.getByText("Work", { exact: true }).waitFor();
    await page.evaluate(() => { window.qa.pathname = "/notifications"; window.mount(); });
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
    await open(page, owner, "vi", true);
    await settleSummary(page, 0, owner, [12, 0, 0, 0]);
    await pending.getByText(/12 tên nhà cung cấp/).waitFor();
    const enter = async () => {
      await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); });
      await page.getByText("Work", { exact: true }).waitFor();
      await page.evaluate(() => { window.qa.pathname = "/notifications"; window.mount(); });
    };
    await enter();
    await settleSummary(page, 1, owner, [
      { status: "ready", count: 9, checkedAt: "invalid date" }, 2, 0, "incomplete",
    ]);
    await failed.filter({ hasText: "Nhà cung cấp" }).locator("button[aria-expanded=false]").click();
    await failed.getByText(/Lần kiểm tra gần nhất/).waitFor();
    assert.equal(await failed.locator("time").count(), 1);
    assert.equal(await failed.getByRole("link").count(), 0);
    assert.equal(await pending.count(), 1);
    await pending.getByText(/2 khoản phân bổ dự kiến/).waitFor();
    await failed.filter({ hasText: "Tình trạng chuẩn bị ngày lễ" }).locator("button[aria-expanded=false]").click();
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
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length, summaryUrl), 9);
  } finally { await close(); }
});

test("holiday preparation remains accessible by role and outside the work-type count at 320px", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    await page.setViewportSize({ width: 320, height: 780 });
    for (const [role, lang] of [["owner","ko"], ["master","vi"], ["manager","ko"], ["leader","vi"]]) {
      await page.reload();
      await page.clock.setFixedTime(new Date("2026-12-13T12:00:00+07:00"));
      const actor = { id: 1, role, part: "kitchen" };
      const readOnly = role === "manager" || role === "leader";
      await open(page, actor, lang, true);
      await settleSummary(page, 0, actor, [...Array(3).fill(readOnly ? "forbidden" : 0), 1]);
      if (!readOnly) await settle(page, 0, 0);
      const href = '/admin/settings/store?tab=holidays&year=2027';
      const panel = page.locator(`[data-work-banner="${readOnly ? "info" : "pending"}"]`)
        .filter({ has: page.locator(`a[href="${href}"]`) });
      const link = panel.getByRole("link");
      await panel.locator("button[aria-expanded=false]").click();
      await link.waitFor();
      assert.equal(await link.getAttribute("data-prefetch"), "false");
      assert.equal(await panel.getByRole("button").count(), 1);
      assert.match(await panel.locator("strong").innerText(), lang === "ko" ? /공휴일 미준비 · 2027/ : /Chưa chuẩn bị ngày lễ · 2027/);
      assert.equal((await panel.innerText()).includes(lang === "ko" ? "조회 전용" : "Chỉ xem"), readOnly);
      await page.getByText(lang === "ko" ? "처리 필요 확인 · 0개 유형" : "Đã xác nhận cần xử lý · 0 loại").waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (process.env.ADMIN_WORK_CAPTURE_DIR) {
        await page.screenshot({ path: `${process.env.ADMIN_WORK_CAPTURE_DIR}/final-holidays-${role}-${lang}.png` });
      }
      assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length, summaryUrl), 1);
    }
  } finally { await close(); }
});

test("only missing years appear on the main and hub with one summary request per surface", options, async () => {
  const { page, close } = await dashboardFixture();
  const actor = { id: 1, role: "owner", part: "kitchen" };
  try {
    for (const [date, lang, current, next, text] of [
      ["2027-01-15", "ko", { count: 1 }, "out-of-season", "공휴일 미준비 · 2027"],
      ["2027-06-15", "vi", { count: 0 }, "out-of-season", null],
      ["2027-11-15", "ko", { count: 1, holidayReview: true, holidayDifference: true }, 1, "공휴일 미준비 · 2028"],
    ]) for (const hub of [false, true]) {
      await page.reload();
      await page.setViewportSize({ width: lang === "vi" ? 1280 : 400, height: 780 });
      await page.clock.setFixedTime(new Date(`${date}T12:00:00+07:00`));
      await open(page, actor, lang, hub);
      await settleSummary(page, 0, actor, [0, 0, 0, next], {
        currentHoliday: { status: "ready", checkedAt: "2027-01-01T00:00:00.000Z", ...current },
      });
      await settle(page, 0, 0);
      if (text) await page.getByText(text, { exact: false }).first().waitFor();
      if (hub) await page.getByText(lang === "ko" ? "처리 필요 확인 · 0개 유형" : "Đã xác nhận cần xử lý · 0 loại").waitFor();
      else if (!text) await page.getByText("Không cần kiểm tra", { exact: true }).waitFor();
      assert.equal(await page.locator('a[href="/admin/settings/store?tab=holidays&year=2027"]').count(), hub && text?.endsWith("2027") ? 1 : 0);
      assert.equal(await page.locator('a[href="/admin/settings/store?tab=holidays&year=2028"]').count(), hub && next === 1 ? 1 : 0);
      assert.equal(await page.getByText(/공식 발표와 날짜 불일치|Cần xác minh công bố/).count(), 0);
      assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length, summaryUrl), 1);
    }
    await page.reload();
    await page.clock.setFixedTime(new Date("2027-07-01T12:00:00+07:00"));
    await open(page, actor, "ko", true);
    await settleSummary(page, 0, actor, [0, 0, 0, "out-of-season"], {
      currentHoliday: { status: "failed" },
    });
    await settle(page, 0, 0);
    await page.getByText("공휴일 준비 상태 · 2027", { exact: true }).waitFor();
    assert.equal(await page.getByText(/공휴일 미준비/).count(), 0);
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length, summaryUrl), 1);
  } finally { await close(); }
});

test("crossing the 03:00 business-month boundary hides the old reserve action without another request", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const owner = { id: 1, role: "owner" };
    await page.clock.setFixedTime(new Date("2026-12-01T02:59:59+07:00"));
    await open(page, owner, "ko", true);
    await settleSummary(page, 0, owner, [2, 3, 0, 0]);
    const reserve = page.locator('[data-work-banner="pending"]').filter({ hasText: "준비금" });
    await reserve.locator("button[aria-expanded=false]").click();
    await reserve.getByRole("link").waitFor();
    await page.clock.setFixedTime(new Date("2026-12-01T03:00:00+07:00"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await reserve.waitFor({ state: "hidden" });
    const stale = page.locator('[data-work-banner="info"]').filter({ hasText: "날짜 범위가 변경되었습니다." });
    await stale.waitFor();
    assert.equal(await stale.getByRole("link").count(), 0);
    await page.locator('[data-work-banner="pending"]').getByText(/2개 별칭/).waitFor();
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length, summaryUrl), 1);
  } finally { await close(); }
});
