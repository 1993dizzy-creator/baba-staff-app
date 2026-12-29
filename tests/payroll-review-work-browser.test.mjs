import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { assertNameMarks, maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

const css = ["components/work-banner/WorkBanner.module.css", "components/payroll/PartTimeExtraWorkSection.module.css"]
  .map(file => readFileSync(file, "utf8")).join("\n");
const stubs = {
  "@/components/Container": "module.exports=({children})=>children;",
  "@/components/LoadingState": "module.exports=()=>null;",
  "@/components/employee/EmployeeNameWithLevel": `const React=require("react");exports.__esModule=true;
    exports.default=({name})=>React.createElement("span",null,name);
    exports.EmployeeLevelDisabledBadgeScope=({children})=>children;`,
  // A link keeps the prefetch it was given, which a plain anchor would drop.
  "next/link": 'module.exports=({children,prefetch,...props})=>require("react").createElement("a",{...props,"data-prefetch":String(prefetch)},children);',
  // Bulk payment reads its own availability; these tests count the page's requests.
  "@/components/payroll/BulkPayrollPayment": "module.exports=()=>null;",
  "./bulk-payroll-payment.module.css": 'module.exports=new Proxy({}, { get: (_, key) => key === "__esModule" ? false : key });',
  "./PartTimeExtraWorkSection.module.css": 'module.exports=new Proxy({}, { get: (_, key) => key === "__esModule" ? false : key });',
};
const skip = !process.env.PLAYWRIGHT_MODULE_PATH;
const month = "2026-11";
const overviewUrl = (monthValue = month) => `/api/admin/payroll/overview?month=${monthValue}`;
const extraUrl = "/api/admin/payroll/part-time-extra-work";
const paymentUrl = "/api/admin/payroll/payments";
const candidate = {
  attendanceRecordId: 11, businessDate: "2026-11-15", candidateMinutes: 60, candidateAmount: 100,
  status: "review_required", sourceHash: "fixture-source",
};
const employee = (userId, name, extra = {}) => ({
  userId, name, username: `fixture-${userId}`, part: "hall", position: null, role: "staff", birthDate: null,
  levelInfo: { eligible: false }, levelApplication: { status: "not_applicable" },
  contract: { payType: "hourly", calculationBasis: "attendance" },
  amounts: {
    combinedSalary: 1000, contractSalary: 1000, contractBaseSalary: 1000, contractMonthlyEquivalent: 1000,
    fixedRaiseAmount: 0, levelRaiseAmount: 0, currentAmount: 1000, workAppliedAmount: 1000,
    netPayoutAmount: 1000, preInsurancePayoutAmount: 1000, partTimeExtraWorkAmount: 0,
    incentiveAmount: 0, incentiveCount: 0, penaltyAmount: 0, penaltyCount: 0, advanceAmount: 0, advanceCount: 0,
  },
  tax: { status: "not_applicable", warningCodes: [] },
  recognizedMinutes: 60, recognizedWorkdays: 1, insuranceEnrolled: false,
  adjustments: [], automaticIncentives: [], partTimeExtraWork: [], calculationStatus: "calculable",
  payment: null, batchId: null, batchStatus: null, warningCodes: [], calculationHash: "qa-hash",
  ...extra,
});
const review = (extra = {}) => employee(41, "Review Employee", {
  warningCodes: ["CONTRACT_OVERLAP", "CONTRACT_OVERLAP", "PART_TIME_EXTRA_WORK_REVIEW_REQUIRED", "CALCULATION_FAILED"],
  calculationStatus: "requires_review", partTimeExtraWork: [candidate], ...extra,
});
const snapshot = (employees, monthValue = month, fields = {}) =>
  ({ ok: true, month: monthValue, future: false, monthClosed: true, employees, paymentBatch: null, ...fields });

async function run(callback, lang = "ko", replaced = stubs) {
  const { page, close } = await maintenanceFixture("app/(protected)/admin/payroll/page.tsx", replaced, { css });
  try {
    await page.setViewportSize({ width: 320, height: 820 });
    await page.clock.setFixedTime(new Date("2026-12-10T06:00:00Z"));
    await page.evaluate(({ lang, month }) => {
      localStorage.setItem("baba_user", JSON.stringify({ id: 1, role: lang === "ko" ? "owner" : "master" }));
      window.qa.lang = lang;
      window.qa.query = `month=${month}`;
      window.qa.pathname = "/admin/payroll";
      window.fetch = window.qa.fetch;
      window.mount();
    }, { lang, month });
    const request = async (index, url, method = "GET") => {
      await page.waitForFunction(index => Boolean(window.qa.requests[index]), index);
      const [actualUrl, actualMethod, body] = await page.evaluate(index => {
        const req = window.qa.requests[index];
        return [req.url, req.init?.method ?? "GET", req.init?.body ? JSON.parse(req.init.body) : null];
      }, index);
      assert.deepEqual([actualUrl, actualMethod], [url, method]);
      return body;
    };
    const reply = (index, body, status = 200) => page.evaluate(({ index, body, status }) => {
      window.qa.requests[index].resolve(Response.json(body, { status }));
    }, { index, body, status });
    const count = () => page.evaluate(() => window.qa.requests.length);
    const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const banner = page.locator('[data-work-banner="pending"]').filter({ hasText: lang === "ko" ? "급여 검토 필요" : "Cần kiểm tra lương" });
    const extra = page.locator('[data-work-banner="pending"]').filter({ hasText: lang === "ko" ? "추가근무 확인 필요" : "Cần kiểm tra làm thêm giờ" });
    const openReview = async () => {
      await banner.locator("button[aria-expanded]").click();
      await banner.locator('li[data-review-user="41"] button:not([aria-haspopup])').press("Enter");
      await page.waitForFunction(() => document.activeElement.id === "payroll-review-41");
    };
    await callback({ page, request, reply, count, frame, banner, extra, openReview });
  } finally {
    await close();
  }
}

for (const lang of ["ko", "vi"]) {
  test(`${lang} at 320px: extra work is in the one review banner and keyboard navigation opens the employee card`, { skip }, async () => {
    await run(async ({ page, request, reply, count, banner, extra, openReview }) => {
      await request(0, overviewUrl());
      assert.equal(await banner.count(), 0);
      const paid = employee(42, "Paid Employee", { payment: { user_id: 42, payment_status: "paid", actual_paid_amount: 1000 } });
      await reply(0, snapshot([review(), paid]));
      await banner.waitFor();
      assert.match(await banner.locator(".title").textContent(), lang === "ko" ? /1명/ : /1 người/);
      assert.equal(await extra.count(), 0, "no banner of its own");
      const filter = page.getByRole("button", { name: lang === "ko" ? /^확인 필요/ : /^Cần kiểm tra \d/ });
      await filter.click();
      await openReview();
      assert.equal(await filter.getAttribute("aria-pressed"), "true");
      assert.equal(await banner.locator("li[data-work-detail=item]").count(), 1);
      assert.equal(await banner.getByRole("link").getAttribute("href"), "/admin/users?userId=41&section=payroll&sheet=contract");
      assert.equal(await banner.locator("button button, button a").count(), 0);
      const box = await banner.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= 320);
      assert.equal(await count(), 1);
      assert.equal(await page.getByRole("dialog").count(), 0);
    }, lang);
  });
}

test("extra-work writes invalidate F3 and an earlier read cannot restore stale reasons", { skip }, async () => {
  await run(async ({ page, request, reply, count, frame, banner, extra, openReview }) => {
    await request(0, overviewUrl());
    await reply(0, snapshot([review()]));
    await openReview();
    const section = page.getByRole("region", { name: "추가근무" });
    await section.getByRole("button", { name: /전체 내역 펼치기/ }).click();
    const approve = section.getByRole("button", { name: "승인", exact: true });
    await approve.click();
    assert.deepEqual(await request(1, extraUrl, "POST"), {
      month, attendanceRecordId: 11, decision: "approved", sourceHash: "fixture-source",
    });
    assert.equal(await banner.count(), 0);
    await reply(1, { ok: false, code: "PAYROLL_EXTRA_WORK_STALE" }, 409);
    await page.getByRole("button", { name: "다시 조회", exact: true }).click();
    await request(2, overviewUrl());
    await approve.click();
    await request(3, extraUrl, "POST");
    await reply(3, { ok: true });
    await request(4, overviewUrl());
    await reply(2, snapshot([review()]));
    await frame();
    assert.equal(await banner.count(), 0);
    await reply(4, snapshot([employee(41, "Review Employee", { partTimeExtraWork: [{ ...candidate, status: "approved" }] })]));
    await page.getByText("승인 시간").waitFor();
    assert.equal(await banner.count(), 0);
    const cancel = section.getByRole("button", { name: "결정 취소", exact: true });
    page.once("dialog", dialog => dialog.accept("QA reason"));
    await cancel.click();
    assert.deepEqual(await request(5, extraUrl, "DELETE"), { attendanceRecordId: 11, cancellationReason: "QA reason" });
    await reply(5, { ok: true });
    await request(6, overviewUrl());
    await reply(6, snapshot([review()]));
    await banner.waitFor();
    assert.equal(await count(), 7);
  });
});

test("old month write cannot refresh a returned month; old account and malformed results stay out", { skip }, async () => {
  await run(async ({ page, request, reply, count, frame, banner, openReview }) => {
    await request(0, overviewUrl());
    await reply(0, snapshot([review()]));
    await openReview();
    const section = page.getByRole("region", { name: "추가근무" });
    await section.getByRole("button", { name: /전체 내역 펼치기/ }).click();
    await section.getByRole("button", { name: "거절", exact: true }).click();
    await request(1, extraUrl, "POST");
    await page.getByRole("button", { name: "다음 달" }).click();
    await request(2, overviewUrl("2026-12"));
    await page.getByRole("button", { name: "이전 달" }).click();
    await request(3, overviewUrl());
    await reply(2, snapshot([review({ name: "Late month" })], "2026-12"));
    await reply(3, snapshot([review()]));
    await frame();
    assert.equal(await banner.count(), 0);
    await reply(1, { ok: true });
    await frame();
    assert.equal(await count(), 4);
    await page.getByRole("button", { name: "다시 조회", exact: true }).click();
    await request(4, overviewUrl());
    await page.evaluate(() => {
      for (const profile of [{ id: 2, role: "master" }, { id: 1, role: "owner" }]) {
        localStorage.setItem("baba_user", JSON.stringify(profile));
        window.dispatchEvent(new Event("baba_user_updated"));
      }
    });
    await request(5, overviewUrl());
    await reply(5, snapshot([review({ warningCodes: undefined })]));
    await page.getByText("급여 검토 업무 집계 확인 불가").waitFor();
    await reply(4, snapshot([review({ name: "Late account" })]));
    await frame();
    assert.equal(await banner.count(), 0);
    assert.equal(await page.getByText("Late account").count(), 0);
    assert.equal(await count(), 6);
  });
});

test("payment input correction and unknown result reuse existing checks and lock out old review work", { skip }, async () => {
  await run(async ({ page, request, reply, count, banner }) => {
    await request(0, overviewUrl());
    const ready = employee(42, "Payment Employee");
    await reply(0, snapshot([review(), ready]));
    await banner.waitFor();
    await page.getByRole("button", { name: /홀.*2/ }).click();
    await page.getByRole("button", { name: /Payment Employee/ }).click();
    await page.getByRole("button", { name: "급여 지급", exact: true }).click();
    await request(1, "/api/admin/payroll/fund-accounts");
    await reply(1, { accounts: [{ id: 1, code: "store_cash", display_name: "QA fund" }], defaultFundAccountId: 1 });
    const submit = page.getByRole("button", { name: "지급", exact: true });
    await submit.click();
    const initial = await request(2, paymentUrl, "POST");
    assert.equal(initial.userId, 42);
    assert.equal(await banner.count(), 0);
    await reply(2, { ok: false, code: "INVALID_PAYMENT" }, 400);
    await banner.waitFor();
    await submit.click();
    assert.deepEqual(await request(3, paymentUrl, "POST"), initial);
    await page.evaluate(() => window.qa.requests[3].reject(new Error("QA connection lost")));
    await request(4, "/api/admin/payroll/runs");
    await reply(4, { ok: true, runs: [{ id: 8, payroll_month: `${month}-01` }] });
    await request(5, "/api/admin/payroll/runs/8");
    await reply(5, { ok: true, employees: [{ user_id: 42, payment_status: "paid" }] });
    await request(6, overviewUrl());
    assert.equal(await banner.count(), 0);
    await reply(6, { ok: false }, 500);
    await page.getByRole("button", { name: "급여 목록 다시 조회", exact: true }).waitFor();
    assert.equal(await submit.count(), 0);
    assert.equal(await banner.count(), 0);
    assert.equal(await count(), 7);
  });
});

test("adjustment and payment cancellation keep their existing routes and each uses one fresh Overview", { skip }, async () => {
  await run(async ({ page, request, reply, count, banner, openReview }) => {
    const paymentBatch = { id: 8, status: "paying", target_employee_count: 2, paid_employee_count: 1 };
    const pendingEmployee = review({ batchId: 8, batchStatus: "paying", payment: { user_id: 41, payment_status: "unpaid" } });
    const paid = employee(42, "Paid Employee", {
      batchId: 8, batchStatus: "paying",
      payment: { user_id: 42, payment_status: "paid", actual_paid_amount: 1000, calculated_net_amount: 1000 },
    });
    const body = snapshot([pendingEmployee, paid], month, { paymentBatch });
    await request(0, overviewUrl());
    await reply(0, body);
    await openReview();
    await page.getByRole("button", { name: /^이번 달 반영/ }).click();
    await page.getByRole("button", { name: /^인센티브/ }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel(/💰 금액/).fill("200");
    await dialog.getByLabel(/사유 \(필수\)/).fill("QA reason");
    await dialog.getByRole("button", { name: "인센티브 추가", exact: true }).click();
    const adjustment = await request(1, "/api/admin/payroll/adjustments", "POST");
    assert.equal(adjustment.userId, 41);
    assert.equal(adjustment.month, month);
    assert.equal(await banner.count(), 0);
    await reply(1, { ok: true }, 201);
    await request(2, overviewUrl());
    await reply(2, body);
    await banner.waitFor();
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("button", { name: /Paid Employee/ }).click();
    await page.getByRole("button", { name: "지급 내역 확인", exact: true }).click();
    await request(3, "/api/admin/payroll/fund-accounts");
    await reply(3, { accounts: [] });
    await dialog.getByRole("button", { name: "지급 취소", exact: true }).click();
    await dialog.getByLabel(/취소 사유 \(필수\)/).fill("QA cancel");
    await dialog.getByRole("button", { name: "지급 취소 실행", exact: true }).click();
    assert.deepEqual(await request(4, paymentUrl, "PATCH"), { runId: 8, userId: 42, reason: "QA cancel" });
    assert.equal(await banner.count(), 0);
    await reply(4, { ok: true });
    await request(5, overviewUrl());
    await reply(5, body);
    await banner.waitFor();
    assert.equal(await count(), 6);
  });
});

test("shared tax policy reasons show the affected count and link to cards without an unverified settings link", { skip }, async () => {
  await run(async ({ page, request, reply, count, banner }) => {
    const tax = { status: "requires_review", warningCodes: ["TAX_POLICY_MISSING"] };
    await request(0, overviewUrl());
    await reply(0, snapshot([
      review({ warningCodes: tax.warningCodes, tax, partTimeExtraWork: [] }),
      review({ userId: 42, name: "Another Employee", warningCodes: tax.warningCodes, tax, partTimeExtraWork: [] }),
    ]));
    await banner.locator("button[aria-expanded]").click();
    assert.match(await banner.locator(".title").textContent(), /2명/);
    await banner.getByText("공통 세무 정책", { exact: true }).waitFor();
    assert.equal(await banner.getByText(/영향 2명/).count(), 1);
    assert.equal(await banner.getByRole("link").count(), 0);
    await banner.getByRole("button", { name: /Another Employee/ }).click();
    await page.waitForFunction(() => document.activeElement.id === "payroll-review-42");
    assert.equal(await count(), 1);
  });
});

for (const reentry of ["account", "route"]) {
  test(`outstanding write survives ${reentry} reentry and a pre-settlement Overview`, { skip }, async () => {
    await run(async ({ page, request, reply, count, banner, extra, openReview }) => {
      const ownRows = [review(), employee(42, "Payment Employee")];
      const foreign = review({ userId: 48, name: "Master account employee" });
      await request(0, overviewUrl());
      await reply(0, snapshot(ownRows));
      await openReview();
      const section = page.getByRole("region", { name: "추가근무" });
      await section.getByRole("button", { name: /전체 내역 펼치기/ }).click();
      await section.getByRole("button", { name: "승인", exact: true }).click();
      await request(1, extraUrl, "POST");
      let readIndex = 2;
      const profile = profile => page.evaluate(profile => {
        localStorage.setItem("baba_user", JSON.stringify(profile));
        window.dispatchEvent(new Event("baba_user_updated"));
      }, profile);
      if (reentry === "account") {
        await profile({ id: 2, role: "master" });
        await request(readIndex, overviewUrl());
        await reply(readIndex++, snapshot([foreign]));
        await banner.locator("button[aria-expanded]").click();
        await banner.getByText("Master account employee", { exact: false }).waitFor();
        assert.equal(await banner.getByText("Review Employee", { exact: false }).count(), 0);
        await profile({ id: 1, role: "owner" });
      } else {
        await page.evaluate(() => window.leave());
        await page.getByRole("button", { name: "이전 달" }).waitFor({ state: "detached" });
        await page.evaluate(() => window.mount());
      }
      await request(readIndex, overviewUrl());
      await reply(readIndex++, snapshot(ownRows));
      await page.getByRole("button", { name: /홀.*2/ }).click();
      assert.equal(await page.getByRole("button", { name: /Master account employee/ }).count(), 0);
      assert.equal(await banner.count(), 0);
      assert.equal(await extra.count(), 0);
      await page.getByRole("button", { name: /Payment Employee/ }).click();
      assert.equal(await page.getByRole("button", { name: "목록 조회 후 지급 가능" }).isDisabled(), true);
      await reply(1, { ok: true });
      await page.getByRole("button", { name: "다시 조회", exact: true }).waitFor();
      assert.equal(await count(), readIndex);
      assert.equal(await banner.count(), 0);
      assert.equal(await extra.count(), 0);
      await page.getByRole("button", { name: "다시 조회", exact: true }).click();
      await request(readIndex, overviewUrl());
      await reply(readIndex++, snapshot(ownRows));
      await banner.waitFor();
      assert.equal(await extra.count(), 0);
      assert.equal(await page.getByRole("button", { name: "급여 지급", exact: true }).isEnabled(), true);
      assert.equal(await count(), readIndex);
    });
  });
}

test("discarded Overview after a write keeps both banners hidden and payment locked through reread failure", { skip }, async () => {
  await run(async ({ page, request, reply, frame, count, banner, extra, openReview }) => {
    const rows = [review(), employee(42, "Payment Employee")];
    await request(0, overviewUrl());
    await reply(0, snapshot(rows));
    await openReview();
    const section = page.getByRole("region", { name: "추가근무" });
    await section.getByRole("button", { name: /전체 내역 펼치기/ }).click();
    const approve = section.getByRole("button", { name: "승인", exact: true });
    await approve.click();
    await request(1, extraUrl, "POST");
    assert.equal(await banner.count(), 0);
    assert.equal(await extra.count(), 0);
    await reply(1, { ok: false, code: "PAYROLL_EXTRA_WORK_STALE" }, 409);
    await page.getByRole("button", { name: "다시 조회", exact: true }).click();
    await request(2, overviewUrl());
    await approve.click();
    await request(3, extraUrl, "POST");
    await reply(3, { ok: false, code: "PAYROLL_EXTRA_WORK_DECISION_FAILED" }, 500);
    await section.getByText("PAYROLL_EXTRA_WORK_DECISION_FAILED", { exact: true }).waitFor();
    await reply(2, snapshot(rows));
    await page.getByRole("button", { name: "다시 조회", exact: true }).waitFor();
    await page.getByRole("button", { name: /Payment Employee/ }).click();
    const locked = page.getByRole("button", { name: "목록 조회 후 지급 가능" });
    assert.equal(await locked.isDisabled(), true);
    assert.equal(await banner.count(), 0);
    assert.equal(await extra.count(), 0);
    await page.getByRole("button", { name: "다시 조회", exact: true }).click();
    await request(4, overviewUrl());
    await reply(4, { ok: false }, 500);
    await page.getByText(/실시간 급여를 불러오지 못했습니다/).waitFor();
    await frame();
    assert.equal(await locked.isDisabled(), true);
    assert.equal(await banner.count(), 0);
    assert.equal(await extra.count(), 0);
    assert.equal(await count(), 5);
  });
});

// 11-B3-C: one banner for payroll and tax reasons, over the same employees as the filter.
// A stored profile that is wrong keeps its ID; nobody having registered one has neither.
const taxed = (userId, name, ...warningCodes) => employee(userId, name, { tax: { status: "requires_review", warningCodes, taxProfileId: userId, profileSnapshot: { id: userId } } });
const unregistered = { status: "requires_review", warningCodes: ["TAX_PROFILE_REQUIRES_REVIEW"], taxProfileId: null, profileSnapshot: null };
for (const lang of ["ko", "vi"]) {
  const ko = lang === "ko";
  test(`${lang}: tax exceptions share the review banner, one row per employee, at 320, 390 and 1280px`, { skip }, async () => {
    await run(async ({ page, request, reply, count, banner, extra }) => {
      const rows = [
        review({ name: "Trần Thị Mai Phương", tax: { status: "requires_review", warningCodes: ["TAX_PROFILE_REQUIRES_REVIEW", "TAX_PROFILE_REQUIRES_REVIEW"] } }),
        taxed(42, "Nguyễn Hoàng Minh Khôi", "OVERTIME_TAX_EXEMPTION_REQUIRES_REVIEW"),
        taxed(43, "Lê An", "TAX_POLICY_MISSING"), taxed(44, "Võ Bình", "TAX_POLICY_MISSING"),
        employee(45, "Zero Tax", { tax: { status: "calculated", warningCodes: [], employeePitDeductionAmount: 0 } }),
        employee(46, "No Check Out", { calculationStatus: "requires_review", warningCodes: ["MISSING_CHECK_OUT"], reviewDates: { MISSING_CHECK_OUT: [`${month}-03`, `${month}-09`] } }),
      ];
      await request(0, overviewUrl());
      await reply(0, snapshot(rows));
      await banner.waitFor();
      assert.equal(await page.locator("[data-work-banner]").count(), 1, "payroll review only");
      assert.match(await banner.locator(".title").textContent(), ko ? /5명/ : /5 người/);
      assert.equal(await extra.count(), 0);
      await banner.locator("button[aria-expanded]").click();
      assert.equal(await banner.getByText(ko ? "TNCN 정책이 설정되지 않았습니다." : "Chưa thiết lập chính sách TNCN.", { exact: true }).count(), 1);
      assert.equal(await banner.getByText(ko ? "영향 2명" : "Ảnh hưởng 2 người", { exact: true }).count(), 1);
      for (const name of ["Trần Thị Mai Phương", "Nguyễn Hoàng Minh Khôi", "Lê An", "Võ Bình"]) {
        assert.equal(await banner.getByText(name, { exact: true }).count(), 1, name);
      }
      const mai = banner.locator("li").filter({ hasText: "Trần Thị Mai Phương" }).first();
      assert.equal(await mai.getByRole("link").count(), 2, "contract and TNCN are told apart in one row");
      assert.equal(await mai.getByRole("button", { name: ko ? /추가근무 검토 1건$/ : /Duyệt làm thêm giờ 1 mục$/ }).count(), 1, "extra work opens its own window");
      // One reason: the whole row is the way there, and nothing repeats the name or adds a plain card button.
      const absent = banner.locator('li[data-review-user="46"]');
      assert.deepEqual(await absent.locator("strong, [data-review-line]").allTextContents(), ["No Check Out", ko ? "퇴근기록 누락 2일 · 11/3, 11/9" : "Thiếu giờ ra 2 ngày · 03/11, 09/11"]);
      assert.equal(await banner.getByRole("button", { name: /^(카드|Hồ sơ)$/ }).count(), 0);
      assert.equal(await banner.locator("[data-review-user] a > svg, [data-review-user] button > svg").count(), await banner.locator("[data-review-user] a, [data-review-user] button").count());
      assert.equal(await banner.getByText(/확인이 필요한 직원입니다|Nhân viên cần kiểm tra/).count(), 0);
      assert.equal(await banner.getByText(ko ? "확인 전 세액은 0₫이 아니라 미확정입니다." : "Thuế chưa xác định, không phải 0₫.", { exact: true }).count(), 1);
      assert.equal(await absent.getByRole("link").getAttribute("href"), `/admin/payroll/attendance/46?month=${month}&date=${month}-03`);
      assert.equal(await banner.getByText("Zero Tax").count(), 0);
      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        const layout = await banner.evaluate(node => ({
          over: [...node.querySelectorAll("*")].filter(item => item.clientWidth > 0 && getComputedStyle(item).display !== "inline"
            && !String(item.className).includes("srOnly") && item.scrollWidth > item.clientWidth + 1).map(item => item.outerHTML.slice(0, 120)),
          page: document.documentElement.scrollWidth, right: node.getBoundingClientRect().right }));
        assert.deepEqual([layout.over, layout.page <= width, layout.right <= width], [[], true, true], `${width}px`);
        await page.screenshot({ path: `.local/payroll-review-work/${lang}-${width}.png` });
      }
      // The filter counts exactly the banner's employees, and opening a card keeps it.
      const filter = page.getByRole("button", { name: ko ? /^확인 필요/ : /^Cần kiểm tra \d/ });
      assert.match(await filter.textContent(), /5$/);
      await filter.click();
      await banner.getByRole("button", { name: "Lê An" }).click();
      await page.waitForFunction(() => document.activeElement.id === "payroll-review-43");
      assert.equal(await filter.getAttribute("aria-pressed"), "true");
      assert.equal(await count(), 1, "no extra request");
      await mai.getByRole("button", { name: ko ? /추가근무 검토 1건$/ : /Duyệt làm thêm giờ 1 mục$/ }).click();
      await page.getByRole("dialog").getByText("Trần Thị Mai Phương").first().waitFor();
    }, lang);
  });
}

test("no banner without an exception, and unknown tax or a failed read is never shown as zero", { skip }, async () => {
  await run(async ({ page, request, reply, count, banner }) => {
    const waiting = employee(45, "Zero Tax", { insuranceEnrolled: false, tax: { status: "calculated", warningCodes: [], employeePitDeductionAmount: 0 } });
    await request(0, overviewUrl());
    await reply(0, snapshot([waiting]));
    await page.getByRole("button", { name: /^확인 필요/ }).waitFor();
    assert.equal(await page.locator("[data-work-banner]").count(), 0);
    await page.getByRole("button", { name: "다음 달" }).click();
    await request(1, overviewUrl("2026-12"));
    await page.getByRole("button", { name: "이전 달" }).click();
    await request(2, overviewUrl());
    await reply(1, snapshot([taxed(43, "Late month", "TAX_PROFILE_REQUIRES_REVIEW")], "2026-12"));
    await reply(2, snapshot([taxed(44, "Unknown tax")]));
    await banner.locator("button[aria-expanded]").click();
    await banner.getByText("TNCN 세액을 산정하지 못했습니다.").waitFor();
    assert.match(await page.getByRole("button", { name: /^확인 필요/ }).textContent(), /1$/);
    await page.getByRole("button", { name: "다음 달" }).click();
    await request(3, overviewUrl("2026-12"));
    await reply(3, { ok: false }, 500);
    await page.getByText(/실시간 급여를 불러오지 못했습니다/).waitFor();
    assert.equal(await page.locator("[data-work-banner]").count(), 0);
    assert.equal(await page.getByText("Late month").count(), 0);
    assert.equal(await count(), 4);
  });
});

for (const lang of ["ko", "vi"]) {
  const ko = lang === "ko";
  test(`${lang}: a contradictory payment batch gives no count, a complete one gives the banner and filter the same`, { skip }, async () => {
    await run(async ({ page, request, reply, count, banner }) => {
      const member = (row, payment_status = "unpaid", batchId = 8) => ({ ...row, batchId, batchStatus: "paying",
        payment: { user_id: row.userId, payment_status, actual_paid_amount: null } });
      const attendance = member(employee(46, "No Check Out", { calculationStatus: "requires_review", warningCodes: ["MISSING_CHECK_OUT"] }));
      const tax = taxed(43, "Tax Member", "TAX_PROFILE_REQUIRES_REVIEW");
      const batch = target_employee_count => ({ paymentBatch: { id: 8, status: "paying", target_employee_count, paid_employee_count: 0 } });
      const filter = page.getByRole("group", { name: ko ? "직원 필터" : "Lọc nhân viên" }).getByRole("button").nth(1);
      const unavailable = page.getByText(ko ? "급여 검토 업무 집계 확인 불가" : "Chưa thể tổng hợp việc kiểm tra lương");
      const bodies = [
        [[attendance, member(tax)], batch(3), false],
        [[attendance, member(tax)], batch(2), true],
        [[attendance, member(tax, "unpaid", 9)], batch(2), false],
      ];
      let read = 0;
      for (const [rows, fields, verified] of bodies) {
        const shown = read % 2 === 0 ? month : "2026-12";
        await request(read, overviewUrl(shown));
        await reply(read++, snapshot(rows, shown, fields));
        await (verified ? banner : unavailable).waitFor();
        assert.equal(await banner.count(), verified ? 1 : 0);
        assert.equal(await unavailable.count(), verified ? 0 : 1);
        assert.match(await filter.textContent(), verified ? /2$/ : ko ? /–집계 확인 불가$/ : /–Chưa thể tổng hợp$/);
        if (read === 1) await filter.click();
        // The active filter lists the attendance employee either way, the tax exception only when verified.
        assert.equal(await page.getByRole("button", { name: /No Check Out/ }).count(), 1);
        assert.equal(await page.locator("#payroll-review-43").count(), verified ? 1 : 0);
        if (read < bodies.length) await page.getByRole("button", { name: read === 1 ? (ko ? "다음 달" : "Tháng sau") : (ko ? "이전 달" : "Tháng trước") }).click();
      }
      assert.equal(await count(), bodies.length, "one read per month shown");
    }, lang);
  });
}

for (const lang of ["ko", "vi"]) {
  const ko = lang === "ko";
  test(`${lang}: the reported month shows the same 4 employees in the banner and filter, and an unregistered TNCN in neither`, { skip }, async () => {
    await run(async ({ page, request, reply, count, banner }) => {
      const absent = (userId, name, extra) => employee(userId, name, { calculationStatus: "requires_review", warningCodes: ["MISSING_CHECK_IN"], reviewDates: { MISSING_CHECK_IN: days(20) }, ...extra });
      const days = length => Array.from({ length }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`);
      const rows = [absent(21, "Nhon"), absent(22, "Sơn", { reviewDates: undefined }), absent(30, "Giang"), absent(24, "Dung", { tax: unregistered, warningCodes: ["MISSING_CHECK_IN", "MISSING_CHECK_OUT"], reviewDates: { MISSING_CHECK_IN: days(2), MISSING_CHECK_OUT: [`${month}-20`] } }),
        employee(25, "Unregistered One", { tax: unregistered }), employee(26, "Unregistered Two", { tax: unregistered }), employee(31, "Giang"),
        ...Array.from({ length: 12 }, (_, index) => employee(50 + index, `Normal ${index}`))];
      await request(0, overviewUrl());
      await reply(0, snapshot(rows));
      await banner.waitFor();
      const filters = page.getByRole("group", { name: ko ? "직원 필터" : "Lọc nhân viên" }).getByRole("button");
      assert.deepEqual((await filters.allTextContents()).map(text => text.match(/\d+$/)[0]), ["19", "4", "19"]);
      assert.match(await banner.locator(".title").textContent(), ko ? /4명/ : /4 người/);
      await banner.locator("button[aria-expanded]").click();
      assert.deepEqual(await banner.locator("li[data-work-detail=item] strong").allTextContents(), ["Nhon", "Sơn", "Giang (#30)", "Dung"]);
      assert.deepEqual(await banner.locator("[data-review-line]").allTextContents(), ko
        ? ["출근기록 없음 20일", "출근기록 없음", "출근기록 없음 20일", "출근기록 없음 2일 · 11/1, 11/2", "퇴근기록 누락 1일 · 11/20"]
        : ["Không có giờ vào 20 ngày", "Không có giờ vào", "Không có giờ vào 20 ngày", "Không có giờ vào 2 ngày · 01/11, 02/11", "Thiếu giờ ra 1 ngày · 20/11"]);
      assert.deepEqual(await banner.getByRole("link").evaluateAll(nodes => nodes.map(node => node.getAttribute("href").replace("/admin/payroll/attendance/", ""))),
        [`21?month=${month}&date=${month}-01`, `22?month=${month}`, `30?month=${month}&date=${month}-01`, `24?month=${month}&date=${month}-01`, `24?month=${month}&date=${month}-20`]);
      assert.equal(await banner.getByText(/TNCN|0₫/).count(), 0);
      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        await page.screenshot({ path: `.local/payroll-review-work/month-${lang}-${width}.png` });
      }
      await filters.nth(1).click();
      assert.deepEqual((await page.locator('[id^="payroll-review-"]').evaluateAll(nodes => nodes.filter(node => !node.id.includes("more")).map(node => Number(node.id.split("-").at(-1))))).sort(), [21, 22, 24, 30]);
      await filters.nth(0).click();
      await page.getByRole("button", { name: ko ? /홀.*19/ : /Sảnh.*19/ }).click();
      await page.locator("#payroll-review-25").getByText(ko ? "공제 전 급여 · TNCN 미확정" : "Trước khấu trừ · chưa rõ TNCN").waitFor();
      assert.equal(await count(), 1, "no extra request");
    }, lang);
  });
}

test("a settled review leaves the banner and filter together, and neither shows a number while a read is failing", { skip }, async () => {
  await run(async ({ page, request, reply, banner, openReview }) => {
    const filter = page.getByRole("group", { name: "직원 필터" }).getByRole("button").nth(1);
    const absent = employee(46, "No Check Out", { calculationStatus: "requires_review", warningCodes: ["MISSING_CHECK_OUT"] });
    await request(0, overviewUrl());
    await reply(0, snapshot([review(), absent]));
    await openReview();
    assert.match(await filter.textContent(), /2$/);
    const section = page.getByRole("region", { name: "추가근무" });
    await section.getByRole("button", { name: /전체 내역 펼치기/ }).click();
    await section.getByRole("button", { name: "승인", exact: true }).click();
    await request(1, extraUrl, "POST");
    assert.match(await filter.textContent(), /집계 확인 불가$/);
    await reply(1, { ok: true });
    await request(2, overviewUrl());
    await reply(2, { ok: false }, 500);
    await page.getByText(/실시간 급여를 불러오지 못했습니다/).waitFor();
    assert.equal(await banner.count(), 0);
    assert.match(await filter.textContent(), /집계 확인 불가$/);
    await page.getByRole("button", { name: "다시 조회", exact: true }).first().click();
    await request(3, overviewUrl());
    await reply(3, snapshot([employee(41, "Review Employee"), absent]));
    await banner.waitFor();
    assert.match(await banner.locator(".title").textContent(), /1명/);
    assert.match(await filter.textContent(), /1$/);
  });
});

for (const lang of ["ko", "vi"]) {
  const ko = lang === "ko";
  test(`${lang}: employees outside a started batch show their real problems, stay unpayable, and an unregistered TNCN alone stays out`, { skip }, async () => {
    await run(async ({ page, request, reply, count, banner }) => {
      const inBatch = (row, payment = null) => ({ ...row, batchId: 8, batchStatus: "paying", payment: payment && { user_id: row.userId, payment_status: payment, actual_paid_amount: payment === "paid" ? 1000 : null } });
      const absent = { calculationStatus: "requires_review", warningCodes: ["MISSING_CHECK_IN"] };
      const rows = [inBatch(employee(41, "Batch Member"), "unpaid"), inBatch(employee(42, "Paid Member", absent), "paid"),
        inBatch(employee(43, "Late Joiner", { ...absent, warningCodes: ["MISSING_CHECK_IN", "CALCULATION_FAILED"] })), inBatch(taxed(44, "Late Tax", "TAX_PROFILE_REQUIRES_REVIEW")), inBatch(employee(45, "Late Unregistered", { tax: unregistered }))];
      await request(0, overviewUrl());
      await reply(0, snapshot(rows, month, { paymentBatch: { id: 8, status: "paying", target_employee_count: 2, paid_employee_count: 1 } }));
      await banner.waitFor();
      const filter = page.getByRole("group", { name: ko ? "직원 필터" : "Lọc nhân viên" }).getByRole("button").nth(1);
      assert.match(await banner.locator(".title").textContent(), ko ? /2명/ : /2 người/);
      assert.match(await filter.textContent(), /[^\d]2$/);
      await banner.locator("button[aria-expanded]").click();
      assert.deepEqual(await banner.locator("li[data-work-detail=item] strong").allTextContents(), ["Late Joiner", "Late Tax"]);
      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        await page.screenshot({ path: `.local/payroll-review-work/outside-${lang}-${width}.png` });
      }
      await filter.click();
      assert.deepEqual(await page.locator('[id^="payroll-review-"]').evaluateAll(nodes => nodes.map(node => node.id).filter(id => /-\d+$/.test(id) && !id.includes("more")).sort()), ["payroll-review-43", "payroll-review-44"]);
      assert.match(await banner.getByRole("link", { name: /Late Joiner/ }).getAttribute("href"), /attendance\/43\?month=2026-11$/);
      // A calculation problem has no screen of its own, so it opens the employee's card.
      await banner.getByRole("button", { name: /Late Joiner/ }).click();
      await page.waitForFunction(() => document.activeElement.id === "payroll-review-43");
      assert.equal(await filter.getAttribute("aria-pressed"), "true");
      const pay = page.locator("article").filter({ has: page.locator("#payroll-review-43") }).getByRole("button", { name: ko ? /지급/ : /trả/ });
      assert.ok(await pay.count() >= 1);
      for (const button of await pay.all()) if (!(await button.getAttribute("aria-expanded"))) assert.equal(await button.isDisabled(), true);
      assert.equal(await count(), 1, "no extra request");
    }, lang);
  });
}

for (const lang of ["ko", "vi"]) {
  const ko = lang === "ko";
  test(`${lang}: a repeated employee has one banner row, one count and one card, and contradictory rows give no count`, { skip }, async () => {
    await run(async ({ page, request, reply, count, banner }) => {
      const absent = employee(43, "Repeated Absent", { calculationStatus: "requires_review", warningCodes: ["MISSING_CHECK_IN"] });
      const ready = employee(44, "Repeated Ready");
      const filters = page.getByRole("group", { name: ko ? "직원 필터" : "Lọc nhân viên" }).getByRole("button");
      const numbers = async () => (await filters.allTextContents()).map(text => text.match(/\d+$/)?.[0] ?? null);
      const cards = () => page.locator('[id^="payroll-review-"]').evaluateAll(nodes => nodes.map(node => node.id).filter(id => /^payroll-review-\d+$/.test(id)).sort());
      await request(0, overviewUrl());
      await reply(0, snapshot([absent, ready, absent, ready, employee(45, "Single")]));
      await banner.waitFor();
      assert.match(await banner.locator(".title").textContent(), ko ? /[^\d]1명/ : /[^\d]1 người/);
      assert.deepEqual(await numbers(), ["3", "1", "3"]);
      await banner.locator("button[aria-expanded]").click();
      assert.deepEqual(await banner.locator("li[data-work-detail=item] strong").allTextContents(), ["Repeated Absent"]);
      await page.getByRole("button", { name: ko ? /홀.*3/ : /Sảnh.*3/ }).click();
      assert.deepEqual(await cards(), ["payroll-review-43", "payroll-review-44", "payroll-review-45"]);
      // Switching back and forth must not leave an extra card behind.
      for (const [index, expected] of [[1, ["payroll-review-43"]], [2, ["payroll-review-43", "payroll-review-44", "payroll-review-45"]], [1, ["payroll-review-43"]]]) {
        await filters.nth(index).click();
        assert.deepEqual(await cards(), expected);
      }
      await page.getByRole("button", { name: ko ? /홀.*1 \/ 3/ : /Sảnh.*1 \/ 3/ }).waitFor();
      await page.screenshot({ path: `.local/payroll-review-work/repeated-${lang}-320.png` });
      await page.getByRole("button", { name: ko ? "다음 달" : "Tháng sau" }).click();
      await request(1, overviewUrl("2026-12"));
      await reply(1, snapshot([absent, { ...absent, calculationStatus: "calculable", warningCodes: [] }, ready], "2026-12"));
      await page.getByText(ko ? "급여 검토 업무 집계 확인 불가" : "Chưa thể tổng hợp việc kiểm tra lương").waitFor();
      assert.equal(await banner.count(), 0);
      assert.equal((await numbers())[1], null);
      assert.equal(await count(), 2, "one read per month shown");
    }, lang);
  });
}

for (const lang of ["ko", "vi"]) {
  const ko = lang === "ko";
  test(`${lang}: one employee or many, each with a wide enough row and nothing cut off`, { skip }, async () => {
    await run(async ({ page, request, reply, count, banner }) => {
      const codes = ["CONTRACT_OVERLAP", "MISSING_CHECK_IN", "MISSING_CHECK_OUT", "INVALID_TIME_RANGE", "PENDING_LEAVE_APPROVAL", "PART_TIME_EXTRA_WORK_REVIEW_REQUIRED", "CALCULATION_FAILED"];
      const reviewDates = Object.fromEntries(codes.map(code => [code, [`${month}-04`, `${month}-05`, `${month}-06`]]));
      const everything = employee(60, "Nguyễn Thị Hoàng Phương Khánh Linh", { calculationStatus: "requires_review", warningCodes: codes, reviewDates, partTimeExtraWork: [candidate] });
      const many = [everything, ...Array.from({ length: 24 }, (_, index) => employee(70 + index, index < 2 ? "Same Name" : `Employee ${index}`,
        { calculationStatus: "requires_review", warningCodes: ["MISSING_CHECK_IN"], reviewDates: { MISSING_CHECK_IN: [`${month}-07`] } }))];
      const filter = page.getByRole("group", { name: ko ? "직원 필터" : "Lọc nhân viên" }).getByRole("button").nth(1);
      for (const [index, rows] of [[everything], many].entries()) {
        const shown = index ? "2026-12" : month;
        if (index) await page.getByRole("button", { name: ko ? "다음 달" : "Tháng sau" }).click();
        await request(index, overviewUrl(shown));
        await reply(index, snapshot(rows, shown));
        await banner.waitFor();
        await banner.locator("button[aria-expanded=false]").click();
        assert.match(await filter.textContent(), new RegExp(`[^\\d]${rows.length}$`));
        assert.equal(await banner.locator("li[data-review-user]").count(), rows.length);
        assert.equal(await banner.locator('li[data-review-user="60"] [data-review-line]').count(), codes.length);
        for (const width of [320, 390, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          const layout = await banner.evaluate(node => ({ page: document.documentElement.scrollWidth,
            over: [...node.querySelectorAll("li *")].filter(item => item.clientWidth > 0 && getComputedStyle(item).display !== "inline" && item.scrollWidth > item.clientWidth + 1).length,
            low: [...node.querySelectorAll("li a, li button")].filter(item => item.getBoundingClientRect().height < 44).length }));
          assert.deepEqual(layout, { page: width, over: 0, low: 0 }, `${width}px`);
          await page.screenshot({ path: `.local/payroll-review-work/${index ? "many" : "one"}-${lang}-${width}.png` });
        }
      }
      assert.deepEqual(await banner.locator("li[data-review-user] strong").evaluateAll(nodes => nodes.slice(1, 3).map(node => node.textContent)), ["Same Name (#70)", "Same Name (#71)"]);
      assert.equal(await banner.locator("[data-review-line]").filter({ hasText: /\d[/]\d/ }).count(), 0, "days outside the month shown are not used");
      const links = banner.locator("li[data-review-user] a");
      const expected = await links.evaluateAll(nodes => nodes.map(node => node.getAttribute("href")));
      assert.equal(expected.length, 29, "5 for the employee with every reason, 1 for each of the others");
      assert.deepEqual(await links.evaluateAll(nodes => [...new Set(nodes.map(node => node.dataset.prefetch))]), ["false"], "a long list reads nothing ahead");
      // Every link is reached by a real tap near its lower edge, and leads where it says.
      await page.evaluate(() => { window.qa.taken = []; document.addEventListener("click", event => {
        const link = event.target.closest("a"); if (link) { event.preventDefault(); window.qa.taken.push(link.getAttribute("href")); } }, true); });
      await page.setViewportSize({ width: 320, height: 900 });
      for (const link of await links.all()) await link.click({ position: { x: 20, y: 41 } });
      assert.deepEqual(await page.evaluate(() => window.qa.taken), expected);
      assert.equal(await count(), 2, "one read per month shown");
    }, lang);
  });
}

test("same-named employees keep one label in the banner, cards and window under every filter; requests still use the ID", { skip }, async () => {
  await run(async ({ page, request, reply, count, banner }) => {
    const absent = { calculationStatus: "requires_review", warningCodes: ["MISSING_CHECK_IN"] };
    const rows = [employee(30, "giang", absent), employee(31, "giang"), employee(32, "Nhon", absent),
      employee(33, "An", { ...absent, warningCodes: ["PART_TIME_EXTRA_WORK_REVIEW_REQUIRED"], partTimeExtraWork: [candidate] })];
    await request(0, overviewUrl());
    await reply(0, snapshot(rows, month, { displayNames: { 30: "giang (Nguyễn)", 31: "giang (Hà)", 33: "An (Lê Văn An)" } }));
    await banner.locator("button[aria-expanded]").click();
    assert.deepEqual(await banner.locator("li[data-review-user] strong").allTextContents(), ["giang (Nguyễn)", "Nhon", "An (Lê Văn An)"]);
    await assertNameMarks(page, ["giang (Nguyễn)", "An (Lê Văn An)"], "review list");
    const card = userId => page.locator("article").filter({ has: page.locator(`#payroll-review-${userId}`) });
    const filters = page.getByRole("group", { name: "직원 필터" }).getByRole("button");
    await page.getByRole("button", { name: /홀.*4/ }).click();
    assert.match(await card(31).innerText(), /giang \(Hà\)/);
    await filters.nth(1).click();
    assert.match(await card(30).innerText(), /giang \(Nguyễn\)/);
    assert.deepEqual(await banner.locator("li[data-review-user] strong").allTextContents(), ["giang (Nguyễn)", "Nhon", "An (Lê Văn An)"]);
    await banner.getByRole("button", { name: /^An/ }).click();
    await page.getByRole("dialog").getByText(/^An \(Lê Văn An\) · /).first().waitFor();
    assert.equal(await count() <= 2, true, "the month, and the window's own read");
  });
});

test("payroll list: only the same-name part is smaller, never the age, and an ordinary length is not cut, KO/VI at 320 and 390 px", { skip }, async () => {
  const real = { ...stubs }; delete real["@/components/employee/EmployeeNameWithLevel"];
  const long = "Nguyễn Hoàng Phương Trinh Bảo", extra = { birthDate: "2000-01-02", levelInfo: { eligible: true, level: 2 } };
  const labels = { 30: "giang (Nguyễn)", 31: "giang (#31)", 33: `${long} (Trần)` };
  for (const lang of ["ko", "vi"]) await run(async ({ page, request, reply }) => {
    await request(0, overviewUrl());
    await reply(0, snapshot([employee(30, "giang", extra), employee(31, "giang", extra), employee(32, "Nhon", extra), employee(33, long, extra)], month, { displayNames: labels }));
    await page.locator('button[aria-controls="payroll-part-hall"]').click();
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 820 });
      await assertNameMarks(page, Object.values(labels), `${lang} ${width}`);
      // The card keeps one line, so a very long name still ends in an ellipsis there, as before.
      for (const name of [labels[30], labels[31], "Nhon"]) {
        const shown = page.getByText(`${name} (26)`, { exact: true }).first(); await shown.waitFor();
        assert.equal(await shown.evaluate(n => n.scrollWidth > n.clientWidth + 1 || n.getBoundingClientRect().right > innerWidth), false, `${lang} ${width} ${name}`);
      }
      mkdirSync(".local/employee-display-ux-fix02/shots", { recursive: true });
      await page.screenshot({ path: `.local/employee-display-ux-fix02/shots/payroll-list-${lang}-${width}.png`, fullPage: true });
    }
  }, lang, real);
});
