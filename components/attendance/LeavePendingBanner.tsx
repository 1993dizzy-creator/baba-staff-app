"use client";

import { useEffect, useRef, useState } from "react";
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
type Result = { scope: string; summary: Summary | null; failed: boolean };
let cached: Result | null = null;
let request: { scope: string; promise: Promise<Result> } | null = null;

function readSummary(scope: string) {
  if (request?.scope === scope) return request.promise;
  const promise = (async (): Promise<Result> => {
    try {
      const response = await fetch("/api/attendance/leave-pending-summary", {
        cache: "no-store", signal: AbortSignal.timeout(6000),
      });
      if (response.status === 401 || response.status === 403) return { scope, summary: null, failed: false };
      const body = await response.json();
      if (!response.ok || body.ok !== true || !Number.isSafeInteger(body.pendingCount) || body.pendingCount < 0) {
        throw new Error("LEAVE_SUMMARY_UNAVAILABLE");
      }
      return { scope, failed: false, summary: {
        count: body.pendingCount,
        date: isValidAttendanceDate(body.oldestWorkDate) ? body.oldestWorkDate : null,
        recordId: Number.isSafeInteger(body.oldestRecordId) && body.oldestRecordId > 0 ? body.oldestRecordId : null,
        checkedAt: new Date(),
      } };
    } catch {
      return { scope, failed: true, summary: cached?.scope === scope ? cached.summary : null };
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

export function LeavePendingBanner() {
  const pathname = usePathname();
  const scope = useWorkBannerScope();
  const { lang } = useLanguage();
  const t = copy[lang];
  const [result, setResult] = useState<Result | null>(null);
  const [revision, setRevision] = useState(0);
  const mutationGeneration = useRef(0);
  const allowed = scope !== null && isAdmin();

  useEffect(() => {
    if (!allowed || scope === null || readWorkBannerScope() !== scope) return;
    let mounted = true;
    const generation = mutationGeneration.current;
    void readSummary(scope).then((data) => {
      if (mounted && generation === mutationGeneration.current && readWorkBannerScope() === scope) setResult(data);
    });
    return () => { mounted = false; };
  }, [allowed, pathname, scope, revision]);

  useEffect(() => {
    const refresh = () => {
      // A pre-mutation read cannot satisfy a request that follows a successful mutation.
      request = null;
      mutationGeneration.current += 1;
      setRevision((value) => value + 1);
    };
    window.addEventListener(LEAVE_WORK_CHANGED, refresh);
    return () => window.removeEventListener(LEAVE_WORK_CHANGED, refresh);
  }, []);

  const current = result?.scope === scope ? result : cached?.scope === scope ? cached : null;
  if (!allowed || !current || (!current.failed && !current.summary?.count)) return null;
  const summary = current.summary;
  const checkedAt = summary?.checkedAt.toLocaleString(lang === "vi" ? "vi-VN" : "ko-KR");
  const query = new URLSearchParams();
  if (summary?.date) query.set("date", summary.date);
  if (summary?.date && summary.recordId) query.set("recordId", String(summary.recordId));
  const href = query.size ? `/attendance/leave?${query}` : "/attendance/leave";
  const refresh = <button className="underline" type="button" onClick={() => setRevision((value) => value + 1)}>{t.refresh}</button>;
  return <div className="mx-auto w-full max-w-3xl px-3 pt-2">
    <WorkBannerGroup key={scope} lang={lang} items={[
      current.failed && { id: "leave-summary-failed", kind: "failure", title: t.failure,
        description: checkedAt ? `${t.checked} ${checkedAt}${summary?.count === 0 ? " · 0" : ""}` : t.unknown,
        action: refresh },
      !!summary?.count && { id: "leave-pending", kind: "pending", title: t.title(summary.count),
        description: t.description,
        sideAction: <Link href={href} className="underline">{t.open}</Link>,
        details: <div className="flex flex-wrap justify-between gap-2"><span>{t.checked} {checkedAt}</span>{refresh}</div> },
    ]} />
  </div>;
}
