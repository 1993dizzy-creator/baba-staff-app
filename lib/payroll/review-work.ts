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

type TaxReviewEmployee = Pick<PayrollOverviewEmployee, "userId" | "payment" | "tax" | "accounting">;
/** TNCN that could not be determined. Amounts confirmed by accounting settle it; a calculated 0 is not an exception. */
const needsTaxReview = (employee: Pick<TaxReviewEmployee, "tax" | "accounting">) =>
  employee.tax?.status === "requires_review" && employee.accounting?.status !== "confirmed";

/** The same tax exceptions for the "needs review" filter, whose attendance and contract scope is wider than the banner's. */
export function payrollTaxReviewUserIds({ employees, future, paymentBatch }: {
  employees: readonly TaxReviewEmployee[]; future: boolean; paymentBatch?: { status: "paying" | "completed" } | null;
}): ReadonlySet<number> {
  if (future || paymentBatch?.status === "completed") return new Set();
  return new Set(employees.filter(employee => needsTaxReview(employee) && employee.payment?.payment_status !== "paid"
    && !(paymentBatch && !employee.payment)).map(employee => employee.userId));
}

// Only explicit Overview evidence is eligible. Card-only fallback reasons are not input.
export function collectPayrollReviewWork(
  { employees, future, paymentBatch }: {
    employees: readonly ReviewWorkEmployee[];
    future: unknown;
    paymentBatch?: {
      id?: number;
      status: "paying" | "completed";
      target_employee_count?: number;
      paid_employee_count?: number;
    } | null;
  },
) {
  if (typeof future !== "boolean" || paymentBatch === undefined) return null;
  if (future || paymentBatch?.status === "completed") return { rows: [], commonTax: [] };
  let expectedUnpaid = 0;
  if (paymentBatch !== null) {
    const { id, target_employee_count: target, paid_employee_count: paid } = paymentBatch;
    if (paymentBatch.status !== "paying" || typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 ||
      typeof target !== "number" || !Number.isSafeInteger(target) || target < 1 ||
      typeof paid !== "number" || !Number.isSafeInteger(paid) || paid < 0 || paid > target) return null;
    expectedUnpaid = target - paid;
  }
  // One row per employee: reasons that stop the calculation and tax exceptions, which leave the salary calculable.
  const rows = new Map<number, ReviewWork>();
  const add = (employee: ReviewWorkEmployee, code: ReviewCode) => {
    const row = rows.get(employee.userId) ?? { employee, codes: new Set<ReviewCode>() };
    row.codes.add(code);
    rows.set(employee.userId, row);
  };
  const paid = new Set<number>();
  const batchPayments = new Map<number, "paid" | "unpaid" | null>();
  for (const employee of employees) {
    if (!employee || !Number.isSafeInteger(employee.userId) || employee.userId < 1 ||
      typeof employee.name !== "string" || !(employee.part === null || typeof employee.part === "string") ||
      !["calculable", "requires_review", "unavailable"].includes(employee.calculationStatus) ||
      employee.payment === undefined ||
      (employee.payment !== null && (!["unpaid", "paid"].includes(employee.payment?.payment_status) ||
        employee.payment.user_id !== employee.userId))) return null;
    const paymentStatus = employee.payment?.payment_status ?? null;
    if (paymentBatch) {
      if (paymentStatus && employee.batchId !== paymentBatch.id) return null;
      if (batchPayments.has(employee.userId) && batchPayments.get(employee.userId) !== paymentStatus) return null;
      batchPayments.set(employee.userId, paymentStatus);
    }
    if (paymentStatus === "paid") {
      paid.add(employee.userId);
      continue;
    }
    if (paymentBatch && paymentStatus === null) continue;
    if (!["requires_review", "calculated", "not_applicable"].includes(employee.tax?.status)) return null;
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
  if (paymentBatch) {
    const distinctUnpaid = [...batchPayments.values()].filter(status => status === "unpaid").length;
    // Paid rows can disappear from the live roster. Every unpaid member must still be present.
    if (distinctUnpaid !== expectedUnpaid || paid.size > (paymentBatch.paid_employee_count ?? 0)) return null;
  }
  for (const id of paid) rows.delete(id);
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
