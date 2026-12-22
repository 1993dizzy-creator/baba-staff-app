import assert from "node:assert/strict";
import test from "node:test";
import { collectPayrollReviewWork, PAYROLL_REVIEW_WORK_CODES } from "../lib/payroll/review-work.ts";

const employee = (userId, warningCodes = [], extra = {}) => ({
  userId, name: "Same name", part: null, calculationStatus: "requires_review",
  payment: null, batchId: null, warningCodes, tax: { status: "requires_review", warningCodes: [] }, ...extra,
});
const overview = (employees, options = {}) => ({ employees, future: false, paymentBatch: null, ...options });
const work = (employees, options) => collectPayrollReviewWork(overview(employees, options));
const empty = { rows: [], accountingRows: [], commonTax: [] };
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
  // Insurance/TNCN reasons wait for accounting and never count as a payroll review.
  assert.deepEqual(result.rows.map(row => row.employee.userId), [12]);
  assert.deepEqual([...result.rows[0].codes], PAYROLL_REVIEW_WORK_CODES.filter(code => !taxCodes.includes(code)));
  assert.deepEqual(result.accountingRows.map(row => row.employee.userId), [12, 13]);
  assert.deepEqual([...result.accountingRows[0].codes], taxCodes);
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
  assert.equal(work([], { future: undefined }), null);
  assert.equal(work([], { paymentBatch: undefined }), null);
  assert.equal(work([], { paymentBatch: { status: "paying" } }), null);
  assert.deepEqual(work([employee(12)]), empty);
  assert.deepEqual(work([]), empty);
});
