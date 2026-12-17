import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { attendanceStubs, maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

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
  "@/lib/auth/client-session": "exports.attendanceFetch=(...args)=>window.qa.fetch(...args);",
  "@/lib/supabase/auth": `exports.getUser=()=>JSON.parse(localStorage.getItem("baba_user"));
    exports.isAdmin=(user=exports.getUser())=>["owner","master"].includes(user?.role);`,
  "@/components/attendance/AttendanceBonusProgressBadge": "module.exports=()=>null;",
};

async function start(page, { lang, width, role, query }) {
  await page.setViewportSize({ width, height: 850 });
  await page.reload();
  await page.evaluate(({ lang, role, query }) => {
    localStorage.setItem("baba_user", JSON.stringify({ id: 9, role }));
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

test("payroll banner filters paid and resolved candidates, opens the review card, and rejects older months", options, async () => {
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
  const overview = { ok: true, month, future: false, employees: [
    employee, { ...employee, userId: 42, name: "Paid Employee", payment: { payment_status: "paid" } },
  ] };
  const endpoint = "/api/admin/payroll/overview?month=";
  try {
    const { page } = fixture;
    for (const [lang, width, role] of [["ko", 1280, "owner"], ["vi", 390, "master"]]) {
      await start(page, { lang, width, role, query: `month=${month}` });
      await answer(page, endpoint + month, overview);
      const banner = page.locator('[data-work-banner="pending"]');
      await banner.waitFor();
      assert.match(await banner.locator(".title").textContent(), lang === "ko" ? /추가근무 확인 필요 · 2건/ : /Cần kiểm tra làm thêm giờ · 2 mục/);
      assert.match(await banner.locator(".description").textContent(), lang === "ko" ? /미검토 1건 · 재검토 1건/ : /Chưa duyệt 1 · Cần duyệt lại 1/);
      await banner.locator('button[aria-expanded=false]').click();
      assert.equal(await banner.getByText("Paid Employee").count(), 0);
      await verifyLayout(page, banner, `extra-work-${lang}-${width}`);
      await banner.getByRole("button", { name: /Fixture Employee/ }).click();
      await page.waitForFunction(() => document.activeElement?.id === "payroll-extra-work-41");
      assert.equal(await page.evaluate(() => window.qa.requests.length), 1);
      const next = page.getByRole("button", { name: lang === "ko" ? "다음 달" : "Tháng sau" });
      await next.click();
      await page.waitForFunction(() => window.qa.requests.length === 2);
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
      { lang: "ko", width: 390, role: "owner", target: employee, history: [scheduled], workSchedules: [], expected: /급여계약 누락 · 근무 스케줄 누락/ },
      { lang: "vi", width: 390, role: "master", target: { ...employee, payroll_eligible_override: false }, history: [], workSchedules: [], expected: /^Thiếu lịch làm việc$/ },
      { lang: "ko", width: 1280, role: "owner", target: { ...employee, attendance_tracking_enabled: false }, history: [], workSchedules: [], expected: /^급여계약 누락$/ },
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
        assert.match(await banner.locator(".description").textContent(), row.expected);
        if (index < 2) {
          assert.equal(await banner.getByRole("button", { name: row.lang === "ko" ? "근무시간 설정" : "Mở giờ làm việc" }).count(), 0);
          await banner.locator("button[aria-expanded=false]").press("Enter");
          await verifyLayout(page, banner, `employee-${row.lang}-${row.width}`);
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
