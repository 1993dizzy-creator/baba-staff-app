"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import type { InventoryWorkEntry, InventoryWorkStatus } from "@/lib/sales/inventory-work-status";
import { WorkBanner } from "@/components/work-banner/WorkBanner";
import { WorkBannerGroup } from "@/components/work-banner/WorkBannerGroup";

const labels = {
  ko: {
    admin: "POS 재고 확인 필요", part: "담당 파트 POS 재고 확인 필요", waiting: "별도 확인 대기",
    failed: "POS 재고 미차감 현황을 조회하지 못했습니다", refresh: "다시 조회",
    countUnknown: "현재 건수 확인 불가", stale: "마지막 정상 조회 결과", checkedAt: "확인",
    selected: "선택 영업일", unknownDate: "영업일 확인 필요", receipt: "영수증", receipts: (count: number) => `영수증 ${count}건`, more: (count: number) => ` 외 ${count}개`,
    required: "필요 수량", available: "현재 재고", missing: "부족 수량", restore: "복구 대상", unknown: "미확인",
    execution: { available: "처리 조건 충족", held: "처리 보류", unconfirmed: "처리 가능 여부 확인 필요" },
    reasons: { shortage: "재고 부족 · 실재고 확인", reprocess: "재처리 필요 · 관리자 확인 요청",
      reprocessHeld: "재처리 보류 · 관리자 확인 요청", quantityUnknown: "수량 확인 필요",
      blocked: "업무 장애 · 차감 검토", deduction: "차감 대기 · 관리자 확인 요청",
      rollback: "취소 복구 대기 · 관리자 확인 요청", waiting: "별도 확인 필요" },
    causes: { shortage: "재고 부족", quantityUnknown: "수량 미확인", blocked: "차감 보류", reprocessHeld: "재처리 보류",
      reprocess: "재처리 필요", rollback: "취소 복구 대기", deduction: "차감 대기", waiting: "별도 확인" },
  },
  vi: {
    admin: "Cần kiểm tra tồn kho POS", part: "Cần kiểm tra tồn kho POS của bộ phận",
    waiting: "Chờ xác minh riêng", failed: "Không tải được tình trạng trừ kho POS", refresh: "Tải lại",
    countUnknown: "Chưa xác minh số lượng hiện tại", stale: "Kết quả lần tải thành công gần nhất", checkedAt: "Kiểm tra lúc",
    selected: "Ngày kinh doanh đã chọn", unknownDate: "Cần xác minh ngày kinh doanh", receipt: "Hóa đơn", receipts: (count: number) => `${count} hóa đơn`, more: (count: number) => ` và ${count} mặt hàng khác`,
    required: "Cần trừ", available: "Tồn hiện tại", missing: "Thiếu", restore: "Cần hoàn kho", unknown: "Chưa xác minh",
    execution: { available: "Đủ điều kiện xử lý", held: "Đang tạm dừng xử lý", unconfirmed: "Cần xác minh khả năng xử lý" },
    reasons: { shortage: "Thiếu hàng · kiểm tra tồn thực tế", reprocess: "Cần xử lý lại · báo quản lý",
      reprocessHeld: "Tạm dừng xử lý lại · báo quản lý", quantityUnknown: "Cần xác minh số lượng",
      blocked: "Vướng xử lý · kiểm tra trừ kho", deduction: "Chờ trừ kho · báo quản lý",
      rollback: "Chờ hoàn kho do hủy · báo quản lý", waiting: "Cần xác minh riêng" },
    causes: { shortage: "Thiếu hàng", quantityUnknown: "Chưa rõ số lượng", blocked: "Tạm dừng trừ kho", reprocessHeld: "Tạm dừng xử lý lại",
      reprocess: "Cần xử lý lại", rollback: "Chờ hoàn kho do hủy", deduction: "Chờ trừ kho", waiting: "Xác minh riêng" },
  },
} as const;

const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const calendarDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit" });
// Three decimals as in the notification. An amount that would then read 0 keeps its own, so 0 is only a real 0.
const shown = (value: number) => Number(value.toFixed(3)) || value;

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
  const quantity = (value: number | null, unit: string | null) =>
    value === null ? t.unknown : `${shown(value)}${unit ? ` ${unit}` : ""}`;
  const renderReceiptReasons = (entry: Entry) => {
    const reasons = entry.reasons.filter(reason => !entry.items.length || !entry.items.every(item => item.reasons.includes(reason)));
    return reasons.length > 0 ? <div>{reasons.map(reason => t.reasons[reason]).join(" / ")}</div> : null;
  };
  // The item to look at first (short, then unknown) and every cause of that day, the most concrete first.
  const summarize = (group: Entry[]) => {
    const items = group.flatMap(entry => entry.items);
    const main = items.find(item => item.shortage !== null && item.shortage > 0) ?? items.find(item => item.shortage === null) ?? items[0];
    const more = new Set(items.map(item => item.name)).size - 1;
    const causes = (Object.keys(t.causes) as (keyof typeof t.causes)[])
      .filter(cause => group.some(entry => entry.reasons.includes(cause))).map(cause => t.causes[cause]).join(" / ");
    return [main && `${main.name}${more > 0 ? t.more(more) : ""}`, causes].filter(Boolean).join(" · ");
  };
  return <div data-work-detail="list">{[...days.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([day, group]) => (
    <details key={day} data-work-detail="item">
      <summary className="cursor-pointer font-semibold">{day} · {t.receipts(group.length)}
        <div data-work-detail="meta">{summarize(group)}</div></summary>
      <ul data-work-detail="list">
        {group.map((entry, index) => <li key={entry.receiptId ?? index} data-work-detail="item">
          {entry.receiptId && <Link className="font-semibold" prefetch={false} href={`/admin/sales/receipts?${new URLSearchParams({
            receiptId: String(entry.receiptId), ...(entry.businessDate ? { businessDate: entry.businessDate } : {}),
          })}`}>{entry.refNo || `${t.receipt} #${entry.receiptId}`}</Link>}
          <div>
            <strong>{t.execution[entry.execution]}</strong>
            {entry.receiptId ? renderReceiptReasons(entry) : null}
          </div>
          <ul data-work-detail="list">{entry.items.map((item, itemIndex) => <li key={itemIndex} data-work-detail="item">
            <strong>{item.name}</strong>
            <dl data-work-detail="metrics">
              <div><dt>{t.required}</dt><dd>{quantity(item.required, item.unit)}</dd></div>
              <div><dt>{t.available}</dt><dd>{quantity(item.available, item.unit)}</dd></div>
              <div data-work-detail={item.shortage !== null && item.shortage > 0 ? "shortage" : undefined}>
                <dt>{t.missing}</dt><dd>{quantity(item.shortage, item.unit)}</dd>
              </div>
              {item.restore !== 0 && <div><dt>{t.restore}</dt><dd>{quantity(item.restore, item.unit)}</dd></div>}
            </dl>
            {item.reasons.length > 0 && <div>{item.reasons.map(reason => t.reasons[reason]).join(" / ")}</div>}
          </li>)}</ul>
        </li>)}
      </ul>
    </details>
  ))}</div>;
}

export function PosInventoryWorkBanner({ lang, mode, businessDate, refreshKey }: {
  lang: keyof typeof labels; mode: InventoryWorkStatus["scope"]; businessDate?: string; refreshKey?: number;
}) {
  const generation = useWorkBannerScope();
  const [revision, setRevision] = useState(0);
  const activeRequest = useRef<AbortController | null>(null);
  const [result, setResult] = useState<{
    generation: string;
    mode: InventoryWorkStatus["scope"];
    last?: { value: InventoryWorkStatus; checkedAt: Date };
    failed: boolean;
  }>();
  const t = labels[lang];
  useEffect(() => {
    const refresh = () => {
      // A pending read already covers focus. Manual and close refreshes can still replace it.
      if (!activeRequest.current) setRevision((value) => value + 1);
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  useEffect(() => {
    if (generation === null || readWorkBannerScope() !== generation) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    const clearActiveRequest = () => {
      if (activeRequest.current === controller) activeRequest.current = null;
    };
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
      } finally {
        clearActiveRequest();
      }
    })();
    return () => {
      controller.abort();
      clearActiveRequest();
    };
  }, [generation, mode, revision, refreshKey]);

  const scoped = result?.generation === generation && result.mode === mode ? result : undefined;
  if (!scoped?.last && !scoped?.failed) return null;
  const status = scoped.last?.value;
  const refresh = <button type="button" onClick={() => setRevision((value) => value + 1)} className="underline">{t.refresh}</button>;
  if (!status) return <WorkBanner lang={lang} kind="failure" title={t.failed} description={t.countUnknown} action={refresh} />;
  const hasWork = status.count > 0 || status.waitingCount > 0;
  if (!hasWork && !scoped.failed) return null;
  const readAt = scoped.last!.checkedAt;
  // An earlier result shown after a failed read may be from another day.
  const checked = <small data-work-detail="meta">{t.checkedAt} <time dateTime={readAt.toISOString()}>
    {scoped.failed ? `${calendarDay.format(readAt)} ` : ""}{clock.format(readAt)} ICT</time></small>;
  const footer = <div data-work-detail="heading">{checked}<span data-work-detail="actions">{refresh}</span></div>;
  const work = status.entries.filter((entry) => !entry.reasons.includes("waiting"));
  const waiting = status.entries.filter((entry) => entry.reasons.includes("waiting"));
  const selected = mode === "admin" && businessDate ? work.filter((entry) => entry.businessDate === businessDate).length : 0;
  return <div id="pos-inventory-work" className="mb-3 min-w-0 space-y-2">
    {scoped.failed && <WorkBanner lang={lang} kind="failure" title={t.failed}
      description={<>{t.stale}{hasWork ? "" : ` · ${t[mode]} 0`}</>}
      details={checked}
      action={hasWork ? undefined : refresh} />}
    <WorkBannerGroup key={`${generation}:${mode}`} lang={lang} items={[
      { id: "outstanding", kind: "pending", title: t[mode], count: status.count,
        description: selected > 0 ? `${t.selected} (${businessDate}) · ${t.receipts(selected)}` : null,
        details: <><WorkDetails lang={lang} entries={work} />{footer}</> },
      { id: "waiting", kind: "pending", title: t.waiting, count: status.waitingCount,
        details: <><WorkDetails lang={lang} entries={waiting} />{status.count === 0 && footer}</> },
    ]} />
  </div>;
}
