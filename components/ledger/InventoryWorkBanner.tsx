"use client";

import Link from "next/link";
import { useEffect, useState, type RefObject } from "react";
import LoadingState from "@/components/LoadingState";
import { WorkBannerGroup } from "@/components/work-banner/WorkBannerGroup";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { isAdmin } from "@/lib/supabase/auth";
import { INVENTORY_WORK_STATES, inventoryWorkHref, type InventoryWorkSummary } from "@/lib/ledger/inventory-work";
import { waitForLedgerCore } from "@/lib/ledger/inventory-work-start";

type Result = { scope: string; month: string; read: string; summary?: InventoryWorkSummary; failed: boolean; denied?: boolean };

export function InventoryWorkBanner({ month, revision, coreRead, lang }: {
  month: string; revision: number; lang: "ko" | "vi";
  /** The page's current ledger read. The summary starts after it, or after a bounded wait. */
  coreRead?: RefObject<Promise<void> | null>;
}) {
  const scope = useWorkBannerScope();
  const allowed = scope !== null && isAdmin();
  const [result, setResult] = useState<Result | null>(null);
  const [retry, setRetry] = useState(0);
  const read = `${revision}:${retry}`;
  useEffect(() => {
    if (!allowed || scope === null || readWorkBannerScope() !== scope) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && readWorkBannerScope() === scope;
    void (async () => {
      try {
        // The page starts its load in the same effect flush, after this child effect.
        await Promise.resolve();
        await waitForLedgerCore(coreRead?.current ?? null, controller.signal);
        if (!current()) return;
        const response = await fetch(`/api/admin/ledger/inventory-work?month=${month}`, {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        const data = await response.json();
        if (response.status === 401 || response.status === 403) {
          if (current()) setResult({ scope, month, read, failed: false, denied: true });
          return;
        }
        if (!response.ok || data.month !== month || data.summary?.complete !== true) throw new Error("INVENTORY_WORK_UNAVAILABLE");
        if (current()) setResult({ scope, month, read, summary: data.summary, failed: false });
      } catch {
        if (current()) setResult(previous => ({
          scope, month, read, summary: previous?.scope === scope && previous.month === month ? previous.summary : undefined, failed: true,
        }));
      }
    })();
    return () => controller.abort();
  }, [allowed, scope, month, read, coreRead]);

  if (!allowed) return null;
  const vi = lang === "vi";
  const refreshing = <LoadingState variant="more" label={vi ? "Đang kiểm tra việc ghi sổ phiếu nhập" : "입고 장부 업무 확인 중"} />;
  // Not read yet is neither zero work nor a failure.
  if (result?.scope !== scope || result.month !== month) return refreshing;
  if (result.denied) return null;
  const summary = result.summary;
  const labels = vi ? { pending: "Chờ xác nhận ghi sổ", review: "Cần kiểm tra chứng từ", failed: "Ghi sổ thất bại" }
    : { pending: "장부 확정대기", review: "원본 정합성 검토", failed: "장부 반영 실패" };
  const range = (total: number, selected: number) => vi
    ? `Tất cả ${total} · Tháng đang xem ${selected}`
    : `전체 ${total}건 · 선택월 ${selected}건`;
  return <>{result.read !== read && refreshing}<WorkBannerGroup key={scope} lang={lang} items={[
    result.failed && {
      id: "inventory-work-unavailable", kind: "failure",
      title: vi ? "Chưa xác minh được việc ghi sổ phiếu nhập" : "입고 장부 업무 확인 불가",
      description: summary && (vi ? "Số liệu dưới đây là lần xác minh gần nhất." : "아래 건수는 마지막 정상 확인 결과입니다."),
      action: <button type="button" onClick={() => setRetry(value => value + 1)}>{vi ? "Thử lại" : "다시 확인"}</button>,
    },
    !!summary?.total && {
      id: "inventory-work", kind: "pending",
      title: vi ? "Phiếu nhập cần kiểm tra ghi sổ" : "입고 장부 확인 필요",
      description: range(summary.total, summary.selected),
      details: <ul data-work-detail="list">
        {INVENTORY_WORK_STATES.map(state => {
          const group = summary.groups[state];
          if (!group?.count) return null;
          return <li key={state} data-work-detail="item">
            <div data-work-detail="heading"><strong>{labels[state]}</strong><span data-work-detail="meta">{range(group.count, group.selected)}</span></div>
            {group.targets.length > 0 && <div data-work-detail="actions">
              {group.targets.map(target => <Link key={target.rootId} href={inventoryWorkHref(target, state)} prefetch={false}>
                #{target.rootId} · <time dateTime={target.date}>{target.date}</time>
              </Link>)}
            </div>}
          </li>;
        })}
      </ul>,
    },
  ]} /></>;
}
