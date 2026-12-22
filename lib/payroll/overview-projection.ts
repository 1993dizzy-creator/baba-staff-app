import { calculatePayrollInsuranceTotals } from "./insurance";
import { getPayrollHeaderAmount } from "./payroll-page-display";
import type { PayrollOverviewEmployee } from "./overview";
import { calculateAccountingTaxableCompensationAmount, calculateEmployeePit } from "./tax";

export type PayrollOverviewProjectedSummary = ReturnType<typeof calculatePayrollInsuranceTotals> & {
  includedEmployeeCount: number;
  unavailableEmployeeCount: number;
  partial: boolean;
  /** 합계에는 포함했지만 TNCN을 확정할 수 없는 인원. 그 세액은 0원 확정이 아니다. */
  taxUndeterminedEmployeeCount: number;
};

export function buildPayrollOverviewProjectedSummary(
  employees: readonly PayrollOverviewEmployee[],
  directorInsuranceAmount: number,
): PayrollOverviewProjectedSummary | null {
  const included = employees.flatMap((employee) => {
    if (employee.firstMonthPolicyReview) return [];
    const contractMonthlyAmount = employee.firstMonthProration?.amount ?? getPayrollHeaderAmount(employee);
    if (contractMonthlyAmount === null) return [];
    const preInsurancePayoutAmount = Math.max(0,
        contractMonthlyAmount
        + employee.amounts.incentiveAmount
        + employee.amounts.overtimeAmount
        + employee.amounts.holidayWorkPremiumAmount
        + employee.amounts.otherAdditionAmount
        - employee.amounts.automaticPenaltyAmount
        - employee.amounts.manualPenaltyAmount
        - employee.amounts.otherDeductionAmount,
      );
    const taxableCompensationAmount = calculateAccountingTaxableCompensationAmount({
      preInsurancePayoutAmount,
      taxExemptCompensationAmount: employee.amounts.taxExemptCompensationAmount,
      companyPaidInsuranceTaxableAmount: employee.amounts.companyPaidInsuranceTaxableAmount,
    });
    const tax = calculateEmployeePit({
      taxableCompensationAmount,
      employeeInsuranceDeductionAmount: employee.amounts.employeeInsuranceDeductionAmount,
      policy: employee.tax.policySnapshot,
      profile: employee.tax.profileSnapshot,
    });
    return [{
      taxUndetermined: employee.tax.status === "requires_review" || tax.status === "requires_review",
      preInsurancePayoutAmount,
      employeeInsuranceDeductionAmount: employee.amounts.employeeInsuranceDeductionAmount,
      employeePitDeductionAmount: tax.employeePitDeductionAmount,
      companyPitAmount: tax.companyPitAmount,
      advanceAmount: employee.amounts.advanceAmount,
      employerInsuranceAmount: employee.amounts.employerInsuranceAmount,
    }];
  });
  if (included.length === 0) return null;
  const totals = calculatePayrollInsuranceTotals({
    preInsurancePayoutAmounts: included.map((item) => item.preInsurancePayoutAmount),
    employeeDeductionAmounts: included.map((item) => item.employeeInsuranceDeductionAmount),
    employeePitDeductionAmounts: included.map((item) => item.employeePitDeductionAmount),
    companyPitAmounts: included.map((item) => item.companyPitAmount),
    advanceAmounts: included.map((item) => item.advanceAmount),
    employerAmounts: included.map((item) => item.employerInsuranceAmount),
    directorAmount: directorInsuranceAmount,
  });
  const unavailableEmployeeCount = employees.length - included.length;
  return { ...totals, includedEmployeeCount: included.length, unavailableEmployeeCount, partial: unavailableEmployeeCount > 0,
    taxUndeterminedEmployeeCount: included.filter((item) => item.taxUndetermined).length };
}
