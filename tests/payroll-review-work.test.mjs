import assert from "node:assert/strict";
import test from "node:test";
import { buildPayrollDashboardSummary, countPayrollDashboardFilters, expandedPartsForPayrollFilter } from "../lib/payroll/payroll-dashboard.ts";
import { collectPayrollReviewWork, payrollTaxReviewUserIds, PAYROLL_REVIEW_WORK_CODES } from "../lib/payroll/review-work.ts";

const employee = (userId, warningCodes = [], extra = {}) => ({
  userId, name: "Same name", part: null, calculationStatus: "requires_review",
  payment: null, batchId: null, warningCodes, tax: { status: "calculated", warningCodes: [] }, ...extra,
});
const overview = (employees, options = {}) => ({ employees, future: false, paymentBatch: null, ...options });
const work = (employees, options) => collectPayrollReviewWork(overview(employees, options));
const empty = { rows: [], commonTax: [] };
const taxCodes = PAYROLL_REVIEW_WORK_CODES.filter(code => code.startsWith("TAX_") || code.startsWith("OVERTIME_TAX_"));
const taxReview = (...warningCodes) => ({ status: "requires_review", warningCodes });

test("counts all explicit F3 codes once per warning and one employee per user ID", () => {
  const snapshot = [
    employee(12, [...PAYROLL_REVIEW_WORK_CODES, "CONTRACT_OVERLAP", "PART_TIME_EXTRA_WORK_REVIEW_REQUIRED"], { tax: taxReview(...taxCodes) }),
    employee(12, ["CALCULATION_FAILED"], { tax: taxReview("TAX_POLICY_MISSING") }),
    employee(13, [], { calculationStatus: "calculable", tax: taxReview("TAX_POLICY_MISSING") }),
    employee(14, [], { calculationStatus: "calculable", tax: taxReview("TAX_POLICY_MISSING"), accounting: { status: "confirmed" } }),
  ];
  const result = work(snapshot);
  assert.deepEqual(result.rows.map(row => row.employee.userId), [12, 13]);
  assert.deepEqual([...result.rows[0].codes], [...PAYROLL_REVIEW_WORK_CODES]);
  assert.deepEqual([...result.rows[1].codes], ["TAX_POLICY_MISSING"]);
  assert.deepEqual(result.commonTax, [["TAX_POLICY_MISSING", 2], ["TAX_POLICY_INVALID", 1]]);
});

test("excludes normal calculation, future and completed months, even when the live employee shows new warnings", () => {
  const row = employee(12, ["CONTRACT_OVERLAP"]);
  assert.deepEqual(work([{ ...row, calculationStatus: "calculable" }]), empty);
  assert.deepEqual(work([row], { future: true }), empty);
  assert.deepEqual(work([row], { paymentBatch: { id: 4, status: "completed" } }), empty);
  assert.deepEqual(work([employee(12, [], { calculationStatus: "calculable" })]), empty);
});

test("paying batches use the stored payment membership and exclude paid employees", () => {
  const rows = [
    employee(12, ["CONTRACT_OVERLAP"], { batchId: 1 }),
    employee(13, ["CONTRACT_OVERLAP"], { batchId: 1, payment: { user_id: 13, payment_status: "unpaid" } }),
    employee(14, ["CONTRACT_OVERLAP"], { batchId: 1, payment: { user_id: 14, payment_status: "paid", difference_amount: 1 } }),
    employee(15, [], { batchId: 1, payment: { user_id: 15, payment_status: "unpaid" } }),
  ];
  const options = { paymentBatch: { id: 1, status: "paying", target_employee_count: 4, paid_employee_count: 2 } };
  assert.deepEqual(work(rows, options).rows.map(row => row.employee.userId), [13]);
  assert.deepEqual(work([...rows, rows[1]], options).rows.map(row => row.employee.userId), [13]);
  assert.equal(work([{ ...rows[1], batchId: 2 }], options), null);
  assert.equal(work([{ ...rows[1], payment: { user_id: 99, payment_status: "unpaid" } }], options), null);
});

test("paying batch requires the complete distinct unpaid roster and consistent paid evidence", () => {
  const row = (userId, payment_status, batchId = 1) =>
    employee(userId, ["CONTRACT_OVERLAP"], { batchId, payment: { user_id: userId, payment_status } });
  const batch = (target_employee_count, paid_employee_count, id = 1) =>
    ({ paymentBatch: { id, status: "paying", target_employee_count, paid_employee_count } });
  assert.equal(work([row(13, "unpaid"), row(13, "unpaid")], batch(3, 1)), null);
  assert.equal(work([row(13, "unpaid"), row(14, "unpaid")], batch(2, 1)), null);
  assert.equal(work([row(13, "unpaid"), row(13, "paid")], batch(2, 1)), null);
  assert.equal(work([row(13, "unpaid"), employee(13)], batch(2, 1)), null);
  assert.equal(work([row(13, "unpaid"), row(14, "paid"), row(15, "paid")], batch(2, 1)), null);
  assert.equal(work([row(13, "unpaid"), row(14, "paid", 2)], batch(2, 1)), null);
  assert.equal(work([], batch(4, 3)), null);
  assert.deepEqual(work([row(14, "paid")], batch(4, 4)), empty);
  assert.deepEqual(work([], batch(4, 4)), empty);
  for (const options of [batch(1, undefined), batch(undefined, 0), batch(1, 2), batch(-1, 0), batch(0, 0),
    batch(1, -1), batch(1.5, 0), batch(1, 0, 0), batch(1, 0, -1), batch(1, 0, "1")]) {
    assert.equal(work([row(13, "unpaid")], options), null);
  }
});

test("excludes extra-work, attendance, leave, contract and schedule holds, generic fallback and tax non-issues", () => {
  const holds = ["PART_TIME_EXTRA_WORK_REVIEW_REQUIRED", "PART_TIME_EXTRA_WORK_DECISION_STALE", "MISSING_CHECK_OUT",
    "EARLY_LEAVE_REVIEW_REQUIRED", "PENDING_LEAVE_APPROVAL", "NO_PAYROLL_CONTRACT", "SCHEDULE_HISTORY_UNAVAILABLE",
    "REVIEW_REQUIRED", "PAYROLL_LEDGER_PROJECTION_FAILED", "UNKNOWN_WARNING"];
  assert.deepEqual(work([
    employee(12, holds, { amounts: { combinedSalary: null }, insuranceEnrolled: false, calculationHash: null }),
    employee(13, ["TAX_POLICY_MISSING"], { tax: { status: "not_applicable" } }),
    employee(14, ["TAX_POLICY_MISSING"], { tax: { status: "calculated", employeePitDeductionAmount: 0 } }),
  ]), empty);
  assert.deepEqual([...work([employee(12, [...holds, "FIRST_MONTH_POLICY_REVIEW_REQUIRED"])]).rows[0].codes],
    ["FIRST_MONTH_POLICY_REVIEW_REQUIRED"]);
});

test("returns unavailable for incomplete evidence and a verified empty result for zero work", () => {
  assert.equal(work([employee(12, ["CONTRACT_OVERLAP"], { payment: undefined })]), null);
  assert.equal(work([employee(12, [], { warningCodes: undefined })]), null);
  assert.equal(work([employee(12, ["TAX_POLICY_MISSING"], { tax: null })]), null);
  // Undetermined tax without a usable reason is unknown, not zero.
  for (const warningCodes of [[], ["UNKNOWN_TAX"], undefined]) {
    assert.equal(work([employee(12, [], { calculationStatus: "calculable", tax: { status: "requires_review", warningCodes } })]), null);
  }
  assert.equal(work([], { future: undefined }), null);
  assert.equal(work([], { paymentBatch: undefined }), null);
  assert.equal(work([], { paymentBatch: { status: "paying" } }), null);
  assert.deepEqual(work([employee(12)]), empty);
  assert.deepEqual(work([]), empty);
});

test("only real tax exceptions join the review, whatever the insurance, confirmation and payment state", () => {
  const profile = taxReview("TAX_PROFILE_REQUIRES_REVIEW");
  const calculable = (userId, tax, extra = {}) => employee(userId, [], { calculationStatus: "calculable", tax, amounts: {}, ...extra });
  const zero = { status: "calculated", warningCodes: [], employeePitDeductionAmount: 0 };
  const rows = [
    calculable(1, zero, { accounting: { status: "unconfirmed" } }),
    calculable(2, zero, { insuranceEnrolled: false, accounting: { status: "unconfirmed", app: { employeeInsuranceAmount: null } } }),
    calculable(3, { status: "not_applicable", warningCodes: [] }),
    calculable(4, profile),
    calculable(5, taxReview("OVERTIME_TAX_EXEMPTION_REQUIRES_REVIEW")),
    calculable(6, taxReview("TAX_POLICY_MISSING")),
    calculable(7, profile, { accounting: { status: "confirmed" } }),
    calculable(8, profile, { accounting: { status: "unconfirmed", version: "9:revoked" } }),
    calculable(9, profile, { accounting: { status: "recheck" } }),
    calculable(10, zero, { accounting: { status: "recheck" } }),
    employee(11, ["MISSING_CHECK_OUT"], { amounts: {} }),
    employee(12, ["CONTRACT_OVERLAP"], { tax: profile, amounts: {} }),
  ];
  const ids = [4, 5, 6, 8, 9, 12];
  assert.deepEqual(work(rows).rows.map(row => row.employee.userId), ids);
  const tax = payrollTaxReviewUserIds(overview(rows));
  assert.deepEqual([...tax], ids);
  // The filter also keeps attendance (11), counts 12 once, and changes neither the summary nor the other filters.
  assert.deepEqual(countPayrollDashboardFilters(rows, tax), { all: 12, review: 7, unpaid: 12, paid: 0 });
  assert.deepEqual(countPayrollDashboardFilters(rows), { all: 12, review: 2, unpaid: 12, paid: 0 });
  assert.deepEqual(buildPayrollDashboardSummary(rows), { target: 12, calculable: 10, review: 2, paid: 0, unpaid: 12 });
  const groups = [{ part: "hall", employees: [rows[3]] }, { part: "bar", employees: [rows[0]] }];
  assert.deepEqual([...expandedPartsForPayrollFilter(groups, "review", tax)], ["hall"]);
  for (const options of [{ future: true }, { paymentBatch: { id: 1, status: "completed" } }]) {
    assert.deepEqual(work(rows, options), empty);
    assert.equal(payrollTaxReviewUserIds(overview(rows, options)).size, 0);
  }
  // Within a started batch: paid employees and people outside it stay out of both.
  const member = (userId, payment_status) => calculable(userId, profile, { batchId: 1, payment: { user_id: userId, payment_status } });
  const batch = { paymentBatch: { id: 1, status: "paying", target_employee_count: 2, paid_employee_count: 1 } };
  const members = [member(4, "unpaid"), member(5, "paid"), calculable(6, profile)];
  assert.deepEqual(work(members, batch).rows.map(row => row.employee.userId), [4]);
  assert.deepEqual([...payrollTaxReviewUserIds(overview(members, batch))], [4]);
});

// 11-B3-C-FIX: the filter counts tax exceptions only from payment targets the banner can verify too.
test("unverifiable payment targets give the filter no tax exceptions and keep its attendance and contract employees", () => {
  const profile = taxReview("TAX_PROFILE_REQUIRES_REVIEW");
  const member = (userId, payment_status, extra = {}) => employee(userId, [], { calculationStatus: "calculable", tax: profile,
    batchId: 1, payment: { user_id: userId, payment_status }, ...extra });
  const attendance = member(20, "unpaid", { calculationStatus: "requires_review", warningCodes: ["MISSING_CHECK_OUT"],
    tax: { status: "calculated", warningCodes: [], employeePitDeductionAmount: 0 } });
  const batch = (target_employee_count, paid_employee_count, extra = {}) =>
    ({ paymentBatch: { id: 1, status: "paying", target_employee_count, paid_employee_count, ...extra } });
  const filter = (rows, options) => {
    const ids = payrollTaxReviewUserIds(overview(rows, options));
    return { ids: ids && [...ids], review: countPayrollDashboardFilters(rows, ids ?? undefined).review };
  };
  const refused = {
    "unpaid member missing": [[attendance, member(4, "unpaid")], batch(3, 0)],
    "more unpaid than the batch holds": [[attendance, member(4, "unpaid"), member(5, "unpaid")], batch(2, 0)],
    "more paid than the batch holds": [[attendance, member(4, "unpaid"), member(5, "paid")], batch(2, 0)],
    "other batch ID": [[attendance, member(4, "unpaid", { batchId: 2 })], batch(2, 0)],
    "batch ID missing": [[attendance, member(4, "unpaid")], batch(2, 0, { id: undefined })],
    "batch counts missing": [[attendance, member(4, "unpaid")], batch(undefined, undefined)],
    "same employee unpaid and paid": [[attendance, member(4, "unpaid"), member(4, "paid")], batch(3, 1)],
    "same employee unpaid and outside the batch": [[attendance, member(4, "unpaid"), member(4, "unpaid", { payment: null })], batch(2, 0)],
    "conflict without a batch": [[attendance, member(4, "unpaid"), member(4, "paid")], {}],
    "payment of another employee": [[attendance, member(4, "unpaid", { payment: { user_id: 5, payment_status: "unpaid" } })], batch(2, 0)],
    "payment not read": [[attendance, member(4, "unpaid", { payment: undefined })], batch(2, 0)],
    "batch not read": [[attendance, member(4, "unpaid")], { paymentBatch: undefined }],
    "tax state not read": [[attendance, member(4, "unpaid", { tax: null })], batch(2, 0)],
  };
  for (const [name, [rows, options]] of Object.entries(refused)) {
    assert.equal(work(rows, options), null, name);
    assert.deepEqual(filter(rows, options), { ids: null, review: 1 }, name);
  }
  // A verified batch: unpaid exceptions once each; paid, confirmed, calculated 0 and people outside it stay out.
  const rows = [attendance, member(4, "unpaid"), member(4, "unpaid"), member(5, "paid"),
    member(6, "unpaid", { accounting: { status: "confirmed" } }), member(7, "unpaid", { payment: null, batchId: null })];
  assert.deepEqual(work(rows, batch(4, 1)).rows.map(row => row.employee.userId), [4]);
  assert.deepEqual(filter(rows, batch(4, 1)).ids, [4]);
  assert.deepEqual(filter([attendance, member(4, "unpaid")], batch(2, 0)), { ids: [4], review: 2 });
  assert.deepEqual(filter([attendance, member(4, "unpaid")], batch(5, 3)), { ids: [4], review: 2 }, "paid rows may leave the roster");
  // An unknown reason is still an undetermined tax, never a calculated 0.
  const unknown = [attendance, member(4, "unpaid", { tax: taxReview("UNKNOWN_TAX") })];
  assert.equal(work(unknown, batch(2, 0)), null);
  assert.deepEqual(filter(unknown, batch(2, 0)), { ids: [4], review: 2 });
});
