import "server-only";
import { supabaseServer } from "@/lib/supabase/server";
import { stablePayrollSourceHash } from "@/lib/payroll/source-export/stable-hash";
import type { PayrollAccountingConfirmation, PayrollAccountingView, PayrollAppExpectedAmounts } from "@/lib/payroll/accounting";
import type { PayrollRunEmployeeInput } from "@/lib/payroll/monthly-run";
import type { PayrollOverviewEmployee } from "@/lib/payroll/overview";

type StoredConfirmation = PayrollAccountingConfirmation & { paid: boolean; ended: boolean };
export type PayrollAccountingLoad = {
  state: "available" | "unavailable" | "unknown";
  byUser: Map<number, StoredConfirmation>;
};

const TABLE = "payroll_accounting_confirmations";
/** 테이블 자체가 없을 때만 "미적용 DB"로 본다. 그 밖의 오류는 모두 확인 불가(지급 차단)다. */
export const missingPayrollAccounting = (error: { code?: string; message: string }) =>
  ["42P01", "PGRST205"].includes(error.code ?? "") && error.message.includes(TABLE);

/** 월(또는 직원 한 명)의 회계확정을 한 번만 읽는다. 해제된 기록은 미확정과 같으므로 읽지 않는다. */
export async function loadPayrollAccounting(month: string, userId?: number): Promise<PayrollAccountingLoad> {
  const byUser = new Map<number, StoredConfirmation>();
  try {
    const query = supabaseServer.from(TABLE)
      .select("id,user_id,basis,source_ref,approval_reference,app_source_hash,app_amounts,employee_insurance_amount,employer_insurance_amount,employee_pit_amount,company_pit_amount,net_amount,difference_reason,confirmed_by,confirmed_at,paid_payment_id,ended_at,source:payroll_accounting_sources!inner(source_id,source_version,source_fingerprint,director_insurance_amount)")
      .eq("payroll_month", `${month}-01`)
      .or("ended_at.is.null,end_reason.eq.payment_cancelled")
      .order("id", { ascending: true });
    const { data, error } = await (userId === undefined ? query : query.eq("user_id", userId));
    if (error) {
      if (missingPayrollAccounting(error)) return { state: "unavailable", byUser };
      throw error;
    }
    for (const value of data ?? []) {
      const row = value as unknown as Record<string, unknown> & { source: Record<string, unknown> };
      const optional = (item: unknown) => item == null ? null : String(item);
      byUser.set(Number(row.user_id), {
        id: Number(row.id), basis: row.basis === "exception" ? "exception" : "statement",
        sourceRef: optional(row.source_ref), approvalReference: optional(row.approval_reference),
        sourceId: optional(row.source.source_id), sourceVersion: optional(row.source.source_version),
        sourceFingerprint: optional(row.source.source_fingerprint),
        directorInsuranceAmount: Number(row.source.director_insurance_amount),
        sourceHash: String(row.app_source_hash), app: row.app_amounts as PayrollAppExpectedAmounts,
        employeeInsuranceAmount: Number(row.employee_insurance_amount), employerInsuranceAmount: Number(row.employer_insurance_amount),
        employeePitAmount: Number(row.employee_pit_amount), companyPitAmount: Number(row.company_pit_amount),
        netAmount: Number(row.net_amount), differenceReason: optional(row.difference_reason),
        confirmedBy: Number(row.confirmed_by), confirmedAt: String(row.confirmed_at),
        paid: row.paid_payment_id != null, ended: row.ended_at != null,
      });
    }
    return { state: "available", byUser };
  } catch (error) {
    console.error("[PAYROLL_ACCOUNTING_READ_FAILED]", (error as { code?: string } | null)?.code);
    return { state: "unknown", byUser: new Map() };
  }
}

/**
 * 확정이 근거로 삼은 APP 급여 원천(계약·근태·레벨·추가근무·인센티브·패널티·가불)의 해시.
 * 보험·TNCN 설정은 회계가 확정할 값의 예상치일 뿐이므로 넣지 않는다.
 */
export function payrollAccountingSourceHash(employee: PayrollOverviewEmployee, raw: PayrollRunEmployeeInput) {
  return stablePayrollSourceHash({
    userId: employee.userId, contracts: raw.contractSnapshot, attendance: raw.attendanceSnapshot, level: employee.levelInfo,
    items: raw.items.filter(item => item.category !== "insurance_employee_deduction"), extraWork: raw.partTimeExtraWork,
    adjustments: employee.adjustments, preInsurancePayoutAmount: employee.amounts.preInsurancePayoutAmount,
    advanceAmount: employee.amounts.advanceAmount,
  });
}

export function payrollAppExpectedAmounts(employee: PayrollOverviewEmployee): PayrollAppExpectedAmounts {
  const taxKnown = employee.tax.status !== "requires_review";
  return {
    preInsurancePayoutAmount: employee.amounts.preInsurancePayoutAmount, advanceAmount: employee.amounts.advanceAmount,
    employeeInsuranceAmount: employee.amounts.employeeInsuranceDeductionAmount,
    employerInsuranceAmount: employee.amounts.employerInsuranceAmount,
    employeePitAmount: taxKnown ? employee.tax.employeePitDeductionAmount : null,
    companyPitAmount: taxKnown ? employee.tax.companyPitAmount : null,
    netAmount: taxKnown ? employee.amounts.currentAmount : null,
  };
}

export function resolvePayrollAccounting(
  employee: PayrollOverviewEmployee, raw: PayrollRunEmployeeInput | undefined, load: PayrollAccountingLoad,
): PayrollAccountingView {
  if (load.state !== "available") return { status: load.state, sourceHash: null, app: null, confirmation: null };
  const stored = load.byUser.get(employee.userId);
  const sourceHash = raw ? payrollAccountingSourceHash(employee, raw) : null;
  const app = raw ? payrollAppExpectedAmounts(employee) : null;
  if (!stored) return { status: "unconfirmed", sourceHash, app, confirmation: null };
  const { paid, ended, ...confirmation } = stored;
  // 지급된 확정은 지급 당시 근거이므로 이후 원천이 바뀌어도 그대로 둔다.
  const valid = !ended && (paid || stored.sourceHash === sourceHash);
  return { status: valid ? "confirmed" : "recheck", sourceHash, app, confirmation };
}
