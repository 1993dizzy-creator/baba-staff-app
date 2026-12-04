import { getAttendanceMonthRange, isValidAttendanceDate, parsePositiveUserId } from "./api-policy";

const versionPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const LEAVE_WORK_CHANGED = "baba_leave_work_changed";

export function isLeaveVersion(value: unknown): value is string {
  return typeof value === "string" && versionPattern.test(value);
}

export function readObservedLeaveState(body: Record<string, unknown>) {
  const version = body.expected_version;
  const approval = body.expected_approval;
  if (version !== null && !isLeaveVersion(version)) return null;
  if (approval !== null && (typeof approval !== "string" || approval.length > 80)) return null;
  return { version, approval };
}

export function leaveLocation(date: string | null, month: string | null, recordId: string | null) {
  const selected = isValidAttendanceDate(date) ? date
    : getAttendanceMonthRange(month) ? `${month}-01` : null;
  return { date: selected, recordId: isValidAttendanceDate(date) ? parsePositiveUserId(recordId) : null };
}

export const leaveStateChangedMessage = {
  ko: "휴무 상태가 변경되었습니다. 새로고침한 뒤 다시 확인해 주세요.",
  vi: "Trạng thái nghỉ đã thay đổi. Vui lòng tải lại và kiểm tra.",
} as const;
