"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import type { InventoryWorkEntry, InventoryWorkStatus } from "@/lib/sales/inventory-work-status";
import { WorkBanner } from "@/components/work-banner/WorkBanner";
import { WorkBannerGroup } from "@/components/work-banner/WorkBannerGroup";

const labels = {
  ko: {
    admin: "전체 POS 재고 미차감", part: "담당 파트 POS 재고 미차감", waiting: "별도 확인 대기",
    failed: "POS 재고 미차감 현황을 조회하지 못했습니다", refresh: "다시 조회",
    countUnknown: "현재 건수 확인 불가", stale: "마지막 정상 조회 결과", checkedAt: "확인 시각",
    selected: "선택 영업일", unknownDate: "영업일 확인 필요", receipt: "영수증",
    required: "차감 필요", available: "확인 재고", missing: "부족", restore: "복구 대상", unknown: "확인 필요",
    execution: { available: "처리 조건 충족", held: "처리 보류", unconfirmed: "처리 가능 여부 확인 필요" },
    reasons: { shortage: "재고 부족 · 실재고 확인", reprocess: "재처리 필요 · 관리자 확인 요청",
      reprocessHeld: "재처리 보류 · 관리자 확인 요청", quantityUnknown: "수량 확인 필요",
      blocked: "업무 장애 · 차감 검토", deduction: "차감 대기 · 관리자 확인 요청",
      rollback: "취소 복구 대기 · 관리자 확인 요청", waiting: "별도 확인 필요" },
  },
  vi: {
    admin: "Tổng hóa đơn POS chưa trừ kho", part: "Hóa đơn POS chưa trừ kho của bộ phận",
    waiting: "Chờ xác minh riêng", failed: "Không tải được tình trạng trừ kho POS", refresh: "Tải lại",
    countUnknown: "Chưa xác minh số lượng hiện tại", stale: "Kết quả lần tải thành công gần nhất", checkedAt: "Đã kiểm tra lúc",
    selected: "Ngày kinh doanh đã chọn", unknownDate: "Cần xác minh ngày kinh doanh", receipt: "Hóa đơn",
    required: "Cần trừ", available: "Tồn đã kiểm tra", missing: "Thiếu", restore: "Cần hoàn kho", unknown: "Cần xác minh",
    execution: { available: "Đủ điều kiện xử lý", held: "Đang tạm dừng xử lý", unconfirmed: "Cần xác minh khả năng xử lý" },
    reasons: { shortage: "Thiếu hàng · kiểm tra tồn thực tế", reprocess: "Cần xử lý lại · báo quản lý",
      reprocessHeld: "Tạm dừng xử lý lại · báo quản lý", quantityUnknown: "Cần xác minh số lượng",
      blocked: "Vướng xử lý · kiểm tra trừ kho", deduction: "Chờ trừ kho · báo quản lý",
      rollback: "Chờ hoàn kho do hủy · báo quản lý", waiting: "Cần xác minh riêng" },
  },
} as const;

type Entry = InventoryWorkEntry & { receiptId?: number; refNo?: string | null };

function WorkDetails({ entries, lang }: { entries: Entry[]; lang: keyof typeof labels }) {
  const t = labels[lang];
  const days = new Map<string, Entry[]>();
  for (const entry of entries) {
    const day = entry.businessDate ?? t.unknownDate;
    const group = days.get(day) ?? [];
    group.push(entry);
    days.set(day, group);
  }
  return [...days.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([day, group]) => (
    <details key={day} className="min-w-0 break-words py-1">
      <summary className="cursor-pointer">{day} · {group.length}</summary>
      <ul className="space-y-2 pt-2">
        {group.map((entry, index) => <li key={index} className="border-t border-current/15 pt-2">
          {entry.receiptId && <Link className="underline" prefetch={false} href={`/admin/sales/receipts?${new URLSearchParams({
            receiptId: String(entry.receiptId), ...(entry.businessDate ? { businessDate: entry.businessDate } : {}),
          })}`}>{entry.refNo || `${t.receipt} #${entry.receiptId}`}</Link>}
          {entry.receiptId && <p>{entry.reasons.map((reason) => t.reasons[reason]).join(" / ")}</p>}
          <p>{t.execution[entry.execution]}</p>
          {entry.items.map((item, itemIndex) => <div key={itemIndex} className="mt-1">
            <strong>{item.name}</strong>
              <p>{t.required} {item.required} · {t.available} {item.available ?? t.unknown} · {t.missing} {item.shortage ?? t.unknown}{item.unit ? ` (${item.unit})` : ""}</p>
              {item.restore !== 0 && <p>{t.restore} {item.restore ?? t.unknown}{item.unit ? ` (${item.unit})` : ""}</p>}
            <p>{item.reasons.map((reason) => t.reasons[reason]).join(" / ")}</p>
          </div>)}
        </li>)}
      </ul>
    </details>
  ));
}

export function PosInventoryWorkBanner({ lang, mode, businessDate, refreshKey }: {
  lang: keyof typeof labels; mode: InventoryWorkStatus["scope"]; businessDate?: string; refreshKey?: number;
}) {
  const generation = useWorkBannerScope();
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{
    generation: string;
    mode: InventoryWorkStatus["scope"];
    last?: { value: InventoryWorkStatus; checkedAt: Date };
    failed: boolean;
  }>();
  const t = labels[lang];
  useEffect(() => {
    const refresh = () => setRevision((value) => value + 1);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  useEffect(() => {
    if (generation === null || readWorkBannerScope() !== generation) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && readWorkBannerScope() === generation;
    void (async () => {
      try {
        const response = await fetch("/api/admin/sales/inventory-deductions/work-status", {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]),
        });
        if (response.status === 401 || response.status === 403) {
          if (current()) setResult({ generation, mode, failed: false });
          return;
        }
        const body = await response.json();
        if (response.ok && body.ok === true && body.status?.scope && body.status.scope !== mode) {
          if (current()) setResult({ generation, mode, failed: false });
          return;
        }
        if (!response.ok || body.ok !== true || body.status?.scope !== mode) throw new Error("WORK_STATUS_UNAVAILABLE");
        if (current()) setResult({ generation, mode, last: { value: body.status, checkedAt: new Date() }, failed: false });
      } catch {
        if (current()) setResult((previous) => ({
          generation, mode, failed: true,
          last: previous?.generation === generation && previous.mode === mode ? previous.last : undefined,
        }));
      }
    })();
    return () => controller.abort();
  }, [generation, mode, revision, refreshKey]);

  const scoped = result?.generation === generation && result.mode === mode ? result : undefined;
  if (!scoped?.last && !scoped?.failed) return null;
  const status = scoped.last?.value;
  const refresh = <button type="button" onClick={() => setRevision((value) => value + 1)} className="underline">{t.refresh}</button>;
  if (!status) return <WorkBanner lang={lang} kind="failure" title={t.failed} description={t.countUnknown} action={refresh} />;
  const hasWork = status.count > 0 || status.waitingCount > 0;
  if (!hasWork && !scoped.failed) return null;
  const checkedAt = scoped.last!.checkedAt.toLocaleString(lang === "ko" ? "ko-KR" : "vi-VN");
  const work = status.entries.filter((entry) => !entry.reasons.includes("waiting"));
  const waiting = status.entries.filter((entry) => entry.reasons.includes("waiting"));
  return <div id="pos-inventory-work" className="mb-3 min-w-0 space-y-2">
    {scoped.failed && <WorkBanner lang={lang} kind="failure" title={t.failed}
      description={`${t.stale} · ${t.checkedAt} ${checkedAt}${hasWork ? "" : ` · ${t[mode]} 0`}`}
      action={hasWork ? undefined : refresh} />}
    <WorkBannerGroup key={`${generation}:${mode}`} lang={lang} items={[
      { id: "outstanding", kind: "pending", title: t[mode], count: status.count, action: refresh,
        description: [
          mode === "admin" && businessDate
            ? `${t.selected} (${businessDate}) · ${work.filter((entry) => entry.businessDate === businessDate).length}` : null,
          `${t.checkedAt} ${checkedAt}`,
        ].filter(Boolean).join(" · "),
        details: <WorkDetails lang={lang} entries={work} /> },
      { id: "waiting", kind: "pending", title: t.waiting, count: status.waitingCount,
        description: status.count === 0 ? `${t.checkedAt} ${checkedAt}` : undefined,
        details: <WorkDetails lang={lang} entries={waiting} />, action: status.count === 0 ? refresh : undefined },
    ]} />
  </div>;
}
