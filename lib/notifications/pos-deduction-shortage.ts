import "server-only";
import type { StockShortageItem } from "@/lib/sales/inventory-deduction-unified-preview";
import {
  findOpenNotifications,
  resolveNotification,
  upsertNotification,
  type NotificationWriteInput,
} from "./server.ts";

// BABA-NOTIFICATION-02A: POS receipt held back by an actual stock shortage.
//
// Event identity: one POS receipt (stable id) -> dedupe key "receipt:<id>:stock". Shortage amounts
// and the receipt fingerprint are display data only, so they never create a second event.
//
// Create: only on the FIRST detection, i.e. the deduction cron's confirmed write moved the receipt
//   from a non-shortage pending state into a shortage hold (repeat observations of the same hold do
//   not call the DB at all). Recipe / mapping / reprocess-gate holds are not shortages.
// Resolve: only on positive evidence that the receipt no longer needs the deduction (applied, or a
//   terminal no-op such as a cancel/rollback), confirmed by the cron's own write or by a manual
//   apply result. Lookup failures, timeouts or a receipt missing from a candidate list never resolve.
//   An occurrence that started after the confirmation is left alone (no stale resolve of a recurrence).
// Isolation: callers run this after their own business work and ignore its result; it never throws.

export const POS_DEDUCTION_TYPE = "inventory.pos_deduction_pending";

export const shortageDedupeKey = (receiptId: number) => `receipt:${receiptId}:stock`;

/** Pending status written by the deduction cron that already records a stock-shortage hold. */
export function isShortagePendingStatus(status: string | null | undefined) {
  return typeof status === "string"
    && status.split(":").some((token) => token === "insufficient_stock" || token === "insufficient_stock_after_reversal");
}

export type ShortageDetection = {
  receiptId: number;
  /** The receipt's own business date (from the row the cron just wrote), never the cron argument. */
  businessDate: string | null;
  refNo: string | null;
  items: StockShortageItem[];
};

export type DeductionClearance = {
  receiptId: number;
  /** DB time of the confirming write (cron) or the moment before a manual apply started. */
  confirmedAt: string;
  reason: "deduction_applied" | "deduction_not_required";
  outcome: string;
};

export type ShortageSyncSummary = {
  lookup: "skipped" | "ok" | "not_installed" | "failed" | "invalid_input" | "error";
  created: number;
  alreadyOpen: number;
  disabled: number;
  createFailed: number;
  resolved: number;
  alreadyResolved: number;
  newerOccurrence: number;
  resolveFailed: number;
  rpcCalls: number;
};

const BUSINESS_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ITEMS = 3;

function cleanText(value: string | null | undefined, max = 40) {
  const text = String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatQuantity(value: number, unit: string | null) {
  const rounded = Number.isFinite(value) ? Number(value.toFixed(3)) : 0;
  const suffix = cleanText(unit, 12);
  return `${rounded.toLocaleString("en-US", { maximumFractionDigits: 3 })}${suffix ? ` ${suffix}` : ""}`;
}

function clip(text: string, max = 500) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function buildShortageNotification(detection: ShortageDetection): NotificationWriteInput {
  const businessDate = detection.businessDate && BUSINESS_DATE.test(detection.businessDate) ? detection.businessDate : null;
  const receiptLabel = cleanText(detection.refNo, 40) || `#${detection.receiptId}`;
  const items = detection.items.slice(0, MAX_ITEMS);
  const more = detection.items.length - items.length;
  const ko: string[] = [`영업일 ${businessDate ?? "-"} · 영수증 ${receiptLabel}`];
  const vi: string[] = [`Ngày kinh doanh ${businessDate ?? "-"} · Hóa đơn ${receiptLabel}`];
  for (const item of items) {
    const name = cleanText(item.inventoryItemName) || `#${item.inventoryItemId}`;
    const products = item.posItemNames.slice(0, 2).map((product) => cleanText(product, 30)).filter(Boolean).join(", ");
    const required = formatQuantity(item.requiredQuantity, item.inventoryUnit);
    const current = formatQuantity(item.currentQuantity, item.inventoryUnit);
    const shortage = formatQuantity(item.shortageQuantity, item.inventoryUnit);
    ko.push(`${name}: 필요 ${required} / 현재 ${current} (부족 ${shortage})${products ? ` · 상품 ${products}` : ""}`);
    vi.push(`${name}: cần ${required} / tồn ${current} (thiếu ${shortage})${products ? ` · Món ${products}` : ""}`);
  }
  if (more > 0) {
    ko.push(`외 ${more}개 품목`);
    vi.push(`và ${more} mặt hàng khác`);
  }
  if (items.length === 0) {
    ko.push("재고 부족으로 차감하지 못했습니다.");
    vi.push("Không thể trừ kho do thiếu hàng.");
  }
  ko.push("입고 후 자동으로 다시 차감합니다. 재고차감 확인 화면에서 확인해 주세요.");
  vi.push("Sau khi nhập hàng, hệ thống sẽ tự trừ lại. Vui lòng kiểm tra tại màn hình trừ kho.");
  const query = businessDate
    ? `businessDate=${businessDate}&receiptId=${detection.receiptId}`
    : `receiptId=${detection.receiptId}`;
  return {
    typeCode: POS_DEDUCTION_TYPE,
    dedupeKey: shortageDedupeKey(detection.receiptId),
    severity: "warning",
    titleKo: "재고 부족으로 POS 영수증 미차감",
    titleVi: "Hóa đơn POS chưa trừ kho do thiếu hàng",
    bodyKo: clip(ko.join("\n")),
    bodyVi: clip(vi.join("\n")),
    subjectType: "pos_receipt",
    subjectId: String(detection.receiptId),
    href: `/admin/sales/receipts?${query}`,
  };
}

const emptySummary = (): ShortageSyncSummary => ({
  lookup: "skipped", created: 0, alreadyOpen: 0, disabled: 0, createFailed: 0,
  resolved: 0, alreadyResolved: 0, newerOccurrence: 0, resolveFailed: 0, rpcCalls: 0,
});

/**
 * One batched read (open occurrences of every involved receipt), then a create per first detection
 * without an open occurrence and a resolve per confirmed clearance with an older open occurrence.
 * Nothing at all is called when there is nothing to report.
 */
export async function syncPosDeductionShortageNotifications(input: {
  detected: ShortageDetection[];
  cleared: DeductionClearance[];
}): Promise<ShortageSyncSummary> {
  const summary = emptySummary();
  try {
    const receiptKeys = [...input.detected, ...input.cleared].map((entry) => shortageDedupeKey(entry.receiptId));
    if (receiptKeys.length === 0) return summary;

    const open = await findOpenNotifications(POS_DEDUCTION_TYPE, receiptKeys);
    summary.rpcCalls += 1;
    summary.lookup = open.status;
    // Lookup migration not applied: the resolve half of the lifecycle is missing, so create nothing.
    if (open.status === "not_installed" || open.status === "invalid_input") return summary;
    const openByKey = open.status === "ok" ? new Map(open.items.map((item) => [item.dedupeKey, item])) : null;

    for (const detection of input.detected) {
      if (openByKey?.has(shortageDedupeKey(detection.receiptId))) {
        summary.alreadyOpen += 1;
        continue;
      }
      const notification = buildShortageNotification(detection);
      let result = await upsertNotification(notification);
      summary.rpcCalls += 1;
      // Limited recovery: one immediate retry. Safe: the open-event unique key turns a duplicate
      // (e.g. a timed-out call that actually committed) into an observation, never a second event.
      if (result.status === "failed") {
        result = await upsertNotification(notification);
        summary.rpcCalls += 1;
      }
      if (result.status === "created") summary.created += 1;
      else if (result.status === "observed") summary.alreadyOpen += 1;
      else if (result.status === "disabled") summary.disabled += 1;
      else summary.createFailed += 1;
    }

    // Without the lookup there is no verified occurrence id, so nothing is resolved.
    if (!openByKey) return summary;
    for (const clearance of input.cleared) {
      const dedupeKey = shortageDedupeKey(clearance.receiptId);
      const occurrence = openByKey.get(dedupeKey);
      if (!occurrence) continue;
      const startedAt = Date.parse(occurrence.firstObservedAt);
      const confirmedAt = Date.parse(clearance.confirmedAt);
      if (!Number.isFinite(startedAt) || !Number.isFinite(confirmedAt) || startedAt > confirmedAt) {
        summary.newerOccurrence += 1;
        continue;
      }
      const result = await resolveNotification({
        notificationId: occurrence.id,
        typeCode: POS_DEDUCTION_TYPE,
        dedupeKey,
        reason: clearance.reason,
        evidence: { receiptId: clearance.receiptId, outcome: clearance.outcome, confirmedAt: clearance.confirmedAt },
      });
      summary.rpcCalls += 1;
      if (result.status === "resolved") summary.resolved += 1;
      else if (result.status === "already_resolved") summary.alreadyResolved += 1;
      else summary.resolveFailed += 1;
    }
    return summary;
  } catch (error) {
    console.error("[POS_DEDUCTION_NOTIFICATION_ERROR]", { name: (error as Error)?.name });
    return { ...summary, lookup: "error" };
  }
}

/**
 * Manual apply (admin unified execute): an applied / already-processed result is direct evidence
 * that the receipt's stock movement exists. confirmedAt is taken before the execution started, so an
 * occurrence that began during it is left open.
 */
export function manualDeductionClearances(
  results: Array<{ receiptId: number; result: string; actualOperationType: string | null }>,
  confirmedAt: string,
): DeductionClearance[] {
  return results
    .filter((item) => item.result === "applied" || item.result === "already_processed")
    .map((item) => ({
      receiptId: item.receiptId,
      confirmedAt,
      reason: item.actualOperationType === "rollback_canceled" ? "deduction_not_required" as const : "deduction_applied" as const,
      outcome: `manual_${item.result}:${item.actualOperationType ?? "unknown"}`,
    }));
}
