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
      assert.deepEqual(await counts.locator(":scope > * > span:not([class])").allTextContents(), ["3", "12", "4", "2"]);
      assert.deepEqual(await counts.locator("svg").evaluateAll(icons => icons.map(icon => getComputedStyle(icon).color)),
        ["rgb(180, 83, 9)", "rgb(100, 116, 139)", "rgb(180, 83, 9)", "rgb(100, 116, 139)"]);
      assert.match(await counts.first().getAttribute("title"), lang === "ko" ? /휴무 승인대기 · 3건/ : /Đơn nghỉ chờ duyệt · 3 đơn/);
      const link = region.getByRole("link", { name: linkName, exact: true });
      assert.equal(await link.getAttribute("href"), "/notifications?view=work");
      assert.equal(await link.getAttribute("data-prefetch"), "false");
      assert.equal(await link.locator('svg[aria-hidden="true"]').count(), 1);
      // Every count opens its own work, whatever its notification is; at least 44 px to touch.
      const targets = counts.getByRole("link");
      assert.deepEqual(await targets.evaluateAll(links => links.map(link => link.getAttribute("href"))),
        ["/attendance/leave?date=2026-12-09&recordId=44", "/admin/ledger/settings?tab=partners&view=pending", "/admin/ledger/settings?tab=reserves", "/bar/keeping"]);
      assert.equal(await region.getByRole("link").count(), 6);
      assert.equal(await region.getByRole("link", { name: lang === "ko" ? /공휴일 미준비 · 2027/ : /Chưa chuẩn bị ngày lễ · 2027/ }).getAttribute("href"),
        "/admin/settings/store?tab=holidays&year=2027");
      assert.ok((await region.locator("a.mainTarget").evaluateAll(links => links.map(link => link.getBoundingClientRect()).map(box => Math.min(box.width, box.height)))).every(size => size >= 44));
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

const home = (page, lang = "ko") => page.getByRole("region", { name: lang === "ko" ? "업무 현황" : "Tình hình công việc" });
const shownCounts = region => region.getByRole("listitem").locator(":scope > * > span:not([class])").allTextContents();
const reads = (page, url) => page.evaluate(url => window.qa.requests.filter(row => row.url === url).length, url);
const enter = async page => {
  await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); });
  await page.getByText("Work", { exact: true }).waitFor();
  await page.evaluate(() => { window.qa.pathname = "/admin"; window.mount(); });
};

test("home hides stale leave work on mutation, account round trips, scope denial and logout", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const owner = { id: 1, role: "owner" };
    await open(page, owner);
    const region = home(page);
    await settleSummary(page, 0, owner, [0, 0, 0, 0]);
    await settle(page, 0, 3);
    await region.getByText("3", { exact: true }).waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event("baba_leave_work_changed")));
    await region.getByText("3", { exact: true }).waitFor({ state: "hidden" });
    await settle(page, 1, 0, 503);
    await region.getByText("일부 미확인", { exact: true }).waitFor();
    assert.deepEqual(await shownCounts(region), []);
    await setActor(page, { id: 2, role: "master" });
    await page.waitForFunction(url => window.qa.requests.filter(row => row.url === url)[2], leaveUrl);
    await setActor(page, owner);
    await page.waitForFunction(url => window.qa.requests.filter(row => row.url === url)[3], leaveUrl);
    await settleSummary(page, 2, owner, [0, 0, 0, 0]);
    await settle(page, 2, 88);
    await settle(page, 3, null);
    await region.getByText("일부 미확인", { exact: true }).waitFor();
    assert.doesNotMatch(await region.innerText(), /88|확인 필요 없음/);
    await page.evaluate(() => window.dispatchEvent(new Event("baba_leave_work_changed")));
    await page.waitForFunction(url => window.qa.requests.filter(row => row.url === url)[4], leaveUrl);
    await setActor(page, null);
    await settle(page, 4, 9);
    await region.waitFor({ state: "hidden" });
  } finally { await close(); }
});

test("the earlier work address opens the one center without a work read; the home reads once per scope", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    for (const [index, actor] of [
      { id: 1, role: "owner" }, { id: 3, role: "manager", part: "bar" }, { id: 4, role: "leader", part: "kitchen" }, { id: 5, role: "staff", part: "bar" },
    ].entries()) for (const query of ["view=work", ""]) {
      if (index === 0 && query) await open(page, actor, "ko", true);
      await page.evaluate(query => { window.qa.pathname = "/notifications"; window.qa.query = query; window.mount(); }, query);
      await setActor(page, actor);
      await page.getByRole("heading", { name: "알림센터", exact: true }).waitFor();
      for (const name of ["업무 현황", "알림 이력"]) assert.equal(await page.getByRole("link", { name, exact: true }).count(), 0);
      assert.equal(await home(page).count(), 0);
      assert.equal(await page.locator("[data-work-banner]").count(), 0);
    }
    assert.equal(await page.evaluate(urls => window.qa.requests.filter(row => urls.includes(row.url.split("?")[0])).length, [summaryUrl, leaveUrl]), 0);
    await setActor(page, { id: 3, role: "manager", part: "bar" });
    await page.evaluate(() => { window.qa.pathname = "/admin"; window.mount(); });
    for (const [index, actor] of [{ id: 3, role: "manager", part: "bar" }, { id: 4, role: "leader", part: "bar" }].entries()) {
      await setActor(page, actor);
      await page.waitForFunction(({ url, count }) => window.qa.requests.filter(row => row.url === url).length === count,
        { url: summaryUrl, count: index + 1 });
    }
    assert.equal(await reads(page, leaveUrl), 0);
    await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); });
    await page.waitForFunction(url => window.qa.requests.filter(row => row.url === url)[1].init.signal.aborted, summaryUrl);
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
      assert.deepEqual(await card.getByRole("listitem").locator(":scope > * > span:not([class])").allTextContents(), confirmed);
      assert.equal(await card.locator("[data-work-banner], [aria-expanded]").count(), 0);
      assert.equal(await card.getByRole("link", { name: "알림센터 바로가기" }).getAttribute("href"), "/notifications?view=work");
      assert.deepEqual(await page.evaluate(() => window.qa.requests.map(row => row.url).sort()), [summaryUrl, leaveUrl]);
    }
  } finally { await close(); }
});

test("home rejects stale A-B-A replies and never shows an older count after a failed read", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const owner = { id: 1, role: "owner" };
    const other = { id: 2, role: "master" };
    await open(page, owner, "vi");
    const region = home(page, "vi");
    await page.waitForFunction(url => window.qa.requests.some(row => row.url === url), summaryUrl);
    await setActor(page, other);
    await page.waitForFunction(url => window.qa.requests.filter(row => row.url === url).length === 2, summaryUrl);
    await setActor(page, owner);
    await settleSummary(page, 0, owner, [777, 0, 0, "out-of-season"]);
    await settleSummary(page, 1, other, [888, 0, 0, "out-of-season"]);
    await settleSummary(page, 2, owner, [13, 0, 0, "out-of-season"]);
    await region.getByText("13", { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator("body").innerText(), /777|888/);
    await enter(page);
    await settleSummary(page, 3, owner, ["failed", 2, 0, "out-of-season"]);
    await region.getByText("2", { exact: true }).waitFor();
    await region.getByText("Chưa xác nhận một số mục", { exact: true }).waitFor();
    assert.deepEqual(await shownCounts(region), ["2"]);
    await setActor(page, null);
    await region.waitFor({ state: "hidden" });
  } finally { await close(); }
});

test("reentry while a save is unresolved suppresses the unconfirmed result and does not refetch", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const owner = { id: 1, role: "owner" };
    await open(page, owner);
    const region = home(page);
    await settleSummary(page, 0, owner, [16, 0, 0, "out-of-season"]);
    await region.getByText("16", { exact: true }).waitFor();
    await page.evaluate(() => { window.qa.pathname = "/work"; window.mount(); void window.qaStartWrite(); });
    await region.waitFor({ state: "hidden" });
    await page.evaluate(() => { window.qa.pathname = "/admin"; window.mount(); });
    await settleSummary(page, 1, owner, [16, 0, 0, "out-of-season"]);
    await region.getByText("일부 미확인", { exact: true }).waitFor();
    await page.evaluate(() => window.qaFinishWrite());
    assert.equal(await reads(page, summaryUrl), 2);
    assert.deepEqual(await shownCounts(region), []);
    await enter(page);
    await settleSummary(page, 2, owner, [15, 0, 0, "out-of-season"]);
    await region.getByText("15", { exact: true }).waitFor();
  } finally { await close(); }
});

test("invalid HTTP 200 envelopes and malformed work items fail independently of verified zero and positive work", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    await page.clock.setFixedTime(new Date("2026-12-13T12:00:00+07:00"));
    const owner = { id: 1, role: "owner" };
    await open(page, owner, "vi");
    const region = home(page, "vi");
    const partial = region.getByText("Chưa xác nhận một số mục", { exact: true });
    await settleSummary(page, 0, owner, [12, 0, 0, 0]);
    await region.getByText("12", { exact: true }).waitFor();
    await enter(page);
    await settleSummary(page, 1, owner, [{ status: "ready", count: 9, checkedAt: "invalid date" }, 2, 0, "incomplete"]);
    await partial.waitFor();
    assert.deepEqual(await shownCounts(region), ["2"]);
    assert.equal(await region.getByText(/Chưa chuẩn bị ngày lễ/).count(), 0, "incomplete is not missing");
    await enter(page);
    await settleSummary(page, 2, owner, [null, -3, 1.5, 3], {
      units: { supplier: "alias", reserves: "allocation", bar: "wrong", holidays: "year" },
    });
    await partial.waitFor();
    assert.deepEqual(await shownCounts(region), []);
    for (const [i, malformed] of [
      { work: [] }, { identity: [1, "owner"] }, { dates: {} }, { holidayAccess: "read" },
      { units: null }, { ok: false },
    ].entries()) {
      await enter(page);
      await settleSummary(page, 3 + i, owner, [8, 0, 0, 0], malformed);
      await region.getByText("Không tải được", { exact: true }).waitFor();
      assert.deepEqual(await shownCounts(region), []);
      assert.equal(await region.getByText("Không cần kiểm tra", { exact: true }).count(), 0);
    }
    assert.equal(await reads(page, summaryUrl), 9);
  } finally { await close(); }
});

test("holiday preparation stays visible by role on the home at 320px", options, async () => {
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
      const line = home(page, lang).getByText(lang === "ko" ? /공휴일 미준비 · 2027/ : /Chưa chuẩn bị ngày lễ · 2027/);
      await line.waitFor();
      assert.match(await line.getAttribute("href"), /tab=holidays&year=2027$/);
      assert.equal((await line.innerText()).includes(lang === "ko" ? "조회 전용" : "Chỉ xem"), readOnly);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.equal(await reads(page, summaryUrl), 1);
    }
  } finally { await close(); }
});

test("only missing years appear on the home with one summary request", options, async () => {
  const { page, close } = await dashboardFixture();
  const actor = { id: 1, role: "owner", part: "kitchen" };
  try {
    for (const [date, lang, current, next, text] of [
      ["2027-01-15", "ko", { count: 1 }, "out-of-season", "공휴일 미준비 · 2027"],
      ["2027-06-15", "vi", { count: 0 }, "out-of-season", null],
      ["2027-11-15", "ko", { count: 1, holidayReview: true, holidayDifference: true }, 1, "공휴일 미준비 · 2028"],
    ]) {
      await page.reload();
      await page.setViewportSize({ width: lang === "vi" ? 1280 : 400, height: 780 });
      await page.clock.setFixedTime(new Date(`${date}T12:00:00+07:00`));
      await open(page, actor, lang);
      await settleSummary(page, 0, actor, [0, 0, 0, next], {
        currentHoliday: { status: "ready", checkedAt: "2027-01-01T00:00:00.000Z", ...current },
      });
      await settle(page, 0, 0);
      if (text) await page.getByText(text, { exact: false }).first().waitFor();
      if (!text) await page.getByText("Không cần kiểm tra", { exact: true }).waitFor();
      assert.equal(await page.getByText(/공휴일 미준비|Chưa chuẩn bị ngày lễ/).count(), text ? 1 : 0);
      assert.equal(await page.getByText(/공식 발표와 날짜 불일치|Cần xác minh công bố/).count(), 0);
      assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length, summaryUrl), 1);
    }
    await page.reload();
    await page.clock.setFixedTime(new Date("2027-07-01T12:00:00+07:00"));
    await open(page, actor, "ko");
    await settleSummary(page, 0, actor, [0, 0, 0, "out-of-season"], {
      currentHoliday: { status: "failed" },
    });
    await settle(page, 0, 0);
    await home(page).getByText("일부 미확인", { exact: true }).waitFor();
    assert.equal(await page.getByText(/공휴일 미준비/).count(), 0);
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length, summaryUrl), 1);
  } finally { await close(); }
});

test("crossing the 03:00 business-month boundary hides the old reserve action without another request", options, async () => {
  const { page, close } = await dashboardFixture();
  try {
    const owner = { id: 1, role: "owner" };
    await page.clock.setFixedTime(new Date("2026-12-01T02:59:59+07:00"));
    await open(page, owner);
    const region = home(page);
    await settleSummary(page, 0, owner, [2, 3, 0, 0]);
    await settle(page, 0, 0);
    await region.getByText("3", { exact: true }).waitFor();
    await page.clock.setFixedTime(new Date("2026-12-01T03:00:00+07:00"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await region.getByText("3", { exact: true }).waitFor({ state: "hidden" });
    await region.getByText("일부 미확인", { exact: true }).waitFor();
    assert.deepEqual(await shownCounts(region), ["2"]);
    assert.equal(await page.evaluate(url => window.qa.requests.filter(row => row.url.split("?")[0] === url).length, summaryUrl), 1);
  } finally { await close(); }
});
