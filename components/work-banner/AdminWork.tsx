"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { AdminLeavePendingBanner } from "@/components/attendance/LeavePendingBanner";
import { invalidateAdminWorkHistory, readAdminWorkHistory } from "@/lib/auth/admin-work-history";
import { adminWorkDates, adminWorkKeys, parseAdminWorkSummary, type AdminWorkSummary } from "@/lib/auth/admin-work-summary";
import { readWorkBannerIdentity, readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { canManageBarKeeping, normalizeBarPermissionValue } from "@/lib/bar/permissions";
import { isInventoryPart } from "@/lib/inventory/parts";
import { ledgerSettingsHref } from "@/lib/partners/settings-view";
import { inventoryWorkAdminRoles } from "@/lib/sales/inventory-work-status";
import { canAccessAdmin, getUser, isAdmin, isManage } from "@/lib/supabase/auth";
import { WorkBanner } from "./WorkBanner";

const copy = {
  ko: {
    title: "미처리 업무",
    directory: "업무 화면에서 확인",
    description: "아래 업무의 현재 상태는 각 화면에서 확인할 수 있습니다.",
    pos: "POS 재고 미차감", inventory: "입고 장부 업무", supplier: "거래처 등록대기",
    sales: "POS 결제·영업 마감", attendance: "근태 확인", extra: "추가근무 확인",
    employees: "직원 설정 확인", bar: "BAR 키핑 만료", settlement: "거래처 정산",
    reserves: "준비금 확정대기", payroll: "급여 검토", holidays: "매장설정 → 공휴일 탭",
  },
  vi: {
    title: "Việc chưa xử lý",
    directory: "Xem tại màn hình nghiệp vụ",
    description: "Bạn có thể kiểm tra tình trạng hiện tại tại từng màn hình nghiệp vụ.",
    pos: "POS chưa trừ kho", inventory: "Ghi sổ phiếu nhập kho", supplier: "Nhà cung cấp chờ đăng ký",
    sales: "Thanh toán POS và chốt ngày", attendance: "Kiểm tra chấm công", extra: "Kiểm tra làm thêm",
    employees: "Kiểm tra cài đặt nhân viên", bar: "Hạn lưu giữ rượu tại BAR", settlement: "Quyết toán với đối tác",
    reserves: "Xác nhận khoản dự phòng", payroll: "Kiểm tra lương", holidays: "Cài đặt cửa hàng → Thẻ ngày lễ",
  },
} as const;

export function AdminWork({ lang }: { lang: keyof typeof copy }) {
  const headingId = useId();
  const scope = useWorkBannerScope();
  const user = scope === null ? null : getUser();
  if (scope === null || !user || !canAccessAdmin(user) || user.is_active === false || user.app_login_enabled === false) return null;

  const role = normalizeBarPermissionValue(user.role);
  const admin = isAdmin(user);
  const posHref = inventoryWorkAdminRoles.some(allowed => allowed === role) ? "/admin/sales"
    : role === "leader" && isInventoryPart(normalizeBarPermissionValue(user.part)) ? "/admin/sales/monthly" : null;

  return <AdminWorkSection key={scope} scope={scope} headingId={headingId} lang={lang} links={{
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

type WorkLink = Exclude<keyof typeof copy.ko, "title" | "directory" | "description">;

const summaryCopy = {
  ko: {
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
    holidayRead: "공휴일 미준비 · 조회 전용",
    holidayHold: "공휴일 생성기를 보완할 때까지 실제 생성을 보류합니다.",
    units: { supplier: "개 별칭", reserves: "건 예정 배정", bar: "건 키핑", holidays: "개 연도" },
  },
  vi: {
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
    holidayRead: "Chưa chuẩn bị ngày lễ · Chỉ xem",
    holidayHold: "Tạm hoãn tạo lịch cho đến khi hoàn tất việc cập nhật công cụ tạo ngày lễ.",
    units: { supplier: " tên nhà cung cấp", reserves: " khoản phân bổ dự kiến", bar: " hồ sơ lưu giữ", holidays: " năm" },
  },
} as const;

type SummaryRead = { result?: AdminWorkSummary; previous?: AdminWorkSummary; status: "ready" | "loading" | "failed" | "forbidden" | "unchecked" };

function useAdminWorkSummary(scope: string) {
  const [read, setRead] = useState<SummaryRead>({ status: "loading" });
  useEffect(() => {
    let controller = new AbortController();
    const identity = readWorkBannerIdentity();
    const current = (signal: AbortSignal) => !signal.aborted &&
      readWorkBannerScope() === scope && readWorkBannerIdentity() === identity;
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

function AdminWorkSection({ scope, headingId, lang, links }: {
  scope: string;
  headingId: string;
  lang: keyof typeof copy;
  links: Record<WorkLink, string | null>;
}) {
  const t = copy[lang];
  const status = summaryCopy[lang];
  const read = useAdminWorkSummary(scope);
  const dates = useAdminWorkDates();
  const dateMatches = (key: typeof adminWorkKeys[number], result: AdminWorkSummary) => {
    switch (key) {
      case "supplier": return true;
      case "reserves": return dates.reserveMonth === result.dates.reserveMonth;
      case "bar": return dates.bar.today === result.dates.bar.today;
      case "holidays": return dates.holidayYear === result.dates.holidayYear;
    }
  };
  const shown = new Set<WorkLink>();
  const banners = adminWorkKeys.map(key => {
    const item = read.result?.work[key];
    const prior = read.previous?.work[key];
    const previous = read.previous && prior?.status === "ready" && dateMatches(key, read.previous) &&
      (item?.status === "failed" || read.status === "failed")
      ? <div>{status.previous} · <time dateTime={prior.checkedAt}>{new Intl.DateTimeFormat(lang, {
        timeZone: "Asia/Ho_Chi_Minh", dateStyle: "short", timeStyle: "short",
      }).format(new Date(prior.checkedAt))}</time> · {prior.count}{status.units[key]}</div> : null;
    if (!item) return previous && <WorkBanner key={key} lang={lang} kind="follow-up" title={t[key]} description={previous} />;
    if (item.status === "forbidden" || item.status === "out-of-season") return null;
    const holidayReadOnly = key === "holidays" && read.result?.holidayAccess === "read";
    const title = key === "holidays"
      ? `${holidayReadOnly ? status.holidayRead : status.holiday} · ${read.result?.dates.holidayYear}`
      : key === "bar" ? status.bar : t[key];
    if (read.result && !dateMatches(key, read.result)) return <WorkBanner key={key} lang={lang} kind="info" title={t[key]} description={status.unread} />;
    if (item.status !== "ready") return <WorkBanner key={key} lang={lang} kind="follow-up" title={t[key]}
      description={<>{item.status === "incomplete" ? status.incomplete : status.failed}{previous}</>} />;
    if (item.count === 0) return null;
    shown.add(key);
    const href = key === "holidays" ? `/admin/settings/store?tab=holidays&year=${read.result?.dates.holidayYear}` : links[key];
    return <WorkBanner key={key} lang={lang} kind={holidayReadOnly ? "info" : "pending"} title={title} count={holidayReadOnly ? undefined : item.count} countSuffix={status.units[key]}
      description={key === "holidays" ? status.holidayHold : undefined}
      action={href && <Link className="font-semibold underline focus-visible:outline-2" href={href} prefetch={false}>{status.open} · {t[key]}</Link>} />;
  });
  return <section aria-labelledby={headingId} className="mb-4 min-w-0 space-y-2">
    <h2 id={headingId} className="m-0 text-sm font-bold text-slate-900">{t.title}</h2>
    <AdminLeavePendingBanner />
    {read.status !== "ready" && <WorkBanner lang={lang} kind={read.status === "loading" ? "info" : "follow-up"} title={status[read.status]} />}
    {banners}
    <WorkBanner
      kind="info"
      lang={lang}
      title={t.directory}
      details={<>
        <p className="m-0 mb-2">{t.description}</p>
        <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2">
          {(Object.keys(links) as WorkLink[]).map(key => {
            const href = links[key];
            return href && !shown.has(key) && <li key={key} className="min-w-0">
              <Link className="block break-words rounded-md px-2 py-1.5 font-semibold underline focus-visible:outline-2" href={href} prefetch={false}>{t[key]}</Link>
            </li>;
          })}
        </ul>
      </>}
    />
  </section>;
}
