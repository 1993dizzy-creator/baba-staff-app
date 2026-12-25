// TNCN 표준 자격(세무 거주자 · 3개월 이상 근로계약 · 세금 직원 부담)을 관리자가 확인한 직원의 첫 세무 프로필.
// 급여 형태·국적·이름·입사일로 추정하지 않는다. 확인하지 않은 항목이 하나라도 있으면 요청을 만들지 않고,
// 프로필이 없는 상태(지급 전 확인 필요)가 그대로 남는다. 세액 계산은 기존 엔진(tax.ts)만 한다.
// tests/에서 "@/" 별칭 없이 직접 실행되므로 상대 경로 import만 쓴다.
import type { PayrollTaxSettingVersion } from "./tax.ts";

export type StandardTaxInsurance = "not_enrolled" | "enrolled";

/** 화면 입력. 기본값은 모두 "확인 안 함"이다(기본값을 승인으로 보지 않는다). */
export type StandardTaxDraft = {
  resident: boolean;
  contractTerm: boolean;
  employeeBears: boolean;
  insurance: "" | StandardTaxInsurance;
  dependents: string;
  accountingName: string;
};
export const EMPTY_STANDARD_TAX_DRAFT: StandardTaxDraft = Object.freeze({
  resident: false, contractTerm: false, employeeBears: false, insurance: "", dependents: "", accountingName: "",
} as const);

export type StandardTaxRequest = {
  residentConfirmed: true;
  contractTermConfirmed: true;
  employeeBearsConfirmed: true;
  insurance: StandardTaxInsurance;
  dependentCount: number;
  accountingName: string;
};

/** 서버·화면 공용 검증: 모든 항목이 명시적으로 확인된 경우에만 값을 돌려준다. */
export function parseStandardTaxRequest(value: unknown): StandardTaxRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const accountingName = typeof body.accountingName === "string" ? body.accountingName.trim() : "";
  if (body.residentConfirmed !== true || body.contractTermConfirmed !== true || body.employeeBearsConfirmed !== true
    || (body.insurance !== "not_enrolled" && body.insurance !== "enrolled")
    || typeof body.dependentCount !== "number" || !Number.isSafeInteger(body.dependentCount)
    || body.dependentCount < 0 || body.dependentCount > 1000
    || !accountingName || accountingName.length > 200) return null;
  return { residentConfirmed: true, contractTermConfirmed: true, employeeBearsConfirmed: true,
    insurance: body.insurance, dependentCount: body.dependentCount, accountingName };
}

export function standardTaxRequest(draft: StandardTaxDraft): StandardTaxRequest | null {
  return parseStandardTaxRequest({
    residentConfirmed: draft.resident, contractTermConfirmed: draft.contractTerm, employeeBearsConfirmed: draft.employeeBears,
    insurance: draft.insurance, dependentCount: /^\d+$/.test(draft.dependents) ? Number(draft.dependents) : null,
    accountingName: draft.accountingName,
  });
}

/** 감사용 메모: 관리자가 무엇을 확인하고 등록했는지 프로필 이력에 남긴다. */
export function standardTaxNote(request: StandardTaxRequest) {
  return `표준 자격 확인 등록: 세무 거주자 · 근로계약 3개월 이상 · 세금 직원 부담 · 보험 ${request.insurance === "enrolled" ? "가입" : "현재 미가입"} · 부양가족 ${request.dependentCount}명`;
}

/** 저장된 버전이 이 요청으로 만든 프로필인지(재시도·응답 유실 때 다시 저장하지 않기 위한 비교). */
export function matchesStandardTax(
  version: Pick<PayrollTaxSettingVersion, "revision" | "effectiveMonth" | "taxMode" | "dependentCount" | "burdenMode" | "accountingName" | "insuranceDeductionMode" | "note">,
  request: StandardTaxRequest,
  effectiveMonth?: string,
) {
  return version.revision === 1 && version.taxMode === "resident_progressive" && version.dependentCount === request.dependentCount
    && version.burdenMode === "employee_deducted" && version.accountingName === request.accountingName
    && version.insuranceDeductionMode === "payroll" && version.note === standardTaxNote(request)
    && (effectiveMonth === undefined || version.effectiveMonth.slice(0, 7) === effectiveMonth);
}

/** 직원 상세의 저장: 거절·응답 유실이면 실제 이력을 다시 읽어 저장된 것만 저장으로 본다(자동 재전송 없음). */
export async function saveStandardTax(userId: number, request: StandardTaxRequest): Promise<{ saved: boolean; code: unknown }> {
  let code: unknown = null;
  try {
    const response = await fetch("/api/admin/payroll/tax-settings", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId, standard: request }),
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data?.ok === true) return { saved: true, code: null };
    code = data?.code;
  } catch { /* 응답 유실: 아래에서 확인한다. */ }
  try {
    const response = await fetch(`/api/admin/payroll/tax-settings?userId=${userId}`, { cache: "no-store" });
    const data = await response.json();
    return { saved: response.ok && Array.isArray(data.history) && data.history.some((item: PayrollTaxSettingVersion) => matchesStandardTax(item, request)), code };
  } catch {
    return { saved: false, code };
  }
}

const MESSAGES: Record<string, { ko: string; vi: string }> = {
  STANDARD_TAX_NOT_CONFIRMED: {
    ko: "TNCN 표준 확인 항목을 모두 확인·입력해주세요. 확인할 수 없으면 '나중에 확인'으로 두세요.",
    vi: "Hãy xác nhận và nhập đủ các mục TNCN tiêu chuẩn. Nếu chưa xác nhận được, hãy chọn 'Xác nhận sau'.",
  },
  STANDARD_TAX_CONTRACT_REQUIRED: {
    ko: "유효한 첫 급여계약이 없어 TNCN을 등록하지 않았습니다. 급여계약을 먼저 저장해주세요.",
    vi: "Chưa có hợp đồng lương đầu tiên hợp lệ nên chưa đăng ký TNCN. Vui lòng lưu hợp đồng lương trước.",
  },
  STANDARD_TAX_MANUAL_REQUIRED: {
    ko: "퇴사·재입사·계약 변경 이력이 있거나 표준 대상이 아니어서 자동 등록하지 않았습니다. TNCN 설정에서 직접 확인해주세요.",
    vi: "Có lịch sử nghỉ việc, vào làm lại, đổi hợp đồng hoặc không thuộc diện tiêu chuẩn nên không tự đăng ký. Vui lòng kiểm tra trực tiếp trong cài đặt TNCN.",
  },
  STANDARD_TAX_UNAVAILABLE: {
    ko: "TNCN 자동 등록 기능이 아직 준비되지 않아 등록하지 않았습니다(미확정). 직원 상세의 TNCN에서 직접 입력할 수 있습니다.",
    vi: "Chức năng tự đăng ký TNCN chưa sẵn sàng nên chưa đăng ký (chưa xác định). Có thể nhập trực tiếp trong mục TNCN của nhân viên.",
  },
  STANDARD_TAX_INSURANCE_MISMATCH: {
    ko: "확인한 보험 상태가 등록된 보험 설정과 다릅니다. 보험 설정을 먼저 확인해주세요.",
    vi: "Tình trạng bảo hiểm đã xác nhận khác với cài đặt bảo hiểm đã lưu. Vui lòng kiểm tra bảo hiểm trước.",
  },
  STANDARD_TAX_PROFILE_EXISTS: {
    ko: "이미 다른 TNCN 설정이 있어 저장하지 않았습니다. 직원 상세에서 확인해주세요.",
    vi: "Đã có cài đặt TNCN khác nên không lưu. Vui lòng kiểm tra trong thông tin nhân viên.",
  },
  PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE: {
    ko: "이미 지급 또는 회계 확정된 급여월이 있어 TNCN을 등록하지 않았습니다.",
    vi: "Đã có tháng lương được trả hoặc kế toán xác nhận nên không đăng ký TNCN.",
  },
};
export function standardTaxErrorMessage(lang: "ko" | "vi", code: unknown) {
  return (typeof code === "string" && Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : null)?.[lang]
    ?? (lang === "vi" ? "Chưa xác nhận được việc đăng ký TNCN. Khi thử lại, hệ thống kiểm tra trước đã lưu hay chưa nên không bị trùng." : "TNCN 등록이 확인되지 않았습니다. 다시 시도하면 저장 여부를 먼저 확인하므로 중복 등록되지 않습니다.");
}
