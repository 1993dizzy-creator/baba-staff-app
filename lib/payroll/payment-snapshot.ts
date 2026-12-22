import "server-only";
import type { PayrollOverviewEmployee } from "@/lib/payroll/overview";
import type { PayrollRunEmployeeInput } from "@/lib/payroll/monthly-run";
import type { PayrollAccountingConfirmation } from "@/lib/payroll/accounting";
import { stablePayrollSourceHash } from "@/lib/payroll/source-export/stable-hash";

// 세금 합계·회사 인건비·장부 함수는 snapshot.employee의 이 경로에서 금액을 읽는다. 회계 확정액을 그 자리에
// 넣고, APP 예상액은 accountingConfirmation.app과 taxSnapshot에 그대로 남긴다.
function withConfirmedAmounts(employee:PayrollOverviewEmployee,confirmation:PayrollAccountingConfirmation):PayrollOverviewEmployee{
  return {...employee,
    amounts:{...employee.amounts,employeeInsuranceDeductionAmount:confirmation.employeeInsuranceAmount,employerInsuranceAmount:confirmation.employerInsuranceAmount,
      employeePitDeductionAmount:confirmation.employeePitAmount,companyPitAmount:confirmation.companyPitAmount,netPayoutAmount:confirmation.netAmount,currentAmount:confirmation.netAmount},
    tax:{...employee.tax,employeePitDeductionAmount:confirmation.employeePitAmount,companyPitAmount:confirmation.companyPitAmount}};
}

export function buildEmployeePaymentSnapshot(calculated:PayrollOverviewEmployee,raw:PayrollRunEmployeeInput,sourceSnapshot:Record<string,unknown>,confirmation?:PayrollAccountingConfirmation|null){
  const employee=confirmation?withConfirmedAmounts(calculated,confirmation):calculated;
  return {employee,contractSnapshot:raw.contractSnapshot,attendanceSnapshot:raw.attendanceSnapshot,insuranceSnapshot:raw.insuranceSnapshot,taxSnapshot:calculated.tax,levelSnapshot:employee.levelInfo,adjustmentsSnapshot:employee.adjustments,automaticItemsSnapshot:raw.items,automaticReviewsSnapshot:raw.reviews,partTimeExtraWorkSnapshot:raw.partTimeExtraWork,automaticIncentivesSnapshot:employee.automaticIncentives??[],automaticPenaltiesSnapshot:employee.automaticPenalties,sourceSnapshot,...(confirmation?{accountingConfirmation:confirmation}:{})};
}
export function payrollPaymentSnapshotHash(snapshot:unknown){return stablePayrollSourceHash(snapshot);}
