import "server-only";

import { supabaseServer } from "@/lib/supabase/server";
import { isPayrollOwnerRole } from "@/lib/payroll/eligibility";
import { mapTaxSettingRow, TAX_SETTING_FIELDS } from "@/lib/payroll/tax-server";
import { matchesStandardTax, standardTaxNote, type StandardTaxRequest } from "@/lib/payroll/standard-tax";
import type { PayrollTaxSettingVersion } from "@/lib/payroll/tax";

type Result =
  | { ok: true; created: boolean; setting: PayrollTaxSettingVersion }
  | { ok: false; status: 404 | 409 | 500; code: string };
const refuse = (status: 404 | 409 | 500, code: string): Result => ({ ok: false, status, code });

/**
 * 표준 자격이 확인된 직원의 "첫" 세무 프로필만 만든다. 어떤 버전이든(수동·미래 적용·미적용) 있으면 만들지 않는다.
 * payroll_create_tax_setting_version_v1은 항상 다음 revision을 추가하므로 쓰지 않는다. revision 1을 직접 넣으면
 * 기존 제약·트리거가 그대로 지킨다: unique(user_id, revision)이 두 번째 프로필을 거절하고, 같은 직원 잠금(82119)과
 * 지급 완료 월 잠금은 payroll_tax_setting_paid_lock이 적용한다. 적용월은 화면 값이 아니라 저장된 첫 계약에서 정한다.
 */
export async function createStandardTaxSetting(actorId: number, userId: number, request: StandardTaxRequest): Promise<Result> {
  const [user, contracts, insurance] = await Promise.all([
    supabaseServer.from("users").select("id,role,is_active,hire_date,termination_date").eq("id", userId).eq("is_system_account", false).maybeSingle(),
    supabaseServer.from("payroll_contract_versions").select("calculation_basis,effective_from,effective_to").eq("user_id", userId).limit(2),
    supabaseServer.from("payroll_insurance_setting_versions").select("is_enrolled").eq("user_id", userId)
      .order("effective_month", { ascending: false }).order("revision", { ascending: false }).limit(1),
  ]);
  if (user.error || contracts.error || insurance.error) return refuse(500, "STANDARD_TAX_READ_FAILED");
  if (!user.data) return refuse(404, "USER_NOT_FOUND");
  const contract = contracts.data?.[0];
  if (!contract) return refuse(409, "STANDARD_TAX_CONTRACT_REQUIRED");
  const contractFrom = String(contract.effective_from);
  const contractMonth = `${contractFrom.slice(0, 7)}-01`;
  const hireDate = user.data.hire_date ? String(user.data.hire_date) : null;
  // 월 고정급 계약은 입사월 1일부터 저장된다. 그 밖에 입사일보다 이른 계약은 재입사 전 계약이다.
  const employmentFrom = hireDate && contract.calculation_basis === "fixed_monthly" ? `${hireDate.slice(0, 7)}-01` : hireDate;
  if (isPayrollOwnerRole(user.data.role) || user.data.is_active !== true || user.data.termination_date
    || contracts.data!.length !== 1 || contract.effective_to || !employmentFrom || contractFrom < employmentFrom) {
    return refuse(409, "STANDARD_TAX_MANUAL_REQUIRED");
  }
  if ((insurance.data?.[0]?.is_enrolled === true) !== (request.insurance === "enrolled")) return refuse(409, "STANDARD_TAX_INSURANCE_MISMATCH");
  const confirmed = await supabaseServer.from("payroll_accounting_confirmations").select("id")
    .eq("user_id", userId).gte("payroll_month", contractMonth).is("ended_at", null).limit(1);
  if (confirmed.error) return refuse(500, "STANDARD_TAX_READ_FAILED");
  if (confirmed.data?.length) return refuse(409, "PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE");

  const { data, error } = await supabaseServer.from("payroll_tax_setting_versions").insert({
    user_id: userId,
    effective_month: contractMonth,
    tax_mode: "resident_progressive",
    dependent_count: request.dependentCount,
    burden_mode: "employee_deducted",
    accounting_name: request.accountingName,
    // 급여 보험 설정을 그대로 따른다. 나중에 보험을 등록하면 프로필을 바꾸지 않아도 반영된다.
    insurance_deduction_mode: "payroll",
    manual_insurance_deduction_amount: 0,
    revision: 1,
    created_by: actorId,
    note: standardTaxNote(request),
  }).select(TAX_SETTING_FIELDS).single();
  if (!error && data) return { ok: true, created: true, setting: mapTaxSettingRow(data as Record<string, unknown>) };
  if (error?.message.includes("PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE")) return refuse(409, "PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE");
  if (error?.code !== "23505") return refuse(500, "STANDARD_TAX_SAVE_FAILED");
  // 이미 첫 프로필이 있다: 같은 요청의 재전송이면 그 결과를 돌려주고, 다른 값이면 건드리지 않는다.
  const existing = await supabaseServer.from("payroll_tax_setting_versions").select(TAX_SETTING_FIELDS)
    .eq("user_id", userId).order("revision", { ascending: true }).limit(2);
  if (existing.error || !existing.data?.length) return refuse(500, "STANDARD_TAX_READ_FAILED");
  const first = mapTaxSettingRow(existing.data[0] as Record<string, unknown>);
  return existing.data.length === 1 && matchesStandardTax(first, request, contractMonth.slice(0, 7))
    ? { ok: true, created: false, setting: first }
    : refuse(409, "STANDARD_TAX_PROFILE_EXISTS");
}
