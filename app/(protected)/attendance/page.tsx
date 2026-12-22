"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { usePathname } from "next/navigation";
import Container from "@/components/Container";
import SubNav from "@/components/SubNav";
import { ui } from "@/lib/styles/ui";
import { useLanguage } from "@/lib/language-context";
import { commonText, attendanceText } from "@/lib/text";
import { getAttendanceTabs } from "@/lib/navigation/attendance-tabs";
import { getUser } from "@/lib/supabase/auth";
import { ATTENDANCE_STATUS } from "@/lib/attendance/status";
import { getBusinessDate } from "@/lib/common/business-time";
import { attendanceFetch } from "@/lib/auth/client-session";
import EmployeeNameWithLevel from "@/components/employee/EmployeeNameWithLevel";
import PayrollModal from "@/components/payroll/PayrollModal";
import type { EmployeeLevelInfo } from "@/lib/employee-level/types";
import { getEmployeeRoleLabel } from "@/lib/common/roles";
import AttendancePerfectScoreBadge from "@/components/attendance/AttendancePerfectScoreBadge";
import {
  formatSignedVnd,
  formatVnd,
} from "@/lib/payroll/payroll-page-money";
import {
  getAttendanceAdjustmentTotal,
  type AttendancePayrollData,
} from "@/lib/payroll/attendance-self-summary";


function formatNextLevelDate(value: string, lang: "ko" | "vi") {
  const [, month, day] = value.split("-");
  return lang === "vi" ? `${day}/${month}` : `${month}-${day}`;
}

function formatAdjustmentAmount(value: number) {
  if (value > 0) return formatSignedVnd(value, "+");
  if (value < 0) return formatSignedVnd(Math.abs(value), "-");
  return formatVnd(0);
}

function formatCalendarTitle(lang: "ko" | "vi", date: Date) {
  if (lang === "vi") {
    return `Tháng ${date.getMonth() + 1}\n${date.getFullYear()}`;
  }

  const year = String(date.getFullYear()).slice(2);
  return `${year}년 ${date.getMonth() + 1}월`;
}

type AttendanceStatus =
  | "before"
  | (typeof ATTENDANCE_STATUS)[keyof typeof ATTENDANCE_STATUS];

type AttendanceState = {
  status: AttendanceStatus;
  checkInTime: string;
  checkOutTime: string;
  workDuration: string;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  monthSummary: {
    workDays: number;
    totalHours: number;
    totalMinutes: number;
    lateCount: number;
    lateMinutes: number;
    earlyLeaveCount: number;
    earlyLeaveMinutes: number;
    leaveDays: number;
  };
};

type AttendanceRecord = {
  id?: number;
  work_date: string;
  status?: string | null;
  approval_status?: string | null;
  check_in_at?: string | null;
  check_out_at?: string | null;
  work_minutes?: number | string | null;
  late_minutes?: number | string | null;
  early_leave_minutes?: number | string | null;
};

type AttendanceAction = "check_in" | "check_out";
type AttendanceActionPhase =
  | "idle"
  | "locating"
  | "saving"
  | "success"
  | "error";

type AttendanceActionFeedback = {
  action: AttendanceAction | null;
  phase: AttendanceActionPhase;
  message: string;
};

type AttendanceProfile = {
  id: number;
  name: string;
  role: string | null;
  levelInfo: EmployeeLevelInfo;
};

const profileCopy = {
  ko: { nextLevel: "다음 레벨", maximumLevel: "최고 레벨", levelBonus: "레벨 보너스" },
  vi: { nextLevel: "Cấp tiếp theo", maximumLevel: "Cấp cao nhất", levelBonus: "Thưởng cấp" },
} as const;

const payrollSummaryCopy = {
  ko: {
    adjustments: "조정 내역",
    adjustmentTotal: "조정 합계",
    insuranceDeduction: "보험 예상 공제",
    employeePit: "TNCN 예상 공제",
    companyPit: "TNCN 회사 부담",
    pitNotApplicable: "TNCN 미적용",
    pitRequiresReview: "TNCN 미확정(회계 확인 전)",
    insuranceUndetermined: "보험 미확정(회계 확인 전)",
    insuranceConfirmed: "보험 공제(회계 확정)",
    employeePitConfirmed: "TNCN 공제(회계 확정)",
    companyPitConfirmed: "TNCN 회사 부담(회계 확정)",
    incentive: "인센티브",
    penalty: "패널티&가불",
    advance: "가불",
    manualPenalty: "수동 패널티",
    incentiveDetails: "인센티브 내역",
    penaltyDetails: "패널티&가불 내역",
    noIncentives: "등록된 인센티브 내역이 없습니다.",
    noPenalties: "등록된 패널티 내역이 없습니다.",
    total: "합계",
    close: "닫기",
    minute: "분",
    sourceReady: "이번 달 급여 계산 준비 완료",
    sourceBlocked: "이번 달 급여 확인 필요",
    sourceHelp: "표시 금액은 이번 달 근무 기록으로 계산한 예상 급여입니다. 최종 급여는 급여 확정 절차를 거쳐 지급됩니다.",
  },
  vi: {
    adjustments: "Điều chỉnh",
    adjustmentTotal: "Tổng điều chỉnh",
    insuranceDeduction: "BH dự kiến",
    employeePit: "Khấu trừ TNCN dự kiến",
    companyPit: "TNCN công ty chịu",
    pitNotApplicable: "Không áp dụng TNCN",
    pitRequiresReview: "TNCN chưa xác định (chờ kế toán)",
    insuranceUndetermined: "BH chưa xác định (chờ kế toán)",
    insuranceConfirmed: "BH (kế toán đã chốt)",
    employeePitConfirmed: "Khấu trừ TNCN (kế toán đã chốt)",
    companyPitConfirmed: "TNCN công ty chịu (đã chốt)",
    incentive: "Thưởng",
    penalty: "Phạt & Ứng lương",
    advance: "Ứng lương",
    manualPenalty: "Phạt thủ công",
    incentiveDetails: "Chi tiết thưởng",
    penaltyDetails: "Chi tiết phạt & ứng lương",
    noIncentives: "Chưa có khoản thưởng nào được đăng ký.",
    noPenalties: "Chưa có khoản phạt nào được đăng ký.",
    total: "Tổng",
    close: "Đóng",
    minute: "phút",
    sourceReady: "Đã sẵn sàng tính lương tháng này",
    sourceBlocked: "Cần kiểm tra lương tháng này",
    sourceHelp: "Số tiền hiển thị là lương dự kiến được tính từ dữ liệu chấm công tháng này. Lương cuối cùng được chi trả sau khi hoàn tất quy trình chốt lương.",
  },
} as const;

const initialActionFeedback: AttendanceActionFeedback = {
  action: null,
  phase: "idle",
  message: "",
};

const monthlyAttendanceRequests = new Map<
  string,
  Promise<AttendanceRecord[]>
>();

class AttendanceNetworkError extends Error {}

const attendanceActionCopy = {
  ko: {
    locating: "위치 확인 중입니다.",
    savingCheckIn: "출근 정보를 저장하고 있습니다.",
    savingCheckOut: "퇴근 정보를 저장하고 있습니다.",
    refreshing: "근태 현황을 갱신하고 있습니다.",
    refreshFailed: "출퇴근은 저장됐지만 월간 현황 갱신에 실패했습니다.",
    monthLoadFailed: "월간 근태 정보를 불러오지 못했습니다.",
    todayLoadFailed: "오늘 근태를 확인하지 못했습니다. 다시 조회해 주세요.",
    todayLoginRequired: "로그인 정보를 확인할 수 없습니다. 다시 로그인해 주세요.",
    todayRetry: "다시 조회",
    checkInSuccess: "출근 완료",
    checkOutSuccess: "퇴근 완료",
    permissionDenied: "위치 권한이 거부되었습니다. 브라우저 설정에서 위치 권한을 허용해 주세요.",
    positionUnavailable: "현재 위치 정보를 사용할 수 없습니다. 잠시 후 다시 시도해 주세요.",
    positionTimeout: "위치 확인 시간이 초과되었습니다. GPS 상태를 확인하고 다시 시도해 주세요.",
    networkError: "네트워크 연결을 확인한 뒤 다시 시도해 주세요.",
    unexpectedError: "예상하지 못한 오류가 발생했습니다. 다시 시도해 주세요.",
  },
  vi: {
    locating: "Đang kiểm tra vị trí.",
    savingCheckIn: "Đang lưu giờ vào ca.",
    savingCheckOut: "Đang lưu giờ tan ca.",
    refreshing: "Đang cập nhật tình hình chấm công.",
    refreshFailed: "Đã lưu chấm công nhưng không thể cập nhật dữ liệu tháng.",
    monthLoadFailed: "Không thể tải dữ liệu chấm công tháng.",
    todayLoadFailed: "Không thể kiểm tra chấm công hôm nay. Vui lòng thử lại.",
    todayLoginRequired: "Không tìm thấy thông tin đăng nhập. Vui lòng đăng nhập lại.",
    todayRetry: "Tải lại",
    checkInSuccess: "Đã chấm công vào",
    checkOutSuccess: "Đã chấm công ra",
    permissionDenied: "Quyền vị trí đã bị từ chối. Vui lòng cho phép vị trí trong cài đặt trình duyệt.",
    positionUnavailable: "Không thể xác định vị trí hiện tại. Vui lòng thử lại sau.",
    positionTimeout: "Hết thời gian xác định vị trí. Vui lòng kiểm tra GPS và thử lại.",
    networkError: "Vui lòng kiểm tra kết nối mạng và thử lại.",
    unexpectedError: "Đã xảy ra lỗi không mong muốn. Vui lòng thử lại.",
  },
} as const;

const initialAttendanceState: AttendanceState = {
  status: "before",
  checkInTime: "-",
  checkOutTime: "-",
  workDuration: "00:00",
  lateMinutes: 0,
  earlyLeaveMinutes: 0,
  monthSummary: {
    workDays: 0,
    totalHours: 0,
    totalMinutes: 0,
    lateCount: 0,
    lateMinutes: 0,
    earlyLeaveCount: 0,
    earlyLeaveMinutes: 0,
    leaveDays: 0,
  },
};

function formatTimeForDisplay(value: string) {
  return new Date(value).toLocaleTimeString("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatMinutesToHHMM(minutes: number) {
  const h = String(Math.floor(minutes / 60)).padStart(2, "0");
  const m = String(minutes % 60).padStart(2, "0");

  return `${h}:${m}`;
}

function calculateWorkMinutes(startIso: string, endIso: string) {
  const start = new Date(startIso).getTime();
  const end = new Date(endIso).getTime();

  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return 0;
  }

  return Math.floor((end - start) / 1000 / 60);
}


function isApprovedLeave(record?: AttendanceRecord | null) {
  return record?.status === ATTENDANCE_STATUS.LEAVE && record?.approval_status === "approved";
}

function calculateMonthSummary(records: AttendanceRecord[]) {
  const now = new Date();

  const vietnamNow = new Date(
    now.toLocaleString("en-US", { timeZone: "Asia/Ho_Chi_Minh" })
  );

  const totalWorkMinutes = records.reduce((sum, record) => {
    if (!record.check_in_at) return sum;

    // 퇴근 안한 경우 → 현재시간까지 계산
    if (!record.check_out_at) {
      return (
        sum +
        calculateWorkMinutes(record.check_in_at, vietnamNow.toISOString())
      );
    }

    // 정상 퇴근
    return (
      sum +
      calculateWorkMinutes(record.check_in_at, record.check_out_at)
    );
  }, 0);

  const totalLateMinutes = records.reduce(
    (sum, record) => sum + Number(record.late_minutes || 0),
    0
  );

  const totalEarlyLeaveMinutes = records.reduce(
    (sum, record) =>
      record.status === ATTENDANCE_STATUS.EARLY_LEAVE
        ? sum + Number(record.early_leave_minutes || 0)
        : sum,
    0
  );

  return {
    workDays: records.filter((r) => r.check_in_at).length,

    totalHours: Math.floor(totalWorkMinutes / 60),
    totalMinutes: totalWorkMinutes % 60,

    lateCount: records.filter(
      (r) => Number(r.late_minutes || 0) > 0
    ).length,

    lateMinutes: totalLateMinutes,

    earlyLeaveCount: records.filter(
      (r) => r.status === ATTENDANCE_STATUS.EARLY_LEAVE
    ).length,

    earlyLeaveMinutes: totalEarlyLeaveMinutes,

    leaveDays: records.filter((r) => isApprovedLeave(r)).length,
  };
}

const STORE_LAT = 21.170365726028983; // TODO: 매장 위도
const STORE_LNG = 106.05620440469892; // TODO: 매장 경도
const ALLOWED_DISTANCE_M = 100;


function getDistanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
) {
  const earthRadius = 6371000;

  const toRad = (value: number) => (value * Math.PI) / 180;

  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
    Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) *
    Math.sin(dLng / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Math.round(earthRadius * c);
}

function getCurrentPosition(): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      reject(new Error("GPS_NOT_SUPPORTED"));
      return;
    }

    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      timeout: 10000,
      maximumAge: 0,
    });
  });
}

function getMonthRange(date: Date) {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const monthText = String(month).padStart(2, "0");
  const lastDay = new Date(year, month, 0).getDate();

  return {
    monthKey: `${year}-${monthText}`,
    start: `${year}-${monthText}-01`,
    end: `${year}-${monthText}-${String(lastDay).padStart(2, "0")}`,
  };
}

function getGeolocationErrorMessage(
  error: unknown,
  copy: (typeof attendanceActionCopy)["ko"] | (typeof attendanceActionCopy)["vi"]
) {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? Number((error as { code?: unknown }).code)
      : null;

  if (code === 1) return copy.permissionDenied;
  if (code === 2) return copy.positionUnavailable;
  if (code === 3) return copy.positionTimeout;
  return copy.positionUnavailable;
}

function requestMonthlyAttendance(input: {
  userId: string | number;
  date: Date;
  force?: boolean;
}) {
  const { monthKey } = getMonthRange(input.date);
  const requestKey = `${input.userId}:${monthKey}`;

  if (!input.force) {
    const existingRequest = monthlyAttendanceRequests.get(requestKey);
    if (existingRequest) return existingRequest;
  }

  const request: Promise<AttendanceRecord[]> = attendanceFetch(
    `/api/attendance/records?scope=self_month&month=${monthKey}`
  )
    .then(async (res) => {
      const result = await res.json().catch(() => null);
      if (!res.ok || !result?.ok) {
        throw new Error(result?.message || "MONTHLY_ATTENDANCE_REQUEST_FAILED");
      }
      return (result.records || []) as AttendanceRecord[];
    })
    .catch((error) => {
      if (error instanceof TypeError) {
        throw new AttendanceNetworkError(error.message);
      }
      throw error;
    })
    .finally(() => {
      if (monthlyAttendanceRequests.get(requestKey) === request) {
        monthlyAttendanceRequests.delete(requestKey);
      }
    });

  monthlyAttendanceRequests.set(requestKey, request);
  return request;
}


export default function AttendancePage() {
  const { lang } = useLanguage();
  const pathname = usePathname();
  const attendanceTabs = getAttendanceTabs(pathname, lang);

  return (
    <Container noPaddingTop>
      <SubNav tabs={attendanceTabs} />
      <MyAttendance />
    </Container>
  );
}

function MyAttendance() {
  const [isLoadingToday, setIsLoadingToday] = useState(true);
  const [hasLoadedToday, setHasLoadedToday] = useState(false);
  const [todayLoadError, setTodayLoadError] = useState<"login" | "fetch" | null>(null);
  const todayRequestSequenceRef = useRef(0);
  const todayUnavailable = isLoadingToday || !hasLoadedToday || todayLoadError !== null;
  const { lang } = useLanguage();
  const c = commonText[lang];
  const t = attendanceText[lang];
  const actionCopy = attendanceActionCopy[lang];
  const [actionFeedback, setActionFeedback] =
    useState<AttendanceActionFeedback>(initialActionFeedback);
  const [calendarDate, setCalendarDate] = useState(new Date());
  const [monthRecords, setMonthRecords] = useState<AttendanceRecord[]>([]);
  const [isRefreshingMonth, setIsRefreshingMonth] = useState(false);
  const [monthFeedback, setMonthFeedback] = useState("");
  const actionInFlightRef = useRef(false);
  const monthRequestSequenceRef = useRef(0);
  const isMountedRef = useRef(true);
  const calendarDateRef = useRef(calendarDate);
  calendarDateRef.current = calendarDate;
  const isSubmittingAttendance =
    actionFeedback.phase === "locating" || actionFeedback.phase === "saving";

  const [attendance, setAttendance] =
    useState<AttendanceState>(initialAttendanceState);
  const [hasPendingLeaveToday, setHasPendingLeaveToday] = useState(false);
  const [profile, setProfile] = useState<AttendanceProfile | null>(null);
  const [payrollData, setPayrollData] = useState<AttendancePayrollData | null>(null);
  const [payrollDetailKind, setPayrollDetailKind] =
    useState<"incentive" | "penalty" | null>(null);
  const payrollRequestSequenceRef = useRef(0);

  useEffect(() => {
    let active = true;
    attendanceFetch("/api/attendance/profile")
      .then(async (response) => {
        const result = await response.json().catch(() => null);
        if (active && response.ok && result?.ok) {
          setProfile(result.employee as AttendanceProfile);
        }
      })
      .catch((error) => console.error("attendance profile error:", error));
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const fetchTodayAttendance = async () => {
    const requestSequence = ++todayRequestSequenceRef.current;
    setIsLoadingToday(true);
    setTodayLoadError(null);

    try {
      const user = getUser();
      if (!user?.id) {
        setTodayLoadError("login");
        return;
      }

      const workDate = getBusinessDate();

      const res = await attendanceFetch(
        `/api/attendance/records?scope=self_day&work_date=${workDate}`
      );

      const result = await res.json().catch(() => null);
      if (!isMountedRef.current || requestSequence !== todayRequestSequenceRef.current) return;

      if (res.status === 401) {
        setTodayLoadError("login");
        return;
      }
      if (!res.ok || !result?.ok || !Array.isArray(result.records)) {
        throw new Error("TODAY_ATTENDANCE_LOAD_FAILED");
      }

      setHasLoadedToday(true);
      const data = result.records?.[0] || null;

      if (!data) {
        setAttendance((prev) => ({
          ...initialAttendanceState,
          monthSummary: prev.monthSummary,
        }));
        setHasPendingLeaveToday(false);
        return;
      }

      if (data.status === ATTENDANCE_STATUS.LEAVE && !isApprovedLeave(data)) {
        setAttendance((prev) => ({
          ...initialAttendanceState,
          monthSummary: prev.monthSummary,
        }));
        setHasPendingLeaveToday(true);
        return;
      }

      setHasPendingLeaveToday(false);
      setAttendance((prev) => ({
        ...prev,
        status: data.status || "before",
        checkInTime: data.check_in_at ? formatTimeForDisplay(data.check_in_at) : "-",
        checkOutTime: data.check_out_at ? formatTimeForDisplay(data.check_out_at) : "-",
        workDuration: formatMinutesToHHMM(data.work_minutes || 0),
        lateMinutes: data.late_minutes || 0,
        earlyLeaveMinutes: data.early_leave_minutes || 0,
      }));
    } catch {
      if (isMountedRef.current && requestSequence === todayRequestSequenceRef.current) {
        setTodayLoadError("fetch");
      }
    } finally {
      if (isMountedRef.current && requestSequence === todayRequestSequenceRef.current) {
        setIsLoadingToday(false);
      }
    }
  };

  useEffect(() => {
    void fetchTodayAttendance();
  }, []);

  useEffect(() => {
    if (actionFeedback.phase !== "success") return;
    const timer = window.setTimeout(() => {
      setActionFeedback((current) =>
        current.phase === "success" ? initialActionFeedback : current
      );
    }, 5000);

    return () => window.clearTimeout(timer);
  }, [actionFeedback.phase]);

  const loadMonthAttendance = useCallback(
    async (options?: {
      date?: Date;
      force?: boolean;
      afterAttendanceSave?: boolean;
    }) => {
      const user = getUser();
      if (!user?.id) return;
      const requestDate = options?.date ?? calendarDateRef.current;

      const requestSequence = ++monthRequestSequenceRef.current;
      setIsRefreshingMonth(true);
      setMonthFeedback("");

      try {
        const records = await requestMonthlyAttendance({
          userId: user.id,
          date: requestDate,
          force: options?.force,
        });

        if (
          !isMountedRef.current ||
          requestSequence !== monthRequestSequenceRef.current
        ) {
          return;
        }

        setMonthRecords(records);
        setAttendance((prev) => ({
          ...prev,
          monthSummary: calculateMonthSummary(records),
        }));
      } catch (error) {
        if (
          !isMountedRef.current ||
          requestSequence !== monthRequestSequenceRef.current
        ) {
          return;
        }

        console.error("fetch monthly attendance error:", error);
        setMonthFeedback(
          options?.afterAttendanceSave
            ? actionCopy.refreshFailed
            : actionCopy.monthLoadFailed
        );
      } finally {
        if (
          isMountedRef.current &&
          requestSequence === monthRequestSequenceRef.current
        ) {
          setIsRefreshingMonth(false);
        }
      }
    },
    [actionCopy.monthLoadFailed, actionCopy.refreshFailed]
  );

  useEffect(() => {
    void loadMonthAttendance({ date: calendarDate });
  }, [calendarDate, loadMonthAttendance]);

  useEffect(() => {
    let active = true;
    const requestSequence = ++payrollRequestSequenceRef.current;
    const { monthKey } = getMonthRange(calendarDate);
    setPayrollData(null);

    attendanceFetch(`/api/attendance/payroll-summary?month=${monthKey}`)
      .then(async (response) => {
        const result = await response.json().catch(() => null);
        if (
          active &&
          requestSequence === payrollRequestSequenceRef.current &&
          response.ok &&
          result?.ok
        ) {
          setPayrollData(
            result.summary
              ? {
                  perfectAttendanceCurrent:
                    result.perfectAttendanceCurrent === true,
                  attendanceBonusEligible:
                    result.attendanceBonusEligible === true,
                  summary: result.summary,
                  incentives: Array.isArray(result.incentives) ? result.incentives : [],
                  penalties: Array.isArray(result.penalties) ? result.penalties : [],
                  advances: Array.isArray(result.advances) ? result.advances : [],
                  sourceReadiness: result.sourceReadiness ?? { readyForAccounting: false, blockingCodes: [] },
                } as AttendancePayrollData
              : null,
          );
        }
      })
      .catch((error) =>
        console.error("attendance payroll summary error:", error),
      );

    return () => {
      active = false;
    };
  }, [calendarDate]);

  const handleCheckIn = async () => {
    if (actionInFlightRef.current || isSubmittingAttendance) return;
    if (todayUnavailable) return;
    if (attendance.status !== "before") return;
    if (attendance.checkInTime !== "-") return;
    if (hasPendingLeaveToday) return;

    const user = getUser();

    if (!user?.id) {
      setActionFeedback({ action: "check_in", phase: "error", message: c.noData });
      return;
    }

    actionInFlightRef.current = true;
    setActionFeedback({
      action: "check_in",
      phase: "locating",
      message: actionCopy.locating,
    });

    try {
      let position: GeolocationPosition;
      try {
        position = await getCurrentPosition();
      } catch (error) {
        setActionFeedback({
          action: "check_in",
          phase: "error",
          message: getGeolocationErrorMessage(error, actionCopy),
        });
        return;
      }

      const latitude = position.coords.latitude;
      const longitude = position.coords.longitude;

      const distanceM = getDistanceMeters(latitude, longitude, STORE_LAT, STORE_LNG);
      const isLocationValid = distanceM <= ALLOWED_DISTANCE_M;

      if (!isLocationValid) {
        setActionFeedback({
          action: "check_in",
          phase: "error",
          message: t.checkInOutOfRange.replace("{distance}", String(distanceM)),
        });
        return;
      }

      setActionFeedback({
        action: "check_in",
        phase: "saving",
        message: actionCopy.savingCheckIn,
      });

      let res: Response;
      try {
        res = await attendanceFetch("/api/attendance/check-in", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            language: lang,
            latitude,
            longitude,
            distance_m: distanceM,
            is_location_valid: isLocationValid,
          }),
        });
      } catch {
        throw new AttendanceNetworkError(actionCopy.networkError);
      }

      const result = await res.json().catch(() => null);

      if (!result) throw new Error("INVALID_CHECK_IN_RESPONSE");
      if (!res.ok || !result?.ok) {
        setActionFeedback({
          action: "check_in",
          phase: "error",
          message: result?.message || t.checkInFail,
        });
        return;
      }

      const data = result.record;
      const checkInTime = data.check_in_at
        ? formatTimeForDisplay(data.check_in_at)
        : "-";

      setAttendance((prev) => ({
        ...prev,
        status: data.status || ATTENDANCE_STATUS.WORKING,
        checkInTime,
        checkOutTime: "-",
        workDuration: "00:00",
        lateMinutes: data.late_minutes || 0,
        earlyLeaveMinutes: data.early_leave_minutes || 0,
      }));
      setActionFeedback({
        action: "check_in",
        phase: "success",
        message: `${actionCopy.checkInSuccess} · ${checkInTime}`,
      });
      void loadMonthAttendance({ force: true, afterAttendanceSave: true });
    } catch (error) {
      console.error(error);
      setActionFeedback({
        action: "check_in",
        phase: "error",
        message:
          error instanceof AttendanceNetworkError
            ? actionCopy.networkError
            : actionCopy.unexpectedError,
      });
    } finally {
      actionInFlightRef.current = false;
    }
  };

  const handleCheckOutClick = () => {
    if (todayUnavailable) return;
    if (attendance.checkInTime === "-" || attendance.checkOutTime !== "-") return;
    void handleConfirmCheckOut();
  };

  const handleConfirmCheckOut = async () => {
    if (actionInFlightRef.current || isSubmittingAttendance) return;
    if (todayUnavailable) return;

    const user = getUser();

    if (!user?.id) {
      setActionFeedback({ action: "check_out", phase: "error", message: c.noData });
      return;
    }

    actionInFlightRef.current = true;
    setActionFeedback({
      action: "check_out",
      phase: "locating",
      message: actionCopy.locating,
    });

    try {
      let position: GeolocationPosition;
      try {
        position = await getCurrentPosition();
      } catch (error) {
        setActionFeedback({
          action: "check_out",
          phase: "error",
          message: getGeolocationErrorMessage(error, actionCopy),
        });
        return;
      }

      const latitude = position.coords.latitude;
      const longitude = position.coords.longitude;

      const distanceM = getDistanceMeters(latitude, longitude, STORE_LAT, STORE_LNG);
      const isLocationValid = distanceM <= ALLOWED_DISTANCE_M;

      if (!isLocationValid) {
        setActionFeedback({
          action: "check_out",
          phase: "error",
          message: t.checkOutOutOfRange.replace("{distance}", String(distanceM)),
        });
        return;
      }

      setActionFeedback({
        action: "check_out",
        phase: "saving",
        message: actionCopy.savingCheckOut,
      });

      let res: Response;
      try {
        res = await attendanceFetch("/api/attendance/check-out", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            language: lang,
            latitude,
            longitude,
            distance_m: distanceM,
            is_location_valid: isLocationValid,
          }),
        });
      } catch {
        throw new AttendanceNetworkError(actionCopy.networkError);
      }

      const result = await res.json().catch(() => null);

      if (!result) throw new Error("INVALID_CHECK_OUT_RESPONSE");
      if (!res.ok || !result?.ok) {
        setActionFeedback({
          action: "check_out",
          phase: "error",
          message: result?.message || t.checkOutFail,
        });
        return;
      }

      const data = result.record;
      const checkOutTime = data.check_out_at
        ? formatTimeForDisplay(data.check_out_at)
        : "-";

      setAttendance((prev) => ({
        ...prev,
        status: data.status || ATTENDANCE_STATUS.DONE,
        checkOutTime,
        workDuration: formatMinutesToHHMM(data.work_minutes || 0),
        lateMinutes: data.late_minutes || prev.lateMinutes,
        earlyLeaveMinutes: data.early_leave_minutes || 0,
      }));
      setActionFeedback({
        action: "check_out",
        phase: "success",
        message: `${actionCopy.checkOutSuccess} · ${checkOutTime}`,
      });
      void loadMonthAttendance({ force: true, afterAttendanceSave: true });
    } catch (error) {
      console.error(error);
      setActionFeedback({
        action: "check_out",
        phase: "error",
        message:
          error instanceof AttendanceNetworkError
            ? actionCopy.networkError
            : actionCopy.unexpectedError,
      });
    } finally {
      actionInFlightRef.current = false;
    }
  };

  const isEarlyLeave = attendance.status === ATTENDANCE_STATUS.EARLY_LEAVE;
  const isCurrentlyWorking =
    attendance.status !== ATTENDANCE_STATUS.LEAVE &&
    attendance.checkInTime !== "-" &&
    attendance.checkOutTime === "-";

  const checkInDisabled =
    todayUnavailable ||
    isSubmittingAttendance ||
    attendance.status !== "before" ||
    attendance.checkInTime !== "-" ||
    hasPendingLeaveToday;

  const checkOutDisabled =
    todayUnavailable ||
    isSubmittingAttendance ||
    !isCurrentlyWorking;

  const lateDisplayText = !hasLoadedToday ? "-" :
    attendance.lateMinutes > 0
      ? t.lateText.replace("{minutes}", String(attendance.lateMinutes))
      : t.workNormal;

  const lateDisplayColor = !hasLoadedToday ? "#6b7280" : attendance.lateMinutes > 0 ? "#f59e0b" : "#10b981";
  const p = profileCopy[lang];
  const ps = payrollSummaryCopy[lang];
  const payrollSummary = payrollData?.summary ?? null;
  const adjustmentTotal = payrollSummary
    ? getAttendanceAdjustmentTotal(payrollSummary)
    : null;
  const nextLevelText = profile?.levelInfo.nextLevelDate
    ? formatNextLevelDate(profile.levelInfo.nextLevelDate, lang)
    : profile?.levelInfo.level === 7
      ? p.maximumLevel
      : "-";

  return (
    <div style={sectionStyle}>
      <div style={cardStyle}>
        <div style={todayHeaderRow}>
          <div style={profileIdentityStyle}>
            <EmployeeNameWithLevel
              name={profile?.name || "-"}
              levelInfo={profile?.levelInfo}
              lang={lang}
              nameStyle={profileNameStyle}
            />
            <AttendancePerfectScoreBadge
              eligible={payrollData?.attendanceBonusEligible === true}
              show={profile !== null && payrollData?.perfectAttendanceCurrent === true}
              vi={lang === "vi"}
            />
            <div style={profileRoleStyle}>
              {profile?.role ? getEmployeeRoleLabel(profile.role, lang) : "-"}
            </div>
          </div>

          {profile?.levelInfo.eligible === true ? (
            <div style={profileSummaryStyle}>
              <div style={nextLevelStyle}>⏳ {p.nextLevel} · {nextLevelText}</div>
              <strong style={levelBonusValueStyle}>
                {formatSignedVnd(profile.levelInfo.cumulativeRaiseAmount, "+")}
              </strong>
              <span style={levelBonusLabelStyle}>{p.levelBonus}</span>
            </div>
          ) : null}
        </div>

        {todayLoadError ? (
          <div role="alert" style={{ ...monthFeedbackStyle, marginBottom: 10 }}>
            <span>{todayLoadError === "login" ? actionCopy.todayLoginRequired : actionCopy.todayLoadFailed}</span>{" "}
            <button type="button" disabled={isLoadingToday} onClick={() => void fetchTodayAttendance()} style={ui.subButton}>
              {actionCopy.todayRetry}
            </button>
          </div>
        ) : null}
        <div style={todayStatusPanel}>
          <TodayInfoBlock label={t.checkInTimeLabel}>
            {attendance.checkInTime}
          </TodayInfoBlock>

          <div style={todayStatusDivider} />

          <TodayInfoBlock label={t.checkOutTimeLabel}>
            {attendance.checkOutTime}
          </TodayInfoBlock>

          <div style={todayStatusDivider} />

          <TodayInfoBlock label={t.workLate}>
            <span style={{ color: lateDisplayColor }}>{lateDisplayText}</span>
          </TodayInfoBlock>

          <div style={todayStatusDivider} />

          <TodayInfoBlock
            label={t.workDurationLabel}
            subValue={
              isEarlyLeave
                ? t.earlyLeaveText.replace("{minutes}", String(attendance.earlyLeaveMinutes))
                : undefined
            }
            subColor="#ef4444"
          >
            {hasLoadedToday ? attendance.workDuration : "-"}
          </TodayInfoBlock>
        </div>

        <div style={actionGrid}>
          <button
            type="button"
            style={{
              ...checkInButtonStyle,
              opacity: checkInDisabled ? 0.45 : 1,
              cursor: checkInDisabled ? "not-allowed" : "pointer",
            }}
            onClick={handleCheckIn}
            disabled={checkInDisabled}
          >
            <span style={actionButtonIcon}>↪</span>
            <span style={actionButtonTitle}>
              {isLoadingToday
                ? c.loading
                : actionFeedback.action === "check_in" &&
                    actionFeedback.phase === "locating"
                  ? actionCopy.locating
                  : actionFeedback.action === "check_in" &&
                      actionFeedback.phase === "saving"
                    ? actionCopy.savingCheckIn
                    : t.checkInButton}
            </span>
          </button>

          <button
            type="button"
            style={{
              ...checkOutButtonStyle,
              opacity: checkOutDisabled ? 0.45 : 1,
              cursor: checkOutDisabled ? "not-allowed" : "pointer",
            }}
            onClick={handleCheckOutClick}
            disabled={checkOutDisabled}
          >
            <span style={actionButtonIconDark}>↩</span>
            <span style={actionButtonTitleDark}>
              {isLoadingToday
                ? c.loading
                : actionFeedback.action === "check_out" &&
                    actionFeedback.phase === "locating"
                  ? actionCopy.locating
                  : actionFeedback.action === "check_out" &&
                      actionFeedback.phase === "saving"
                    ? actionCopy.savingCheckOut
                    : t.checkOutButton}
            </span>
          </button>
        </div>

        {actionFeedback.message ? (
          <div
            role={actionFeedback.phase === "error" ? "alert" : "status"}
            aria-live="polite"
            style={actionFeedbackStyle(actionFeedback.phase)}
          >
            {actionFeedback.message}
          </div>
        ) : null}

        {isRefreshingMonth ? (
          <div role="status" aria-live="polite" style={refreshFeedbackStyle}>
            {actionCopy.refreshing}
          </div>
        ) : null}

        {monthFeedback ? (
          <div role="alert" style={monthFeedbackStyle}>
            {monthFeedback}
          </div>
        ) : null}
      </div>

      <Calendar
        calendarDate={calendarDate}
        monthRecords={monthRecords}
        onMonthChange={setCalendarDate}
      />

      <div style={cardStyle}>
        {payrollData ? <div style={payrollData.sourceReadiness.readyForAccounting?payrollSourceReadyStyle:payrollSourceBlockedStyle} role="status">
          <strong>{payrollData.sourceReadiness.readyForAccounting?ps.sourceReady:ps.sourceBlocked}</strong>
          <small>{ps.sourceHelp}</small>
        </div> : null}
        <div style={payrollSummaryHeaderStyle}>
          <div style={adjustmentGroupStyle}>
            <span style={adjustmentGroupLabelStyle}>{ps.adjustments}</span>
            <div style={adjustmentButtonStackStyle}>
              <button
                type="button"
                style={{
                  ...incentiveButtonStyle,
                  opacity: payrollData ? 1 : 0.55,
                  cursor: payrollData ? "pointer" : "not-allowed",
                }}
                onClick={() => setPayrollDetailKind("incentive")}
                disabled={!payrollData}
              >
                <span>{ps.incentive}</span>
                <strong>
                  {payrollSummary
                    ? formatSignedVnd(payrollSummary.incentiveAmount, "+")
                    : "-"}
                </strong>
              </button>
              <button
                type="button"
                style={{
                  ...penaltyButtonStyle,
                  opacity: payrollData ? 1 : 0.55,
                  cursor: payrollData ? "pointer" : "not-allowed",
                }}
                onClick={() => setPayrollDetailKind("penalty")}
                disabled={!payrollData}
              >
                <span>{ps.penalty}</span>
                <strong>
                  {payrollSummary
                    ? formatSignedVnd(payrollSummary.penaltyAmount + payrollSummary.advanceAmount, "-")
                    : "-"}
                </strong>
              </button>
            </div>
          </div>

          <div style={adjustmentResultStyle}>
            <span style={adjustmentResultLabelStyle}>{ps.adjustmentTotal}</span>
            <strong
              style={{
                ...adjustmentResultValueStyle,
                color:
                  adjustmentTotal === null || adjustmentTotal === 0
                    ? "#111827"
                    : adjustmentTotal > 0
                      ? "#15803d"
                      : "#dc2626",
              }}
            >
              {adjustmentTotal === null ? "-" : formatAdjustmentAmount(adjustmentTotal)}
            </strong>
            {payrollSummary &&
            (payrollSummary.employeeInsuranceDeductionAmount > 0 || payrollSummary.accountingStatus === "confirmed") ? (
              <div style={insuranceDeductionStyle}>
                <span style={insuranceDeductionLabelStyle}>{payrollSummary.accountingStatus === "confirmed" ? ps.insuranceConfirmed : ps.insuranceDeduction}</span>
                <strong style={insuranceDeductionValueStyle}>
                  {formatSignedVnd(
                    payrollSummary.employeeInsuranceDeductionAmount,
                    "-",
                  )}
                </strong>
              </div>
            ) : payrollSummary?.insuranceUndetermined ? (
              <div style={insuranceDeductionStyle}><span style={insuranceDeductionLabelStyle}>{ps.insuranceUndetermined}</span><strong style={insuranceDeductionValueStyle}>—</strong></div>
            ) : null}
            {payrollSummary?.accountingStatus === "confirmed" ? (<>
              <div style={insuranceDeductionStyle}><span style={insuranceDeductionLabelStyle}>{ps.employeePitConfirmed}</span><strong style={insuranceDeductionValueStyle}>{formatSignedVnd(payrollSummary.employeePitDeductionAmount, "-")}</strong></div>
              {payrollSummary.companyPitAmount > 0 ? <div style={insuranceDeductionStyle}><span style={insuranceDeductionLabelStyle}>{ps.companyPitConfirmed}</span><strong style={insuranceDeductionValueStyle}>{formatSignedVnd(payrollSummary.companyPitAmount, "+")}</strong></div> : null}
            </>) : payrollSummary?.taxStatus === "requires_review" ? (
              <div style={insuranceDeductionStyle}><span style={insuranceDeductionLabelStyle}>{ps.pitRequiresReview}</span><strong style={insuranceDeductionValueStyle}>—</strong></div>
            ) : payrollSummary?.taxMode === "not_applicable" ? (
              <div style={insuranceDeductionStyle}><span style={insuranceDeductionLabelStyle}>{ps.pitNotApplicable}</span><strong style={insuranceDeductionValueStyle}>0₫</strong></div>
            ) : payrollSummary && payrollSummary.taxBurdenMode === "company_bears" ? (
              <div style={insuranceDeductionStyle}><span style={insuranceDeductionLabelStyle}>{ps.companyPit}</span><strong style={insuranceDeductionValueStyle}>{formatSignedVnd(payrollSummary.companyPitAmount, "+")}</strong></div>
            ) : payrollSummary ? (
              <div style={insuranceDeductionStyle}><span style={insuranceDeductionLabelStyle}>{ps.employeePit}</span><strong style={insuranceDeductionValueStyle}>{formatSignedVnd(payrollSummary.employeePitDeductionAmount, "-")}</strong></div>
            ) : null}
          </div>
        </div>

        <div style={attendanceSummaryGridStyle}>
          <AttendanceSummaryItem icon="📅" value={attendance.monthSummary.workDays} label={t.summaryWorkDays} />
          <AttendanceSummaryItem icon="🌴" value={attendance.monthSummary.leaveDays} label={t.workLeave} />
          <AttendanceSummaryItem icon="⏰" value={attendance.monthSummary.lateCount} label={t.workLate} />
          <AttendanceSummaryItem icon="🏃" value={attendance.monthSummary.earlyLeaveCount} label={t.workEarlyLeave} />
        </div>
      </div>

      {payrollDetailKind ? (
        <PayrollDetailModal
          kind={payrollDetailKind}
          month={getMonthRange(calendarDate).monthKey}
          data={payrollData}
          lang={lang}
          onClose={() => setPayrollDetailKind(null)}
        />
      ) : null}

    </div>
  );
}

function TodayInfoBlock({
  label,
  children,
  subValue,
  subColor,
}: {
  label: string;
  children: ReactNode;
  subValue?: string;
  subColor?: string;
}) {
  return (
    <div style={todayInfoBlock}>
      <div style={todayInfoLabel}>{label}</div>
      <div style={todayInfoValue}>{children}</div>
      {subValue ? (
        <div
          style={{
            ...todayInfoSubValue,
            color: subColor || "#6b7280",
          }}
        >
          {subValue}
        </div>
      ) : null}
    </div>
  );
}

function AttendanceSummaryItem({
  icon,
  value,
  label,
}: {
  icon: string;
  value: number;
  label: string;
}) {
  return (
    <div style={attendanceSummaryItemStyle}>
      <span style={attendanceSummaryTopRowStyle}>
        <span aria-hidden="true">{icon}</span>
        <strong style={attendanceSummaryValueStyle}>{value}</strong>
      </span>
      <span style={attendanceSummaryLabelStyle}>{label}</span>
    </div>
  );
}

function PayrollDetailModal({
  kind,
  month,
  data,
  lang,
  onClose,
}: {
  kind: "incentive" | "penalty";
  month: string;
  data: AttendancePayrollData | null;
  lang: "ko" | "vi";
  onClose: () => void;
}) {
  const text = payrollSummaryCopy[lang];
  const [year, monthNumber] = month.split("-");
  const monthLabel =
    lang === "vi" ? `Tháng ${Number(monthNumber)}/${year}` : `${year}년 ${Number(monthNumber)}월`;
  const items = kind === "incentive"
    ? data?.incentives ?? []
    : [...(data?.penalties ?? []), ...(data?.advances ?? [])]
      .sort((left, right) => left.businessDate.localeCompare(right.businessDate));
  const total =
    kind === "incentive"
      ? data?.summary.incentiveAmount ?? 0
      : (data?.summary.penaltyAmount ?? 0) + (data?.summary.advanceAmount ?? 0);

  return (
    <PayrollModal
      placement="top"
      title={kind === "incentive" ? text.incentiveDetails : text.penaltyDetails}
      closeLabel={text.close}
      onClose={onClose}
      footer={
        <button type="button" style={modalCloseButtonStyle} onClick={onClose}>
          {text.close}
        </button>
      }
    >
      <div style={modalMonthStyle}>{monthLabel}</div>
      {items.length === 0 ? (
        <div style={modalEmptyStyle}>
          {kind === "incentive" ? text.noIncentives : text.noPenalties}
        </div>
      ) : (
        <div style={modalListStyle}>
          {items.map((item, index) => {
            const isAutomatic = "sourceType" in item && item.sourceType === "automatic";
            const automaticLabel =
              "sourceType" in item
                ? item.category === "attendance_bonus"
                  ? lang === "vi" ? "Thưởng chuyên cần" : "💯 개근 보너스"
                : item.category === "late"
                  ? lang === "vi" ? "Phạt đi muộn" : "지각 패널티"
                  : item.category === "early_leave"
                    ? lang === "vi" ? "Phạt về sớm" : "조퇴 패널티"
                    : lang === "vi" ? "Phạt nghỉ không phép" : "무단결근 패널티"
                : "";
            const title = kind === "incentive"
              ? isAutomatic ? automaticLabel : item.category
              : item.category === "advance"
                ? text.advance
                : isAutomatic ? automaticLabel : text.manualPenalty;
            const detailParts = [
              isAutomatic && "minutes" in item && item.minutes
                ? `${item.minutes}${text.minute}`
                : item.reason,
              item.note,
            ].filter(Boolean);

            return (
              <article
                key={`${item.businessDate}:${item.category}:${index}`}
                style={modalItemStyle}
              >
                <div style={modalItemMainStyle}>
                  <span style={modalItemDateStyle}>{item.businessDate ? item.businessDate.slice(5) : (lang === "vi" ? "Tự động" : "자동")}</span>
                  <strong style={modalItemTitleStyle}>{title}</strong>
                  <strong
                    style={kind === "incentive" ? modalIncentiveAmountStyle : modalPenaltyAmountStyle}
                  >
                    {formatSignedVnd(item.amount, kind === "incentive" ? "+" : "-")}
                  </strong>
                </div>
                {detailParts.length > 0 ? (
                  <div style={modalItemDetailStyle}>{detailParts.join(" · ")}</div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
      <div style={modalTotalStyle}>
        <span>{text.total}</span>
        <strong style={kind === "incentive" ? modalIncentiveAmountStyle : modalPenaltyAmountStyle}>
          {formatSignedVnd(total, kind === "incentive" ? "+" : "-")}
        </strong>
      </div>
    </PayrollModal>
  );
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

function Calendar({
  calendarDate,
  monthRecords,
  onMonthChange,
}: {
  calendarDate: Date;
  monthRecords: AttendanceRecord[];
  onMonthChange: (date: Date) => void;
}) {
  const { lang } = useLanguage();
  const t = attendanceText[lang];
  const c = commonText[lang];
  const calendarCells = useMemo(
    () => getCalendarCells(calendarDate),
    [calendarDate]
  );
  const recordsByDate = useMemo(
    () => new Map(monthRecords.map((record) => [record.work_date, record])),
    [monthRecords]
  );

  const getDayRecord = (day: number) => {
    const year = calendarDate.getFullYear();
    const month = calendarDate.getMonth() + 1;

    const dateStr = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

    return recordsByDate.get(dateStr);
  };

  return (
    <div style={cardStyle}>
      <div style={calendarHeaderRow}>
        <div style={calendarTitleWrap}>
          <button
            type="button"
            style={calendarMonthButtonStyle}
            onClick={() =>
              onMonthChange(
                new Date(calendarDate.getFullYear(), calendarDate.getMonth() - 1, 1)
              )
            }
          >
            ‹
          </button>

          <div style={calendarTitle}>{formatCalendarTitle(lang, calendarDate)}</div>

          <button
            type="button"
            style={calendarMonthButtonStyle}
            onClick={() =>
              onMonthChange(
                new Date(calendarDate.getFullYear(), calendarDate.getMonth() + 1, 1)
              )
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
          <LegendItem label={t.unauthorizedAbsence} color="#7c3aed" />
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

            let dotColor = "#10b981";

            if (record?.status === ATTENDANCE_STATUS.EARLY_LEAVE) {
              dotColor = "#ef4444";
            } else if (record?.status === ATTENDANCE_STATUS.UNAUTHORIZED_ABSENCE) {
              dotColor = "#7c3aed";
            } else if (Number(record?.late_minutes || 0) > 0) {
              dotColor = "#f59e0b";
            } else if (isApprovedLeave(record)) {
              dotColor = "#6b7280";
            }

            return (
              <div
                key={`${cell.type}-${displayDay}-${index}`}
                style={calendarCellStyle({
                  isToday,
                  isMuted,
                  isSunday,
                  isSaturday,
                })}
              >
                <div>{displayDay}</div>

                {!isMuted && record && (record.status !== ATTENDANCE_STATUS.LEAVE || isApprovedLeave(record)) && (
                  <>
                    <div
                      style={{
                        ...calendarDotStyle,
                        background: dotColor,
                      }}
                    />
                    {(record.check_in_at || record.check_out_at) && (
                      <div style={calendarTimeTextStyle}>
                        <div>{record.check_in_at ? formatTimeForDisplay(record.check_in_at) : "-"}</div>
                        <div>{record.check_out_at ? formatTimeForDisplay(record.check_out_at) : "-"}</div>
                      </div>
                    )}
                    {record.status === ATTENDANCE_STATUS.UNAUTHORIZED_ABSENCE && (
                      <div style={calendarTimeTextStyle}>{t.unauthorizedAbsence}</div>
                    )}
                  </>
                )}

                {isMuted && <div style={calendarMutedDotStyle}>·</div>}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function LegendItem({
  label,
  color,
}: {
  label: string;
  color: string;
}) {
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

function calendarCellStyle({
  isToday,
  isMuted,
  isSunday,
  isSaturday,
}: {
  isToday: boolean;
  isMuted: boolean;
  isSunday: boolean;
  isSaturday: boolean;
}): CSSProperties {
  return {
    minHeight: 54,
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: 2,
    paddingTop: 4,
    borderRight: "1px solid #e5e7eb",
    borderBottom: "1px solid #e5e7eb",
    background: isToday ? "#f8fbff" : "#ffffff",
    color: isMuted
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
  };
}

const cardStyle: CSSProperties = {
  ...ui.card,
  padding: 14,
};

const sectionStyle: CSSProperties = {
  display: "grid",
  gap: 14,
};

const todayHeaderRow: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: 12,
  marginBottom: 8,
};

const profileIdentityStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: 4,
};

const profileNameStyle: CSSProperties = {
  fontSize: 17,
  fontWeight: 900,
  color: "#111827",
};

const profileRoleStyle: CSSProperties = {
  paddingLeft: 2,
  fontSize: 12,
  fontWeight: 700,
  color: "#6b7280",
};

const profileSummaryStyle: CSSProperties = {
  flexShrink: 0,
  minWidth: 0,
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-end",
  gap: 4,
  textAlign: "right",
};

const nextLevelStyle: CSSProperties = {
  color: "#6b7280",
  fontSize: 11,
  fontWeight: 750,
  whiteSpace: "nowrap",
};

const levelBonusValueStyle: CSSProperties = {
  color: "#111827",
  fontSize: 15,
  fontWeight: 900,
  lineHeight: 1.2,
  whiteSpace: "nowrap",
};

const levelBonusLabelStyle: CSSProperties = {
  color: "#6b7280",
  fontSize: 10,
  fontWeight: 700,
  lineHeight: 1.1,
  whiteSpace: "nowrap",
};

const todayStatusPanel: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1fr 1px 1fr 1px 1fr 1px 1fr",
  gap: 0,
  alignItems: "stretch",
  border: "1px solid #e5e7eb",
  borderRadius: 16,
  background: "#ffffff",
  padding: "11px 6px",
  marginBottom: 12,
};

const todayInfoBlock: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  minWidth: 0,
  padding: "0 3px",
  textAlign: "center",
};

const todayInfoLabel: CSSProperties = {
  fontSize: 11,
  fontWeight: 700,
  color: "#6b7280",
  marginBottom: 4,
  lineHeight: 1.1,
  minHeight: 24,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  textAlign: "center",
};

const todayInfoValue: CSSProperties = {
  maxWidth: "100%",
  fontSize: 12,
  fontWeight: 800,
  color: "#111827",
  lineHeight: 1.1,
  letterSpacing: -0.2,
  whiteSpace: "nowrap",
};

const todayInfoSubValue: CSSProperties = {
  fontSize: 11,
  fontWeight: 700,
  marginTop: 4,
  lineHeight: 1.1,
};

const todayStatusDivider: CSSProperties = {
  width: 1,
  background: "#e5e7eb",
};

const actionGrid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1fr 1fr",
  gap: 10,
};

function actionFeedbackStyle(
  phase: AttendanceActionPhase
): CSSProperties {
  const isError = phase === "error";
  const isSuccess = phase === "success";

  return {
    marginTop: 10,
    padding: "10px 12px",
    borderRadius: 12,
    border: `1px solid ${isError ? "#fecaca" : isSuccess ? "#bbf7d0" : "#bfdbfe"}`,
    background: isError ? "#fef2f2" : isSuccess ? "#f0fdf4" : "#eff6ff",
    color: isError ? "#b91c1c" : isSuccess ? "#15803d" : "#1d4ed8",
    fontSize: 13,
    fontWeight: 700,
    lineHeight: 1.4,
  };
}

const refreshFeedbackStyle: CSSProperties = {
  marginTop: 8,
  color: "#4b5563",
  fontSize: 12,
  fontWeight: 700,
};

const monthFeedbackStyle: CSSProperties = {
  marginTop: 8,
  color: "#b45309",
  fontSize: 12,
  fontWeight: 700,
  lineHeight: 1.4,
};

const actionButtonBase: CSSProperties = {
  minHeight: 50,
  borderRadius: 14,
  padding: "10px 12px",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 10,
  cursor: "pointer",
};

const checkInButtonStyle: CSSProperties = {
  ...actionButtonBase,
  border: "1px solid #111827",
  background: "#111827",
  color: "#ffffff",
};

const checkOutButtonStyle: CSSProperties = {
  ...actionButtonBase,
  border: "1px solid #111827",
  background: "#ffffff",
  color: "#111827",
};

const actionButtonIcon: CSSProperties = {
  fontSize: 19,
  fontWeight: 700,
  lineHeight: 1,
  color: "#ffffff",
};

const actionButtonIconDark: CSSProperties = {
  fontSize: 19,
  fontWeight: 700,
  lineHeight: 1,
  color: "#111827",
};

const actionButtonTitle: CSSProperties = {
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontSize: 14,
  fontWeight: 800,
  lineHeight: 1.1,
  color: "#ffffff",
};


const actionButtonTitleDark: CSSProperties = {
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontSize: 14,
  fontWeight: 800,
  lineHeight: 1.1,
  color: "#111827",
};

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
  color: "#111827", // ← 핵심 (진하게)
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

const payrollSourceReadyStyle: CSSProperties = {
  display: "grid",
  gap: 3,
  marginBottom: 10,
  padding: "8px 10px",
  borderRadius: 10,
  background: "#f0fdf4",
  color: "#166534",
  fontSize: 11,
};

const payrollSourceBlockedStyle: CSSProperties = {
  ...payrollSourceReadyStyle,
  background: "#fff7ed",
  color: "#9a3412",
};

const payrollSummaryHeaderStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "stretch",
  gap: 12,
};

const adjustmentResultStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-end",
  justifyContent: "center",
  minWidth: 0,
  textAlign: "right",
};

const adjustmentResultLabelStyle: CSSProperties = {
  color: "#6b7280",
  fontSize: 11,
  fontWeight: 750,
  lineHeight: 1.2,
};

const adjustmentResultValueStyle: CSSProperties = {
  marginTop: 3,
  fontSize: 17,
  fontWeight: 900,
  lineHeight: 1.15,
  whiteSpace: "nowrap",
};

const insuranceDeductionStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-end",
  marginTop: 8,
};

const insuranceDeductionLabelStyle: CSSProperties = {
  color: "#6b7280",
  fontSize: 10,
  fontWeight: 700,
  lineHeight: 1.2,
};

const insuranceDeductionValueStyle: CSSProperties = {
  marginTop: 2,
  color: "#4b5563",
  fontSize: 12,
  fontWeight: 850,
  lineHeight: 1.2,
  whiteSpace: "nowrap",
};

const adjustmentGroupStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: 4,
  flexShrink: 0,
};

const adjustmentGroupLabelStyle: CSSProperties = {
  color: "#6b7280",
  fontSize: 10,
  fontWeight: 750,
  lineHeight: 1.2,
  whiteSpace: "nowrap",
};

const adjustmentButtonStackStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 6,
  flexShrink: 0,
};

const adjustmentButtonBaseStyle: CSSProperties = {
  minWidth: 142,
  minHeight: 34,
  borderRadius: 10,
  padding: "6px 9px",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
  fontSize: 11,
  fontWeight: 750,
  lineHeight: 1.1,
  cursor: "pointer",
  whiteSpace: "nowrap",
};

const incentiveButtonStyle: CSSProperties = {
  ...adjustmentButtonBaseStyle,
  border: "1px solid #86efac",
  background: "#f0fdf4",
  color: "#15803d",
};

const penaltyButtonStyle: CSSProperties = {
  ...adjustmentButtonBaseStyle,
  border: "1px solid #fca5a5",
  background: "#fef2f2",
  color: "#dc2626",
};

const attendanceSummaryGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
  gap: 6,
  marginTop: 12,
  paddingTop: 8,
  borderTop: "1px dashed #e5e7eb",
};

const attendanceSummaryItemStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  minWidth: 0,
  gap: 2,
  borderRadius: 10,
  background: "#f9fafb",
  border: "1px solid #e5e7eb",
  padding: "6px 4px",
  textAlign: "center",
};

const attendanceSummaryTopRowStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 3,
  fontSize: 12,
  whiteSpace: "nowrap",
};

const attendanceSummaryValueStyle: CSSProperties = {
  color: "#111827",
  fontWeight: 900,
};

const attendanceSummaryLabelStyle: CSSProperties = {
  color: "#6b7280",
  fontSize: 10,
  fontWeight: 700,
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
  maxWidth: "100%",
};

const modalMonthStyle: CSSProperties = {
  color: "#6b7280",
  fontSize: 12,
  fontWeight: 800,
};

const modalEmptyStyle: CSSProperties = {
  borderRadius: 12,
  background: "#f9fafb",
  padding: "24px 12px",
  color: "#6b7280",
  fontSize: 13,
  fontWeight: 700,
  textAlign: "center",
};

const modalListStyle: CSSProperties = {
  display: "grid",
  gap: 8,
};

const modalItemStyle: CSSProperties = {
  border: "1px solid #e5e7eb",
  borderRadius: 12,
  padding: "10px 11px",
  background: "#ffffff",
};

const modalItemMainStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "42px minmax(0, 1fr) auto",
  alignItems: "center",
  gap: 7,
};

const modalItemDateStyle: CSSProperties = {
  color: "#6b7280",
  fontSize: 11,
  fontWeight: 750,
};

const modalItemTitleStyle: CSSProperties = {
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  color: "#111827",
  fontSize: 12,
  fontWeight: 800,
  whiteSpace: "nowrap",
};

const modalIncentiveAmountStyle: CSSProperties = {
  color: "#15803d",
  fontSize: 12,
  fontWeight: 900,
  whiteSpace: "nowrap",
};

const modalPenaltyAmountStyle: CSSProperties = {
  ...modalIncentiveAmountStyle,
  color: "#dc2626",
};

const modalItemDetailStyle: CSSProperties = {
  marginTop: 5,
  paddingLeft: 49,
  color: "#6b7280",
  fontSize: 11,
  fontWeight: 650,
  lineHeight: 1.35,
  overflowWrap: "anywhere",
};

const modalTotalStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  borderTop: "1px dashed #d1d5db",
  paddingTop: 12,
  color: "#111827",
  fontSize: 13,
  fontWeight: 900,
};

const modalCloseButtonStyle: CSSProperties = {
  width: "100%",
  minHeight: 42,
  border: "1px solid #d1d5db",
  borderRadius: 11,
  background: "#ffffff",
  color: "#111827",
  fontSize: 13,
  fontWeight: 800,
  cursor: "pointer",
};
