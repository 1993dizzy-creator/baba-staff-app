// Presentation-only projections for /admin/payroll. They read the overview
// payload as-is and never recalculate payroll, payment, or ledger amounts.

import { confirmedPayrollAccounting, type PayrollAccountingView } from "./accounting.ts";

export type PayrollDashboardFilter = "all" | "review" | "unpaid" | "paid";

export const PAYROLL_DASHBOARD_FILTERS: readonly PayrollDashboardFilter[] = ["all", "review", "unpaid", "paid"];

type DashboardEmployee = {
  userId: number;
  name: string;
  contract: unknown | null;
  calculationStatus: "calculable" | "requires_review" | "unavailable";
  amounts: {
    combinedSalary: number | null;
    contractMonthlyEquivalent: number | null;
    currentAmount: number | null;
    netPayoutAmount: number;
  };
  payment?: { payment_status: "unpaid" | "paid"; actual_paid_amount: number | null } | null;
  accounting?: PayrollAccountingView;
};

export const isPayrollEmployeePaid = (employee: DashboardEmployee) =>
  employee.payment?.payment_status === "paid";

export const isPayrollEmployeeReviewRequired = (employee: DashboardEmployee) =>
  employee.calculationStatus !== "calculable";

/** What decides an employee's card and review. Rows of one employee ID that differ here contradict each other. */
export const payrollEmployeeState = (employee: Pick<DashboardEmployee, "calculationStatus" | "payment" | "accounting"> & { part?: string | null; tax?: { status: string } | null }) =>
  JSON.stringify([employee.payment?.payment_status ?? null, employee.part ?? null, employee.calculationStatus, employee.tax?.status ?? null, employee.accounting?.status ?? null]);

/** One row per employee ID for the card list and its counts. Contradictory rows are all kept: hiding one would pick a side. */
export function uniquePayrollEmployees<T extends Parameters<typeof payrollEmployeeState>[0] & { userId: number }>(employees: readonly T[]): T[] {
  const seen = new Set<string>();
  return employees.filter((employee) => {
    const key = `${employee.userId}:${payrollEmployeeState(employee)}`;
    return !seen.has(key) && Boolean(seen.add(key));
  });
}

// The calculated net payout is shown only for a calculable employee in a
// started month; otherwise the card shows a "needs review" state instead.
export function getPayrollCalculatedNetAmount(employee: DashboardEmployee, future = false) {
  if (future || employee.calculationStatus !== "calculable" || employee.amounts.currentAmount === null) return null;
  return employee.amounts.netPayoutAmount;
}

export function getPayrollActualPaidAmount(employee: DashboardEmployee) {
  return isPayrollEmployeePaid(employee) ? employee.payment?.actual_paid_amount ?? null : null;
}

// Read the selected month's overview only. These badges describe applicability,
// never a new calculation or a promise of a bonus/payment.
export function getPayrollApplicabilityBadges(input: {
  employee: {
    insuranceEnrolled?: boolean;
    tax?: { status: string; taxMode: string | null } | null;
    attendanceStanding?: { perfectAttendanceCurrent: boolean } | null;
    automaticIncentives?: readonly { category: string; sourceSnapshot: Record<string, unknown> }[];
  };
  month: string;
  monthClosed: boolean;
  attendanceBonusEligible: boolean;
  mealAllowanceEligible: boolean;
  lang: "ko" | "vi";
}) {
  const { employee, month, monthClosed, lang } = input;
  const vi = lang === "vi";
  const badges: { key: string; label: string; description: string }[] = [];
  const attendanceApplied = employee.automaticIncentives?.some(item =>
    item.category === "attendance_bonus" && item.sourceSnapshot.payrollMonth === month,
  ) === true;
  // Preserve the existing eligibility + perfect-attendance indicator for an
  // open month. For a closed month, only the actual automatic bonus is applied.
  const attendanceMaintained = !monthClosed && input.attendanceBonusEligible
    && employee.attendanceStanding?.perfectAttendanceCurrent === true;
  if (attendanceApplied || attendanceMaintained) badges.push({
    key: "attendance", label: vi ? "Chuyên cần" : "개근",
    description: attendanceApplied
      ? (vi ? "Đã áp dụng thưởng chuyên cần" : "개근 보너스 반영")
      : (vi ? "Đủ tư cách thưởng chuyên cần · đang duy trì chấm công, chưa xác nhận chi trả" : "개근 보너스 대상 · 현재 근태 유지 중, 지급 미확정"),
  });
  if (input.mealAllowanceEligible) badges.push({ key: "meal", label: vi ? "Ăn ca" : "식대", description: vi ? "Đối tượng trợ cấp ăn" : "식대 대상" });
  if (employee.insuranceEnrolled === true) badges.push({ key: "insurance", label: vi ? "Bảo hiểm" : "보험", description: vi ? "Đã tham gia bảo hiểm" : "보험 가입 대상" });
  // Zero tax is still applicable. A missing/reviewing profile or policy is not
  // a confirmed applicable state, even when its mode is resident_progressive.
  if (employee.tax?.taxMode === "resident_progressive" && employee.tax.status === "calculated") {
    badges.push({ key: "tax", label: "TNCN", description: vi ? "Đối tượng tính thuế TNCN" : "TNCN 적용 대상" });
  }
  return badges.map(badge => ({ ...badge, description: `${month} · ${badge.description}` }));
}

export function buildPayrollDashboardSummary(employees: readonly DashboardEmployee[]) {
  const paid = employees.filter(isPayrollEmployeePaid).length;
  const review = employees.filter(isPayrollEmployeeReviewRequired).length;
  return {
    target: employees.length,
    calculable: employees.length - review,
    review,
    paid,
    unpaid: employees.length - paid,
  };
}

// "확인 필요"는 배너와 같은 직원 집합(collectPayrollReviewWork)을 직원 ID로 한 번씩 센다.
// 집합을 확인할 수 없으면(undefined) 산정 불가 직원만 목록에 남기며, 그 인원은 확정 집계로 표시하지 않는다.
export function matchesPayrollDashboardFilter(employee: DashboardEmployee, filter: PayrollDashboardFilter, reviewUserIds?: ReadonlySet<number>) {
  if (filter === "review") return reviewUserIds ? reviewUserIds.has(employee.userId) : isPayrollEmployeeReviewRequired(employee);
  if (filter === "unpaid") return !isPayrollEmployeePaid(employee);
  if (filter === "paid") return isPayrollEmployeePaid(employee);
  return true;
}

export function countPayrollDashboardFilters(employees: readonly DashboardEmployee[], reviewUserIds?: ReadonlySet<number>) {
  return Object.fromEntries(
    PAYROLL_DASHBOARD_FILTERS.map((filter) => [filter, filter === "review" && reviewUserIds ? reviewUserIds.size
      : employees.filter((employee) => matchesPayrollDashboardFilter(employee, filter, reviewUserIds)).length]),
  ) as Record<PayrollDashboardFilter, number>;
}

// Department totals use one unit per row: monthly-equivalent contract pay
// (hourly rates are never added to monthly salaries) and calculated net pay.
// Employees whose amount cannot be resolved are listed instead of summed.
// `contractMonthlyAmount` is the card header resolver (getPayrollHeaderAmount)
// so the department total and each card headline always share one source.
export function buildPayrollPartTotals<T extends DashboardEmployee>(
  employees: readonly T[],
  contractMonthlyAmount: (employee: T, future: boolean) => number | null,
  future = false,
) {
  let contractMonthlyTotal = 0;
  let netTotal = 0;
  let paidTotal = 0;
  let paidCount = 0;
  let confirmedTotal = 0;
  let confirmedCount = 0;
  const contractExcluded: string[] = [];
  const netExcluded: string[] = [];
  for (const employee of employees) {
    const contractAmount = contractMonthlyAmount(employee, future);
    if (contractAmount === null) contractExcluded.push(employee.name);
    else contractMonthlyTotal += contractAmount;
    const netAmount = getPayrollCalculatedNetAmount(employee, future);
    if (netAmount === null) netExcluded.push(employee.name);
    else netTotal += netAmount;
    const confirmation = confirmedPayrollAccounting(employee.accounting);
    if (confirmation) {
      confirmedTotal += confirmation.netAmount;
      confirmedCount += 1;
    }
    const paidAmount = getPayrollActualPaidAmount(employee);
    if (paidAmount !== null) {
      paidTotal += paidAmount;
      paidCount += 1;
    }
  }
  return { contractMonthlyTotal, contractExcluded, netTotal, netExcluded, confirmedTotal, confirmedCount, paidTotal, paidCount };
}

export type PayrollStatusAmounts = {
  employeeInsurance: number; employeePit: number; net: number; employerInsurance: number; companyPit: number; companyCost: number;
};
/**
 * 종료 월의 APP 예상 · 회계 확정 · 실제 지급 합계. 예상은 급여 요약, 실제 지급은 지급 배치에 저장된 합계를 그대로 옮긴다.
 * 확정·지급 인원이 없으면 0이 아니라 null이다.
 */
export function buildPayrollStatusTotals(input: {
  employees: readonly (DashboardEmployee & { tax?: { status: string } | null })[];
  summary: { totalEmployeeInsuranceDeductionAmount: number; totalEmployeePitDeductionAmount: number; totalNetAmount: number;
    totalEmployerInsuranceAmount: number; totalCompanyPitAmount: number; totalCompanyCostAmount: number; mealAllowanceAmount: number };
  batch: { paid_employee_count: number; actual_paid_total: number; employee_insurance_total?: number; employer_insurance_total?: number;
    employee_pit_total?: number; company_pit_total?: number; actual_company_cost_total?: number } | null;
}) {
  const { employees, summary, batch } = input;
  const confirmations = employees.flatMap(employee => confirmedPayrollAccounting(employee.accounting) ?? []);
  const total = (pick: (item: (typeof confirmations)[number]) => number) => confirmations.reduce((sum, item) => sum + pick(item), 0);
  const open = employees.filter(employee => !isPayrollEmployeePaid(employee));
  const confirmed: PayrollStatusAmounts | null = confirmations.length === 0 ? null : {
    employeeInsurance: total(item => item.employeeInsuranceAmount), employeePit: total(item => item.employeePitAmount), net: total(item => item.netAmount),
    employerInsurance: total(item => item.employerInsuranceAmount), companyPit: total(item => item.companyPitAmount),
    // 지급 배치의 총인건비와 같은 항목이다. 법인장 보험비는 월에 한 번만 더한다.
    companyCost: total(item => item.netAmount + item.employeeInsuranceAmount + item.employeePitAmount + item.app.advanceAmount
      + item.employerInsuranceAmount + item.companyPitAmount) + confirmations[0].directorInsuranceAmount,
  };
  const paid: PayrollStatusAmounts | null = !batch || batch.paid_employee_count === 0 ? null : {
    employeeInsurance: Number(batch.employee_insurance_total ?? 0), employeePit: Number(batch.employee_pit_total ?? 0), net: Number(batch.actual_paid_total),
    employerInsurance: Number(batch.employer_insurance_total ?? 0), companyPit: Number(batch.company_pit_total ?? 0),
    companyCost: Number(batch.actual_company_cost_total ?? 0),
  };
  const expected: PayrollStatusAmounts = {
    employeeInsurance: summary.totalEmployeeInsuranceDeductionAmount, employeePit: summary.totalEmployeePitDeductionAmount, net: summary.totalNetAmount,
    employerInsurance: summary.totalEmployerInsuranceAmount, companyPit: summary.totalCompanyPitAmount,
    companyCost: summary.totalCompanyCostAmount - summary.mealAllowanceAmount,
  };
  return {
    target: employees.length, expected, confirmed, confirmedCount: confirmations.length, paid, paidCount: batch?.paid_employee_count ?? 0,
    insuranceUnregistered: open.filter(employee => employee.accounting?.app?.employeeInsuranceAmount === null).length,
    taxUndetermined: open.filter(employee => employee.tax?.status === "requires_review").length,
  };
}

// 필터 연동 파트 펼침: "전체"는 기본 정책(owner만 펼침)을 유지하고, 그 외 필터는 해당 필터에
// 맞는 직원이 있는 파트만 펼친다. 파트 인원 표시와 같은 matchesPayrollDashboardFilter 기준을 쓴다.
export const DEFAULT_EXPANDED_PAYROLL_PARTS: readonly string[] = ["owner"];

export function expandedPartsForPayrollFilter<T extends DashboardEmployee>(
  groups: readonly { part: string; employees: readonly T[] }[],
  filter: PayrollDashboardFilter,
  reviewUserIds?: ReadonlySet<number>,
): Set<string> {
  if (filter === "all") return new Set(DEFAULT_EXPANDED_PAYROLL_PARTS);
  return new Set(groups.filter((group) => group.employees.some((employee) => matchesPayrollDashboardFilter(employee, filter, reviewUserIds))).map((group) => group.part));
}
