import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { assertNameMarks, attendanceStubs, maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const css = readFileSync("components/work-banner/WorkBanner.module.css", "utf8");

test("compact common banners disclose details without reading or running an action at 320px", {
  skip: !process.env.PLAYWRIGHT_MODULE_PATH,
}, async () => {
  const fixture = await maintenanceFixture("tests/compact-work-banner-fixture", {
    "../tests/compact-work-banner-fixture": `const {createElement:h,Fragment}=require("react");
      const {WorkBannerGroup}=require("@/components/work-banner/WorkBannerGroup");
      exports.default=()=>h(WorkBannerGroup,{lang:"vi",collapseExtraInfo:true,items:[
        {id:"info",kind:"info",title:"Thông tin"},
        {id:"extra",kind:"info",title:"Thông tin bổ sung"},
        {id:"pending",kind:"pending",title:"Kiểm tra hồ sơ lưu giữ đang chờ xử lý",count:1200,
          description:"Lần kiểm tra gần nhất",
          details:"Chi tiết hồ sơ cần xác minh",
          sideAction:h("a",{href:"#details"},"Mở màn hình công việc")},
        {id:"failure",kind:"failure",title:"Không thể kiểm tra công việc",description:false,details:h(Fragment,null,[null,""])},
        {id:"urgent",kind:"urgent",title:"Sự cố vận hành khẩn cấp",
          action:h("button",{onClick:()=>{window.qa.action=true}},"Xử lý sự cố")},
      ]});`,
  }, { css });
  try {
    const { page } = fixture;
    await page.setViewportSize({ width: 320, height: 700 });
    await page.evaluate(() => window.mount());
    const banner = kind => page.locator(`[data-work-banner="${kind}"]`);
    await banner("urgent").waitFor();
    assert.equal(await banner("urgent").evaluate(node => getComputedStyle(node).backgroundColor), "rgb(254, 242, 242)");
    assert.equal(await banner("failure").evaluate(node => getComputedStyle(node).backgroundColor), "rgb(254, 242, 242)");
    assert.equal(await banner("failure").getByRole("button").count(), 0);
    assert.equal(await banner("pending").evaluate(node => getComputedStyle(node).backgroundColor), "rgb(255, 255, 255)");
    const details = banner("pending").getByText("Chi tiết hồ sơ cần xác minh");
    const pendingToggle = banner("pending").getByRole("button");
    assert.equal(await details.isVisible(), false);
    assert.equal(await banner("pending").getByRole("link").count(), 0);
    assert.equal(await banner("pending").getByText("Lần kiểm tra gần nhất").isVisible(), false);
    await pendingToggle.press("Enter");
    assert.equal(await details.isVisible(), true);
    assert.equal(await banner("pending").getByText("Lần kiểm tra gần nhất").isVisible(), true);
    await pendingToggle.press("Space");
    assert.equal(await details.isVisible(), false);
    assert.equal(await banner("pending").getByRole("link").count(), 0);
    assert.equal(await pendingToggle.evaluate(node => node === document.activeElement), true);
    await pendingToggle.press("Enter");
    await banner("pending").getByRole("link").click();
    assert.equal(new URL(page.url()).hash, "#details");
    await banner("urgent").locator("button[aria-expanded=false]").press("Enter");
    assert.equal(await page.evaluate(() => window.qa.action), undefined);
    await banner("urgent").getByRole("button", { name: "Xử lý sự cố", exact: true }).click();
    assert.equal(await page.evaluate(() => window.qa.action), true);
    assert.equal(await page.getByText("Thông tin bổ sung", { exact: true }).isVisible(), false);
    await page.getByRole("button", { name: "Xem thêm thông tin" }).click();
    assert.equal(await page.getByText("Thông tin bổ sung", { exact: true }).isVisible(), true);
    assert.equal(await page.evaluate(() => window.qa.requests.length), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  } finally {
    await fixture.close();
  }
});
const stubs = {
  ...attendanceStubs,
  "./bulk-payroll-payment.module.css": "module.exports={};",
  "@/lib/auth/client-session": "exports.attendanceFetch=(...args)=>window.qa.fetch(...args);",
  "@/lib/supabase/auth": `exports.getUser=()=>JSON.parse(localStorage.getItem("baba_user"));
    exports.isAdmin=(user=exports.getUser())=>["owner","master"].includes(user?.role);`,
  "@/components/attendance/AttendanceBonusProgressBadge": "module.exports=()=>null;",
};

async function start(page, { lang, width, role, query }) {
  await page.setViewportSize({ width, height: 850 });
  await page.reload();
  await page.evaluate(({ lang, role, query }) => {
    localStorage.setItem("baba_user", JSON.stringify({ id: 9, role, is_active: true }));
    window.qa.lang = lang;
    window.qa.query = query;
    window.qa.router.push = url => { window.qa.pushed = url; };
    window.fetch = window.qa.fetch;
    window.mount();
  }, { lang, role, query });
}

async function answer(page, path, data, status = 200, occurrence = 0) {
  await page.waitForFunction(({ path, occurrence }) =>
    window.qa.requests.filter(r => r.url.startsWith(path) && !r.replied).length > occurrence, { path, occurrence });
  await page.evaluate(({ path, occurrence, data, status }) => {
    const request = window.qa.requests.filter(r => r.url.startsWith(path) && !r.replied)[occurrence];
    request.replied = true;
    request.resolve(Response.json(data, { status }));
  }, { path, occurrence, data, status });
}

async function verifyLayout(page, banner, file) {
  const box = await banner.boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= page.viewportSize().width);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  if (process.env.BABA_05D_SCREENSHOTS) {
    mkdirSync(process.env.BABA_05D_SCREENSHOTS, { recursive: true });
    await banner.screenshot({ path: `${process.env.BABA_05D_SCREENSHOTS}/${file}.png` });
  }
}

const user = { id: 41, name: "Fixture Employee", username: "fixture", is_active: true };
const checkout = { id: 501, user_id: user.id, user, work_date: "2026-11-30",
  check_in_at: "2026-11-30T09:00:00Z", auto_close_at: "2026-11-30T18:00:00Z" };
const earlyLeave = { ...checkout, id: 502, work_date: "2026-12-01", rawEarlyLeaveMinutes: 23,
  effectiveEarlyLeaveMinutes: 13, effectiveScheduleStart: "16:00", effectiveScheduleEnd: "01:00",
  actualCheckOutAt: "2026-12-01T17:35:00Z", peerAverageCheckOutAt: "2026-12-01T17:55:00Z" };
const clearReviews = { ok: true, unresolvedOpenRecords: [], earlyLeaveReviewRecords: [] };

const gin = { name: "Sông Cái Floral Gin", unit: "Chai", required: 0.0714, available: 0, shortage: 0.0714, restore: 0, reasons: ["shortage"] };
const posEntries = [
  { businessDate: "2026-12-21", receiptId: 9613, refNo: "2601008261", execution: "held", reasons: ["shortage"],
    items: [{ ...gin, name: "Blue Label 750ml", required: 1, available: 2, shortage: 0, reasons: [] }, gin] },
  { businessDate: "2026-12-20", receiptId: 9601, refNo: "2601008250", execution: "held", reasons: ["quantityUnknown", "blocked"],
    items: [{ ...gin, name: "Yamayaki 12", required: 1, available: null, shortage: null, reasons: ["quantityUnknown", "blocked"] }] },
];
const posText = {
  ko: { title: "POS 재고 확인 필요", unknown: "미확인", selected: "선택 영업일", days: [
    "2026-12-21 · 영수증 1건Sông Cái Floral Gin 외 1개 · 재고 부족", "2026-12-20 · 영수증 1건Yamayaki 12 · 수량 미확인 / 차감 보류"] },
  vi: { title: "Cần kiểm tra tồn kho POS", unknown: "Chưa xác minh", selected: "Ngày kinh doanh đã chọn", days: [
    "2026-12-21 · 1 hóa đơnSông Cái Floral Gin và 1 mặt hàng khác · Thiếu hàng", "2026-12-20 · 1 hóa đơnYamayaki 12 · Chưa rõ số lượng / Tạm dừng trừ kho"] },
};

for (const [lang, width] of ["ko", "vi"].flatMap(lang => [320, 390, 1280].map(width => [lang, width])))
test(`POS inventory renders receipt groups and verified shortages without extra reads on disclosure: ${lang} ${width}px`, options, async () => {
  const fixture = await maintenanceFixture("components/sales/PosInventoryWorkBanner.tsx", {}, {
    exportName: "PosInventoryWorkBanner", css,
  });
  const endpoint = "/api/admin/sales/inventory-deductions/work-status";
  const longName = "Nguyên liệu có tên hiển thị rất dài " + "TênKhôngCóKhoảngTrắng".repeat(6);
  const shortItem = { name: longName, unit: "kg", required: 4, available: 1, shortage: 3, restore: 0, reasons: ["shortage"] };
  const unknownItem = { name: "제품 B", unit: null, required: 2, available: null, shortage: null, restore: null, reasons: ["quantityUnknown"] };
  const entries = [
    { businessDate: "2026-12-05", receiptId: 51, refNo: "POS-51", execution: "held", reasons: ["shortage"], items: [shortItem, unknownItem] },
    { businessDate: "2026-12-05", receiptId: 52, refNo: "POS-52", execution: "available", reasons: ["rollback"],
      items: [{ ...shortItem, name: "제품 C", shortage: 0, available: 9, restore: 2, reasons: ["rollback"] }] },
    { businessDate: "2026-12-04", receiptId: 53, refNo: null, execution: "unconfirmed", reasons: ["quantityUnknown"], items: [unknownItem] },
  ];
  try {
    const { page } = fixture;
    {
      // 17:37 in Vietnam, whatever zone the device is in.
      await page.clock.setFixedTime(new Date("2026-12-24T10:37:27Z"));
      await page.setViewportSize({ width, height: 850 });
      await page.reload();
      await page.evaluate(lang => {
        localStorage.setItem("baba_user", JSON.stringify({ id: 9, role: "owner" }));
        window.fetch = window.qa.fetch;
        window.mount({ mode: "admin", lang, businessDate: "2026-12-05" });
      }, lang);
      await answer(page, endpoint, { ok: true, status: { scope: "admin", count: 3, waitingCount: 0, entries } });
      const banner = page.locator('[data-work-banner="pending"]');
      await banner.waitFor();
      const collapsedHeight = (await banner.boundingBox()).height;
      const toggle = banner.locator(".toggle");
      await toggle.focus();
      await toggle.press("Enter");
      const days = banner.locator("summary");
      assert.equal(await days.count(), 2);
      await days.first().press("Enter");
      await days.last().click();
      assert.equal(await banner.getByText(longName, { exact: true }).isVisible(), true);
      assert.equal(await banner.getByText(lang === "ko" ? "처리 보류" : "Đang tạm dừng xử lý", { exact: true }).isVisible(), true);
      assert.equal(await banner.getByText(lang === "ko" ? "처리 조건 충족" : "Đủ điều kiện xử lý", { exact: true }).isVisible(), true);
      assert.equal(await banner.getByText(lang === "ko" ? "처리 가능 여부 확인 필요" : "Cần xác minh khả năng xử lý", { exact: true }).isVisible(), true);
      assert.equal(await banner.locator('[data-work-detail="shortage"] dd').textContent(), "3 kg");
      assert.equal(await banner.getByText("2 kg", { exact: true }).isVisible(), true);
      assert.equal(await banner.getByRole("link", { name: "POS-51" }).getAttribute("href"),
        "/admin/sales/receipts?receiptId=51&businessDate=2026-12-05");
      const edges = await banner.evaluate(element => ({
        icon: element.querySelector(".icon").getBoundingClientRect().left,
        details: element.querySelector(".details").getBoundingClientRect().left,
      }));
      assert.equal(edges.details, edges.icon);
      await verifyLayout(page, banner, `pos-inventory-${lang}-${width}`);
      await toggle.click();
      assert.equal((await banner.boundingBox()).height, collapsedHeight);
      assert.equal(await page.evaluate(() => window.qa.requests.length), 1);
      await toggle.click();
      const refresh = banner.getByRole("button", { name: lang === "ko" ? "다시 조회" : "Tải lại", exact: true });
      await refresh.click();
      // 11-A: a day without the selected business date, a real 0 beside a shortage and an unknown stock.
      await answer(page, endpoint, { ok: true, status: { scope: "admin", count: 2, waitingCount: 0, entries: posEntries } });
      await banner.getByText("Yamayaki 12").first().waitFor({ state: "attached" });
      await verifyLayout(page, banner, `pos-11a-${lang}-${width}-days`);
      for (const day of await days.all()) if (!await day.evaluate(node => node.parentElement.open)) await day.click({ position: { x: 5, y: 5 } });
      await verifyLayout(page, banner, `pos-11a-${lang}-${width}-items`);
      const t = posText[lang];
      assert.ok((await banner.locator(".title").textContent()).startsWith(`${t.title} · 2`));
      assert.deepEqual(await days.allTextContents(), t.days);
      assert.equal(await banner.getByText(t.selected).count(), 0);
      assert.deepEqual(await banner.locator("dd").allTextContents(),
        ["1 Chai", "2 Chai", "0 Chai", "0.071 Chai", "0 Chai", "0.071 Chai", "1 Chai", t.unknown, t.unknown]);
      const time = banner.locator("time");
      assert.equal((await time.textContent()).trim(), "17:37 ICT");
      assert.equal(await time.getAttribute("datetime"), "2026-12-24T10:37:27.000Z");
      const button = await refresh.boundingBox(), area = await banner.locator(".details").boundingBox(), read = await time.boundingBox();
      assert.ok(Math.abs(button.x + button.width - area.x - area.width) < 1 && read.x < button.x &&
        read.y >= button.y && read.y + read.height <= button.y + button.height, "the refresh is at the right, beside the time");
      await refresh.click();
      await answer(page, endpoint, {}, 503);
      const failure = page.locator('[data-work-banner="failure"]');
      await failure.waitFor();
      assert.equal((await failure.locator("time").textContent()).trim(), "24/12 17:37 ICT", "an earlier result is dated");
      assert.equal(await banner.isVisible(), true);
      await page.evaluate(() => {
        localStorage.setItem("baba_user", JSON.stringify({ id: 10, role: "owner" }));
        window.dispatchEvent(new Event("baba_user_updated"));
      });
      await banner.waitFor({ state: "hidden" });
      await answer(page, endpoint, { ok: true, status: { scope: "admin", count: 0, waitingCount: 0, entries: [] } });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.locator("[data-work-banner]").count(), 0);
      assert.equal(await page.evaluate(() => window.qa.requests.length), 4);
    }
  } finally {
    await fixture.close();
  }
});

test("POS inventory reuses the pending read on focus and refreshes across close and scope changes", options, async () => {
  const fixture = await maintenanceFixture("tests/pos-work-refresh-fixture", {
    "../tests/pos-work-refresh-fixture": `const {createElement}=require("react");
      const {PosInventoryWorkBanner}=require("@/components/sales/PosInventoryWorkBanner");
      window.logout=require("@/lib/auth/session-logout-fence").beginSessionLogout;
      exports.default=props=>createElement(PosInventoryWorkBanner,props);`,
  }, { css });
  const endpoint = "/api/admin/sales/inventory-deductions/work-status";
  const waiting = { ok: true, status: { scope: "part", count: 0, waitingCount: 1, entries: [
    { businessDate: "2026-12-20", execution: "unconfirmed", reasons: ["waiting"], items: [] },
  ] } };
  try {
    const { page } = fixture;
    const banner = page.locator('[data-work-banner="pending"]');
    const failure = page.locator('[data-work-banner="failure"]');
    const mount = refreshKey => page.evaluate(key => window.mount({ mode: "part", lang: "ko", refreshKey: key }), refreshKey);
    const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const focus = async () => {
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await frame();
    };
    const aborted = () => page.evaluate(() => window.qa.requests.map(request => request.init.signal.aborted));
    const waitForReads = count => page.waitForFunction(count => window.qa.requests.length === count, count);

    await page.evaluate(() => {
      localStorage.setItem("baba_user", JSON.stringify({ id: 9, role: "leader", part: "bar" }));
      window.fetch = window.qa.fetch;
    });
    await mount(0);
    await waitForReads(1);
    await focus();
    await focus();
    assert.deepEqual(await aborted(), [false]);
    await answer(page, endpoint, waiting);
    await banner.waitFor();

    await focus();
    await waitForReads(2);
    await banner.locator(".toggle").click();
    await banner.getByRole("button", { name: "다시 조회", exact: true }).click();
    await waitForReads(3);
    await mount(1);
    await waitForReads(4);
    assert.deepEqual((await aborted()).slice(1), [true, true, false]);
    // The fixture can deliver canceled responses to exercise the component's own scope fence.
    await answer(page, endpoint, {}, 503);
    await answer(page, endpoint, {}, 503);
    await focus();
    assert.equal(await failure.count(), 0);
    assert.deepEqual((await aborted()).slice(1), [true, true, false]);
    await answer(page, endpoint, {}, 503);
    await failure.waitFor();
    assert.equal(await banner.isVisible(), true);

    await focus();
    await waitForReads(5);
    await page.evaluate(() => {
      localStorage.setItem("baba_user", JSON.stringify({ id: 9, role: "leader", part: "kitchen" }));
      window.dispatchEvent(new Event("baba_user_updated"));
    });
    await waitForReads(6);
    assert.deepEqual((await aborted()).slice(4), [true, false]);
    await banner.waitFor({ state: "hidden" });
    await answer(page, endpoint, waiting);
    await focus();
    assert.equal(await banner.count(), 0);
    assert.equal((await aborted()).length, 6);
    await answer(page, endpoint, {}, 503);
    await failure.locator(".toggle").click();
    await failure.getByText("현재 건수 확인 불가").waitFor();
    await focus();
    await waitForReads(7);
    await page.evaluate(() => window.logout());
    await frame();
    assert.equal((await aborted())[6], true);
    await answer(page, endpoint, waiting);
    await focus();
    assert.equal(await page.locator("[data-work-banner]").count(), 0);
    assert.equal((await aborted()).length, 7);
  } finally {
    await fixture.close();
  }
});

test("pending suppliers keep their exact registration links and long names at 320px", options, async () => {
  const stylesheet = "@/app/(protected)/admin/partners/partners.module.css";
  const fixture = await maintenanceFixture("components/partners/PartnerSettingsPanel.tsx", {
    [stylesheet]: "module.exports=new Proxy({}, {get:(_,key)=>key==='__esModule'?false:key});",
    "@/components/PartnerForm": "module.exports=()=>null;",
    "@/components/PartnerSubtypeManager": "module.exports=()=>null;",
    "@/components/partners/DuplicatePartnerNotice": "module.exports=()=>null;",
    "@/components/bar/keeping/KeepingUi": "exports.BarSheet=()=>null;",
  }, { css: readFileSync(new URL("../app/(protected)/admin/partners/partners.module.css", import.meta.url), "utf8") });
  try {
    const { page } = fixture;
    await page.setViewportSize({ width: 320, height: 850 });
    const supplierName = "Nhà cung cấp " + "TênDàiKhôngCóKhoảngTrắng".repeat(7);
    const dominantInventoryGroup = { ko: "주방 소모품 그룹", vi: "Nhóm vật tư cho nhà bếp" };
    for (const lang of ["ko", "vi"]) {
      await page.reload();
      await page.evaluate(lang => {
        window.fetch = window.qa.fetch;
        window.mount({ view: "pending", lang });
      }, lang);
      await answer(page, "/api/admin/partners", { partners: [], partnerSubtypes: [], fundAccounts: [], supplierAliases: [
        { id: 41, supplierName, status: "pending", inventoryCount: 123, activeInventoryCount: 119, dominantInventoryGroup },
        { id: 42, supplierName: "Ignored Supplier", status: "ignored", inventoryCount: 1, activeInventoryCount: 1 },
      ] });
      const row = page.locator('a[href="/admin/partners/candidates/41"]');
      await row.waitFor();
      assert.equal(await row.locator("strong").textContent(), supplierName);
      assert.equal(await row.getByText(dominantInventoryGroup[lang], { exact: true }).isVisible(), true);
      assert.match(await row.innerText(), lang === "ko" ? /품목 123 · 비활성 4/ : /123 mặt hàng · ngừng 4/);
      assert.equal(await page.locator('a[href="/admin/partners/candidates/42"]').count(), 0);
      await row.focus();
      assert.equal(await page.evaluate(() => document.activeElement.getAttribute("href")), "/admin/partners/candidates/41");
      assert.equal(await page.evaluate(() => window.qa.requests.length), 1);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
  } finally {
    await fixture.close();
  }
});

test("POS close detail shows the receipt date and held dates without reading or closing on disclosure", options, async () => {
  const fixture = await maintenanceFixture("tests/pos-close-detail-fixture", {
    "../tests/pos-close-detail-fixture": `const React=require('react');
      const Panel=require('@/components/sales/PosBusinessDayClosePanel').default;
      exports.default=()=>React.createElement(Panel,{businessDate:'2026-12-05',refreshKey:0,
        onClosed:async()=>{},onBusyChange:()=>{},onSelectBusinessDate:date=>{window.qa.selectedDate=date;}});`,
  }, { css });
  try {
    const { page } = fixture;
    for (const lang of ["ko", "vi"]) {
      await start(page, { lang, width: 320, role: "owner", query: "" });
      await answer(page, "/api/admin/sales/close-status?businessDate=2026-12-05", {
        ok: true, businessPhase: "past", sourceValid: true, canClose: false,
        pendingPayments: { count: 2 }, pendingHoldDates: ["2026-12-04", "2026-12-03"],
        ledgerProjection: { status: "matched" },
      });
      const pending = page.locator("[data-work-banner]").filter({ has: page.locator('a[href="/admin/sales/receipts?businessDate=2026-12-05"]') });
      const held = page.locator("[data-work-banner]").filter({ has: page.locator('button time[datetime="2026-12-04"]') });
      await pending.locator(".toggle").press("Enter");
      await pending.getByRole("link").waitFor();
      assert.equal(await pending.locator("time").textContent(), "2026-12-05");
      await held.locator(".toggle").click();
      assert.equal(await page.evaluate(() => window.qa.requests.length), 1);
      await held.getByRole("button", { name: "2026-12-04", exact: true }).click();
      assert.equal(await page.evaluate(() => window.qa.selectedDate), "2026-12-04");
      assert.deepEqual(await page.evaluate(() => window.qa.requests.map(r => r.init?.method ?? "GET")), ["GET"]);
      await verifyLayout(page, pending, `pos-pending-${lang}-320`);
    }
  } finally {
    await fixture.close();
  }
});

test("attendance groups unique server reviews across months and drops stale or partial results", options, async () => {
  const fixture = await maintenanceFixture("app/(protected)/admin/payroll/attendance/page.tsx", {
    ...stubs, "@/lib/common/business-time": `exports.getBusinessDate=()=>"2026-12-10";
      exports.formatVietnamTime=iso=>iso?new Date(iso).toISOString().slice(11,16):"-";`,
    "@/components/attendance/useMonthlyAttendanceSummary": `exports.useMonthlyAttendanceSummary=()=>new Map();
      exports.invalidateMonthlyAttendanceSummary=month=>{window.qa.invalidated=month;};`,
  }, { css });
  try {
    const { page } = fixture;
    const employee = { ...user, role: "staff", part: "hall" };
    for (const [lang, width, role] of [["ko", 320, "owner"], ["vi", 320, "master"], ["vi", 1280, "master"]]) {
      await start(page, { lang, width, role, query: "month=2026-12" });
      await answer(page, "/api/attendance/users", { ok: true, users: [employee] });
      await answer(page, "/api/attendance/records", { ok: true, records: [] });
      await answer(page, "/api/attendance/admin", {
        ok: true, unresolvedOpenRecords: [checkout, { ...checkout, id: 505 }],
        earlyLeaveReviewRecords: [earlyLeave],
      });
      const banner = page.locator('[data-work-banner="pending"]');
      await banner.waitFor();
      const partHeader = page.locator('[data-work-banner="pending"] + div > div:first-child > div:first-child');
      const gap = () => partHeader.evaluate(header =>
        header.getBoundingClientRect().top - header.parentElement.parentElement.previousElementSibling.getBoundingClientRect().bottom);
      assert.equal(await gap(), 12);
      assert.match(await banner.locator(".title").textContent(), lang === "ko" ? /근태 확인 필요 · 2건/ : /Cần kiểm tra chấm công · 2 mục/);
      await banner.locator('button[aria-expanded=false]').click();
      assert.equal(await gap(), 12);
      assert.equal(await banner.getByText(user.name, { exact: true }).count(), 2);
      await verifyLayout(page, banner, `attendance-${lang}-${width}`);
      await banner.getByText(lang === "ko" ? "상세보기" : "Xem chi tiết", { exact: true }).first().click();
      assert.match(await page.evaluate(() => window.qa.pushed), /\/41\?month=2026-12&date=2026-12-01$/);
      assert.equal(await page.evaluate(() => window.qa.requests.length), 3);

      await banner.getByRole("button", { name: lang === "ko" ? "유효 13분 적용" : "Áp dụng 13 phút hiệu lực", exact: true }).click();
      await page.waitForFunction(() => window.qa.requests.some(r => r.init?.method === "POST"));
      assert.deepEqual(await page.evaluate(() => JSON.parse(window.qa.requests.find(r => r.init?.method === "POST").init.body)),
        { action: "resolve_early_leave", attendance_id: 502, selection: "use_effective", lang });
      await answer(page, "/api/attendance/admin", { ok: true });
      await answer(page, "/api/attendance/admin", { ...clearReviews, unresolvedOpenRecords: [checkout] });
      await answer(page, "/api/attendance/users", { ok: true, users: [employee] });
      await answer(page, "/api/attendance/records", { ok: true, records: [] });
      await page.waitForFunction(() => document.querySelector("[data-work-banner] .title")?.textContent.includes("1"));
      assert.equal(await page.evaluate(() => window.qa.invalidated), "2026-12");
      await page.waitForFunction(() => [...document.querySelectorAll("button")].some(button => button.textContent.trim() === "‹" && !button.disabled));

      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await answer(page, "/api/attendance/admin", { ok: true, unresolvedOpenRecords: [] });
      await page.getByRole("alert").waitFor();
      assert.equal(await banner.count(), 0);
      await page.getByRole("button", { name: lang === "ko" ? "다시 조회" : "Thử lại", exact: true }).click();
      await answer(page, "/api/attendance/admin", clearReviews);
      await page.getByRole("alert").waitFor({ state: "hidden" });
      assert.equal(await banner.count(), 0);
      const employeeCard = page.getByRole("button", { name: new RegExp(user.name) });
      assert.equal(await employeeCard.evaluate(button => {
        const partList = button.closest("div[style*='gap: 12px']");
        const monthHeader = partList.previousElementSibling;
        return partList.getBoundingClientRect().top - monthHeader.getBoundingClientRect().bottom
          - parseFloat(getComputedStyle(monthHeader).marginBottom);
      }), 0);
    }
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForFunction(() => window.qa.requests.filter(r => !r.replied).length === 1);
    await page.evaluate(() => {
      localStorage.removeItem("baba_user");
      window.dispatchEvent(new Event("baba_session_expired"));
    });
    await answer(page, "/api/attendance/admin", { ...clearReviews, unresolvedOpenRecords: [checkout] });
    await page.waitForFunction(() => !document.querySelector("[data-work-banner]"));
  } finally {
    await fixture.close();
  }
});

test("payroll banner filters paid and resolved candidates, opens the shared review window, and rejects older months", options, async () => {
  const fixture = await maintenanceFixture("app/(protected)/admin/payroll/page.tsx", {
    ...stubs,
    "@/components/employee/EmployeeNameWithLevel": "exports.EmployeeLevelDisabledBadgeScope=({children})=>children;",
    "@/components/payroll/CompensationCard": `const React=require("react");
      exports.CombinedPartTotal=()=>null;
      exports.payrollExtraWorkAnchorId=id=>"payroll-extra-work-"+id;
      exports.CompensationCard=({employee,expanded})=>expanded?React.createElement("div",{id:exports.payrollExtraWorkAnchorId(employee.userId),tabIndex:-1},"Review card"):null;`,
  }, { css });
  const employee = {
    userId: 41, name: user.name, username: user.username, part: "hall", role: "staff",
    calculationStatus: "requires_review", contract: { payType: "monthly", calculationBasis: "attendance" },
    payment: null, warningCodes: ["CONTRACT_OVERLAP"], tax: { status: "requires_review", warningCodes: ["TAX_POLICY_MISSING"] },
    amounts: { combinedSalary: 1, currentAmount: 1, netPayoutAmount: 1 },
    partTimeExtraWork: [
      { attendanceRecordId: 1, status: "review_required" },
      { attendanceRecordId: 1, status: "review_required" },
      { attendanceRecordId: 2, status: "stale" },
      { attendanceRecordId: 3, status: "approved" },
      { attendanceRecordId: 4, status: "rejected" },
    ],
  };
  const month = "2026-12";
  const overview = { ok: true, month, future: false, paymentBatch: null, employees: [
    employee, { ...employee, userId: 42, name: "Paid Employee", payment: { user_id: 42, payment_status: "paid" } },
  ] };
  const endpoint = "/api/admin/payroll/overview?month=";
  try {
    const { page } = fixture;
    for (const [lang, width, role] of [["ko", 1280, "owner"], ["vi", 390, "master"], ["ko", 320, "owner"], ["vi", 320, "master"]]) {
      await start(page, { lang, width, role, query: `month=${month}` });
      await answer(page, endpoint + month, overview);
      const banner = page.locator('[data-work-banner="pending"]').filter({
        hasText: lang === "ko" ? "급여 검토 필요" : "Cần kiểm tra lương",
      });
      await banner.waitFor();
      assert.match(await banner.locator(".title").textContent(), lang === "ko" ? /1명/ : /1 người/);
      assert.equal(await page.getByText(/추가근무 확인 필요|Cần kiểm tra làm thêm giờ/).count(), 0, "extra work has no banner of its own");
      await banner.locator('button[aria-expanded=false]').click();
      assert.equal(await banner.getByText("Paid Employee").count(), 0);
      await banner.getByRole("button", { name: lang === "ko" ? /Fixture Employee · 추가근무 검토 2건 \(재검토 1\)$/ : /Fixture Employee · Duyệt làm thêm giờ 2 mục \(cần duyệt lại 1\)$/ }).waitFor();
      await verifyLayout(page, banner, `extra-work-${lang}-${width}`);
      await banner.getByRole("button", { name: /Fixture Employee/ }).click();
      // 11-B2: the window reads this employee's records only. Both are settled meanwhile, so the month is read once more on closing.
      const extraWork = "/api/admin/payroll/part-time-extra-work?attendanceIds=1,2";
      await page.getByRole("dialog").waitFor();
      await answer(page, extraWork, { ok: true, reviews: [] });
      await page.getByRole("dialog").getByText(lang === "ko" ? /^2건은/ : /^2 mục/).waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await answer(page, endpoint + month, overview);
      const review = page.locator('[data-work-banner="pending"]').filter({
        hasText: lang === "ko" ? "급여 검토 필요" : "Cần kiểm tra lương",
      });
      await review.locator(".toggle").click();
      assert.equal(await page.getByText(/보험·TNCN 회계 확인 대기|Chờ kế toán xác nhận BH\/TNCN/).count(), 0);
      assert.match(await review.locator(".title").textContent(), lang === "ko" ? /1명/ : /1 người/);
      await review.getByText(lang === "ko" ? "공통 세무 정책" : "Chính sách thuế chung", { exact: true }).waitFor();
      assert.equal(await review.getByText(lang === "ko" ? "영향 1명" : "Ảnh hưởng 1 người", { exact: true }).count(), 1);
      assert.equal(await review.getByText(lang === "ko" ? "TNCN 정책이 설정되지 않았습니다." : "Chưa thiết lập chính sách TNCN.", { exact: true }).count(), 1);
      assert.equal(await review.getByRole("link").count(), 1);
      assert.match(await review.getByRole("link").getAttribute("href"), /userId=41/);
      assert.equal(await review.getByRole("button", { name: /Fixture Employee/ }).count(), 1, "only the extra work window, without a card button");
      assert.equal(await review.getByText("Paid Employee").count(), 0);
      await verifyLayout(page, review, `payroll-review-${lang}-${width}`);
      assert.equal(await page.evaluate(() => window.qa.requests.length), 3);
      const next = page.getByRole("button", { name: lang === "ko" ? "다음 달" : "Tháng sau" });
      await next.click();
      await page.waitForFunction(() => window.qa.requests.length === 4);
      await next.click();
      await answer(page, endpoint + "2027-02", { ...overview, month: "2027-02", employees: [] });
      await answer(page, endpoint + "2027-01", { ...overview, month: "2027-01" });
      assert.equal(await banner.count(), 0);
      await next.click();
      await answer(page, endpoint + "2027-03", { ...overview, month: "2027-03", employees: [{ ...employee, partTimeExtraWork: null }] });
      await page.getByRole("alert").waitFor();
      assert.equal(await banner.count(), 0);
    }
    for (const role of ["manager", "leader", "staff"]) {
      await start(page, { lang: "ko", width: 390, role, query: `month=${month}` });
      assert.equal(await page.locator("[data-work-banner]").count(), 0);
      assert.equal(await page.evaluate(() => window.qa.requests.length), 0);
    }
  } finally {
    await fixture.close();
  }
});

test("employee settings use one opened employee's effective records and keep applicability independent", options, async () => {
  const fixture = await maintenanceFixture("app/(protected)/admin/users/page.tsx", {
    ...stubs,
    "@/components/payroll/EmployeePayrollSettingsPanel": "module.exports=()=>null; module.exports.isDirectorManagedInsurance=()=>false;",
    "@/components/payroll/useEmployeeBenefitStatus": 'exports.useEmployeeBenefitStatus=()=>({status:()=>({state:"loading"}),reload:()=>{}});',
  }, { css });
  const employee = {
    ...user, part: "hall", role: "staff", birth_date: null, hire_date: "2020-01-01", termination_date: null,
    is_system_account: false, attendance_tracking_enabled: true, payroll_eligible_override: null,
    levelInfo: { eligible: false, displayLabel: null },
  };
  const contract = { effectiveFrom: "2020-01-01", effectiveTo: null, payType: "monthly",
    calculationBasis: "attendance", baseSalary: 1000000, fixedRaiseAmount: 0 };
  const scheduled = { ...contract, effectiveFrom: "2099-02-01" };
  const schedule = { ...contract, startTime: "16:00", endTime: "01:00" };
  const endpoint = "/api/admin/payroll/contracts?userId=";
  try {
    const { page } = fixture;
    const cases = [
      { lang: "ko", width: 390, role: "owner", target: employee, history: [scheduled], workSchedules: [], expected: ["급여계약 누락", "근무 스케줄 누락"] },
      { lang: "vi", width: 390, role: "master", target: { ...employee, payroll_eligible_override: false }, history: [], workSchedules: [], expected: ["Thiếu lịch làm việc"] },
      { lang: "ko", width: 1280, role: "owner", target: { ...employee, attendance_tracking_enabled: false }, history: [], workSchedules: [], expected: ["급여계약 누락"] },
      { lang: "vi", width: 1280, role: "master", target: employee, history: [contract, scheduled], workSchedules: [schedule] },
      { lang: "ko", width: 390, role: "owner", target: { ...employee, hire_date: "2099-01-01" }, history: [], workSchedules: [] },
      { lang: "vi", width: 390, role: "master", target: { ...employee, is_active: false, termination_date: "2021-01-01" }, history: [], workSchedules: [] },
    ];
    for (const [index, row] of cases.entries()) {
      await start(page, { ...row, query: "userId=41&section=payroll" });
      await answer(page, "/api/admin/users", { ok: true, users: [row.target, { ...employee, id: 42 }] });
      await answer(page, "/api/admin/payroll/overview?", {
        ok: true, month: await page.evaluate(() => window.qa.requests.find(r => r.url.includes("overview?"))?.url.split("=")[1]),
        employees: [],
      });
      await answer(page, endpoint + "41", { ok: true, current: row.history.includes(contract) ? contract : null,
        scheduled: row.history.includes(scheduled) ? scheduled : null, history: row.history, workSchedules: row.workSchedules });
      const banner = page.locator('[data-work-banner="pending"]');
      if (row.expected) {
        await banner.waitFor();
        assert.match(await banner.locator(".title").textContent(), row.lang === "ko" ? /직원 설정 확인 필요 · 1명/ : /Cần hoàn tất thiết lập nhân viên · 1 người/);
        assert.deepEqual(await banner.locator(".details li > strong").allTextContents(), row.expected);
        if (index < 2) {
          assert.equal(await banner.getByRole("button", { name: row.lang === "ko" ? "근무시간 설정" : "Mở giờ làm việc" }).count(), 0);
          await banner.locator("button[aria-expanded=false]").press("Enter");
          await verifyLayout(page, banner, `employee-${row.lang}-${row.width}`);
          await page.setViewportSize({ width: 320, height: 850 });
          await verifyLayout(page, banner, `employee-${row.lang}-320`);
          await banner.getByRole("button", { name: row.lang === "ko" ? "근무시간 설정" : "Mở giờ làm việc" }).click();
          assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("type")), "time");
        }
      } else {
        await page.waitForFunction(() => !document.body.textContent.includes("급여계약 조회 중") && !document.body.textContent.includes("Đang tải hợp đồng"));
        assert.equal(await banner.count(), 0);
      }
      assert.deepEqual(await page.evaluate(() => window.qa.requests.filter(r => r.url.includes("/contracts?")).map(r => r.url)), [endpoint + "41"]);
      if (index === 0) {
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await answer(page, endpoint + "41", { ok: true, history: [], current: null });
        await banner.waitFor({ state: "hidden" });
        await page.getByRole("button", { name: "다시 시도" }).click();
        await answer(page, endpoint + "41", { ok: true, history: [contract], current: contract, workSchedules: [schedule] });
        await banner.waitFor({ state: "hidden" });
      }
    }
  } finally {
    await fixture.close();
  }
});

const SHOTS = ".local/employee-display-ux-fix02/shots", WIDE = "Nguyễn Hoàng Phương Trinh Bảo";
const sizes = ["ko", "vi"].flatMap(lang => [320, 390, 1280].map(width => [lang, width]));
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

test("employee management: same-named employees are told apart and no label is cut, KO/VI at 320, 390 and 1280 px", options, async () => {
  const real = { ...stubs }; delete real["@/components/employee/EmployeeNameWithLevel"];
  const fixture = await maintenanceFixture("app/(protected)/admin/users/page.tsx", { ...real,
    "@/components/payroll/EmployeePayrollSettingsPanel": "module.exports=()=>null; module.exports.isDirectorManagedInsurance=()=>false;",
    "@/components/payroll/useEmployeeBenefitStatus": 'exports.useEmployeeBenefitStatus=()=>({status:()=>({state:"loading"}),reload:()=>{}});' }, { css: css + "*{box-sizing:border-box}" });
  const row = (id, name, full_name, extra = {}) => ({ id, name, full_name, username: `u${id}`, part: "hall", role: "staff", birth_date: null, hire_date: "2020-01-01", termination_date: null,
    is_active: true, is_system_account: false, attendance_tracking_enabled: true, payroll_eligible_override: null, levelInfo: { eligible: false, displayLabel: null }, ...extra });
  const users = [row(30, "giang", "Nguyễn Thị Giang"), row(33, "giang", "Hà Thị Giang"), row(41, "An", "Lê Văn An"), row(42, "An", "Lê Thị An"), row(51, WIDE, `Trần ${WIDE}`), row(52, WIDE, null), row(70, "Nhon", null)];
  try {
    const { page } = fixture; mkdirSync(SHOTS, { recursive: true });
    for (const [lang, width] of sizes) {
      await start(page, { lang, width, role: "owner", query: "" });
      await answer(page, "/api/admin/users", { ok: true, users });
      for (const name of ["giang (Nguyễn)", "giang (Hà)", "An (Lê Văn An)", "An (Lê Thị An)", `${WIDE} (Trần)`, `${WIDE} (#52)`, "Nhon"]) {
        const shown = page.getByText(name, { exact: true }).first(); await shown.waitFor();
        assert.equal(await shown.evaluate(n => getComputedStyle(n).display !== "inline" && n.scrollWidth > n.clientWidth + 1), false, `${lang} ${width} ${name} is cut`);
      }
      await assertNameMarks(page, ["giang (Nguyễn)", "giang (Hà)", "An (Lê Văn An)", "An (Lê Thị An)", `${WIDE} (Trần)`, `${WIDE} (#52)`], `${lang} ${width}`);
      assert.ok(await fits(page), `${lang} ${width}`);
      await page.screenshot({ path: `${SHOTS}/users-${lang}-${width}.png`, fullPage: true });
    }
  } finally { await fixture.close(); }
});

test("past payroll run: same-named employees by stored ID in the list, differences and audit; the stored records stay as they are", options, async () => {
  const fixture = await maintenanceFixture("components/payroll/PayrollRunLedgerView.tsx", { "./PartTimeExtraWorkSection.module.css": "module.exports={};" }, { css: "*{box-sizing:border-box}" });
  const paid = (id, user_id, employee_name, difference_amount) => ({ id, user_id, employee_name, part_snapshot: "hall", position_snapshot: null, payment_status: "paid", calculated_net_amount: 5000000,
    actual_paid_amount: 5000000 + difference_amount, difference_amount, difference_reason: difference_amount ? "QA" : null, payment_date: "2026-11-10", fund_account_id: 1, paid_at: "2026-11-10T05:00:00Z", calculation_snapshot: {}, paid_actor: null });
  const employees = [paid(1, 30, "giang", 100000), paid(2, 33, "giang", 200000), paid(3, 70, "Nhon", 0), paid(4, 51, WIDE, 0), paid(5, 52, WIDE, 0)];
  const ledger = { runId: "1", run: { id: 1, payroll_month: "2026-10-01", status: "completed", target_employee_count: 5, paid_employee_count: 5, calculated_net_total: 25000000, actual_paid_total: 25300000,
    difference_total: 300000, employee_insurance_total: 0, employer_insurance_total: 0 }, employees, allocations: [], residuals: [], fundAccounts: [{ id: 1, code: "store_cash", display_name: "Cash" }],
    audit: [{ id: 1, action: "employee_paid", reason: null, created_at: "2026-11-10T05:00:00Z", employee_payment_id: 2, after_snapshot: { user_id: 33, employee_name: "giang" } }], mealAllowanceEligibleUserIds: [] };
  try {
    const { page } = fixture; mkdirSync(SHOTS, { recursive: true });
    for (const [lang, width] of sizes) {
      await page.setViewportSize({ width, height: 850 }); await page.reload();
      await page.evaluate(([ledger, lang]) => { window.qa.ledger = ledger; window.qa.before = JSON.stringify(ledger); window.mount({ ledger, lang }); }, [ledger, lang]);
      const panel = page.getByRole("tabpanel"), tabs = page.getByRole("tab"); await panel.waitFor();
      for (const group of await panel.locator("button[aria-expanded=false]").all()) await group.click();
      let text = await panel.innerText();
      for (const name of ["giang (#30)", "giang (#33)", "Nhon", `${WIDE} (#51)`, `${WIDE} (#52)`]) assert.ok(text.includes(name), `${lang} ${width} ${name}`);
      await assertNameMarks(page, ["giang (#30)", "giang (#33)", `${WIDE} (#51)`, `${WIDE} (#52)`], `${lang} ${width}`);
      assert.ok(await fits(page), `${lang} ${width}`);
      await page.screenshot({ path: `${SHOTS}/payroll-run-${lang}-${width}.png`, fullPage: true });
      await tabs.nth(1).click(); text = await panel.innerText();
      assert.ok(text.includes("giang (#30)") && text.includes("giang (#33)"));
      await tabs.nth(2).click(); assert.ok((await panel.innerText()).includes("giang (#33)"));
      assert.equal(await page.evaluate(() => JSON.stringify(window.qa.ledger) === window.qa.before && window.qa.requests.length === 0), true);
    }
  } finally { await fixture.close(); }
});

test("BAR zone: the assignee keeps the label of the staff list, KO/VI at 320, 390 and 1280 px", options, async () => {
  const fixture = await maintenanceFixture("app/(protected)/bar/page.tsx", {
    "@/lib/supabase/auth": stubs["@/lib/supabase/auth"], "@/lib/styles/ui": 'module.exports=require("../lib/styles/ui");',
    "@/lib/bar/client-auth": "exports.fetchBarApi=(...args)=>window.qa.fetch(...args);exports.handleBarApiUnauthorized=async()=>false;",
    "@/components/bar/BarZoneMap": 'module.exports=({onSelect})=>require("react").createElement("button",{id:"zone",onClick:()=>onSelect({code:"A1",kind:"storage"})},"A1");',
    "@/components/bar/BarZoneMapModal": "module.exports=()=>null;", "@/components/bar/BarZoneOverviewLogs": "module.exports=()=>null;", "@/components/bar/BarZoneEditModal": "module.exports=()=>null;",
  }, { css: "*{box-sizing:border-box}" });
  const levelInfo = { eligible: false, level: null };
  const zone = { id: 1, code: "A1", kind: "storage", selectableForKeeping: false, noteKo: null, noteVi: null, imagePath: null, imageUrl: null, imageUpdatedAt: null, activeKeepingCount: 0,
    assignee: { id: 33, name: "giang", isActive: true, colorKey: "blue", levelInfo }, isActive: true, version: 1, updatedAt: "2026-12-01T00:00:00Z" };
  try {
    const { page } = fixture; mkdirSync(SHOTS, { recursive: true });
    for (const [lang, width] of sizes) {
      await start(page, { lang, width, role: "owner", query: "" });
      await answer(page, "/api/bar/zones", { ok: true, zones: [zone] });
      await answer(page, "/api/bar/staff", { ok: true, staff: [{ id: 33, name: "giang (Hà)", role: "staff", part: "bar", colorKey: null, levelInfo }] });
      await page.locator("#zone").click(); await page.getByText("giang (Hà)", { exact: true }).waitFor();
      await assertNameMarks(page, ["giang (Hà)"], `${lang} ${width}`);
      assert.ok(await fits(page), `${lang} ${width}`);
      await page.screenshot({ path: `${SHOTS}/bar-${lang}-${width}.png` });
    }
  } finally { await fixture.close(); }
});
