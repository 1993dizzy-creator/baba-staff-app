import "server-only";
import { INVENTORY_PART_VALUES } from "@/lib/inventory/parts";
import { evaluateInventoryDeductionPreview, type InventoryDeductionPreviewData } from "@/lib/sales/inventory-deduction-preview";
import {
  evaluateUnifiedInventoryDeductionPreview,
  normalizeInventoryWorkLines,
  type InventoryWorkDeductionRow,
  type InventoryWorkReceiptRow,
  type InventoryWorkWorkflowRow,
} from "@/lib/sales/inventory-deduction-unified-preview";
import type { InventoryWorkEntry, InventoryWorkItem, InventoryWorkReason, InventoryWorkStatus } from "./inventory-work-status";

type PreviewData = Omit<InventoryDeductionPreviewData, "receipts" | "payments" | "appliedDeductions">;
type SnapshotDeduction = InventoryWorkDeductionRow & InventoryDeductionPreviewData["appliedDeductions"][number];
export type InventoryWorkSnapshot = PreviewData & {
  status: "ok";
  receipts: (InventoryWorkReceiptRow & InventoryDeductionPreviewData["receipts"][number])[];
  deductions: SnapshotDeduction[];
  workflows: InventoryWorkWorkflowRow[];
};

const dates = { businessDateFrom: "1970-01-01", businessDateTo: "2999-12-31" };
const round = (value: number) => Number(value.toFixed(6));

function inventoryPart(value?: string | null) {
  const normalized = value?.trim().toLowerCase();
  return INVENTORY_PART_VALUES.find((part) => part === normalized) ?? null;
}

export function evaluateInventoryWork(snapshot: InventoryWorkSnapshot, scope: { scope: "admin" } | { scope: "part"; part: string | null }): InventoryWorkStatus {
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
    const waiting = (receipt.payment_status !== 3 && !receipt.is_canceled && operation === "no_op")
      || (receipt.payment_status === 3 && !receipt.is_canceled && operation === "no_op" &&
        (!receiptsWithLines.has(receipt.id) || unmapped) &&
        current.activeDeductionCount === 0 && current.successfulWorkflowReceiptIds.length === 0)
      || current.blockingReasons.some((reason) => reason === "canceled_without_active_deduction");
    if (operation === "no_op" && !waiting) continue;

    const quantities = new Map<number, number>();
    for (const line of rawReceipt?.lines ?? []) {
      for (const d of line.deductions) {
        quantities.set(d.inventoryItemId, round((quantities.get(d.inventoryItemId) ?? 0) + d.deductQuantity));
      }
    }
    const reversals = new Map<number, number>();
    for (const id of current.activeDeductionIds) {
      const deduction = deductions.get(id);
      if (deduction?.inventory_item_id == null) continue;
      const quantity = Number(deduction.deduct_quantity_total ?? deduction.deduct_quantity);
      reversals.set(deduction.inventory_item_id, round((reversals.get(deduction.inventory_item_id) ?? 0) + quantity));
    }
    if (operation === "rollback_canceled") {
      for (const id of reversals.keys()) quantities.set(id, 0);
    }
    const reprocess = operation === "reprocess_modified" || pending.some((reason) =>
      reason.includes("reprocess") || reason === "insufficient_stock_after_reversal");
    const receiptHold = Boolean(receipt.inventory_deduction_processing_paused ||
      receipt.inventory_deduction_processing_error || pending.includes("failed"));
    const blocked = unmapped || receiptHold || (operation === "needs_check" &&
      (current.blockingReasons.some((reason) => !rawReceipt?.blockedReasons.includes(reason) || rawReceipt.status !== "insufficient_stock")
        || rawReceipt?.lines.some((line) => line.blocksReceipt && line.status !== "insufficient_stock")));
    const baseReason: InventoryWorkReason = waiting ? "waiting" : operation === "rollback_canceled" ? "rollback"
      : reprocess ? "reprocess" : receiptHold ? "blocked" : "deduction";
    const items: InventoryWorkItem[] = [];
    for (const [inventoryId, quantity] of quantities) {
      const item = inventory.get(inventoryId);
      const part = inventoryPart(item?.part);
      if (!item || (scope.scope === "part" && (part === null || part !== actorPart))) continue;
      const available = Number(item.quantity ?? 0);
      const credit = reprocess ? reversals.get(inventoryId) ?? 0 : 0;
      const shortage = waiting ? 0 : round(Math.max(0, quantity - available - credit));
      const reasons: InventoryWorkReason[] = shortage > 0 ? ["shortage"] : [];
      if (baseReason !== "deduction" || reasons.length === 0) reasons.push(baseReason);
      if (reprocess && receiptHold && baseReason === "reprocess") reasons.push("blocked");
      items.push({ name: item.item_name_vi || item.item_name || String(item.id), unit: item.unit,
        required: operation === "rollback_canceled" ? reversals.get(inventoryId) ?? 0 : quantity,
        available, shortage, reasons });
    }
    if (scope.scope === "part" && items.length === 0) continue;
    const reasons = new Set(items.flatMap((item) => item.reasons));
    if (scope.scope === "admin" && blocked && !waiting) reasons.add("blocked");
    if (reasons.size === 0) reasons.add(baseReason);
    if (waiting) waitingCount++;
    entries.push({
      receiptId: receipt.id, refNo: receipt.ref_no,
      businessDate: receipt.business_date, items, reasons: [...reasons],
    });
  }

  const counts = { count: entries.length - waitingCount, waitingCount };
  if (scope.scope === "admin") return { scope: "admin", ...counts, entries };
  return {
    scope: "part", ...counts,
    entries: entries.map(({ businessDate, items, reasons }) => ({ businessDate, items, reasons })),
  };
}
