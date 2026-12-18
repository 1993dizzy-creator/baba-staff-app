"use client";

import Link from "next/link";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { LeavePendingProvider, useAdminLeavePendingWork } from "@/components/attendance/LeavePendingBanner";
import { invalidateAdminWorkHistory, readAdminWorkHistory } from "@/lib/auth/admin-work-history";
import { adminWorkDates, adminWorkKeys, parseAdminWorkSummary, type AdminWorkSummary } from "@/lib/auth/admin-work-summary";
import { readWorkBannerIdentity, readWorkBannerScope, subscribeWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { canManageBarKeeping, normalizeBarPermissionValue } from "@/lib/bar/permissions";
import { KEEPING_MAX_EXPIRY_DATE, keepingExpiryState } from "@/lib/bar/keeping";
import type { WorkDetail } from "@/lib/auth/work-summary-details";
import { isInventoryPart } from "@/lib/inventory/parts";
import { ledgerSettingsHref } from "@/lib/partners/settings-view";
import { inventoryWorkAdminRoles } from "@/lib/sales/inventory-work-status";
import { canAccessAdmin, getUser, isAdmin, isManage } from "@/lib/supabase/auth";
import { notificationHubText } from "@/lib/text/notifications";
import { holidayGenerationHoldText } from "@/lib/text/work-banner";
import { holidayGenerationHeld } from "@/lib/store-settings/holidays-data";
import { WorkBanner, type WorkBannerContent } from "./WorkBanner";
import { WorkDetailLine, WorkDetailMore } from "./WorkDetailLine";
import styles from "./WorkBanner.module.css";

const copy = {
  ko: {
    directory: "업무 화면에서 확인",
    description: "아래 업무의 현재 상태는 각 화면에서 확인할 수 있습니다.",
    pos: "POS 재고 미차감", inventory: "입고 장부 업무", supplier: "거래처 등록대기",
    sales: "POS 결제·영업 마감", attendance: "근태 확인", extra: "추가근무 확인",
    employees: "직원 설정 확인", bar: "BAR 키핑 만료", settlement: "거래처 정산",
    reserves: "준비금 확정대기", payroll: "급여 검토", holidays: "매장설정 → 공휴일 탭",
  },
  vi: {
    directory: "Xem tại màn hình nghiệp vụ",
    description: "Bạn có thể kiểm tra tình trạng hiện tại tại từng màn hình nghiệp vụ.",
    pos: "POS chưa trừ kho", inventory: "Ghi sổ phiếu nhập kho", supplier: "Nhà cung cấp chờ đăng ký",
    sales: "Thanh toán POS và chốt ngày", attendance: "Kiểm tra chấm công", extra: "Kiểm tra làm thêm",
    employees: "Kiểm tra cài đặt nhân viên", bar: "Hạn lưu giữ rượu tại BAR", settlement: "Quyết toán với đối tác",
    reserves: "Xác nhận khoản dự phòng", payroll: "Kiểm tra lương", holidays: "Cài đặt cửa hàng → Thẻ ngày lễ",
  },
} as const;

function readAdminWorkScope() {
  const scope = readWorkBannerScope();
  const user = scope === null ? null : getUser();
  return user && canAccessAdmin(user) && user.is_active !== false && user.app_login_enabled !== false ? scope : null;
}

export function useAdminWorkScope() {
  return useSyncExternalStore(subscribeWorkBannerScope, readAdminWorkScope, () => null);
}

export function AdminWork({ lang, hub = false }: { lang: keyof typeof copy; hub?: boolean }) {
  const headingId = useId();
  const [refreshRevision, setRefreshRevision] = useState(0);
  const scope = useAdminWorkScope();
  const user = scope === null ? null : getUser();
  if (scope === null || !user) return null;

  const role = normalizeBarPermissionValue(user.role);
  const admin = isAdmin(user);
  const posHref = inventoryWorkAdminRoles.some(allowed => allowed === role) ? "/admin/sales"
    : role === "leader" && isInventoryPart(normalizeBarPermissionValue(user.part)) ? "/admin/sales/monthly" : null;

  const links = {
    pos: posHref,
    inventory: admin ? "/admin/ledger/entries" : null,
    supplier: admin ? ledgerSettingsHref("partners", "pending") : null,
    sales: isManage(user) ? "/admin/sales" : null,
    attendance: admin ? "/admin/payroll/attendance" : null,
    extra: admin ? "/admin/payroll" : null,
    employees: admin ? "/admin/users" : null,
    // The existing session returns an active actor without an is_active field.
    // This is link visibility only; the BAR endpoint authorizes every read.
    bar: canManageBarKeeping({ ...user, is_active: true }) ? "/bar/keeping" : null,
    settlement: admin ? "/admin/ledger/entries" : null,
    reserves: admin ? ledgerSettingsHref("reserves") : null,
    payroll: admin ? "/admin/payroll" : null,
    holidays: "/admin/settings/store",
  };
  return <LeavePendingProvider refreshRevision={refreshRevision} includeDetails={hub}>
    <AdminWorkSection key={scope} scope={scope} headingId={headingId} lang={lang} hub={hub} links={links}
      refreshRevision={refreshRevision} refresh={() => setRefreshRevision(value => value + 1)} />
  </LeavePendingProvider>;
}

export const notificationWorkHref = "/notifications?view=work";

type WorkLink = Exclude<keyof typeof copy.ko, "directory" | "description">;

const summaryCopy = {
  ko: {
    confirmed: (count: number) => `처리 필요 확인 · ${count}개 유형`,
    attention: "확인 필요",
    clear: "확인 필요 없음",
    partial: "일부 미확인",
    readFailed: "조회 실패",
    loading: "업무 확인 중",
    failed: "업무를 확인할 수 없습니다.",
    incomplete: "공휴일 원본이 불완전합니다.",
    unread: "날짜 범위가 변경되었습니다. 메인에 다시 들어오면 확인합니다.",
    forbidden: "업무를 조회할 권한이 없습니다.",
    unchecked: "업무 변경 중에는 결과를 확정할 수 없습니다. 메인에 다시 들어오면 확인합니다.",
    previous: "마지막 확인",
    open: "상세 보기",
    refresh: "업무현황 새로고침",
    bar: "BAR 키핑 확인",
    holiday: "공휴일 미준비",
    holidayReview: "공휴일 공식 발표 확인 필요",
    holidayDifference: "공휴일 공식 발표와 날짜 불일치",
    holidayHold: "생성 보류",
    readOnly: "조회 전용",
    units: { supplier: "개 별칭", reserves: "건 예정 배정", bar: "건 키핑", holidays: "개 연도" },
  },
  vi: {
    confirmed: (count: number) => `Đã xác nhận cần xử lý · ${count} loại`,
    attention: "Cần kiểm tra",
    clear: "Không cần kiểm tra",
    partial: "Chưa xác nhận một số mục",
    readFailed: "Không tải được",
    loading: "Đang kiểm tra công việc",
    failed: "Không thể kiểm tra công việc.",
    incomplete: "Dữ liệu gốc về ngày lễ chưa đầy đủ.",
    unread: "Khoảng ngày đã thay đổi. Quay lại trang chính để kiểm tra.",
    forbidden: "Bạn không có quyền xem công việc.",
    unchecked: "Chưa thể xác nhận trong lúc cập nhật. Quay lại trang chính để kiểm tra.",
    previous: "Lần kiểm tra gần nhất",
    open: "Xem chi tiết",
    refresh: "Tải lại tình trạng công việc",
    bar: "Kiểm tra hồ sơ lưu giữ tại BAR",
    holiday: "Chưa chuẩn bị ngày lễ",
    holidayReview: "Cần xác minh công bố ngày lễ",
    holidayDifference: "Ngày lễ khác với công bố chính thức",
    holidayHold: "Tạm hoãn tạo lịch",
    readOnly: "Chỉ xem",
    units: { supplier: " tên nhà cung cấp", reserves: " khoản phân bổ dự kiến", bar: " hồ sơ lưu giữ", holidays: " năm" },
  },
} as const;

const detailCopy = {
  ko: {
    unlinked: "거래처 미연결", reviewRegistration: "등록 검토 필요", missingPlan: "준비금명 확인 불가", expired: "만료",
    expires: "만료 예정", checkExpiry: "만료일 확인 필요", detailError: "업무 목록을 확인하지 못했습니다.",
    all: "전체 보기", open: "확인",
  },
  vi: {
    unlinked: "Chưa liên kết nhà cung cấp", reviewRegistration: "Cần xem xét đăng ký", missingPlan: "Chưa xác định tên quỹ", expired: "Đã hết hạn",
    expires: "Sắp hết hạn", checkExpiry: "Cần kiểm tra hạn lưu giữ", detailError: "Không tải được danh sách công việc.",
    all: "Xem tất cả", open: "Xem",
  },
};

function AdminWorkDetails({ items, lang, today, href }: { items: WorkDetail[]; lang: keyof typeof copy; today: string; href: string }) {
  const t = detailCopy[lang];
  const locale = lang === "ko" ? "ko-KR" : "vi-VN";
  const month = new Intl.DateTimeFormat(locale, { year: "numeric", month: "long", timeZone: "UTC" });
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });
  const money = new Intl.NumberFormat(locale, { style: "currency", currency: "VND" });
  return <ul data-work-detail="list">{items.map(item => {
    const itemHref = item.kind === "supplier" ? `/admin/partners/candidates/${item.id}`
      : item.kind === "bar" ? `/bar/keeping/${item.id}` : href;
    let description = null;
    if (item.kind === "reserves") description = `${month.format(new Date(item.month))} · ${money.format(item.amount)}`;
    if (item.kind === "bar") {
      const expiry = keepingExpiryState(item.expiresAt, today);
      const expiryText = !item.expiresAt || item.expiresAt > KEEPING_MAX_EXPIRY_DATE || expiry.remainingDays === null
        ? t.checkExpiry : `${expiry.isExpired ? t.expired : t.expires} · ${date.format(new Date(item.expiresAt))}`;
      description = `${item.product} · ${expiryText}`;
    }
    return <li key={item.id} data-work-detail="item">
      <WorkDetailLine href={itemHref} label={t.open}>
        <strong>{item.name ?? t.missingPlan}</strong>
        {item.kind === "supplier" && <>{" · "}{item.unlinked ? t.unlinked : t.reviewRegistration}</>}
        {description && <div data-work-detail="meta">{description}</div>}
      </WorkDetailLine>
    </li>;
  })}</ul>;
}

const workSheetOutline = "M5 6h14v14H5z";
const workSheetCheck = "M9 15l2 2 4-4";
const workIcons = {
  leave: <path d={`${workSheetOutline}M8 4v4m8-4v4M5 10h14${workSheetCheck}`} />,
  supplier: <path d="M4 20h16M6 20V6l7-2v16m0-12h5v12M9 9h1m-1 4h1m-1 4h1m6-5h1m-1 4h1" />,
  reserves: <><rect x="4" y="6" width="16" height="13" rx="2" /><path d="M4 10h16m-5 4h2" /></>,
  bar: <path d="M5 5h14l-7 8-7-8Zm7 8v6m-4 0h8" />,
  holidays: <><circle cx="12" cy="12" r="9" /><path d="M10 8.5v7m4-7v7" /></>,
};

type SummaryRead = { result?: AdminWorkSummary; previous?: AdminWorkSummary; status: "ready" | "loading" | "failed" | "forbidden" | "unchecked" };
const summaryKeys = ["currentHoliday", ...adminWorkKeys] as const;
type SummaryKey = typeof summaryKeys[number];
type SummaryRow = { key: SummaryKey; work: WorkBannerContent; href?: string | null; unconfirmed?: boolean };

function useAdminWorkSummary(scope: string, refreshRevision: number, includeDetails: boolean) {
  const [read, setRead] = useState<SummaryRead>({ status: "loading" });
  useEffect(() => {
    let controller = new AbortController();
    if (refreshRevision > 0) setRead(current => ({ status: "loading", result: current.result }));
    const identity = readWorkBannerIdentity();
    const current = (signal: AbortSignal) => !signal.aborted &&
      readAdminWorkScope() === scope && readWorkBannerIdentity() === identity;
    async function load(signal: AbortSignal) {
      if (!current(signal)) return;
      const history = readAdminWorkHistory(scope);
      try {
        const response = await fetch(`/api/admin/work-summary${includeDetails ? "?details=1" : ""}`, { cache: "no-store", signal });
        if (!current(signal)) return;
        if (response.status === 401 || response.status === 403) {
          invalidateAdminWorkHistory();
          setRead({ status: "forbidden" });
          return;
        }
        if (!response.ok) throw new Error("Work summary unavailable");
        const body = parseAdminWorkSummary(await response.json());
        if (!current(signal)) return;
        if (!body) {
          invalidateAdminWorkHistory();
          setRead({ status: "failed" });
          return;
        }
        const user = getUser();
        if (body.identity[0] !== Number(user?.id) ||
          body.identity[1] !== normalizeBarPermissionValue(user?.role) ||
          normalizeBarPermissionValue(body.identity[2]) !== normalizeBarPermissionValue(user?.part)) {
          invalidateAdminWorkHistory();
          setRead({ status: "forbidden" });
          return;
        }
        if (!history.isCurrent()) {
          setRead({ status: "unchecked" });
          return;
        }
        const previous = history.previous();
        history.remember(body);
        setRead({ status: "ready", result: body, previous });
      } catch {
        if (current(signal)) {
          const previous = history.previous();
          invalidateAdminWorkHistory();
          setRead({ status: "failed", previous });
        }
      }
    }
    // React can replay mount effects before this microtask runs.
    const initialSignal = controller.signal;
    queueMicrotask(() => { void load(initialSignal); });
    function suspend(event: PageTransitionEvent) {
      if (!event.persisted) return;
      controller.abort();
      invalidateAdminWorkHistory();
    }
    function restore(event: PageTransitionEvent) {
      if (!event.persisted) return;
      controller.abort();
      controller = new AbortController();
      setRead({ status: "loading" });
      void load(controller.signal);
    }
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", restore);
    return () => {
      controller.abort();
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", restore);
    };
  }, [scope, refreshRevision, includeDetails]);
  return read;
}

function useAdminWorkDates() {
  const [now, setNow] = useState(() => new Date());
  const dates = adminWorkDates(now);
  useEffect(() => {
    const check = () => setNow(new Date());
    const midnight = Date.parse(`${dates.bar.today}T00:00:00+07:00`);
    const cutoff = midnight + 3 * 3_600_000;
    const next = Date.now() < cutoff ? cutoff : midnight + 86_400_000;
    const timer = window.setTimeout(check, Math.max(0, next - Date.now()));
    window.addEventListener("pageshow", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [now, dates.bar.today]);
  return dates;
}

function AdminWorkSection({ scope, headingId, lang, hub, links, refreshRevision, refresh }: {
  scope: string;
  headingId: string;
  lang: keyof typeof copy;
  hub: boolean;
  refreshRevision: number;
  refresh: () => void;
  links: Record<WorkLink, string | null>;
}) {
  const t = copy[lang];
  const status = summaryCopy[lang];
  const leave = useAdminLeavePendingWork(lang, hub);
  const read = useAdminWorkSummary(scope, refreshRevision, hub);
  const dates = useAdminWorkDates();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const expansion = (key: string) => ({
    open: expanded[key] === true,
    toggle: () => setExpanded(current => ({ ...current, [key]: !current[key] })),
  });
  const currentYear = Number(dates.bar.today.slice(0, 4));
  const currentHolidayFrom = (summary: AdminWorkSummary | undefined) =>
    summary?.dates.holidayYear === currentYear ? summary.work.holidays : summary?.currentHoliday;
  const dateMatches = (key: SummaryKey, result: AdminWorkSummary) => {
    switch (key) {
      case "supplier": return true;
      case "reserves": return dates.reserveMonth === result.dates.reserveMonth;
      case "bar": return dates.bar.today === result.dates.bar.today;
      case "holidays": return dates.holidayYear === result.dates.holidayYear;
      case "currentHoliday": return result.dates.holidayYear === currentYear || dates.bar.today.slice(0, 4) === result.dates.bar.today.slice(0, 4);
    }
  };
  const rows = summaryKeys.map((key): SummaryRow | null => {
    if (key === "holidays" && dates.holidayYear === null) return null;
    const current = key === "currentHoliday";
    const holiday = current || key === "holidays";
    const item = current ? currentHolidayFrom(read.result ?? undefined) : read.result?.work[key];
    const prior = current ? currentHolidayFrom(read.previous ?? undefined) : read.previous?.work[key];
    const title = holiday ? status.holiday : key === "bar" ? status.bar : t[key];
    const previous = read.previous && prior?.status === "ready" && dateMatches(key, read.previous) &&
      (item?.status === "failed" || read.status === "failed")
      ? <div data-work-detail="meta">{status.previous} · <time dateTime={prior.checkedAt}>{new Intl.DateTimeFormat(lang, {
        timeZone: "Asia/Ho_Chi_Minh", dateStyle: "short", timeStyle: "short",
      }).format(new Date(prior.checkedAt))}</time> · {prior.count}{status.units[holiday ? "holidays" : key]}</div> : null;
    if (!item) return previous && { key, work: { kind: "follow-up", title, description: previous } };
    if (item.status === "forbidden" || item.status === "out-of-season") return null;
    if (hub && read.status === "loading") {
      return item.status === "ready" && item.count === 0 ? null
        : { key, work: { kind: "info", title, description: status.loading } };
    }
    const holidayReadOnly = holiday && read.result?.holidayAccess === "read";
    if (read.result && !dateMatches(key, read.result)) {
      return { key, unconfirmed: true, work: { kind: "info", title, description: status.unread } };
    }
    if (item.status !== "ready") {
      return { key, unconfirmed: true, work: { kind: "follow-up", title,
        description: <>{item.status === "incomplete" ? status.incomplete : status.failed}{previous}</> } };
    }
    const holidayReview = holiday && item.holidayReview === true;
    const holidayYear = current ? currentYear : dates.holidayYear;
    const holidayMissing = holiday && item.count > 0 && !holidayReview;
    const holidayHold = holidayMissing && holidayGenerationHeld(holidayYear ?? 0);
    const href = holiday ? `/admin/settings/store?tab=holidays&year=${holidayYear}` : links[key];
    const showDetails = hub && !holiday && item.count > 0 && href;
    return { key, href, work: {
      kind: item.count === 0 || holidayHold ? "info" : "pending",
      title: holidayMissing
        ? `${title} · ${holidayYear}${holidayHold ? ` · ${status.holidayHold}` : ""}${holidayReadOnly ? ` · ${status.readOnly}` : ""}`
        : holidayReview ? `${item.holidayDifference ? status.holidayDifference : status.holidayReview} · ${holidayYear}${holidayReadOnly ? ` · ${status.readOnly}` : ""}` : title,
      count: item.count, countSuffix: status.units[holiday ? "holidays" : key],
      description: holidayHold ? holidayGenerationHoldText[lang] : undefined,
      details: showDetails ? <>
        {item.items ? <AdminWorkDetails items={item.items} lang={lang} today={dates.bar.today} href={href} />
          : detailCopy[lang].detailError}
        <WorkDetailMore href={href} label={detailCopy[lang].all} lang={lang}
          total={item.count} shown={item.items?.length} />
      </> : undefined,
    } };
  });
  const confirmedTypes = (leave?.kind === "pending" ? 1 : 0) +
    rows.filter(row => row && row.key !== "holidays" && row.key !== "currentHoliday" && row.work.kind === "pending").length;
  const hasUnconfirmedWork = read.status !== "ready" || (leave !== null && leave.count == null) || rows.some(row => row?.unconfirmed);
  const showCount = confirmedTypes > 0 || !hasUnconfirmedWork;
  if (!hub) {
    const currentHoliday = rows.find(row => row?.key === "currentHoliday" && row.work.count === 1);
    const workCounts = rows.flatMap<{ key: keyof typeof workIcons; title: string; count: number; countSuffix?: string }>(row =>
      row && row.key !== "holidays" && row.key !== "currentHoliday" && row.work.kind === "pending" && row.work.count != null
        ? [{ key: row.key, title: row.work.title, count: row.work.count, countSuffix: row.work.countSuffix }]
        : []);
    if (leave?.kind === "pending" && leave.count != null) {
      workCounts.unshift({ key: "leave", title: leave.title, count: leave.count, countSuffix: leave.countSuffix });
    }
    const allClear = confirmedTypes === 0 && !hasUnconfirmedWork && !currentHoliday;
    const leaveLoading = leave?.readStatus === "loading";
    const partial = read.status === "unchecked" || rows.some(row => row?.unconfirmed) ||
      (leave !== null && leave.count == null && !leaveLoading);
    const readNotice = read.status === "failed" ? status.readFailed
      : read.status === "forbidden" ? status.forbidden
      : read.status === "loading" ? status.loading
      : partial ? status.partial : leaveLoading ? status.loading : null;
    return <section aria-label={notificationHubText[lang].work} className={`${styles.card} ${styles.mainCard}`}>
      <p className={allClear ? `${styles.mainLabel} ${styles.mainClear}` : styles.mainLabel}>
        {allClear ? status.clear : status.attention}
      </p>
      {!allClear && <div className={styles.mainDetail}>
        {workCounts.length > 0 && <ul className={styles.mainCounts} role="list">
          {workCounts.map(({ key, title, count, countSuffix }) => <li key={key}
            className={styles.mainCountItem} data-attention={key === "leave" || key === "reserves" ? true : undefined}
            title={`${title} · ${count}${countSuffix ?? ""}`}>
            <svg className={styles.mainWorkIcon} width="17" height="17" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {workIcons[key]}
            </svg>
            <span className={styles.srOnly}>{title} · </span>
            <span>{count}</span>
            <span className={styles.srOnly}>{countSuffix}</span>
          </li>)}
        </ul>}
        {currentHoliday && <p className={styles.mainStatus}>{currentHoliday.work.title}</p>}
        {readNotice && <p className={styles.mainStatus} role="status">{readNotice}</p>}
      </div>}
      <Link className={styles.hubLink} href={notificationWorkHref} prefetch={false}
        aria-label={notificationHubText[lang].openWork} title={notificationHubText[lang].openWork}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={`${workSheetOutline}M8 11h8${workSheetCheck}`} />
          <rect x="9" y="4" width="6" height="4" rx="1" fill="currentColor" stroke="none" />
        </svg>
      </Link>
    </section>;
  }
  const directoryKeys = Object.keys(links) as WorkLink[];
  const directoryLinks = directoryKeys.flatMap<{ key: string; href: string; title: string }>(key => {
    if (key === "holidays" && rows.some(row => row?.key === "currentHoliday" && row.href && row.work.count === 1)) return [];
    const row = rows.find(row => row?.key === key);
    if (row?.href && row.work.count !== 0) return [];
    const href = row?.href ?? links[key];
    return href ? [{ key, href, title: t[key] }] : [];
  });
  if (leave?.count === 0) directoryLinks.unshift({ key: "leave", href: "/attendance/leave", title: leave.title });
  return <section aria-labelledby={headingId} className={styles.card}>
    <header className={`${styles.cardHeader} ${styles.hubHeader}`}>
      <h1 id={headingId}>{notificationHubText[lang].work}</h1>
      {showCount && read.status !== "loading" && leave?.readStatus !== "loading" && <p>{status.confirmed(confirmedTypes)}</p>}
      <button type="button" className={styles.refresh} aria-label={status.refresh} title={status.refresh}
        disabled={read.status === "loading" || leave?.readStatus === "loading"} onClick={refresh}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M20 11a8 8 0 1 0-2 6.3M20 5v6h-6" />
        </svg>
      </button>
    </header>
    {leave && leave.count !== 0 && <WorkBanner row lang={lang} {...leave} expansion={expansion("leave")}
      icon={leave.count != null ? workIcons.leave : undefined} />}
    {read.status !== "ready" && <WorkBanner row lang={lang} kind={read.status === "loading" ? "info" : "follow-up"} title={status[read.status]} />}
    {rows.map(row => row && row.work.count !== 0 && <WorkBanner key={row.key} row lang={lang} {...row.work}
      expansion={expansion(row.key)}
      icon={row.work.count != null ? workIcons[row.key === "currentHoliday" ? "holidays" : row.key] : undefined}
      sideAction={row.key !== "holidays" && row.key !== "currentHoliday" ? row.work.sideAction : row.href && <Link href={row.href} prefetch={false} aria-label={`${status.open} · ${row.work.title}`}>
        {status.open} <span aria-hidden="true">›</span>
      </Link>} />)}
    {directoryLinks.length > 0 && <WorkBanner
      kind="info"
      row
      lang={lang}
      title={t.directory}
      expansion={expansion("directory")}
      details={<>
        <p className="m-0 mb-2">{t.description}</p>
        <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2">
          {directoryLinks.map(({ key, href, title }) => <li key={key} className="min-w-0">
            <Link className="block break-words rounded-md px-2 py-1.5 font-semibold underline focus-visible:outline-2" href={href} prefetch={false}>{title}</Link>
          </li>)}
        </ul>
      </>}
    />}
  </section>;
}
