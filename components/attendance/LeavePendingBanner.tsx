"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { WorkBannerContent } from "@/components/work-banner/WorkBanner";
import { WorkBannerGroup } from "@/components/work-banner/WorkBannerGroup";
import { WorkDetailLine, WorkDetailMore } from "@/components/work-banner/WorkDetailLine";
import { validWorkDetailCount, type LeaveWorkDetail } from "@/lib/auth/work-summary-details";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { isValidAttendanceDate } from "@/lib/attendance/api-policy";
import { LEAVE_WORK_CHANGED } from "@/lib/attendance/leave-state";
import { isAdmin } from "@/lib/supabase/auth";
import { useLanguage } from "@/lib/language-context";

const copy = {
  ko: { label: "휴무 승인대기", title: (count: number) => `휴무 승인대기 ${count}건`, unit: "건",
    loading: "휴무 승인대기 확인 중", incomplete: "휴무 승인대기 응답이 불완전합니다.",
    denied: "휴무 승인대기 조회 권한이 없습니다.",
    description: "확인이 필요한 휴무 신청이 있습니다.", open: "확인",
    refresh: "새로고침", failure: "휴무 승인대기 현황을 조회하지 못했습니다.", unknown: "현재 건수 확인 불가",
    checked: "마지막 확인", all: "전체 보기", missingName: "직원명 확인 불가", detailError: "휴무 목록을 확인하지 못했습니다." },
  vi: { label: "Đơn nghỉ chờ duyệt", title: (count: number) => `${count} đơn nghỉ chờ duyệt`, unit: " đơn",
    loading: "Đang kiểm tra đơn nghỉ chờ duyệt", incomplete: "Dữ liệu đơn nghỉ chờ duyệt chưa đầy đủ.",
    denied: "Bạn không có quyền xem đơn nghỉ chờ duyệt.",
    description: "Có đơn nghỉ cần được xem xét.", open: "Xem",
    refresh: "Tải lại", failure: "Không tải được danh sách đơn nghỉ chờ duyệt.", unknown: "Chưa xác minh số lượng hiện tại",
    checked: "Lần kiểm tra cuối", all: "Xem tất cả", missingName: "Chưa xác định tên nhân viên", detailError: "Không tải được danh sách đơn nghỉ." },
} as const;

type Summary = { count: number; date: string | null; recordId: number | null; checkedAt: Date; items?: LeaveWorkDetail[] };
type Result = { scope: string; summary: Summary | null; status: "ready" | "failed" | "incomplete" | "denied" };
let cached: Result | null = null;
const requests = new Map<boolean, { scope: string; promise: Promise<Result> }>();

function readSummary(scope: string, includeDetails: boolean) {
  const request = requests.get(includeDetails);
  if (request?.scope === scope) return request.promise;
  const promise = (async (): Promise<Result> => {
    const previous = () => cached?.scope === scope ? cached.summary : null;
    try {
      const response = await fetch(`/api/attendance/leave-pending-summary${includeDetails ? "?details=1" : ""}`, {
        cache: "no-store", signal: AbortSignal.timeout(6000),
      });
      if (response.status === 401 || response.status === 403) return { scope, summary: null, status: "denied" };
      if (!response.ok) return { scope, status: "failed", summary: previous() };
      const body = await response.json().catch(() => null);
      if (body?.ok !== true || !Number.isSafeInteger(body.pendingCount) || body.pendingCount < 0 ||
          (typeof body.hasPending === "boolean" && body.hasPending !== (body.pendingCount > 0))) {
        return { scope, status: "incomplete", summary: previous() };
      }
      const rawItems: unknown = body.items;
      const items = includeDetails && validWorkDetailCount(rawItems, body.pendingCount) &&
        rawItems.every(item => typeof item.userId === "number" && Number.isSafeInteger(item.userId) && item.userId > 0 &&
          (typeof item.name === "string" || item.name === null) && typeof item.date === "string" && isValidAttendanceDate(item.date))
        ? rawItems as LeaveWorkDetail[] : undefined;
      return { scope, status: "ready", summary: {
        count: body.pendingCount,
        date: isValidAttendanceDate(body.oldestWorkDate) ? body.oldestWorkDate : null,
        recordId: Number.isSafeInteger(body.oldestRecordId) && body.oldestRecordId > 0 ? body.oldestRecordId : null,
        checkedAt: new Date(),
        items,
      } };
    } catch {
      return { scope, status: "failed", summary: previous() };
    }
  })().then((result) => {
    if (readWorkBannerScope() === scope && requests.get(includeDetails)?.promise === promise) cached = result;
    return result;
  }).finally(() => {
    if (requests.get(includeDetails)?.promise === promise) requests.delete(includeDetails);
  });
  requests.set(includeDetails, { scope, promise });
  return promise;
}

function useLeavePendingSummary(refreshRevision = 0, includeDetails = false) {
  const pathname = usePathname();
  const scope = useWorkBannerScope();
  const [revision, setRevision] = useState(0);
  const read = useMemo(() => ({ pathname, scope, revision, refreshRevision, includeDetails }), [pathname, scope, revision, refreshRevision, includeDetails]);
  const [result, setResult] = useState<{ read: typeof read; data: Result } | null>(null);
  const mutationGeneration = useRef(0);
  const allowed = scope !== null && isAdmin();

  useEffect(() => {
    if (!allowed || scope === null || readWorkBannerScope() !== scope) return;
    let mounted = true;
    const generation = mutationGeneration.current;
    void readSummary(scope, includeDetails).then((data) => {
      if (mounted && generation === mutationGeneration.current && readWorkBannerScope() === scope) setResult({ read, data });
    });
    return () => { mounted = false; };
  }, [allowed, read, scope, includeDetails]);

  useEffect(() => {
    const refresh = () => {
      // A pre-mutation read cannot satisfy a request that follows a successful mutation.
      requests.clear();
      mutationGeneration.current += 1;
      setRevision((value) => value + 1);
    };
    window.addEventListener(LEAVE_WORK_CHANGED, refresh);
    return () => window.removeEventListener(LEAVE_WORK_CHANGED, refresh);
  }, []);

  return {
    allowed,
    scope,
    current: result?.read === read ? result.data : null,
    refresh: () => setRevision(value => value + 1),
  };
}

const SharedSummary = createContext<ReturnType<typeof useLeavePendingSummary> | null>(null);

export function LeavePendingProvider({ children, refreshRevision, includeDetails }: {
  children: ReactNode; refreshRevision?: number; includeDetails?: boolean;
}) {
  const summary = useLeavePendingSummary(refreshRevision, includeDetails);
  return <SharedSummary.Provider value={summary}>{children}</SharedSummary.Provider>;
}

export function useAdminLeavePendingWork(lang: keyof typeof copy, includeDetails = false): (WorkBannerContent & { readStatus: Result["status"] | "loading" }) | null {
  const read = useContext(SharedSummary);
  if (!read?.allowed) return null;
  const t = copy[lang];
  if (!read.current) return { readStatus: "loading", kind: "info", title: t.loading };
  const { status, summary } = read.current;
  if (status === "denied") return { readStatus: status, kind: "info", title: t.denied };
  const checkedAt = summary?.checkedAt.toLocaleString(lang === "vi" ? "vi-VN" : "ko-KR");
  if (status !== "ready" || !summary) return {
    readStatus: status,
    kind: "failure", title: status === "incomplete" ? t.incomplete : t.failure,
    description: summary ? <>{t.unknown} · <time data-work-detail="meta" dateTime={summary.checkedAt.toISOString()}>
      {t.checked} {checkedAt}</time> · {t.title(summary.count)}</> : t.unknown,
  };
  if (includeDetails && summary.count > 0) {
    const groups = new Map<number, LeaveWorkDetail[]>();
    for (const item of summary.items ?? []) {
      const group = groups.get(item.userId);
      if (group) group.push(item);
      else groups.set(item.userId, [item]);
    }
    return {
      readStatus: status, kind: "pending", title: t.label, count: summary.count, countSuffix: t.unit,
      details: <>
        {summary.items ? <ul data-work-detail="list">{[...groups].map(([userId, dates]) => {
          const first = dates[0];
          const name = first.name || t.missingName;
          const multipleYears = dates.some(item => item.date.slice(0, 4) !== first.date.slice(0, 4));
          return <li key={userId} data-work-detail="item">
            <WorkDetailLine href={leavePendingHref({ date: first.date, recordId: first.id })} label={t.open}>
              <strong>{name}</strong>{" · "}
              {dates.map((item, index) => {
                const [year, month, day] = item.date.split("-");
                const sameMonth = index > 0 && item.date.slice(0, 7) === dates[index - 1].date.slice(0, 7);
                const numericDate = lang === "ko" ? `${Number(month)}/${Number(day)}` : `${Number(day)}/${Number(month)}`;
                const shortDate = sameMonth ? `${Number(day)}${lang === "ko" ? "일" : ""}`
                  : multipleYears ? (lang === "ko" ? `${year}/${numericDate}` : `${numericDate}/${year}`) : numericDate;
                return <span key={item.id}>
                  {index > 0 && ", "}
                  <Link href={leavePendingHref({ date: item.date, recordId: item.id })} prefetch={false}
                    aria-label={`${name} · ${item.date} · ${t.open}`}>
                    <time dateTime={item.date}>{shortDate}</time>
                  </Link>
                </span>;
              })}
            </WorkDetailLine>
          </li>;
        })}</ul> : t.detailError}
        <WorkDetailMore href={leavePendingHref(summary)} label={t.all} lang={lang}
          total={summary.count} shown={summary.items?.length} />
      </>,
    };
  }
  return {
    readStatus: status,
    kind: summary.count > 0 ? "pending" : "info", title: t.label, count: summary.count, countSuffix: t.unit,
    sideAction: <Link href={leavePendingHref(summary.count > 0 ? summary : null)} prefetch={false} aria-label={`${t.open} · ${t.label}`}>{t.open} <span aria-hidden="true">›</span></Link>,
    details: summary.count > 0 ? <time data-work-detail="meta" dateTime={summary.checkedAt.toISOString()}>{t.checked} {checkedAt}</time> : undefined,
  };
}

export function LeavePendingBanner() {
  const read = useLeavePendingSummary();
  return <LeavePendingView read={read} />;
}

function leavePendingHref(summary: Pick<Summary, "date" | "recordId"> | null) {
  const query = new URLSearchParams();
  if (summary?.date) query.set("date", summary.date);
  if (summary?.date && summary.recordId) query.set("recordId", String(summary.recordId));
  return query.size ? `/attendance/leave?${query}` : "/attendance/leave";
}

function LeavePendingView({ read }: { read: ReturnType<typeof useLeavePendingSummary> }) {
  const { lang } = useLanguage();
  const t = copy[lang];
  const { allowed, scope, refresh: retry } = read;
  const current = read.current;
  if (!allowed || !current || current.status === "denied" || (current.status === "ready" && !current.summary?.count)) return null;
  const summary = current.summary;
  const checkedAt = summary?.checkedAt.toLocaleString(lang === "vi" ? "vi-VN" : "ko-KR");
  const open = <Link href={leavePendingHref(summary)} prefetch={false} className="underline">{t.open}</Link>;
  const refresh = <button className="underline" type="button" onClick={retry}>{t.refresh}</button>;
  return <WorkBannerGroup key={scope} lang={lang} items={[
    (current.status === "failed" || current.status === "incomplete") && {
      id: "leave-summary-failed", kind: "failure",
      title: current.status === "incomplete" ? t.incomplete : t.failure,
      description: summary ? <>{t.unknown} · <time data-work-detail="meta" dateTime={summary.checkedAt.toISOString()}>
        {t.checked} {checkedAt}</time> · {t.title(summary.count)}</> : t.unknown,
      action: refresh, sideAction: summary?.count ? open : undefined },
    current.status === "ready" && !!summary?.count && { id: "leave-pending", kind: "pending", title: t.title(summary.count),
      description: t.description,
      action: refresh, sideAction: open,
      details: <time data-work-detail="meta" dateTime={summary.checkedAt.toISOString()}>{t.checked} {checkedAt}</time> },
  ]} />;
}
