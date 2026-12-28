"use client";

import Link from "next/link";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { LeavePendingProvider, useAdminLeavePendingWork } from "@/components/attendance/LeavePendingBanner";
import { invalidateAdminWorkHistory, readAdminWorkHistory } from "@/lib/auth/admin-work-history";
import { adminWorkDates, adminWorkKeys, parseAdminWorkSummary, type AdminWorkSummary } from "@/lib/auth/admin-work-summary";
import { readWorkBannerIdentity, readWorkBannerScope, subscribeWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { canManageBarKeeping, normalizeBarPermissionValue } from "@/lib/bar/permissions";
import { ledgerSettingsHref } from "@/lib/partners/settings-view";
import { canAccessAdmin, getUser, isAdmin } from "@/lib/supabase/auth";
import { notificationHubText } from "@/lib/text/notifications";
import type { WorkBannerContent } from "./WorkBanner";
import { workIcons, workSheetCheck, workSheetOutline } from "./WorkIcons";
import styles from "./WorkBanner.module.css";

const copy = {
  ko: {
    supplier: "거래처 등록대기",
    reserves: "준비금 확정대기",
  },
  vi: {
    supplier: "Nhà cung cấp chờ đăng ký",
    reserves: "Xác nhận khoản dự phòng",
  },
} as const;

function readAdminWorkScope() {
  const scope = readWorkBannerScope();
  const user = scope === null ? null : getUser();
  return user && canAccessAdmin(user) && user.is_active !== false && user.app_login_enabled !== false ? scope : null;
}

function useAdminWorkScope() {
  return useSyncExternalStore(subscribeWorkBannerScope, readAdminWorkScope, () => null);
}

/**
 * The work summary of the admin home, read from the work itself. Every count opens the screen of that work, so it stays
 * reachable when its notification is off, was never created or is not meant for this user.
 */
export function AdminWork({ lang }: { lang: keyof typeof copy }) {
  const scope = useAdminWorkScope();
  const user = scope === null ? null : getUser();
  if (scope === null || !user) return null;
  const admin = isAdmin(user);
  const links: WorkLinks = {
    supplier: admin ? ledgerSettingsHref("partners", "pending") : undefined,
    reserves: admin ? ledgerSettingsHref("reserves") : undefined,
    // Link visibility only (the session has no is_active field); the BAR endpoint authorizes every read.
    bar: canManageBarKeeping({ ...user, is_active: true }) ? "/bar/keeping" : undefined,
  };
  return <LeavePendingProvider>
    <AdminWorkSection key={scope} scope={scope} lang={lang} links={links} />
  </LeavePendingProvider>;
}

/** The center is one page now; it answers this earlier address too, which older app shells still use. */
const notificationWorkHref = "/notifications?view=work";

const summaryCopy = {
  ko: {
    attention: "확인 필요",
    clear: "확인 필요 없음",
    partial: "일부 미확인",
    readFailed: "조회 실패",
    loading: "업무 확인 중",
    forbidden: "업무를 조회할 권한이 없습니다.",
    bar: "BAR 키핑 확인",
    holiday: "공휴일 미준비",
    holidayStatus: "공휴일 준비 상태",
    readOnly: "조회 전용",
    units: { supplier: "개 별칭", reserves: "건 예정 배정", bar: "건 키핑", holidays: "개 연도" },
  },
  vi: {
    attention: "Cần kiểm tra",
    clear: "Không cần kiểm tra",
    partial: "Chưa xác nhận một số mục",
    readFailed: "Không tải được",
    loading: "Đang kiểm tra công việc",
    forbidden: "Bạn không có quyền xem công việc.",
    bar: "Kiểm tra hồ sơ lưu giữ tại BAR",
    holiday: "Chưa chuẩn bị ngày lễ",
    holidayStatus: "Tình trạng chuẩn bị ngày lễ",
    readOnly: "Chỉ xem",
    units: { supplier: " tên nhà cung cấp", reserves: " khoản phân bổ dự kiến", bar: " hồ sơ lưu giữ", holidays: " năm" },
  },
} as const;

type SummaryRead = { result?: AdminWorkSummary; status: "ready" | "loading" | "failed" | "forbidden" | "unchecked" };
const summaryKeys = ["currentHoliday", ...adminWorkKeys] as const;
type SummaryKey = typeof summaryKeys[number];
type SummaryRow = { key: SummaryKey; work?: Pick<WorkBannerContent, "title" | "count" | "countSuffix">; unconfirmed?: boolean };

function useAdminWorkSummary(scope: string) {
  const [read, setRead] = useState<SummaryRead>({ status: "loading" });
  useEffect(() => {
    let controller = new AbortController();
    const identity = readWorkBannerIdentity();
    const current = (signal: AbortSignal) => !signal.aborted &&
      readAdminWorkScope() === scope && readWorkBannerIdentity() === identity;
    async function load(signal: AbortSignal) {
      if (!current(signal)) return;
      const history = readAdminWorkHistory(scope);
      try {
        const response = await fetch("/api/admin/work-summary", { cache: "no-store", signal });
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
        setRead({ status: "ready", result: body });
      } catch {
        if (current(signal)) {
          invalidateAdminWorkHistory();
          setRead({ status: "failed" });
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
  }, [scope]);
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

function WorkTarget({ href, children }: { href?: string; children: ReactNode }) {
  return href ? <Link className={styles.mainTarget} href={href} prefetch={false}>{children}</Link>
    : <span className={styles.mainTarget}>{children}</span>;
}

type WorkLinks = Record<"supplier" | "reserves" | "bar", string | undefined>;

function AdminWorkSection({ scope, lang, links }: { scope: string; lang: keyof typeof copy; links: WorkLinks }) {
  const t = copy[lang];
  const status = summaryCopy[lang];
  const leave = useAdminLeavePendingWork(lang);
  const read = useAdminWorkSummary(scope);
  const dates = useAdminWorkDates();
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
    const holidayYear = current ? currentYear : dates.holidayYear;
    const title = holiday ? `${status.holidayStatus} · ${holidayYear}` : key === "bar" ? status.bar : t[key];
    if (!item || item.status === "forbidden" || item.status === "out-of-season") return null;
    if (read.result && !dateMatches(key, read.result) || item.status !== "ready") return { key, unconfirmed: true };
    const readOnly = holiday && read.result?.holidayAccess === "read";
    return { key, work: {
      title: holiday && item.count > 0
        ? `${status.holiday} · ${holidayYear}${readOnly ? ` · ${status.readOnly}` : ""}` : title,
      count: item.count, countSuffix: status.units[holiday ? "holidays" : key],
    } };
  });
  const confirmedTypes = (leave?.kind === "pending" ? 1 : 0) +
    rows.filter(row => row && row.key !== "holidays" && row.key !== "currentHoliday" && row.work?.count).length;
  const hasUnconfirmedWork = read.status !== "ready" || (leave !== null && leave.count == null) || rows.some(row => row?.unconfirmed);
  const missingHolidays = rows.filter(row => row && (row.key === "currentHoliday" || row.key === "holidays") && row.work?.count === 1);
  const workCounts = rows.flatMap<{ key: keyof typeof workIcons; title: string; count: number; countSuffix?: string; href?: string }>(row =>
    row?.work?.count && row.key !== "holidays" && row.key !== "currentHoliday"
      ? [{ key: row.key, title: row.work.title, count: row.work.count, countSuffix: row.work.countSuffix, href: links[row.key] }]
      : []);
  if (leave?.kind === "pending" && leave.count != null) {
    workCounts.unshift({ key: "leave", title: leave.title, count: leave.count, countSuffix: leave.countSuffix, href: leave.href });
  }
  const allClear = confirmedTypes === 0 && !hasUnconfirmedWork && missingHolidays.length === 0;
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
        {workCounts.map(({ key, title, count, countSuffix, href }) => <li key={key}
          className={styles.mainCountItem} data-attention={key === "leave" || key === "reserves" ? true : undefined}
          title={`${title} · ${count}${countSuffix ?? ""}`}>
          <WorkTarget href={href}>
          <svg className={styles.mainWorkIcon} width="17" height="17" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {workIcons[key]}
          </svg>
          <span className={styles.srOnly}>{title} · </span>
          <span>{count}</span>
          <span className={styles.srOnly}>{countSuffix}</span>
          </WorkTarget>
        </li>)}
      </ul>}
      {missingHolidays.map(row => row && <p key={row.key} className={styles.mainStatus}>
        <Link className={styles.mainTarget} href={`/admin/settings/store?tab=holidays&year=${row.key === "currentHoliday" ? currentYear : dates.holidayYear}`}
          prefetch={false}>{row.work?.title}</Link>
      </p>)}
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
