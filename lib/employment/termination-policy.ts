type TerminationPolicyUpdate = Record<string, unknown> & {
  termination_date?: string | null;
  is_active?: boolean;
};

type CurrentAccountState = {
  termination_date: string | null;
  is_active: boolean | null;
};

type TerminationPolicyResult =
  | { ok: true; update: TerminationPolicyUpdate }
  | { ok: false; reason: "future_termination_date" };

export function getVietnamDateKey(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function enforceTerminationAccountPolicy({
  update,
  current,
  today = getVietnamDateKey(),
  allowExplicitReactivationOnClear = false,
}: {
  update: TerminationPolicyUpdate;
  current: CurrentAccountState;
  today?: string;
  allowExplicitReactivationOnClear?: boolean;
}): TerminationPolicyResult {
  const hasTerminationUpdate = Object.prototype.hasOwnProperty.call(
    update,
    "termination_date"
  );
  const finalTerminationDate = hasTerminationUpdate
    ? update.termination_date ?? null
    : current.termination_date;

  if (finalTerminationDate && finalTerminationDate > today) {
    return { ok: false, reason: "future_termination_date" };
  }

  const enforcedUpdate = { ...update };

  if (finalTerminationDate) {
    enforcedUpdate.is_active = false;
  } else if (current.termination_date && hasTerminationUpdate) {
    const hasExplicitActiveUpdate = Object.prototype.hasOwnProperty.call(
      update,
      "is_active"
    );
    // A validated cancellation may explicitly restore access. Ordinary date
    // clearing remains non-reactivating and preserves the current state.
    enforcedUpdate.is_active =
      allowExplicitReactivationOnClear &&
      hasExplicitActiveUpdate &&
      update.is_active === true
        ? true
        : current.is_active === true;
  }

  return { ok: true, update: enforcedUpdate };
}

export type TerminationExpected = { hireDate: string | null; terminationDate: string | null; isActive: boolean; role: string };

/** The employment the sender saw; null when they were not sent (a page older than this check). */
export function readTerminationExpected(value: unknown): TerminationExpected | null {
  if (!value || typeof value !== "object") return null;
  const { hireDate, terminationDate, isActive, role } = value as Record<string, unknown>;
  const valid = (date: unknown): date is string | null => date === null || (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date));
  return valid(hireDate) && valid(terminationDate) && typeof isActive === "boolean" && typeof role === "string" ? { hireDate, terminationDate, isActive, role } : null;
}

// One table for the calendar and the employee management page. {detail}: the months or dates the database named.
const TERMINATION_FAILURES: Record<string, { status: number; ko: string; vi: string }> = {
  TERMINATION_STALE: { status: 409, ko: "직원의 재직 정보가 이미 변경되었습니다. 새로 조회한 뒤 다시 확인해주세요.", vi: "Thông tin làm việc của nhân viên đã thay đổi. Vui lòng tải lại rồi kiểm tra lại." },
  TERMINATION_BUSY: { status: 409, ko: "급여 또는 근태를 처리하는 중입니다. 저장되지 않았으니 잠시 후 다시 시도해주세요.", vi: "Đang xử lý lương hoặc chấm công. Chưa lưu, vui lòng thử lại sau giây lát." },
  TERMINATION_PAYROLL_LOCKED: { status: 409, ko: "회계확정 또는 지급이 시작된 급여월이 바뀌게 되어 저장할 수 없습니다. ({detail})", vi: "Không thể lưu vì sẽ thay đổi tháng lương đã xác nhận kế toán hoặc đã bắt đầu thanh toán. ({detail})" },
  TERMINATION_OPEN_ATTENDANCE: { status: 409, ko: "퇴근 처리되지 않은 근태가 있습니다. 먼저 퇴근을 처리해주세요. ({detail})", vi: "Còn chấm công chưa có giờ ra. Vui lòng xử lý giờ ra trước. ({detail})" },
  TERMINATION_ATTENDANCE_AFTER: { status: 409, ko: "마지막 재직일 이후 근태·휴무 기록이 있습니다. 날짜와 기록을 먼저 확인해주세요. ({detail})", vi: "Có chấm công hoặc ngày nghỉ sau ngày làm việc cuối cùng. Vui lòng kiểm tra ngày và dữ liệu trước. ({detail})" },
  TERMINATION_DATE_IN_FUTURE: { status: 400, ko: "마지막 재직일은 오늘 이후 날짜로 설정할 수 없습니다.", vi: "Ngày làm việc cuối cùng không thể sau ngày hôm nay." },
  TERMINATION_DATE_BEFORE_HIRE_DATE: { status: 400, ko: "마지막 재직일은 입사일보다 빠를 수 없습니다.", vi: "Ngày làm việc cuối cùng không thể sớm hơn ngày vào làm." },
  TERMINATION_NOT_ALLOWED: { status: 403, ko: "대표·마스터 계정은 퇴사 처리할 수 없습니다.", vi: "Không thể xử lý nghỉ việc cho tài khoản chủ hoặc master." },
  REHIRE_DATE_NOT_AFTER_TERMINATION: { status: 400, ko: "복귀일은 이전 퇴사일 다음날부터 선택할 수 있습니다. 퇴사를 잘못 처리했다면 퇴사 처리 취소를 이용해주세요.", vi: "Ngày làm lại phải sau ngày nghỉ việc trước đó. Nếu xử lý nghỉ việc nhầm, vui lòng dùng chức năng hủy nghỉ việc." },
  REHIRE_PREVIOUS_PAYROLL_UNPAID: { status: 409, ko: "이전 근무분의 급여 지급 완료 기록이 없는 달이 있어 복귀 처리할 수 없습니다. ({detail})", vi: "Có tháng làm việc trước chưa có ghi nhận đã thanh toán lương nên chưa thể cho làm lại. ({detail})" },
  REHIRE_REQUIRED: { status: 400, ko: "퇴사 취소는 같은 입사일로만 할 수 있습니다. 다시 입사한 직원은 복귀 처리를 이용해주세요.", vi: "Chỉ có thể hủy nghỉ việc với ngày vào làm cũ. Nếu nhân viên vào làm lại, vui lòng dùng chức năng cho làm lại." },
  // The database does not have the protected save yet and refused the whole request.
  TERMINATION_NOT_READY: { status: 503, ko: "퇴사 처리 보호 기능이 아직 적용되지 않아 저장하지 않았습니다. 관리자에게 문의해주세요.", vi: "Chức năng bảo vệ khi xử lý nghỉ việc chưa được áp dụng nên chưa lưu. Vui lòng liên hệ quản trị viên." },
};

export function terminationFailure(code: string, lang: "ko" | "vi", detail?: string | null) {
  const failure = TERMINATION_FAILURES[code];
  return { status: failure.status, body: { ok: false, code, error: failure[lang].replace(" ({detail})", detail ? ` (${detail})` : "") } };
}

/** The refusal in a database error of a save that changes the termination date; null for any other error. */
export function terminationFailureCode(message: string | null | undefined) {
  if (message?.includes("INVALID_EMPLOYEE_UPDATE_KEY")) return "TERMINATION_NOT_READY";
  return Object.keys(TERMINATION_FAILURES).find((code) => message?.includes(code)) ?? null;
}
