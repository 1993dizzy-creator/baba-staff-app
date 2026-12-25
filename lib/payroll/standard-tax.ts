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
  return `표준 자격 확인 등록: 세무 거주자 · 근로계약 3개월 이상 · 세금 직원 부담 · 보험 ${request.insurance === "enrolled" ? "가입" : "미가입"}(적용월 기준) · 부양가족 ${request.dependentCount}명`;
}

/** 저장된 첫 버전의 값이 이 확인 내용과 같은지. 누가·어느 요청으로 저장했는지는 알 수 없다. */
function sameValues(version: PayrollTaxSettingVersion, userId: number, request: StandardTaxRequest) {
  return version.userId === userId && version.revision === 1 && version.taxMode === "resident_progressive"
    && version.dependentCount === request.dependentCount && version.burdenMode === "employee_deducted"
    && version.accountingName === request.accountingName && version.insuranceDeductionMode === "payroll"
    && version.note === standardTaxNote(request);
}

/**
 * 전체 이력으로 판단한다. "same"은 그 프로필 하나만 있고 적용월까지 같을 때뿐이다.
 * 같은 프로필 뒤에 다른 버전이 추가됐거나 적용월이 다르면 현재 설정이 이 내용이라고 볼 수 없다("changed").
 */
export function compareStandardTaxHistory(history: PayrollTaxSettingVersion[], userId: number, request: StandardTaxRequest, effectiveMonth: string): "none" | "same" | "changed" | "other" {
  if (history.length === 0) return "none";
  if (!history.some((version) => sameValues(version, userId, request))) return "other";
  return history.length === 1 && history[0].effectiveMonth.slice(0, 7) === effectiveMonth ? "same" : "changed";
}

/**
 * created: 이 요청으로 저장됐다고 서버가 답했다.
 * same: 같은 설정이 저장돼 있음을 확인했다(이 요청이 저장했다고 단정하지 않는다).
 * failed: 저장을 확인하지 못했거나 거절됐다.
 */
export type StandardTaxResult = { result: "created" | "same" } | { result: "failed"; code: string | null };

async function readHistory<T>(url: string, userId: number, owner: "employee" | "user"): Promise<T[]> {
  const response = await fetch(url, { cache: "no-store" });
  const data = await response.json();
  if (!response.ok || data?.ok !== true || !Array.isArray(data.history) || Number(data[owner]?.id) !== userId) throw new Error("READ_FAILED");
  return data.history;
}

/** 저장된 상태를 읽어 판단한다. 읽지 못했거나 아직 아무것도 없으면 null(결과를 모름). */
async function storedResult(userId: number, request: StandardTaxRequest, effectiveMonth?: string): Promise<StandardTaxResult | null> {
  const [history, contracts] = await Promise.all([
    readHistory<PayrollTaxSettingVersion>(`/api/admin/payroll/tax-settings?userId=${userId}`, userId, "employee"),
    // 적용월은 첫 계약월이다. 화면이 모르는 경우(직원 상세)에만 계약을 함께 읽는다.
    effectiveMonth ? null : readHistory<{ effectiveFrom: string }>(`/api/admin/payroll/contracts?userId=${userId}`, userId, "user"),
  ]);
  const month = effectiveMonth ?? contracts?.map((contract) => contract.effectiveFrom.slice(0, 7)).sort()[0] ?? "";
  const stored = compareStandardTaxHistory(history, userId, request, month);
  if (stored === "none") return null;
  return stored === "same" ? { result: "same" } : { result: "failed", code: stored === "changed" ? "STANDARD_TAX_CHANGED" : "STANDARD_TAX_PROFILE_EXISTS" };
}

/**
 * 직원 생성·직원 상세 공용 저장. 요청은 한 번만 보내며 자동 재전송하지 않는다.
 * 서버가 명시적으로 거절하면 그대로 실패다(이력에서 같은 값을 찾아 성공으로 바꾸지 않는다).
 * 응답 유실·5xx처럼 결과를 모를 때만 저장된 상태를 읽어 확인한다.
 */
export async function saveStandardTax(userId: number, request: StandardTaxRequest, options: { effectiveMonth?: string; checkFirst?: boolean } = {}): Promise<StandardTaxResult> {
  const { effectiveMonth, checkFirst } = options;
  if (checkFirst) {
    try {
      const stored = await storedResult(userId, request, effectiveMonth);
      if (stored) return stored;
    } catch {
      return { result: "failed", code: null };
    }
  }
  try {
    const response = await fetch("/api/admin/payroll/tax-settings", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId, standard: request }),
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data?.ok === true && typeof data.created === "boolean") return { result: data.created ? "created" : "same" };
    const code = typeof data?.code === "string" ? data.code : null;
    // 408은 처리 여부를 알 수 없다. 503 UNAVAILABLE은 함수가 없어 저장하지 않았다는 명시적인 답이다.
    if ((response.status >= 400 && response.status < 500 && response.status !== 408) || code === "STANDARD_TAX_UNAVAILABLE") {
      return { result: "failed", code: code && Object.hasOwn(MESSAGES, code) ? code : "STANDARD_TAX_REFUSED" };
    }
  } catch { /* 응답 유실: 아래에서 확인한다. */ }
  try {
    return await storedResult(userId, request, effectiveMonth) ?? { result: "failed", code: null };
  } catch {
    return { result: "failed", code: null };
  }
}

export function standardTaxSameMessage(lang: "ko" | "vi") {
  return lang === "vi" ? "Đã xác nhận có sẵn cài đặt TNCN giống hệt đang được lưu." : "같은 내용의 TNCN 설정이 저장되어 있음을 확인했습니다.";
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
    ko: "확인한 보험 상태가 첫 급여계약 적용월의 보험 설정과 다릅니다. 보험 설정을 먼저 확인해주세요.",
    vi: "Tình trạng bảo hiểm đã xác nhận khác với cài đặt bảo hiểm của tháng bắt đầu hợp đồng lương đầu tiên. Vui lòng kiểm tra bảo hiểm trước.",
  },
  STANDARD_TAX_PROFILE_EXISTS: {
    ko: "이미 다른 TNCN 설정이 있어 저장하지 않았습니다. 직원 상세에서 확인해주세요.",
    vi: "Đã có cài đặt TNCN khác nên không lưu. Vui lòng kiểm tra trong thông tin nhân viên.",
  },
  STANDARD_TAX_CHANGED: {
    ko: "저장된 TNCN 설정의 적용월이 다르거나 이후 다른 설정이 추가되어 완료로 처리하지 않았습니다. 직원 상세에서 현재 설정을 확인해주세요.",
    vi: "Cài đặt TNCN đã lưu có tháng áp dụng khác hoặc đã có cài đặt khác được thêm sau đó nên chưa coi là hoàn tất. Vui lòng kiểm tra cài đặt hiện tại trong thông tin nhân viên.",
  },
  STANDARD_TAX_CONTRACT_CHANGED: {
    ko: "저장하는 동안 급여계약이 바뀌어 TNCN을 등록하지 않았습니다. 계약을 확인한 뒤 다시 시도해주세요.",
    vi: "Hợp đồng lương đã thay đổi trong lúc lưu nên chưa đăng ký TNCN. Vui lòng kiểm tra hợp đồng rồi thử lại.",
  },
  STANDARD_TAX_REFUSED: {
    ko: "서버가 요청을 거절하여 TNCN을 등록하지 않았습니다. 로그인 상태와 권한을 확인해주세요.",
    vi: "Máy chủ đã từ chối yêu cầu nên chưa đăng ký TNCN. Vui lòng kiểm tra đăng nhập và quyền hạn.",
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
