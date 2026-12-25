import "server-only";

import { supabaseServer } from "@/lib/supabase/server";
import { mapTaxSettingRow } from "@/lib/payroll/tax-server";
import type { StandardTaxRequest } from "@/lib/payroll/standard-tax";
import type { PayrollTaxSettingVersion } from "@/lib/payroll/tax";

type Result =
  | { ok: true; created: boolean; setting: PayrollTaxSettingVersion }
  | { ok: false; status: number; code: string };

const REFUSALS: Record<string, [number, string]> = {
  user_not_found: [404, "USER_NOT_FOUND"],
  profile_exists: [409, "STANDARD_TAX_PROFILE_EXISTS"],
  contract_required: [409, "STANDARD_TAX_CONTRACT_REQUIRED"],
  manual_required: [409, "STANDARD_TAX_MANUAL_REQUIRED"],
  // 대기 중 계약이 바뀌었다: 저장하지 않았고, 다시 시도하면 바뀐 계약으로 확인한다.
  contract_changed: [409, "STANDARD_TAX_CONTRACT_CHANGED"],
  insurance_mismatch: [409, "STANDARD_TAX_INSURANCE_MISMATCH"],
  locked: [409, "PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE"],
};

/**
 * 표준 자격이 확인된 직원의 "첫" 세무 프로필만 만든다. 권한·첫 계약·적용월·기존 프로필·보험·회계 확정·지급 확인과
 * 저장은 모두 RPC 한 트랜잭션에서 한다. RPC가 아직 없는 DB에서는 저장하지 않고 미설정으로 남긴다(직접 저장으로 대신하지 않는다).
 */
export async function createStandardTaxSetting(actorId: number, userId: number, request: StandardTaxRequest): Promise<Result> {
  const { data, error } = await supabaseServer.rpc("payroll_create_standard_tax_setting_v1", {
    p_user_id: userId,
    p_resident_confirmed: request.residentConfirmed,
    p_contract_term_confirmed: request.contractTermConfirmed,
    p_employee_bears_confirmed: request.employeeBearsConfirmed,
    p_insurance_enrolled: request.insurance === "enrolled",
    p_dependent_count: request.dependentCount,
    p_accounting_name: request.accountingName,
    p_actor_user_id: actorId,
  });
  if (error) {
    if (error.code === "PGRST202" || error.code === "42883") return { ok: false, status: 503, code: "STANDARD_TAX_UNAVAILABLE" };
    if (error.code === "42501") return { ok: false, status: 403, code: "FORBIDDEN" };
    if (error.code === "22023") return { ok: false, status: 400, code: "STANDARD_TAX_NOT_CONFIRMED" };
    if (error.message.includes("PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE")) return { ok: false, status: 409, code: "PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE" };
    return { ok: false, status: 500, code: "STANDARD_TAX_SAVE_FAILED" };
  }
  const result = data as { status?: string; setting?: Record<string, unknown> } | null;
  if ((result?.status === "created" || result?.status === "existing") && result.setting) {
    return { ok: true, created: result.status === "created", setting: mapTaxSettingRow(result.setting) };
  }
  const [status, code] = REFUSALS[String(result?.status)] ?? [500, "STANDARD_TAX_SAVE_FAILED"];
  return { ok: false, status, code };
}
