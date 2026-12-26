import "server-only";

import { getEmployeeLevelInfo } from "@/lib/employee-level/server";
import type { EmployeeLevelInfo } from "@/lib/employee-level/types";
import type {
  PayrollRunEmployeeInput,
  PayrollRunItemInput,
  PayrollSnapshotUserRow,
} from "@/lib/payroll/monthly-run";
import type { PayrollContract } from "@/lib/payroll/types";
import type { PayrollOverviewPeriod } from "@/lib/payroll/overview-period";
import { calculateCombinedSalary } from "@/lib/payroll/compensation";
import { calculatePayrollInsuranceTotals } from "@/lib/payroll/insurance";
import { calculateContractMonthlyEquivalent } from "@/lib/payroll/work-policy";
import type { MonthlyAttendanceStanding } from "@/lib/attendance/monthly-standing";
import type { PartTimeExtraWorkCandidate } from "@/lib/payroll/part-time-extra-work";
import type { PayrollReviewDates } from "./review-lines.ts";
import type { PayrollAccountingView } from "@/lib/payroll/accounting";
import {
  calculateManualAdjustmentTotals,
  calculatePayrollPayoutAmounts,
  calculateSalesMenuIncentiveTotals,
  type PayrollAdjustmentKind,
} from "@/lib/payroll/adjustments";
import {
  calculateAccountingTaxableCompensationAmount,
  calculateEmployeePit,
  type PayrollEmployeeTaxCalculation,
  type PayrollTaxPolicyVersion,
  type PayrollTaxSettingVersion,
} from "@/lib/payroll/tax";

export type PayrollMonthlyAdjustment = { id:number;kind:PayrollAdjustmentKind;category:string;amount:number;businessDate:string;reason:string;note:string|null;sourceType:"manual"|"sales_menu_incentive";sourceKey:string|null;createdAt:string;cancelledAt?:string|null;cancelledBy?:number|null;cancellationReason?:string|null };

export type PayrollOverviewEmployee = {
  firstMonthProration?: { amount: number };
  firstMonthPolicyReview?: boolean;
  userId: number;
  name: string;
  username: string;
  birthDate: string | null;
  part: string | null;
  position: string | null;
  role: string | null;
  levelInfo: EmployeeLevelInfo;
  calculationStatus: "calculable" | "requires_review" | "unavailable";
  recognizedWorkdays: number;
  recognizedMinutes: number;
  insuranceEnrolled: boolean;
  tax: PayrollEmployeeTaxCalculation;
  contract: PayrollContract | null;
  levelApplication: {
    currentLevel: number | null;
    earnedRaiseCount: number | null;
    raiseAmountPerStep: number | null;
    accruedRaiseAmount: number | null;
    status: "applied" | "not_applicable" | "requires_review";
    /** Present only when the level counts but its raise is not paid (accrued = 0₫). */
    raiseExcluded?: "salary_raise_disabled";
  };
  amounts: {
    contractSalary: number | null;
    fixedRaiseAmount: number | null;
    combinedSalary: number | null;
    contractMonthlyEquivalent: number | null;
    contractBaseSalary: number | null;
    accruedWorkAmount: number;
    levelRaiseAmount: number | null;
    paidLeaveAmount: number;
    overtimeAmount: number;
    partTimeExtraWorkAmount: number;
    holidayWorkPremiumAmount: number;
    taxableOvertimeAmount: number;
    taxExemptOvertimeAmount: number;
    taxExemptCompensationAmount: number;
    taxableOtherAdditionAmount: number;
    unearnedCompensationAmount: number;
    latePenaltyAmount: number;
    earlyLeavePenaltyAmount: number;
    otherAdditionAmount: number;
    otherDeductionAmount: number;
    currentAmount: number | null;
    workAppliedAmount: number | null;
    incentiveAmount: number;
    manualIncentiveAmount: number;
    automaticIncentiveAmount: number;
    salesMenuIncentiveAmount: number;
    incentiveCount: number;
    automaticPenaltyAmount: number;
    manualPenaltyAmount: number;
    penaltyAmount: number;
    penaltyCount: number;
    advanceAmount: number;
    advanceCount: number;
    insuranceBaseAmount: number;
    preInsurancePayoutAmount: number;
    employeeInsuranceDeductionAmount: number;
    companyPaidInsuranceTaxableAmount: number;
    employeePitDeductionAmount: number;
    companyPitAmount: number;
    netPayoutAmount: number;
    employerInsuranceAmount: number;
  };
  adjustments: PayrollMonthlyAdjustment[];
  automaticPenalties: Array<{sourceType:"automatic";category:"late"|"early_leave"|"unauthorized_absence";businessDate:string;minutes:number;amount:number;attendanceRecordId:number|null;description:string}>;
  automaticIncentives?: Array<{sourceType:"automatic";category:"attendance_bonus";businessDate:null;amount:number;description:string;sourceSnapshot:Record<string,unknown>}>;
  partTimeExtraWork: PartTimeExtraWorkCandidate[];
  unresolvedAttendanceCount: number;
  attendanceMetrics: {
    lateCount: number;
    lateMinutes: number;
    earlyLeaveCount: number;
    earlyLeaveMinutes: number;
  };
  reviewCount: number;
  blockingCount: number;
  /** 급여 산정 사유만 담는다. 보험·TNCN(회계) 사유는 tax.warningCodes에 있다. */
  warningCodes: string[];
  payment?: {user_id:number;payment_status:"unpaid"|"paid";calculated_net_amount:number|null;actual_paid_amount:number|null;difference_amount:number|null;difference_reason:string|null;payment_date:string|null;fund_account_id:number|null;fund_account?:{display_name:string}|null;paid_at:string|null;paid_by:number|null;paid_actor?:{name:string|null;full_name:string|null;username:string|null}|null}|null;
  batchStatus?: "paying"|"completed"|null;
  batchId?: number|null;
  calculationHash?: string|null;
  bulkPaymentEligible?: boolean;
  /** 조회 응답에만 붙는 회계확정 상태. 지급 스냅샷의 employee에는 넣지 않는다. */
  accounting?: PayrollAccountingView;
  /** 조회 응답에만 붙는 검토 사유별 날짜(표시 전용). 지급 스냅샷·hash의 employee에는 넣지 않는다. */
  reviewDates?: PayrollReviewDates;
  attendanceStanding?: MonthlyAttendanceStanding | null;
};

function sum(items: PayrollRunItemInput[], category: string, direction?: "addition" | "deduction") {
  return items
    .filter((entry) => entry.category === category && (!direction || entry.direction === direction))
    .reduce((total, entry) => total + Number(entry.amount || 0), 0);
}

function activeContract(contracts: PayrollContract[], date: string) {
  const matches = contracts.filter((contract) =>
    contract.effectiveFrom <= date && (!contract.effectiveTo || contract.effectiveTo > date)
  );
  return matches.length === 1 ? matches[0] : null;
}

export function buildPayrollOverviewEmployee(input: {
  employee: PayrollRunEmployeeInput;
  user: PayrollSnapshotUserRow;
  contracts: PayrollContract[];
  carriedItems?: PayrollRunItemInput[];
  period: PayrollOverviewPeriod;
  adjustments?: PayrollMonthlyAdjustment[];
  taxPolicy?: PayrollTaxPolicyVersion | null;
  taxSetting?: PayrollTaxSettingVersion | null;
}): PayrollOverviewEmployee {
  const { employee, user, period } = input;
  const contract = activeContract(input.contracts, period.asOfDate);
  const levelInfo = getEmployeeLevelInfo(user, period.levelAsOfDate);
  const compensation = contract ? calculateCombinedSalary(contract, levelInfo) : null;
  const levelStatus = !levelInfo.eligible
    ? "not_applicable" as const
    : compensation?.combinedSalary === null
      ? "requires_review" as const
      : "applied" as const;
  const items = [...employee.items, ...(input.carriedItems ?? [])];
  const accruedWorkAmount = sum(items, "base_work", "addition");
  const paidLeaveAmount = sum(items, "paid_leave", "addition");
  const overtimeAmount = sum(items, "overtime", "addition");
  const partTimeExtraWorkAmount = sum(items, "part_time_extra_work", "addition");
  const holidayWorkPremiumAmount = sum(items, "holiday_work_premium", "addition");
  const taxableOvertimeAmount = items.filter(entry=>entry.category==="overtime"&&entry.direction==="addition"&&entry.taxTreatment==="taxable_compensation").reduce((total,entry)=>total+entry.amount,0);
  const taxExemptOvertimeAmount = items.filter(entry=>entry.category==="overtime"&&entry.direction==="addition"&&entry.taxTreatment==="tax_exempt_compensation").reduce((total,entry)=>total+entry.amount,0);
  const taxExemptCompensationAmount = items.filter(entry=>entry.direction==="addition"&&entry.taxTreatment==="tax_exempt_compensation").reduce((total,entry)=>total+entry.amount,0);
  const latePenaltyAmount = sum(items, "late_deduction", "deduction");
  const earlyLeavePenaltyAmount = sum(items, "early_leave_deduction", "deduction");
  const unauthorizedAbsencePenaltyAmount=sum(items,"unauthorized_absence_deduction","deduction");
  const automaticPenalties=items.filter(entry=>entry.direction==="deduction"&&["late_deduction","early_leave_deduction","unauthorized_absence_deduction"].includes(entry.category)).map(entry=>({sourceType:"automatic" as const,category:entry.category==="late_deduction"?"late" as const:entry.category==="early_leave_deduction"?"early_leave" as const:"unauthorized_absence" as const,businessDate:entry.businessDate??"",minutes:Number(entry.sourceSnapshot.penaltyMinutes??entry.sourceSnapshot.lateMinutes??entry.sourceSnapshot.minutes??0),amount:entry.amount,attendanceRecordId:entry.sourceSnapshot.attendanceRecordId===null||entry.sourceSnapshot.attendanceRecordId===undefined?null:Number(entry.sourceSnapshot.attendanceRecordId),description:entry.description}));
  const adjustments=input.adjustments??[];
  const manualAdjustmentTotals=calculateManualAdjustmentTotals(adjustments);
  const {manualIncentiveAmount,manualPenaltyAmount,advanceAmount}=manualAdjustmentTotals;
  const {salesMenuIncentiveAmount,salesMenuIncentiveCount}=calculateSalesMenuIncentiveTotals(adjustments);
  const automaticIncentives=items.filter(entry=>entry.direction==="addition"&&entry.category==="attendance_bonus");const attendanceBonusAmount=automaticIncentives.reduce((total,entry)=>total+entry.amount,0);const automaticIncentiveAmount=attendanceBonusAmount+salesMenuIncentiveAmount;const incentiveAmount=manualIncentiveAmount+automaticIncentiveAmount;const automaticPenaltyAmount=latePenaltyAmount+earlyLeavePenaltyAmount+unauthorizedAbsencePenaltyAmount;const penaltyAmount=automaticPenaltyAmount+manualPenaltyAmount;const workAppliedAmount=accruedWorkAmount+paidLeaveAmount;
  const knownCategories = new Set(["base_work", "paid_leave", "overtime", "part_time_extra_work", "holiday_work_premium", "attendance_bonus", "late_deduction", "early_leave_deduction", "unauthorized_absence_deduction", "insurance_employee_deduction"]);
  const otherAdditionAmount = items.filter((entry) => entry.direction === "addition" && !knownCategories.has(entry.category)).reduce((total, entry) => total + entry.amount, 0);
  const taxableOtherAdditionAmount = items.filter((entry) => entry.direction === "addition" && !knownCategories.has(entry.category) && entry.taxTreatment === "taxable_compensation").reduce((total, entry) => total + entry.amount, 0);
  const otherDeductionAmount = items.filter((entry) => entry.direction === "deduction" && !knownCategories.has(entry.category)).reduce((total, entry) => total + entry.amount, 0);
  const unearnedCompensationAmount=items.reduce((total,entry)=>{const amount=Number(entry.sourceSnapshot.unearnedCompensationAmount??0);return total+(Number.isSafeInteger(amount)&&amount>0?amount:0)},0);
  const extraCompensationReview = compensation?.reviewCode && !employee.reviews.some(review => review.warningCode === compensation.reviewCode) ? 1 : 0;
  const blockingCount = employee.reviews.filter((review) => review.reviewLevel === "blocking").length + extraCompensationReview;
  const warningCodes = [...new Set([...employee.reviews.map((review) => review.warningCode), ...(compensation?.reviewCode ? [compensation.reviewCode] : [])])];
  const automaticPreInsuranceAmount=items.filter(entry=>entry.category!=="insurance_employee_deduction").reduce((total,entry)=>total+(entry.direction==="addition"?entry.amount:-entry.amount),0);
  const employeeInsuranceDeductionAmount=employee.insuranceSnapshot.employeeDeductionAmount;
  const companyPaidInsuranceTaxableAmount=employee.insuranceSnapshot.companyPaidInsuranceTaxableAmount;
  const payrollAdjustmentIncentiveAmount=manualIncentiveAmount+salesMenuIncentiveAmount;
  const {preInsurancePayoutAmount}=calculatePayrollPayoutAmounts({automaticPreInsuranceAmount,manualIncentiveAmount:payrollAdjustmentIncentiveAmount,manualPenaltyAmount,employeeInsuranceDeductionAmount,advanceAmount});
  const taxableCompensationAmount=calculateAccountingTaxableCompensationAmount({preInsurancePayoutAmount,taxExemptCompensationAmount,companyPaidInsuranceTaxableAmount});
  const tax=calculateEmployeePit({taxableCompensationAmount,employeeInsuranceDeductionAmount,policy:input.taxPolicy??null,profile:input.taxSetting??null,reviewWarningCodes:items.flatMap(entry=>entry.taxReviewCode?[entry.taxReviewCode]:[])});
  const {netPayoutAmount}=calculatePayrollPayoutAmounts({automaticPreInsuranceAmount,manualIncentiveAmount:payrollAdjustmentIncentiveAmount,manualPenaltyAmount,employeeInsuranceDeductionAmount,employeePitDeductionAmount:tax.employeePitDeductionAmount,advanceAmount});
  const unavailable = period.future || !contract || compensation?.combinedSalary===null;
  const requiresReview = !unavailable && (employee.reviews.length > 0 || levelStatus === "requires_review");
  const days = ((employee.attendanceSnapshot.days ?? []) as Array<{ facts?: { lateMinutes?: number; earlyLeaveMinutes?: number } }>);
  const unresolvedAttendanceCount=new Set(employee.reviews.filter(review=>review.businessDate&&["MISSING_CHECK_IN","MISSING_CHECK_OUT","INVALID_TIME_RANGE"].includes(review.warningCode)).map(review=>review.businessDate)).size;

  return {
    ...(employee.attendanceSnapshot.firstMonthProration?{firstMonthProration:employee.attendanceSnapshot.firstMonthProration as {amount:number}}:{}),
    ...(employee.attendanceSnapshot.firstMonthPolicyReview?{firstMonthPolicyReview:true}:{}),
    userId: user.id,
    name: user.name || user.full_name || user.username,
    username: user.username,
    birthDate: user.birth_date,
    part: user.part,
    position: user.position,
    role: user.role,
    levelInfo,
    calculationStatus: compensation?.reviewCode && !period.future ? "requires_review" : unavailable ? "unavailable" : requiresReview ? "requires_review" : "calculable",
    recognizedWorkdays: employee.recognizedWorkdays,
    recognizedMinutes: employee.recognizedMinutes,
    insuranceEnrolled: employee.insuranceSnapshot.isEnrolled,
    tax,
    contract,
    adjustments,
    automaticPenalties,
    automaticIncentives: automaticIncentives.map(entry=>({sourceType:"automatic" as const,category:"attendance_bonus" as const,businessDate:null,amount:entry.amount,description:entry.description,sourceSnapshot:entry.sourceSnapshot})),
    unresolvedAttendanceCount,
    levelApplication: {
      currentLevel: levelInfo.level,
      earnedRaiseCount: levelInfo.eligible || levelInfo.reason === "PROGRAM_DISABLED" ? levelInfo.earnedRaiseCount : null,
      raiseAmountPerStep: levelInfo.eligible || levelInfo.reason === "PROGRAM_DISABLED" ? levelInfo.raiseAmountPerStep : null,
      accruedRaiseAmount: compensation?.levelRaiseAmount ?? null,
      status: levelStatus,
      // Absent for every legacy case (keeps calculation hashes); explains a 0₫ raise.
      // Hourly compensation is expressed per hour; historical raise-exclusion flags remain honored.
      ...(levelInfo.eligible && compensation?.levelRaiseExcluded
        ? { raiseExcluded: compensation.levelRaiseExcluded }
        : {}),
    },
    amounts: {
      contractSalary: contract?.baseSalary ?? null,
      fixedRaiseAmount: contract?.fixedRaiseAmount ?? null,
      combinedSalary: compensation?.combinedSalary ?? null,
      contractMonthlyEquivalent: contract && compensation && compensation.combinedSalary !== null
        ? calculateContractMonthlyEquivalent(contract, compensation.combinedSalary)
        : null,
      contractBaseSalary: contract?.baseSalary ?? null,
      accruedWorkAmount,
      levelRaiseAmount: compensation?.levelRaiseAmount ?? null,
      paidLeaveAmount,
      overtimeAmount,
      partTimeExtraWorkAmount,
      holidayWorkPremiumAmount,
      taxableOvertimeAmount,
      taxExemptOvertimeAmount,
      taxExemptCompensationAmount,
      taxableOtherAdditionAmount,
      unearnedCompensationAmount,
      latePenaltyAmount,
      earlyLeavePenaltyAmount,
      otherAdditionAmount,
      otherDeductionAmount,
      currentAmount: unavailable || tax.status === "requires_review" ? null : netPayoutAmount,
      workAppliedAmount: unavailable ? null : workAppliedAmount,
      manualIncentiveAmount,automaticIncentiveAmount,salesMenuIncentiveAmount,incentiveAmount,incentiveCount:manualAdjustmentTotals.incentiveCount+automaticIncentives.length+salesMenuIncentiveCount,automaticPenaltyAmount,manualPenaltyAmount,penaltyAmount,penaltyCount:manualAdjustmentTotals.penaltyCount+items.filter(entry=>entry.direction==="deduction"&&["late_deduction","early_leave_deduction","unauthorized_absence_deduction"].includes(entry.category)).length,advanceAmount,advanceCount:manualAdjustmentTotals.advanceCount,
      insuranceBaseAmount:employee.insuranceSnapshot.insuranceBaseAmount,preInsurancePayoutAmount,employeeInsuranceDeductionAmount,companyPaidInsuranceTaxableAmount,employeePitDeductionAmount:tax.employeePitDeductionAmount,companyPitAmount:tax.companyPitAmount,netPayoutAmount,employerInsuranceAmount:employee.insuranceSnapshot.employerAmount,
    },
    attendanceMetrics: {
      lateCount: days.filter((day) => Number(day.facts?.lateMinutes || 0) > 0).length,
      lateMinutes: employee.lateMinutes,
      earlyLeaveCount: days.filter((day) => Number(day.facts?.earlyLeaveMinutes || 0) > 0).length,
      earlyLeaveMinutes: employee.earlyLeaveMinutes,
    },
    partTimeExtraWork: employee.partTimeExtraWork,
    reviewCount: employee.reviews.length + extraCompensationReview,
    blockingCount,
    warningCodes,
    attendanceStanding: null,
  };
}

export function buildPayrollOverviewSummary(employees:PayrollOverviewEmployee[],directorInsuranceAmount:number){return calculatePayrollInsuranceTotals({preInsurancePayoutAmounts:employees.map(employee=>employee.amounts.preInsurancePayoutAmount),employeeDeductionAmounts:employees.map(employee=>employee.amounts.employeeInsuranceDeductionAmount),employeePitDeductionAmounts:employees.map(employee=>employee.amounts.employeePitDeductionAmount),companyPitAmounts:employees.map(employee=>employee.amounts.companyPitAmount),advanceAmounts:employees.map(employee=>employee.amounts.advanceAmount),employerAmounts:employees.map(employee=>employee.amounts.employerInsuranceAmount),directorAmount:directorInsuranceAmount});}
