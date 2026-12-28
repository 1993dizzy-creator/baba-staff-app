import assert from "node:assert/strict";
import test from "node:test";
import { buildPayrollDashboardSummary, countPayrollDashboardFilters, expandedPartsForPayrollFilter, matchesPayrollDashboardFilter, uniquePayrollEmployees } from "../lib/payroll/payroll-dashboard.ts";
import { paymentFailureCodes } from "../lib/payroll/payment-preflight.ts";
import { calculateEmployeePit } from "../lib/payroll/tax.ts";
import { getPayrollAccountingBlock } from "../lib/payroll/accounting.ts";
import { collectPayrollReviewWork, isUnregisteredPayrollTax, pendingExtraWork } from "../lib/payroll/review-work.ts";

const employee = (userId, warningCodes = [], extra = {}) => ({
  userId, name: "Same name", part: null, calculationStatus: "requires_review",
  payment: null, batchId: null, warningCodes, contract: {}, amounts: { combinedSalary: 1000 }, tax: { status: "calculated", warningCodes: [] }, ...extra,
});
const overview = (employees, options = {}) => ({ employees, future: false, paymentBatch: null, ...options });
const work = (employees, options) => collectPayrollReviewWork(overview(employees, options));
const empty = { rows: [], commonTax: [] };
const taxCodes = ["TAX_PROFILE_REQUIRES_REVIEW", "TAX_POLICY_MISSING", "TAX_POLICY_INVALID", "OVERTIME_TAX_EXEMPTION_REQUIRES_REVIEW"];
// A stored profile (ID present) that could not be used, and nobody having registered one yet.
const taxReview = (...warningCodes) => ({ status: "requires_review", warningCodes, taxProfileId: 7, profileSnapshot: { id: 7 } });
const unregistered = { status: "requires_review", warningCodes: ["TAX_PROFILE_REQUIRES_REVIEW"], taxProfileId: null, profileSnapshot: null };
const ids = result => result && result.rows.map(row => row.employee.userId);
/** What the page does: the filter takes the banner's employees, or none that it can count. */
const filterOf = (rows, options) => {
  const result = work(rows, options);
  const set = result ? new Set(ids(result)) : undefined;
  return { count: result ? countPayrollDashboardFilters(rows, set).review : null, listed: [...new Set(rows.filter(row => matchesPayrollDashboardFilter(row, "review", set)).map(row => row.userId))] };
};

test("one row per employee ID, with every reason once and a policy error counted per employee", () => {
  const result = work([
    employee(12, ["CONTRACT_OVERLAP", "CONTRACT_OVERLAP", "MISSING_CHECK_IN", "PART_TIME_EXTRA_WORK_REVIEW_REQUIRED"], { tax: taxReview(...taxCodes) }),
    employee(12, ["CALCULATION_FAILED"], { tax: taxReview("TAX_POLICY_MISSING") }),
    employee(13, [], { calculationStatus: "calculable", tax: taxReview("TAX_POLICY_MISSING") }),
    employee(14, [], { calculationStatus: "calculable", tax: taxReview("TAX_POLICY_MISSING"), accounting: { status: "confirmed" } }),
  ]);
  assert.deepEqual(ids(result), [12, 13], "the same name is told apart by ID");
  assert.deepEqual([...result.rows[0].codes].sort(), ["CONTRACT_OVERLAP", "MISSING_CHECK_IN", "PART_TIME_EXTRA_WORK_REVIEW_REQUIRED", "CALCULATION_FAILED", ...taxCodes].sort());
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

test("a paying batch excludes paid employees and keeps unpaid ones inside and outside it", () => {
  const rows = [
    employee(12, ["CONTRACT_OVERLAP"], { batchId: 1 }),
    employee(13, ["CONTRACT_OVERLAP"], { batchId: 1, payment: { user_id: 13, payment_status: "unpaid" } }),
    employee(14, ["CONTRACT_OVERLAP"], { batchId: 1, payment: { user_id: 14, payment_status: "paid", difference_amount: 1 } }),
    employee(15, [], { calculationStatus: "calculable", batchId: 1, payment: { user_id: 15, payment_status: "unpaid" } }),
  ];
  const options = { paymentBatch: { id: 1, status: "paying", target_employee_count: 4, paid_employee_count: 2 } };
  assert.deepEqual(ids(work(rows, options)), [12, 13]);
  assert.deepEqual(ids(work([...rows, rows[1], rows[0]], options)), [12, 13]);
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

test("every employee whose payroll cannot be calculated has a row and a reason", () => {
  const reasons = (warningCodes, extra) => [...work([employee(12, warningCodes, extra)]).rows[0].codes];
  for (const code of ["MISSING_CHECK_IN", "MISSING_CHECK_OUT", "INVALID_TIME_RANGE", "PENDING_LEAVE_APPROVAL", "EARLY_LEAVE_REVIEW_REQUIRED",
    "SCHEDULE_HISTORY_UNAVAILABLE", "PART_TIME_EXTRA_WORK_REVIEW_REQUIRED", "PART_TIME_EXTRA_WORK_DECISION_STALE", "CONTRACT_OVERLAP",
    "INVALID_HOURLY_STANDARD_HOURS", "FIRST_MONTH_POLICY_REVIEW_REQUIRED", "CALCULATION_FAILED", "UNKNOWN_WARNING"]) assert.deepEqual(reasons([code]), [code]);
  assert.deepEqual(reasons([], { calculationStatus: "unavailable", contract: null }), ["NO_PAYROLL_CONTRACT"]);
  assert.deepEqual(reasons([], { calculationStatus: "unavailable", amounts: { combinedSalary: null } }), ["EMPLOYEE_LEVEL_BASE_DATE_REQUIRED"]);
  assert.deepEqual(reasons([]), ["REVIEW_REQUIRED"]);
});

test("returns unavailable for incomplete evidence and a verified empty result for zero work", () => {
  assert.equal(work([employee(12, ["CONTRACT_OVERLAP"], { payment: undefined })]), null);
  assert.equal(work([employee(12, [], { warningCodes: undefined })]), null);
  assert.equal(work([employee(12, ["TAX_POLICY_MISSING"], { tax: null })]), null);
  assert.equal(work([employee(12, [], { calculationStatus: "calculable", tax: { ...taxReview(), warningCodes: undefined } })]), null);
  assert.equal(work([], { future: undefined }), null);
  assert.equal(work([], { paymentBatch: undefined }), null);
  assert.equal(work([], { paymentBatch: { status: "paying" } }), null);
  assert.deepEqual(work([employee(12, [], { calculationStatus: "calculable" })]), empty);
  assert.deepEqual(work([]), empty);
});

test("only an unregistered TNCN profile is left to accounting; every other undetermined tax stays a review", () => {
  const calculable = (userId, tax, extra = {}) => employee(userId, [], { calculationStatus: "calculable", tax, ...extra });
  const zero = { status: "calculated", warningCodes: [], employeePitDeductionAmount: 0, taxProfileId: 7 };
  const rows = [
    calculable(1, zero, { accounting: { status: "unconfirmed" } }),
    calculable(2, zero, { insuranceEnrolled: false, accounting: { status: "unconfirmed", app: { employeeInsuranceAmount: null } } }),
    calculable(3, { status: "not_applicable", warningCodes: [], taxProfileId: 8 }),
    calculable(4, unregistered), calculable(5, unregistered, { accounting: { status: "unconfirmed" } }), calculable(6, unregistered, { accounting: { status: "recheck" } }),
    employee(7, ["MISSING_CHECK_IN"], { tax: unregistered }),
    calculable(8, taxReview("TAX_PROFILE_REQUIRES_REVIEW")),
    calculable(9, taxReview("OVERTIME_TAX_EXEMPTION_REQUIRES_REVIEW")),
    calculable(10, taxReview("TAX_POLICY_INVALID")),
    calculable(11, taxReview("NEW_TAX_ERROR")), calculable(12, taxReview()),
    calculable(13, taxReview("TAX_PROFILE_REQUIRES_REVIEW"), { accounting: { status: "confirmed" } }),
    calculable(14, taxReview("TAX_PROFILE_REQUIRES_REVIEW"), { accounting: { status: "unconfirmed", version: "9:revoked" } }),
    calculable(15, taxReview("TAX_PROFILE_REQUIRES_REVIEW"), { accounting: { status: "recheck" } }),
    // Not knowing whether a profile exists is not the same as knowing there is none.
    calculable(16, { status: "requires_review", warningCodes: ["TAX_PROFILE_REQUIRES_REVIEW"] }),
  ];
  const expected = [7, 8, 9, 10, 11, 12, 14, 15, 16];
  const result = work(rows);
  assert.deepEqual(ids(result), expected);
  assert.deepEqual([...result.rows[0].codes], ["MISSING_CHECK_IN"], "attendance stays, the unregistered profile adds nothing");
  assert.equal(result.rows[0].taxReview, false);
  assert.deepEqual([...result.rows[5].codes], ["TAX_REVIEW_REASON_UNKNOWN"], "an undetermined tax without a reason is never 0");
  assert.deepEqual(filterOf(rows), { count: 9, listed: expected });
  for (const options of [{ future: true }, { paymentBatch: { id: 1, status: "completed" } }]) assert.deepEqual(filterOf(rows, options), { count: 0, listed: [] });
  // Leaving the banner does not settle the tax: the engine itself still refuses an amount.
  const engine = calculateEmployeePit({ taxableCompensationAmount: 9_000_000, employeeInsuranceDeductionAmount: 0, policy: null, profile: null });
  assert.equal(isUnregisteredPayrollTax(engine), true);
  assert.equal(engine.status, "requires_review");
  const profile = { id: 7, taxMode: "resident_progressive", dependentCount: 0, burdenMode: "employee_deducted", accountingName: " ", insuranceDeductionMode: "none", manualInsuranceDeductionAmount: 0, revision: 1 };
  const policy = { id: 1, revision: 1, personalDeductionAmount: 0, dependentDeductionAmount: 0, brackets: [{ lowerBoundAmount: 0, upperBoundAmount: null, rateBp: 500 }] };
  const stored = calculateEmployeePit({ taxableCompensationAmount: 9_000_000, employeeInsuranceDeductionAmount: 0, policy, profile });
  assert.deepEqual([stored.warningCodes, isUnregisteredPayrollTax(stored)], [engine.warningCodes, false], "same code, told apart by the stored profile");
  for (const status of ["unavailable", "unconfirmed", "recheck", "unknown"]) assert.notEqual(getPayrollAccountingBlock({ tax: engine, accounting: { status } }), null, "payment stays blocked");
});

test("the reported month: 19 employees, filter 6 and banner 3 become 4 and 4", () => {
  const calculable = (userId, tax) => employee(userId, [], { calculationStatus: "calculable", ...(tax ? { tax } : {}) });
  const rows = [...[1, 2, 30].map(id => employee(id, ["MISSING_CHECK_IN"])), employee(4, ["MISSING_CHECK_IN", "MISSING_CHECK_OUT"], { tax: unregistered }),
    calculable(5, unregistered), calculable(6, unregistered), ...Array.from({ length: 13 }, (_, index) => calculable(40 + index))];
  assert.deepEqual(ids(work(rows)), [1, 2, 30, 4]);
  assert.deepEqual(filterOf(rows), { count: 4, listed: [1, 2, 30, 4] });
  const counts = countPayrollDashboardFilters(rows, new Set(ids(work(rows))));
  assert.deepEqual(counts, { all: 19, review: 4, unpaid: 19, paid: 0 });
  assert.deepEqual(buildPayrollDashboardSummary(rows), { target: 19, calculable: 15, review: 4, paid: 0, unpaid: 19 });
  const groups = [{ part: "hall", employees: [rows[0]] }, { part: "bar", employees: [rows[5]] }];
  assert.deepEqual([...expandedPartsForPayrollFilter(groups, "review", new Set(ids(work(rows))))], ["hall"]);
});

test("unverifiable payment targets give no count at all, and a verified batch gives the banner and filter the same people", () => {
  const profile = taxReview("TAX_PROFILE_REQUIRES_REVIEW");
  const member = (userId, payment_status, extra = {}) => employee(userId, [], { calculationStatus: "calculable", tax: profile,
    batchId: 1, payment: { user_id: userId, payment_status }, ...extra });
  const attendance = member(20, "unpaid", { calculationStatus: "requires_review", warningCodes: ["MISSING_CHECK_OUT"], tax: { status: "calculated", warningCodes: [] } });
  const batch = (target_employee_count, paid_employee_count, extra = {}) =>
    ({ paymentBatch: { id: 1, status: "paying", target_employee_count, paid_employee_count, ...extra } });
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
    assert.deepEqual(filterOf(rows, options), { count: null, listed: [20] }, name);
  }
  const rows = [attendance, member(4, "unpaid"), member(4, "unpaid"), member(5, "paid", { calculationStatus: "requires_review", warningCodes: ["MISSING_CHECK_IN"] }),
    member(6, "unpaid", { accounting: { status: "confirmed" } }), member(7, "unpaid", { payment: null, batchId: null }), member(8, "unpaid", { tax: unregistered })];
  // 7 is outside the batch with a real tax error.
  assert.deepEqual(ids(work(rows, batch(5, 1))), [20, 4, 7]);
  assert.deepEqual(filterOf(rows, batch(5, 1)), { count: 3, listed: [20, 4, 7] });
  assert.deepEqual(filterOf([attendance, member(4, "unpaid")], batch(5, 3)), { count: 2, listed: [20, 4] }, "paid rows may leave the roster");
});

test("an employee outside a started batch is reviewed like anyone else and stays blocked from payment", () => {
  const member = (userId, payment_status, extra = {}) => employee(userId, [], { calculationStatus: "calculable", batchId: 1, payment: { user_id: userId, payment_status }, ...extra });
  const outside = (userId, warningCodes, extra = {}) => employee(userId, warningCodes, { batchId: 1, ...extra });
  const ready = { calculationStatus: "calculable" };
  const rows = [member(1, "unpaid"), member(2, "paid", { calculationStatus: "requires_review", warningCodes: ["MISSING_CHECK_IN"] }),
    outside(3, ["MISSING_CHECK_IN"]), outside(4, ["CONTRACT_OVERLAP"], { tax: unregistered }), outside(5, [], { calculationStatus: "unavailable", amounts: { combinedSalary: null } }),
    outside(6, ["PART_TIME_EXTRA_WORK_REVIEW_REQUIRED"]), outside(7, ["CALCULATION_FAILED"], { batchId: null }), outside(8, [], { ...ready, tax: taxReview("TAX_POLICY_INVALID") }),
    outside(9, [], { ...ready, tax: unregistered }), outside(10, [], ready), outside(11, [], { ...ready, tax: taxReview("TAX_POLICY_INVALID"), accounting: { status: "confirmed" } })];
  const options = { paymentBatch: { id: 1, status: "paying", target_employee_count: 2, paid_employee_count: 1 } };
  const expected = [3, 4, 5, 6, 7, 8];
  assert.deepEqual(ids(work(rows, options)), expected);
  assert.deepEqual(filterOf(rows, options), { count: 6, listed: expected });
  assert.deepEqual([...work(rows, options).rows[1].codes], ["CONTRACT_OVERLAP"], "the unregistered TNCN adds nothing");
  assert.deepEqual(filterOf([...rows, rows[2]], options), { count: 6, listed: expected }, "a repeated employee counts once");
  // A batch that lost a member is still not countable, however normal the people outside it are.
  for (const broken of [rows.slice(1), [...rows, outside(1, [])], [...rows, outside(3, [], { payment: { user_id: 3, payment_status: "unpaid" } })], [...rows, outside(12, [], { batchId: 2 })]]) {
    assert.equal(work(broken, options), null);
    assert.equal(filterOf(broken, options).count, null);
  }
  for (const excluded of [{ future: true }, { paymentBatch: { id: 1, status: "completed" } }]) assert.deepEqual(filterOf(rows, excluded), { count: 0, listed: [] });
  // The review is only a display: the payment check still refuses them.
  for (const accounting of [undefined, { status: "unconfirmed" }]) {
    assert.ok(paymentFailureCodes({ ...rows[2], blockingCount: 1 }, undefined, 1, accounting).includes("NET_AMOUNT_UNAVAILABLE"));
  }
});

test("a repeated employee is listed once, and rows that contradict each other are never settled by hiding one", () => {
  const absent = employee(3, ["MISSING_CHECK_IN"], { part: "hall" });
  const ready = employee(4, [], { calculationStatus: "calculable", part: "hall" });
  const repeated = [absent, ready, structuredClone(absent), structuredClone(ready), { ...absent, warningCodes: ["MISSING_CHECK_OUT"] }];
  assert.deepEqual(uniquePayrollEmployees(repeated), [absent, ready]);
  assert.deepEqual(ids(work(repeated)), [3]);
  assert.deepEqual([...work(repeated).rows[0].codes], ["MISSING_CHECK_IN", "MISSING_CHECK_OUT"], "no reason is lost");
  assert.deepEqual(countPayrollDashboardFilters(uniquePayrollEmployees(repeated), new Set([3])), { all: 2, review: 1, unpaid: 2, paid: 0 });
  for (const change of [{ calculationStatus: "calculable" }, { part: "bar" }, { payment: { user_id: 3, payment_status: "paid" } },
    { tax: unregistered }, { accounting: { status: "confirmed" } }]) {
    const rows = [absent, ready, { ...absent, ...change }];
    assert.equal(work(rows), null, JSON.stringify(change));
    assert.equal(uniquePayrollEmployees(rows).length, 3);
  }
});

test("extra work to decide is one more reason of the same employee, and the filter still counts the banner's people", () => {
  const extra = (attendanceRecordId, status = "review_required") => ({ attendanceRecordId, status });
  const fine = { calculationStatus: "calculable" };
  const rows = [
    employee(12, ["MISSING_CHECK_IN"], { partTimeExtraWork: [extra(1), extra(1), extra(2, "stale")] }),
    employee(12, ["MISSING_CHECK_IN"], { partTimeExtraWork: [extra(1)] }),
    employee(13, [], { ...fine, partTimeExtraWork: [extra(3)] }),
    employee(14, ["PART_TIME_EXTRA_WORK_REVIEW_REQUIRED"], { partTimeExtraWork: [extra(4)] }),
    employee(15, [], { ...fine, partTimeExtraWork: [extra(5, "approved"), extra(6, "rejected")] }),
    employee(16, [], { ...fine, contract: { calculationBasis: "fixed_monthly" }, partTimeExtraWork: [extra(7)] }),
    employee(17, [], { ...fine, contract: null, partTimeExtraWork: [extra(8)] }),
    employee(18, [], { ...fine, tax: unregistered, partTimeExtraWork: [] }),
  ];
  const result = work(rows);
  assert.deepEqual(ids(result), [12, 13, 14]);
  assert.deepEqual(result.rows.map(row => [...row.codes]), [["MISSING_CHECK_IN", "PART_TIME_EXTRA_WORK_DECISION_STALE"], ["PART_TIME_EXTRA_WORK_REVIEW_REQUIRED"], ["PART_TIME_EXTRA_WORK_REVIEW_REQUIRED"]]);
  assert.deepEqual(filterOf(rows), { count: 3, listed: [12, 13, 14] });
  const pending = pendingExtraWork(overview(rows));
  assert.deepEqual([...pending.values()].map(row => [row.userId, row.pending, row.stale]), [[12, 1, 1], [13, 1, 0], [14, 1, 0]]);
  assert.equal(pendingExtraWork(overview(rows, { future: true })).size, 0);
  const paid = [employee(19, [], { ...fine, batchId: 1, payment: { user_id: 19, payment_status: "paid" }, partTimeExtraWork: [extra(9)] })];
  assert.deepEqual(work(paid, { paymentBatch: { id: 1, status: "paying", target_employee_count: 1, paid_employee_count: 1 } }), empty);
  // A completed batch has nobody left to review, not even someone it did not include.
  const outside = [...paid, employee(20, [], { ...fine, partTimeExtraWork: [extra(10)] })];
  const completed = { paymentBatch: { id: 1, status: "completed", target_employee_count: 1, paid_employee_count: 1 } };
  assert.deepEqual(work(outside, completed), empty);
  assert.equal(pendingExtraWork(overview(outside, completed)).size, 0);
  assert.deepEqual(ids(work(outside, { paymentBatch: { ...completed.paymentBatch, status: "paying" } })), [20], "a started one still has");
  assert.equal(work(outside, { paymentBatch: undefined }), null, "an unknown batch is not nobody");
});
