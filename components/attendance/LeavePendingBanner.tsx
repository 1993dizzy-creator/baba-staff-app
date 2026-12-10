"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { WorkBannerGroup } from "@/components/work-banner/WorkBannerGroup";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { isValidAttendanceDate } from "@/lib/attendance/api-policy";
import { LEAVE_WORK_CHANGED } from "@/lib/attendance/leave-state";
import { isAdmin } from "@/lib/supabase/auth";
import { useLanguage } from "@/lib/language-context";

const copy = {
  ko: { title: (count: number) => `휴무 승인대기 ${count}건`, description: "확인이 필요한 휴무 신청이 있습니다.", open: "확인",
    refresh: "새로고침", failure: "휴무 승인대기 현황을 조회하지 못했습니다.", unknown: "현재 건수 확인 불가",
    checked: "마지막 확인" },
  vi: { title: (count: number) => `${count} đơn nghỉ chờ duyệt`, description: "Có đơn nghỉ cần được xem xét.", open: "Xem",
    refresh: "Tải lại", failure: "Không tải được danh sách đơn nghỉ chờ duyệt.", unknown: "Chưa xác minh số lượng hiện tại",
    checked: "Lần kiểm tra cuối" },
} as const;

type Summary = { count: number; date: string | null; recordId: number | null; checkedAt: Date };
type Result = { scope: string; summary: Summary | null; status: "ready" | "failed" | "incomplete" | "denied" };
let cached: Result | null = null;
let request: { scope: string; promise: Promise<Result> } | null = null;

function readSummary(scope: string) {
  if (request?.scope === scope) return request.promise;
  const promise = (async (): Promise<Result> => {
    const previous = () => cached?.scope === scope ? cached.summary : null;
    try {
      const response = await fetch("/api/attendance/leave-pending-summary", {
        cache: "no-store", signal: AbortSignal.timeout(6000),
      });
      if (response.status === 401 || response.status === 403) return { scope, summary: null, status: "denied" };
      if (!response.ok) return { scope, status: "failed", summary: previous() };
      const body = await response.json().catch(() => null);
      if (body?.ok !== true || !Number.isSafeInteger(body.pendingCount) || body.pendingCount < 0 ||
          (typeof body.hasPending === "boolean" && body.hasPending !== (body.pendingCount > 0))) {
        return { scope, status: "incomplete", summary: previous() };
      }
      return { scope, status: "ready", summary: {
        count: body.pendingCount,
        date: isValidAttendanceDate(body.oldestWorkDate) ? body.oldestWorkDate : null,
        recordId: Number.isSafeInteger(body.oldestRecordId) && body.oldestRecordId > 0 ? body.oldestRecordId : null,
        checkedAt: new Date(),
      } };
    } catch {
      return { scope, status: "failed", summary: previous() };
    }
  })().then((result) => {
    if (readWorkBannerScope() === scope && request?.promise === promise) cached = result;
    return result;
  }).finally(() => {
    if (request?.promise === promise) request = null;
  });
  request = { scope, promise };
  return promise;
}

function useLeavePendingSummary(enabled: boolean) {
  const pathname = usePathname();
  const scope = useWorkBannerScope();
  const [revision, setRevision] = useState(0);
  const read = useMemo(() => ({ pathname, scope, revision }), [pathname, scope, revision]);
  const [result, setResult] = useState<{ read: typeof read; data: Result } | null>(null);
  const mutationGeneration = useRef(0);
  const allowed = enabled && scope !== null && isAdmin();

  useEffect(() => {
    if (!allowed || scope === null || readWorkBannerScope() !== scope) return;
    let mounted = true;
    const generation = mutationGeneration.current;
    void readSummary(scope).then((data) => {
      if (mounted && generation === mutationGeneration.current && readWorkBannerScope() === scope) setResult({ read, data });
    });
    return () => { mounted = false; };
  }, [allowed, read, scope]);

  useEffect(() => {
    if (!enabled) return;
    const refresh = () => {
      // A pre-mutation read cannot satisfy a request that follows a successful mutation.
      request = null;
      mutationGeneration.current += 1;
      setRevision((value) => value + 1);
    };
    window.addEventListener(LEAVE_WORK_CHANGED, refresh);
    return () => window.removeEventListener(LEAVE_WORK_CHANGED, refresh);
  }, [enabled]);

  return {
    allowed,
    scope,
    current: result?.read === read ? result.data : null,
    previous: cached?.scope === scope ? cached : null,
    refresh: () => setRevision(value => value + 1),
  };
}

const SharedSummary = createContext<ReturnType<typeof useLeavePendingSummary> | null>(null);

export function SharedLeavePendingBanner({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const enabled = !pathname.startsWith("/attendance");
  const summary = useLeavePendingSummary(enabled);
  return <SharedSummary.Provider value={summary}>
    {enabled && pathname !== "/admin" && <LeavePendingView read={summary} />}
    {children}
  </SharedSummary.Provider>;
}

export function AdminLeavePendingBanner() {
  const read = useContext(SharedSummary);
  return read ? <LeavePendingView read={read} embedded /> : null;
}

export function LeavePendingBanner() {
  const read = useLeavePendingSummary(true);
  return <LeavePendingView read={read} />;
}

function LeavePendingView({ read, embedded = false }: {
  read: ReturnType<typeof useLeavePendingSummary>;
  embedded?: boolean;
}) {
  const { lang } = useLanguage();
  const t = copy[lang];
  const { allowed, scope, refresh: retry } = read;
  const current = read.current ?? (embedded ? null : read.previous);
  if (!allowed || current?.status === "denied") return null;
  const previous = read.previous?.summary;
  if (embedded && !current) {
    return <p role="status" className="m-0 pb-1 text-xs text-slate-600">
      {lang === "ko" ? "휴무 승인대기 확인 중" : "Đang kiểm tra đơn nghỉ chờ duyệt"}
    </p>;
  }
  if (!current || (current.status === "ready" && !current.summary?.count)) return null;
  const summary = current.summary;
  const checkedAt = (summary ?? previous)?.checkedAt.toLocaleString(lang === "vi" ? "vi-VN" : "ko-KR");
  const query = new URLSearchParams();
  if (summary?.date) query.set("date", summary.date);
  if (summary?.date && summary.recordId) query.set("recordId", String(summary.recordId));
  const href = query.size ? `/attendance/leave?${query}` : "/attendance/leave";
  const refresh = <button className="underline" type="button" onClick={retry}>{t.refresh}</button>;
  return <div className={embedded ? undefined : "mx-auto w-full max-w-3xl px-3 pt-2"}>
    <WorkBannerGroup key={scope} lang={lang} items={[
      (current.status === "failed" || current.status === "incomplete") && {
        id: "leave-summary-failed", kind: "failure",
        title: embedded && current.status === "incomplete"
          ? (lang === "ko" ? "휴무 승인대기 응답이 불완전합니다." : "Dữ liệu đơn nghỉ chờ duyệt chưa đầy đủ.") : t.failure,
        description: embedded && summary && checkedAt ? `${t.unknown} · ${t.checked} ${checkedAt} · ${t.title(summary.count)}`
          : checkedAt ? `${t.checked} ${checkedAt}${summary?.count === 0 ? " · 0" : ""}` : t.unknown,
        action: refresh },
      (!embedded || current.status === "ready") && !!summary?.count && { id: "leave-pending", kind: "pending", title: t.title(summary.count),
        description: t.description,
        sideAction: <Link href={href} prefetch={embedded ? false : undefined} className="underline">{t.open}</Link>,
        details: <div className="flex flex-wrap justify-between gap-2"><span>{t.checked} {checkedAt}</span>{refresh}</div> },
    ]} />
  </div>;
}
