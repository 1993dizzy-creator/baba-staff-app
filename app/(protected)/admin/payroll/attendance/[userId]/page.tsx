"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { useParams, useSearchParams, useRouter } from "next/navigation";
import { compareAttendanceStaff } from "@/lib/attendance/staff-sort";
import { LEAVE_WORK_CHANGED } from "@/lib/attendance/leave-state";
import { getAdjacentStaffId, getStaffDetailUrl, getStaffSwipeDirection, SWIPE_INTERACTIVE_SELECTOR, type StaffDirection } from "@/lib/attendance/staff-navigation";
import Container from "@/components/Container";
import LoadingState from "@/components/LoadingState";
import { useLanguage } from "@/lib/language-context";
import { ui } from "@/lib/styles/ui";
import { getUser, isAdmin } from "@/lib/supabase/auth";
import { commonText, attendanceText } from "@/lib/text";
import {
    getDefaultShiftDateTimeValue,
    isLongShiftRecord,
} from "@/lib/attendance/time";
import { attendanceFetch } from "@/lib/auth/client-session";
import { invalidateMonthlyAttendanceSummary } from "@/components/attendance/useMonthlyAttendanceSummary";
import Link from "next/link";
import { isDateKey } from "@/lib/employment/eligibility";
import EmployeeNameWithLevel from "@/components/employee/EmployeeNameWithLevel";
import PayrollModal from "@/components/payroll/PayrollModal";
import TerminateEmployeeModal from "@/components/employment/TerminateEmployeeModal";
import { getVietnamDateKey } from "@/lib/employment/termination-policy";
import type { EmployeeLevelInfo } from "@/lib/employee-level/types";
import { getEmployeeRoleLabel } from "@/lib/common/roles";
import {
    ATTENDANCE_STATUS_COLORS,
    getAttendanceDisplayStatus,
} from "@/lib/attendance/display-status";


import type { EarlyLeaveSelection } from "@/lib/attendance/early-leave-review";
import type { EarlyLeaveReviewContext } from "@/lib/attendance/early-leave-review-server";
import type { EarlyLeaveDisplayContext } from "@/lib/attendance/early-leave-display-context";
import { formatVietnamTime } from "@/lib/common/business-time";

type UserRow = {
    id: number;
    name: string;
    username: string;
    part: string | null;
    position: string | null;
    role: string | null;
    birth_date: string | null;
    work_start_time: string | null;
    work_end_time: string | null;
    hire_date?: string | null;
    termination_date?: string | null;
    is_active?: boolean;
    levelInfo: EmployeeLevelInfo;
};

type AttendanceRecord = {
    id: number;
    user_id: number;
    work_date: string;
    status: string;
    check_in_at: string | null;
    check_out_at: string | null;
    late_minutes: number | null;
    early_leave_minutes: number | null;
    work_minutes: number | null;
    note: string | null;
    approval_status: "pending" | "approved" | null;
    leave_state_version?: string | null;
    updated_at?: string | null;
    admin_unresolved?: boolean;
    early_leave_review?: EarlyLeaveReviewContext | null;
    early_leave_display_context?: EarlyLeaveDisplayContext | null;
    auto_close_at?: string | null;
    unauthorized_absence_audit?: {
        actorUserId: number;
        actorName: string | null;
        reason: string | null;
        createdAt: string;
    } | null;
};

function getMonthFromParam(monthParam: string | null) {
    const today = new Date();
    const fallback = new Date(today.getFullYear(), today.getMonth(), 1);
    if (!monthParam || !/^\d{4}-\d{2}$/.test(monthParam)) return fallback;

    const [year, month] = monthParam.split("-").map(Number);
    if (year < 2000 || year > 2100 || month < 1 || month > 12) return fallback;

    return new Date(year, month - 1, 1);
}

function getMonthRange(month: Date) {
    const year = month.getFullYear();
    const monthIndex = month.getMonth();

    const start = new Date(year, monthIndex, 1);
    const end = new Date(year, monthIndex + 1, 0);

    const startText = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}-01`;
    const endText = `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, "0")}-${String(end.getDate()).padStart(2, "0")}`;

    return { start, end, startText, endText };
}

function formatCalendarTitle(date: Date, monthFormat: string) {
    const year = String(date.getFullYear()).slice(2);
    const month = String(date.getMonth() + 1);

    return monthFormat
        .replace("{year}", year)
        .replace("{month}", month);
}

function formatDateKey(date: Date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

function getInitialSelectedDate(month: Date) {
    const today = new Date();
    if (
        today.getFullYear() === month.getFullYear() &&
        today.getMonth() === month.getMonth()
    ) {
        return formatDateKey(today);
    }

    return getMonthRange(month).startText;
}

function formatTime(value: string | null) {
    if (!value) return "-";

    return new Date(value).toLocaleTimeString("ko-KR", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    });
}

const dateTimeInputFormatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
});

function toDateTimeInputValue(value: string | null) {
    if (!value) return "";

    const parts = dateTimeInputFormatter.formatToParts(new Date(value));
    const map = new Map(parts.map((part) => [part.type, part.value]));

    return `${map.get("year")}-${map.get("month")}-${map.get("day")}T${map.get("hour")}:${map.get("minute")}`;
}

// 직원의 예정 출근/퇴근시간이 비어 있으면 매장 영업시간(16:00/01:00)으로 자동 대체하지 않는다.
// 예정시간이 설정된 경우에만 기본값을 만들고, 없으면 관리자가 직접 입력하도록 공란으로 둔다.
function getOptionalDefaultShiftDateTimeValue(workDate: string, timeHHMM: string | null) {
    if (!timeHHMM) return "";
    return getDefaultShiftDateTimeValue(workDate, timeHHMM);
}

function getCalendarCells(baseDate: Date) {
    const year = baseDate.getFullYear();
    const month = baseDate.getMonth();

    const firstDay = new Date(year, month, 1);
    const lastDate = new Date(year, month + 1, 0).getDate();
    const firstWeekday = firstDay.getDay();

    const prevLastDate = new Date(year, month, 0).getDate();

    const cells = [];

    for (let i = firstWeekday - 1; i >= 0; i--) {
        cells.push({
            day: prevLastDate - i,
            type: "prev" as const,
        });
    }

    for (let day = 1; day <= lastDate; day++) {
        cells.push({
            day,
            type: "current" as const,
        });
    }

    const nextDayCount = 42 - cells.length;

    for (let day = 1; day <= nextDayCount; day++) {
        cells.push({
            day,
            type: "next" as const,
        });
    }

    return cells;
}

function formatMinutes(
    minutes: number,
    text: { hour: string; minute: string }
) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;

    if (h <= 0) return `${m}${text.minute}`;
    if (m <= 0) return `${h}${text.hour}`;
    return `${h}${text.hour} ${m}${text.minute}`;
}


export default function AttendanceUserDetailPage() {
    const { lang } = useLanguage();
    const c = commonText[lang];
    const t = attendanceText[lang];
    const router = useRouter();
    const params = useParams();
    const searchParams = useSearchParams();

    const userId = Number(params.userId);
    const initialMonth = getMonthFromParam(searchParams.get("month"));

    const [currentMonth, setCurrentMonth] = useState(initialMonth);
    const [selectedDate, setSelectedDate] = useState(
        searchParams.get("date") || getInitialSelectedDate(initialMonth)
    );
    const [user, setUser] = useState<UserRow | null>(null);
    const [records, setRecords] = useState<AttendanceRecord[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const [message, setMessage] = useState("");
    const [isSaving, setIsSaving] = useState(false);
    const savingRef = useRef(false);
    const [loadError, setLoadError] = useState(false);
    const [loadedScope, setLoadedScope] = useState("");
    const loadedScopeRef = useRef("");
    const [unauthorizedAbsencePenaltyDays, setUnauthorizedAbsencePenaltyDays] = useState<number | null>(null);
    const navigationMonth = getMonthRange(currentMonth).startText.slice(0, 7);
    const scope = `${userId}:${navigationMonth}`;
    const scopeRef = useRef(scope);
    const [staffNavigation, setStaffNavigation] = useState<{ month: string; ids: number[]; names: Record<number, string> | null }>({ month: "", ids: [], names: null });
    // Do not navigate using a previous month's list while the new list is loading.
    const staffIds = staffNavigation.month === navigationMonth ? staffNavigation.ids : [];
    const pageRef = useRef<HTMLDivElement>(null);
    const navigatingRef = useRef(false);
    const slideDirectionRef = useRef(1);
    const swipeRef = useRef<{ x: number; y: number } | null>(null);

    useEffect(() => {
        if (!isAdmin(getUser())) return;
        let cancelled = false;
        void attendanceFetch(`/api/attendance/users?mode=month&month=${navigationMonth}`).then(async (response) => {
            const result = await response.json();
            if (!cancelled && response.ok && result.ok) {
                setStaffNavigation({
                    month: navigationMonth,
                    ids: (result.users as UserRow[]).filter((employee) => !isAdmin(employee)).sort(compareAttendanceStaff).map((employee) => Number(employee.id)),
                    // Same-named employees by ID, made on the server from every employee.
                    names: result.displayNames ?? null,
                });
            }
        }).catch(() => { /* Keep the detail usable if the navigation list fails. */ });
        return () => { cancelled = true; };
    }, [navigationMonth]);

    const previousId = getAdjacentStaffId(staffIds, userId, "previous");
    const nextId = getAdjacentStaffId(staffIds, userId, "next");
    const navigateStaff = async (direction: StaffDirection) => {
        const targetId = getAdjacentStaffId(staffIds, userId, direction);
        if (targetId === null || isLoading || savingRef.current || navigatingRef.current) return;
        detailRequestSequenceRef.current += 1;
        navigatingRef.current = true;
        slideDirectionRef.current = direction === "next" ? 1 : -1;
        const offset = -48 * slideDirectionRef.current;
        if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            await pageRef.current?.animate([{ transform: "translateX(0)", opacity: 1 }, { transform: "translateX(" + offset + "px)", opacity: 0 }], { duration: 140, easing: "ease-out" }).finished.catch(() => {});
        }
        setMessage("");
        router.push(getStaffDetailUrl(targetId, getMonthRange(currentMonth).startText.slice(0, 7), selectedDate), { scroll: false });
    };

    useEffect(() => {
        navigatingRef.current = false;
        swipeRef.current = null;
    }, [userId]);

    useEffect(() => {
        if (!isLoading && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            pageRef.current?.animate([{ transform: "translateX(" + (32 * slideDirectionRef.current) + "px)", opacity: 0 }, { transform: "translateX(0)", opacity: 1 }], { duration: 160, easing: "ease-out" });
        }
    }, [isLoading]);

    const detailRequestSequenceRef = useRef(0);
    const payrollSettingsResultRef = useRef<Record<string, unknown> | null>(null);
    const payrollSettingsRequestRef = useRef<Promise<Record<string, unknown> | null> | null>(null);

    useLayoutEffect(() => {
        scopeRef.current = scope;
        detailRequestSequenceRef.current += 1;
        return () => { scopeRef.current = ""; detailRequestSequenceRef.current += 1; };
    }, [scope]);

    const fetchDetail = useCallback(async () => {
        const requestSequence = ++detailRequestSequenceRef.current;
        const requestScope = scope;
        const isCurrent = () => requestSequence === detailRequestSequenceRef.current && requestScope === scopeRef.current;
        setIsLoading(true);
        setLoadError(false);
        if (loadedScopeRef.current !== requestScope) { setUser(null); setRecords([]); }

        try {
            const month = navigationMonth;

            const settingsRequest = payrollSettingsResultRef.current
                ? Promise.resolve(payrollSettingsResultRef.current)
                : payrollSettingsRequestRef.current ?? (() => {
                    const request = attendanceFetch("/api/admin/payroll/settings")
                        .then(async (response) => {
                            const result = await response.json();
                            if (!response.ok || !result.ok) return null;
                            payrollSettingsResultRef.current = result;
                            return result as Record<string, unknown>;
                        })
                        .catch(() => null)
                        .finally(() => {
                            if (payrollSettingsRequestRef.current === request) {
                                payrollSettingsRequestRef.current = null;
                            }
                        });
                    payrollSettingsRequestRef.current = request;
                    return request;
                })();
            const [userRes, recordRes, settingsResult] = await Promise.all([
                attendanceFetch(`/api/attendance/users?mode=admin_user_month&month=${month}&user_id=${encodeURIComponent(String(userId))}`),
                attendanceFetch(
                    `/api/attendance/records?scope=admin_user_month&user_id=${encodeURIComponent(String(userId))}&month=${month}`
                ),
                settingsRequest,
            ]);
            const [userResult, recordResult] = await Promise.all([
                userRes.json(),
                recordRes.json(),
            ]);

            if (!userRes.ok || !userResult.ok) {
                throw new Error("ATTENDANCE_USER_READ_FAILED");
            }

            const userData = userResult.user as UserRow | null;

            // /api/attendance/users는 활성 직원만 반환한다. 비활성 직원의 과거 기록도
            // 관리자가 확인·보정할 수 있어야 하므로, 목록에 없다는 이유로 근태 조회 자체를
            // 막지 않는다(헤더의 이름 표시만 "-"로 대체된다).
            if (!userData) {
                console.log("user not found in active list, loading records anyway:", userId);
            }

            if (!recordRes.ok || !recordResult.ok) {
                throw new Error("ATTENDANCE_RECORD_READ_FAILED");
            }

            const recordData = recordResult.records || [];

            if (!isCurrent()) return false;

            const settings = settingsResult?.settings as Record<string, unknown> | undefined;
            if (settingsResult?.ok && settings) {
                setUnauthorizedAbsencePenaltyDays(Number(settings.unauthorized_absence_penalty_days));
            }

            setUser(userData || null);
            setRecords(recordData || []);
            loadedScopeRef.current = requestScope;
            setLoadedScope(requestScope);
            return true;
        } catch {
            if (isCurrent()) setLoadError(true);
            return false;
        } finally {
            if (isCurrent()) {
                setIsLoading(false);
            }
        }
    }, [scope, navigationMonth, userId]);

    useEffect(() => {
        if (!isAdmin(getUser())) {
            window.location.href = "/attendance";
            return;
        }
        void fetchDetail();
        return () => { detailRequestSequenceRef.current += 1; };
    }, [fetchDetail]);

    const selectedRecord = useMemo(
        () => records.find((record) => record.work_date === selectedDate) || null,
        [records, selectedDate]
    );

    const handleMonthChange = (nextMonth: Date) => {
        if (savingRef.current || navigatingRef.current) return;
        detailRequestSequenceRef.current += 1;
        setCurrentMonth(new Date(nextMonth.getFullYear(), nextMonth.getMonth(), 1));
        setSelectedDate(getInitialSelectedDate(nextMonth));
        setMessage("");
    };

    const savedRefreshWarning = lang === "vi"
        ? "Đã lưu. Không thể tải lại dữ liệu; vui lòng thử tải lại."
        : "저장은 완료됐지만 재조회에 실패했습니다. 다시 조회해주세요.";

    const runMutation = async (body: Record<string, unknown>, successMessage: string = t.correctionDone) => {
        if (!user || savingRef.current || navigatingRef.current || isLoading || loadError || loadedScope !== scope) return;
        savingRef.current = true;
        detailRequestSequenceRef.current += 1;
        const mutationScope = scopeRef.current;
        const workDate = String(body.work_date || records.find(record => record.id === Number(body.attendance_id))?.work_date || selectedDate);
        let committed = false;
        setIsSaving(true);
        setMessage("");
        try {
            const response = await attendanceFetch("/api/attendance/admin", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...body, lang }),
            });
            const result = await response.json();
            if (!response.ok || !result.ok) throw new Error(result.message || t.correctionFailed);
            committed = true;
            if (body.action === "cancel_leave" || result.leaveWorkChanged) {
                window.dispatchEvent(new Event(LEAVE_WORK_CHANGED));
            }
            invalidateMonthlyAttendanceSummary(workDate.slice(0, 7));
            if (result.record?.work_date && result.record.work_date.slice(0, 7) !== workDate.slice(0, 7)) {
                invalidateMonthlyAttendanceSummary(result.record.work_date.slice(0, 7));
            }
            if (scopeRef.current !== mutationScope) return;
            if (result.record && Number(result.record.user_id) === userId) {
                setRecords(current => [...current.filter(record => record.id !== result.record.id), result.record]);
            }
            if (body.action === "update_record" && result.record?.work_date) {
                const date = result.record.work_date as string;
                setSelectedDate(date);
                if (date.slice(0, 7) !== navigationMonth) {
                    const [year, month] = date.split("-").map(Number);
                    setCurrentMonth(new Date(year, month - 1, 1));
                    setMessage(successMessage);
                    return;
                }
            }
            const refreshed = await fetchDetail();
            if (scopeRef.current === mutationScope) setMessage(refreshed ? successMessage : savedRefreshWarning);
        } catch (error) {
            if (scopeRef.current === mutationScope) setMessage(committed ? savedRefreshWarning : error instanceof Error ? error.message : t.correctionFailed);
        } finally {
            savingRef.current = false;
            setIsSaving(false);
        }
    };

    const handleSaveRecord = ({ id, note, checkInDateTime, checkOutDateTime, clearCheckOut, isNew }: SaveRecordInput) =>
        runMutation({ action: "update_record", attendance_id: id, user_id: user?.id, work_date: selectedDate,
            check_in_datetime: checkInDateTime || undefined,
            check_out_datetime: clearCheckOut ? undefined : checkOutDateTime || undefined,
            clear_check_out: clearCheckOut === true, note, is_new: isNew === true });
    const handleResolveEarlyLeave = (recordId: number, selection: EarlyLeaveSelection) =>
        runMutation({ action: "resolve_early_leave", attendance_id: recordId, selection });
    const handleNormalizeLate = (recordId: number) =>
        runMutation({ action: "normalize_late", attendance_id: recordId });
    const handleSaveLeave = ({ note, isNew }: { note: string; isNew?: boolean }) =>
        runMutation({ action: "set_leave", user_id: user?.id, work_date: selectedDate, note: note || undefined, is_new: isNew === true });
    const handleUnauthorizedAbsence = (action: "set_unauthorized_absence" | "cancel_unauthorized_absence", reason: string) =>
        runMutation({ action, user_id: user?.id, work_date: selectedDate, note: reason });
    const handleCancelLeave = () => {
        if (!selectedRecord || savingRef.current || !window.confirm(t.leaveCancelConfirm)) return;
        return runMutation({ action: "cancel_leave", user_id: user?.id, work_date: selectedDate,
            attendance_id: selectedRecord.id, expected_version: selectedRecord.leave_state_version ?? null }, t.leaveCancelDone);
    };

    // The employee and month the window was opened for: another one never takes over its date and confirmation.
    const [terminateFor, setTerminateFor] = useState("");
    const terminateOpen = terminateFor === scope;
    // Coming back to the same employee does not open it again.
    useEffect(() => () => setTerminateFor(""), [scope]);
    const [terminateError, setTerminateError] = useState("");
    // What is stored, when the answer of the save itself did not arrive. Asked only then; the save is never sent again.
    const readTerminated = async (date: string): Promise<boolean | null> => {
        try {
            const response = await attendanceFetch(`/api/attendance/users?mode=admin_user_month&month=${date.slice(0, 7)}&user_id=${encodeURIComponent(String(userId))}`);
            const result = await response.json();
            return response.ok && result.ok && result.user && Number(result.user.id) === userId ? result.user.termination_date === date && result.user.is_active === false : null;
        } catch {
            return null;
        }
    };
    const handleTerminate = async (date: string, reason: string) => {
        if (!user || Number(user.id) !== userId || savingRef.current || navigatingRef.current || isLoading || loadError || loadedScope !== scope) return;
        savingRef.current = true;
        detailRequestSequenceRef.current += 1;
        const mutationScope = scopeRef.current;
        setIsSaving(true);
        setMessage("");
        setTerminateError("");
        try {
            let outcome: "saved" | "refused" | "outdated" | "unknown" = "unknown";
            let error = "";
            try {
                const response = await attendanceFetch("/api/admin/users", {
                    method: "PATCH", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(30_000),
                    body: JSON.stringify({ action: "terminate", id: userId, lang, terminationDate: date, confirmed: true, terminationReason: reason || null,
                        terminationExpected: { hireDate: user.hire_date ?? null, terminationDate: user.termination_date ?? null, isActive: user.is_active, role: user.role } }),
                });
                const result = await response.json();
                if (response.ok && result.ok) outcome = "saved";
                // An answer with a code or below 500 says that this request saved nothing.
                else if (result.code === "TERMINATION_STALE") outcome = "outdated";
                else if (result.code || response.status < 500) outcome = "refused";
                error = typeof result.error === "string" && result.code ? result.error : "";
            } catch { /* The answer is unknown. */ }
            if (scopeRef.current !== mutationScope) return;
            if (outcome === "refused") {
                setTerminateError(error || (lang === "vi" ? "Chưa lưu được. Vui lòng thử lại." : "저장되지 않았습니다. 다시 시도해주세요."));
                return;
            }
            if (outcome !== "saved") {
                const stored = outcome === "unknown" ? await readTerminated(date) : null;
                if (scopeRef.current !== mutationScope) return;
                // Read again before anything else is tried. A stored date does not say who saved it.
                setTerminateFor("");
                invalidateMonthlyAttendanceSummary(date.slice(0, 7));
                await fetchDetail();
                if (scopeRef.current === mutationScope) setMessage(outcome === "outdated" ? error
                    : stored ? (lang === "vi" ? `Không nhận được phản hồi khi lưu. Hiện đang lưu ngày làm việc cuối cùng là ${date}. Vui lòng kiểm tra lại.` : `저장 응답을 받지 못했습니다. 현재 마지막 재직일이 ${date}로 저장되어 있으니 확인해주세요.`)
                    : (lang === "vi" ? "Cần kiểm tra kết quả lưu: không nhận được phản hồi. Vui lòng tải lại và xem ngày nghỉ việc trước khi thử lại." : "저장 결과 확인 필요: 응답을 받지 못했습니다. 다시 시도하기 전에 새로 조회해 퇴사일을 확인해주세요."));
                return;
            }
            setTerminateFor("");
            invalidateMonthlyAttendanceSummary(date.slice(0, 7));
            const done = lang === "vi" ? "Đã xử lý nghỉ việc." : "퇴사 처리했습니다.";
            setSelectedDate(date);
            if (date.slice(0, 7) !== navigationMonth) {
                const [year, month] = date.split("-").map(Number);
                setCurrentMonth(new Date(year, month - 1, 1));
                setMessage(done);
                return;
            }
            const refreshed = await fetchDetail();
            if (scopeRef.current === mutationScope) setMessage(refreshed ? done : savedRefreshWarning);
        } finally {
            savingRef.current = false;
            setIsSaving(false);
        }
    };

    const summary = useMemo(() => {
        const workRecords = records.filter((record) =>
            record.status !== "leave" &&
            (
                ["working", "done", "early_leave"].includes(record.status) ||
                !!record.check_in_at ||
                !!record.check_out_at
            )
        );

        const approvedLeaveRecords = records.filter((record) =>
            record.status === "leave" && record.approval_status === "approved"
        );

        const pendingLeaveRecords = records.filter((record) =>
            record.status === "leave" && record.approval_status === "pending"
        );
        const unauthorizedAbsenceRecords = records.filter((record) => record.status === "unauthorized_absence");

        const lateCount = workRecords.filter((record) =>
            Number(record.late_minutes || 0) > 0
        ).length;

        const earlyLeaveCount = workRecords.filter((record) =>
            record.status === "early_leave" || Number(record.early_leave_minutes || 0) > 0
        ).length;

        const totalWorkMinutes = workRecords.reduce(
            (sum, record) => sum + Number(record.work_minutes || 0),
            0
        );

        return {
            workDays: workRecords.length,
            leaveDays: approvedLeaveRecords.length,
            pendingLeaveCount: pendingLeaveRecords.length,
            lateCount,
            earlyLeaveCount,
            unauthorizedAbsenceCount: unauthorizedAbsenceRecords.length,
            totalWorkMinutes,
        };
    }, [records]);

    // A date before the current employment (rehired) or a broken one marks nothing.
    const terminationDate = isDateKey(user?.termination_date) && !(user?.hire_date && user.termination_date < user.hire_date) ? user.termination_date : null;

    const loadedEmployee = !isLoading && !loadError && loadedScope === scope && user && Number.isSafeInteger(userId) && Number(user.id) === userId ? user : null;
    // One name for the title and the termination window. Until the list says whether the name is shared, the ID goes with it.
    const nameOf = (employee: UserRow) => staffNavigation.names
        ? staffNavigation.names[Number(employee.id)] || employee.name || "-"
        : `${employee.name || "-"} (#${employee.id})`;
    const nameMarked = (employee: UserRow) => !staffNavigation.names || Boolean(staffNavigation.names[Number(employee.id)]);
    const canTerminate = loadedEmployee !== null && !loadedEmployee.termination_date && loadedEmployee.is_active === true && !isAdmin(loadedEmployee);

    return (
        <Container noPaddingTop>
            <div ref={pageRef}
                onTouchStart={(event) => {
                    swipeRef.current = null;
                    if (event.touches.length !== 1 || (event.target as Element).closest(SWIPE_INTERACTIVE_SELECTOR)) return;
                    swipeRef.current = { x: event.touches[0].clientX, y: event.touches[0].clientY };
                }}
                onTouchMove={(event) => {
                    const start = swipeRef.current;
                    if (!start) return;
                    if (event.touches.length !== 1 || Math.abs(event.touches[0].clientY - start.y) > Math.max(24, Math.abs(event.touches[0].clientX - start.x))) swipeRef.current = null;
                }}
                onTouchCancel={() => { swipeRef.current = null; }}
                onTouchEnd={(event) => {
                    const start = swipeRef.current;
                    swipeRef.current = null;
                    if (!start || event.changedTouches.length !== 1) return;
                    const touch = event.changedTouches[0];
                    const direction = getStaffSwipeDirection(touch.clientX - start.x, touch.clientY - start.y, false);
                    if (direction) void navigateStaff(direction);
                }}
            >
            <div style={headerCardStyle}>
                <div style={headerTopRowStyle}>
                    <button type="button" aria-label={lang === "ko" ? "이전 직원" : "Nhân viên trước"} disabled={previousId === null || isLoading || isSaving} onClick={() => void navigateStaff("previous")} style={{ ...calendarMonthButtonStyle, flexShrink: 0, opacity: previousId === null ? 0.35 : 1 }}>‹</button>
                    <div style={headerIdentityStyle}>
                        <EmployeeNameWithLevel name={user ? nameOf(user) : "-"} marked={user !== null && nameMarked(user)} levelInfo={user?.levelInfo} lang={lang} nameStyle={userNameStyle} showDisabledBadge />
                        <div style={userMetaStyle}>
                            {user?.role
                                ? getEmployeeRoleLabel(user.role, lang)
                                : user?.username || "-"}
                        </div>
                    </div>

                    <button type="button" aria-label={lang === "ko" ? "다음 직원" : "Nhân viên tiếp theo"} disabled={nextId === null || isLoading || isSaving} onClick={() => void navigateStaff("next")} style={{ ...calendarMonthButtonStyle, flexShrink: 0, opacity: nextId === null ? 0.35 : 1 }}>›</button>
                    {!isLoading && !loadError && loadedScope === scope && (
                        <div style={totalWorkSummaryStyle}>
                            <span style={totalWorkSummaryLabelStyle}>⏳ {t.summaryTotalWorkTime}</span>
                            <strong style={totalWorkSummaryValueStyle}>
                                {formatMinutes(summary.totalWorkMinutes, c)}
                            </strong>
                        </div>
                    )}
                </div>

                {!isLoading && !loadError && loadedScope === scope && (
                    <div style={statStripStyle}>
                        <StatChip icon="📅" label={t.summaryWorkDays} value={`${summary.workDays}`} />
                        <StatChip icon="🌴" label={t.workLeave} value={`${summary.leaveDays}`} />
                        <StatChip icon="⏰" label={t.workLate} value={`${summary.lateCount}`} />
                        <StatChip icon="🏃" label={t.workEarlyLeave} value={`${summary.earlyLeaveCount}`} />
                        <StatChip icon="⛔" label={t.unauthorizedAbsence} value={`${summary.unauthorizedAbsenceCount}`} />
                    </div>
                )}
                {/* Both ways to change the employment save through the same API and the same checks. */}
                {!isLoading && !loadError && loadedScope === scope && <div style={employmentRowStyle}>
                    <span data-employment style={employmentTextStyle}>{user?.hire_date ? `${lang === "vi" ? "Vào làm" : "입사"} ${user.hire_date}` : ""}
                        {terminationDate ? `${user?.hire_date ? " · " : ""}${lang === "vi" ? "Nghỉ việc" : "퇴사"} ${terminationDate} (${lang === "vi" ? "ngày làm việc cuối cùng" : "마지막 재직일"})` : ""}</span>
                    {/* Only for the employee that was really read, not for whatever the address says. */}
                    {!isSaving && loadedEmployee && <span style={employmentActionsStyle}>
                    {canTerminate && <button type="button" onClick={() => { setTerminateError(""); setTerminateFor(scope); }} style={terminateButtonStyle}>{lang === "vi" ? "Xử lý nghỉ việc" : "퇴사 처리"}</button>}
                    <Link href={`/admin/users?userId=${encodeURIComponent(String(userId))}`} prefetch={false} style={employmentButtonStyle}>{lang === "vi" ? "Quản lý làm việc" : "재직관리"}</Link></span>}
                </div>}
            </div>

            {message && (isLoading || loadError) && <div role="status" style={emptyStyle}>{message}</div>}
            {loadError ? (
                <div role="alert" style={emptyStyle}>
                    <div>{lang === "vi" ? "Không thể tải dữ liệu chấm công." : "근태 기록을 불러오지 못했습니다."}</div>
                    <button type="button" disabled={isLoading || isSaving} onClick={() => void fetchDetail()}>
                        {lang === "vi" ? "Thử lại" : "다시 조회"}
                    </button>
                </div>
            ) : isLoading || loadedScope !== scope ? (
                <LoadingState label={c.loading} variant="page" />
            ) : (
                <>
                    <Calendar
                        disabled={isSaving}
                        calendarDate={currentMonth}
                        setCalendarDate={handleMonthChange}
                        records={records}
                        terminationDate={terminationDate}
                        selectedDate={selectedDate}
                        onSelectDate={(date) => {
                            if (savingRef.current || navigatingRef.current) return;
                            setSelectedDate(date);
                            setMessage("");
                        }}
                    />

                    <fieldset disabled={isSaving} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
                    <RecordDetailPanel
                        key={`${userId}-${selectedDate}-${selectedRecord?.id || "none"}-${selectedRecord?.updated_at || ""}`}
                        selectedDate={selectedDate}
                        record={selectedRecord}
                        workStartTime={user?.work_start_time || null}
                        workEndTime={user?.work_end_time || null}
                        isSaving={isSaving}
                        message={message}
                        onSave={handleSaveRecord}
                        onNormalizeLate={handleNormalizeLate}
                        onResolveEarlyLeave={handleResolveEarlyLeave}
                        onSaveLeave={handleSaveLeave}
                        onCancelLeave={handleCancelLeave}
                        onUnauthorizedAbsence={handleUnauthorizedAbsence}
                        unauthorizedAbsencePenaltyDays={unauthorizedAbsencePenaltyDays}
                        displayNames={staffNavigation.names ?? {}}
                    />
                    </fieldset>

                </>
            )}
            </div>
            {/* Outside the swiped page, so that it stays over the whole screen. */}
            {terminateOpen && user && (canTerminate || isSaving) && (
                <TerminateEmployeeModal
                    key={scope}
                    name={nameOf(user)}
                    nameMarked={nameMarked(user)}
                    hireDate={user.hire_date ?? null}
                    initialDate={selectedDate}
                    today={getVietnamDateKey()}
                    isSaving={isSaving}
                    error={terminateError}
                    lang={lang}
                    onClose={() => { if (!savingRef.current) setTerminateFor(""); }}
                    onConfirm={(date, reason) => void handleTerminate(date, reason)}
                />
            )}
        </Container>
    );
}

function StatChip({ icon, label, value }: { icon: string; label: string; value: string }) {
    return (
        <div style={statChipStyle}>
            <span style={statChipTopRowStyle}>
                <span aria-hidden="true">{icon}</span>
                <span style={statChipValueStyle}>{value}</span>
            </span>
            <span style={statChipLabelStyle}>{label}</span>
        </div>
    );
}

function Calendar({
    disabled,
    calendarDate,
    setCalendarDate,
    records,
    terminationDate,
    selectedDate,
    onSelectDate,
}: {
    disabled: boolean;
    calendarDate: Date;
    setCalendarDate: (date: Date) => void;
    records: AttendanceRecord[];
    /** The last employed day, itself still employed. */
    terminationDate: string | null;
    selectedDate: string;
    onSelectDate: (date: string) => void;
}) {
    const { lang } = useLanguage();
    const c = commonText[lang];
    const t = attendanceText[lang];
    const calendarCells = getCalendarCells(calendarDate);
    const shownMonth = `${calendarDate.getFullYear()}-${String(calendarDate.getMonth() + 1).padStart(2, "0")}`;
    const terminationLabel = lang === "vi" ? "Nghỉ việc" : "퇴사";
    const endedLabel = lang === "vi" ? "Sau nghỉ việc" : "퇴사 후";

    const getDayRecord = (day: number) => {
        const year = calendarDate.getFullYear();
        const month = calendarDate.getMonth() + 1;

        const dateStr = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

        return records.find((r) => r.work_date === dateStr) || null;
    };

    return (
        <div style={cardStyle}>
            <div style={calendarHeaderRow}>
                <div style={calendarTitleWrap}>
                    <button
                        type="button"
                        style={calendarMonthButtonStyle}
                        disabled={disabled}
                        onClick={() =>
                            setCalendarDate(new Date(calendarDate.getFullYear(), calendarDate.getMonth() - 1, 1))
                        }
                    >
                        ‹
                    </button>

                    <div style={calendarTitle}>{formatCalendarTitle(calendarDate, t.monthFormat)}</div>

                    <button
                        type="button"
                        style={calendarMonthButtonStyle}
                        disabled={disabled}
                        onClick={() =>
                            setCalendarDate(new Date(calendarDate.getFullYear(), calendarDate.getMonth() + 1, 1))
                        }
                    >
                        ›
                    </button>
                </div>

                <div style={calendarLegendStyle}>
                    <LegendItem label={t.workNormal} color="#10b981" />
                    <LegendItem label={t.workLate} color="#f59e0b" />
                    <LegendItem label={t.workEarlyLeave} color="#ef4444" />
                    <LegendItem label={t.workLeave} color="#6b7280" />
                    <LegendItem label={t.unauthorizedAbsence} color={ATTENDANCE_STATUS_COLORS.unauthorized_absence} />
                    {terminationDate !== null && terminationDate.slice(0, 7) <= shownMonth && <div style={{ gridColumn: "1 / -1" }}><LegendItem label={endedLabel} color="#d1d5db" /></div>}
                </div>
            </div>

            <div style={calendarWrapStyle}>
                <div style={weekHeaderGridStyle}>
                    {c.calendarWeekdays.map((day) => (
                        <div
                            key={day}
                            style={{
                                ...weekHeaderCellStyle,
                                color:
                                    day === "토" || day === "T7"
                                        ? "#2563eb"
                                        : day === "일" || day === "CN"
                                            ? "#dc2626"
                                            : "#6b7280",
                            }}
                        >
                            {day}
                        </div>
                    ))}
                </div>

                <div style={calendarGrid}>
                    {calendarCells.map((cell, index) => {
                        const displayDay = cell.day;
                        const isMuted = cell.type !== "current";
                        const isToday =
                            cell.type === "current" &&
                            displayDay === new Date().getDate() &&
                            calendarDate.getMonth() === new Date().getMonth() &&
                            calendarDate.getFullYear() === new Date().getFullYear();

                        const isSunday = index % 7 === 0;
                        const isSaturday = index % 7 === 6;

                        const record = cell.type === "current" ? getDayRecord(displayDay) : null;
                        const dateStr =
                            cell.type === "current"
                                ? `${calendarDate.getFullYear()}-${String(calendarDate.getMonth() + 1).padStart(2, "0")}-${String(displayDay).padStart(2, "0")}`
                                : "";
                        const isSelected = selectedDate === dateStr;
                        const isLastDay = dateStr !== "" && dateStr === terminationDate;
                        const isEnded = dateStr !== "" && terminationDate !== null && dateStr > terminationDate;

                        const displayStatus = getAttendanceDisplayStatus(record);

                        return (
                            <button
                                key={`${cell.type}-${displayDay}-${index}`}
                                type="button"
                                disabled={disabled}
                                onClick={() => {
                                    if (!isMuted) onSelectDate(dateStr);
                                }}
                                data-employment-day={isLastDay ? "last" : isEnded ? "ended" : undefined}
                                title={isLastDay ? terminationLabel : isEnded ? endedLabel : undefined}
                                style={calendarCellStyle({
                                    isEnded,
                                    isToday,
                                    isMuted,
                                    isSunday,
                                    isSaturday,
                                    isSelected,
                                })}
                            >
                                <div>{displayDay}</div>
                                {isLastDay && <div style={{ ...calendarTerminationStyle, color: isSelected ? "#ffffff" : "#b91c1c" }}>{terminationLabel}</div>}

                                {!isMuted && record && displayStatus !== "none" && (
                                    <>
                                        <div
                                            style={{
                                                ...calendarDotStyle,
                                                background: ATTENDANCE_STATUS_COLORS[displayStatus],
                                            }}
                                        />

                                        {(record.check_in_at || record.check_out_at) && (
                                            <div style={calendarTimeTextStyle}>
                                                <div>{record.check_in_at ? formatTime(record.check_in_at) : "-"}</div>
                                                <div>{record.check_out_at ? formatTime(record.check_out_at) : "-"}</div>
                                            </div>
                                        )}
                                        {displayStatus === "unauthorized_absence" && (
                                            <div style={calendarTimeTextStyle}>{t.unauthorizedAbsence}</div>
                                        )}

                                        {isLongShiftRecord(record.check_in_at, record.check_out_at) && (
                                            <div style={calendarWarningIconStyle} title={t.longShiftWarning}>
                                                ⚠
                                            </div>
                                        )}

                                        {record.admin_unresolved === true && (
                                            <div style={calendarWarningIconStyle} title={t.unresolvedOpenRecordBadge}>
                                                ⚠
                                            </div>
                                        )}
                                    </>
                                )}

                                {isMuted && <div style={calendarMutedDotStyle}>·</div>}
                            </button>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}

type SaveRecordInput = {
    id?: number;
    note: string;
    checkInDateTime?: string;
    checkOutDateTime?: string;
    clearCheckOut?: boolean;
    isNew?: boolean;
};

function RecordDetailPanel({
    selectedDate,
    record,
    workStartTime,
    workEndTime,
    isSaving,
    message,
    onSave,
    onNormalizeLate,
    onResolveEarlyLeave,
    onSaveLeave,
    onCancelLeave,
    onUnauthorizedAbsence,
    unauthorizedAbsencePenaltyDays,
    displayNames,
}: {
    displayNames: Record<number, string>;
    selectedDate: string;
    record: AttendanceRecord | null;
    workStartTime: string | null;
    workEndTime: string | null;
    isSaving: boolean;
    message: string;
    onSave: (input: SaveRecordInput) => void;
    onNormalizeLate: (recordId: number) => void;
    onResolveEarlyLeave: (recordId: number, selection: EarlyLeaveSelection) => void;
    onSaveLeave: (input: { note: string; isNew?: boolean }) => void;
    onCancelLeave: () => void;
    onUnauthorizedAbsence: (action: "set_unauthorized_absence" | "cancel_unauthorized_absence", reason: string) => void;
    unauthorizedAbsencePenaltyDays: number | null;
}) {
    const { lang } = useLanguage();
    const c = commonText[lang];
    const t = attendanceText[lang];
    const [note, setNote] = useState(record?.note || "");
    const [blankMode, setBlankMode] = useState<"work" | "leave" | "unauthorized_absence">("work");

    const baseWorkDate = record?.work_date || selectedDate;
    // 빈 출근/퇴근 입력의 기본값은 브라우저의 "오늘 날짜"가 아니라
    // 관리자가 보고 있는 근무일(work_date) 기준으로 만든다.
    const defaultCheckOutValue = getOptionalDefaultShiftDateTimeValue(baseWorkDate, workEndTime);

    const baselineCheckInValue = record?.check_in_at
        ? toDateTimeInputValue(record.check_in_at)
        : "";
    const baselineCheckOutValue = record?.check_out_at
        ? toDateTimeInputValue(record.check_out_at)
        : "";

    const [checkInDateTime, setCheckInDateTime] = useState(baselineCheckInValue);
    const [checkOutDateTime, setCheckOutDateTime] = useState(baselineCheckOutValue);

    const canEdit = !!record && record.status !== "leave" && record.status !== "unauthorized_absence";
    const isUnresolved = record?.admin_unresolved === true;
    const isCurrentlyWorking = !!record?.check_in_at && !record?.check_out_at && !isUnresolved;
    const isLongShift = record ? isLongShiftRecord(record.check_in_at, record.check_out_at) : false;

    // Only edited time fields are submitted; memo-only saves preserve persisted decisions.
    const checkInChanged =
        canEdit &&
        (record?.check_in_at
            ? checkInDateTime !== toDateTimeInputValue(record.check_in_at)
            : Boolean(checkInDateTime));
    const checkOutChanged =
        canEdit &&
        (record?.check_out_at
            ? checkOutDateTime !== toDateTimeInputValue(record.check_out_at)
            : Boolean(checkOutDateTime));

    const buildSavePayload = (): SaveRecordInput => ({
        id: record?.id,
        note,
        checkInDateTime: checkInChanged ? checkInDateTime : undefined,
        checkOutDateTime: checkOutChanged ? checkOutDateTime : undefined,
    });

    function getStatusLabel(status?: string | null) {
        if (status === "working") return t.working;
        if (status === "done") return t.workDone;
        if (status === "late") return t.workLate;
        if (status === "early_leave") return t.workEarlyLeave;
        if (status === "leave") return t.workLeave;
        if (status === "unauthorized_absence") return t.unauthorizedAbsence;
        return status || "-";
    }

    return (
        <div style={detailPanelStyle}>
            <div style={detailHeaderStyle}>
                <span>{t.attendanceDetail}</span>
                <span style={detailDateStyle}>{selectedDate}</span>
            </div>

            {!record ? (
                <div style={emptyStateWrapStyle}>
                    <div style={emptyInlineStyle}>{t.noRecordHint}</div>

                    <div style={blankModeToggleRowStyle}>
                        <button
                            type="button"
                            style={blankMode === "work" ? blankModeActiveButtonStyle : blankModeInactiveButtonStyle}
                            onClick={() => setBlankMode("work")}
                        >
                            {t.createRecordTab}
                        </button>
                        <button
                            type="button"
                            style={blankMode === "leave" ? blankModeActiveButtonStyle : blankModeInactiveButtonStyle}
                            onClick={() => setBlankMode("leave")}
                        >
                            {t.createLeaveTab}
                        </button>
                        <button
                            type="button"
                            style={blankMode === "unauthorized_absence" ? blankModeActiveButtonStyle : blankModeInactiveButtonStyle}
                            onClick={() => setBlankMode("unauthorized_absence")}
                        >
                            {t.createUnauthorizedAbsenceTab}
                        </button>
                    </div>

                    {blankMode === "work" ? (
                        <CreateWorkForm
                            selectedDate={selectedDate}
                            workStartTime={workStartTime}
                            workEndTime={workEndTime}
                            isSaving={isSaving}
                            message={message}
                            onCreate={onSave}
                        />
                    ) : blankMode === "leave" ? (
                        <CreateLeaveForm isSaving={isSaving} message={message} onCreate={onSaveLeave} />
                    ) : (
                        <UnauthorizedAbsenceForm
                            isSaving={isSaving}
                            message={message}
                            penaltyDays={unauthorizedAbsencePenaltyDays}
                            onConfirm={(reason) => onUnauthorizedAbsence("set_unauthorized_absence", reason)}
                        />
                    )}
                </div>
            ) : (
                <>
                    <div style={detailGridStyle}>
                        <DetailItem
                            icon="📍"
                            label={c.status}
                            value={
                                isUnresolved
                                    ? t.unresolvedOpenRecordBadge
                                    : isCurrentlyWorking
                                        ? t.working
                                        : getStatusLabel(record.status)
                            }
                        />
                        <DetailItem
                            icon="⏳"
                            label={t.workDurationLabel}
                            value={formatMinutes(Number(record.work_minutes || 0), c)}
                        />
                        <DetailItem icon="🟢" label={t.checkInTimeLabel} value={formatTime(record.check_in_at)} />
                        <DetailItem icon="🔴" label={t.checkOutTimeLabel} value={formatTime(record.check_out_at)} />
                        <DetailItem
                            icon="⏰"
                            label={t.workLate}
                            value={`${Number(record.late_minutes || 0)}${c.minute}`}
                        />
                        <DetailItem
                            icon="🏃"
                            label={t.workEarlyLeave}
                            value={`${Number(record.early_leave_minutes || 0)}${c.minute}`}
                        />
                    </div>

                    {record.early_leave_review && (record.early_leave_review.earlyLeaveReviewRequired || record.early_leave_review.earlyLeaveSelection) && (
                        <div style={earlyLeaveSummaryStyle}>
                            <div>{lang === "vi" ? "TB tan ca hôm đó" : "당일 평균 퇴근시간"}: {formatVietnamTime(record.early_leave_display_context?.peerAverageCheckOutAt)}</div>
                            <div style={{ marginTop: 3 }}>{lang === "vi" ? "Về sớm theo giờ kết ca" : "마감시간 기준 조퇴"}: {record.early_leave_review.rawEarlyLeaveMinutes}{lang === "vi" ? " " : ""}{c.minute}</div>
                            <div>{lang === "vi" ? "Về sớm sau miễn trừ" : "허용시간 적용 조퇴"}: {record.early_leave_review.effectiveEarlyLeaveMinutes}{lang === "vi" ? " " : ""}{c.minute}</div>
                            <div style={earlyLeaveAppliedSummaryStyle}>{lang === "vi" ? "Thời gian về sớm áp dụng" : "적용된 조퇴 판정 시간"}: {record.early_leave_review.earlyLeaveSelection === "use_raw"
                                ? `${record.early_leave_review.rawEarlyLeaveMinutes}${lang === "vi" ? " " : ""}${c.minute}`
                                : record.early_leave_review.earlyLeaveSelection === "use_effective"
                                    ? `${record.early_leave_review.effectiveEarlyLeaveMinutes}${lang === "vi" ? " " : ""}${c.minute}`
                                    : lang === "vi" ? "Chưa xác nhận" : "미확정"}</div>
                            {record.early_leave_review.earlyLeaveReviewRequired ? <div style={actionRowStyle}>
                                <button type="button" style={secondaryActionButtonStyle} disabled={isSaving}
                                    onClick={() => onResolveEarlyLeave(record.id, "use_raw")}>
                                    {t.earlyLeaveUseRaw.replace("{minutes}", String(record.early_leave_review.rawEarlyLeaveMinutes))}
                                </button>
                                <button type="button" style={secondaryActionButtonStyle} disabled={isSaving}
                                    onClick={() => onResolveEarlyLeave(record.id, "use_effective")}>
                                    {t.earlyLeaveUseEffective.replace("{minutes}", String(record.early_leave_review.effectiveEarlyLeaveMinutes))}
                                </button>
                            </div> : null}
                        </div>
                    )}

                    {isLongShift ? (
                        <div style={longShiftWarningStyle}>
                            {t.longShiftWarningWithDuration.replace(
                                "{duration}",
                                formatMinutes(Number(record.work_minutes || 0), c)
                            )}
                        </div>
                    ) : null}

                    <div style={editBlockStyle}>
                        {record.status === "unauthorized_absence" ? (
                            <UnauthorizedAbsenceDetail
                                record={record}
                                isSaving={isSaving}
                                penaltyDays={unauthorizedAbsencePenaltyDays}
                                displayNames={displayNames}
                                onCancel={(reason) => onUnauthorizedAbsence("cancel_unauthorized_absence", reason)}
                            />
                        ) : null}
                        {record.status !== "unauthorized_absence" ? (
                            <label style={fieldStyle}>
                                <span style={fieldLabelStyle}>{t.note}</span>
                                <textarea
                                    value={note}
                                    onChange={(event) => setNote(event.target.value)}
                                    style={textareaStyle}
                                    rows={2}
                                />
                            </label>
                        ) : null}

                        {canEdit ? (
                            <>
                                <label style={fieldStyle}>
                                    <span style={fieldLabelStyle}>{t.checkInDateTimeLabel}</span>
                                    <input
                                        type="datetime-local"
                                        value={checkInDateTime}
                                        onChange={(event) => setCheckInDateTime(event.target.value)}
                                        style={inputStyle}
                                    />
                                    {!workStartTime ? (
                                        <span style={scheduleNoticeStyle}>{t.scheduleCheckInMissingNotice}</span>
                                    ) : null}
                                </label>

                                <label style={fieldStyle}>
                                    <span style={fieldLabelStyle}>{t.checkOutDateTimeLabel}</span>
                                    <input
                                        type="datetime-local"
                                        value={checkOutDateTime}
                                        onChange={(event) => setCheckOutDateTime(event.target.value)}
                                        style={inputStyle}
                                    />
                                    {!workEndTime ? (
                                        <span style={scheduleNoticeStyle}>{t.scheduleCheckOutMissingNotice}</span>
                                    ) : null}
                                    {defaultCheckOutValue && <button type="button" style={secondaryActionButtonStyle} disabled={isSaving}
                                        onClick={() => setCheckOutDateTime(defaultCheckOutValue)}>
                                        {lang === "vi" ? "Áp dụng giờ tan ca dự kiến" : "예정 퇴근시간 적용"}
                                    </button>}
                                </label>
                            </>
                        ) : null}

                        {record.status !== "unauthorized_absence" ? <div style={actionRowStyle}>
                            <button
                                type="button"
                                style={secondaryActionButtonStyle}
                                disabled={isSaving}
                                onClick={() => onSave(buildSavePayload())}
                            >
                                {isSaving ? c.saving : t.saveCorrection}
                            </button>

                            {canEdit && !!record.check_out_at ? (
                                <button
                                    type="button"
                                    style={secondaryActionButtonStyle}
                                    disabled={isSaving}
                                    onClick={() =>
                                        onSave({
                                            ...buildSavePayload(),
                                            clearCheckOut: true,
                                        })
                                    }
                                >
                                    {t.markUnresolved}
                                </button>
                            ) : null}

                            {record.status !== "leave" && Number(record.late_minutes || 0) > 0 ? (
                                <button
                                    type="button"
                                    style={primaryActionButtonStyle}
                                    disabled={isSaving}
                                    onClick={() => onNormalizeLate(record.id)}
                                >
                                    {t.markNormal}
                                </button>
                            ) : null}

                            {record.status === "leave" && record.approval_status === "approved" ? (
                                <button
                                    type="button"
                                    style={secondaryActionButtonStyle}
                                    disabled={isSaving}
                                    onClick={onCancelLeave}
                                >
                                    {t.leaveCancel}
                                </button>
                            ) : null}
                        </div> : null}

                        {message ? <div style={messageStyle}>{message}</div> : null}
                    </div>
                </>
            )}
        </div>
    );
}

function CreateWorkForm({
    selectedDate,
    workStartTime,
    workEndTime,
    isSaving,
    message,
    onCreate,
}: {
    selectedDate: string;
    workStartTime: string | null;
    workEndTime: string | null;
    isSaving: boolean;
    message: string;
    onCreate: (input: SaveRecordInput) => void;
}) {
    const { lang } = useLanguage();
    const c = commonText[lang];
    const t = attendanceText[lang];

    const [checkInDateTime, setCheckInDateTime] = useState(
        getOptionalDefaultShiftDateTimeValue(selectedDate, workStartTime)
    );
    const [checkOutDateTime, setCheckOutDateTime] = useState("");
    const [note, setNote] = useState("");

    return (
        <div style={editBlockStyle}>
            <label style={fieldStyle}>
                <span style={fieldLabelStyle}>{t.checkInDateTimeLabel}</span>
                <input
                    type="datetime-local"
                    value={checkInDateTime}
                    onChange={(event) => setCheckInDateTime(event.target.value)}
                    style={inputStyle}
                />
                {!workStartTime ? (
                    <span style={scheduleNoticeStyle}>{t.scheduleCheckInMissingNotice}</span>
                ) : null}
            </label>

            <label style={fieldStyle}>
                <span style={fieldLabelStyle}>{t.checkOutDateTimeLabel}</span>
                <input
                    type="datetime-local"
                    value={checkOutDateTime}
                    onChange={(event) => setCheckOutDateTime(event.target.value)}
                    style={inputStyle}
                />
                {!workEndTime ? (
                    <span style={scheduleNoticeStyle}>{t.scheduleCheckOutMissingNotice}</span>
                ) : null}
                {workEndTime && <button type="button" style={secondaryActionButtonStyle} disabled={isSaving}
                    onClick={() => setCheckOutDateTime(getOptionalDefaultShiftDateTimeValue(selectedDate, workEndTime))}>
                    {lang === "vi" ? "Áp dụng giờ tan ca dự kiến" : "예정 퇴근시간 적용"}
                </button>}
            </label>

            <label style={fieldStyle}>
                <span style={fieldLabelStyle}>{t.note}</span>
                <textarea
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    style={textareaStyle}
                    rows={2}
                />
            </label>

            <div style={actionRowStyle}>
                <button
                    type="button"
                    style={primaryActionButtonStyle}
                    disabled={isSaving || !checkInDateTime}
                    onClick={() =>
                        onCreate({
                            note,
                            checkInDateTime,
                            checkOutDateTime: checkOutDateTime || undefined,
                            isNew: true,
                        })
                    }
                >
                    {isSaving ? c.saving : t.createRecordSave}
                </button>
            </div>

            {message ? <div style={messageStyle}>{message}</div> : null}
        </div>
    );
}

function CreateLeaveForm({
    isSaving,
    message,
    onCreate,
}: {
    isSaving: boolean;
    message: string;
    onCreate: (input: { note: string; isNew?: boolean }) => void;
}) {
    const { lang } = useLanguage();
    const c = commonText[lang];
    const t = attendanceText[lang];
    const [reason, setReason] = useState("");

    return (
        <div style={editBlockStyle}>
            <label style={fieldStyle}>
                <span style={fieldLabelStyle}>{t.leaveReasonLabel}</span>
                <input
                    type="text"
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    style={inputStyle}
                />
            </label>

            <div style={actionRowStyle}>
                <button
                    type="button"
                    style={primaryActionButtonStyle}
                    disabled={isSaving}
                    onClick={() => onCreate({ note: reason, isNew: true })}
                >
                    {isSaving ? c.saving : t.createLeaveSave}
                </button>
            </div>

            {message ? <div style={messageStyle}>{message}</div> : null}
        </div>
    );
}

function UnauthorizedAbsenceForm({
    isSaving,
    message,
    penaltyDays,
    onConfirm,
}: {
    isSaving: boolean;
    message: string;
    penaltyDays: number | null;
    onConfirm: (reason: string) => void;
}) {
    const { lang } = useLanguage();
    const c = commonText[lang];
    const t = attendanceText[lang];
    const [reason, setReason] = useState("");
    return (
        <div style={editBlockStyle}>
            <strong>{t.unauthorizedAbsenceTitle}</strong>
            <div style={scheduleNoticeStyle}>{t.unauthorizedAbsenceDescription}</div>
            <div style={scheduleNoticeStyle}>
                {penaltyDays === null ? c.loading : t.unauthorizedAbsenceCurrentPolicy.replace("{days}", String(penaltyDays))}
            </div>
            <label style={fieldStyle}>
                <span style={fieldLabelStyle}>{t.unauthorizedAbsenceReasonOptional}</span>
                <textarea value={reason} onChange={(event) => setReason(event.target.value)} style={textareaStyle} rows={3} />
            </label>
            <div style={actionRowStyle}>
                <button type="button" style={primaryActionButtonStyle} disabled={isSaving} onClick={() => onConfirm(reason.trim())}>
                    {isSaving ? c.saving : t.unauthorizedAbsenceConfirm}
                </button>
            </div>
            {message ? <div style={messageStyle}>{message}</div> : null}
        </div>
    );
}

function UnauthorizedAbsenceDetail({
    record,
    isSaving,
    penaltyDays,
    displayNames,
    onCancel,
}: {
    record: AttendanceRecord;
    isSaving: boolean;
    penaltyDays: number | null;
    displayNames: Record<number, string>;
    onCancel: (reason: string) => void;
}) {
    const { lang } = useLanguage();
    const c = commonText[lang];
    const t = attendanceText[lang];
    const [isCancelOpen, setIsCancelOpen] = useState(false);
    const [cancelReason, setCancelReason] = useState("");
    const audit = record.unauthorized_absence_audit;
    const closeCancelModal = () => {
        if (isSaving) return;
        setIsCancelOpen(false);
        setCancelReason("");
    };
    return (
        <div style={unauthorizedAbsenceDetailStyle}>
            <strong>{t.unauthorizedAbsenceTitle}</strong>
            <div>{t.unauthorizedAbsenceCurrentPolicy.replace("{days}", penaltyDays === null ? "-" : String(penaltyDays))}</div>
            <div>{t.unauthorizedAbsenceReason}: {audit?.reason || record.note || "-"}</div>
            <div>{t.unauthorizedAbsenceActor}: {(audit && displayNames[audit.actorUserId]) || audit?.actorName || (audit ? `#${audit.actorUserId}` : "-")}</div>
            <div>{t.unauthorizedAbsenceProcessedAt}: {audit?.createdAt ? new Date(audit.createdAt).toLocaleString(lang === "vi" ? "vi-VN" : "ko-KR", { timeZone: "Asia/Ho_Chi_Minh" }) : "-"}</div>
            <div style={actionRowStyle}>
                <button type="button" style={secondaryActionButtonStyle} disabled={isSaving} onClick={() => setIsCancelOpen(true)}>
                    {t.unauthorizedAbsenceCancel}
                </button>
            </div>
            {isCancelOpen ? (
                <PayrollModal
                    placement="top"
                    title={t.unauthorizedAbsenceCancelConfirm}
                    closeLabel={c.close}
                    onClose={closeCancelModal}
                    footer={(
                        <div style={actionRowStyle}>
                            <button type="button" style={secondaryActionButtonStyle} disabled={isSaving} onClick={closeCancelModal}>
                                {c.close}
                            </button>
                            <button type="button" style={primaryActionButtonStyle} disabled={isSaving} onClick={() => onCancel(cancelReason.trim())}>
                                {isSaving ? c.saving : t.unauthorizedAbsenceCancel}
                            </button>
                        </div>
                    )}
                >
                    <label style={fieldStyle}>
                        <span style={fieldLabelStyle}>{t.unauthorizedAbsenceCancelReasonOptional}</span>
                        <textarea value={cancelReason} onChange={(event) => setCancelReason(event.target.value)} style={textareaStyle} rows={3} />
                    </label>
                </PayrollModal>
            ) : null}
        </div>
    );
}

function DetailItem({
    icon,
    label,
    value,
}: {
    icon?: string;
    label: string;
    value: string;
}) {
    return (
        <div style={detailItemStyle}>
            <span style={detailItemLabelStyle}>
                {icon ? <span aria-hidden="true">{icon} </span> : null}
                {label}
            </span>
            <strong style={detailItemValueStyle}>{value}</strong>
        </div>
    );
}

function LegendItem({ label, color }: { label: string; color: string }) {
    return (
        <div style={legendItemStyle}>
            <span
                style={{
                    ...legendDotStyle,
                    background: color,
                }}
            />
            <span>{label}</span>
        </div>
    );
}

const headerCardStyle: CSSProperties = {
    background: "#ffffff",
    border: "1px solid #e5e7eb",
    borderRadius: 14,
    padding: "10px 12px",
    marginTop: 8,
    marginBottom: 12,
};

const headerTopRowStyle: CSSProperties = {
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
};

const headerIdentityStyle: CSSProperties = {
    minWidth: 0,
    flex: 1,
};

const userNameStyle: CSSProperties = {
    fontSize: 17,
    fontWeight: 900,
    color: "#111827",
    // A long name wraps: cutting it would hide the part that tells same-named employees apart.
    whiteSpace: "normal",
    overflowWrap: "anywhere",
};

const userMetaStyle: CSSProperties = {
    marginTop: 3,
    fontSize: 12,
    color: "#6b7280",
};

const totalWorkSummaryStyle: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-end",
    gap: 2,
    flexShrink: 0,
    textAlign: "right",
};

const totalWorkSummaryLabelStyle: CSSProperties = {
    fontSize: 11,
    fontWeight: 700,
    color: "#6b7280",
    whiteSpace: "nowrap",
};

const totalWorkSummaryValueStyle: CSSProperties = {
    fontSize: 16,
    fontWeight: 900,
    color: "#111827",
    lineHeight: 1.2,
};

const statStripStyle: CSSProperties = {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(60px, 1fr))",
    gap: 6,
    marginTop: 8,
    paddingTop: 8,
    borderTop: "1px dashed #e5e7eb",
};

const statChipStyle: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
    padding: "6px 4px",
    borderRadius: 10,
    background: "#f9fafb",
    border: "1px solid #e5e7eb",
    minWidth: 0,
};

const statChipTopRowStyle: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 3,
    fontSize: 12,
    whiteSpace: "nowrap",
};

const statChipValueStyle: CSSProperties = {
    fontWeight: 900,
    color: "#111827",
};

const statChipLabelStyle: CSSProperties = {
    fontSize: 10,
    color: "#6b7280",
    fontWeight: 700,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    maxWidth: "100%",
};

const cardStyle: CSSProperties = {
    ...ui.card,
    padding: 14,
};

function calendarCellStyle({
    isEnded,
    isToday,
    isMuted,
    isSunday,
    isSaturday,
    isSelected,
}: {
    /** After the last employed day. Records of such a day are still shown. */
    isEnded: boolean;
    isToday: boolean;
    isMuted: boolean;
    isSunday: boolean;
    isSaturday: boolean;
    isSelected: boolean;
}): CSSProperties {
    return {
        minHeight: 48,
        width: "100%",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "flex-start",
        gap: 2,
        paddingTop: 4,
        borderTop: "none",
        borderLeft: "none",
        borderRight: "1px solid #e5e7eb",
        borderBottom: "1px solid #e5e7eb",
        background: isSelected ? "#111827" : isEnded ? "#f3f4f6" : isToday ? "#f8fbff" : "#ffffff",
        color: isMuted
            ? "#9ca3af"
            : isSelected
                ? "#ffffff"
            : isEnded
                ? "#9ca3af"
            : isSunday
                ? "#dc2626"
                : isSaturday
                    ? "#2563eb"
                    : "#111827",
        fontSize: 13,
        fontWeight: isToday ? 800 : 700,
        borderRadius: 0,
        boxSizing: "border-box",
        cursor: isMuted ? "default" : "pointer",
    };
}

const calendarHeaderRow: CSSProperties = {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    marginBottom: 12,
};

const calendarTitleWrap: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
};

const calendarTitle: CSSProperties = {
    fontSize: 13,
    fontWeight: 600,
    color: "#111827",
    whiteSpace: "pre-line",
    lineHeight: 1.2,
};

const calendarMonthButtonStyle: CSSProperties = {
    width: 26,
    height: 26,
    borderRadius: 8,
    border: "1px solid #d1d5db",
    background: "#ffffff",
    color: "#111827",
    fontSize: 18,
    fontWeight: 600,
    lineHeight: 1,
    cursor: "pointer",
};

const calendarLegendStyle: CSSProperties = {
    display: "grid",
    gridTemplateColumns: "repeat(2, max-content)",
    justifyContent: "end",
    columnGap: 8,
    rowGap: 3,
    alignItems: "center",
    paddingInlineEnd: 6,
};

const legendItemStyle: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    fontSize: 11,
    lineHeight: 1.15,
    color: "#4b5563",
    fontWeight: 700,
    whiteSpace: "nowrap",
};

const legendDotStyle: CSSProperties = {
    width: 6,
    height: 6,
    borderRadius: 999,
    flexShrink: 0,
};

const calendarWrapStyle: CSSProperties = {
    border: "1px solid #e5e7eb",
    borderRadius: 16,
    overflow: "hidden",
    background: "#ffffff",
};

const weekHeaderGridStyle: CSSProperties = {
    display: "grid",
    gridTemplateColumns: "repeat(7, 1fr)",
    borderBottom: "1px solid #e5e7eb",
    background: "#f9fafb",
};

const weekHeaderCellStyle: CSSProperties = {
    textAlign: "center",
    fontSize: 13,
    fontWeight: 800,
    padding: "10px 0",
};

const calendarGrid: CSSProperties = {
    display: "grid",
    gridTemplateColumns: "repeat(7, 1fr)",
};

const calendarDotStyle: CSSProperties = {
    width: 7,
    height: 7,
    borderRadius: 999,
};

const calendarMutedDotStyle: CSSProperties = {
    fontSize: 15,
    lineHeight: 1,
    color: "#d1d5db",
    marginTop: 2,
};

const calendarTimeTextStyle: CSSProperties = {
    fontSize: 9,
    lineHeight: 1.1,
    fontWeight: 700,
    color: "#6b7280",
    whiteSpace: "nowrap",
};

const calendarTerminationStyle: CSSProperties = {
    fontSize: 9,
    lineHeight: 1.1,
    fontWeight: 900,
    textAlign: "center",
};

const employmentRowStyle: CSSProperties = {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
    minWidth: 0,
    marginTop: 6,
};

const employmentTextStyle: CSSProperties = {
    flex: "1 1 120px",
    minWidth: 0,
    fontSize: 11,
    color: "#6b7280",
    overflowWrap: "anywhere",
};

const employmentActionsStyle: CSSProperties = {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 8,
    marginLeft: "auto",
};

const employmentButtonStyle: CSSProperties = {
    boxSizing: "border-box",
    minHeight: 44,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "6px 12px",
    border: "1px solid #d1d5db",
    borderRadius: 10,
    background: "#ffffff",
    fontSize: 13,
    fontWeight: 700,
    lineHeight: 1.3,
    color: "#374151",
    textDecoration: "none",
    cursor: "pointer",
};

const terminateButtonStyle: CSSProperties = {
    ...employmentButtonStyle,
    border: "1px solid #dc2626",
    color: "#b91c1c",
};

const calendarWarningIconStyle: CSSProperties = {
    fontSize: 9,
    lineHeight: 1,
    color: "#f59e0b",
    marginTop: 1,
};

const detailPanelStyle: CSSProperties = {
    ...ui.card,
    marginTop: 12,
    padding: 11,
    display: "grid",
    gap: 8,
};

const detailHeaderStyle: CSSProperties = {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    fontSize: 13,
    fontWeight: 900,
    color: "#111827",
};

const detailDateStyle: CSSProperties = {
    fontSize: 12,
    fontWeight: 800,
    color: "#6b7280",
};

const detailGridStyle: CSSProperties = {
    display: "grid",
    gridTemplateColumns: "repeat(3, 1fr)",
    gap: 5,
};

const detailItemStyle: CSSProperties = {
    border: "1px solid #e5e7eb",
    borderRadius: 10,
    padding: "6px 7px",
    background: "#ffffff",
};

const detailItemLabelStyle: CSSProperties = {
    display: "block",
    marginBottom: 2,
    fontSize: 10,
    fontWeight: 800,
    color: "#6b7280",
};

const detailItemValueStyle: CSSProperties = {
    display: "block",
    fontSize: 12,
    fontWeight: 900,
    color: "#111827",
};

const editBlockStyle: CSSProperties = {
    display: "grid",
    gap: 7,
    borderTop: "1px dashed #e5e7eb",
    paddingTop: 8,
};

const fieldStyle: CSSProperties = {
    display: "grid",
    gap: 4,
};

const fieldLabelStyle: CSSProperties = {
    fontSize: 11,
    fontWeight: 900,
    color: "#374151",
};

const scheduleNoticeStyle: CSSProperties = {
    fontSize: 10,
    fontWeight: 700,
    color: "#b45309",
};

const inputStyle: CSSProperties = {
    ...ui.input,
    padding: "7px 8px",
    borderRadius: 8,
    fontSize: 12,
};

const textareaStyle: CSSProperties = {
    ...ui.input,
    minHeight: 54,
    padding: "7px 8px",
    borderRadius: 8,
    fontSize: 12,
    resize: "vertical",
};

const actionRowStyle: CSSProperties = {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 6,
};

const secondaryActionButtonStyle: CSSProperties = {
    width: "auto",
    border: "1px solid #d1d5db",
    background: "#ffffff",
    color: "#374151",
    borderRadius: 999,
    padding: "6px 10px",
    fontSize: 12,
    fontWeight: 900,
    cursor: "pointer",
};

const primaryActionButtonStyle: CSSProperties = {
    ...secondaryActionButtonStyle,
    border: "1px solid #111827",
    background: "#111827",
    color: "#ffffff",
};

const messageStyle: CSSProperties = {
    fontSize: 12,
    fontWeight: 800,
    color: "#111827",
};

const longShiftWarningStyle: CSSProperties = {
    border: "1px solid #f59e0b",
    background: "#fffbeb",
    color: "#92400e",
    borderRadius: 10,
    padding: "7px 10px",
    fontSize: 12,
    fontWeight: 800,
};

const earlyLeaveSummaryStyle: CSSProperties = {
    border: "1px solid #f59e0b",
    background: "#fffbeb",
    color: "#92400e",
    borderRadius: 10,
    padding: "7px 8px",
    fontSize: 11,
    fontWeight: 600,
    lineHeight: 1.5,
    minWidth: 0,
};

const earlyLeaveAppliedSummaryStyle: CSSProperties = {
    marginTop: 3,
    paddingTop: 3,
    borderTop: "1px solid #fde68a",
    fontWeight: 800,
};

const emptyInlineStyle: CSSProperties = {
    border: "1px solid #e5e7eb",
    borderRadius: 10,
    padding: 10,
    fontSize: 12,
    fontWeight: 700,
    lineHeight: 1.5,
    color: "#6b7280",
    background: "#ffffff",
};

const emptyStateWrapStyle: CSSProperties = {
    display: "grid",
    gap: 8,
};

const blankModeToggleRowStyle: CSSProperties = {
    display: "flex",
    flexWrap: "wrap",
    gap: 6,
};

const blankModeButtonBaseStyle: CSSProperties = {
    flex: "1 1 120px",
    textAlign: "center",
    padding: "8px 10px",
    borderRadius: 10,
    fontSize: 12,
    fontWeight: 900,
    cursor: "pointer",
};

const unauthorizedAbsenceDetailStyle: CSSProperties = {
    display: "grid",
    gap: 8,
    padding: 12,
    border: "1px solid #c4b5fd",
    borderRadius: 10,
    background: "#f5f3ff",
    color: "#4c1d95",
    fontSize: 13,
};

const blankModeActiveButtonStyle: CSSProperties = {
    ...blankModeButtonBaseStyle,
    border: "1px solid #111827",
    background: "#111827",
    color: "#ffffff",
};

const blankModeInactiveButtonStyle: CSSProperties = {
    ...blankModeButtonBaseStyle,
    border: "1px solid #d1d5db",
    background: "#ffffff",
    color: "#374151",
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
