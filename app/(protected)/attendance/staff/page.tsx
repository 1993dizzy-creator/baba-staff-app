"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import Container from "@/components/Container";
import LoadingState from "@/components/LoadingState";
import SubNav from "@/components/SubNav";
import { useLanguage } from "@/lib/language-context";
import { getAttendanceTabs } from "@/lib/navigation/attendance-tabs";
import { commonText, attendanceText } from "@/lib/text";
import { getUser, isAdmin } from "@/lib/supabase/auth";
import { ATTENDANCE_STATUS } from "@/lib/attendance/status";
import { LEAVE_WORK_CHANGED } from "@/lib/attendance/leave-state";
import { getPartMeta, getPartKey } from "@/lib/common/parts";
import { getEmployeeRoleLabel } from "@/lib/common/roles";
import { compareAttendanceStaff } from "@/lib/attendance/staff-sort";
import { getStaffDetailUrl } from "@/lib/attendance/staff-navigation";
import { getBusinessDate } from "@/lib/common/business-time";
import { formatStaffListWorkTime, isLongShiftRecord } from "@/lib/attendance/time";
import { attendanceFetch } from "@/lib/auth/client-session";
import EmployeeNameWithLevel from "@/components/employee/EmployeeNameWithLevel";
import type { EmployeeLevelInfo } from "@/lib/employee-level/types";
import AttendancePerfectScoreBadge from "@/components/attendance/AttendancePerfectScoreBadge";
import { useMonthlyAttendanceSummary } from "@/components/attendance/useMonthlyAttendanceSummary";


type UserRow = {
  id: string;
  name: string;
  username: string;
  role: string | null;
  part: string | null;
  position: string | null;
  is_active: boolean;
  work_start_time: string | null;
  work_end_time: string | null;
  levelInfo: EmployeeLevelInfo;
};

type AttendanceRecord = {
  id: number;
  user_id: string;
  work_date: string;
  status: string;
  check_in_at: string | null;
  check_out_at: string | null;
  late_minutes: number | null;
  early_leave_minutes: number | null;
  work_minutes: number | null;
  approval_status: "pending" | "approved" | null;
  leave_state_version?: string | null;
  is_staff_direct_leave: boolean;
};

type LoginUser = {
  id?: string | number;
  name?: string;
  username?: string;
  role?: string | null;
};

type StaffAttendanceResponse = { records: AttendanceRecord[]; summaryRevision: string };

function staffRecordsContext(workDate: string, user: LoginUser | null) {
  return JSON.stringify([workDate, user?.id, user?.role]);
}

function formatTime(value: string | null) {
  if (!value) return "-";

  return new Date(value).toLocaleTimeString("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatWorkMinutes(minutes?: number | null) {
  const total = Number(minutes || 0);
  const h = String(Math.floor(total / 60)).padStart(2, "0");
  const m = String(total % 60).padStart(2, "0");
  return `${h}:${m}`;
}

function isApprovedLeave(record?: AttendanceRecord) {
  return record?.status === ATTENDANCE_STATUS.LEAVE && record?.approval_status === "approved";
}

function getStatusText(
  t: (typeof attendanceText)["ko"] | (typeof attendanceText)["vi"],
  record?: AttendanceRecord
) {
  if (!record) return t.workBefore;
  if (record.status === ATTENDANCE_STATUS.UNAUTHORIZED_ABSENCE) return t.unauthorizedAbsence;

  if (isApprovedLeave(record)) return t.workLeave;
  if (record.check_out_at) return t.workDone;
  if (record.check_in_at) return t.working;
  if (record.status === ATTENDANCE_STATUS.LEAVE) return t.workBefore;

  return record.status;
}

function getStatusColor(record?: AttendanceRecord) {
  if (!record) return "#6b7280";
  if (record.status === ATTENDANCE_STATUS.UNAUTHORIZED_ABSENCE) return "#7c3aed";
  if (isApprovedLeave(record)) return "#6b7280";
  if (record.check_out_at) return "#2563eb";
  if (record.check_in_at) return "#10b981";
  if (record.status === ATTENDANCE_STATUS.LEAVE) return "#6b7280";
  return "#6b7280";
}

export default function AttendanceStaffPage() {
  const { lang } = useLanguage();
  const pathname = usePathname();
  const tabs = getAttendanceTabs(pathname, lang);
  const t = attendanceText[lang];
  const c = commonText[lang];

  const [users, setUsers] = useState<UserRow[]>([]);
  const [displayNames, setDisplayNames] = useState<Record<string, string>>({}); // same-named employees by ID
  const [records, setRecords] = useState<AttendanceRecord[]>([]);
  const [summaryRevision, setSummaryRevision] = useState("");
  const [readyRecordsContext, setReadyRecordsContext] = useState<string | null>(null);
  const [loginUser, setLoginUser] = useState<LoginUser | null>(null);
  const businessDate = getBusinessDate();
  // Stable across identical polls; local mutations still invalidate immediately.
  const summaryRefreshKey = useMemo(() => JSON.stringify([
    summaryRevision,
    [...records].sort((a, b) => a.id - b.id),
  ]), [summaryRevision, records]);
  const recordsContext = staffRecordsContext(businessDate, loginUser);
  const perfectSummary = useMonthlyAttendanceSummary(
    businessDate.slice(0, 7),
    `${recordsContext}:${summaryRefreshKey}`,
    true,
    readyRecordsContext === recordsContext
  );
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [usersLoadFailed, setUsersLoadFailed] = useState(false);
  const [recordsLoadFailed, setRecordsLoadFailed] = useState(false);
  const [retryBusy, setRetryBusy] = useState(false);
  const canManage = isAdmin(loginUser);
  const isMountedRef = useRef(true);
  const usersRequestRef = useRef<Promise<{ users: UserRow[]; displayNames: Record<string, string> }> | null>(null);
  const recordsRequestsRef = useRef(
    new Map<string, Promise<StaffAttendanceResponse>>()
  );
  const recordsRequestSequenceRef = useRef(0);
  const recordsContextRef = useRef<string | null>(null);
  const mutationInFlightRef = useRef(false);

  const [manualModal, setManualModal] = useState<{
    type: "check_in" | "check_out" | "leave";
    user: UserRow;
    mode: "standard" | "manual";
    timeValue: string;
  } | null>(null);
  const [mutationError, setMutationError] = useState("");
  const [mutationBusy, setMutationBusy] = useState(false);
  const queryCopy = lang === "vi"
    ? {
        usersError: "Không thể tải danh sách nhân viên.",
        recordsError: "Không thể tải dữ liệu chấm công.",
        stale: "Lần tải mới nhất không thành công. Dữ liệu đang hiển thị có thể chưa được cập nhật.",
        retry: "Thử lại",
      }
    : {
        usersError: "직원 목록을 불러오지 못했습니다.",
        recordsError: "근태 기록을 불러오지 못했습니다.",
        stale: "최신 조회에 실패했습니다. 표시된 자료는 최신이 아닐 수 있습니다.",
        retry: "다시 시도",
      };
  const actionCopy =
    lang === "vi"
      ? {
          leaveProcess: "Xử lý ngày nghỉ",
          setLeave: "Đánh dấu nghỉ",
          cancelCheckIn: "Hủy giờ vào",
          cancelCheckOut: "Hủy giờ ra",
          cancelLeave: "Hủy ngày nghỉ",
          confirmCheckIn: "Bạn có muốn hủy bản ghi giờ vào không?",
          confirmCheckOut:
            "Bạn có muốn hủy giờ ra và chuyển lại trạng thái đang làm việc không?",
          confirmLeave: "Bạn có muốn hủy xử lý ngày nghỉ không?",
          checkOutFirst: "Vui lòng hủy giờ ra trước.",
        }
      : {
          leaveProcess: "휴무 처리",
          setLeave: "휴무처리",
          cancelCheckIn: "출근취소",
          cancelCheckOut: "퇴근취소",
          cancelLeave: "휴무취소",
          confirmCheckIn: "출근 기록을 취소하시겠습니까?",
          confirmCheckOut:
            "퇴근 기록을 취소하고 다시 근무 중으로 변경하시겠습니까?",
          confirmLeave: "휴무 처리를 취소하시겠습니까?",
          checkOutFirst: "퇴근취소를 먼저 진행해주세요.",
        };

  const closeActionModal = useCallback(() => {
    setManualModal(null);
    setMutationError("");
    setMutationBusy(false);
  }, []);

  const fetchUsers = useCallback(async () => {
    let request = usersRequestRef.current;
    if (!request) {
      request = attendanceFetch("/api/attendance/users").then(async (res) => {
        const result = await res.json().catch(() => null);
        if (!res.ok || !result?.ok) {
          throw new Error(result?.message || "ATTENDANCE_USERS_REQUEST_FAILED");
        }
        return { users: (result.users || []) as UserRow[], displayNames: (result.displayNames ?? {}) as Record<string, string> };
      });
      usersRequestRef.current = request;
    }

    try {
      const { users: userData, displayNames: names } = await request;
      if (isMountedRef.current) {
        setUsers(userData.filter((user) => !isAdmin(user)));
        setDisplayNames(names);
        setUsersLoadFailed(false);
      }
    } catch (error) {
      console.log("fetch users error:", error);
      if (isMountedRef.current) setUsersLoadFailed(true);
    } finally {
      if (usersRequestRef.current === request) {
        usersRequestRef.current = null;
      }
    }
  }, []);

  const fetchAttendanceRecords = useCallback(async () => {
    const workDate = getBusinessDate();
    const user = getUser();
    const context = staffRecordsContext(workDate, user);
    if (recordsContextRef.current !== context) {
      recordsContextRef.current = context;
      recordsRequestsRef.current.clear();
      setReadyRecordsContext(null);
      setLoginUser(user);
    }
    const requestSequence = ++recordsRequestSequenceRef.current;
    const isCurrentRequest = () =>
      isMountedRef.current &&
      requestSequence === recordsRequestSequenceRef.current &&
      context === staffRecordsContext(getBusinessDate(), getUser());
    let request = recordsRequestsRef.current.get(workDate);

    if (!request) {
      request = attendanceFetch(
        `/api/attendance/records?scope=staff_today&work_date=${workDate}`
      ).then(async (res) => {
        const result = await res.json().catch(() => null);
        if (!res.ok || !result?.ok) {
          throw new Error(
            result?.message || "ATTENDANCE_RECORDS_REQUEST_FAILED"
          );
        }
        return { records: result.records || [], summaryRevision: result.summaryRevision } as StaffAttendanceResponse;
      });
      recordsRequestsRef.current.set(workDate, request);
    }

    try {
      const recordData = await request;
      if (isCurrentRequest()) {
        setRecords(recordData.records);
        setSummaryRevision(recordData.summaryRevision);
        setReadyRecordsContext(context);
        setRecordsLoadFailed(false);
      }
    } catch (error) {
      console.log("fetch attendance records error:", error);
      if (isCurrentRequest()) {
        setRecordsLoadFailed(true);
      }
    } finally {
      if (recordsRequestsRef.current.get(workDate) === request) {
        recordsRequestsRef.current.delete(workDate);
      }
    }
  }, []);

  const retryQueries = async () => {
    if (retryBusy) return;
    setRetryBusy(true);
    try {
      await Promise.allSettled([
        ...(usersLoadFailed ? [fetchUsers()] : []),
        ...(recordsLoadFailed ? [fetchAttendanceRecords()] : []),
      ]);
    } finally {
      if (isMountedRef.current) setRetryBusy(false);
    }
  };

  const applyAttendanceRecord = useCallback((record: AttendanceRecord) => {
    recordsRequestSequenceRef.current += 1;
    recordsRequestsRef.current.delete(record.work_date);
    if (!isMountedRef.current) return;
    setRecords((current) => [
      ...current.filter(
        (item) => String(item.user_id) !== String(record.user_id)
      ),
      record,
    ]);
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    void Promise.allSettled([fetchUsers(), fetchAttendanceRecords()]).finally(
      () => {
        if (isMountedRef.current) setIsLoading(false);
      }
    );

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void fetchAttendanceRecords();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    const handleStorageChange = (event: StorageEvent) => {
      if (event.key === "baba_user" || event.key === null) void fetchAttendanceRecords();
    };
    window.addEventListener("storage", handleStorageChange);

    const pollingTimer = window.setInterval(() => {
      void fetchAttendanceRecords();
    }, 60000);

    return () => {
      isMountedRef.current = false;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("storage", handleStorageChange);
      window.clearInterval(pollingTimer);
    };
  }, [fetchAttendanceRecords, fetchUsers]);

  const handleForceCheckIn = async (user: UserRow, time: string) => {
    if (mutationInFlightRef.current) return;
    mutationInFlightRef.current = true;
    setMutationBusy(true);
    setMutationError("");
    const workDate = getBusinessDate();
    try {
      const res = await attendanceFetch("/api/attendance/admin", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "force_check_in",
          user_id: user.id,
          work_date: workDate,
          time,
        }),
      });

      const result = await res.json();

      if (!res.ok || !result.ok) {
        setMutationError(result.message || c.editFail);
        return;
      }

      if (result.leaveWorkChanged) window.dispatchEvent(new Event(LEAVE_WORK_CHANGED));
      if (result.record) {
        applyAttendanceRecord(result.record as AttendanceRecord);
      } else {
        recordsRequestSequenceRef.current += 1;
        recordsRequestsRef.current.delete(workDate);
        void fetchAttendanceRecords();
      }
      closeActionModal();
    } catch (err) {
      console.error(err);
      setMutationError(c.editFail);
    } finally {
      mutationInFlightRef.current = false;
      setMutationBusy(false);
    }
  };

  const handleForceCheckOut = async (user: UserRow, time: string) => {
    if (mutationInFlightRef.current) return;
    mutationInFlightRef.current = true;
    setMutationBusy(true);
    setMutationError("");
    const workDate = getBusinessDate();

    try {
      const res = await attendanceFetch("/api/attendance/admin", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "force_check_out",
          user_id: user.id,
          work_date: workDate,
          time,
        }),
      });

      const result = await res.json();

      if (!res.ok || !result.ok) {
        setMutationError(result.message || c.editFail);
        return;
      }

      if (result.record) {
        applyAttendanceRecord(result.record as AttendanceRecord);
      } else {
        recordsRequestSequenceRef.current += 1;
        recordsRequestsRef.current.delete(workDate);
        void fetchAttendanceRecords();
      }
      closeActionModal();
    } catch (err) {
      console.error(err);
      setMutationError(c.editFail);
    } finally {
      mutationInFlightRef.current = false;
      setMutationBusy(false);
    }
  };

  const handleSetLeave = async (user: UserRow) => {
    if (mutationInFlightRef.current) return;
    mutationInFlightRef.current = true;
    setMutationBusy(true);
    setMutationError("");
    const workDate = getBusinessDate();
    try {
      const res = await attendanceFetch("/api/attendance/admin", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "set_leave",
          user_id: user.id,
          work_date: workDate,
        }),
      });

      const result = await res.json();

      if (!res.ok || !result.ok) {
        setMutationError(result.message || c.editFail);
        return;
      }

      if (result.leaveWorkChanged) window.dispatchEvent(new Event(LEAVE_WORK_CHANGED));
      if (result.record) {
        applyAttendanceRecord(result.record as AttendanceRecord);
      } else {
        recordsRequestSequenceRef.current += 1;
        recordsRequestsRef.current.delete(workDate);
        void fetchAttendanceRecords();
      }
      closeActionModal();
    } catch (err) {
      console.error(err);
      setMutationError(c.editFail);
    } finally {
      mutationInFlightRef.current = false;
      setMutationBusy(false);
    }
  };

  const handleCancelAttendance = async (
    action: "cancel_check_in" | "cancel_check_out" | "cancel_leave",
    user: UserRow
  ) => {
    const record = recordMap.get(user.id);
    const confirmMessage =
      action === "cancel_check_in"
        ? actionCopy.confirmCheckIn
        : action === "cancel_check_out"
          ? actionCopy.confirmCheckOut
          : actionCopy.confirmLeave;
    if (!window.confirm(confirmMessage) || mutationInFlightRef.current) return;

    mutationInFlightRef.current = true;
    setMutationBusy(true);
    setMutationError("");
    const workDate = getBusinessDate();
    try {
      const response = await attendanceFetch("/api/attendance/admin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          user_id: user.id,
          work_date: workDate,
          ...(action === "cancel_leave" && record ? {
            attendance_id: record.id,
            expected_version: record.leave_state_version ?? null,
          } : {}),
          lang,
        }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok) {
        setMutationError(result?.message || c.editFail);
        if (response.status === 409) void fetchAttendanceRecords();
        return;
      }

      if (action === "cancel_leave") window.dispatchEvent(new Event(LEAVE_WORK_CHANGED));
      if (result.record) {
        applyAttendanceRecord(result.record as AttendanceRecord);
      } else {
        recordsRequestSequenceRef.current += 1;
        recordsRequestsRef.current.delete(workDate);
        setRecords((current) =>
          current.filter(
            (record) =>
              !(
                String(record.user_id) === String(user.id) &&
                record.work_date === workDate
              )
          )
        );
      }
      closeActionModal();
    } catch (error) {
      console.error(error);
      setMutationError(c.editFail);
    } finally {
      mutationInFlightRef.current = false;
      setMutationBusy(false);
    }
  };



  const recordMap = useMemo(() => {
    const map = new Map<string, AttendanceRecord>();

    records.forEach((record) => {
      const prev = map.get(record.user_id);

      if (!prev) {
        map.set(record.user_id, record);
        return;
      }

      if (isApprovedLeave(record)) {
        map.set(record.user_id, record);
      }
    });

    return map;
  }, [records]);

  const groupedUsers = useMemo(() => {
    const groupMap = new Map<string, UserRow[]>();

    users.forEach((user) => {
      const partKey = getPartKey(user.part);
      const group = groupMap.get(partKey);
      if (group) {
        group.push(user);
      } else {
        groupMap.set(partKey, [user]);
      }
    });

    return Array.from(groupMap.entries())
      .map(([part, groupUsers]) => ({
        part,
        meta: getPartMeta(part),
        users: groupUsers.sort(compareAttendanceStaff),
      }))
      .sort((a, b) => {
        const rankDiff = a.meta.rank - b.meta.rank;
        if (rankDiff !== 0) return rankDiff;
        return a.part.localeCompare(b.part);
      });
  }, [users]);

  return (
    <Container noPaddingTop>
      <SubNav tabs={tabs} />

      <div style={sectionStyle}>
        {usersLoadFailed || recordsLoadFailed ? (
          <div role="alert" style={{ ...emptyStyle, color: "#b91c1c", background: "#fef2f2" }}>
            {usersLoadFailed ? <div>{queryCopy.usersError}</div> : null}
            {recordsLoadFailed ? <div>{queryCopy.recordsError}</div> : null}
            {users.length > 0 || records.length > 0 ? <div>{queryCopy.stale}</div> : null}
            <button type="button" disabled={retryBusy} onClick={() => void retryQueries()} style={{ marginTop: 8 }}>
              {retryBusy ? c.loading : queryCopy.retry}
            </button>
          </div>
        ) : null}
        {isLoading ? (
          <LoadingState label={c.loading} variant="page" />
        ) : (usersLoadFailed && users.length === 0) || (recordsLoadFailed && records.length === 0) ? null
        : groupedUsers.length === 0 ? (
          <div style={emptyStyle}>{c.noData}</div>
        ) : (
          groupedUsers.map((group) => (
            <div key={group.part} style={partGroupStyle}>
              <div
                style={{
                  ...partTitleStyle,
                  color: group.meta.color,
                  background: group.meta.bg,
                  borderLeft: `4px solid ${group.meta.border}`,
                }}
              >
                <span>{group.meta.emoji}</span>
                <span>
                 {c[group.part as keyof typeof c] || group.part}
                </span>
                <span style={partCountStyle}>{group.users.length}</span>
              </div>

              <div style={partListStyle}>
                {group.users.map((user) => {
                  const record = recordMap.get(user.id);
                  const statusColor = getStatusColor(record);
                  const isExpanded = expandedUserId === user.id;
                  const workTime = formatStaffListWorkTime(user.work_start_time, user.work_end_time);

                  return (
                    <div key={user.id} style={staffCardStyle}>
                      <button
                        type="button"
                        onClick={() => setExpandedUserId(isExpanded ? null : user.id)}
                        style={staffSummaryButtonStyle}
                      >
                        <div style={staffLeftStyle}>
                          <EmployeeNameWithLevel name={displayNames[user.id] ?? user.name} marked={Boolean(displayNames[user.id])} levelInfo={user.levelInfo} lang={lang} style={staffNameContainerStyle} nameStyle={staffNameStyle} showDisabledBadge />
                          <span style={staffRoleStyle} title={user.role ? getEmployeeRoleLabel(user.role, lang) : user.username}>
                            {user.role ? getEmployeeRoleLabel(user.role, lang) : user.username}
                          </span>
                          {workTime ? <span style={staffWorkTimeStyle}>{workTime}</span> : null}
                          <AttendancePerfectScoreBadge eligible={perfectSummary.get(Number(user.id))?.attendanceBonusEligible===true} show={perfectSummary.get(Number(user.id))?.perfectAttendanceCurrent===true} vi={lang==="vi"}/>
                        </div>

                        <div style={staffRightStyle}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <span
                              style={{
                                ...miniBadgeStyle,
                                borderColor: statusColor,
                                color: statusColor,
                              }}
                            >
                              {getStatusText(t, record)}
                            </span>

                            {Number(record?.late_minutes || 0) > 0 && (
                              <span
                                style={{
                                  ...miniBadgeStyle,
                                  borderColor: "#f59e0b",
                                  color: "#f59e0b",
                                }}
                              >
                                {t.workLate}
                              </span>
                            )}

                            {isLongShiftRecord(record?.check_in_at, record?.check_out_at) && (
                              <span
                                style={{
                                  ...miniBadgeStyle,
                                  borderColor: "#f59e0b",
                                  color: "#f59e0b",
                                }}
                              >
                                {t.longShiftWarning}
                              </span>
                            )}
                          </div>

                          <span style={expandIconStyle}>{isExpanded ? "⌃" : "⌄"}</span>
                        </div>
                      </button>

                      {isExpanded && (
                        <>
                          <div style={detailGridStyle}>
                            <InfoBox label={t.checkIn} value={formatTime(record?.check_in_at || null)} />
                            <InfoBox label={t.checkOut} value={formatTime(record?.check_out_at || null)} />
                            <InfoBox label={t.workTime} value={formatWorkMinutes(record?.work_minutes)} />
                            <InfoBox
                              label={t.workLate}
                              value={`${Number(record?.late_minutes || 0)}${c.minute}`}
                            />
                            <InfoBox
                              label={t.workEarlyLeave}
                              value={`${Number(record?.early_leave_minutes || 0)}${c.minute}`}
                            />
                          </div>

                          {canManage && (
                            <div
                              style={{
                                marginTop: 8,
                                padding: 8,
                                borderRadius: 12,
                                border: "1px solid #d1d5db",
                                background: "#ffffff",
                                display: "grid",
                                gridTemplateColumns: "repeat(4, 1fr)",
                                gap: 6,
                              }}
                            >
                              <button
                                type="button"
                                style={{
                                  padding: "7px 6px",
                                  borderRadius: 9,
                                  border: "1px solid #bfdbfe",
                                  background: "#eff6ff",
                                  color: "#1d4ed8",
                                  fontSize: 12,
                                  fontWeight: 700,
                                  cursor: "pointer",
                                }}
                                onClick={() =>
                                  {
                                    setMutationError("");
                                    setManualModal({
                                      type: "check_in",
                                      user,
                                      mode: "standard",
                                      timeValue: user.work_start_time || "16:00",
                                    });
                                  }
                                }
                              >
                                {t.updateCheckIn}
                              </button>

                              <button
                                type="button"
                                style={{
                                  padding: "7px 6px",
                                  borderRadius: 9,
                                  border: "1px solid #bbf7d0",
                                  background: "#f0fdf4",
                                  color: "#15803d",
                                  fontSize: 12,
                                  fontWeight: 700,
                                  cursor: "pointer",
                                }}
                                onClick={() =>
                                  {
                                    setMutationError("");
                                    setManualModal({
                                      type: "check_out",
                                      user,
                                      mode: "standard",
                                      timeValue: user.work_end_time || "01:00",
                                    });
                                  }
                                }
                              >
                                {t.updateCheckOut}
                              </button>

                              <button
                                type="button"
                                style={{
                                  padding: "7px 6px",
                                  borderRadius: 9,
                                  border: "1px solid #fecaca",
                                  background: "#fef2f2",
                                  color: "#dc2626",
                                  fontSize: 12,
                                  fontWeight: 700,
                                  cursor: "pointer",
                                }}
                                onClick={() => {
                                  setMutationError("");
                                  setManualModal({
                                    type: "leave",
                                    user,
                                    mode: "standard",
                                    timeValue: "",
                                  });
                                }}
                              >
                                {t.workLeave}
                              </button>
                              <Link
                                href={getStaffDetailUrl(user.id, businessDate.slice(0, 7), businessDate)}
                                prefetch={false}
                                style={{ padding: "7px 6px", borderRadius: 9, border: "1px solid #d1d5db", color: "#374151", fontSize: 12, fontWeight: 700, textAlign: "center", textDecoration: "none" }}
                              >
                                {t.viewDetail}
                              </Link>
                            </div>
                          )}
                        </>
                      )}

                    </div>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>

      {manualModal && (
        <div style={modalOverlayStyle}>
          <div style={modalBoxStyle}>
            <div style={modalTitleStyle}>
              <EmployeeNameWithLevel name={displayNames[manualModal.user.id] ?? manualModal.user.name} marked={Boolean(displayNames[manualModal.user.id])} levelInfo={manualModal.user.levelInfo} lang={lang} nameStyle={modalTitleStyle} showDisabledBadge />{" "}
              {manualModal.type === "check_in"
                ? t.checkInProcess
                : manualModal.type === "check_out"
                  ? t.checkOutProcess
                  : actionCopy.leaveProcess}
            </div>

            {mutationError ? (
              <p role="alert" style={modalErrorStyle}>
                {mutationError}
              </p>
            ) : null}

            {manualModal.type === "leave" ? (
              <>
                <div style={modalActionStackStyle}>
                  <button
                    type="button"
                    disabled={mutationBusy}
                    style={modalOptionButtonStyle}
                    onClick={() => void handleSetLeave(manualModal.user)}
                  >
                    {actionCopy.setLeave}
                  </button>
                  <button
                    type="button"
                    disabled={
                      mutationBusy ||
                      recordMap.get(manualModal.user.id)?.status !==
                        ATTENDANCE_STATUS.LEAVE ||
                      recordMap.get(manualModal.user.id)
                        ?.is_staff_direct_leave !== true
                    }
                    style={{
                      ...modalDangerButtonStyle,
                      opacity:
                        recordMap.get(manualModal.user.id)?.status ===
                          ATTENDANCE_STATUS.LEAVE &&
                        recordMap.get(manualModal.user.id)
                          ?.is_staff_direct_leave === true
                          ? 1
                          : 0.45,
                    }}
                    onClick={() =>
                      void handleCancelAttendance(
                        "cancel_leave",
                        manualModal.user
                      )
                    }
                  >
                    {actionCopy.cancelLeave}
                  </button>
                </div>
                <button
                  type="button"
                  disabled={mutationBusy}
                  style={{ ...modalCancelButtonStyle, width: "100%", marginTop: 8 }}
                  onClick={closeActionModal}
                >
                  {c.cancel}
                </button>
              </>
            ) : manualModal.mode === "standard" ? (
              <>
                <div style={modalOptionGridStyle}>
                  <button
                    type="button"
                    disabled={mutationBusy}
                    style={{
                      ...modalOptionButtonStyle,
                      borderColor: "#2563eb",
                      background: "#eff6ff",
                      color: "#1d4ed8",
                    }}
                    onClick={() => {
                      if (manualModal.type === "check_in") {
                        handleForceCheckIn(manualModal.user, manualModal.timeValue);
                      } else {
                        handleForceCheckOut(manualModal.user, manualModal.timeValue);
                      }
                    }}
                  >
                    {manualModal.type === "check_in" ? t.standardCheckIn : t.standardCheckOut}
                  </button>

                  <button
                    type="button"
                    disabled={mutationBusy}
                    style={modalOptionButtonStyle}
                    onClick={() =>
                      setManualModal((prev) =>
                        prev
                          ? {
                            ...prev,
                            mode: "manual",
                            timeValue:
                              prev.type === "check_in"
                                ? recordMap.get(prev.user.id)?.check_in_at
                                  ? formatTime(recordMap.get(prev.user.id)?.check_in_at || null)
                                  : prev.user.work_start_time || "16:00"
                                : recordMap.get(prev.user.id)?.check_out_at
                                  ? formatTime(recordMap.get(prev.user.id)?.check_out_at || null)
                                  : prev.user.work_end_time || "01:00",
                          }
                          : prev
                      )
                    }
                  >
                    {c.directInput}
                  </button>
                </div>

                <button
                  type="button"
                  disabled={
                    mutationBusy ||
                    (manualModal.type === "check_in"
                      ? !recordMap.get(manualModal.user.id)?.check_in_at ||
                        Boolean(
                          recordMap.get(manualModal.user.id)?.check_out_at
                        )
                      : !recordMap.get(manualModal.user.id)?.check_out_at)
                  }
                  title={
                    manualModal.type === "check_in" &&
                    recordMap.get(manualModal.user.id)?.check_out_at
                      ? actionCopy.checkOutFirst
                      : undefined
                  }
                  style={{
                    ...modalDangerButtonStyle,
                    width: "100%",
                    marginTop: 8,
                    opacity:
                      manualModal.type === "check_in"
                        ? recordMap.get(manualModal.user.id)?.check_in_at &&
                          !recordMap.get(manualModal.user.id)?.check_out_at
                          ? 1
                          : 0.45
                        : recordMap.get(manualModal.user.id)?.check_out_at
                          ? 1
                          : 0.45,
                  }}
                  onClick={() =>
                    void handleCancelAttendance(
                      manualModal.type === "check_in"
                        ? "cancel_check_in"
                        : "cancel_check_out",
                      manualModal.user
                    )
                  }
                >
                  {manualModal.type === "check_in"
                    ? actionCopy.cancelCheckIn
                    : actionCopy.cancelCheckOut}
                </button>
                <button
                  type="button"
                  disabled={mutationBusy}
                  style={{ ...modalCancelButtonStyle, width: "100%", marginTop: 8 }}
                  onClick={closeActionModal}
                >
                  {c.cancel}
                </button>
              </>
            ) : (
              <>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr auto",
                    gap: 8,
                    alignItems: "center",
                  }}
                >
                  <input
                    type="time"
                    value={manualModal.timeValue}
                    onChange={(e) =>
                      setManualModal((prev) =>
                        prev ? { ...prev, timeValue: e.target.value } : prev
                      )
                    }
                    style={modalInputStyle}
                  />

                  <button
                    type="button"
                    disabled={mutationBusy}
                    style={modalSubmitButtonStyle}
                    onClick={() => {
                      if (manualModal.type === "check_in") {
                        handleForceCheckIn(manualModal.user, manualModal.timeValue);
                      } else {
                        handleForceCheckOut(manualModal.user, manualModal.timeValue);
                      }
                    }}
                  >
                    {c.submit}
                  </button>
                </div>

                <button
                  type="button"
                  disabled={mutationBusy}
                  style={{ ...modalCancelButtonStyle, width: "100%", marginTop: 8 }}
                  onClick={closeActionModal}
                >
                  {c.cancel}
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </Container>
  );
}

function InfoBox({ label, value }: { label: string; value: string }) {
  return (
    <div style={infoBoxStyle}>
      <div style={infoLabelStyle}>{label}</div>
      <div style={infoValueStyle}>{value}</div>
    </div>
  );
}

const modalOverlayStyle: CSSProperties = {
  position: "fixed",
  inset: 0,
  background: "rgba(0,0,0,0.35)",
  zIndex: 50,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 16,
};

const modalBoxStyle: CSSProperties = {
  width: "100%",
  maxWidth: 340,
  background: "#ffffff",
  borderRadius: 16,
  padding: 16,
  boxShadow: "0 18px 40px rgba(0,0,0,0.18)",
};

const modalTitleStyle: CSSProperties = {
  fontSize: 15,
  fontWeight: 900,
  color: "#111827",
  marginBottom: 12,
};

const modalOptionGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1fr 1fr",
  gap: 8,
};

const modalOptionButtonStyle: CSSProperties = {
  padding: "10px 8px",
  borderRadius: 10,
  border: "1px solid #e5e7eb",
  fontSize: 13,
  fontWeight: 800,
  cursor: "pointer",
};

const modalInputStyle: CSSProperties = {
  width: "100%",
  padding: "10px 12px",
  borderRadius: 10,
  border: "1px solid #d1d5db",
  fontSize: 14,
  fontWeight: 700,
  boxSizing: "border-box",
};

const modalSubmitButtonStyle: CSSProperties = {
  padding: "10px 14px",
  borderRadius: 10,
  border: "none",
  background: "#111827",
  color: "#ffffff",
  fontSize: 13,
  fontWeight: 900,
  cursor: "pointer",
  whiteSpace: "nowrap",
};

const modalCancelButtonStyle: CSSProperties = {
  padding: "10px 8px",
  borderRadius: 10,
  border: "1px solid #d1d5db",
  background: "#ffffff",
  fontSize: 13,
  fontWeight: 800,
  cursor: "pointer",
};

const modalDangerButtonStyle: CSSProperties = {
  padding: "10px 8px",
  borderRadius: 10,
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#b91c1c",
  fontSize: 13,
  fontWeight: 900,
  cursor: "pointer",
};

const modalActionStackStyle: CSSProperties = {
  display: "grid",
  gap: 8,
};

const modalErrorStyle: CSSProperties = {
  margin: "0 0 10px",
  padding: 9,
  borderRadius: 9,
  background: "#fef2f2",
  color: "#b91c1c",
  fontSize: 12,
  lineHeight: 1.45,
};

const sectionStyle: CSSProperties = {
  display: "grid",
  gap: 12,
};

const partGroupStyle: CSSProperties = {
  display: "grid",
  gap: 6,
};

const partTitleStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  borderRadius: 10,
  padding: "7px 9px",
  fontSize: 13,
  fontWeight: 900,
};

const partCountStyle: CSSProperties = {
  marginLeft: "auto",
  fontSize: 11,
  fontWeight: 900,
  opacity: 0.75,
};

const partListStyle: CSSProperties = {
  display: "grid",
  gap: 6,
};

const staffCardStyle: CSSProperties = {
  background: "#ffffff",
  border: "1px solid #e5e7eb",
  borderRadius: 12,
  padding: "9px 10px",
  minWidth: 0,
};

const staffSummaryButtonStyle: CSSProperties = {
  width: "100%",
  border: "none",
  background: "transparent",
  padding: 0,
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: 8,
  cursor: "pointer",
  textAlign: "left",
};

const staffLeftStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  minWidth: 0,
  flex: 1,
  overflow: "hidden",
};

const staffRightStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  flexShrink: 0,
};

const staffNameStyle: CSSProperties = {
  fontSize: 13,
  fontWeight: 800,
  color: "#111827",
  // A long name wraps: cutting it would hide the part that tells same-named employees apart.
  whiteSpace: "normal",
  overflowWrap: "anywhere",
};

const staffNameContainerStyle: CSSProperties = {
  flexShrink: 1,
};

const staffRoleStyle: CSSProperties = {
  fontSize: 11,
  color: "#6b7280",
  whiteSpace: "nowrap",
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  flexShrink: 100,
};

const staffWorkTimeStyle: CSSProperties = {
  fontSize: 11,
  color: "#6b7280",
  whiteSpace: "nowrap",
  flexShrink: 0,
};

const miniBadgeStyle: CSSProperties = {
  border: "1px solid",
  borderRadius: 999,
  padding: "3px 7px",
  fontSize: 11,
  fontWeight: 800,
  background: "#ffffff",
  whiteSpace: "nowrap",
};

const expandIconStyle: CSSProperties = {
  fontSize: 13,
  color: "#6b7280",
  width: 12,
  textAlign: "center",
};

const detailGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(5, 1fr)",
  gap: 6,
  marginTop: 8,

};

const infoBoxStyle: CSSProperties = {
  background: "#f9fafb",
  border: "1px solid #d1d5db",
  borderRadius: 10,
  padding: "7px 5px",
  textAlign: "center",
  boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.7)",
};

const infoLabelStyle: CSSProperties = {
  fontSize: 10,
  color: "#6b7280",
  marginBottom: 3,
};

const infoValueStyle: CSSProperties = {
  fontSize: 12,
  fontWeight: 800,
  color: "#111827",
};

const emptyStyle: CSSProperties = {
  background: "#ffffff",
  border: "1px solid #e5e7eb",
  borderRadius: 14,
  padding: 20,
  textAlign: "center",
  color: "#6b7280",
  fontSize: 13,
};
