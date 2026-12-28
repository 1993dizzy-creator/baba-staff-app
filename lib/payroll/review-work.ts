import type { PayrollOverviewEmployee } from "./overview.ts";
import { getPayrollReviewReasons, payrollReviewCategoryForCode } from "./review-reasons.ts";
import { payrollEmployeeState } from "./payroll-dashboard.ts";
import type { PartTimeExtraWorkCandidate } from "./part-time-extra-work.ts";

export const isCommonPayrollTaxReview = (code: string) => code === "TAX_POLICY_MISSING" || code === "TAX_POLICY_INVALID";
const isPayrollTaxCode = (code: string) => code.startsWith("TAX_") || code === "OVERTIME_TAX_EXEMPTION_REQUIRES_REVIEW";

type ReviewWorkEmployee = Pick<PayrollOverviewEmployee, "userId" | "name" | "part" | "warningCodes" | "payment" | "batchId" | "calculationStatus" | "tax" | "accounting" | "contract" | "reviewDates"> &
  { partTimeExtraWork?: PayrollOverviewEmployee["partTimeExtraWork"]; amounts: Pick<PayrollOverviewEmployee["amounts"], "combinedSalary"> };
type ReviewWork = { employee: ReviewWorkEmployee; codes: Set<string>; dates: Map<string, string[] | null>; taxReview: boolean };

/**
 * TNCN nobody has registered yet: accounting settles it at month end, so it is not store work. The amount stays
 * undetermined (never 0) and payment stays blocked. A stored profile that is wrong uses the same warning code but has an ID.
 */
export const isUnregisteredPayrollTax = (tax: Pick<PayrollOverviewEmployee["tax"], "status" | "warningCodes" | "taxProfileId" | "profileSnapshot"> | null | undefined) =>
  tax?.status === "requires_review" && tax.taxProfileId === null && tax.profileSnapshot === null &&
  Array.isArray(tax.warningCodes) && tax.warningCodes.length === 1 && tax.warningCodes[0] === "TAX_PROFILE_REQUIRES_REVIEW";
/** TNCN that could not be determined for another reason. Amounts confirmed by accounting settle it; a calculated 0 is not an exception. */
const needsTaxReview = (employee: Pick<ReviewWorkEmployee, "tax" | "accounting">) =>
  employee.tax?.status === "requires_review" && employee.accounting?.status !== "confirmed" && !isUnregisteredPayrollTax(employee.tax);

export type PendingExtraWork = { userId: number; rows: PartTimeExtraWorkCandidate[]; pending: number; stale: number };
/** Extra work still to decide, by employee ID: a repeated employee or record counts once, and one to decide again counts as that. */
export function pendingExtraWork({ employees, future, paymentBatch }: Pick<ReviewOverview, "employees" | "future" | "paymentBatch">): Map<number, PendingExtraWork> {
  const byUser = new Map<number, Map<number, PartTimeExtraWorkCandidate>>();
  // A completed payment batch has no review work left, extra work included.
  if (future === false && paymentBatch?.status !== "completed") for (const employee of employees) {
    if (!employee || employee.payment?.payment_status === "paid" || !employee.contract || employee.contract.calculationBasis === "fixed_monthly") continue;
    for (const row of employee.partTimeExtraWork ?? []) {
      if (row.status !== "review_required" && row.status !== "stale") continue;
      const own = byUser.get(employee.userId) ?? new Map<number, PartTimeExtraWorkCandidate>();
      if (row.status === "stale" || !own.has(row.attendanceRecordId)) own.set(row.attendanceRecordId, row);
      byUser.set(employee.userId, own);
    }
  }
  return new Map([...byUser].map(([userId, own]) => {
    const rows = [...own.values()], stale = rows.filter(row => row.status === "stale").length;
    return [userId, { userId, rows, pending: rows.length - stale, stale }];
  }));
}

type ReviewOverview = {
  employees: readonly ReviewWorkEmployee[];
  future: unknown;
  paymentBatch?: {
    id?: number;
    status: "paying" | "completed";
    target_employee_count?: number;
    paid_employee_count?: number;
  } | null;
};
/**
 * Employees not paid yet, the only ones who can need a review, whether or not a started batch includes them.
 * null: the payment batch or an employee's own data is incomplete or contradictory, so nobody can be counted.
 */
function payrollReviewTargets({ employees, future, paymentBatch }: ReviewOverview): ReviewWorkEmployee[] | null {
  if (typeof future !== "boolean" || paymentBatch === undefined) return null;
  if (future || paymentBatch?.status === "completed") return [];
  let expectedUnpaid = 0;
  if (paymentBatch !== null) {
    const { id, target_employee_count: target, paid_employee_count: paid } = paymentBatch;
    if (paymentBatch.status !== "paying" || typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 ||
      typeof target !== "number" || !Number.isSafeInteger(target) || target < 1 ||
      typeof paid !== "number" || !Number.isSafeInteger(paid) || paid < 0 || paid > target) return null;
    expectedUnpaid = target - paid;
  }
  const targets: ReviewWorkEmployee[] = [];
  const payments = new Map<number, "paid" | "unpaid" | null>();
  const states = new Map<number, string>();
  for (const employee of employees) {
    if (!employee || !Number.isSafeInteger(employee.userId) || employee.userId < 1 ||
      typeof employee.name !== "string" || !(employee.part === null || typeof employee.part === "string") ||
      !["calculable", "requires_review", "unavailable"].includes(employee.calculationStatus) ||
      employee.payment === undefined ||
      (employee.payment !== null && (!["unpaid", "paid"].includes(employee.payment?.payment_status) ||
        employee.payment.user_id !== employee.userId))) return null;
    const paymentStatus = employee.payment?.payment_status ?? null;
    // The Overview gives everyone the month's batch ID; only batch members have a payment.
    if (paymentBatch && employee.batchId !== paymentBatch.id && (paymentStatus || employee.batchId != null)) return null;
    const state = payrollEmployeeState(employee);
    if ((states.get(employee.userId) ?? state) !== state) return null;
    states.set(employee.userId, state);
    payments.set(employee.userId, paymentStatus);
    // Someone the started batch does not include still has work to review; whether they can be paid is decided elsewhere.
    if (paymentStatus === "paid") continue;
    if (!["requires_review", "calculated", "not_applicable"].includes(employee.tax?.status)) return null;
    targets.push(employee);
  }
  if (paymentBatch) {
    const distinct = (status: "paid" | "unpaid") => [...payments.values()].filter(value => value === status).length;
    // Paid rows can disappear from the live roster. Every unpaid member must still be present.
    if (distinct("unpaid") !== expectedUnpaid || distinct("paid") > (paymentBatch.paid_employee_count ?? 0)) return null;
  }
  return targets;
}

/**
 * Everyone whose payroll needs a review, one row per employee ID. The banner and the "needs review" filter both read this.
 * null means the evidence is incomplete, which is not the same as nobody.
 */
export function collectPayrollReviewWork(overview: ReviewOverview): { rows: ReviewWork[]; commonTax: [string, number][] } | null {
  const targets = payrollReviewTargets(overview);
  if (!targets) return null;
  const rows = new Map<number, ReviewWork>();
  const add = (employee: ReviewWorkEmployee, codes: readonly string[], taxReview: boolean) => {
    const row = rows.get(employee.userId) ?? { employee, codes: new Set<string>(), dates: new Map<string, string[] | null>(), taxReview: false };
    for (const code of codes) {
      // A repeated row adds its dates; one that cannot say which days leaves the number of days unknown.
      const own = employee.reviewDates?.[code], before = row.dates.get(code);
      row.dates.set(code, !Array.isArray(own) || (row.codes.has(code) && !before) ? null : [...new Set([...(before ?? []), ...own])].sort());
      row.codes.add(code);
    }
    row.taxReview ||= taxReview;
    rows.set(employee.userId, row);
  };
  for (const employee of targets) {
    if (employee.calculationStatus !== "calculable") {
      if (!Array.isArray(employee.warningCodes) || employee.warningCodes.some(code => typeof code !== "string") || !employee.amounts) return null;
      const warningCodes = employee.warningCodes.filter(code => !isPayrollTaxCode(code));
      add(employee, getPayrollReviewReasons({ ...employee, warningCodes }, false, "ko").details.map(item => item.code), false);
    }
    if (needsTaxReview(employee)) {
      if (!Array.isArray(employee.tax.warningCodes) || employee.tax.warningCodes.some(code => typeof code !== "string")) return null;
      add(employee, employee.tax.warningCodes.length > 0 ? employee.tax.warningCodes : ["TAX_REVIEW_REASON_UNKNOWN"], true);
    }
  }
  // Extra work has no banner of its own: whoever has some to decide is here, whatever else their payroll says.
  const reviewable = new Set(targets.map(employee => employee.userId));
  for (const [userId, { stale }] of pendingExtraWork(overview)) {
    if (!reviewable.has(userId)) continue;
    if ([...(rows.get(userId)?.codes ?? [])].some(code => payrollReviewCategoryForCode(code) === "extraWork")) continue;
    const employee = overview.employees.find(row => row.userId === userId);
    if (employee) add(employee, [stale > 0 ? "PART_TIME_EXTRA_WORK_DECISION_STALE" : "PART_TIME_EXTRA_WORK_REVIEW_REQUIRED"], false);
  }
  const commonTax = new Map<string, number>();
  for (const { codes } of rows.values()) {
    for (const code of codes) {
      if (isCommonPayrollTaxReview(code)) commonTax.set(code, (commonTax.get(code) ?? 0) + 1);
    }
  }
  // In the order of the overview, whichever reason brought someone here.
  const order = new Set(overview.employees.map(employee => employee.userId));
  return { rows: [...order].flatMap(userId => rows.get(userId) ?? []), commonTax: [...commonTax] };
}

export type PayrollOverviewWrite = (url: string, init: RequestInit) => Promise<Response>;

// These validation failures reject the submitted input without making the Overview stale.
export const PAYROLL_WRITE_INPUT_ERRORS: ReadonlySet<string> = new Set([
  "INVALID_PAYMENT", "PAYROLL_FUND_ACCOUNT_INVALID", "PAYROLL_PAYMENT_REASON_REQUIRED",
  "INVALID_PAYMENT_CANCELLATION", "INVALID_ADJUSTMENT", "INVALID_CANCELLATION",
  "INVALID_ACCOUNTING_CONFIRMATION", "PAYROLL_ACCOUNTING_REASON_REQUIRED",
  "INVALID_EXTRA_WORK_DECISION", "INVALID_EXTRA_WORK_CANCELLATION",
]);
