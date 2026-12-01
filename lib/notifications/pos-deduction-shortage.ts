import "server-only";
import {
  buildUnifiedInventoryDeductionPreview,
  type StockShortageItem,
} from "@/lib/sales/inventory-deduction-unified-preview";
import {
  getNotificationOccurrenceState,
  resolveNotification,
  upsertNotification,
  type NotificationWriteInput,
} from "./server.ts";

// BABA-NOTIFICATION-02A(-FINAL): POS receipt held back by an actual stock shortage.
//
// Event identity: one POS receipt (stable id) -> dedupe key "receipt:<id>:stock". Shortage amounts
// and the receipt fingerprint are display data only, so they never create a second event.
//
// Durable recovery state: pos_sales_receipts.inventory_deduction_shortage_detected_at, written by
// the cron's existing conditional finalize UPDATE at the FIRST detection of a shortage hold (cleared
// by the same UPDATE once the hold is no longer a shortage). Receipts held before that column existed
// have no marker and are never back-filled.
//
// Per run, after every receipt is settled, within a time budget:
//  1. ONE read (notification_occurrence_state_v1): open occurrence / newest occurrence / policy
//     enabled at the detection time for every involved key, plus a bounded sample of open events
//     whose receipt left the candidate list (lost resolutions).
//  2. ONE verification read of the receipts' CURRENT deduction state (existing unified preview),
//     taken after step 1, so an occurrence id from step 1 is always older than the evidence.
//  3. Create only when the receipt is still in a shortage hold, has a marker, no open event, no event
//     created for this detection, and the policy was enabled when it was detected. Resolve only an
//     occurrence id from step 1 whose receipt now needs no deduction (no_op: applied / canceled /
//     nothing to move). Lookup or verification failure, a timeout, or a receipt missing from the
//     candidate list never resolves anything.
// Anything not reached within the budget stays recoverable: the marker keeps a lost create pending
// for the next run, and the open event keeps a lost resolution in the next sweep.

export const POS_DEDUCTION_TYPE = "inventory.pos_deduction_pending";

export const shortageDedupeKey = (receiptId: number) => `receipt:${receiptId}:stock`;
const KEY_PATTERN = /^receipt:([1-9][0-9]{0,15}):stock$/;

/** Pending status written by the deduction cron that already records a stock-shortage hold. */
export function isShortagePendingStatus(status: string | null | undefined) {
  return typeof status === "string"
    && status.split(":").some((token) => token === "insufficient_stock" || token === "insufficient_stock_after_reversal");
}

export type ShortageMarker = {
  receiptId: number;
  /** inventory_deduction_shortage_detected_at of the current hold (first detection). */
  detectedAt: string;
  /** The receipt's own business date (from the receipt row), never the cron argument. */
  businessDate: string | null;
};

export type ShortageSyncSummary = {
  state: "skipped" | "ok" | "not_installed" | "failed" | "invalid_input" | "error";
  verify: "skipped" | "ok" | "failed" | "timeout";
  created: number;
  alreadyOpen: number;
  alreadyNotified: number;
  policyOffAtDetection: number;
  staleDetection: number;
  disabled: number;
  createFailed: number;
  resolved: number;
  alreadyResolved: number;
  stillPending: number;
  resolveFailed: number;
  deferred: number;
  rpcCalls: number;
};

export const SHORTAGE_SYNC_LIMITS = {
  budgetMs: 8000,
  maxCreates: 20,
  maxResolves: 30,
  sweepLimit: 30,
  maxVerify: 100,
  /** A call is only started with at least this much budget left. */
  minCallMs: 500,
  /** Same margin as the DB function: a small app/DB clock difference never flips a decision. */
  marginMs: 2 * 60 * 1000,
} as const;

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

export function buildShortageNotification(detection: {
  receiptId: number; businessDate: string | null; refNo: string | null; items: StockShortageItem[];
}): NotificationWriteInput {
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
  // No promise of an automatic retry: P0/P0-B may send a later-date restock to review instead.
  ko.push("재고를 확인하고 입고 또는 재고차감 확인 화면에서 처리해 주세요.");
  vi.push("Vui lòng kiểm tra tồn kho và xử lý bằng cách nhập hàng hoặc tại màn hình kiểm tra trừ kho.");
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

type VerifiedReceipt = {
  stockShortage: boolean;
  /** Still waiting to be (re)applied: an execute-time shortage (reprocess) is only visible there. */
  canExecute: boolean;
  noDeductionNeeded: boolean;
  activeDeductionCount: number;
  refNo: string | null;
  items: StockShortageItem[];
};

/** Current deduction state from the existing unified preview (receipt, lines, deduction history). */
async function verifyReceipts(receiptIds: number[]) {
  const preview = await buildUnifiedInventoryDeductionPreview({
    businessDateFrom: "1970-01-01",
    businessDateTo: "2999-12-31",
    receiptIds,
  });
  return new Map<number, VerifiedReceipt>(preview.receipts.map((receipt) => [receipt.receiptId, {
    stockShortage: receipt.stockShortage === true,
    canExecute: receipt.canExecute === true,
    noDeductionNeeded: receipt.operationType === "no_op" && receipt.stockShortage !== true,
    activeDeductionCount: receipt.activeDeductionCount ?? 0,
    refNo: receipt.refNo ?? null,
    items: receipt.stockShortageItems ?? [],
  }]));
}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  if (ms <= 0) return Promise.resolve(TIMEOUT);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<typeof TIMEOUT>((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), ms); }),
  ]);
}
const TIMEOUT = Symbol("timeout");

const emptySummary = (): ShortageSyncSummary => ({
  state: "skipped", verify: "skipped", created: 0, alreadyOpen: 0, alreadyNotified: 0, policyOffAtDetection: 0,
  staleDetection: 0, disabled: 0, createFailed: 0, resolved: 0, alreadyResolved: 0, stillPending: 0,
  resolveFailed: 0, deferred: 0, rpcCalls: 0,
});

export async function syncPosDeductionShortageNotifications(input: {
  /** Receipts whose finalize this run confirmed a shortage hold with a marker (first or repeat). */
  shortages: ShortageMarker[];
  /** Receipts this run (or a manual apply) confirmed as needing no further deduction. */
  clearedReceiptIds: number[];
  /** Every receipt the caller handles itself this run (excluded from the open-event sweep). */
  handledReceiptIds: number[];
  sweep?: boolean;
  limits?: Partial<typeof SHORTAGE_SYNC_LIMITS>;
}): Promise<ShortageSyncSummary> {
  const limits = { ...SHORTAGE_SYNC_LIMITS, ...input.limits };
  const deadline = Date.now() + limits.budgetMs;
  const remaining = () => deadline - Date.now();
  const summary = emptySummary();
  try {
    const shortageByKey = new Map(input.shortages.map((entry) => [shortageDedupeKey(entry.receiptId), entry]));
    const clearedKeys = Array.from(new Set(input.clearedReceiptIds.map(shortageDedupeKey))).filter((key) => !shortageByKey.has(key));
    const items = [
      ...Array.from(shortageByKey.entries()).map(([key, entry]) => ({ key, since: entry.detectedAt })),
      ...clearedKeys.map((key) => ({ key, since: null })),
    ].slice(0, 200);
    const sweepLimit = input.sweep === false ? 0 : limits.sweepLimit;
    if (items.length === 0 && sweepLimit === 0) return summary;

    const exclude = Array.from(new Set(input.handledReceiptIds.map(shortageDedupeKey))).slice(0, 400);
    const state = await getNotificationOccurrenceState(POS_DEDUCTION_TYPE, items, exclude, sweepLimit, { timeoutMs: remaining() });
    summary.rpcCalls += 1;
    summary.state = state.status;
    // No state = no verified occurrence ids and no policy history: do nothing; markers and open
    // events keep everything recoverable for the next run.
    if (state.status !== "ok") return summary;

    const toCreate: ShortageMarker[] = [];
    for (const item of state.items) {
      const shortage = shortageByKey.get(item.key);
      if (!shortage) continue;
      if (item.openId) { summary.alreadyOpen += 1; continue; }
      const detectedAt = Date.parse(shortage.detectedAt);
      const latest = item.latestFirstObservedAt ? Date.parse(item.latestFirstObservedAt) : null;
      if (!Number.isFinite(detectedAt) || (latest !== null && latest >= detectedAt - limits.marginMs)) {
        summary.alreadyNotified += 1;
        continue;
      }
      if (item.enabledAtSince !== true) { summary.policyOffAtDetection += 1; continue; }
      toCreate.push(shortage);
    }
    const toResolve: Array<{ id: number; key: string; receiptId: number }> = [];
    for (const item of state.items) {
      if (item.openId && clearedKeys.includes(item.key)) {
        toResolve.push({ id: item.openId, key: item.key, receiptId: Number(item.key.match(KEY_PATTERN)?.[1]) });
      }
    }
    for (const open of state.sweep) {
      const receiptId = Number(open.key.match(KEY_PATTERN)?.[1]);
      if (receiptId > 0) toResolve.push({ id: open.id, key: open.key, receiptId });
    }

    const creates = toCreate.slice(0, limits.maxCreates);
    const resolves = toResolve.slice(0, limits.maxResolves);
    summary.deferred += toCreate.length - creates.length + toResolve.length - resolves.length;
    const verifyIds = Array.from(new Set([...creates, ...resolves].map((entry) => entry.receiptId))).slice(0, limits.maxVerify);
    if (verifyIds.length === 0) return summary;

    let verified: Map<number, VerifiedReceipt>;
    try {
      const result = await withDeadline(verifyReceipts(verifyIds), remaining());
      if (result === TIMEOUT) {
        summary.verify = "timeout";
        summary.deferred += creates.length + resolves.length;
        return summary;
      }
      verified = result;
      summary.verify = "ok";
    } catch {
      summary.verify = "failed";
      summary.deferred += creates.length + resolves.length;
      return summary;
    }

    for (const [index, entry] of creates.entries()) {
      if (remaining() < limits.minCallMs) { summary.deferred += creates.length - index; break; }
      const current = verified.get(entry.receiptId);
      // The shortage hold this run confirmed must still be current: a shortage hold, or a receipt still
      // waiting for the (re)apply whose execute-time shortage this run recorded. Applied / canceled /
      // nothing to move / paused / another hold since the detection: no event (stale detection).
      if (!current || current.noDeductionNeeded || !(current.stockShortage || current.canExecute)) {
        summary.staleDetection += 1;
        continue;
      }
      const notification = buildShortageNotification({
        receiptId: entry.receiptId, businessDate: entry.businessDate, refNo: current.refNo, items: current.items,
      });
      let result = await upsertNotification(notification, { timeoutMs: remaining() });
      summary.rpcCalls += 1;
      // One immediate retry; the open-event unique key turns a duplicate into an observation.
      if (result.status === "failed" && remaining() >= limits.minCallMs) {
        result = await upsertNotification(notification, { timeoutMs: remaining() });
        summary.rpcCalls += 1;
      }
      if (result.status === "created") summary.created += 1;
      else if (result.status === "observed") summary.alreadyOpen += 1;
      else if (result.status === "disabled") summary.disabled += 1;
      else summary.createFailed += 1;
    }

    for (const [index, entry] of resolves.entries()) {
      if (remaining() < limits.minCallMs) { summary.deferred += resolves.length - index; break; }
      const current = verified.get(entry.receiptId);
      if (!current?.noDeductionNeeded) { summary.stillPending += 1; continue; }
      const result = await resolveNotification({
        notificationId: entry.id,
        typeCode: POS_DEDUCTION_TYPE,
        dedupeKey: entry.key,
        reason: current.activeDeductionCount > 0 ? "deduction_applied" : "deduction_not_required",
        evidence: { receiptId: entry.receiptId, operationType: "no_op", activeDeductionCount: current.activeDeductionCount },
      }, { timeoutMs: remaining() });
      summary.rpcCalls += 1;
      if (result.status === "resolved") summary.resolved += 1;
      else if (result.status === "already_resolved") summary.alreadyResolved += 1;
      else summary.resolveFailed += 1;
    }
    return summary;
  } catch (error) {
    console.error("[POS_DEDUCTION_NOTIFICATION_ERROR]", { name: (error as Error)?.name });
    return { ...summary, state: "error" };
  }
}

/** Manual apply (admin unified execute): receipts whose result shows the stock movement exists. */
export function manualAppliedReceiptIds(results: Array<{ receiptId: number; result: string }>) {
  return results
    .filter((item) => item.result === "applied" || item.result === "already_processed")
    .map((item) => item.receiptId);
}
