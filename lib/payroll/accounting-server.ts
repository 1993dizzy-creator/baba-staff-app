import "server-only";
import { supabaseServer } from "@/lib/supabase/server";
import { stablePayrollSourceHash } from "@/lib/payroll/source-export/stable-hash";
import type { PayrollAccountingConfirmation, PayrollAccountingView, PayrollAppExpectedAmounts } from "@/lib/payroll/accounting";
import type { PayrollRunEmployeeInput } from "@/lib/payroll/monthly-run";
import type { PayrollOverviewEmployee } from "@/lib/payroll/overview";

type StoredConfirmation = PayrollAccountingConfirmation & { paid: boolean; ended: boolean; superseded?: boolean };
export type PayrollAccountingLoad = {
  state: "available" | "unavailable" | "unknown";
  byUser: Map<number, StoredConfirmation>;
  /** 직원별 최신 이력 행의 "ID:상태". 해제된 행도 포함하며 payroll_confirm_accounting_v1과 같은 값이다. */
  versions: Map<number, string>;
};

const TABLE = "payroll_accounting_confirmations";
/** 테이블 자체가 없을 때만 "미적용 DB"로 본다. 그 밖의 오류는 모두 확인 불가(지급 차단)다. */
export const missingPayrollAccounting = (error: { code?: string; message: string }) =>
  ["42P01", "PGRST205"].includes(error.code ?? "") && error.message.includes(TABLE);

/** 월(또는 직원 한 명)의 회계확정을 한 번만 읽는다. 해제된 기록은 미확정과 같으며 이력 상태(versions)에만 쓴다. */
export async function loadPayrollAccounting(month: string, userId?: number): Promise<PayrollAccountingLoad> {
  const byUser = new Map<number, StoredConfirmation>(), versions = new Map<number, string>();
  try {
    const query = supabaseServer.from(TABLE)
      .select("id,user_id,basis,source_ref,approval_reference,app_source_hash,app_amounts,employee_insurance_amount,employer_insurance_amount,employee_pit_amount,company_pit_amount,net_amount,difference_reason,confirmed_by,confirmed_at,paid_payment_id,ended_at,end_reason,source:payroll_accounting_sources!inner(source_id,source_version,source_fingerprint,director_insurance_amount)")
      .eq("payroll_month", `${month}-01`)
      .or("ended_at.is.null,end_reason.in.(payment_cancelled,source_superseded,revoked)")
      .order("id", { ascending: true });
    const { data, error } = await (userId === undefined ? query : query.eq("user_id", userId));
    if (error) {
      if (missingPayrollAccounting(error)) return { state: "unavailable", byUser, versions };
      throw error;
    }
    for (const value of data ?? []) {
      const row = value as unknown as Record<string, unknown> & { source: Record<string, unknown> };
      versions.set(Number(row.user_id), `${row.id}:${row.ended_at != null ? row.end_reason : row.paid_payment_id != null ? "paid" : "active"}`);
      if (row.end_reason === "revoked") continue;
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
        paid: row.paid_payment_id != null, ended: row.ended_at != null, superseded: row.end_reason === "source_superseded",
      });
    }
    return { state: "available", byUser, versions };
  } catch (error) {
    console.error("[PAYROLL_ACCOUNTING_READ_FAILED]", (error as { code?: string } | null)?.code);
    return { state: "unknown", byUser: new Map(), versions: new Map() };
  }
}

/**
 * 급여 계산 전에 읽는 직원별 APP 원천 행의 상태. 확정·지급 함수가 잠금 안에서 다시 비교해, 계산과 저장 사이에
 * 바뀐 원천이 이전 계산으로 확정·지급되는 것을 막는다. 회계확정 기능이 아직 없는 DB에서는 null이다.
 */
export async function loadPayrollSourceStates(month: string, userIds: number[]): Promise<Record<string, string> | null> {
  const { data, error } = await supabaseServer.rpc("payroll_source_states_v1", { p_month: `${month}-01`, p_user_ids: userIds });
  if (!error) return (data ?? {}) as Record<string, string>;
  if (error.code === "PGRST202") return null;
  throw error;
}

/** 원천 상태는 DB 비교용이다. 계산 hash에 넣지 않으며 DB가 비교한 뒤 저장 스냅샷에서 지운다. */
export const withPayrollSourceState = <T extends { accountingConfirmation?: object }>(snapshot: T, sourceState: string | undefined): T =>
  snapshot.accountingConfirmation && sourceState
    ? { ...snapshot, accountingConfirmation: { ...snapshot.accountingConfirmation, sourceState } } : snapshot;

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

/** 보험 설정이 등록된 적 없으면 계산 엔진의 보험 0원은 예상치가 아니라 "미등록"이다. 미가입으로 등록된 0원은 예상치다. */
export function payrollAppExpectedAmounts(employee: PayrollOverviewEmployee, raw: PayrollRunEmployeeInput): PayrollAppExpectedAmounts {
  const insurance = raw.insuranceSnapshot;
  const insuranceKnown = insurance.settingVersionId !== null || insurance.isDirectorInsuranceMapped;
  // 급여 보험공제를 반영하는 세액은 보험을 모르면 함께 미확정이다.
  const taxKnown = employee.tax.status !== "requires_review"
    && (insuranceKnown || employee.tax.status === "not_applicable" || employee.tax.insuranceDeductionMode !== "payroll");
  return {
    preInsurancePayoutAmount: employee.amounts.preInsurancePayoutAmount, advanceAmount: employee.amounts.advanceAmount,
    employeeInsuranceAmount: insuranceKnown ? employee.amounts.employeeInsuranceDeductionAmount : null,
    employerInsuranceAmount: insuranceKnown ? employee.amounts.employerInsuranceAmount : null,
    employeePitAmount: taxKnown ? employee.tax.employeePitDeductionAmount : null,
    companyPitAmount: taxKnown ? employee.tax.companyPitAmount : null,
    netAmount: taxKnown && insuranceKnown ? employee.amounts.currentAmount : null,
  };
}

export function resolvePayrollAccounting(
  employee: PayrollOverviewEmployee, raw: PayrollRunEmployeeInput | undefined, load: PayrollAccountingLoad,
): PayrollAccountingView {
  if (load.state !== "available") return { status: load.state, sourceHash: null, app: null, confirmation: null };
  const stored = load.byUser.get(employee.userId);
  const sourceHash = raw ? payrollAccountingSourceHash(employee, raw) : null;
  const app = raw ? payrollAppExpectedAmounts(employee, raw) : null;
  const version = load.versions.get(employee.userId) ?? "none";
  if (!stored) return { status: "unconfirmed", sourceHash, app, confirmation: null, version };
  const { paid, ended, superseded, ...confirmation } = stored;
  // 지급된 확정은 지급 당시 근거이므로 이후 원천이 바뀌어도 그대로 둔다.
  const valid = !ended && (paid || stored.sourceHash === sourceHash);
  return valid ? { status: "confirmed", sourceHash, app, confirmation, version }
    : { status: "recheck", sourceHash, app, confirmation, version, recheckReason: superseded ? "document" : ended ? "cancelled" : "app" };
}
