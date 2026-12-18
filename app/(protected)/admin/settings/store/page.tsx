"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { fenceAdminWorkWrite } from "@/lib/auth/admin-work-history";
import type { CSSProperties } from "react";
import ChevronIcon from "@/components/ChevronIcon";
import Container from "@/components/Container";
import { WorkBanner } from "@/components/work-banner/WorkBanner";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import NotificationSettingsTab from "@/components/notifications/NotificationSettingsTab";
import { getUser } from "@/lib/supabase/auth";
import { isOwnerOrMasterRole } from "@/lib/common/roles";
import { notificationSettingsText } from "@/lib/text/notifications";
import { useLanguage } from "@/lib/language-context";
import { getVietnamDateParts } from "@/lib/common/business-time";
import {
  addStoreDays,
  calculateStoreBusinessDate,
  isStoreDateKey,
} from "@/lib/store-settings/business-time";
import { groupStoreHours } from "@/lib/store-settings/hours-summary";
import {
  DEFAULT_STORE_ATTENDANCE_POLICY,
  DEFAULT_STORE_HOURS,
  STORE_TIMEZONE,
  type StoreBusinessHour,
  type StoreSetting,
  type StoreSettingAuditLog,
  type StoreSettingsOverview,
} from "@/lib/store-settings/types";
import { ui } from "@/lib/styles/ui";
import {
  buildHolidayManifest,
  buildBabaHolidaySelection,
  FIRST_EXPLICIT_HOLIDAY_YEAR,
  getHolidayGroupLabel,
} from "@/lib/store-settings/holidays-data";
import type { HolidayReview, StoreHoliday, StoreHolidayCalendar } from "@/lib/store-settings/holidays-server";
import { countHolidayGroupSizes, isBabaPremiumHoliday } from "@/lib/store-settings/holidays-policy";
import {
  getVietnamHolidayChoices,
  matchVietnamHolidayDates,
  type NationalDayOption,
  type TetOption,
} from "@/lib/store-settings/vietnam-holiday-calendar";

type Tab = "hours" | "attendance" | "holidays";
// The notification settings tab is owner/master only (the API enforces it again).
type PageTab = Tab | "notifications";
type ApiData = {
  overview: StoreSettingsOverview;
  capabilities: {
    mutate: boolean;
    audit: boolean;
  };
};
type HolidaysApiData = {
  year: number;
  calendar: StoreHolidayCalendar | null;
  holidays: StoreHoliday[];
  review?: { available: boolean; reviews: HolidayReview[] };
  capabilities: { mutate: boolean };
};

const weekdayNames = {
  ko: ["일", "월", "화", "수", "목", "금", "토"],
  vi: ["CN", "T2", "T3", "T4", "T5", "T6", "T7"],
} as const;
const weekdayAriaNames = {
  ko: ["일요일", "월요일", "화요일", "수요일", "목요일", "금요일", "토요일"],
  vi: ["Chủ Nhật", "Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy"],
} as const;
const weekdayColor = (weekday: number) =>
  weekday === 0 ? "#dc2626" : weekday === 6 ? "#2563eb" : "#111827";

// "YYYY-MM-DD" 영업일 date-key는 이미 캘린더 날짜 문자열이라 시간대 변환이
// 필요 없다 — 앞 두 자리 연도만 잘라 좁은 카드에서 밀도를 줄인다.
function shortDate(dateKey: string) {
  return dateKey.length === 10 ? dateKey.slice(2) : dateKey;
}

const copy = {
  ko: {
    title: "매장 통합설정",
    intro: "운영시간과 근태 판정 기준을 같은 설정 버전으로 관리합니다.",
    tabs: { hours: "운영시간", attendance: "근태설정", holidays: "공휴일" },
    current: "현재 운영시간",
    attendancePolicyTitle: "현재 근태 기준",
    policyDescription: "기준 설명",
    policyDescriptionClose: "기준 설명 닫기",
    scheduled: "예약 설정",
    scheduledNone: "예약 없음",
    statusActive: "적용 중",
    statusPending: "예약 대기",
    scheduledFrom: "{date}부터",
    newSetting: "운영시간 변경",
    newAttendanceSetting: "근태 기준 변경",
    timezone: "시간대",
    cutoff: "영업일 마감",
    businessHours: "요일별 운영시간",
    effective: "적용 시작일",
    metaTimezone: "시간대",
    metaCutoff: "마감",
    metaEffective: "적용일",
    metaRevision: "변경번호",
    open: "영업",
    closed: "휴무",
    save: "통합설정 예약",
    saveAttendance: "통합설정 예약",
    saving: "저장 중…",
    cancel: "예약 취소",
    loading: "설정을 불러오는 중…",
    empty: "예약된 설정이 없습니다.",
    fallback: "근태 정책 테이블이 없거나 값이 없으면 기본 정책을 사용합니다.",
    dbPending: "근태설정 DB 적용 전입니다. 입력값은 유지되며 저장되지 않았습니다.",
    conflict: "다른 사용자가 설정을 변경했습니다. 새로고침 후 다시 시도해주세요.",
    invalid: "입력값을 다시 확인해주세요.",
    failed: "설정을 처리하지 못했습니다.",
    created: "생성",
    cancelled: "취소",
    history: "변경 기록",
    historyEmpty: "기록이 없습니다.",
    confirmCancel: "예약 설정을 취소하시겠습니까?",
    lateGrace: "지각 기준",
    minutes: "분",
    lateHelp: "예정 출근시간 + 설정값 이후 출근",
    earlyLeaveGrace: "조퇴 기준",
    earlyLeaveHelp: "기준 퇴근시간보다 설정값 이상 일찍 퇴근하면 조퇴",
    missingCheckoutGrace: "미퇴근 기준",
    missingCheckoutHelp: "기준 퇴근시간 + 설정값까지 퇴근 기록 없음",
    scheduleNotice: "예약 설정은 선택한 영업일부터 적용되며 기존 기록은 변경하지 않습니다.",
    before: "변경 전",
    after: "변경 후",
    confirmScheduleTitle: "통합설정을 예약할까요?",
    confirmScheduleBody1: "선택한 영업일부터 현재 입력된 운영시간과 근태 기준이 함께 적용됩니다.",
    confirmScheduleBody2: "변경하지 않은 값도 현재 화면에 표시된 값으로 새 통합설정 버전에 포함됩니다.",
    confirmHoursSection: "운영시간",
    confirmAttendanceSection: "근태 기준",
    modalCancel: "취소",
    modalConfirm: "예약하기",

    holidaysTitle: "법정공휴일",
    holidaysFailed: "공휴일 정보를 불러오지 못했습니다.",
    holidayToggleRejected: "공휴일 적용 변경이 거절되었습니다.",
    holidayToggleUnknown: "공휴일 적용 변경의 저장 결과를 확인하지 못했습니다. 다시 조회해 주세요.",
    holidaysYearPrefix: "",
    holidaysYearSuffix: "년",
    operationPolicyTitle: "BABA 200% 적용일",
    operationPolicyDescription: "선택한 날짜는 매장 영업 및 내부 200% 적용일로 관리됩니다.",
    operationPolicySaving: "저장 중…",
    dayCountSuffix: "일",
    selectedDays: "{n}일 적용",
    holidayCount: "{n}일",
    premiumLegend: "200% = BABA 수당 적용일",
    prevYear: "이전 연도",
    nextYear: "다음 연도",

    notPreparedPrefix: "아직 ",
    notPreparedSuffix: "년 공휴일이 준비되지 않았습니다.",
    prepareButtonPrefix: "",
    prepareButtonSuffix: "년 공휴일 준비",
    reminderTitle: "{year}년 공휴일 준비 필요",
    checkHolidayYear: "공휴일 설정 확인",
    holidayYearUnavailable: "{year}년 공휴일 상태를 확인할 수 없습니다.",
    reloadHolidays: "다시 조회",
    prepareModalTitle: "공휴일 준비",
    prepareSubmit: "준비 완료",
    prepareSaving: "저장 중…",
    prepareCancel: "취소",
    prepareYearExists: "이미 해당 연도 공휴일이 준비되어 있습니다.",
    prepareInvalid: "입력값을 다시 확인해주세요.",
    prepareFailed: "공휴일 준비를 처리하지 못했습니다.",
  },
  vi: {
    title: "Cài đặt tích hợp cửa hàng",
    intro:
      "Quản lý giờ hoạt động và quy tắc chấm công trong cùng một phiên bản.",
    tabs: {
      hours: "Giờ mở cửa",
      attendance: "Chấm công",
      holidays: "Ngày lễ",
    },
    current: "Giờ hoạt động hiện tại",
    attendancePolicyTitle: "Tiêu chuẩn chấm công hiện tại",
    policyDescription: "Giải thích tiêu chuẩn",
    policyDescriptionClose: "Đóng phần giải thích",
    scheduled: "Cài đặt đã lên lịch",
    scheduledNone: "Chưa có lịch",
    statusActive: "Đang áp dụng",
    statusPending: "Chờ áp dụng",
    scheduledFrom: "Từ {date}",
    newSetting: "Thay đổi giờ mở cửa",
    newAttendanceSetting: "Thay đổi tiêu chuẩn chấm công",
    timezone: "Múi giờ",
    cutoff: "Giờ chốt ngày kinh doanh",
    businessHours: "Giờ hoạt động theo ngày",
    effective: "Ngày bắt đầu áp dụng",
    metaTimezone: "Múi giờ",
    metaCutoff: "Giờ chốt",
    metaEffective: "Ngày áp dụng",
    metaRevision: "Lần thay đổi",
    open: "Mở cửa",
    closed: "Nghỉ",
    save: "Lên lịch cài đặt chung",
    saveAttendance: "Lên lịch cài đặt chung",
    saving: "Đang lưu…",
    cancel: "Hủy lịch",
    loading: "Đang tải cài đặt…",
    empty: "Không có cài đặt đã lên lịch.",
    fallback:
      "Dùng chính sách mặc định nếu bảng hoặc dữ liệu chấm công chưa tồn tại.",
    dbPending:
      "Cơ sở dữ liệu cài đặt chấm công chưa được áp dụng. Dữ liệu nhập được giữ lại nhưng chưa lưu.",
    conflict:
      "Cài đặt đã được thay đổi. Vui lòng tải lại và thử lại.",
    invalid: "Vui lòng kiểm tra lại dữ liệu.",
    failed: "Không thể xử lý cài đặt.",
    created: "Tạo",
    cancelled: "Hủy",
    history: "Lịch sử thay đổi",
    historyEmpty: "Chưa có lịch sử.",
    confirmCancel: "Bạn có muốn hủy cài đặt đã lên lịch không?",
    lateGrace: "Tiêu chuẩn đi muộn",
    minutes: "phút",
    lateHelp: "Chấm công vào sau giờ vào dự kiến + giá trị cài đặt",
    earlyLeaveGrace: "Tiêu chuẩn về sớm",
    earlyLeaveHelp: "Về sớm ít nhất bằng số phút cài đặt so với giờ tan ca chuẩn",
    missingCheckoutGrace: "Tiêu chuẩn thiếu chấm công ra",
    missingCheckoutHelp: "Không có chấm công ra đến giờ tan ca chuẩn + giá trị cài đặt",
    scheduleNotice: "Cài đặt áp dụng từ ngày đã chọn và không thay đổi dữ liệu cũ.",
    before: "Trước khi đổi",
    after: "Sau khi đổi",
    confirmScheduleTitle: "Bạn có muốn lên lịch cài đặt chung không?",
    confirmScheduleBody1: "Từ ngày kinh doanh đã chọn, giờ hoạt động và tiêu chuẩn chấm công đang hiển thị sẽ được áp dụng cùng nhau.",
    confirmScheduleBody2: "Các giá trị không thay đổi cũng sẽ được lưu vào phiên bản cài đặt chung mới.",
    confirmHoursSection: "Giờ mở cửa",
    confirmAttendanceSection: "Tiêu chuẩn chấm công",
    modalCancel: "Hủy",
    modalConfirm: "Đặt lịch",

    holidaysTitle: "Ngày lễ hợp pháp",
    holidaysFailed: "Không thể tải thông tin ngày lễ.",
    holidayToggleRejected: "Thay đổi áp dụng ngày lễ đã bị từ chối.",
    holidayToggleUnknown: "Chưa thể xác nhận kết quả lưu thay đổi áp dụng ngày lễ. Vui lòng tải lại.",
    holidaysYearPrefix: "Năm ",
    holidaysYearSuffix: "",
    operationPolicyTitle: "Ngày áp dụng 200% nội bộ BABA",
    operationPolicyDescription:
      "Ngày đã chọn được quản lý là ngày cửa hàng hoạt động và áp dụng mức 200% theo quy định nội bộ.",
    operationPolicySaving: "Đang lưu…",
    dayCountSuffix: "ngày",
    selectedDays: "Áp dụng {n} ngày",
    holidayCount: "{n} ngày",
    premiumLegend: "200% = ngày áp dụng phụ cấp BABA",
    prevYear: "Năm trước",
    nextYear: "Năm sau",

    notPreparedPrefix: "Chưa chuẩn bị ngày lễ năm ",
    notPreparedSuffix: ".",
    prepareButtonPrefix: "Chuẩn bị ngày lễ năm ",
    prepareButtonSuffix: "",
    reminderTitle: "Cần chuẩn bị ngày lễ năm {year}",
    checkHolidayYear: "Kiểm tra cài đặt ngày lễ",
    holidayYearUnavailable: "Chưa thể xác nhận trạng thái ngày lễ năm {year}.",
    reloadHolidays: "Tải lại",
    prepareModalTitle: "Chuẩn bị ngày lễ",
    prepareSubmit: "Hoàn tất chuẩn bị",
    prepareSaving: "Đang lưu…",
    prepareCancel: "Hủy",
    prepareYearExists: "Năm này đã được chuẩn bị.",
    prepareInvalid: "Vui lòng kiểm tra lại dữ liệu.",
    prepareFailed: "Không thể xử lý việc chuẩn bị ngày lễ.",
  },
} as const;

function requireFreshServerSession(response: Response) {
  if (response.status !== 401) return false;
  window.localStorage.removeItem("baba_user");
  window.alert(
    "보안을 위해 다시 로그인해주세요. / Vui lòng đăng nhập lại để bảo mật."
  );
  window.location.href = "/login";
  return true;
}

export default function StoreSettingsPage() {
  const { lang } = useLanguage();
  const t = copy[lang];
  const [tab, setTab] = useState<PageTab>("hours");
  const [canManageNotifications, setCanManageNotifications] = useState(false);
  // Once opened, the notification tab stays mounted (hidden) so unsaved drafts survive tab switches.
  const [notificationsVisited, setNotificationsVisited] = useState(false);
  useEffect(() => {
    queueMicrotask(() => {
      setCanManageNotifications(isOwnerOrMasterRole(String(getUser()?.role ?? "").trim().toLowerCase()));
      if (new URLSearchParams(window.location.search).get("tab") === "holidays") setTab("holidays");
    });
  }, []);
  const [data, setData] = useState<ApiData | null>(null);
  const [hours, setHours] = useState<StoreBusinessHour[]>(
    DEFAULT_STORE_HOURS.map((item) => ({ ...item }))
  );
  const [cutoff, setCutoff] = useState("03:00");
  const [effective, setEffective] = useState("");
  const [lateGrace, setLateGrace] = useState(0);
  const [earlyLeaveGrace, setEarlyLeaveGrace] = useState(0);
  const [missingCheckoutGrace, setMissingCheckoutGrace] = useState(60);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [logs, setLogs] = useState<StoreSettingAuditLog[] | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const failedTextRef = useRef(t.failed);
  failedTextRef.current = t.failed;

  const load = useCallback(async () => {
    setError("");
    try {
      const response = await fetch("/api/admin/store-settings", {
        cache: "no-store",
      });
      if (requireFreshServerSession(response)) return;
      const json = (await response.json()) as ApiData & {
        code?: string;
      };
      if (!response.ok) throw new Error(json.code || "failed");
      setData(json);
      const current = json.overview.current;
      setHours(
        (current?.hours?.length ? current.hours : DEFAULT_STORE_HOURS).map(
          (item) => ({ ...item })
        )
      );
      setCutoff(current?.businessDayCutoffTime || "03:00");
      setLateGrace(
        current?.attendancePolicy?.lateGraceMinutes ??
          DEFAULT_STORE_ATTENDANCE_POLICY.lateGraceMinutes
      );
      setEarlyLeaveGrace(
        current?.attendancePolicy?.earlyLeaveGraceMinutes ??
          DEFAULT_STORE_ATTENDANCE_POLICY.earlyLeaveGraceMinutes
      );
      setMissingCheckoutGrace(
        current?.attendancePolicy?.missingCheckoutGraceMinutes ??
          DEFAULT_STORE_ATTENDANCE_POLICY.missingCheckoutGraceMinutes
      );
      setEffective(addStoreDays(json.overview.businessDate, 1));
    } catch {
      setError(failedTextRef.current);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function updateHour(
    weekday: number,
    patch: Partial<StoreBusinessHour>
  ) {
    setHours((items) =>
      items.map((item) =>
        item.weekday === weekday ? { ...item, ...patch } : item
      )
    );
  }

  function requestSave() {
    if (!data) return;
    if (
      !Number.isInteger(lateGrace) ||
      lateGrace < 0 ||
      lateGrace > 180 ||
      !Number.isInteger(earlyLeaveGrace) ||
      earlyLeaveGrace < 0 ||
      earlyLeaveGrace > 180 ||
      !Number.isInteger(missingCheckoutGrace) ||
      missingCheckoutGrace < 0 ||
      missingCheckoutGrace > 360 ||
      !effective
    ) {
      setError(t.invalid);
      return;
    }
    setError("");
    setConfirmOpen(true);
  }

  async function save() {
    if (!data) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/admin/store-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          timezone: STORE_TIMEZONE,
          businessDayCutoffTime: cutoff,
          effectiveFromBusinessDate: effective,
          expectedRevision: data.overview.latestRevision,
          hours,
          attendancePolicy: {
            lateGraceMinutes: lateGrace,
            earlyLeaveGraceMinutes: earlyLeaveGrace,
            missingCheckoutGraceMinutes: missingCheckoutGrace,
          },
        }),
      });
      const json = await response.json();
      if (!response.ok) throw new Error(json.code || "failed");
      await load();
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : "";
      setError(
        code === "VERSION_CONFLICT"
          ? t.conflict
          : code === "ATTENDANCE_SETTINGS_DB_PENDING"
            ? t.dbPending
          : ["INVALID_SETTINGS", "INVALID_EFFECTIVE_DATE"].includes(code)
            ? t.invalid
            : t.failed
      );
    } finally {
      setBusy(false);
      setConfirmOpen(false);
    }
  }

  async function cancelScheduled() {
    if (
      !data?.overview.scheduled ||
      !window.confirm(t.confirmCancel)
    ) {
      return;
    }
    setBusy(true);
    try {
      const response = await fetch("/api/admin/store-settings", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          settingVersionId: data.overview.scheduled.id,
          expectedRevision: data.overview.latestRevision,
        }),
      });
      if (!response.ok) throw new Error();
      setLogs(null);
      await load();
    } catch {
      setError(t.failed);
    } finally {
      setBusy(false);
    }
  }

  async function toggleHistory() {
    if (logs) {
      setLogs(null);
      return;
    }
    try {
      const response = await fetch("/api/admin/store-settings/audit", {
        cache: "no-store",
      });
      const json = await response.json();
      if (!response.ok) throw new Error();
      setLogs(json.logs || []);
    } catch {
      setError(t.failed);
    }
  }

  if (!data && !error) {
    return (
      <Container>
        <p style={styles.status}>{t.loading}</p>
      </Container>
    );
  }

  return (
    <Container noPaddingTop>
      {error ? <p style={styles.error}>{error}</p> : null}
      {data?.overview.fallbackUsed ? (
        <p style={styles.warning}>{t.fallback}</p>
      ) : null}

      <nav style={styles.subNav} aria-label={t.title}>
        <div style={styles.subNavRow}>
          {(Object.keys(t.tabs) as Tab[]).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setTab(value)}
              style={{
                ...styles.subNavTab,
                ...(tab === value ? styles.subNavTabActive : null),
              }}
            >
              {t.tabs[value]}
            </button>
          ))}
          {canManageNotifications ? (
            <button
              type="button"
              onClick={() => {
                setTab("notifications");
                setNotificationsVisited(true);
              }}
              style={{
                ...styles.subNavTab,
                ...(tab === "notifications" ? styles.subNavTabActive : null),
              }}
            >
              {notificationSettingsText[lang].tab}
            </button>
          ) : null}
        </div>
      </nav>

      {data && tab === "hours" ? (
        <HoursTab
          data={data}
          hours={hours}
          cutoff={cutoff}
          effective={effective}
          busy={busy}
          lang={lang}
          logs={logs}
          onCutoff={setCutoff}
          onEffective={setEffective}
          onHour={updateHour}
          onSave={requestSave}
          onCancel={cancelScheduled}
          onHistory={toggleHistory}
        />
      ) : null}

      {data && tab === "attendance" ? (
        <AttendanceTab
          data={data}
          lateGrace={lateGrace}
          earlyLeaveGrace={earlyLeaveGrace}
          missingCheckoutGrace={missingCheckoutGrace}
          effective={effective}
          busy={busy}
          lang={lang}
          onLateGrace={setLateGrace}
          onEarlyLeaveGrace={setEarlyLeaveGrace}
          onMissingCheckoutGrace={setMissingCheckoutGrace}
          onEffective={setEffective}
          onSave={requestSave}
        />
      ) : null}

      {tab === "holidays" ? <HolidaysTab lang={lang} /> : null}

      {canManageNotifications && notificationsVisited ? (
        <div hidden={tab !== "notifications"}>
          <NotificationSettingsTab lang={lang} />
        </div>
      ) : null}

      {confirmOpen ? (
        <ConfirmScheduleModal
          lang={lang}
          effective={effective}
          hours={hours}
          cutoff={cutoff}
          lateGrace={lateGrace}
          earlyLeaveGrace={earlyLeaveGrace}
          missingCheckoutGrace={missingCheckoutGrace}
          busy={busy}
          onCancel={() => setConfirmOpen(false)}
          onConfirm={save}
        />
      ) : null}
    </Container>
  );
}

function HoursTab(props: {
  data: ApiData;
  hours: StoreBusinessHour[];
  cutoff: string;
  effective: string;
  busy: boolean;
  lang: "ko" | "vi";
  logs: StoreSettingAuditLog[] | null;
  onCutoff: (value: string) => void;
  onEffective: (value: string) => void;
  onHour: (weekday: number, patch: Partial<StoreBusinessHour>) => void;
  onSave: () => void;
  onCancel: () => void;
  onHistory: () => void;
}) {
  const t = copy[props.lang];
  const scheduled = props.data.overview.scheduled;
  const canEdit = props.data.capabilities.mutate && !props.data.overview.scheduled;
  const [editOpen, setEditOpen] = useState(false);

  return (
    <>
      <SettingCard
        title={t.current}
        setting={props.data.overview.current}
        lang={props.lang}
      />

      <section style={styles.card}>
        <div style={styles.cardHeader}>
          <CardTitle icon="📅">{t.scheduled}</CardTitle>
          <ScheduleStatus scheduled={Boolean(scheduled)} lang={props.lang}>
            {scheduled && props.data.capabilities.mutate ? (
              <button type="button" style={styles.danger} onClick={props.onCancel}>
                {t.cancel}
              </button>
            ) : null}
          </ScheduleStatus>
        </div>
        {scheduled ? (
          <div style={styles.cardBody}>
            <SettingBody setting={scheduled} lang={props.lang} />
          </div>
        ) : null}

        {canEdit ? (
          <>
            <Disclosure
              title={t.newSetting}
              open={editOpen}
              onToggle={() => setEditOpen((value) => !value)}
              testId="hours-edit-toggle"
            />
            {editOpen ? (
              <div style={styles.editBody}>
                <div style={styles.fieldGrid2}>
                  <CompactField label={t.cutoff}>
                    <input
                      type="time"
                      style={styles.compactInput}
                      value={props.cutoff}
                      onChange={(event) => props.onCutoff(event.target.value)}
                    />
                  </CompactField>
                  <CompactField label={t.effective}>
                    <input
                      type="date"
                      style={styles.compactInput}
                      min={addStoreDays(calculateStoreBusinessDate(new Date()), 1)}
                      value={props.effective}
                      onChange={(event) => props.onEffective(event.target.value)}
                    />
                  </CompactField>
                </div>
                <div style={styles.fieldLabel}>{t.businessHours}</div>
                {/* Scoped to these inputs only: a smaller picker icon leaves room for "오후 04:00" at 320 px. */}
                <style>{".store-time-input::-webkit-calendar-picker-indicator{margin:0;padding:0;width:11px;height:11px}.store-time-input::-webkit-datetime-edit-fields-wrapper{padding:0}"}</style>
                <div style={styles.days}>
                  {/* "영업" is labelled once in this header so each row keeps the width for the times. */}
                  <div style={styles.dayHead} aria-hidden="true">
                    <span />
                    <span />
                    <span />
                    <span />
                    <span style={styles.dayHeadOpen}>{t.open}</span>
                  </div>
                  {props.hours.map((hour) => {
                    const defaults = DEFAULT_STORE_HOURS[hour.weekday];
                    return (
                      <div key={hour.weekday} style={styles.day}>
                        <strong
                          style={{ ...styles.dayName, color: weekdayColor(hour.weekday) }}
                        >
                          {weekdayNames[props.lang][hour.weekday]}
                        </strong>
                        <input
                          aria-label={`${weekdayAriaNames[props.lang][hour.weekday]} ${t.businessHours}`}
                          type="time"
                          className="store-time-input"
                          style={styles.timeInput}
                          value={hour.openTime || ""}
                          disabled={hour.isClosed}
                          onChange={(event) =>
                            props.onHour(hour.weekday, {
                              openTime: event.target.value,
                            })
                          }
                        />
                        <span style={styles.dayDash}>–</span>
                        <input
                          aria-label={`${weekdayAriaNames[props.lang][hour.weekday]} ${t.businessHours}`}
                          type="time"
                          className="store-time-input"
                          style={styles.timeInput}
                          value={hour.closeTime || ""}
                          disabled={hour.isClosed}
                          onChange={(event) =>
                            props.onHour(hour.weekday, {
                              closeTime: event.target.value,
                            })
                          }
                        />
                        <label style={styles.openToggle}>
                          <input
                            type="checkbox"
                            aria-label={`${weekdayAriaNames[props.lang][hour.weekday]} ${t.open}`}
                            style={styles.openCheckbox}
                            checked={!hour.isClosed}
                            onChange={(event) =>
                              props.onHour(
                                hour.weekday,
                                event.target.checked
                                  ? {
                                      isClosed: false,
                                      openTime:
                                        hour.openTime || defaults.openTime,
                                      closeTime:
                                        hour.closeTime || defaults.closeTime,
                                    }
                                  : {
                                      isClosed: true,
                                      openTime: null,
                                      closeTime: null,
                                    }
                              )
                            }
                          />
                        </label>
                      </div>
                    );
                  })}
                </div>
                <p style={styles.help}>{t.scheduleNotice}</p>
                <button
                  type="button"
                  style={styles.primaryButton}
                  disabled={props.busy}
                  onClick={props.onSave}
                >
                  {props.busy ? t.saving : t.save}
                </button>
              </div>
            ) : null}
          </>
        ) : null}
      </section>

      {props.data.capabilities.audit ? (
        <section style={styles.card}>
          <Disclosure
            title={t.history}
            icon="🗂️"
            open={Boolean(props.logs)}
            onToggle={props.onHistory}
            testId="history-toggle"
            flush
          />
          {props.logs ? (
            <div style={styles.history} data-testid="history-list">
              {props.logs.length === 0 ? <p style={styles.muted}>{t.historyEmpty}</p> : null}
              {props.logs.map((log) => (
                <div key={log.id} style={styles.historyRow}>
                  <span style={log.action === "created" ? styles.historyBadge : styles.historyBadgeMuted}>
                    {log.action === "created" ? t.created : t.cancelled}
                  </span>
                  <span>#{log.setting_version_id}</span>
                  <span style={styles.historyMeta}>
                    {log.actorName ?? ""}
                    {log.created_at ? ` · ${shortDate(log.created_at.slice(0, 10))}` : ""}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}
    </>
  );
}

function AttendanceTab(props: {
  data: ApiData;
  lateGrace: number;
  earlyLeaveGrace: number;
  missingCheckoutGrace: number;
  effective: string;
  busy: boolean;
  lang: "ko" | "vi";
  onLateGrace: (value: number) => void;
  onEarlyLeaveGrace: (value: number) => void;
  onMissingCheckoutGrace: (value: number) => void;
  onEffective: (value: string) => void;
  onSave: () => void;
}) {
  const t = copy[props.lang];
  const current =
    props.data.overview.current?.attendancePolicy ??
    DEFAULT_STORE_ATTENDANCE_POLICY;
  const currentSetting = props.data.overview.current;
  const scheduled = props.data.overview.scheduled;
  const [showPolicyDescription, setShowPolicyDescription] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const policyDescriptionId = useId();

  return (
    <>
      <section style={styles.card}>
        <div style={styles.cardHeader}>
          <CardTitle icon="⏱️">{t.attendancePolicyTitle}</CardTitle>
          {currentSetting ? <StatusPill tone="active">{t.statusActive}</StatusPill> : null}
        </div>
        <MetaLine>
          <CompactMetric label={t.metaEffective} value={currentSetting ? shortDate(currentSetting.effectiveFromBusinessDate) : "-"} />
          <CompactMetric label={t.metaRevision} value={currentSetting ? String(currentSetting.revision) : "-"} />
        </MetaLine>
        <PolicyMetrics policy={current} lang={props.lang} testId="attendance-current" />
        <button type="button" style={styles.compactDisclosure} aria-expanded={showPolicyDescription} aria-controls={policyDescriptionId} onClick={() => setShowPolicyDescription((value) => !value)}>
          {showPolicyDescription ? t.policyDescriptionClose : t.policyDescription}
          <ChevronIcon open={showPolicyDescription} />
        </button>
        {showPolicyDescription ? (
          <div id={policyDescriptionId} style={styles.policyDescription}>
            <p style={styles.policyDescriptionLine}><strong>{t.lateGrace}:</strong> {t.lateHelp}</p>
            <p style={styles.policyDescriptionLine}><strong>{t.earlyLeaveGrace}:</strong> {t.earlyLeaveHelp}</p>
            <p style={styles.policyDescriptionLine}><strong>{t.missingCheckoutGrace}:</strong> {t.missingCheckoutHelp}</p>
          </div>
        ) : null}
      </section>

      <section style={styles.card}>
        <div style={styles.cardHeader}>
          <CardTitle icon="📅">{t.scheduled}</CardTitle>
          <ScheduleStatus scheduled={Boolean(scheduled)} lang={props.lang} />
        </div>
        {scheduled ? (
          <div style={styles.cardBody}>
            <AttendanceScheduledBody
              setting={scheduled}
              lang={props.lang}
            />
          </div>
        ) : null}

        {props.data.capabilities.mutate && !scheduled ? (
          <>
            <Disclosure
              title={t.newAttendanceSetting}
              open={editOpen}
              onToggle={() => setEditOpen((value) => !value)}
              testId="attendance-edit-toggle"
            />
            {editOpen ? (
              <div style={styles.editBody}>
                <div style={styles.metaGrid3}>
                  <CompactField label={t.lateGrace}>
                    <div style={styles.inlineInput}>
                      <GraceMinutesInput
                        value={props.lateGrace}
                        min={0}
                        max={180}
                        onChange={props.onLateGrace}
                      />
                      <span>{t.minutes}</span>
                    </div>
                  </CompactField>
                  <CompactField label={t.earlyLeaveGrace}>
                    <div style={styles.inlineInput}>
                      <GraceMinutesInput
                        value={props.earlyLeaveGrace}
                        min={0}
                        max={180}
                        onChange={props.onEarlyLeaveGrace}
                      />
                      <span>{t.minutes}</span>
                    </div>
                  </CompactField>
                  <CompactField label={t.missingCheckoutGrace}>
                    <div style={styles.inlineInput}>
                      <GraceMinutesInput
                        value={props.missingCheckoutGrace}
                        min={0}
                        max={360}
                        onChange={props.onMissingCheckoutGrace}
                      />
                      <span>{t.minutes}</span>
                    </div>
                  </CompactField>
                </div>
                <div style={styles.fieldGrid2}>
                  <CompactField label={t.effective}>
                    <input
                      type="date"
                      style={styles.compactInput}
                      min={addStoreDays(calculateStoreBusinessDate(new Date()), 1)}
                      value={props.effective}
                      onChange={(event) => props.onEffective(event.target.value)}
                    />
                  </CompactField>
                </div>
                <p style={styles.help}>{t.scheduleNotice}</p>
                <button
                  type="button"
                  style={styles.primaryButton}
                  disabled={props.busy}
                  onClick={props.onSave}
                >
                  {props.busy ? t.saving : t.saveAttendance}
                </button>
              </div>
            ) : null}
          </>
        ) : null}
      </section>
    </>
  );
}

// "YYYY-MM-DD" → "MM/DD". 공휴일 목록/Tet 옵션 라벨 전용 — shortDate(연도만 자르는
// 용도)와는 다른 포맷이라 별도로 둔다.
function monthDay(dateKey: string) {
  return dateKey.length === 10 ? dateKey.slice(5).replace("-", "/") : dateKey;
}

// 공휴일은 store_setting_versions와 완전히 독립된 원본(store_holiday_calendars/
// store_holidays)이라, 이 탭은 페이지 상단의 data/load()와 별도로 자체 fetch를
// 관리한다 — 다른 탭의 로딩 실패가 이 탭에 영향을 주지 않고, 반대도 마찬가지다.
type HolidayRead =
  | { status: "loading" | "unavailable"; revision: number }
  | { status: "ready"; revision: number; data: HolidaysApiData };
type HolidayWrite = { pending: boolean; needsRead: boolean; revision: number };
class HolidayToggleRejected extends Error {}

// Only write freshness survives tab reentry. Calendar data stays in the scoped component.
const holidayWrites = new Map<string, HolidayWrite>();
const holidayWriteListeners = new Set<() => void>();
function subscribeHolidayWrites(listener: () => void) {
  holidayWriteListeners.add(listener);
  return () => { holidayWriteListeners.delete(listener); };
}
function notifyHolidayWrites() {
  holidayWriteListeners.forEach(listener => listener());
}
function holidayYearNotPrepared(data: HolidaysApiData) {
  return data.calendar === null && data.holidays.length === 0;
}
function validHolidayRead(data: HolidaysApiData & { ok?: boolean }, year: number) {
  if (data?.ok !== true || data.year !== year || typeof data.capabilities?.mutate !== "boolean" || !Array.isArray(data.holidays)) return false;
  if (data.calendar === null) return data.holidays.length === 0;
  const baba = data.calendar.babaSelection;
  return data.calendar?.year === year && data.calendar.countryCode === "VN" &&
    (data.holidays.length > 0 || Array.isArray(baba?.rows) && Array.isArray(baba.premiumDates)) &&
    data.holidays.every(row => Number.isSafeInteger(row?.id) && row.id > 0 &&
      isStoreDateKey(row.holidayDate) && row.holidayDate.startsWith(`${year}-`) &&
      typeof row.nameKo === "string" && typeof row.nameVi === "string" && typeof row.holidayGroup === "string" &&
      (row.internalPayMultiplier === null ||
        (Number.isFinite(row.internalPayMultiplier) && row.internalPayMultiplier > 0)));
}

function HolidaysTab({ lang }: { lang: "ko" | "vi" }) {
  const scope = useWorkBannerScope();
  const accountId = Number(getUser()?.id);
  return scope && Number.isSafeInteger(accountId) && accountId > 0
    ? <ScopedHolidaysTab key={scope} lang={lang} scope={scope} accountId={accountId} />
    : null;
}

function ScopedHolidaysTab(props: { lang: "ko" | "vi"; scope: string; accountId: number }) {
  const t = copy[props.lang];
  const storeToday = getVietnamDateParts();
  const nextYear = storeToday.month >= 11 && storeToday.year < 2100 ? storeToday.year + 1 : null;
  const [year, setYear] = useState(() => {
    const requested = Number(new URLSearchParams(window.location.search).get("year"));
    return requested === nextYear ? requested : storeToday.year;
  });
  const selection = useRef({ year });
  const [reads, setReads] = useState<Record<number, HolidayRead>>({});
  const requests = useRef(new Map<number, AbortController>());
  const verifiedReads = useRef(new Map<number, number>());
  const [busyHolidayId, setBusyHolidayId] = useState<number | string | null>(null);
  const [writeError, setWriteError] = useState<{ year: number; kind: "rejected" | "unknown" } | null>(null);
  const [prepareOpen, setPrepareOpen] = useState<{ year: number; draft?: HolidaysApiData } | null>(null);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [focusYear, setFocusYear] = useState<number | null>(null);
  const yearCard = useRef<HTMLElement>(null);
  const mounted = useRef(false);
  const currentScope = useCallback(() => mounted.current && readWorkBannerScope() === props.scope, [props.scope]);
  const writeKey = useCallback((target: number) => `${props.accountId}:${target}`, [props.accountId]);
  function writeStatus(target: number | null) {
    return target === null ? undefined : holidayWrites.get(writeKey(target));
  }
  useSyncExternalStore(subscribeHolidayWrites, () => {
    const snapshot = (target: number | null) => {
      const state = writeStatus(target);
      return state ? `${state.revision}:${state.pending}:${state.needsRead}` : "";
    };
    return `${snapshot(year)}|${snapshot(nextYear)}`;
  }, () => "|");

  useLayoutEffect(() => {
    mounted.current = true;
    const active = requests.current;
    const verified = verifiedReads.current;
    return () => {
      mounted.current = false;
      active.forEach(controller => controller.abort());
      active.clear();
      verified.clear();
    };
  }, []);

  const load = useCallback(async (targetYear: number) => {
    if (!currentScope() || requests.current.has(targetYear)) return;
    const key = writeKey(targetYear);
    const write = holidayWrites.get(key);
    if (write?.pending) return;
    const revision = write?.revision ?? 0;
    const controller = new AbortController();
    requests.current.set(targetYear, controller);
    verifiedReads.current.delete(targetYear);
    const current = () => currentScope() && !controller.signal.aborted && (holidayWrites.get(key)?.revision ?? 0) === revision;
    setReads(previous => ({ ...previous, [targetYear]: { status: "loading", revision } }));
    try {
      const response = await fetch(`/api/admin/store-settings/holidays?year=${targetYear}`, {
        cache: "no-store", signal: controller.signal,
      });
      if (!current()) return;
      if (requireFreshServerSession(response)) {
        setReads(previous => ({ ...previous, [targetYear]: { status: "unavailable", revision } }));
        return;
      }
      const payload = await response.json();
      if (!current()) return;
      if (!response.ok || !validHolidayRead(payload, targetYear)) throw new Error("STORE_HOLIDAYS_LOAD_FAILED");
      verifiedReads.current.set(targetYear, revision);
      setReads(previous => ({ ...previous, [targetYear]: { status: "ready", revision, data: payload } }));
      if (write?.needsRead) {
        write.needsRead = false;
        notifyHolidayWrites();
      }
    } catch {
      if (current()) setReads(previous => ({ ...previous, [targetYear]: { status: "unavailable", revision } }));
    } finally {
      if (requests.current.get(targetYear) === controller) requests.current.delete(targetYear);
    }
  }, [currentScope, writeKey]);

  const readCurrentYear = useCallback((target: number) => {
    const write = holidayWrites.get(writeKey(target));
    if (!write?.needsRead && verifiedReads.current.get(target) !== (write?.revision ?? 0)) void load(target);
  }, [load, writeKey]);
  useEffect(() => { readCurrentYear(year); }, [year, readCurrentYear]);
  useEffect(() => { if (nextYear !== null) readCurrentYear(nextYear); }, [nextYear, readCurrentYear]);

  function selectYear(target: number) {
    const previous = selection.current.year;
    if (target === previous || target < 2020 || target > 2100) return;
    selection.current = { year: target };
    setFocusYear(null);
    setPrepareOpen(null);
    setWriteError(null);
    if (previous !== nextYear) {
      requests.current.get(previous)?.abort();
      requests.current.delete(previous);
      verifiedReads.current.delete(previous);
      setReads(reads => {
        const next = { ...reads };
        delete next[previous];
        return next;
      });
    }
    setYear(target);
  }

  useEffect(() => {
    if (focusYear !== year || selection.current.year !== year || !currentScope()) return;
    yearCard.current?.focus({ preventScroll: true });
    yearCard.current?.scrollIntoView({ block: "start" });
    setFocusYear(null);
  }, [currentScope, focusYear, year]);

  function yearRead(target: number | null) {
    if (target === null) return null;
    const write = writeStatus(target);
    if (write?.pending) return null;
    const read = reads[target];
    return read && read.revision === (write?.revision ?? 0) ? read : null;
  }
  const selected = yearRead(year);
  const reminder = yearRead(nextYear);
  const targetWrite = writeStatus(year);
  const data = selected?.status === "ready" ? selected.data : null;
  const loading = selected?.status === "loading" || (!selected && !targetWrite?.needsRead);
  const error = writeError?.year !== year ? null
    : writeError.kind === "rejected" ? t.holidayToggleRejected
    : targetWrite?.needsRead ? t.holidayToggleUnknown : null;
  const canMutate = data?.capabilities.mutate === true && !targetWrite?.needsRead;

  async function writeHoliday(targetYear: number, url: string, body: object) {
    const startedIn = selection.current;
    if (!currentScope() || startedIn.year !== targetYear || !canMutate) throw new Error("HOLIDAY_VIEW_CHANGED");
    const key = writeKey(targetYear);
    const previous = holidayWrites.get(key);
    if (previous?.pending || previous?.needsRead) throw new Error("HOLIDAY_VIEW_CHANGED");
    const write = { pending: true, needsRead: true, revision: (previous?.revision ?? 0) + 1 };
    holidayWrites.set(key, write);
    requests.current.get(targetYear)?.abort();
    requests.current.delete(targetYear);
    notifyHolidayWrites();

    try {
      const response = await fenceAdminWorkWrite(() => fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }));
      if (currentScope() && requireFreshServerSession(response)) throw new Error("RELOGIN_REQUIRED");
      const payload = await response.json();
      if (!response.ok || payload?.ok !== true) {
        const code = payload?.code || "HOLIDAY_SAVE_FAILED";
        if (url === "/api/admin/store-settings/holidays" && payload?.ok === false && (
          (response.status === 400 && (code === "INVALID_HOLIDAY_REQUEST" || code === "INVALID_REQUEST")) ||
          (response.status === 403 && code === "FORBIDDEN") ||
          (response.status === 404 && code === "NOT_FOUND")
        )) throw new HolidayToggleRejected(code);
        throw new Error(code);
      }
    } finally {
      write.pending = false;
      notifyHolidayWrites();
    }
    if (currentScope() && selection.current === startedIn) await load(targetYear);
  }

  async function toggleHoliday(holiday: StoreHoliday) {
    if (busyHolidayId !== null || !canMutate) return;
    const startedIn = selection.current;
    setBusyHolidayId(holiday.id);
    setWriteError(null);
    try {
      await writeHoliday(year, "/api/admin/store-settings/holidays", {
        holidayId: holiday.id,
        selected: holiday.internalPayMultiplier === null,
      });
    } catch (reason) {
      if (!currentScope() || selection.current !== startedIn) return;
      if (reason instanceof Error && ["HOLIDAY_VIEW_CHANGED", "RELOGIN_REQUIRED"].includes(reason.message)) return;
      setWriteError({ year, kind: reason instanceof HolidayToggleRejected ? "rejected" : "unknown" });
    } finally {
      if (currentScope()) setBusyHolidayId(null);
    }
  }

  async function toggleBabaPremium(date: string, selected: boolean) {
    if (busyHolidayId !== null || !canMutate) return;
    const startedIn = selection.current;
    setBusyHolidayId(date);
    setWriteError(null);
    try {
      await writeHoliday(year, "/api/admin/store-settings/holidays", { year, date, selected });
    } catch (reason) {
      if (!currentScope() || selection.current !== startedIn) return;
      if (reason instanceof Error && ["HOLIDAY_VIEW_CHANGED", "RELOGIN_REQUIRED"].includes(reason.message)) return;
      setWriteError({ year, kind: reason instanceof HolidayToggleRejected ? "rejected" : "unknown" });
    } finally {
      if (currentScope()) setBusyHolidayId(null);
    }
  }

  const reminderData = reminder?.status === "ready" ? reminder.data : null;
  const reminderActive = reminderData !== null && holidayYearNotPrepared(reminderData);
  const unavailableText = (target: number) => t.holidayYearUnavailable.replace("{year}", String(target));

  const holidays = data?.holidays ?? [];
  const babaSelection = data?.calendar?.babaSelection;
  const explicitSelection = year >= FIRST_EXPLICIT_HOLIDAY_YEAR;
  // 200% 적용 여부(effective)는 holidays-policy.ts의 공통 함수로만 판정한다 —
  // 근태 API(loadHolidaysForMonth)와 다른 기준으로 재구현하지 않는다.
  const groupSizes = countHolidayGroupSizes(holidays);
  const selectableGroups: Array<{ group: string; label: string; items: StoreHoliday[] }> = [];
  {
    const byGroup = new Map<string, StoreHoliday[]>();
    for (const holiday of explicitSelection ? [] : holidays) {
      const list = byGroup.get(holiday.holidayGroup) ?? [];
      list.push(holiday);
      byGroup.set(holiday.holidayGroup, list);
    }
    for (const [group, items] of byGroup) {
      if (items.length < 2) continue;
      const sorted = [...items].sort((a, b) => a.holidayDate.localeCompare(b.holidayDate));
      const fallbackName = props.lang === "vi" ? sorted[0].nameVi : sorted[0].nameKo;
      selectableGroups.push({
        group,
        label: getHolidayGroupLabel(group, props.lang, fallbackName),
        items: sorted,
      });
    }
  }

  const selectedCount = babaSelection?.premiumDates.length ?? (explicitSelection ? holidays : selectableGroups.flatMap(group => group.items))
    .filter(holiday => holiday.internalPayMultiplier === 2).length;
  const reviewBanner = data?.calendar?.needsReview === true && explicitSelection;
  const canRevise = canMutate && explicitSelection && data?.calendar?.draft === true &&
    (year > storeToday.year || year === storeToday.year && Boolean(babaSelection));

  return (
    <>
      {reminderActive || reviewBanner ? (
        <div style={styles.holidayBanners} data-testid="holiday-banners">
        {reminderActive && reminderData ? <WorkBanner lang={props.lang} kind={reminderData.capabilities.mutate ? "pending" : "info"}
          title={t.reminderTitle.replace("{year}", String(reminderData.year))}
          action={reminderData.capabilities.mutate ? (
            <button type="button" style={styles.smallPrimary} onClick={() => {
              selectYear(reminderData.year);
              setFocusYear(reminderData.year);
            }}>{t.checkHolidayYear}</button>
          ) : null}
        /> : null}
        {reviewBanner ? <WorkBanner lang={props.lang} kind={canMutate ? "pending" : "info"}
          title={props.lang === "ko" ? "공휴일 공식 발표 확인 필요" : "Cần xác minh công bố ngày lễ"}
          action={<a href="#holiday-official-review" style={styles.smallPrimary}>{t.checkHolidayYear}</a>} /> : null}
        </div>
      ) : null}
      {nextYear !== null && nextYear !== year && !writeStatus(nextYear)?.pending &&
        (reminder?.status === "unavailable" || (!reminder && writeStatus(nextYear)?.needsRead)) ? (
          <p role="status" style={styles.muted}>
            {unavailableText(nextYear)} <button type="button" style={styles.smallPrimary} onClick={() => void load(nextYear)}>{t.reloadHolidays}</button>
          </p>
        ) : null}

      <section ref={yearCard} tabIndex={-1} style={styles.card} data-testid="holiday-year-card">
        <div style={{ ...styles.cardHeader, marginBottom: 8 }}>
          <CardTitle icon="📅">
            {t.holidaysTitle}
            {data?.calendar && !loading ? (
              <span style={styles.countPill}>{t.holidayCount.replace("{n}", String(holidays.length))}</span>
            ) : null}
          </CardTitle>
          <div style={styles.yearStepper}>
            <button
              type="button"
              style={styles.yearNavButton}
              aria-label={t.prevYear}
              onClick={() => selectYear(year - 1)}
            >
              ‹
            </button>
            <span style={styles.yearLabel}>
              {t.holidaysYearPrefix}
              {year}
              {t.holidaysYearSuffix}
            </span>
            <button
              type="button"
              style={styles.yearNavButton}
              aria-label={t.nextYear}
              onClick={() => selectYear(year + 1)}
            >
              ›
            </button>
          </div>
        </div>

        {error ? <p role="alert" style={styles.error}>{error}</p> : null}
        {loading ? (
          <p style={styles.holidayLoading}>{t.loading}</p>
        ) : !data ? (
          <p role={selected?.status === "unavailable" ? "alert" : "status"} style={styles.muted}>
            <span>{targetWrite?.pending ? t.operationPolicySaving
              : selected?.status === "unavailable" ? t.holidaysFailed : unavailableText(year)}</span>{" "}
            {!targetWrite?.pending ? <button type="button" style={styles.smallPrimary} onClick={() => void load(year)}>{t.reloadHolidays}</button> : null}
          </p>
        ) : holidayYearNotPrepared(data) ? (
          <div style={styles.holidayEmptyState}>
            {!(reminderActive && nextYear === year) ? <p style={styles.muted}>
              {t.notPreparedPrefix}
              {year}
              {t.notPreparedSuffix}
            </p> : null}
            {canMutate ? (
              <button type="button" style={ui.button} onClick={() => setPrepareOpen({ year })}>
                {`${t.prepareButtonPrefix}${year}${t.prepareButtonSuffix}`}
              </button>
            ) : null}
          </div>
        ) : holidays.length ? (
          <ul style={styles.holidayList} data-testid="holiday-list">
            {holidays.map((holiday) => {
              const effective = !babaSelection && isBabaPremiumHoliday(
                holiday,
                groupSizes.get(holiday.holidayGroup) ?? 0
              );
              return (
                <li key={holiday.id} style={styles.holidayItem}>
                  <span style={styles.holidayDate}>{monthDay(holiday.holidayDate)}</span>
                  <span style={effective ? styles.holidayNameActive : styles.holidayName}>
                    {props.lang === "vi" ? holiday.nameVi : holiday.nameKo}
                  </span>
                  {effective ? <span style={styles.premiumBadge} data-premium="">200%</span> : null}
                </li>
              );
            })}
          </ul>
        ) : <p style={styles.muted}>{props.lang === "ko" ? "공식 공휴일 확인 대기" : "Chờ xác minh ngày lễ chính thức"}</p>}
        {babaSelection ? <section aria-label={props.lang === "ko" ? "BABA 선택 일정" : "Lịch BABA đã chọn"}>
          <h3 style={styles.groupHeading}>{props.lang === "ko" ? "BABA 선택 일정" : "Lịch BABA đã chọn"}</h3>
          <ul style={styles.holidayList} data-testid="baba-holiday-list">
            {babaSelection.rows.map(row => <li key={row.date} style={styles.holidayItem}>
              <span style={styles.holidayDate}>{monthDay(row.date)}</span>
              <span>{props.lang === "ko" ? row.nameKo : row.nameVi}</span>
              {babaSelection.premiumDates.includes(row.date)
                ? (data?.calendar?.confirmed ? <span style={styles.premiumBadge} data-premium="">200%</span> : <span>ON</span>)
                : null}
            </li>)}
          </ul>
        </section> : null}
        {!loading && !babaSelection && holidays.some((holiday) => isBabaPremiumHoliday(holiday, groupSizes.get(holiday.holidayGroup) ?? 0)) ? (
          <p style={styles.legend}>{t.premiumLegend}</p>
        ) : null}
        {canRevise && data ? <button type="button" style={{ ...styles.smallPrimary, marginTop: 8 }}
          onClick={() => setPrepareOpen({ year, draft: data })}>
          {year === storeToday.year ? (props.lang === "ko" ? "초안 지급 선택 수정" : "Sửa lựa chọn phụ cấp")
            : (props.lang === "ko" ? "초안 일정 수정" : "Sửa lịch dự kiến")}
        </button> : null}
      </section>

      {data?.calendar && explicitSelection ? (
        <HolidayOfficialReview
          key={year}
          lang={props.lang}
          calendar={data.calendar}
          review={data.review}
          canMutate={canMutate}
          onSave={async (body) => {
            const startedIn = selection.current;
            setWriteError(null);
            try {
            await writeHoliday(year, "/api/admin/store-settings/holidays/review", body);
            } catch (reason) {
              if (currentScope() && selection.current === startedIn) setWriteError({ year, kind: "unknown" });
              throw reason;
            }
          }}
        />
      ) : null}

      {(babaSelection ? babaSelection.rows.length > 0 : explicitSelection ? holidays.length > 0 : selectableGroups.length > 0) ? (
        <section style={styles.card}>
          <Disclosure
            title={t.operationPolicyTitle}
            icon="✨"
            summary={<span style={styles.pill}>{t.selectedDays.replace("{n}", String(selectedCount))}</span>}
            open={policyOpen}
            onToggle={() => setPolicyOpen((value) => !value)}
            testId="holiday-policy-toggle"
            flush
          />
          {policyOpen ? (
            <div style={styles.editBody} data-testid="holiday-policy-body">
              <p style={styles.help}>{t.operationPolicyDescription}</p>
              {explicitSelection ? <p style={styles.help}>{props.lang === "ko"
                ? "날짜별 선택은 공식 확정 후 내부 추가수당에 반영됩니다. 법정 지급 의무는 별도로 유지됩니다."
                : "Lựa chọn từng ngày chỉ áp dụng cho phụ cấp nội bộ sau khi xác nhận chính thức. Nghĩa vụ trả lương theo luật vẫn áp dụng."}</p> : null}
              {explicitSelection ? (
                <div style={styles.holidaySelectionList}>
                  {babaSelection ? babaSelection.rows.map(row => (
                    <HolidayPayRow key={row.date} date={row.date} name={props.lang === "ko" ? row.nameKo : row.nameVi}
                      selected={babaSelection.premiumDates.includes(row.date)}
                      disabled={busyHolidayId !== null || !canMutate}
                      onToggle={() => void toggleBabaPremium(row.date, !babaSelection.premiumDates.includes(row.date))} />
                  )) : holidays.map(holiday => (
                    <HolidayPayRow key={holiday.id} date={holiday.holidayDate}
                      name={props.lang === "ko" ? holiday.nameKo : holiday.nameVi}
                      selected={holiday.internalPayMultiplier === 2}
                      disabled={busyHolidayId !== null || !canMutate} onToggle={() => void toggleHoliday(holiday)} />
                  ))}
                </div>
              ) : selectableGroups.map((groupEntry) => (
                <div key={groupEntry.group} style={styles.holidayGroupBlock}>
                  <h3 style={styles.groupHeading}>
                    {groupEntry.label} · {groupEntry.items.length}{t.dayCountSuffix}
                  </h3>
                  <div style={styles.holidayToggleGrid}>
                    {groupEntry.items.map((holiday) => {
                      const active = holiday.internalPayMultiplier === 2;
                      const isBusy = busyHolidayId === holiday.id;
                      const disabled = busyHolidayId !== null || !canMutate;
                      return (
                        <button
                          key={holiday.id}
                          type="button"
                          disabled={disabled}
                          aria-pressed={active}
                          onClick={() => toggleHoliday(holiday)}
                          style={{
                            ...styles.holidayToggleButton,
                            ...(active ? styles.holidayToggleButtonActive : null),
                            cursor: disabled ? "not-allowed" : "pointer",
                            opacity: disabled && !isBusy ? 0.6 : 1,
                          }}
                        >
                          {isBusy ? t.operationPolicySaving : monthDay(holiday.holidayDate)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {prepareOpen !== null ? (
        <PrepareHolidayYearModal
          key={prepareOpen.year}
          lang={props.lang}
          year={prepareOpen.year}
          draft={prepareOpen.draft?.calendar?.babaSelection?.rows ?? prepareOpen.draft?.holidays.map(row => ({
            date: row.holidayDate, code: row.holidayCode,
          }))}
          draftPremiumDates={prepareOpen.draft?.calendar?.babaSelection?.premiumDates ??
            prepareOpen.draft?.holidays.filter(row => row.internalPayMultiplier === 2).map(row => row.holidayDate)}
          lockDates={Boolean(prepareOpen.draft && prepareOpen.year <= storeToday.year)}
          onCancel={() => setPrepareOpen(null)}
          canSubmit={canMutate}
          onPrepare={async (payload) => {
            const startedIn = selection.current;
            const draft = prepareOpen.draft;
            const url = draft ? "/api/admin/store-settings/holidays/revise-year" : "/api/admin/store-settings/holidays/prepare-year";
            await writeHoliday(prepareOpen.year, url, { year: prepareOpen.year, ...payload,
              ...(draft ? { revision: draft.calendar?.revision ?? null } : {}) });
            if (currentScope() && selection.current === startedIn) setPrepareOpen(null);
          }}
        />
      ) : null}
    </>
  );
}

// 연도만으로 고정일/음력일을 계산하고, 법적으로 가능한 Tet/국경일 구성만 선택한다.
// 같은 순수 helper를 API에서도 다시 실행하므로 클라이언트 계산값은 저장에 신뢰하지 않는다.
function HolidayOfficialReview({ lang, calendar, review, canMutate, onSave }: {
  lang: "ko" | "vi";
  calendar: StoreHolidayCalendar;
  review: HolidaysApiData["review"];
  canMutate: boolean;
  onSave: (body: object) => Promise<void>;
}) {
  const [sourceUrl, setSourceUrl] = useState("");
  const [publishedAt, setPublishedAt] = useState("");
  const [officialDates, setOfficialDates] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const ko = lang === "ko";
  const dateTime = (value: string) => new Intl.DateTimeFormat(lang, {
    timeZone: "Asia/Ho_Chi_Minh", dateStyle: "short", timeStyle: "short",
  }).format(new Date(value));
  const sourceLink = (source: string) => URL.parse(source)?.protocol === "https:"
    ? <a href={source} target="_blank" rel="noreferrer">{source}</a> : source;

  return (
    <section id="holiday-official-review" style={{ ...styles.card, overflowWrap: "anywhere" }}>
      <h3>{ko ? "공식 발표 확인" : "Xác minh công bố chính thức"}</h3>
      <p>{calendar.needsReview ? (ko ? "공식 발표 확인 필요" : "Cần xác minh công bố chính thức")
        : (ko ? "확정" : "Đã xác nhận")}</p>
      {calendar.confirmed && calendar.sourceUrl && calendar.confirmedAt ? (
        <p>{ko ? "현재 확정 근거" : "Căn cứ đã xác nhận"} · {sourceLink(calendar.sourceUrl)}<br />
          {ko ? "발표일" : "Ngày công bố"} {calendar.sourcePublishedAt} · {ko ? "확인" : "Xác minh"} {dateTime(calendar.confirmedAt)} · #{calendar.confirmedBy}
        </p>
      ) : null}
      {!review?.available ? (
        <p>{ko ? "공식 확인 기록 기능은 운영 DB 적용 후 사용할 수 있습니다."
          : "Có thể ghi nhận xác minh sau khi cập nhật cơ sở dữ liệu vận hành."}</p>
      ) : canMutate ? (
        <form onSubmit={async (event) => {
          event.preventDefault();
          if (saving) return;
          setSaving(true);
          setFailed(false);
          try {
            await onSave({ year: calendar.year, revision: calendar.revision, sourceUrl: sourceUrl.trim(),
              publishedAt, dates: officialDates.trim().split(/[\s,]+/) });
          } catch {
            setFailed(true);
          } finally {
            setSaving(false);
          }
        }} style={styles.editBody}>
          <label>{ko ? "공식 출처 URL" : "URL nguồn chính thức"}<br />
            <input type="url" required maxLength={2048} value={sourceUrl} onChange={e => setSourceUrl(e.target.value)} />
          </label>
          <label>{ko ? "발표일" : "Ngày công bố"}<br />
            <input type="date" required value={publishedAt} onChange={e => setPublishedAt(e.target.value)} />
          </label>
          <label>{ko ? "공식 법정공휴일 날짜 전체 (YYYY-MM-DD, 줄바꿈 또는 쉼표)" :
            "Tất cả ngày nghỉ lễ theo luật trong công bố (YYYY-MM-DD, xuống dòng hoặc dấu phẩy)"}<br />
            <textarea required rows={4} maxLength={500} value={officialDates} onChange={e => setOfficialDates(e.target.value)} />
          </label>
          <p>{ko ? "날짜가 일치하면 확정하고, 차이가 있으면 확인 이력에 남깁니다."
            : "Xác nhận khi các ngày trùng khớp. Nếu có chênh lệch, lưu vào lịch sử xác minh."}</p>
          <button type="submit" style={ui.button} disabled={saving}>{ko ? "비교 후 확인 기록" : "So sánh và ghi nhận"}</button>
          {failed ? <p role="alert">{ko ? "확인 결과를 저장하지 못했습니다. 날짜와 현재 상태를 다시 확인해 주세요."
            : "Không thể lưu xác minh. Vui lòng kiểm tra lại ngày và trạng thái hiện tại."}</p> : null}
        </form>
      ) : null}
      {review?.reviews.length ? (
        <details open={calendar.needsReview}>
          <summary>{ko ? "최근 확인 이력" : "Lịch sử xác minh gần đây"}</summary>
          <ul>
            {review.reviews.map(item => {
              const missing = item.calculated_dates.filter(date => !item.official_dates.includes(date));
              const extra = item.official_dates.filter(date => !item.calculated_dates.includes(date));
              return <li key={item.id}>
                {dateTime(item.verified_at)} · #{item.verified_by} · {item.outcome === "confirmed"
                  ? (ko ? "확정" : "Đã xác nhận") : (ko ? "날짜 차이" : "Chênh lệch ngày")}<br />
                {ko ? "발표일" : "Ngày công bố"} {item.source_published_at} · {sourceLink(item.source_url)}
                {missing.length ? <div>{ko ? "계산에만 포함" : "Chỉ có trong lịch tính"} · {missing.join(", ")}</div> : null}
                {extra.length ? <div>{ko ? "공식 발표에만 포함" : "Chỉ có trong công bố"} · {extra.join(", ")}</div> : null}
              </li>;
            })}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

function HolidayPayRow({ date, name, selected, disabled, onToggle }: {
  date: string;
  name: string;
  selected: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <div style={styles.holidayPayRow}>
      <span style={styles.holidayDate}>{monthDay(date)}</span>
      <span>{name}</span>
      <button type="button" aria-label={`${monthDay(date)} ${name}`} aria-pressed={selected} disabled={disabled}
        onClick={onToggle} style={{ ...styles.holidayToggleButton, ...styles.holidayPayToggle,
          ...(selected ? styles.holidayToggleButtonActive : null) }}>
        {selected ? "ON" : "OFF"}
      </button>
    </div>
  );
}

function HolidayDateButtons({ lang, title, dates, selected, required, disabled, onToggle }: {
  lang: "ko" | "vi";
  title: string;
  dates: string[];
  selected: string[];
  required?: number;
  disabled: boolean;
  onToggle: (date: string) => void;
}) {
  const months = [...new Set(dates.map(date => date.slice(0, 7)))];
  const monthLabel = new Intl.DateTimeFormat(lang === "ko" ? "ko-KR" : "vi-VN", { month: "long", timeZone: "UTC" });
  return (
    <div role="group" aria-label={title} style={styles.holidayDateChoices}>
      {months.map((month, index) => (
        <div key={month}>
          <h3 style={styles.modalSectionTitle}>{title} · {monthLabel.format(new Date(`${month}-01T00:00:00Z`))}</h3>
          {index === 0 ? <p aria-live="polite" style={styles.help}>{lang === "ko"
            ? `${selected.length}${required ? `/${required}` : ""}일 선택`
            : `Đã chọn ${selected.length}${required ? `/${required}` : ""} ngày`}</p> : null}
          <div style={styles.holidayDayGrid}>
            {dates.filter(date => date.startsWith(month)).map(date => {
              const active = selected.includes(date);
              return <button key={date} type="button" aria-label={date} aria-pressed={active} disabled={disabled}
                onClick={() => onToggle(date)} style={{ ...styles.holidayDayButton,
                  ...(active ? styles.holidayToggleButtonActive : null) }}>{date.slice(8)}</button>;
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function PrepareHolidayYearModal(props: {
  lang: "ko" | "vi";
  year: number;
  draft?: Array<{ date: string; code: string }>;
  draftPremiumDates?: string[];
  lockDates?: boolean;
  onCancel: () => void;
  canSubmit: boolean;
  onPrepare: (selection: { tetDates: string[]; nationalDates: string[]; premiumDates: string[] }
    | { tetOption: TetOption; nationalDayOption: NationalDayOption }) => Promise<void>;
}) {
  const t = copy[props.lang];
  const ko = props.lang === "ko";
  const choices = getVietnamHolidayChoices(props.year);
  const possibleTetDates = [...new Set(choices.tetOptions.flatMap(option => option.dates))].sort();
  const possibleNationalDates = [...new Set(choices.nationalDayOptions.flatMap(option => option.dates))].sort();
  const [tetDates, setTetDates] = useState(() => props.draft?.filter(row => row.code === "TET").map(row => row.date) ?? []);
  const [nationalDates, setNationalDates] = useState(() => props.draft?.filter(row => row.code === "NATIONAL_DAY").map(row => row.date) ?? []);
  const [premiumDates, setPremiumDates] = useState(() => props.draftPremiumDates ?? []);
  const baba = props.year >= FIRST_EXPLICIT_HOLIDAY_YEAR;
  const { tetOption, nationalDayOption } = matchVietnamHolidayDates(props.year, tetDates, nationalDates);
  const fixedRows = buildHolidayManifest(props.year).filter(row => row.code !== "NATIONAL_DAY");
  const proposed = baba ? buildBabaHolidaySelection(props.year, tetDates, nationalDates)
    : tetOption && nationalDayOption ? buildHolidayManifest(props.year, tetOption, nationalDayOption) : null;
  const originalDates = props.draft?.map(row => row.date) ?? [];
  const added = proposed?.filter(row => !originalDates.includes(row.date)).map(row => row.date) ?? [];
  const removed = proposed ? originalDates.filter(date => !proposed.some(row => row.date === date)) : [];
  const changed = added.length + removed.length > 0;
  const [accepted, setAccepted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const labelDate = (date: string) => ko ? date.slice(5).replace("-", "/") : `${date.slice(8)}/${date.slice(5, 7)}`;
  const title = props.draft ? (ko ? "초안 일정 수정" : "Sửa lịch dự kiến") : t.prepareModalTitle;
  const payRows = baba ? proposed ?? fixedRows : [];
  const paidDates = payRows.map(row => row.date).filter(date => premiumDates.includes(date));
  const previousPremiumDates = props.draftPremiumDates ?? [];
  const premiumChanged = paidDates.length !== previousPremiumDates.length || paidDates.some(date => !previousPremiumDates.includes(date));

  const canSubmit = props.canSubmit && Boolean(proposed) && !submitting && (!props.draft || (changed ? accepted : premiumChanged));

  const toggleDate = (date: string, dates: string[]) => dates.includes(date)
    ? dates.filter(item => item !== date) : [...dates, date];
  function changeDate(date: string, dates: string[], setDates: (dates: string[]) => void) {
    setDates(toggleDate(date, dates));
    if (dates.includes(date)) setPremiumDates(current => current.filter(item => item !== date));
    setAccepted(false);
  }

  async function submit() {
    if (!canSubmit) return;
    setSubmitting(true);
    setError("");
    try {
      if (baba) await props.onPrepare({ tetDates, nationalDates, premiumDates: paidDates });
      else if (tetOption && nationalDayOption) await props.onPrepare({ tetOption, nationalDayOption });
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : "";
      setError(code === "YEAR_ALREADY_EXISTS" ? t.prepareYearExists
        : code === "SCHEMA_UNAVAILABLE" ? (ko ? "운영 DB 적용 후 공휴일을 저장할 수 있습니다."
          : "Có thể lưu lịch ngày lễ sau khi cập nhật cơ sở dữ liệu vận hành.")
        : code === "STALE_REVISION" || code === "CALENDAR_LOCKED" ? (ko ? "일정이 변경되었거나 확정됐습니다. 닫고 다시 조회해 주세요."
          : "Lịch đã thay đổi hoặc được xác nhận. Hãy đóng và tải lại.")
        : code === "FORBIDDEN" ? t.holidaysFailed
        : code === "INVALID_PREPARE_REQUEST" || code === "INVALID_DATES" || code === "INVALID_NATIONAL_DAY_ADJACENT"
          ? t.prepareInvalid : t.prepareFailed);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={submitting ? undefined : props.onCancel}
      style={styles.modalOverlay}
    >
      <div onClick={(event) => event.stopPropagation()} style={styles.modalBox}>
        <h2 style={styles.modalTitle}>
          {title} · {props.year}
        </h2>

        {error ? <p role="alert" style={styles.error}>{error}</p> : null}
        {baba ? <p style={styles.help}>{ko ? "BABA 운영 날짜를 선택합니다. 공식 법정공휴일은 발표 확인에서 별도로 확정합니다."
          : "Chọn ngày áp dụng tại BABA. Ngày nghỉ lễ theo luật được xác nhận riêng theo công bố chính thức."}</p> : null}

        {payRows.length === 0 ? <>
          <h3 style={styles.modalSectionTitle}>{ko ? "자동 지정일" : "Ngày được xác định tự động"}</h3>
          <ul style={styles.holidayList}>
            {fixedRows.map((holiday) => (
            <li key={`${holiday.date}:${holiday.code}`} style={styles.holidayItem}>
              <span style={styles.holidayDate}>{labelDate(holiday.date)}</span>
              <span>{props.lang === "vi" ? holiday.nameVi : holiday.nameKo}</span>
            </li>
            ))}
          </ul>
        </> : null}

        <HolidayDateButtons lang={props.lang} title={ko ? "음력설" : "Tết"} dates={possibleTetDates}
          selected={tetDates} required={baba ? undefined : 5} disabled={submitting || !!props.lockDates} onToggle={date => changeDate(date, tetDates, setTetDates)} />
        {!baba && tetDates.length >= 5 && !tetOption ? <p role="status" style={styles.error}>{ko
          ? "설날을 포함하는 허용된 연속 5일을 선택해 주세요."
          : "Chọn 5 ngày liên tiếp hợp lệ, bao gồm ngày mùng 1 Tết."}</p> : null}

        <HolidayDateButtons lang={props.lang} title={ko ? "국경일" : "Quốc khánh"} dates={possibleNationalDates}
          selected={nationalDates} required={baba ? undefined : 2} disabled={submitting || !!props.lockDates} onToggle={date => changeDate(date, nationalDates, setNationalDates)} />
        {!baba && nationalDates.length >= 2 && !nationalDayOption ? <p role="status" style={styles.error}>{ko
          ? "9월 2일과 인접한 하루를 선택해 주세요." : "Chọn ngày 2/9 và một ngày liền kề."}</p> : null}

        {payRows.length > 0 ? (
          <section data-testid="holiday-prepare-premiums">
            <h3 style={styles.modalSectionTitle}>{ko ? "200% 추가수당 지급 설정" : "Cài đặt phụ cấp nội bộ 200%"}</h3>
            <p style={styles.help}>{ko ? "공식 확정 후 내부 추가수당에 반영됩니다. 법정 지급 의무는 별도로 유지됩니다."
              : "Phụ cấp nội bộ áp dụng sau khi xác nhận chính thức. Nghĩa vụ trả lương theo luật vẫn áp dụng."}</p>
            <div style={styles.holidaySelectionList}>
              {payRows.map(row => <HolidayPayRow key={row.date} date={row.date} name={ko ? row.nameKo : row.nameVi}
                selected={premiumDates.includes(row.date)} disabled={submitting}
                onToggle={() => setPremiumDates(current => toggleDate(row.date, current))} />)}
            </div>
          </section>
        ) : null}

        {props.draft && proposed ? (
          <section aria-label={ko ? "변경 전후 비교" : "So sánh thay đổi"}>
            <p style={styles.help}>{ko ? "기존 일정에서 제외" : "Bỏ khỏi lịch hiện tại"} · {removed.map(labelDate).join(", ") || "—"}</p>
            <p style={styles.help}>{ko ? "새 일정에 추가" : "Thêm vào lịch mới"} · {added.map(labelDate).join(", ") || "—"}</p>
            {changed ? <button type="button" style={{ ...styles.holidayToggleButton, ...(accepted ? styles.holidayToggleButtonActive : null) }}
              aria-pressed={accepted} disabled={submitting} onClick={() => setAccepted(value => !value)}>
              {ko ? "변경 날짜를 확인했습니다" : "Tôi đã kiểm tra các ngày thay đổi"}
            </button> : null}
          </section>
        ) : null}

        <div style={styles.modalActions}>
          <button
            type="button"
            style={{ ...ui.subButton, width: "auto", flex: 1 }}
            disabled={submitting}
            onClick={props.onCancel}
          >
            {t.prepareCancel}
          </button>
          <button
            type="button"
            style={{ ...ui.button, width: "auto", flex: 1 }}
            disabled={!canSubmit}
            onClick={submit}
          >
            {submitting ? t.prepareSaving : props.draft ? (ko ? "변경 저장" : "Lưu thay đổi") : t.prepareSubmit}
          </button>
        </div>
      </div>
    </div>
  );
}

function ConfirmScheduleModal(props: {
  lang: "ko" | "vi";
  effective: string;
  hours: StoreBusinessHour[];
  cutoff: string;
  lateGrace: number;
  earlyLeaveGrace: number;
  missingCheckoutGrace: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = copy[props.lang];
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(props.busy);
  busyRef.current = props.busy;

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busyRef.current) props.onCancel();
    };
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", handleKeyDown);
    confirmButtonRef.current?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handleKeyDown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hourGroups = groupStoreHours(props.hours);
  const weekdayLabel = (weekday: number) => weekdayNames[props.lang][weekday];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t.confirmScheduleTitle}
      onClick={props.busy ? undefined : props.onCancel}
      style={styles.modalOverlay}
    >
      <div
        onClick={(event) => event.stopPropagation()}
        style={styles.modalBox}
      >
        <h2 style={styles.modalTitle}>{t.confirmScheduleTitle}</h2>
        <p style={styles.modalBody}>{t.confirmScheduleBody1}</p>
        <p style={styles.modalBody}>{t.confirmScheduleBody2}</p>

        <div style={styles.modalHoursRow}>
          <span>{t.effective}</span>
          <strong>{props.effective}</strong>
        </div>

        <h3 style={styles.modalSectionTitle}>{t.confirmHoursSection}</h3>
        <div style={styles.modalHoursList}>
          {hourGroups.map((group) => (
            <div key={group.weekdays.join("-")} style={styles.modalHoursRow}>
              <span>
                {group.weekdays.length > 1
                  ? `${weekdayLabel(group.weekdays[0])}~${weekdayLabel(group.weekdays[group.weekdays.length - 1])}`
                  : weekdayLabel(group.weekdays[0])}
              </span>
              <span>
                {group.isClosed
                  ? t.closed
                  : `${group.openTime}~${group.closeTime}`}
              </span>
            </div>
          ))}
          <div style={styles.modalHoursRow}>
            <span>{t.cutoff}</span>
            <span>{props.cutoff}</span>
          </div>
        </div>

        <h3 style={styles.modalSectionTitle}>{t.confirmAttendanceSection}</h3>
        <div style={styles.modalHoursList}>
          <div style={styles.modalHoursRow}>
            <span>{t.lateGrace}</span>
            <span>{props.lateGrace}{t.minutes}</span>
          </div>
          <div style={styles.modalHoursRow}>
            <span>{t.earlyLeaveGrace}</span>
            <span>{props.earlyLeaveGrace}{t.minutes}</span>
          </div>
          <div style={styles.modalHoursRow}>
            <span>{t.missingCheckoutGrace}</span>
            <span>{props.missingCheckoutGrace}{t.minutes}</span>
          </div>
        </div>

        <div style={styles.modalActions}>
          <button
            type="button"
            style={{ ...ui.subButton, width: "auto", flex: 1 }}
            disabled={props.busy}
            onClick={props.onCancel}
          >
            {t.modalCancel}
          </button>
          <button
            ref={confirmButtonRef}
            type="button"
            style={{ ...ui.button, width: "auto", flex: 1 }}
            disabled={props.busy}
            onClick={props.onConfirm}
          >
            {props.busy ? t.saving : t.modalConfirm}
          </button>
        </div>
      </div>
    </div>
  );
}

function SettingCard(props: {
  title: string;
  setting: StoreSetting | null;
  lang: "ko" | "vi";
}) {
  return (
    <section style={styles.card}>
      <div style={styles.cardHeader}>
        <CardTitle icon="🕒">{props.title}</CardTitle>
        {props.setting ? <StatusPill tone="active">{copy[props.lang].statusActive}</StatusPill> : null}
      </div>
      {props.setting ? (
        <SettingBody setting={props.setting} lang={props.lang} />
      ) : (
        <p style={styles.muted}>-</p>
      )}
    </section>
  );
}

// 운영시간 요약: 적용일·변경번호·시간대는 한 줄 보조 정보, 본문은 같은 시간대
// 요일을 묶은 운영시간과 영업일 마감 시간만 보여 준다.
function SettingBody(props: {
  setting: StoreSetting;
  lang: "ko" | "vi";
}) {
  const t = copy[props.lang];
  return (
    <div>
      <MetaLine>
        <CompactMetric
          label={t.metaEffective}
          value={shortDate(props.setting.effectiveFromBusinessDate)}
        />
        <CompactMetric label={t.metaRevision} value={String(props.setting.revision)} />
        <CompactMetric label={t.metaTimezone} value={props.setting.timezone} />
      </MetaLine>
      <HoursSummary
        hours={props.setting.hours}
        cutoff={props.setting.businessDayCutoffTime}
        lang={props.lang}
      />
    </div>
  );
}

function weekdayRangeLabel(weekdays: number[], lang: "ko" | "vi") {
  const names = weekdayNames[lang];
  return weekdays.length > 1
    ? `${names[weekdays[0]]}~${names[weekdays[weekdays.length - 1]]}`
    : names[weekdays[0]];
}

function HoursSummary(props: {
  hours: StoreBusinessHour[];
  cutoff: string;
  lang: "ko" | "vi";
}) {
  const t = copy[props.lang];
  return (
    <div style={styles.summaryList}>
      {groupStoreHours(props.hours).map((group) => (
        <div key={group.weekdays.join("-")} style={styles.summaryRow}>
          <span
            style={{
              ...styles.summaryLabel,
              color: group.weekdays.length === 1 ? weekdayColor(group.weekdays[0]) : styles.summaryLabel.color,
            }}
          >
            {weekdayRangeLabel(group.weekdays, props.lang)}
          </span>
          <strong style={styles.summaryValue}>
            {group.isClosed ? t.closed : `${group.openTime}–${group.closeTime}`}
          </strong>
        </div>
      ))}
      <div style={{ ...styles.summaryRow, ...styles.summaryRowLast }}>
        <span style={styles.summaryLabel}>{t.cutoff}</span>
        <strong style={styles.summaryValue}>{props.cutoff}</strong>
      </div>
    </div>
  );
}

function PolicyMetrics(props: {
  policy: StoreSetting["attendancePolicy"];
  lang: "ko" | "vi";
  testId?: string;
}) {
  const t = copy[props.lang];
  const items: Array<[string, number]> = [
    [t.lateGrace, props.policy.lateGraceMinutes],
    [t.earlyLeaveGrace, props.policy.earlyLeaveGraceMinutes],
    [t.missingCheckoutGrace, props.policy.missingCheckoutGraceMinutes],
  ];
  return (
    <div style={styles.metaGrid3} data-testid={props.testId}>
      {items.map(([label, value]) => (
        <div key={label} style={styles.metric} data-metric>
          <span style={styles.metricLabel}>{label}</span>
          <strong style={styles.metricValue}>
            {value}
            <span style={styles.metricUnit}>{t.minutes}</span>
          </strong>
        </div>
      ))}
    </div>
  );
}

function AttendanceScheduledBody(props: {
  setting: StoreSetting;
  lang: "ko" | "vi";
}) {
  const t = copy[props.lang];
  return (
    <div>
      <MetaLine>
        <CompactMetric label={t.metaEffective} value={shortDate(props.setting.effectiveFromBusinessDate)} />
        <CompactMetric label={t.metaRevision} value={String(props.setting.revision)} />
      </MetaLine>
      <PolicyMetrics policy={props.setting.attendancePolicy} lang={props.lang} />
    </div>
  );
}

// 카드 안의 접이식 행(편집 영역·이력·정책). 펼침 여부는 호출하는 쪽 state가
// 가지므로 접어도 입력값(페이지 state)은 그대로 남는다.
function Disclosure(props: {
  title: string;
  icon?: string;
  summary?: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  testId?: string;
  flush?: boolean;
}) {
  return (
    <button
      type="button"
      style={{ ...styles.disclosure, ...(props.flush ? styles.disclosureFlush : null) }}
      aria-expanded={props.open}
      data-testid={props.testId}
      onClick={props.onToggle}
    >
      <span style={{ ...styles.disclosureTitle, ...(props.icon ? styles.disclosureTitleCard : null) }}>
        {props.icon ? <span style={styles.titleIcon} aria-hidden="true">{props.icon}</span> : null}
        {props.title}
      </span>
      <span style={styles.disclosureRight}>
        {props.summary}
        <ChevronIcon open={props.open} />
      </span>
    </button>
  );
}

// 카드 제목: 기존 BABA 설정 화면처럼 작은 이모지 하나로 구분하고, 스크린리더에는 제목만 읽힌다.
function CardTitle(props: { icon: string; children: React.ReactNode }) {
  return (
    <h2 style={styles.cardTitle}>
      <span style={styles.titleIcon} aria-hidden="true">{props.icon}</span>
      {props.children}
    </h2>
  );
}

function StatusPill(props: { tone: "active" | "pending" | "none"; children: React.ReactNode }) {
  const tone = props.tone === "active" ? styles.pillActive : props.tone === "pending" ? styles.pillPending : null;
  return (
    <span style={{ ...styles.pill, ...tone }} data-status={props.tone}>
      {props.tone === "none" ? null : (
        <span
          style={{ ...styles.pillDot, background: props.tone === "active" ? "#16a34a" : "#d97706" }}
          aria-hidden="true"
        />
      )}
      {props.children}
    </span>
  );
}

// 운영시간·근태 탭 공통 예약 상태: 예약 없음(회색) / 예약 대기(주황) + 선택적인 취소 버튼.
function ScheduleStatus(props: { scheduled: boolean; lang: "ko" | "vi"; children?: React.ReactNode }) {
  const t = copy[props.lang];
  return (
    <span style={styles.headerAside}>
      <StatusPill tone={props.scheduled ? "pending" : "none"}>
        {props.scheduled ? t.statusPending : t.scheduledNone}
      </StatusPill>
      {props.children}
    </span>
  );
}

function MetaLine(props: { children: React.ReactNode }) {
  return <div style={styles.metaLine}>{props.children}</div>;
}

// 적용일·변경번호·시간대 같은 보조 정보. 본문보다 작고 흐린 "라벨 값" 한 쌍.
function CompactMetric(props: { label: string; value: string }) {
  return (
    <span style={styles.metaItem}>
      <span>{props.label}</span>
      <strong style={styles.metaValue}>{props.value}</strong>
    </span>
  );
}

function CompactField(props: { label: string; children: React.ReactNode }) {
  return (
    <label style={styles.compactLabel}>
      <span>{props.label}</span>
      {props.children}
    </label>
  );
}

// 근태설정 숫자 input: 값이 정확히 0일 때만 포커스 시 비우고, blur 시 여전히
// 비어 있으면 0으로 되돌린다. 실제 숫자 state(payload/validation에 쓰이는 값)는
// 항상 그대로 유지되고 표시(value)만 바뀌므로 저장 로직에는 영향이 없다.
function GraceMinutesInput(props: {
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <input
      type="number"
      min={props.min}
      max={props.max}
      step={1}
      required
      style={styles.input}
      value={focused && props.value === 0 ? "" : props.value}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onChange={(event) => {
        const raw = event.target.value;
        props.onChange(raw === "" ? 0 : Number(raw));
      }}
    />
  );
}

const styles: Record<string, CSSProperties> = {
  card: {
    background: "#fff",
    border: "1px solid #e5e7eb",
    borderRadius: 12,
    boxShadow: "0 1px 2px rgba(15,23,42,0.04)",
    padding: "10px 12px",
    marginBottom: 10,
    minWidth: 0,
  },
  cardHeader: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 10,
    minHeight: 28,
  },
  cardTitle: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    margin: 0,
    minWidth: 0,
    fontSize: 15,
    fontWeight: 800,
    color: "#111827",
    lineHeight: 1.3,
  },
  titleIcon: { fontSize: 15, lineHeight: 1, flexShrink: 0 },
  headerAside: { display: "flex", alignItems: "center", gap: 6, flexShrink: 0 },
  pillActive: { background: "#ecfdf5", color: "#047857" },
  pillPending: { background: "#fffbeb", color: "#b45309" },
  pillDot: { width: 6, height: 6, borderRadius: 999, flexShrink: 0 },
  countPill: {
    padding: "0 7px",
    borderRadius: 999,
    background: "#f3f4f6",
    color: "#6b7280",
    fontSize: 11.5,
    fontWeight: 800,
    lineHeight: "18px",
  },
  historyBadge: {
    justifySelf: "start",
    padding: "0 7px",
    borderRadius: 6,
    background: "#111827",
    color: "#fff",
    fontSize: 11,
    fontWeight: 800,
    lineHeight: "18px",
  },
  historyBadgeMuted: {
    justifySelf: "start",
    padding: "0 7px",
    borderRadius: 6,
    background: "#f3f4f6",
    color: "#6b7280",
    fontSize: 11,
    fontWeight: 800,
    lineHeight: "18px",
  },
  legend: { margin: "6px 2px 0", color: "#6b7280", fontSize: 11, textAlign: "right" },
  disclosureTitleCard: { display: "flex", alignItems: "center", gap: 6, fontSize: 15 },
  cardBody: { marginTop: 4 },
  pill: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    padding: "2px 8px",
    borderRadius: 999,
    background: "#f3f4f6",
    color: "#6b7280",
    fontSize: 11.5,
    fontWeight: 700,
    whiteSpace: "nowrap",
    flexShrink: 0,
  },
  metaLine: {
    display: "flex",
    flexWrap: "wrap",
    gap: "2px 10px",
    margin: "2px 0 8px",
    fontSize: 11.5,
    color: "#6b7280",
  },
  metaItem: { display: "inline-flex", gap: 4, minWidth: 0, flexWrap: "wrap" },
  metaValue: { fontWeight: 700, color: "#374151", wordBreak: "break-all" },
  summaryList: {
    display: "grid",
    borderTop: "1px solid #f1f2f4",
  },
  summaryRow: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "baseline",
    gap: 10,
    padding: "7px 2px",
    borderBottom: "1px solid #f1f2f4",
  },
  // 영업일 마감은 영업일 경계(03:00)를 정하는 핵심 값이라 옅은 배경 한 줄로 구분한다.
  summaryRowLast: { borderBottom: 0, marginTop: 4, padding: "6px 8px", borderRadius: 8, background: "#f9fafb" },
  summaryLabel: { fontSize: 13, fontWeight: 700, color: "#374151" },
  summaryValue: {
    fontSize: 14.5,
    fontWeight: 800,
    color: "#111827",
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  },
  metaGrid3: {
    display: "grid",
    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
    gap: 6,
  },
  fieldGrid2: {
    display: "grid",
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    gap: 8,
  },
  metric: {
    display: "grid",
    alignContent: "space-between",
    gap: 6,
    padding: "8px 9px",
    borderRadius: 10,
    border: "1px solid #e5e7eb",
    background: "#fff",
    minWidth: 0,
  },
  metricLabel: {
    fontSize: 11.5,
    fontWeight: 700,
    color: "#6b7280",
    lineHeight: 1.3,
    wordBreak: "keep-all",
    overflowWrap: "anywhere",
  },
  metricValue: {
    display: "flex",
    alignItems: "baseline",
    gap: 2,
    fontSize: 20,
    fontWeight: 800,
    color: "#111827",
    lineHeight: 1.1,
    fontVariantNumeric: "tabular-nums",
  },
  metricUnit: { fontSize: 11.5, fontWeight: 700, color: "#6b7280" },
  compactLabel: {
    display: "grid",
    gap: 4,
    fontSize: 11.5,
    fontWeight: 700,
    color: "#6b7280",
    minWidth: 0,
    lineHeight: 1.3,
  },
  compactInput: {
    ...ui.input,
    minWidth: 0,
    height: 36,
    padding: "6px 8px",
    fontSize: 13,
    color: "#111827",
  },
  fieldLabel: { fontSize: 11.5, fontWeight: 700, color: "#6b7280" },
  disclosure: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    width: "100%",
    minHeight: 40,
    marginTop: 8,
    padding: "8px 0 0",
    borderWidth: "1px 0 0",
    borderStyle: "solid",
    borderColor: "#f1f2f4",
    background: "transparent",
    color: "#111827",
    textAlign: "left",
    cursor: "pointer",
  },
  disclosureFlush: { marginTop: 0, paddingTop: 0, minHeight: 28, borderTopWidth: 0 },
  disclosureTitle: { fontSize: 13.5, fontWeight: 800, minWidth: 0 },
  disclosureRight: { display: "flex", alignItems: "center", gap: 6, flexShrink: 0 },
  editBody: { display: "grid", gap: 8, paddingTop: 8 },
  compactDisclosure: {
    display: "flex",
    width: "100%",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "8px 2px 0",
    border: 0,
    background: "transparent",
    color: "#475569",
    fontSize: 12,
    fontWeight: 700,
    cursor: "pointer",
  },
  policyDescription: {
    marginTop: 6,
    padding: "8px 10px",
    borderRadius: 8,
    background: "#f9fafb",
    color: "#4b5563",
    fontSize: 11.5,
    lineHeight: 1.45,
  },
  policyDescriptionLine: { margin: "0 0 3px" },
  primaryButton: {
    ...ui.button,
    padding: "11px 14px",
    fontSize: 14,
    fontWeight: 700,
  },
  smallPrimary: {
    border: 0,
    borderRadius: 9,
    padding: "7px 12px",
    background: "#111827",
    color: "#fff",
    fontSize: 12.5,
    fontWeight: 700,
    whiteSpace: "nowrap",
    flexShrink: 0,
    cursor: "pointer",
  },
  modalOverlay: {
    position: "fixed",
    inset: 0,
    zIndex: 1300,
    padding: 16,
    background: "rgba(15, 23, 42, 0.6)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  },
  modalBox: {
    width: "100%",
    maxWidth: 480,
    maxHeight: "88vh",
    overflowY: "auto",
    padding: 20,
    borderRadius: 16,
    background: "#ffffff",
    boxShadow: "0 24px 60px rgba(0, 0, 0, 0.3)",
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: 800,
    margin: "0 0 10px",
  },
  modalBody: {
    margin: "0 0 8px",
    color: "#4b5563",
    fontSize: 13,
    lineHeight: 1.55,
  },
  modalSectionTitle: {
    fontSize: 13,
    fontWeight: 700,
    margin: "16px 0 6px",
    color: "#374151",
  },
  modalHoursList: {
    display: "grid",
    gap: 6,
    padding: 10,
    borderRadius: 10,
    background: "#f8fafc",
    border: "1px solid #e5e7eb",
  },
  modalHoursRow: {
    display: "flex",
    justifyContent: "space-between",
    gap: 10,
    fontSize: 13,
  },
  modalActions: {
    display: "flex",
    gap: 10,
    marginTop: 18,
  },
  subNav: {
    borderBottom: "1px solid #e5e7eb",
    marginBottom: 10,
  },
  subNavRow: {
    display: "flex",
    justifyContent: "space-around",
  },
  subNavTab: {
    // Equal columns for 3 or 4 tabs; narrow phones shrink the text and may wrap a long label
    // onto two lines instead of clipping it.
    flex: 1,
    minWidth: 0,
    textAlign: "center",
    padding: "12px 2px 10px",
    fontSize: "clamp(12px, 3.6vw, 14px)",
    lineHeight: 1.25,
    fontWeight: 600,
    color: "#9ca3af",
    background: "transparent",
    // Longhand border properties only, so the active state can change the colour without a
    // shorthand/longhand style conflict.
    borderWidth: "0 0 3px",
    borderStyle: "solid",
    borderColor: "transparent",
    whiteSpace: "normal",
    wordBreak: "keep-all",
    overflowWrap: "anywhere",
    cursor: "pointer",
  },
  subNavTabActive: {
    fontWeight: 800,
    color: "#111827",
    borderColor: "#111827",
  },
  input: { ...ui.input, minWidth: 0, height: 36, padding: "6px 8px", fontSize: 13 },
  inlineInput: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) auto",
    alignItems: "center",
    gap: 4,
    color: "#374151",
  },
  days: {
    display: "grid",
    gap: 1,
    background: "#eef0f3",
    border: "1px solid #eef0f3",
    borderRadius: 10,
    overflow: "hidden",
  },
  day: {
    display: "grid",
    gridTemplateColumns: "20px minmax(0, 1fr) 6px minmax(0, 1fr) 34px",
    alignItems: "center",
    justifyItems: "center",
    gap: 3,
    padding: "5px 4px",
    background: "#fff",
    minHeight: 44,
  },
  dayHead: {
    display: "grid",
    gridTemplateColumns: "20px minmax(0, 1fr) 6px minmax(0, 1fr) 34px",
    gap: 3,
    padding: "4px 4px",
    background: "#f9fafb",
  },
  dayHeadOpen: {
    textAlign: "center",
    fontSize: 11,
    fontWeight: 700,
    color: "#6b7280",
    lineHeight: 1.2,
  },
  openCheckbox: { width: 18, height: 18, margin: 0, accentColor: "#111827" },
  dayName: {
    fontSize: 12,
    textAlign: "center",
  },
  dayDash: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    color: "#9ca3af",
    fontSize: 12,
  },
  timeInput: {
    ...ui.input,
    width: "100%",
    minWidth: 0,
    height: 34,
    padding: "4px 2px",
    fontSize: 12.5,
    textAlign: "center",
  },
  openToggle: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: "100%",
    minHeight: 34,
    cursor: "pointer",
  },
  help: {
    margin: 0,
    color: "#6b7280",
    fontSize: 11.5,
    lineHeight: 1.45,
  },
  danger: {
    border: "1px solid #fecaca",
    background: "#fff",
    color: "#b91c1c",
    borderRadius: 9,
    padding: "6px 10px",
    fontSize: 12.5,
    fontWeight: 700,
    whiteSpace: "nowrap",
    flexShrink: 0,
    cursor: "pointer",
  },
  history: { display: "grid", gap: 0, marginTop: 6 },
  historyRow: {
    display: "grid",
    gridTemplateColumns: "auto auto minmax(0, 1fr)",
    alignItems: "baseline",
    gap: 8,
    borderTop: "1px solid #f1f2f4",
    padding: "6px 0",
    fontSize: 12.5,
  },
  historyMeta: { color: "#6b7280", fontSize: 11.5, textAlign: "right", wordBreak: "break-word" },
  warning: {
    margin: "0 0 8px",
    padding: "8px 10px",
    borderRadius: 10,
    background: "#fffbeb",
    color: "#92400e",
    fontSize: 12,
    lineHeight: 1.45,
  },
  error: {
    margin: "0 0 8px",
    padding: "8px 10px",
    borderRadius: 10,
    background: "#fef2f2",
    color: "#b91c1c",
    fontSize: 12,
    lineHeight: 1.45,
  },
  muted: { margin: "4px 0", color: "#6b7280", fontSize: 12.5 },
  status: { padding: 24, textAlign: "center", color: "#64748b" },
  yearStepper: {
    display: "flex",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
    padding: 2,
    borderRadius: 999,
    background: "#f3f4f6",
  },
  yearLabel: {
    minWidth: 64,
    textAlign: "center",
    fontSize: 13,
    fontWeight: 800,
    color: "#111827",
    whiteSpace: "nowrap",
  },
  yearNavButton: {
    border: 0,
    background: "#fff",
    borderRadius: 999,
    width: 30,
    height: 30,
    fontSize: 16,
    fontWeight: 800,
    lineHeight: 1,
    color: "#374151",
    cursor: "pointer",
    flexShrink: 0,
    boxShadow: "0 1px 1px rgba(15,23,42,0.06)",
  },
  holidayList: {
    display: "grid",
    gap: 1,
    margin: 0,
    padding: 0,
    listStyle: "none",
    background: "#eef0f3",
    border: "1px solid #eef0f3",
    borderRadius: 10,
    overflow: "hidden",
  },
  holidayItem: {
    display: "grid",
    gridTemplateColumns: "44px minmax(0, 1fr) auto",
    alignItems: "center",
    gap: 8,
    minHeight: 36,
    padding: "7px 10px",
    background: "#fff",
    fontSize: 13,
  },
  holidayDate: {
    fontWeight: 800,
    color: "#b91c1c",
    fontVariantNumeric: "tabular-nums",
  },
  holidayName: { minWidth: 0, color: "#374151", lineHeight: 1.35 },
  holidayNameActive: {
    minWidth: 0,
    fontWeight: 800,
    color: "#111827",
    lineHeight: 1.35,
  },
  premiumBadge: {
    gridColumn: 3,
    padding: "1px 7px",
    borderRadius: 999,
    background: "#111827",
    color: "#fff",
    fontSize: 11,
    fontWeight: 800,
    whiteSpace: "nowrap",
  },
  holidayGroupBlock: {
    display: "grid",
    gap: 6,
  },
  groupHeading: {
    margin: 0,
    fontSize: 12.5,
    fontWeight: 800,
    color: "#374151",
  },
  holidayToggleGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(56px, 1fr))",
    gap: 6,
  },
  holidayToggleButton: {
    border: "1px solid #e5e7eb",
    background: "#fff",
    borderRadius: 10,
    padding: "9px 4px",
    fontSize: 12.5,
    fontWeight: 700,
    color: "#374151",
    textAlign: "center",
  },
  holidayToggleButtonActive: {
    border: "1px solid #111827",
    background: "#111827",
    color: "#fff",
  },
  holidayEmptyState: {
    display: "grid",
    justifyItems: "center",
    gap: 8,
    padding: "14px 10px",
    borderRadius: 10,
    border: "1px dashed #d1d5db",
    textAlign: "center",
  },
  holidayLoading: { margin: 0, padding: "16px 0", textAlign: "center", color: "#6b7280", fontSize: 12.5 },
  holidayBanners: { display: "grid", gap: 8, marginBottom: 12 },
  holidaySelectionList: { display: "grid", gap: 4 },
  holidayPayRow: {
    display: "grid", gridTemplateColumns: "auto minmax(0, 1fr) auto", alignItems: "center", gap: 8,
    minHeight: 44, borderBottom: "1px solid #e5e7eb", padding: "4px 2px",
  },
  holidayPayToggle: { minWidth: 54, minHeight: 44, padding: "0 8px" },
  holidayDateChoices: { display: "grid", gap: 8, margin: "12px 0", minWidth: 0 },
  holidayDayGrid: { display: "flex", flexWrap: "wrap", gap: 6 },
  holidayDayButton: {
    boxSizing: "border-box", flex: "0 0 44px", width: 44, height: 44, aspectRatio: "1 / 1",
    border: "1px solid #e5e7eb", borderRadius: 10, color: "#374151", background: "#fff", fontWeight: 700, padding: 0,
  },
  // 준비 모달: 공휴일 목록·Tet/국경일 선택의 기존 디자인 유지.
  notice: {
    margin: "0 0 8px",
    padding: "8px 10px",
    borderRadius: 10,
    background: "#f9fafb",
    color: "#4b5563",
    fontSize: 12,
    lineHeight: 1.45,
  },
  effectiveField: { marginBottom: 12 },
};
