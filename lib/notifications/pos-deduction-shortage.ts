import "server-only";
import { supabaseServer } from "@/lib/supabase/server";
import {
  buildUnifiedInventoryDeductionPreview,
  type StockShortageItem,
} from "@/lib/sales/inventory-deduction-unified-preview";
import {
  getNotificationOccurrenceState,
  observeOpenNotification,
  resolveNotification,
  upsertNotification,
  type NotificationWriteInput,
} from "./server.ts";

// BABA-NOTIFICATION-02A(-FINAL, -FINAL-2): POS receipt held back by an actual stock shortage.
//
// Event identity: one POS receipt (stable id) -> dedupe key "receipt:<id>:stock". Shortage amounts
// and the receipt fingerprint are display data only, so they never create a second event.
//
// Durable recovery state: pos_sales_receipts.inventory_deduction_shortage_detected_at, written by
// the cron's existing conditional finalize UPDATE at the FIRST detection of a shortage hold (cleared
// by the same UPDATE once the hold is no longer a shortage). Receipts held before that column existed
// have no marker and are never back-filled.
//
// Occurrence rule (FINAL-2, no clock tolerance): an event is created when no occurrence is OPEN.
// Only this writer resolves, and only on evidence that the receipt needs no further deduction, so a
// resolved occurrence means its hold ended: a hold seen after that is a real recurrence, however
// soon it comes. A lost create (response lost) left an OPEN occurrence, so it is never duplicated.
//
// Changed facts (11-A-FIX): the state read also returns what the open occurrence says. When the hold now has other short
// items or amounts, that occurrence is rewritten in place - same event, no push - after the same freshness check as a
// create, so a confirmation of the earlier facts stops counting (10E-UI contract). Unchanged = no further call.
// The same happens when the confirmed hold ended and came back before its occurrence was resolved. The write carries the
// observation count of the state read: a run that was overtaken writes nothing, and the next run repeats a lost change.
//
// Freshness without locks (FINAL-3, production RPC contract): a successful manual deduction - the
// apply_sales_inventory_deduction_batch / reprocess_modified_... / rollback_canceled_... RPCs - does
// NOT write pos_sales_receipts (only the P0 stock-check conflict path does); it sets a
// pos_inventory_deduction_receipts row to status 'applied'. So a recorded hold is still current only
// when BOTH hold:
//  - the receipt row carries exactly the updated_at the cron's finalize returned (DB trigger now();
//    moves on POS edits and later cron finalizes), the same marker and a shortage status, and
//  - the receipt has no applied deduction workflow row that the cron's own preview did not see.
// Checked with two indexed reads (in parallel) just before the creates; a change = not created now
// (the marker keeps it recoverable; the next run's preview decides from the deduction history). The
// same two reads after the creates catch a deduction that succeeded in between: that occurrence is
// re-verified (existing preview) and resolved when nothing is left to deduct. No row lock is taken
// and nothing waits on Web Push.
//
// Per run, after every receipt is settled, within a time budget:
//  1. ONE read (notification_occurrence_state_v2): open occurrence per key + policy enabled from the
//     detection up to now, and a bounded sample of open events whose receipt left the candidate list.
//  2. Resolve an open occurrence of a receipt the cron itself just finalized as terminal when the
//     occurrence is older than that write (both DB clock) - no extra read. Anything else (sweep,
//     manual apply, an occurrence not provably older) is resolved only after ONE verification read of
//     the receipts' current deduction state (existing unified preview), taken after step 1, and only
//     when that state needs no deduction. The verification is skipped when nothing needs it and is
//     aborted at the budget (no further query is issued).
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
  /** This run is the one that detected the hold: its figures are the first ones (FINAL-QA-FIX-01). */
  firstDetection?: boolean;
  /** The receipt's own business date (from the receipt row), never the cron argument. */
  businessDate: string | null;
  /** updated_at returned by the finalize write that recorded this hold (DB trigger clock). */
  observedUpdatedAt: string;
  /** Display data from the same run's preview (execute-time shortages have no item list). */
  refNo: string | null;
  items: StockShortageItem[];
  /** Applied deduction workflow row ids (pos_inventory_deduction_receipts) the same preview saw. */
  observedAppliedWorkflowIds: number[];
};

/** A terminal finalize write of this cron run (applied / no-op / cancel rollback). */
export type TerminalWrite = {
  receiptId: number;
  /** updated_at returned by that write (DB trigger clock). */
  writtenAt: string;
  /** An active stock movement exists after that write (otherwise nothing was needed / rolled back). */
  applied: boolean;
};

export type ShortageSyncSummary = {
  state: "skipped" | "ok" | "not_installed" | "failed" | "invalid_input" | "error";
  /** Freshness read (receipt row + applied deduction workflows) before / after the creates. */
  rowCheck: "skipped" | "ok" | "failed";
  verify: "skipped" | "ok" | "failed" | "timeout";
  created: number;
  alreadyOpen: number;
  factsUpdated: number;
  updateSuperseded: number;
  updateFailed: number;
  policyOffSinceDetection: number;
  staleDetection: number;
  disabled: number;
  createFailed: number;
  racedAfterCreate: number;
  resolved: number;
  alreadyResolved: number;
  stillPending: number;
  resolveFailed: number;
  deferred: number;
  rpcCalls: number;
  /** Freshness reads (each = 2 parallel PostgREST requests) and preview verification reads. */
  rowReads: number;
  previewReads: number;
};

export const SHORTAGE_SYNC_LIMITS = {
  budgetMs: 8000,
  maxCreates: 20,
  maxResolves: 30,
  sweepLimit: 30,
  maxVerify: 100,
  /** A call is only started with at least this much budget left. */
  minCallMs: 500,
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

type ShortageTargets = NonNullable<NotificationWriteInput["inventoryTargets"]>;
type ShortageTarget = Extract<ShortageTargets[number], { id: number }>;
const MAX_TARGETS = 1000, MAX_NAMED_ITEMS = 100;
const rounded = (value: number) => (Number.isFinite(value) ? Number(value.toFixed(3)) : null);

/**
 * 10E-UI: the short items of this moment for the detail window (the stored text lists three), with the receipt's table
 * from the same row that proved the hold unchanged, and how many items are short in all. One array, because a DB
 * without the 10E-UI migration accepts no other key and only looks at id + part. The recipients still come from
 * those two alone: an item without a part is shown, never matched.
 * FINAL-QA-FIX-01: first = these figures are of the run that detected the hold; required and stock are what they come from.
 */
export function shortageTargets(items: StockShortageItem[], tableName: string | null, first = false): ShortageTargets {
  const targets = items.flatMap((item, index): ShortageTarget[] => {
    const part = item.inventoryPart ?? null;
    const shortage = rounded(item.shortageQuantity);
    // Behind the listed ones: still part of what a confirmation covers, unless there are too many to send.
    if (index >= MAX_NAMED_ITEMS) {
      return items.length < MAX_TARGETS ? [{ id: item.inventoryItemId, part, shortage }] : part ? [{ id: item.inventoryItemId, part }] : [];
    }
    return [{ id: item.inventoryItemId, part,
      name: cleanText(item.inventoryItemName, 80) || `#${item.inventoryItemId}`, unit: cleanText(item.inventoryUnit, 12) || null, shortage,
      required: rounded(item.requiredQuantity), stock: rounded(item.currentQuantity) }];
  });
  if (targets.length < MAX_TARGETS) return [{ table: cleanText(tableName) || null, itemCount: items.length, ...(first ? { first } : null) }, ...targets];
  // Recipients first; the window then shows the stored text and its count.
  const recipients = targets.flatMap((target) => (target.part ? [{ id: target.id, part: target.part }] : []));
  return recipients.length <= MAX_TARGETS ? recipients : [];
}

export type StoredShortage = { facts?: { itemCount?: number | null; items?: unknown } | null; bodyKo?: string | null };

/**
 * The present shortage is the stored one - the only test the cron and the POS work banner use. Facts must list every
 * short item with its amount. A notification older than those facts has its text alone, which proves nothing once it
 * leaves items out ("외 n개") or was cut at its length limit.
 */
export function isSameShortage(stored: StoredShortage, detection: Parameters<typeof buildShortageNotification>[0]) {
  const { items } = detection;
  if (!stored.facts || items.length === 0) return false;
  if (Array.isArray(stored.facts.items)) {
    return stored.facts.itemCount === items.length && JSON.stringify(stored.facts.items) ===
      JSON.stringify(items.map((item) => [item.inventoryItemId, Number(item.shortageQuantity.toFixed(3))]));
  }
  const body = buildShortageNotification(detection).bodyKo;
  return items.length <= MAX_ITEMS && typeof body === "string" && !body.endsWith("…") && stored.bodyKo === body;
}

type VerifiedReceipt = {
  noDeductionNeeded: boolean;
  activeDeductionCount: number;
};

/** Current deduction state from the existing unified preview (receipt, lines, deduction history). */
async function verifyReceipts(receiptIds: number[], signal: AbortSignal) {
  const preview = await buildUnifiedInventoryDeductionPreview({
    businessDateFrom: "1970-01-01",
    businessDateTo: "2999-12-31",
    receiptIds,
  }, { signal });
  return new Map<number, VerifiedReceipt>(preview.receipts.map((receipt) => [receipt.receiptId, {
    noDeductionNeeded: receipt.operationType === "no_op" && receipt.stockShortage !== true,
    activeDeductionCount: receipt.activeDeductionCount ?? 0,
  }]));
}

type ReceiptRowState = {
  updatedAt: string | null;
  pendingStatus: string | null;
  marker: string | null;
  tableName: string | null;
  appliedWorkflowIds: number[];
};

/**
 * Current queue state + successful deduction workflows of the receipts: two indexed reads in
 * parallel (pos_sales_receipts primary key; pos_inventory_deduction_receipts (receipt_id, ...)),
 * no lock, bounded by the budget. null = unknown (nothing is decided on it).
 */
async function readReceiptStates(receiptIds: number[], timeoutMs: number) {
  if (timeoutMs <= 0) return null;
  try {
    const signal = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)));
    const [receipts, workflows] = await Promise.all([
      supabaseServer
        .from("pos_sales_receipts")
        .select("id, updated_at, table_name, inventory_deduction_pending_status, inventory_deduction_shortage_detected_at")
        .in("id", receiptIds)
        .abortSignal(signal),
      supabaseServer
        .from("pos_inventory_deduction_receipts")
        .select("id, receipt_id")
        .in("receipt_id", receiptIds)
        .eq("status", "applied")
        .abortSignal(signal),
    ]);
    if (receipts.error || !Array.isArray(receipts.data) || workflows.error || !Array.isArray(workflows.data)) return null;
    const applied = new Map<number, number[]>();
    for (const row of workflows.data as Array<Record<string, unknown>>) {
      const ids = applied.get(Number(row.receipt_id)) ?? [];
      ids.push(Number(row.id));
      applied.set(Number(row.receipt_id), ids);
    }
    return new Map<number, ReceiptRowState>((receipts.data as Array<Record<string, unknown>>).map((row) => [Number(row.id), {
      updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
      pendingStatus: typeof row.inventory_deduction_pending_status === "string" ? row.inventory_deduction_pending_status : null,
      marker: typeof row.inventory_deduction_shortage_detected_at === "string" ? row.inventory_deduction_shortage_detected_at : null,
      tableName: typeof row.table_name === "string" ? row.table_name : null,
      appliedWorkflowIds: applied.get(Number(row.id)) ?? [],
    }]));
  } catch {
    return null;
  }
}

/** No deduction succeeded for the receipt after the cron's preview observed it. */
function noDeductionSince(row: ReceiptRowState, entry: ShortageMarker) {
  const seen = new Set(entry.observedAppliedWorkflowIds);
  return row.appliedWorkflowIds.every((id) => seen.has(id));
}

const sameInstant = (left: string | null, right: string | null) =>
  left !== null && right !== null && Number.isFinite(Date.parse(left)) && Date.parse(left) === Date.parse(right);

/** The hold this run's finalize recorded is still the receipt's current state. */
function isUnchangedHold(row: ReceiptRowState | undefined, entry: ShortageMarker) {
  return row !== undefined
    && row.updatedAt === entry.observedUpdatedAt
    && sameInstant(row.marker, entry.detectedAt)
    && isShortagePendingStatus(row.pendingStatus)
    && noDeductionSince(row, entry);
}

function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T | typeof TIMEOUT> {
  if (ms <= 0) { onTimeout(); return Promise.resolve(TIMEOUT); }
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<typeof TIMEOUT>((resolve) => { timer = setTimeout(() => { onTimeout(); resolve(TIMEOUT); }, ms); }),
  ]);
}
const TIMEOUT = Symbol("timeout");

const emptySummary = (): ShortageSyncSummary => ({
  state: "skipped", rowCheck: "skipped", verify: "skipped", created: 0, alreadyOpen: 0, factsUpdated: 0, updateSuperseded: 0, updateFailed: 0, policyOffSinceDetection: 0,
  staleDetection: 0, disabled: 0, createFailed: 0, racedAfterCreate: 0, resolved: 0, alreadyResolved: 0,
  stillPending: 0, resolveFailed: 0, deferred: 0, rpcCalls: 0, rowReads: 0, previewReads: 0,
});

type ResolveEntry = { id: number; key: string; receiptId: number; evidence: "verify" | { terminal: TerminalWrite } };

export async function syncPosDeductionShortageNotifications(input: {
  /** Receipts whose finalize this run confirmed a shortage hold with a marker (first or repeat). */
  shortages: ShortageMarker[];
  /** Receipts reported as needing no further deduction WITHOUT a confirmed cron write (manual apply). */
  clearedReceiptIds: number[];
  /** Terminal finalize writes confirmed by this cron run. */
  terminalWrites?: TerminalWrite[];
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
    const terminalByKey = new Map((input.terminalWrites ?? [])
      .map((entry) => [shortageDedupeKey(entry.receiptId), entry] as const)
      .filter(([key]) => !shortageByKey.has(key)));
    const clearedKeys = Array.from(new Set(input.clearedReceiptIds.map(shortageDedupeKey)))
      .filter((key) => !shortageByKey.has(key) && !terminalByKey.has(key));
    const items = [
      ...Array.from(shortageByKey.entries()).map(([key, entry]) => ({ key, since: entry.detectedAt })),
      ...Array.from(terminalByKey.keys()).map((key) => ({ key, since: null })),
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
    const toUpdate: Array<{ id: number; observationCount: number; entry: ShortageMarker }> = [];
    const toResolve: ResolveEntry[] = [];
    for (const item of state.items) {
      const receiptId = Number(item.key.match(KEY_PATTERN)?.[1]);
      const shortage = shortageByKey.get(item.key);
      if (shortage) {
        if (item.openId) {
          summary.alreadyOpen += 1;
          // Without an item list (execute-time shortage) nothing is known to have changed.
          if (item.open && shortage.items.length > 0 && shortage.items.length < MAX_TARGETS
            && (item.open.recurred || !isSameShortage(item.open, shortage))) {
            toUpdate.push({ id: item.openId, observationCount: item.open.observationCount, entry: shortage });
          }
          continue;
        }
        if (item.enabledSinceDetection !== true) { summary.policyOffSinceDetection += 1; continue; }
        toCreate.push(shortage);
        continue;
      }
      if (!item.openId || !(receiptId > 0)) continue;
      const terminal = terminalByKey.get(item.key);
      const openedAt = item.openFirstObservedAt ? Date.parse(item.openFirstObservedAt) : NaN;
      const writtenAt = terminal ? Date.parse(terminal.writtenAt) : NaN;
      // Strictly older than this run's terminal write (same DB clock): that write is the evidence.
      // Equal or unknown -> re-verified like every other resolution.
      const evidence = terminal && Number.isFinite(openedAt) && Number.isFinite(writtenAt) && openedAt < writtenAt
        ? { terminal } : "verify" as const;
      toResolve.push({ id: item.openId, key: item.key, receiptId, evidence });
    }
    for (const open of state.sweep) {
      const receiptId = Number(open.key.match(KEY_PATTERN)?.[1]);
      if (receiptId > 0) toResolve.push({ id: open.id, key: open.key, receiptId, evidence: "verify" });
    }

    // --- creates: freshness of the recorded hold, then the create, then one race re-check ---------
    const creates = toCreate.slice(0, limits.maxCreates);
    summary.deferred += toCreate.length - creates.length;
    const updates = toUpdate.slice(0, limits.maxCreates);
    summary.deferred += toUpdate.length - updates.length;
    const created: Array<{ id: number; entry: ShortageMarker }> = [];
    if (creates.length + updates.length > 0) {
      let rows: Map<number, ReceiptRowState> | null = null;
      if (remaining() >= limits.minCallMs) {
        summary.rowReads += 1;
        rows = await readReceiptStates([...creates, ...updates.map((update) => update.entry)].map((entry) => entry.receiptId), remaining());
      }
      if (!rows) {
        summary.rowCheck = "failed";
        summary.deferred += creates.length + updates.length;
      } else {
        summary.rowCheck = "ok";
        for (const [index, entry] of creates.entries()) {
          if (remaining() < limits.minCallMs) { summary.deferred += creates.length - index; break; }
          // Applied / edited / re-finalized / paused since the hold was recorded: not this run.
          if (!isUnchangedHold(rows.get(entry.receiptId), entry)) { summary.staleDetection += 1; continue; }
          // occurredAt = the persisted first-detection marker this run just re-read unchanged (04A-FINAL):
          // a create delayed past a store-wide / INV push OFF period queues no push.
          const inventoryTargets = shortageTargets(entry.items, rows.get(entry.receiptId)?.tableName ?? null, entry.firstDetection === true);
          const notification = {
            ...buildShortageNotification({
              receiptId: entry.receiptId, businessDate: entry.businessDate, refNo: entry.refNo, items: entry.items,
            }),
            occurredAt: entry.detectedAt,
            ...(inventoryTargets.length > 0 ? { inventoryTargets } : {}),
          };
          let result = await upsertNotification(notification, { timeoutMs: remaining() });
          summary.rpcCalls += 1;
          // One immediate retry; the open-event unique key turns a duplicate into an observation.
          if (result.status === "failed" && remaining() >= limits.minCallMs) {
            result = await upsertNotification(notification, { timeoutMs: remaining() });
            summary.rpcCalls += 1;
          }
          if (result.status === "created") { summary.created += 1; created.push({ id: result.id, entry }); }
          else if (result.status === "observed") summary.alreadyOpen += 1;
          else if (result.status === "disabled") summary.disabled += 1;
          else summary.createFailed += 1;
        }
        // After the creates: a new event matters more than the figures of a known one, which the next run repeats.
        for (const [index, { id, observationCount, entry }] of updates.entries()) {
          if (remaining() < limits.minCallMs) { summary.deferred += updates.length - index; break; }
          const row = rows.get(entry.receiptId);
          if (!row || !isUnchangedHold(row, entry)) { summary.staleDetection += 1; continue; }
          const result = await observeOpenNotification(id, observationCount, {
            ...buildShortageNotification(entry), inventoryTargets: shortageTargets(entry.items, row.tableName),
          }, { timeoutMs: remaining() });
          summary.rpcCalls += 1;
          if (result.status === "observed") summary.factsUpdated += 1;
          else if (result.status === "superseded") summary.updateSuperseded += 1;
          else if (result.status !== "not_open") summary.updateFailed += 1;
        }
      }
    }
    if (created.length > 0 && remaining() >= limits.minCallMs) {
      // A deduction that succeeded (or a receipt write) between the freshness read and the create,
      // e.g. a manual deduction whose after() looked before this event existed: re-verify that
      // occurrence like any resolution.
      const after = await readReceiptStates(created.map((item) => item.entry.receiptId), remaining());
      summary.rowReads += 1;
      for (const item of created) {
        const row = after?.get(item.entry.receiptId);
        if (after && row && row.updatedAt === item.entry.observedUpdatedAt && noDeductionSince(row, item.entry)) continue;
        summary.racedAfterCreate += 1;
        toResolve.unshift({ id: item.id, key: shortageDedupeKey(item.entry.receiptId), receiptId: item.entry.receiptId, evidence: "verify" });
      }
    }

    // --- resolves ------------------------------------------------------------------------------
    const resolves = toResolve.slice(0, limits.maxResolves);
    summary.deferred += toResolve.length - resolves.length;
    const verifyIds = Array.from(new Set(resolves.filter((entry) => entry.evidence === "verify").map((entry) => entry.receiptId)))
      .slice(0, limits.maxVerify);
    let verified: Map<number, VerifiedReceipt> | null = null;
    if (verifyIds.length > 0) {
      const controller = new AbortController();
      summary.previewReads += 1;
      try {
        const result = await withDeadline(verifyReceipts(verifyIds, controller.signal), remaining(), () => controller.abort());
        if (result === TIMEOUT) summary.verify = "timeout";
        else { verified = result; summary.verify = "ok"; }
      } catch {
        summary.verify = "failed";
      }
    }

    for (const [index, entry] of resolves.entries()) {
      if (remaining() < limits.minCallMs) { summary.deferred += resolves.length - index; break; }
      let reason: string;
      let evidence: Record<string, unknown>;
      if (entry.evidence !== "verify") {
        reason = entry.evidence.terminal.applied ? "deduction_applied" : "deduction_not_required";
        evidence = { receiptId: entry.receiptId, source: "cron_terminal_write", writtenAt: entry.evidence.terminal.writtenAt };
      } else {
        if (!verified) { summary.deferred += 1; continue; }
        const current = verified.get(entry.receiptId);
        if (!current?.noDeductionNeeded) { summary.stillPending += 1; continue; }
        reason = current.activeDeductionCount > 0 ? "deduction_applied" : "deduction_not_required";
        evidence = { receiptId: entry.receiptId, operationType: "no_op", activeDeductionCount: current.activeDeductionCount };
      }
      const result = await resolveNotification({
        notificationId: entry.id, typeCode: POS_DEDUCTION_TYPE, dedupeKey: entry.key, reason, evidence,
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
