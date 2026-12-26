import type { PayrollOverviewEmployee } from "./overview.ts";

export const PAYROLL_REVIEW_WORK_CODES = [
  "CONTRACT_OVERLAP",
  "EMPLOYEE_LEVEL_BASE_DATE_REQUIRED",
  "INVALID_HOURLY_STANDARD_HOURS",
  "FIRST_MONTH_POLICY_REVIEW_REQUIRED",
  "CALCULATION_FAILED",
  "TAX_PROFILE_REQUIRES_REVIEW",
  "TAX_POLICY_MISSING",
  "TAX_POLICY_INVALID",
  "OVERTIME_TAX_EXEMPTION_REQUIRES_REVIEW",
] as const;

type ReviewCode = typeof PAYROLL_REVIEW_WORK_CODES[number];
const allowedCodes: ReadonlySet<string> = new Set(PAYROLL_REVIEW_WORK_CODES);
export const isPayrollTaxReview = (code: string) => code.startsWith("TAX_") || code === "OVERTIME_TAX_EXEMPTION_REQUIRES_REVIEW";
export const isCommonPayrollTaxReview = (code: string) => code === "TAX_POLICY_MISSING" || code === "TAX_POLICY_INVALID";

type ReviewWorkEmployee = Pick<PayrollOverviewEmployee, "userId" | "name" | "part" | "warningCodes" | "payment" | "batchId" | "calculationStatus" | "tax" | "accounting">;
type ReviewWork = { employee: ReviewWorkEmployee; codes: Set<ReviewCode> };

/** TNCN that could not be determined. Amounts confirmed by accounting settle it; a calculated 0 is not an exception. */
const needsTaxReview = (employee: Pick<ReviewWorkEmployee, "tax" | "accounting">) =>
  employee.tax?.status === "requires_review" && employee.accounting?.status !== "confirmed";

type ReviewOverview<T> = {
  employees: readonly T[];
  future: unknown;
  paymentBatch?: {
    id?: number;
    status: "paying" | "completed";
    target_employee_count?: number;
    paid_employee_count?: number;
  } | null;
};
type ReviewTarget = Omit<ReviewWorkEmployee, "warningCodes">;

/**
 * Employees still open for payment, which both the banner and the filter's tax exceptions are read from.
 * null: the payment batch or an employee's payment state is incomplete or contradictory, so nobody can be counted.
 */
function payrollReviewTargets<T extends ReviewTarget>({ employees, future, paymentBatch }: ReviewOverview<T>): T[] | null {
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
  const targets: T[] = [];
  const payments = new Map<number, "paid" | "unpaid" | null>();
  for (const employee of employees) {
    if (!employee || !Number.isSafeInteger(employee.userId) || employee.userId < 1 ||
      typeof employee.name !== "string" || !(employee.part === null || typeof employee.part === "string") ||
      !["calculable", "requires_review", "unavailable"].includes(employee.calculationStatus) ||
      employee.payment === undefined ||
      (employee.payment !== null && (!["unpaid", "paid"].includes(employee.payment?.payment_status) ||
        employee.payment.user_id !== employee.userId))) return null;
    const paymentStatus = employee.payment?.payment_status ?? null;
    if (paymentBatch && paymentStatus && employee.batchId !== paymentBatch.id) return null;
    if (payments.has(employee.userId) && payments.get(employee.userId) !== paymentStatus) return null;
    payments.set(employee.userId, paymentStatus);
    if (paymentStatus === "paid" || (paymentBatch && paymentStatus === null)) continue;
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
 * The same tax exceptions for the "needs review" filter, whose attendance and contract scope is wider than the banner's.
 * null when the payment targets cannot be verified. An undetermined tax stays in even if its reason is unknown.
 */
export function payrollTaxReviewUserIds(overview: ReviewOverview<ReviewTarget>): ReadonlySet<number> | null {
  const targets = payrollReviewTargets(overview);
  return targets && new Set(targets.filter(needsTaxReview).map(employee => employee.userId));
}

// Only explicit Overview evidence is eligible. Card-only fallback reasons are not input.
export function collectPayrollReviewWork(overview: ReviewOverview<ReviewWorkEmployee>) {
  const targets = payrollReviewTargets(overview);
  if (!targets) return null;
  // One row per employee: reasons that stop the calculation and tax exceptions, which leave the salary calculable.
  const rows = new Map<number, ReviewWork>();
  const add = (employee: ReviewWorkEmployee, code: ReviewCode) => {
    const row = rows.get(employee.userId) ?? { employee, codes: new Set<ReviewCode>() };
    row.codes.add(code);
    rows.set(employee.userId, row);
  };
  for (const employee of targets) {
    const taxCodes: ReviewCode[] = [];
    if (needsTaxReview(employee)) {
      if (!Array.isArray(employee.tax.warningCodes)) return null;
      for (const code of employee.tax.warningCodes) {
        if (allowedCodes.has(code) && isPayrollTaxReview(code)) taxCodes.push(code as ReviewCode);
      }
      // An undetermined tax without a known reason is not "nothing to review".
      if (taxCodes.length === 0) return null;
    }
    if (employee.calculationStatus !== "calculable") {
      if (!Array.isArray(employee.warningCodes) || employee.warningCodes.some(code => typeof code !== "string")) return null;
      for (const code of employee.warningCodes) {
        if (allowedCodes.has(code) && !isPayrollTaxReview(code)) add(employee, code as ReviewCode);
      }
    }
    for (const code of taxCodes) add(employee, code);
  }
  const commonTax = new Map<ReviewCode, number>();
  for (const { codes } of rows.values()) {
    for (const code of codes) {
      if (isCommonPayrollTaxReview(code)) commonTax.set(code, (commonTax.get(code) ?? 0) + 1);
    }
  }
  return { rows: [...rows.values()], commonTax: [...commonTax] };
}

export type PayrollOverviewWrite = (url: string, init: RequestInit) => Promise<Response>;

// These validation failures reject the submitted input without making the Overview stale.
export const PAYROLL_WRITE_INPUT_ERRORS: ReadonlySet<string> = new Set([
  "INVALID_PAYMENT", "PAYROLL_FUND_ACCOUNT_INVALID", "PAYROLL_PAYMENT_REASON_REQUIRED",
  "INVALID_PAYMENT_CANCELLATION", "INVALID_ADJUSTMENT", "INVALID_CANCELLATION",
  "INVALID_ACCOUNTING_CONFIRMATION", "PAYROLL_ACCOUNTING_REASON_REQUIRED",
  "INVALID_EXTRA_WORK_DECISION", "INVALID_EXTRA_WORK_CANCELLATION",
]);
