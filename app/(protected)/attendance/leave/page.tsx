"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { usePathname } from "next/navigation";
import Container from "@/components/Container";
import { LeavePendingBanner } from "@/components/attendance/LeavePendingBanner";
import LoadingState from "@/components/LoadingState";
import SubNav from "@/components/SubNav";
import { useLanguage } from "@/lib/language-context";
import { getAttendanceTabs } from "@/lib/navigation/attendance-tabs";
import { commonText, attendanceText } from "@/lib/text";
import { getUser, isAdmin } from "@/lib/supabase/auth";
import { useSearchParams } from "next/navigation";
import { APPROVAL_STATUS, LEAVE_ACTION, isPendingLeaveApproval } from "@/lib/attendance/status";
import { leaveLocation } from "@/lib/attendance/leave-state";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { LEAVE_WORK_CHANGED } from "@/lib/attendance/leave-state";
import { getPartMeta, getPartKey } from "@/lib/common/parts";
import { getEmployeeRoleRank, isOwnerOrMasterRole } from "@/lib/common/roles";
import { getBusinessDate } from "@/lib/common/business-time";
import { attendanceFetch } from "@/lib/auth/client-session";
import EmployeeNameWithLevel from "@/components/employee/EmployeeNameWithLevel";
import type { EmployeeLevelInfo } from "@/lib/employee-level/types";
import { isDateKey, isEmployedOn } from "@/lib/employment/eligibility";
import { isAttendanceTrackingUser } from "@/lib/attendance/tracking-policy";
import AttendancePerfectScoreBadge from "@/components/attendance/AttendancePerfectScoreBadge";
import { useMonthlyAttendanceSummary } from "@/components/attendance/useMonthlyAttendanceSummary";

type UserRow = {
  id: string | number;
  name: string;
  username: string;
  part: string | null;
  position: string | null;
  role: string | null;
  is_active: boolean;
  hire_date: string | null;
  termination_date: string | null;
  is_system_account: boolean;
  attendance_tracking_enabled: boolean;
  birthdayMonthDay: string | null;
  levelInfo?: EmployeeLevelInfo;
};

type AttendanceRecord = {
  id: number;
  user_id: string | number;
  work_date: string;
  status: string;
  note: string | null;
  approval_status: string | null;
  leave_state_version?: string | null;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string | null;
};

type Feedback = {
  type: "success" | "error";
  message: string;
} | null;

// 베트남 법정공휴일 — attendance_records/휴무 신청과 완전히 분리된 표시 전용 정보다.
// "이 날짜는 법정공휴일이다"만 의미하며, 휴무 자동 생성·승인 자동 변경·급여 가산
// 등 어떤 부수효과도 갖지 않는다.
type Holiday = {
  id: number | null;
  holidayDate: string;
  holidayCode: string;
  nameKo: string;
  nameVi: string;
  holidayGroup: string;
  isPaidHoliday: boolean;
  isEmployerSelected: boolean;
  /** BABA 내부 운영 지침 배율(매장 영업 + 200% 적용) — 법정 지급률이 아니다. API는
   * "실제로 200%가 적용되는" 날짜만 반환하지만, 1일짜리 공휴일(신정/흥왕기념일/
   * 통일기념일/노동절)은 정책 row 없이 자동 적용이라 이 값이 null일 수 있다 — 이
   * 필드가 null이어도 이 날짜가 반환됐다는 사실 자체가 이미 "적용됨"을 뜻한다. */
  internalPayMultiplier: number | null;
};

type LeaveUsers = { users: UserRow[]; displayNames: Record<string, string> };

const usersRequests = new Map<string, Promise<LeaveUsers>>();
const leaveRecordRequests = new Map<string, Promise<AttendanceRecord[]>>();
const holidayRequests = new Map<string, Promise<Holiday[]>>();

function requestUsers(date: Date) {
  const { startDate } = getMonthRange(date);
  const month = startDate.slice(0, 7);
  const requestKey = `${readWorkBannerScope()}:attendance-users:${month}`;
  const existing = usersRequests.get(requestKey);
  if (existing) return existing;

  const request = attendanceFetch(`/api/attendance/users?mode=leave_month&month=${month}`)
    .then(async (response) => {
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) {
        throw new Error(result?.message || "USERS_REQUEST_FAILED");
      }
      // 사장급(owner/master)은 휴무 관리 대상 직원 목록에서 제외한다.
      return {
        users: ((result.users || []) as UserRow[]).filter((user) => !isOwnerOrMasterRole(user.role)),
        displayNames: (result.displayNames ?? {}) as Record<string, string>,
      };
    })
    .finally(() => {
      if (usersRequests.get(requestKey) === request) usersRequests.delete(requestKey);
    });

  usersRequests.set(requestKey, request);
  return request;
}

function requestLeaveRecords(date: Date) {
  const { startDate } = getMonthRange(date);
  const month = startDate.slice(0, 7);
  const requestKey = `${readWorkBannerScope()}:${month}:all`;
  const existing = leaveRecordRequests.get(requestKey);
  if (existing) return existing;

  const request = attendanceFetch(
    `/api/attendance/records?scope=leave_month&month=${month}`
  )
    .then(async (response) => {
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) {
        throw new Error(result?.message || "LEAVE_RECORDS_REQUEST_FAILED");
      }
      return (result.records || []) as AttendanceRecord[];
    })
    .finally(() => {
      if (leaveRecordRequests.get(requestKey) === request) {
        leaveRecordRequests.delete(requestKey);
      }
    });

  leaveRecordRequests.set(requestKey, request);
  return request;
}

// 공휴일은 비핵심 정보 레이어다 — 실패해도 휴무 캘린더 자체(users/leave records)는
// 그대로 정상 렌더되어야 하므로, 호출부(loadHolidays)에서 실패를 console.warn만
// 하고 별도 feedback을 띄우지 않는다.
function requestHolidays(date: Date) {
  const { startDate } = getMonthRange(date);
  const month = startDate.slice(0, 7);
  const requestKey = `${readWorkBannerScope()}:attendance-holidays:${month}`;
  const existing = holidayRequests.get(requestKey);
  if (existing) return existing;

  const request = attendanceFetch(`/api/attendance/holidays?month=${month}`)
    .then(async (response) => {
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) {
        throw new Error(result?.code || "HOLIDAYS_REQUEST_FAILED");
      }
      return (result.holidays || []) as Holiday[];
    })
    .finally(() => {
      if (holidayRequests.get(requestKey) === request) {
        holidayRequests.delete(requestKey);
      }
    });

  holidayRequests.set(requestKey, request);
  return request;
}

function isNetworkError(error: unknown) {
  return error instanceof TypeError;
}

function formatDateKey(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getMonthRange(date: Date) {
  const start = new Date(date.getFullYear(), date.getMonth(), 1);
  const end = new Date(date.getFullYear(), date.getMonth() + 1, 0);

  return {
    startDate: formatDateKey(start),
    endDate: formatDateKey(end),
  };
}

function getCalendarCells(date: Date) {
  const year = date.getFullYear();
  const month = date.getMonth();
  const firstDate = new Date(year, month, 1);
  const lastDate = new Date(year, month + 1, 0);

  const cells: Array<{ day: number; type: "empty" | "current"; dateKey?: string }> = [];

  for (let i = 0; i < firstDate.getDay(); i += 1) {
    cells.push({ day: 0, type: "empty" });
  }

  for (let day = 1; day <= lastDate.getDate(); day += 1) {
    cells.push({
      day,
      type: "current",
      dateKey: formatDateKey(new Date(year, month, day)),
    });
  }

  return cells;
}

function formatMonthTitle(lang: "ko" | "vi", date: Date) {
  if (lang === "vi") return `Tháng ${date.getMonth() + 1}\n${date.getFullYear()}`;
  return `${String(date.getFullYear()).slice(2)}년 ${date.getMonth() + 1}월`;
}

function normalizeId(value?: string | number | null) {
  return String(value ?? "");
}

function getApprovalStatus(record: AttendanceRecord) {
  return record.approval_status === APPROVAL_STATUS.APPROVED
    ? APPROVAL_STATUS.APPROVED
    : isPendingLeaveApproval(record.approval_status) ? APPROVAL_STATUS.PENDING : "unknown";
}

function formatSummaryDate(dateKey: string) {
  const date = new Date(`${dateKey}T12:00:00`);
  return {
    text: String(date.getDate()),
    day: date.getDay(),
  };
}

export default function AttendanceLeavePage() {
  const scope = useWorkBannerScope();
  return <AttendanceLeaveCalendar key={scope ?? "session"} />;
}

function AttendanceLeaveCalendar() {
  const searchParams = useSearchParams();
  const destination = leaveLocation(searchParams.get("date"), searchParams.get("month"), searchParams.get("recordId"));
  const { lang } = useLanguage();
  const pathname = usePathname();
  const tabs = getAttendanceTabs(pathname, lang);
  const t = attendanceText[lang];
  const c = commonText[lang];


  const [currentUser] = useState(() => getUser());
  const canManageLeave = isAdmin(currentUser);

  const todayWorkDate = getBusinessDate();

  const initialSelectedDate = destination.date ?? todayWorkDate;
  const initialCalendarDate = new Date(`${initialSelectedDate}T12:00:00`);

  const [calendarDate, setCalendarDate] = useState(initialCalendarDate);
  const perfectSummary = useMonthlyAttendanceSummary(formatDateKey(calendarDate).slice(0, 7));
  const [users, setUsers] = useState<UserRow[]>([]);
  const [displayNames, setDisplayNames] = useState<Record<string, string>>({}); // same-named employees by ID
  const [leaveRecords, setLeaveRecords] = useState<AttendanceRecord[]>([]);
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [selectedDate, setSelectedDate] = useState(initialSelectedDate);
  const [isLoadingUsers, setIsLoadingUsers] = useState(true);
  const [isLoadingRecords, setIsLoadingRecords] = useState(true);
  const [hasLoadedRecords, setHasLoadedRecords] = useState(false);
  const [isRefreshingRecords, setIsRefreshingRecords] = useState(false);
  const [pendingActionKeys, setPendingActionKeys] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const mountedRef = useRef(true);
  const hasLoadedRecordsRef = useRef(false);
  const usersRequestSequenceRef = useRef(0);
  const recordsRequestSequenceRef = useRef(0);
  const holidaysRequestSequenceRef = useRef(0);
  const pendingActionKeysRef = useRef(new Set<string>());
  const calendarDateRef = useRef(calendarDate);
  calendarDateRef.current = calendarDate;
  const targetDate = destination.date;
  const destinationKey = `${targetDate ?? ""}/${destination.recordId ?? ""}`;
  const previousDestination = useRef(destinationKey);

  useEffect(() => {
    if (previousDestination.current === destinationKey) return;
    previousDestination.current = destinationKey;
    if (!targetDate) return;
    const next = new Date(`${targetDate}T12:00:00`);
    if (formatDateKey(calendarDateRef.current).slice(0, 7) !== targetDate.slice(0, 7)) {
      recordsRequestSequenceRef.current += 1;
      setCalendarDate(next);
    }
    setSelectedDate(targetDate);
  }, [targetDate, destinationKey]);

  const copy = useMemo(
    () =>
      lang === "vi"
        ? {
            loadError: "Không thể tải dữ liệu nghỉ. Vui lòng thử lại.",
            networkError: "Vui lòng kiểm tra kết nối mạng và thử lại.",
            requestSuccess: "Đã đăng ký nghỉ.",
            cancelSuccess: "Đã hủy yêu cầu nghỉ.",
            approveSuccess: "Đã duyệt ngày nghỉ.",
            cancelApprovalSuccess: "Đã hủy duyệt ngày nghỉ.",
            cancelForbidden: "Bạn không có quyền hủy đơn nghỉ này.",
            cancelApprovalFirst: "Vui lòng hủy phê duyệt trước, sau đó hủy đơn đăng ký.",
            cancelNotFound: "Đơn đăng ký đã bị hủy hoặc không còn tồn tại.",
            refreshing: "Đang cập nhật...",
            selectedDate: "Ngày đã chọn",
            reason: "Lý do",
            holidayPremiumNotice: "Ngày lễ (200%)",
          }
        : {
            loadError: "휴무 정보를 불러오지 못했습니다. 다시 시도해 주세요.",
            networkError: "네트워크 연결을 확인한 뒤 다시 시도해 주세요.",
            requestSuccess: "휴무 신청이 완료되었습니다.",
            cancelSuccess: "휴무 신청이 취소되었습니다.",
            approveSuccess: "휴무 승인이 완료되었습니다.",
            cancelApprovalSuccess: "휴무 승인이 취소되었습니다.",
            cancelForbidden: "이 휴무 신청을 취소할 권한이 없습니다.",
            cancelApprovalFirst: "승인을 먼저 취소한 후 신청을 취소해 주세요.",
            cancelNotFound: "이미 취소되었거나 존재하지 않는 신청입니다.",
            refreshing: "갱신 중...",
            selectedDate: "선택 날짜",
            reason: "사유",
            holidayPremiumNotice: "공휴일 (200%)",
          },
    [lang]
  );

  const loadUsers = useCallback(async () => {
    const requestSequence = ++usersRequestSequenceRef.current;
    setIsLoadingUsers(true);
    try {
      const data = await requestUsers(calendarDate);
      if (
        mountedRef.current &&
        requestSequence === usersRequestSequenceRef.current
      ) {
        setUsers(data.users);
        setDisplayNames(data.displayNames);
      }
    } catch (error) {
      console.error("fetch users error:", error);
      if (
        mountedRef.current &&
        requestSequence === usersRequestSequenceRef.current
      ) {
        setFeedback({ type: "error", message: copy.loadError });
      }
    } finally {
      if (
        mountedRef.current &&
        requestSequence === usersRequestSequenceRef.current
      ) {
        setIsLoadingUsers(false);
      }
    }
  }, [calendarDate, copy.loadError]);

  const loadLeaveRecords = useCallback(
    async (date: Date, options?: { background?: boolean }) => {
      if (!canManageLeave && !currentUser?.id) {
        setLeaveRecords([]);
        setHasLoadedRecords(true);
        hasLoadedRecordsRef.current = true;
        setIsLoadingRecords(false);
        setFeedback({ type: "error", message: c.loginAgain });
        return;
      }

      const requestSequence = ++recordsRequestSequenceRef.current;
      if (options?.background) setIsRefreshingRecords(true);
      else setIsLoadingRecords(true);

      try {
        const data = await requestLeaveRecords(date);
        if (
          mountedRef.current &&
          requestSequence === recordsRequestSequenceRef.current
        ) {
          setLeaveRecords(data);
          hasLoadedRecordsRef.current = true;
          setHasLoadedRecords(true);
        }
      } catch (error) {
        console.error("fetch leave records error:", error);
        if (
          mountedRef.current &&
          requestSequence === recordsRequestSequenceRef.current
        ) {
          setFeedback({ type: "error", message: copy.loadError });
        }
      } finally {
        if (
          mountedRef.current &&
          requestSequence === recordsRequestSequenceRef.current
        ) {
          setIsLoadingRecords(false);
          setIsRefreshingRecords(false);
        }
      }
    },
    [c.loginAgain, canManageLeave, copy.loadError, currentUser?.id]
  );

  useEffect(() => {
    mountedRef.current = true;
    void loadUsers();
    return () => {
      mountedRef.current = false;
    };
  }, [loadUsers]);

  useEffect(() => {
    void loadLeaveRecords(calendarDate, {
      background: hasLoadedRecordsRef.current,
    });
  }, [calendarDate, loadLeaveRecords]);

  // 공휴일은 users/leave records와 독립적으로 읽는다 — 이 요청이 실패해도 휴무
  // 관리 화면 전체를 500/사용불가로 만들지 않고, 캘린더의 공휴일 표시만 생략한다.
  const loadHolidays = useCallback(async (date: Date) => {
    const requestSequence = ++holidaysRequestSequenceRef.current;
    const month = formatDateKey(date).slice(0, 7);
    const isCurrent = () => mountedRef.current &&
      requestSequence === holidaysRequestSequenceRef.current &&
      month === formatDateKey(calendarDateRef.current).slice(0, 7);
    try {
      const data = await requestHolidays(date);
      if (isCurrent()) setHolidays(data);
    } catch (error) {
      if (!isCurrent()) return;
      console.warn("fetch holidays error (non-critical):", error);
      setHolidays([]);
    }
  }, []);

  useEffect(() => {
    void loadHolidays(calendarDate);
  }, [calendarDate, loadHolidays]);

  const beginAction = (actionKey: string) => {
    if (pendingActionKeysRef.current.has(actionKey)) return false;
    pendingActionKeysRef.current.add(actionKey);
    setPendingActionKeys(Array.from(pendingActionKeysRef.current));
    setFeedback(null);
    return true;
  };

  const finishAction = (actionKey: string) => {
    pendingActionKeysRef.current.delete(actionKey);
    if (mountedRef.current) {
      setPendingActionKeys(Array.from(pendingActionKeysRef.current));
    }
  };

  const invalidateCurrentMonthRequest = () => {
    recordsRequestSequenceRef.current += 1;
    setIsLoadingRecords(false);
    setIsRefreshingRecords(false);
  };

  const replaceRecord = (record: AttendanceRecord) => {
    if (!record.work_date.startsWith(formatDateKey(calendarDateRef.current).slice(0, 7))) {
      return;
    }
    invalidateCurrentMonthRequest();
    setLeaveRecords((current) => {
      const index = current.findIndex((item) => item.id === record.id);
      if (index < 0) return [...current, record];
      const next = [...current];
      next[index] = record;
      return next;
    });
  };

  const removeRecord = (record: Pick<AttendanceRecord, "id" | "work_date">) => {
    if (!record.work_date.startsWith(formatDateKey(calendarDateRef.current).slice(0, 7))) {
      return;
    }
    invalidateCurrentMonthRequest();
    setLeaveRecords((current) => current.filter((item) => item.id !== record.id));
  };

  const postLeaveAction = async (url: string, body: Record<string, unknown>) => {
    let response: Response;
    try {
      response = await attendanceFetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (error) {
      if (isNetworkError(error)) throw new Error(copy.networkError);
      throw error;
    }

    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.ok) {
      if (result?.code === "LEAVE_REQUEST_STATE_CHANGED") {
        void loadLeaveRecords(calendarDateRef.current, { background: true });
      }
      if (body.action === LEAVE_ACTION.CANCEL_REQUEST) {
        if (response.status === 403) throw new Error(copy.cancelForbidden);
        if (response.status === 404) throw new Error(copy.cancelNotFound);
        if (
          response.status === 409 &&
          result?.code === "APPROVAL_MUST_BE_CANCELLED_FIRST"
        ) {
          throw new Error(copy.cancelApprovalFirst);
        }
      }
      throw new Error(result?.message || c.errorDefault);
    }
    window.dispatchEvent(new Event(LEAVE_WORK_CHANGED));
    return result as { record?: AttendanceRecord; message?: string };
  };

  const handleLeaveRequest = async () => {
    if (!currentUser?.id) {
      setFeedback({ type: "error", message: c.loginAgain });
      return;
    }

    const alreadyRequested = leaveRecords.find(
      (record) =>
        normalizeId(record.user_id) === normalizeId(currentUser.id) &&
        record.work_date === selectedDate
    );

    if (alreadyRequested) {
      const ok = confirm(t.leaveCancelConfirm);
      if (!ok) return;

      const actionKey = `record-${alreadyRequested.id}`;
      if (!beginAction(actionKey)) return;
      try {
        const result = await postLeaveAction("/api/attendance/leave", {
          action: LEAVE_ACTION.CANCEL,
          record_id: alreadyRequested.id,
          expected_version: alreadyRequested.leave_state_version ?? null,
          expected_approval: alreadyRequested.approval_status,
          language: lang,
        });
        removeRecord(result.record ?? alreadyRequested);
        setFeedback({ type: "success", message: result.message || copy.cancelSuccess });
      } catch (error) {
        setFeedback({
          type: "error",
          message: error instanceof Error ? error.message : c.errorDefault,
        });
      } finally {
        finishAction(actionKey);
      }
      return;
    }

    const day = new Date(`${selectedDate}T12:00:00`).getDay();
    const isFridayOrSaturday = day === 5 || day === 6;

    let reason = "";

    if (isFridayOrSaturday) {
      const input = prompt(t.leaveReasonRequired);

      if (!input?.trim()) return;
      reason = input.trim();
    }

    const actionKey = `request-${selectedDate}`;
    if (!beginAction(actionKey)) return;
    try {
      const result = await postLeaveAction("/api/attendance/leave", {
        action: LEAVE_ACTION.REQUEST,
        work_date: selectedDate,
        note: reason,
        language: lang,
      });
      if (result.record) replaceRecord(result.record);
      else void loadLeaveRecords(calendarDateRef.current, { background: true });
      setFeedback({ type: "success", message: result.message || copy.requestSuccess });
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : c.errorDefault,
      });
    } finally {
      finishAction(actionKey);
    }
  };

  const handleApproveLeave = async (record: AttendanceRecord) => {
    if (!canManageLeave) return;
    const recordId = record.id;

    const actionKey = `record-${recordId}`;
    if (!beginAction(actionKey)) return;

    try {
      const result = await postLeaveAction("/api/attendance/leave-admin", {
        action: LEAVE_ACTION.APPROVE,
        record_id: recordId,
        expected_version: record.leave_state_version ?? null,
        expected_approval: record.approval_status,
        language: lang,
      });
      if (result.record) replaceRecord(result.record);
      else void loadLeaveRecords(calendarDateRef.current, { background: true });
      setFeedback({ type: "success", message: result.message || copy.approveSuccess });
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : c.errorDefault,
      });
    } finally {
      finishAction(actionKey);
    }
  };

  const handleCancelApproval = async (record: AttendanceRecord) => {
    if (!canManageLeave) return;
    const recordId = record.id;

    const actionKey = `record-${recordId}`;
    if (!beginAction(actionKey)) return;

    try {
      const result = await postLeaveAction("/api/attendance/leave-admin", {
        action: LEAVE_ACTION.CANCEL_APPROVAL,
        record_id: recordId,
        expected_version: record.leave_state_version ?? null,
        expected_approval: record.approval_status,
        language: lang,
      });
      if (result.record) replaceRecord(result.record);
      else void loadLeaveRecords(calendarDateRef.current, { background: true });
      setFeedback({
        type: "success",
        message: result.message || copy.cancelApprovalSuccess,
      });
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : c.errorDefault,
      });
    } finally {
      finishAction(actionKey);
    }
  };

  const handleCancelPendingLeave = async (record: AttendanceRecord) => {
    const recordId = record.id;
    const actionKey = `record-${recordId}`;
    if (pendingActionKeysRef.current.has(actionKey)) return;

    const ok = confirm(t.leaveCancelConfirm);
    if (!ok) return;

    if (!beginAction(actionKey)) return;
    try {
      const isOwnRequest =
        normalizeId(record.user_id) === normalizeId(currentUser?.id);
      const result = await postLeaveAction(
        isOwnRequest
          ? "/api/attendance/leave"
          : "/api/attendance/leave-admin",
        {
          action: isOwnRequest
            ? LEAVE_ACTION.CANCEL
            : LEAVE_ACTION.CANCEL_REQUEST,
          record_id: recordId,
          expected_version: record.leave_state_version ?? null,
          expected_approval: record.approval_status,
          language: lang,
        }
      );
      const currentRecord = leaveRecords.find((record) => record.id === recordId);
      if (result.record) removeRecord(result.record);
      else if (currentRecord) removeRecord(currentRecord);
      else void loadLeaveRecords(calendarDateRef.current, { background: true });
      setFeedback({ type: "success", message: result.message || copy.cancelSuccess });
    } catch (error) {
      setFeedback({
        type: "error",
        message: error instanceof Error ? error.message : c.errorDefault,
      });
    } finally {
      finishAction(actionKey);
    }
  };

  const userMap = useMemo(() => {
    const map = new Map<string, UserRow>();
    users.forEach((user) => map.set(normalizeId(user.id), user));
    if (!canManageLeave && currentUser?.id && !map.has(normalizeId(currentUser.id))) {
      map.set(normalizeId(currentUser.id), {
        id: currentUser.id,
        name: currentUser.name || currentUser.username || normalizeId(currentUser.id),
        username: currentUser.username || "",
        part: currentUser.part ?? null,
        position: currentUser.position ?? null,
        role: currentUser.role ?? null,
        is_active: true,
        hire_date: null,
        termination_date: null,
        is_system_account: false,
        attendance_tracking_enabled: true,
        birthdayMonthDay: null,
      });
    }
    return map;
  }, [canManageLeave, currentUser, users]);



  const visibleLeaveRecords = leaveRecords;

  const selectedDateLeaves = useMemo(() => {
    return visibleLeaveRecords
      .filter((record) => record.work_date === selectedDate)
      .map((record) => {
        const user = userMap.get(normalizeId(record.user_id));
        if (!user) return null;
        return { user, record };
      })
      .filter(Boolean)
      .sort((a, b) => {
        const itemA = a as { user: UserRow; record: AttendanceRecord };
        const itemB = b as { user: UserRow; record: AttendanceRecord };

        const approvalDiff =
          Number(getApprovalStatus(itemA.record) === APPROVAL_STATUS.APPROVED) -
          Number(getApprovalStatus(itemB.record) === APPROVAL_STATUS.APPROVED);
        if (approvalDiff !== 0) return approvalDiff;

        if (itemA.record.created_at && itemB.record.created_at) {
          return itemA.record.created_at.localeCompare(itemB.record.created_at);
        }

        return itemA.record.id - itemB.record.id;
      }) as Array<{ user: UserRow; record: AttendanceRecord }>;
  }, [selectedDate, userMap, visibleLeaveRecords]);

  const leaveCountByDate = useMemo(() => {
    const map = new Map<string, { approved: number; pending: number }>();
    visibleLeaveRecords.forEach((record) => {
      const prev = map.get(record.work_date) || { approved: 0, pending: 0 };
      const isApproved = getApprovalStatus(record) === APPROVAL_STATUS.APPROVED;

      map.set(record.work_date, {
        approved: prev.approved + (isApproved ? 1 : 0),
        pending: prev.pending + (isPendingLeaveApproval(record.approval_status) ? 1 : 0),
      });
    });
    return map;
  }, [visibleLeaveRecords]);
  const selectedMonth = formatDateKey(calendarDate).slice(0, 7);
  const monthPendingCount = visibleLeaveRecords.filter((record) =>
    record.work_date.startsWith(selectedMonth) && isPendingLeaveApproval(record.approval_status)).length;

  const holidayByDate = useMemo(() => {
    const map = new Map<string, Holiday>();
    holidays.forEach((holiday) => map.set(holiday.holidayDate, holiday));
    return map;
  }, [holidays]);

  const birthdayUsersByDate = useMemo(() => {
    const usersByDate = new Map<string, UserRow[]>();
    const calendarYear = calendarDate.getFullYear();
    users.forEach((user) => {
      if (
        isOwnerOrMasterRole(user.role) ||
        !isAttendanceTrackingUser(user) ||
        !user.birthdayMonthDay
      ) return;
      const birthdayDate = `${calendarYear}-${user.birthdayMonthDay}`;
      // 02/29처럼 해당 연도에 존재하지 않는 날짜는 다른 날로 보정하지 않고 제외한다.
      if (!isDateKey(birthdayDate) || !isEmployedOn(user, birthdayDate)) return;
      const birthdayUsers = usersByDate.get(birthdayDate) ?? [];
      birthdayUsers.push(user);
      usersByDate.set(birthdayDate, birthdayUsers);
    });
    return usersByDate;
  }, [calendarDate, users]);

  const staffSummaryGroups = useMemo(() => {
    const summaryMap = new Map<string, { count: number; dates: string[] }>();

    visibleLeaveRecords.forEach((record) => {
      const userId = normalizeId(record.user_id);
      const prev = summaryMap.get(userId) || { count: 0, dates: [] };
      prev.count += 1;
      prev.dates.push(record.work_date);
      summaryMap.set(userId, prev);
    });

    const groupMap = new Map<
      string,
      Array<{ user: UserRow; count: number; dates: string[] }>
    >();

    summaryMap.forEach((summary, userId) => {
      const user = userMap.get(userId);
      if (!user) return;

      const key = getPartKey(user.part);
      const prev = groupMap.get(key) || [];
      prev.push({
        user,
        count: summary.count,
        dates: summary.dates.sort(),
      });
      groupMap.set(key, prev);
    });

    return Array.from(groupMap.entries())
      .map(([part, items]) => ({
        part,
        meta: getPartMeta(part),
        items: items.sort((a, b) => {
          const positionDiff =
            getEmployeeRoleRank(a.user.role) - getEmployeeRoleRank(b.user.role);
          if (positionDiff !== 0) return positionDiff;
          return a.user.name.localeCompare(b.user.name);
        }),
      }))
      .sort((a, b) => a.meta.rank - b.meta.rank);
  }, [visibleLeaveRecords, userMap]);

  const calendarCells = useMemo(() => getCalendarCells(calendarDate), [calendarDate]);
  const selectedHoliday = holidayByDate.get(selectedDate);
  const selectedBirthdayUsers = birthdayUsersByDate.get(selectedDate) ?? [];

  const mySelectedRecord = visibleLeaveRecords.find(
    (record) =>
      normalizeId(record.user_id) === normalizeId(currentUser?.id) &&
      record.work_date === selectedDate
  );
  const hasMySelectedLeave = Boolean(mySelectedRecord);
  const leaveRequestButtonLabel = getLeaveRequestButtonLabel(
    lang,
    hasMySelectedLeave
  );
  const isInitialLoading =
    (isLoadingUsers && users.length === 0) ||
    (isLoadingRecords && !hasLoadedRecords);
  const isRequestBusy = pendingActionKeys.some(
    (key) =>
      key === `request-${selectedDate}` ||
      (mySelectedRecord ? key === `record-${mySelectedRecord.id}` : false)
  );

  return (
    <Container noPaddingTop>
      <SubNav tabs={tabs} />

      <div style={sectionStyle}>
        <LeavePendingBanner />
        {feedback && (
          <div
            role={feedback.type === "error" ? "alert" : "status"}
            style={{
              ...feedbackStyle,
              color: feedback.type === "error" ? "#b91c1c" : "#047857",
              background: feedback.type === "error" ? "#fef2f2" : "#ecfdf5",
              borderColor: feedback.type === "error" ? "#fecaca" : "#a7f3d0",
            }}
          >
            {feedback.message}
          </div>
        )}

        <div style={cardStyle}>
          {canManageLeave && monthPendingCount > 0 && (
            <p className="px-3 pt-2 text-sm text-amber-800">
              {lang === "vi" ? `Tháng ${selectedMonth} · ${monthPendingCount} đơn chờ duyệt`
                : `${selectedMonth} · 승인대기 ${monthPendingCount}건`}
            </p>
          )}
          <div style={calendarHeaderStyle}>
            <button
              type="button"
              style={monthButtonStyle}
              onClick={() => {
                const next = new Date(calendarDate.getFullYear(), calendarDate.getMonth() - 1, 1);
                setCalendarDate(next);
                setSelectedDate(formatDateKey(next));
              }}
            >
              ‹
            </button>

            <div style={calendarTitleStyle}>
              {formatMonthTitle(lang, calendarDate)}
              {isRefreshingRecords && (
                <span style={refreshingTextStyle}>{copy.refreshing}</span>
              )}
            </div>

            <button
              type="button"
              style={monthButtonStyle}
              onClick={() => {
                const next = new Date(calendarDate.getFullYear(), calendarDate.getMonth() + 1, 1);
                setCalendarDate(next);
                setSelectedDate(formatDateKey(next));
              }}
            >
              ›
            </button>
          </div>

          <div style={weekGridStyle}>
            {c.calendarWeekdays.map((day, index) => (
              <div
                key={day}
                style={{
                  ...weekCellStyle,
                  color: index === 0 ? "#dc2626" : index === 6 ? "#2563eb" : "#6b7280",
                }}
              >
                {day}
              </div>
            ))}
          </div>

          <div style={calendarGridStyle}>
            {calendarCells.map((cell, index) => {
              if (cell.type === "empty") {
                return <div key={`empty-${index}`} style={emptyCalendarCellStyle} />;
              }

              const leaveCount = leaveCountByDate.get(cell.dateKey || "") || {
                approved: 0,
                pending: 0,
              };
              const active = selectedDate === cell.dateKey;
              const isSunday = index % 7 === 0;
              const isSaturday = index % 7 === 6;
              const hasApproved = leaveCount.approved > 0;
              const hasPending = leaveCount.pending > 0;
              const isHoliday = holidayByDate.has(cell.dateKey || "");
              const hasBirthday = birthdayUsersByDate.has(cell.dateKey || "");

              return (
                <button
                  key={cell.dateKey}
                  type="button"
                  onClick={() => setSelectedDate(cell.dateKey || todayWorkDate)}
                  style={{
                    ...calendarCellStyle,
                    borderColor: active
                      ? "#111827"
                      : hasPending
                        ? "#f59e0b"
                        : hasApproved
                          ? "#10b981"
                          : isHoliday
                            ? "#fca5a5"
                            : "#e5e7eb",
                    background: active
                      ? "#111827"
                      : hasPending
                        ? "#fffbeb"
                        : hasApproved
                          ? "#ecfdf5"
                          : isHoliday
                            ? "#fef2f2"
                            : "#ffffff",
                    // active(선택된 날짜의 검은 배경)가 항상 최우선이고, 그 다음이 공휴일 —
                    // 기존 일요일 빨강/토요일 파랑 규칙과 같은 색(#dc2626)을 공유하므로
                    // 규칙끼리 충돌하지 않는다(공휴일이 토요일이면 공휴일 빨강이 이긴다).
                    color: active
                      ? "#ffffff"
                      : isHoliday || isSunday
                        ? "#dc2626"
                        : isSaturday
                          ? "#2563eb"
                          : "#111827",
                  }}
                >
                  <span>
                    {cell.day}
                    {isHoliday && (
                      <span style={holidayFlagStyle} aria-hidden="true">
                        2X
                      </span>
                    )}
                  </span>
                  {(hasApproved || hasPending) && (
                    <span style={countGroupStyle}>
                      {hasApproved && (
                        <span
                          style={{
                            ...countDotStyle,
                            background: active ? "#dcfce7" : "#10b981",
                            color: active ? "#065f46" : "#ffffff",
                          }}
                        >
                          {leaveCount.approved}
                        </span>
                      )}
                      {hasPending && (
                        <span
                          style={{
                            ...countDotStyle,
                            background: active ? "#fef3c7" : "#f59e0b",
                            color: active ? "#92400e" : "#ffffff",
                          }}
                        >
                          {leaveCount.pending}
                        </span>
                      )}
                    </span>
                  )}
                  {hasBirthday && (
                    <span style={birthdayMarkerStyle} aria-hidden="true">🎂</span>
                  )}
                </button>
              );
            })}
          </div>

          <div style={selectedListStyle}>
            <div style={selectedDateHeaderStyle}>
              <div style={selectedDateTitleStyle}>
                {copy.selectedDate} · {selectedDate.slice(5)}
              </div>
              {(selectedHoliday || selectedBirthdayUsers.length > 0) && (
                <span style={selectedDateIndicatorsStyle}>
                  {selectedHoliday && (
                    <span style={selectedHolidayBadgeStyle}>{selectedHoliday.id === null
                      ? (lang === "ko" ? "BABA 내부 수당 (200%)" : "Phụ cấp nội bộ BABA (200%)")
                      : copy.holidayPremiumNotice}</span>
                  )}
                  {selectedHoliday && selectedBirthdayUsers.length > 0 ? <span>·</span> : null}
                  {selectedBirthdayUsers.length > 0 ? (
                    <span>🎂 {selectedBirthdayUsers.map((user) => displayNames[normalizeId(user.id)] ?? user.name).join(", ")}</span>
                  ) : null}
                </span>
              )}
            </div>

            {isInitialLoading ? (
              <LoadingState label={c.loading} />
            ) : selectedDateLeaves.length === 0 ? (
              <div style={selectedEmptyStyle}>{c.noLogs}</div>
            ) : (
              selectedDateLeaves.map((item, index) => {
                const { user, record } = item;
                const meta = getPartMeta(user.part);
                const isApproved = getApprovalStatus(record) === APPROVAL_STATUS.APPROVED;
                const isPending = isPendingLeaveApproval(record.approval_status);
                const highlighted = destination.date === selectedDate && destination.recordId === record.id;

                const isRecordBusy = pendingActionKeys.some((key) =>
                  key.endsWith(`-${record.id}`)
                );

                return (
                  <div
                    key={record.id}
                    aria-current={highlighted ? "true" : undefined}
                    style={{
                      ...selectedUserCardStyle,
                      borderLeft: `4px solid ${meta.color}`,
                      ...(highlighted ? { outline: "2px solid #2563eb", outlineOffset: -2 } : {}),
                    }}
                  >
                    <div style={selectedUserTopStyle}>
                      <div style={selectedUserLeftStyle}>
                        <span
                          style={{
                            ...partMiniStyle,
                            color: meta.color,
                            background: meta.soft,
                          }}
                        >
                          {meta.emoji}
                        </span>
                        <EmployeeNameWithLevel name={`${index + 1}. ${displayNames[normalizeId(user.id)] ?? user.name}`} marked={Boolean(displayNames[normalizeId(user.id)])} levelInfo={user.levelInfo} lang={lang} nameStyle={userNameStyle} showDisabledBadge />
                        <span style={userMetaStyle}><AttendancePerfectScoreBadge eligible={perfectSummary.get(Number(user.id))?.attendanceBonusEligible===true} show={perfectSummary.get(Number(user.id))?.perfectAttendanceCurrent===true} vi={lang==="vi"}/></span>
                      </div>

                      <div style={leaveActionRowStyle}>
                        <span
                          style={{
                            ...approvalBadgeStyle,
                            color: isApproved ? "#10b981" : "#f59e0b",
                            borderColor: isApproved ? "#10b981" : "#f59e0b",
                            background: isApproved ? "#ecfdf5" : "#fffbeb",
                          }}
                        >
                          {isApproved ? t.approvalApproved : isPending ? t.approvalPending
                            : lang === "vi" ? "Cần kiểm tra trạng thái" : "승인 상태 확인 필요"}
                        </span>

                        {canManageLeave && (isApproved || isPending) && (
                          <div style={leaveButtonGroupStyle}>
                            {!isApproved && (
                              <button
                                type="button"
                                style={{
                                  ...approveButtonStyle,
                                  opacity: isRecordBusy ? 0.45 : 1,
                                  cursor: isRecordBusy ? "not-allowed" : "pointer",
                                }}
                                disabled={isRecordBusy}
                                onClick={() => handleApproveLeave(record)}
                              >
                                {isRecordBusy ? t.processing : t.approve}
                              </button>
                            )}

                            {isApproved ? (
                              <button
                                type="button"
                                style={{
                                  ...cancelApprovalButtonStyle,
                                  opacity: isRecordBusy ? 0.45 : 1,
                                  cursor: isRecordBusy ? "not-allowed" : "pointer",
                                }}
                                disabled={isRecordBusy}
                                onClick={() => handleCancelApproval(record)}
                              >
                                {isRecordBusy ? t.processing : t.cancelApproval}
                              </button>
                            ) : (
                              <button
                                type="button"
                                style={{
                                  ...cancelApprovalButtonStyle,
                                  opacity: isRecordBusy ? 0.45 : 1,
                                  cursor: isRecordBusy ? "not-allowed" : "pointer",
                                }}
                                disabled={isRecordBusy}
                                onClick={() => handleCancelPendingLeave(record)}
                              >
                                {isRecordBusy ? t.processing : t.cancelRequest}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {record.note && (
                      <div style={reasonStyle}>
                        <strong>{copy.reason}</strong> · {record.note}
                      </div>
                    )}


                  </div>
                );
              })
            )}

            {!canManageLeave && (
              <button
                type="button"
                style={{
                  ...(hasMySelectedLeave
                    ? leaveCancelRequestButtonStyle
                    : requestButtonStyle),
                  opacity: isRequestBusy ? 0.45 : 1,
                  cursor: isRequestBusy ? "not-allowed" : "pointer",
                }}
                disabled={isRequestBusy}
                onClick={handleLeaveRequest}
              >
                {isRequestBusy ? t.processing : leaveRequestButtonLabel}
              </button>
            )}
          </div>
        </div>

        <SectionTitle title={t.staffSummary} />

        <div style={cardStyle}>
          {isInitialLoading ? (
            <LoadingState label={c.loading} />
          ) : staffSummaryGroups.length === 0 ? (
            <Empty text={c.noLogs} />
          ) : (
            <div style={summaryListStyle}>
              {staffSummaryGroups.map((group) => (
                <div key={group.part} style={summaryGroupStyle}>
                  <div
                    style={{
                      ...partTitleStyle,
                      color: group.meta.color,
                      background: group.meta.soft,
                      borderLeft: `4px solid ${group.meta.color}`,
                    }}
                  >
                    {group.meta.emoji} {c[group.part as keyof typeof c] || group.meta.label}
                  </div>

                  {group.items.map((item) => (
                    <div key={item.user.id} style={summaryRowStyle}>
                      <EmployeeNameWithLevel name={displayNames[normalizeId(item.user.id)] ?? item.user.name} marked={Boolean(displayNames[normalizeId(item.user.id)])} levelInfo={item.user.levelInfo} lang={lang} nameStyle={userNameStyle} showDisabledBadge />
                      <span style={userMetaStyle}>
                        <AttendancePerfectScoreBadge eligible={perfectSummary.get(Number(item.user.id))?.attendanceBonusEligible===true} show={perfectSummary.get(Number(item.user.id))?.perfectAttendanceCurrent===true} vi={lang==="vi"}/>
                      </span>
                      <span style={summaryCountStyle}>
                        {item.count}
                        {c.days}
                        <span style={summaryDatesStyle}>
                          (
                          {item.dates.map((dateKey, index) => {
                            const date = formatSummaryDate(dateKey);

                            return (
                              <span
                                key={dateKey}
                                style={{
                                  color:
                                    date.day === 0
                                      ? "#dc2626"
                                      : date.day === 6
                                        ? "#2563eb"
                                        : "#6b7280",
                                }}
                              >
                                {index > 0 ? ", " : ""}
                                {date.text}
                              </span>
                            );
                          })}
                          )
                        </span>
                      </span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Container>
  );
}

function SectionTitle({ title }: { title: string }) {
  return <div style={sectionTitleStyle}>{title}</div>;
}

function Empty({ text }: { text: string }) {
  return <div style={emptyStyle}>{text}</div>;
}

function getLeaveRequestButtonLabel(
  lang: "ko" | "vi",
  hasSelectedLeave: boolean
) {
  if (hasSelectedLeave) {
    return lang === "vi"
      ? "\u21A9\uFE0F H\u1EE7y ngh\u1EC9"
      : "\u21A9\uFE0F \uD734\uBB34\uCDE8\uC18C";
  }

  return lang === "vi"
    ? "\uD83D\uDCDD Xin ngh\u1EC9"
    : "\uD83D\uDCDD \uD734\uBB34\uC2E0\uCCAD";
}

const summaryDatesStyle: CSSProperties = {
  marginLeft: 4,
  fontSize: 11,
  fontWeight: 800,
};

const feedbackStyle: CSSProperties = {
  border: "1px solid",
  borderRadius: 10,
  padding: "10px 12px",
  fontSize: 13,
  fontWeight: 700,
  overflowWrap: "anywhere",
};

const sectionStyle: CSSProperties = {
  display: "grid",
  gap: 10,
};

const sectionTitleStyle: CSSProperties = {
  fontSize: 14,
  fontWeight: 900,
  color: "#111827",
  padding: "0 2px",
};

const cardStyle: CSSProperties = {
  background: "#ffffff",
  border: "1px solid #e5e7eb",
  borderRadius: 14,
  padding: 12,
};

const calendarHeaderStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 6,
  marginBottom: 10,
};

const calendarTitleStyle: CSSProperties = {
  width: 70,
  textAlign: "center",
  fontSize: 13,
  fontWeight: 900,
  color: "#111827",
  whiteSpace: "pre-line",
  lineHeight: 1.2,
};

const refreshingTextStyle: CSSProperties = {
  display: "block",
  marginTop: 2,
  fontSize: 9,
  fontWeight: 700,
  color: "#6b7280",
  whiteSpace: "nowrap",
};

const monthButtonStyle: CSSProperties = {
  width: 26,
  height: 26,
  borderRadius: 8,
  border: "1px solid #d1d5db",
  background: "#ffffff",
  color: "#111827",
  fontSize: 18,
  fontWeight: 700,
  lineHeight: 1,
  cursor: "pointer",
};

const weekGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(7, 1fr)",
  gap: 4,
  marginBottom: 4,
};

const weekCellStyle: CSSProperties = {
  textAlign: "center",
  fontSize: 11,
  fontWeight: 800,
};

const calendarGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(7, 1fr)",
  gap: 4,
};

const emptyCalendarCellStyle: CSSProperties = {
  height: 34,
};

const calendarCellStyle: CSSProperties = {
  position: "relative",
  height: 34,
  border: "1px solid #e5e7eb",
  borderRadius: 9,
  background: "#ffffff",
  fontSize: 12,
  fontWeight: 800,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 2,
  cursor: "pointer",
};

const countGroupStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 2,
};

// 공휴일 표시 — 셀 높이(34px)를 늘리지 않도록 아주 작은 폰트로 day 숫자 옆에만 붙인다.
const holidayFlagStyle: CSSProperties = {
  fontSize: 8.5,
  lineHeight: 1,
  marginLeft: 2,
  fontWeight: 800,
  opacity: 0.82,
};

const birthdayMarkerStyle: CSSProperties = {
  position: "absolute",
  top: 2,
  right: 2,
  fontSize: 10,
  lineHeight: 1,
  pointerEvents: "none",
};

const countDotStyle: CSSProperties = {
  minWidth: 14,
  height: 14,
  borderRadius: 999,
  fontSize: 9,
  fontWeight: 900,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
};

const selectedListStyle: CSSProperties = {
  marginTop: 10,
  display: "grid",
  gap: 7,
};

const selectedDateTitleStyle: CSSProperties = {
  fontSize: 12,
  fontWeight: 900,
  color: "#374151",
};

const selectedDateHeaderStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 6,
  flexWrap: "wrap",
};

const selectedDateIndicatorsStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  flexWrap: "wrap",
  justifyContent: "flex-end",
  color: "#374151",
  fontSize: 11,
  fontWeight: 800,
};

const selectedHolidayBadgeStyle: CSSProperties = {
  borderRadius: 999,
  padding: "3px 7px",
  background: "#fef2f2",
  color: "#b91c1c",
  fontSize: 11,
  fontWeight: 800,
  lineHeight: 1.2,
  whiteSpace: "nowrap",
};

const selectedEmptyStyle: CSSProperties = {
  padding: 10,
  borderRadius: 10,
  background: "#f9fafb",
  color: "#6b7280",
  fontSize: 12,
  textAlign: "center",
};

const selectedUserCardStyle: CSSProperties = {
  display: "grid",
  gap: 6,
  padding: "8px 9px",
  borderRadius: 10,
  background: "#f9fafb",
};

const selectedUserTopStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  flexWrap: "wrap",
};

const selectedUserLeftStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  minWidth: 0,
  flexWrap: "wrap",
};

const partMiniStyle: CSSProperties = {
  width: 24,
  height: 24,
  borderRadius: 999,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  fontSize: 13,
};

const userNameStyle: CSSProperties = {
  fontSize: 13,
  fontWeight: 800,
  color: "#111827",
};

const userMetaStyle: CSSProperties = {
  fontSize: 11,
  color: "#6b7280",
};

const approvalBadgeStyle: CSSProperties = {
  border: "1px solid",
  borderRadius: 999,
  padding: "3px 7px",
  fontSize: 11,
  fontWeight: 900,
  whiteSpace: "nowrap",
};

const leaveActionRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  flexWrap: "wrap",
};

const leaveButtonGroupStyle: CSSProperties = {
  display: "flex",
  gap: 6,
  flexWrap: "wrap",
};

const reasonStyle: CSSProperties = {
  fontSize: 11,
  color: "#6b7280",
  paddingLeft: 30,
  overflowWrap: "anywhere",
  whiteSpace: "pre-wrap",
};



const approveButtonStyle: CSSProperties = {
  border: "none",
  borderRadius: 8,
  background: "#10b981",
  color: "#ffffff",
  minHeight: 36,
  padding: "7px 11px",
  fontSize: 12,
  fontWeight: 900,
  cursor: "pointer",
};

const cancelApprovalButtonStyle: CSSProperties = {
  border: "none",
  borderRadius: 8,
  background: "#ef4444",
  color: "#ffffff",
  minHeight: 36,
  padding: "7px 11px",
  fontSize: 12,
  fontWeight: 900,
  cursor: "pointer",
};

const requestButtonStyle: CSSProperties = {
  width: "100%",
  minHeight: 44,
  border: "none",
  borderRadius: 10,
  backgroundColor: "#111827",
  color: "#ffffff",
  fontSize: 13,
  fontWeight: 900,
  cursor: "pointer",
};

const leaveCancelRequestButtonStyle: CSSProperties = {
  ...requestButtonStyle,
  backgroundColor: "#fee2e2",
  color: "#b91c1c",
  border: "1px solid #fecaca",
  borderColor: "#fecaca",
};

const summaryListStyle: CSSProperties = {
  display: "grid",
  gap: 10,
};

const summaryGroupStyle: CSSProperties = {
  display: "grid",
  gap: 6,
};

const partTitleStyle: CSSProperties = {
  borderRadius: 10,
  padding: "7px 9px",
  fontSize: 13,
  fontWeight: 900,
};

const summaryRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  padding: "7px 8px",
  border: "1px solid #f3f4f6",
  borderRadius: 10,
  flexWrap: "wrap",
};

const summaryCountStyle: CSSProperties = {
  marginLeft: "auto",
  fontSize: 12,
  fontWeight: 900,
  color: "#111827",
  overflowWrap: "anywhere",
};

const emptyStyle: CSSProperties = {
  padding: 14,
  textAlign: "center",
  color: "#6b7280",
  fontSize: 13,
};
