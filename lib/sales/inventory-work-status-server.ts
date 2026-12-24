import "server-only";
import { INVENTORY_PART_VALUES } from "@/lib/inventory/parts";
import { buildShortageNotification, shortageTargets } from "@/lib/notifications/pos-deduction-shortage";
import { evaluateInventoryDeductionPreview, type InventoryDeductionPreviewData } from "@/lib/sales/inventory-deduction-preview";
import {
  evaluateUnifiedInventoryDeductionPreview,
  normalizeInventoryWorkLines,
  type UnifiedInventoryDeductionPreviewReceipt,
  type InventoryWorkDeductionRow,
  type InventoryWorkReceiptRow,
  type InventoryWorkWorkflowRow,
} from "@/lib/sales/inventory-deduction-unified-preview";
import type { InventoryWorkEntry, InventoryWorkItem, InventoryWorkReason, InventoryWorkStatus } from "./inventory-work-status";

type PreviewData = Omit<InventoryDeductionPreviewData, "receipts" | "payments" | "appliedDeductions">;
type SnapshotDeduction = InventoryWorkDeductionRow & InventoryDeductionPreviewData["appliedDeductions"][number];
export type InventoryWorkSnapshot = PreviewData & {
  status: "ok";
  receipts: (InventoryWorkReceiptRow & InventoryDeductionPreviewData["receipts"][number] & {
    receipt_work?: boolean;
    inventory_deduction_auto_eligible_at?: string | null;
  })[];
  deductions: SnapshotDeduction[];
  workflows: InventoryWorkWorkflowRow[];
  reprocessHolds?: { receipt_id: number; receipt_content_fingerprint: string; error_message: string }[];
  /** Shortages confirmed in the notification center, still valid there. Absent before migration 20261224150641. */
  confirmedShortages?: ConfirmedShortage[];
};
type ConfirmedShortage = { receipt_id: number; facts: { itemCount?: number | null; items?: unknown }; body_ko: string | null };

const dates = { businessDateFrom: "1970-01-01", businessDateTo: "2999-12-31" };
const round = (value: number) => Number(value.toFixed(6));
function knownQuantity(value?: number | string | null) {
  return value != null && String(value).trim() !== "" && Number.isFinite(Number(value)) ? round(Number(value)) : null;
}

function inventoryPart(value?: string | null) {
  const normalized = value?.trim().toLowerCase();
  return INVENTORY_PART_VALUES.find((part) => part === normalized) ?? null;
}

/**
 * The present shortage is the confirmed one: the same short items and amounts the notification keeps as its facts, or,
 * for a notification older than those facts, the very text that was confirmed. The cron does not write a changed
 * amount into an open notification, so the confirmation alone does not prove it.
 */
function isConfirmedShortage(
  confirmed: ConfirmedShortage | undefined, current: UnifiedInventoryDeductionPreviewReceipt, businessDate: string | null,
) {
  const items = current.stockShortageItems;
  if (!confirmed?.facts || !items.length) return false;
  if (Array.isArray(confirmed.facts.items)) {
    const targets = shortageTargets(items, null).flatMap((item) => "name" in item && item.shortage != null ? [[item.id, item.shortage]] : []);
    return confirmed.facts.itemCount === items.length && JSON.stringify(confirmed.facts.items) === JSON.stringify(targets.slice(0, 100));
  }
  return confirmed.body_ko !== null && confirmed.body_ko === buildShortageNotification({
    receiptId: current.receiptId, businessDate, refNo: current.refNo, items,
  }).bodyKo;
}

const MINUTE = 60_000;
/** vercel.json: sales-deductions every 15 minutes 10:00-18:45 UTC, sales-deductions-final 20:05 UTC. */
export function nextDeductionRun(after: number) {
  for (let run = Math.floor(after / (5 * MINUTE)) * 5 * MINUTE + 5 * MINUTE; ; run += 5 * MINUTE) {
    const at = new Date(run), hour = at.getUTCHours(), minute = at.getUTCMinutes();
    if ((hour >= 10 && hour <= 18 && minute % 15 === 0) || (hour === 20 && minute === 5)) return run;
  }
}

/** In the automatic queue, never tried, and its run is not overdue. Without the queue time nothing is assumed. */
function isAwaitingAutomaticRun(receipt: InventoryWorkSnapshot["receipts"][number], now: number) {
  const queuedAt = Date.parse(receipt.inventory_deduction_auto_eligible_at ?? "");
  return Number.isFinite(queuedAt) && !receipt.inventory_deduction_pending_status &&
    !receipt.inventory_deduction_last_checked_at && now < nextDeductionRun(queuedAt) + 20 * MINUTE;
}

export function evaluateInventoryWork(
  snapshot: InventoryWorkSnapshot,
  scope: { scope: "admin" } | { scope: "part"; part: string | null },
  // Same first gate as prepareAndApplyReprocessInventoryDeduction, without invoking the writer.
  reprocessEnabled = process.env.POS_REPROCESS_P1_ENABLED === "enabled",
  now = Date.now(),
): InventoryWorkStatus {
  const raw = evaluateInventoryDeductionPreview(dates, {
    ...snapshot,
    receipts: snapshot.receipts.filter((r) => r.payment_status === 3 && !r.is_canceled),
    payments: [],
    appliedDeductions: snapshot.deductions,
  }, { receiptLocalStock: true });
  const unified = evaluateUnifiedInventoryDeductionPreview(
    dates, snapshot.receipts, normalizeInventoryWorkLines(snapshot.lines), raw, snapshot.deductions, snapshot.workflows,
    { latestWorkflowOnly: true },
  );
  const rawById = new Map(raw.receipts.map((r) => [r.receiptId, r]));
  const deductions = new Map(snapshot.deductions.map((d) => [d.id, d]));
  const inventory = new Map(snapshot.inventoryRows.map((i) => [i.id, i]));
  const recordedHolds = new Map((snapshot.reprocessHolds ?? []).map((row) => [row.receipt_id, row]));
  const confirmedShortages = new Map((snapshot.confirmedShortages ?? []).map((row) => [row.receipt_id, row]));
  const receiptsWithLines = new Set(snapshot.lines.map((l) => l.receipt_id));
  const entries: (InventoryWorkEntry & { receiptId: number; refNo: string | null })[] = [];
  const actorPart = scope.scope === "part" ? inventoryPart(scope.part) : null;
  let waitingCount = 0;

  for (const [index, current] of unified.receipts.entries()) {
    const receipt = snapshot.receipts[index];
    const operation = current.operationType;
    const rawReceipt = rawById.get(receipt.id);
    const unmapped = rawReceipt?.lines.some((line) =>
      ["missing_mapping", "invalid_mapping", "manual_review"].includes(line.status));
    const pending = receipt.inventory_deduction_pending_fingerprint === current.currentFingerprint
      ? receipt.inventory_deduction_pending_status?.split(":") ?? [] : [];
    const recordedHold = recordedHolds.get(receipt.id);
    const matchingHold = recordedHold?.receipt_content_fingerprint === current.currentFingerprint &&
      current.lastProcessedFingerprint !== current.currentFingerprint ? recordedHold.error_message : null;
    if (receipt.receipt_work === false && !receipt.is_canceled && !matchingHold) continue;
    const reprocess = current.workIntent === "reprocess_modified" ||
      Boolean(matchingHold && !receipt.is_canceled && receipt.payment_status === 3);
    const rollback = current.workIntent === "rollback_canceled";
    const waiting = (receipt.payment_status === 3 && !receipt.is_canceled && !reprocess && operation === "no_op" &&
        (!receiptsWithLines.has(receipt.id) || unmapped) &&
        current.activeDeductionCount === 0 && current.successfulWorkflowReceiptIds.length === 0)
      || current.blockingReasons.some((reason) => reason === "canceled_without_active_deduction");
    if (operation === "no_op" && !waiting && !reprocess) continue;

    const quantities = new Map<number, number>();
    for (const line of rawReceipt?.lines ?? []) {
      for (const d of line.deductions) {
        quantities.set(d.inventoryItemId, round((quantities.get(d.inventoryItemId) ?? 0) + d.deductQuantity));
      }
    }
    const reversals = new Map<number, number | null>();
    let missingTarget = false;
    if (reprocess || rollback) {
      for (const id of current.activeDeductionIds) {
        const deduction = deductions.get(id);
        if (deduction?.inventory_item_id == null) {
          missingTarget = true;
          continue;
        }
        const target = deduction.inventory_item_id;
        const quantity = knownQuantity(deduction.deduct_quantity_total ?? deduction.deduct_quantity);
        const previous = reversals.get(target);
        reversals.set(target, previous === null || quantity === null ? null : round((previous ?? 0) + quantity));
        if (!quantities.has(target)) quantities.set(target, 0);
      }
    }
    const receiptHold = Boolean(receipt.inventory_deduction_processing_paused ||
      receipt.inventory_deduction_processing_error || pending.includes("failed"));
    const blocked = unmapped || receiptHold || (operation === "needs_check" &&
      (current.blockingReasons.some((reason) => !rawReceipt?.blockedReasons.includes(reason) || rawReceipt.status !== "insufficient_stock")
        || rawReceipt?.lines.some((line) => line.blocksReceipt && line.status !== "insufficient_stock")));
    const inputs = Array.from(quantities, ([inventoryId, required]) => {
      const item = inventory.get(inventoryId);
      const available = knownQuantity(item?.quantity);
      const restore = reversals.get(inventoryId);
      const restoreQuantity = restore === undefined ? 0 : restore;
      const shortage = available === null || restoreQuantity === null ? null
        : required > 0 ? round(Math.max(0, required - available - restoreQuantity)) : 0;
      return { inventoryId, item, available, required, restore: restoreQuantity, shortage };
    });
    // Use the whole receipt to decide if execution is held. Item quantities remain scoped.
    const quantityUnknown = missingTarget || inputs.some((item) => item.shortage === null);
    const hardHold = receiptHold || (!reprocess && !current.canExecute)
      || (reprocess && (!reprocessEnabled || operation === "no_op" || (operation === "needs_check" && blocked) ||
        pending.includes("pos_reprocess_migration_required") ||
        Boolean(matchingHold && matchingHold !== "insufficient_stock_after_reversal")));
    const noShortage = inputs.length > 0 && !quantityUnknown && inputs.every((item) => item.shortage === 0);
    // Not work for the banner (the receipt, its review and its records stay as they are):
    // - a first deduction the next automatic run makes;
    if (operation === "initial_apply" && current.canExecute && noShortage && !receiptHold &&
      isAwaitingAutomaticRun(receipt, now)) continue;
    // - a first deduction held only by the physical-count boundary, reviewed in the receipt's deduction detail;
    if (receipt.inventory_deduction_processing_error === "stock_check_boundary_requires_review" && noShortage &&
      !receipt.inventory_deduction_processing_paused && !pending.includes("failed") && !reprocess && !rollback &&
      !receipt.is_canceled && rawReceipt?.status === "ready") continue;
    // - a hold for stock alone that an administrator confirmed in the notification center.
    if (current.stockShortage && !receiptHold && !quantityUnknown && !reprocess &&
      isConfirmedShortage(confirmedShortages.get(receipt.id), current, receipt.business_date)) continue;
    const execution = waiting ? "unconfirmed" : hardHold || quantityUnknown ||
      inputs.some((item) => item.shortage !== null && item.shortage > 0) ? "held" : "available";
    const baseReason: InventoryWorkReason = waiting ? "waiting" : rollback ? "rollback"
      : reprocess ? execution === "held" ? "reprocessHeld" : "reprocess"
      : receiptHold ? "blocked" : "deduction";
    const items: InventoryWorkItem[] = [];
    for (const { inventoryId, item, available, required, restore, shortage } of inputs) {
      const part = inventoryPart(item?.part);
      if (scope.scope === "part" && (part === null || part !== actorPart)) continue;
      const reasons: InventoryWorkReason[] = shortage === null ? ["quantityUnknown"] : shortage > 0 ? ["shortage"] : [];
      if (baseReason !== "deduction" || reasons.length === 0) reasons.push(baseReason);
      if ((reprocess || rollback) && receiptHold) reasons.push("blocked");
      items.push({ name: item?.item_name_vi || item?.item_name || `#${inventoryId}`, unit: item?.unit ?? null,
        required, restore, available, shortage, reasons });
    }
    if (scope.scope === "part" && items.length === 0) continue;
    const reasons = new Set(items.flatMap((item) => item.reasons));
    if (scope.scope === "admin" && blocked && !waiting) reasons.add("blocked");
    if (scope.scope === "admin" && quantityUnknown) reasons.add("quantityUnknown");
    if (reasons.size === 0) reasons.add(baseReason);
    if (waiting) waitingCount++;
    entries.push({
      receiptId: receipt.id, refNo: receipt.ref_no,
      businessDate: receipt.business_date, items, reasons: [...reasons], execution,
    });
  }

  const counts = { count: entries.length - waitingCount, waitingCount };
  if (scope.scope === "admin") return { scope: "admin", ...counts, entries };
  return {
    scope: "part", ...counts,
    entries: entries.map(({ businessDate, items, reasons, execution }) => ({ businessDate, items, reasons, execution })),
  };
}
