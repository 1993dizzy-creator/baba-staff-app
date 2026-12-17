"use client";

import Link from "next/link";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { useAdminLeavePendingWork } from "@/components/attendance/LeavePendingBanner";
import { invalidateAdminWorkHistory, readAdminWorkHistory } from "@/lib/auth/admin-work-history";
import { adminWorkDates, adminWorkKeys, parseAdminWorkSummary, type AdminWorkSummary } from "@/lib/auth/admin-work-summary";
import { readWorkBannerIdentity, readWorkBannerScope, subscribeWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { canManageBarKeeping, normalizeBarPermissionValue } from "@/lib/bar/permissions";
import { isInventoryPart } from "@/lib/inventory/parts";
import { ledgerSettingsHref } from "@/lib/partners/settings-view";
import { inventoryWorkAdminRoles } from "@/lib/sales/inventory-work-status";
import { canAccessAdmin, getUser, isAdmin, isManage } from "@/lib/supabase/auth";
import { notificationHubText } from "@/lib/text/notifications";
import { holidayGenerationHoldText } from "@/lib/text/work-banner";
import { WorkBanner, type WorkBannerContent } from "./WorkBanner";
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
  const scope = useAdminWorkScope();
  const user = scope === null ? null : getUser();
  if (scope === null || !user) return null;

  const role = normalizeBarPermissionValue(user.role);
  const admin = isAdmin(user);
  const posHref = inventoryWorkAdminRoles.some(allowed => allowed === role) ? "/admin/sales"
    : role === "leader" && isInventoryPart(normalizeBarPermissionValue(user.part)) ? "/admin/sales/monthly" : null;

  return <AdminWorkSection key={scope} scope={scope} headingId={headingId} lang={lang} hub={hub} links={{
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
  }} />;
}

export const notificationWorkHref = "/notifications?view=work";

type WorkLink = Exclude<keyof typeof copy.ko, "directory" | "description">;

const summaryCopy = {
  ko: {
    confirmed: (count: number) => `처리 필요 확인 · ${count}개 유형`,
    countUnavailable: "처리 필요 유형 수 미확인",
    loading: "업무 확인 중",
    failed: "업무를 확인할 수 없습니다.",
    incomplete: "공휴일 원본이 불완전합니다.",
    unread: "날짜 범위가 변경되었습니다. 메인에 다시 들어오면 확인합니다.",
    forbidden: "업무를 조회할 권한이 없습니다.",
    unchecked: "업무 변경 중에는 결과를 확정할 수 없습니다. 메인에 다시 들어오면 확인합니다.",
    previous: "마지막 확인",
    open: "상세 보기",
    bar: "BAR 키핑 확인",
    holiday: "공휴일 미준비",
    holidayHold: "생성 보류",
    readOnly: "조회 전용",
    units: { supplier: "개 별칭", reserves: "건 예정 배정", bar: "건 키핑", holidays: "개 연도" },
  },
  vi: {
    confirmed: (count: number) => `Đã xác nhận cần xử lý · ${count} loại`,
    countUnavailable: "Chưa xác nhận số loại cần xử lý",
    loading: "Đang kiểm tra công việc",
    failed: "Không thể kiểm tra công việc.",
    incomplete: "Dữ liệu gốc về ngày lễ chưa đầy đủ.",
    unread: "Khoảng ngày đã thay đổi. Quay lại trang chính để kiểm tra.",
    forbidden: "Bạn không có quyền xem công việc.",
    unchecked: "Chưa thể xác nhận trong lúc cập nhật. Quay lại trang chính để kiểm tra.",
    previous: "Lần kiểm tra gần nhất",
    open: "Xem chi tiết",
    bar: "Kiểm tra hồ sơ lưu giữ tại BAR",
    holiday: "Chưa chuẩn bị ngày lễ",
    holidayHold: "Tạm hoãn tạo lịch",
    readOnly: "Chỉ xem",
    units: { supplier: " tên nhà cung cấp", reserves: " khoản phân bổ dự kiến", bar: " hồ sơ lưu giữ", holidays: " năm" },
  },
} as const;

const workIcons = {
  leave: <path d="M5 6h14v14H5zM8 4v4m8-4v4M5 10h14m-10 5 2 2 4-4" />,
  supplier: <path d="M4 20h16M6 20V6l7-2v16m0-12h5v12M9 9h1m-1 4h1m-1 4h1m6-5h1m-1 4h1" />,
  reserves: <><rect x="4" y="6" width="16" height="13" rx="2" /><path d="M4 10h16m-5 4h2" /></>,
  bar: <path d="M5 5h14l-7 8-7-8Zm7 8v6m-4 0h8" />,
  holidays: <><circle cx="12" cy="12" r="9" /><path d="M10 8.5v7m4-7v7" /></>,
};

type SummaryRead = { result?: AdminWorkSummary; previous?: AdminWorkSummary; status: "ready" | "loading" | "failed" | "forbidden" | "unchecked" };
type SummaryKey = typeof adminWorkKeys[number];
type SummaryRow = { key: SummaryKey; work: WorkBannerContent; href?: string | null; unconfirmed?: boolean };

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

function AdminWorkSection({ scope, headingId, lang, hub, links }: {
  scope: string;
  headingId: string;
  lang: keyof typeof copy;
  hub: boolean;
  links: Record<WorkLink, string | null>;
}) {
  const t = copy[lang];
  const status = summaryCopy[lang];
  const leave = useAdminLeavePendingWork(lang);
  const read = useAdminWorkSummary(scope);
  const dates = useAdminWorkDates();
  const dateMatches = (key: SummaryKey, result: AdminWorkSummary) => {
    switch (key) {
      case "supplier": return true;
      case "reserves": return dates.reserveMonth === result.dates.reserveMonth;
      case "bar": return dates.bar.today === result.dates.bar.today;
      case "holidays": return dates.holidayYear === result.dates.holidayYear;
    }
  };
  const rows = adminWorkKeys.map((key): SummaryRow | null => {
    const item = read.result?.work[key];
    const prior = read.previous?.work[key];
    const title = key === "holidays" ? status.holiday : key === "bar" ? status.bar : t[key];
    const previous = read.previous && prior?.status === "ready" && dateMatches(key, read.previous) &&
      (item?.status === "failed" || read.status === "failed")
      ? <div>{status.previous} · <time dateTime={prior.checkedAt}>{new Intl.DateTimeFormat(lang, {
        timeZone: "Asia/Ho_Chi_Minh", dateStyle: "short", timeStyle: "short",
      }).format(new Date(prior.checkedAt))}</time> · {prior.count}{status.units[key]}</div> : null;
    if (!item) return previous && { key, work: { kind: "follow-up", title, description: previous } };
    if (item.status === "forbidden" || item.status === "out-of-season") return null;
    const holidayReadOnly = key === "holidays" && read.result?.holidayAccess === "read";
    if (read.result && !dateMatches(key, read.result)) {
      return { key, unconfirmed: true, work: { kind: "info", title, description: status.unread } };
    }
    if (item.status !== "ready") {
      return { key, unconfirmed: true, work: { kind: "follow-up", title,
        description: <>{item.status === "incomplete" ? status.incomplete : status.failed}{previous}</> } };
    }
    const holidayHold = key === "holidays" && item.count > 0;
    const href = key === "holidays" ? `/admin/settings/store?tab=holidays&year=${read.result?.dates.holidayYear}` : links[key];
    return { key, href, work: {
      kind: item.count === 0 || holidayHold ? "info" : "pending",
      title: holidayHold
        ? `${title} · ${read.result?.dates.holidayYear} · ${status.holidayHold}${holidayReadOnly ? ` · ${status.readOnly}` : ""}`
        : title,
      count: item.count, countSuffix: status.units[key],
      description: holidayHold ? holidayGenerationHoldText[lang] : undefined,
    } };
  });
  const confirmedTypes = (leave?.kind === "pending" ? 1 : 0) +
    rows.filter(row => row && row.key !== "holidays" && row.work.kind === "pending").length;
  const hasUnconfirmedWork = read.status !== "ready" || (leave !== null && leave.count == null) || rows.some(row => row?.unconfirmed);
  const showCount = confirmedTypes > 0 || !hasUnconfirmedWork;
  if (!hub) {
    const countText = showCount ? status.confirmed(confirmedTypes)
      : read.status === "loading" ? status.loading : status.countUnavailable;
    return <section aria-label={notificationHubText[lang].work} className={`${styles.card} ${styles.mainCard}`}>
      <p className={styles.mainCount}>{countText}</p>
      <Link className={styles.hubLink} href={notificationWorkHref} prefetch={false}>
        {notificationHubText[lang].openWork}
      </Link>
    </section>;
  }
  const directoryKeys = Object.keys(links) as WorkLink[];
  const directoryLinks = directoryKeys.flatMap<{ key: string; href: string; title: string }>(key => {
    const row = rows.find(row => row?.key === key);
    if (row?.href && row.work.count !== 0) return [];
    const href = row?.href ?? links[key];
    return href ? [{ key, href, title: t[key] }] : [];
  });
  if (leave?.count === 0) directoryLinks.unshift({ key: "leave", href: "/attendance/leave", title: leave.title });
  return <section aria-labelledby={headingId} className={styles.card}>
    <header className={styles.cardHeader}>
      <h1 id={headingId}>{notificationHubText[lang].work}</h1>
      {showCount && <p>{status.confirmed(confirmedTypes)}</p>}
    </header>
    {leave && leave.count !== 0 && <WorkBanner row lang={lang} {...leave} icon={leave.count != null ? workIcons.leave : undefined} />}
    {read.status !== "ready" && <WorkBanner row lang={lang} kind={read.status === "loading" ? "info" : "follow-up"} title={status[read.status]} />}
    {rows.map(row => row && row.work.count !== 0 && <WorkBanner key={row.key} row lang={lang} {...row.work}
      icon={row.work.count != null ? workIcons[row.key] : undefined}
      sideAction={row.href && <Link href={row.href} prefetch={false} aria-label={`${status.open} · ${row.work.title}`}>
        {status.open} <span aria-hidden="true">›</span>
      </Link>} />)}
    {directoryLinks.length > 0 && <WorkBanner
      kind="info"
      row
      lang={lang}
      title={t.directory}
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
