import { confirmedPayrollAccounting, type PayrollAccountingStatus, type PayrollAccountingView } from "./accounting.ts";
import type { PayrollOverviewEmployee } from "@/lib/payroll/overview";

export type AttendancePayrollSummary = {
  employeeInsuranceDeductionAmount: number;
  incentiveAmount: number;
  penaltyAmount: number;
  advanceAmount: number;
  taxStatus: PayrollOverviewEmployee["tax"]["status"];
  taxMode: PayrollOverviewEmployee["tax"]["taxMode"];
  taxBurdenMode: PayrollOverviewEmployee["tax"]["taxBurdenMode"];
  calculatedPitAmount: number;
  employeePitDeductionAmount: number;
  companyPitAmount: number;
  /** confirmed이면 보험·TNCN 금액은 예상이 아니라 회계 확정액이다. */
  accountingStatus: PayrollAccountingStatus;
  /** 보험 설정이 없고 회계도 확정하지 않음: 보험 0원은 확정액이 아니다. */
  insuranceUndetermined?: boolean;
};

export function getAttendanceAdjustmentTotal(
  summary: Pick<AttendancePayrollSummary, "incentiveAmount" | "penaltyAmount" | "advanceAmount">,
) {
  return summary.incentiveAmount - summary.penaltyAmount - summary.advanceAmount;
}

export type AttendancePayrollIncentive = {
  sourceType: "automatic" | "manual";
  businessDate: string | null;
  category: string;
  reason: string;
  note: string | null;
  amount: number;
};

export type AttendancePayrollPenalty = {
  sourceType: "automatic" | "manual";
  businessDate: string;
  category: string;
  reason: string;
  note: string | null;
  minutes: number | null;
  amount: number;
};

export type AttendancePayrollAdvance = {
  sourceType: "manual";
  businessDate: string;
  category: "advance";
  reason: string;
  note: string | null;
  amount: number;
};

export type AttendancePayrollData = {
  perfectAttendanceCurrent: boolean;
  attendanceBonusEligible?: boolean;
  summary: AttendancePayrollSummary;
  incentives: AttendancePayrollIncentive[];
  penalties: AttendancePayrollPenalty[];
  advances: AttendancePayrollAdvance[];
  sourceReadiness: {
    readyForAccounting: boolean;
    blockingCodes: string[];
  };
};

export function selectAttendancePayrollSummary(
  employees: PayrollOverviewEmployee[],
  actorId: number,
  accounting?: PayrollAccountingView,
): AttendancePayrollData | null {
  const employee = employees.find((item) => item.userId === actorId);
  if (!employee) return null;
  const confirmed = confirmedPayrollAccounting(accounting);

  const incentives = [
    ...(employee.automaticIncentives ?? []).map((item) => ({
      sourceType: "automatic" as const,
      businessDate: item.businessDate,
      category: item.category,
      reason: item.description,
      note: null,
      amount: item.amount,
    })),
    ...employee.adjustments.filter((item) => item.kind === "incentive")
    .map((item) => ({
      sourceType: "manual" as const,
      businessDate: item.businessDate,
      category: item.category,
      reason: item.reason,
      note: item.note,
      amount: item.amount,
    })),
  ].sort((left, right) => (left.businessDate ?? "").localeCompare(right.businessDate ?? ""));
  const penalties = [
    ...employee.automaticPenalties.map((item) => ({
      sourceType: "automatic" as const,
      businessDate: item.businessDate,
      category: item.category,
      reason: item.description,
      note: null,
      minutes: item.minutes,
      amount: item.amount,
    })),
    ...employee.adjustments
      .filter((item) => item.kind === "penalty")
      .map((item) => ({
        sourceType: "manual" as const,
        businessDate: item.businessDate,
        category: item.category,
        reason: item.reason,
        note: item.note,
        minutes: null,
        amount: item.amount,
      })),
  ].sort((left, right) => left.businessDate.localeCompare(right.businessDate));
  const advances = employee.adjustments
    .filter((item) => item.kind === "advance")
    .map((item) => ({
      sourceType: "manual" as const,
      businessDate: item.businessDate,
      category: "advance" as const,
      reason: item.reason,
      note: item.note,
      amount: item.amount,
    }))
    .sort((left, right) => left.businessDate.localeCompare(right.businessDate));

  return {
    perfectAttendanceCurrent:
      employee.attendanceStanding?.perfectAttendanceCurrent === true,
    summary: {
      employeeInsuranceDeductionAmount:
        confirmed?.employeeInsuranceAmount ?? employee.amounts.employeeInsuranceDeductionAmount,
      incentiveAmount: employee.amounts.incentiveAmount,
      penaltyAmount: employee.amounts.penaltyAmount,
      advanceAmount: employee.amounts.advanceAmount,
      taxStatus: employee.tax.status,
      taxMode: employee.tax.taxMode,
      taxBurdenMode: employee.tax.taxBurdenMode,
      calculatedPitAmount: employee.tax.calculatedPitAmount,
      employeePitDeductionAmount: confirmed?.employeePitAmount ?? employee.tax.employeePitDeductionAmount,
      companyPitAmount: confirmed?.companyPitAmount ?? employee.tax.companyPitAmount,
      accountingStatus: accounting?.status ?? "unavailable",
      ...(!confirmed && accounting?.app && accounting.app.employeeInsuranceAmount === null ? { insuranceUndetermined: true } : {}),
    },
    incentives,
    penalties,
    advances,
    sourceReadiness: {
      readyForAccounting: employee.blockingCount === 0,
      blockingCodes: employee.blockingCount === 0
        ? []
        : [...new Set(employee.warningCodes)].sort(),
    },
  };
}
