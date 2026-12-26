import assert from "node:assert/strict";
import test from "node:test";
import { payrollReviewDates, payrollReviewLines } from "../lib/payroll/review-lines.ts";
import { collectPayrollReviewWork } from "../lib/payroll/review-work.ts";
import { maintenanceFixture, attendanceStubs } from "./non-ledger-maintenance-browser.mjs";

const month = "2026-11";
const day = value => `${month}-${String(value).padStart(2, "0")}`;
const reviews = (warningCode, ...days) => days.map(value => ({ warningCode, businessDate: value === null ? null : day(value) }));
const linesOf = (rows, { lang = "ko", extraWorkCount = 0, codes = [...new Set(rows.map(row => row.warningCode))] } = {}) =>
  payrollReviewLines({ userId: 7, month, codes, dates: new Map(Object.entries(payrollReviewDates(rows))), extraWorkCount, lang });
const labels = (...args) => linesOf(...args).map(line => line.label);
const twenty = Array.from({ length: 20 }, (_, index) => index + 1);

test("each reason states its own distinct days, in Korean and Vietnamese", () => {
  const rows = [...reviews("MISSING_CHECK_IN", ...twenty, 3, 3), ...reviews("MISSING_CHECK_OUT", 25, 24, 25), ...reviews("INVALID_TIME_RANGE", 26),
    ...reviews("PENDING_LEAVE_APPROVAL", 27), ...reviews("LEAVE_PAYROLL_TREATMENT_UNSPECIFIED", 28), ...reviews("CONTRACT_OVERLAP", 1, 2), ...reviews("PART_TIME_EXTRA_WORK_REVIEW_REQUIRED", 5, 6)];
  assert.deepEqual(labels(rows, { extraWorkCount: 3 }), ["급여계약 확인 필요", "출근기록 없음 20일", "퇴근기록 누락 2일 · 11/24, 11/25", "근무시간 확인 1일 · 11/26", "휴무 확인 2건 · 11/27, 11/28", "추가근무 검토 3건"]);
  assert.deepEqual(labels(rows, { extraWorkCount: 3, lang: "vi" }), ["Cần kiểm tra hợp đồng lương", "Không có giờ vào 20 ngày", "Thiếu giờ ra 2 ngày · 24/11, 25/11", "Kiểm tra giờ làm 1 ngày · 26/11", "Kiểm tra ngày nghỉ 2 mục · 27/11, 28/11", "Duyệt làm thêm giờ 3 mục"]);
  assert.doesNotMatch(labels(rows).join(), /무단|결근/);
});

test("one day with several time problems is one day, and a missing record is not repeated as a time problem", () => {
  assert.deepEqual(labels([...reviews("INVALID_TIME_RANGE", 4), ...reviews("STORED_WORK_MINUTES_MISMATCH", 4, 5), ...reviews("STORED_LATE_MINUTES_MISMATCH", 5)]), ["근무시간 확인 2일 · 11/4, 11/5"]);
  assert.deepEqual(labels([...reviews("MISSING_CHECK_OUT", 4), ...reviews("STORED_STATUS_POLICY_MISMATCH", 4)]), ["퇴근기록 누락 1일 · 11/4"]);
  assert.deepEqual(labels([...reviews("MISSING_CHECK_OUT", 4), ...reviews("STORED_STATUS_POLICY_MISMATCH", 4, 9)]), ["퇴근기록 누락 1일 · 11/4", "근무시간 확인 1일 · 11/9"]);
  // Nothing is hidden when the missing days themselves are not known.
  assert.deepEqual(labels([...reviews("MISSING_CHECK_OUT", null), ...reviews("STORED_STATUS_POLICY_MISMATCH", 4)]), ["퇴근기록 누락", "근무시간 확인 1일 · 11/4"]);
});

test("days that cannot be established are never counted or shown as 0", () => {
  assert.deepEqual(payrollReviewDates([...reviews("MISSING_CHECK_IN", 2, null, 3), ...reviews("MISSING_CHECK_OUT", 3, 2, 3)]), { MISSING_CHECK_IN: null, MISSING_CHECK_OUT: [day(2), day(3)] });
  const line = (dates, codes = ["MISSING_CHECK_IN"]) => payrollReviewLines({ userId: 7, month, codes, dates: new Map(Object.entries(dates)), extraWorkCount: 0, lang: "ko" });
  for (const dates of [{}, { MISSING_CHECK_IN: null }, { MISSING_CHECK_IN: [] }, { MISSING_CHECK_IN: ["2026-10-31"] }, { MISSING_CHECK_IN: ["bad"] }]) {
    assert.deepEqual(line(dates).map(({ label, href }) => [label, href]), [["출근기록 없음", `/admin/payroll/attendance/7?month=${month}`]], JSON.stringify(dates));
  }
  assert.deepEqual(line({ INVALID_TIME_RANGE: [day(1)] }, ["INVALID_TIME_RANGE", "STORED_WORK_MINUTES_MISMATCH"]).map(row => row.label), ["근무시간 확인"], "a partly known group has no number");
  assert.deepEqual(labels(reviews("PART_TIME_EXTRA_WORK_REVIEW_REQUIRED", 5)), ["추가근무 검토"]);
});

test("each reason leads to the screen that settles it", () => {
  const target = (code, options) => { const [line] = linesOf(reviews(code, 9, 4), options); return line.href ?? line.target; };
  for (const code of ["MISSING_CHECK_IN", "MISSING_CHECK_OUT", "INVALID_TIME_RANGE", "PENDING_LEAVE_APPROVAL", "EARLY_LEAVE_REVIEW_REQUIRED", "LATE_POLICY_REVIEW", "UNRESOLVED_ATTENDANCE"]) {
    assert.equal(target(code), `/admin/payroll/attendance/7?month=${month}&date=${day(4)}`, code);
  }
  for (const code of ["NO_PAYROLL_CONTRACT", "CONTRACT_OVERLAP", "SCHEDULE_HISTORY_UNAVAILABLE"]) assert.equal(target(code), "/admin/users?userId=7&section=payroll&sheet=contract", code);
  for (const code of ["EMPLOYEE_LEVEL_BASE_DATE_REQUIRED", "TAX_PROFILE_REQUIRES_REVIEW", "TAX_REVIEW_REASON_UNKNOWN"]) assert.equal(target(code), "/admin/users?userId=7&section=payroll", code);
  for (const code of ["CALCULATION_FAILED", "FIRST_MONTH_POLICY_REVIEW_REQUIRED", "UNKNOWN_WARNING"]) assert.equal(target(code), "card", code);
  assert.equal(target("PART_TIME_EXTRA_WORK_DECISION_STALE", { extraWorkCount: 1 }), "extraWork");
  assert.equal(target("PART_TIME_EXTRA_WORK_DECISION_STALE"), "card", "nothing to decide in the window");
});

test("a repeated employee's days are joined, and one row without days leaves the number unknown", () => {
  const row = reviewDates => ({ userId: 7, name: "QA", part: null, calculationStatus: "requires_review", payment: null, batchId: null, warningCodes: ["MISSING_CHECK_IN"],
    contract: {}, amounts: { combinedSalary: 1 }, tax: { status: "calculated", warningCodes: [] }, reviewDates });
  const dates = (...values) => collectPayrollReviewWork({ employees: values.map(row), future: false, paymentBatch: null }).rows.map(item => item.dates.get("MISSING_CHECK_IN"));
  const a = { MISSING_CHECK_IN: [day(1), day(2)] }, b = { MISSING_CHECK_IN: [day(2), day(3)] };
  assert.deepEqual(dates(a, b), [[day(1), day(2), day(3)]]);
  for (const values of [[a, undefined], [undefined, a], [undefined, a, b], [a, { MISSING_CHECK_IN: null }], [undefined]]) assert.deepEqual(dates(...values), [null]);
});

test("the attendance link opens the real calendar on that employee, month and day", { skip: !process.env.PLAYWRIGHT_MODULE_PATH }, async () => {
  const [{ href }] = linesOf(reviews("MISSING_CHECK_IN", 19, 12));
  const url = new URL(href, "http://qa.test");
  const { page, close } = await maintenanceFixture("app/(protected)/admin/payroll/attendance/[userId]/page.tsx", { ...attendanceStubs,
    "next/navigation": "exports.useRouter=()=>window.qa.router;exports.useParams=()=>({userId:window.qa.userId});exports.useSearchParams=()=>new URLSearchParams(window.qa.query);",
    "@/lib/auth/client-session": "exports.attendanceFetch=(...args)=>window.qa.fetch(...args);",
    "@/components/attendance/useMonthlyAttendanceSummary": "exports.useMonthlyAttendanceSummary=()=>new Map();exports.invalidateMonthlyAttendanceSummary=()=>{};" });
  try {
    await page.reload();
    await page.evaluate(({ userId, query }) => { window.qa.userId = userId; window.qa.query = query; window.mount(); }, { userId: url.pathname.split("/").at(-1), query: url.search.slice(1) });
    await page.waitForFunction(() => window.qa.requests.length >= 4);
    const urls = await page.evaluate(() => window.qa.requests.map(request => request.url));
    for (const part of ["mode=admin_user_month", "/records?"]) {
      const query = new URL(urls.find(value => value.includes(part)), "http://qa.test").searchParams;
      assert.deepEqual([query.get("user_id"), query.get("month")], ["7", month]);
    }
    await page.evaluate(() => { for (const request of window.qa.requests) request.resolve(Response.json(request.url.includes("/records?") ? { ok: true, records: [] }
      : request.url.includes("/settings") ? { ok: true, settings: { unauthorized_absence_penalty_days: 1 } } : { ok: true, users: [], user: { id: 7, name: "QA", role: "staff", part: "hall" } })); });
    await page.getByText(day(12), { exact: true }).first().waitFor();
    assert.equal(await page.getByText(day(19), { exact: true }).count(), 0);
  } finally { await close(); }
});
