import "server-only";
import { resolveCustomInventoryBaseline } from "@/lib/sales/custom-inventory-baseline";

import { supabaseServer } from "@/lib/supabase/server";
import {
  buildInventoryDeductionPreview,
  fetchSettledReceiptIds,
  type InventoryDeductionPreviewData,
} from "@/lib/sales/inventory-deduction-preview";
import {
  getReceiptContentFingerprint,
  type ReceiptContentFingerprintLineInput,
} from "@/lib/sales/inventory-deduction-fingerprint";
import {
  classifyInventoryDeductionWorkflow,
  type InventoryDeductionWorkflowOperation,
} from "@/lib/sales/inventory-deduction-workflow-policy";
import { shouldBlockIncompleteRecipe } from "@/lib/sales/inventory-deduction-recipe-policy";

type InventoryDeductionPreview = Awaited<
  ReturnType<typeof buildInventoryDeductionPreview>
>;
type PreviewReceipt = InventoryDeductionPreview["receipts"][number];
type PreviewLine = PreviewReceipt["lines"][number];

export type UnifiedInventoryDeductionOperationType =
  InventoryDeductionWorkflowOperation;

export type InventoryWorkReceiptRow = {
  id: number;
  ref_id: string | null;
  ref_no: string | null;
  business_date: string | null;
  source: string | null;
  payment_status: number | null;
  is_canceled: boolean | null;
  is_modified: boolean | null;
  inventory_deduction_processing_paused: boolean | null;
  inventory_deduction_processing_error: string | null;
  inventory_deduction_reprocess_required: boolean | null;
  inventory_deduction_custom_edit_baseline?: unknown;
  inventory_deduction_pending_status?: string | null;
  inventory_deduction_pending_fingerprint?: string | null;
  inventory_deduction_last_checked_at?: string | null;
  updated_at: string | null;
};
type ReceiptRow = InventoryWorkReceiptRow;

type LineRow = ReceiptContentFingerprintLineInput & {
  receipt_id: number | null;
  raw_json: unknown;
};

export type InventoryWorkDeductionRow = {
  id: number;
  receipt_id: number | null;
  status: string | null;
  operation_type: string | null;
  applied_at: string | null;
  updated_at: string | null;
  inventory_log_id: number | string | null;
  reversal_of_deduction_id: number | string | null;
  batch_receipt_id: number | string | null;
  inventory_item_id?: number | null;
  deduct_quantity_total?: number | string | null;
  deduct_quantity?: number | string | null;
};
type DeductionRow = InventoryWorkDeductionRow;

export type InventoryWorkWorkflowRow = {
  id: number;
  receipt_id: number | null;
  status: string | null;
  workflow_type: string | null;
  receipt_content_fingerprint: string | null;
  applied_at: string | null;
  updated_at: string | null;
  created_at: string | null;
};
type DeductionReceiptRow = InventoryWorkWorkflowRow;

type AppliedReceiptHistory = {
  activeAppliedDeductionIds: number[];
  successfulWorkflowReceiptIds: number[];
  activeAppliedDeductionCount: number;
  lastAppliedAt: string | null;
  lastProcessedAt: string | null;
  lastProcessedFingerprint: string | null;
  hasSuccessfulCurrentFingerprint: boolean;
  hasSuccessfulInventoryProcessingHistory: boolean;
  isLegacyApplied: boolean;
};

export type UnifiedInventoryDeductionPreviewReceipt = {
  operationType: UnifiedInventoryDeductionOperationType;
  receiptId: number;
  source: string | null;
  refNo: string | null;
  currentFingerprint: string;
  lastProcessedFingerprint: string | null;
  activeDeductionCount: number;
  activeDeductionIds: number[];
  /**
   * Ids of this receipt's pos_inventory_deduction_receipts rows in status "applied" (every successful
   * initial apply / reprocess / cancel rollback RPC sets one). Read-only fact from the rows this
   * preview already fetched; a new id later means a deduction succeeded after this preview.
   */
  successfulWorkflowReceiptIds: number[];
  actionableLineCount: number;
  actionableSalesLines: Array<{
    receiptLineId: number;
    posItemCode: string | null;
    itemName: string | null;
    quantitySold: number;
  }>;
  neutralLineCount: number;
  blockingReasons: string[];
  rawPreviewStatus: string | null;
  /**
   * True only when the receipt is held back because stock is short (raw preview status
   * insufficient_stock) and no receipt-level gate (paused / processing error) is the reason.
   * Recipe, mapping and reprocess-gate holds are never reported as a shortage.
   */
  stockShortage: boolean;
  stockShortageItems: StockShortageItem[];
  canExecute: boolean;
  isLegacyApplied: boolean;
  inventoryAffectingHash: string | null;
  updatedAt: string | null;
};

export type StockShortageItem = {
  inventoryItemId: number;
  inventoryPart?: string | null;
  inventoryItemName: string;
  inventoryUnit: string | null;
  posItemNames: string[];
  requiredQuantity: number;
  currentQuantity: number;
  shortageQuantity: number;
};

export type UnifiedInventoryDeductionPreview = {
  generatedAt: string;
  businessDateFrom: string;
  businessDateTo: string;
  summary: {
    totalReceiptCount: number;
    initialApplyCount: number;
    reprocessModifiedCount: number;
    rollbackCanceledCount: number;
    needsCheckCount: number;
    noOpCount: number;
    executableCount: number;
  };
  receipts: UnifiedInventoryDeductionPreviewReceipt[];
};

const RECEIPT_SELECT =
  "id, ref_id, ref_no, business_date, source, payment_status, is_canceled, is_modified, inventory_deduction_processing_paused, inventory_deduction_processing_error, inventory_deduction_reprocess_required, updated_at";
const LINE_SELECT =
  "receipt_id, ref_detail_id, parent_ref_detail_id, item_id, item_code, quantity, ref_detail_type, inventory_item_type, is_option, is_excluded, is_canceled, raw_json";
const DEDUCTION_SELECT =
  "id, receipt_id, status, operation_type, applied_at, updated_at, inventory_log_id, reversal_of_deduction_id, batch_receipt_id";
const DEDUCTION_RECEIPT_SELECT =
  "id, receipt_id, status, workflow_type, receipt_content_fingerprint, applied_at, updated_at, created_at";

const SUCCESS_DEDUCTION_STATUSES = new Set(["applied", "success"]);
const SUCCESS_DEDUCTION_RECEIPT_STATUSES = new Set(["applied"]);
const NEUTRAL_STATUSES = new Set([
  "keg_tracked",
  "ignore",
  "ignored",
  "skipped",
  "manual_review",
  "incomplete_recipe",
  "combo_incomplete_recipe",
]);
const NEUTRAL_LINE_TYPES = new Set([
  "combo_ignore",
  "ignore",
  "manual",
  "incomplete_recipe",
  "combo_incomplete_recipe",
]);
const BLOCKING_STATUSES = new Set([
  "missing_mapping",
  "invalid_mapping",
  "review_required",
  "insufficient_stock",
]);
const BLOCKING_LINE_TYPES = new Set([
  "combo_missing_mapping",
  "combo_invalid_mapping",
  "missing_mapping",
  "invalid_mapping",
]);

function isBusinessDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function compareIso(left: string | null, right: string | null) {
  if (!left) return right ? -1 : 0;
  if (!right) return 1;
  return new Date(left).getTime() - new Date(right).getTime();
}

function isSuccessfulDeduction(row: DeductionRow) {
  return (
    SUCCESS_DEDUCTION_STATUSES.has(row.status ?? "") ||
    Boolean(row.applied_at) ||
    Boolean(row.inventory_log_id)
  );
}

function isSuccessfulDeductionReceipt(row: DeductionReceiptRow) {
  return SUCCESS_DEDUCTION_RECEIPT_STATUSES.has(row.status ?? "");
}

function isIncompleteRecipeLine(line: PreviewLine) {
  return (
    line.status === "incomplete_recipe" ||
    line.status === "combo_incomplete_recipe" ||
    line.lineType === "incomplete_recipe" ||
    line.lineType === "combo_incomplete_recipe"
  );
}

function isNeutralLine(line: PreviewLine) {
  return (
    line.isKegTracked === true ||
    NEUTRAL_STATUSES.has(line.status) ||
    NEUTRAL_LINE_TYPES.has(line.lineType)
  );
}

function hasIncompleteRecipeAncestor(
  line: PreviewLine,
  lineByRefDetailId: Map<string, PreviewLine>,
  shouldBlockLine: (line: PreviewLine) => boolean
) {
  const visited = new Set<string>();
  let parentRefDetailId = line.parentRefDetailId;

  while (parentRefDetailId) {
    if (visited.has(parentRefDetailId)) return false;
    visited.add(parentRefDetailId);

    const parent = lineByRefDetailId.get(parentRefDetailId);
    if (!parent) return false;
    if (isIncompleteRecipeLine(parent) && shouldBlockLine(parent)) return true;
    parentRefDetailId = parent.parentRefDetailId;
  }

  return false;
}

/**
 * The automatic engine's per-line blocking rule (without stock, judged by the delta writer under
 * lock): a line whose inventory effect cannot be determined under the current mapping policy.
 */
export function getInventoryBlockingLineReason(
  line: PreviewLine,
  sourceReceipt: { source: string | null; is_modified: boolean | null }
) {
  const blocksForIncompleteRecipe =
    isIncompleteRecipeLine(line) &&
    shouldBlockIncompleteRecipe({
      source: sourceReceipt.source,
      isModified: sourceReceipt.is_modified,
      isOption: line.isOption,
    });
  const neutral = !blocksForIncompleteRecipe && isNeutralLine(line);
  const blocking =
    line.blocksReceipt === true &&
    !neutral &&
    (blocksForIncompleteRecipe ||
      BLOCKING_STATUSES.has(line.status) ||
      BLOCKING_LINE_TYPES.has(line.lineType));
  if (!blocking) return null;
  return line.blockedReason || line.status || line.lineType || "inventory_deduction_blocked";
}

function getLineClassification(receipt: PreviewReceipt, sourceReceipt: ReceiptRow) {
  const lineByRefDetailId = new Map(
    receipt.lines
      .filter((line) => Boolean(line.refDetailId))
      .map((line) => [line.refDetailId as string, line])
  );
  const blockingReasons = new Set<string>();
  let actionableLineCount = 0;
  let neutralLineCount = 0;
  const shouldBlockLine = (line: PreviewLine) =>
    shouldBlockIncompleteRecipe({
      source: sourceReceipt.source,
      isModified: sourceReceipt.is_modified,
      isOption: line.isOption,
    });

  for (const line of receipt.lines) {
    const hasIncompleteAncestor = hasIncompleteRecipeAncestor(
      line,
      lineByRefDetailId,
      shouldBlockLine
    );
    const blocksForIncompleteRecipe =
      isIncompleteRecipeLine(line) && shouldBlockLine(line);
    const neutral = !blocksForIncompleteRecipe && isNeutralLine(line);
    if (line.deductions.length > 0) actionableLineCount += 1;
    if (neutral) neutralLineCount += 1;

    const blocking =
      line.blocksReceipt === true &&
      !neutral &&
      (blocksForIncompleteRecipe ||
        hasIncompleteAncestor ||
        BLOCKING_STATUSES.has(line.status) ||
        BLOCKING_LINE_TYPES.has(line.lineType) ||
        line.deductions.some(
          (deduction) => deduction.status === "insufficient_stock"
        ));
    if (blocking) {
      blockingReasons.add(
        line.blockedReason ||
          (blocksForIncompleteRecipe || hasIncompleteAncestor
            ? "incomplete_recipe"
            : null) ||
          line.status ||
          line.lineType ||
          "inventory_deduction_blocked"
      );
    }
  }

  const receiptStatusCanBlock = BLOCKING_STATUSES.has(receipt.status);
  for (const reason of receipt.blockedReasons) {
    if (
      receipt.status === "applied_after_modified" ||
      receipt.status === "already_applied"
    ) {
      continue;
    }
    if (receiptStatusCanBlock) blockingReasons.add(reason);
  }

  return {
    actionableLineCount,
    neutralLineCount,
    blockingReasons: Array.from(blockingReasons),
  };
}

const roundQuantity = (value: number) => Number(value.toFixed(6));

/** Per inventory item, from the deduction components the raw preview marked insufficient_stock. */
export function getStockShortageItems(receipt: PreviewReceipt | null): StockShortageItem[] {
  if (!receipt || receipt.status !== "insufficient_stock") return [];
  const byItem = new Map<number, StockShortageItem & { names: Set<string> }>();
  for (const line of receipt.lines) {
    for (const deduction of line.deductions) {
      if (deduction.status !== "insufficient_stock") continue;
      const current = byItem.get(deduction.inventoryItemId) ?? {
        inventoryItemId: deduction.inventoryItemId,
        ...(deduction.inventoryPart ? { inventoryPart: deduction.inventoryPart } : {}),
        inventoryItemName: deduction.inventoryItemName,
        inventoryUnit: deduction.inventoryUnit,
        posItemNames: [],
        requiredQuantity: 0,
        currentQuantity: Number(deduction.currentQuantity) || 0,
        shortageQuantity: 0,
        names: new Set<string>(),
      };
      current.requiredQuantity = roundQuantity(current.requiredQuantity + (Number(deduction.deductQuantity) || 0));
      if (line.itemName) current.names.add(line.itemName);
      byItem.set(deduction.inventoryItemId, current);
    }
  }
  return Array.from(byItem.values())
    .map(({ names, ...item }) => ({
      ...item,
      posItemNames: Array.from(names),
      shortageQuantity: roundQuantity(Math.max(0, item.requiredQuantity - item.currentQuantity)),
    }))
    .sort((left, right) => left.inventoryItemId - right.inventoryItemId);
}

/** Receipt-level gates (paused / processing error) outrank the raw preview status. */
export function isStockShortageHold(receipt: ReceiptRow, previewReceipt: PreviewReceipt | null, canExecute: boolean) {
  return !canExecute
    && receipt.inventory_deduction_processing_paused !== true
    && !receipt.inventory_deduction_processing_error
    && previewReceipt?.status === "insufficient_stock";
}

function getEmptyLineClassification() {
  return {
    actionableLineCount: 0,
    neutralLineCount: 0,
    blockingReasons: [] as string[],
  };
}

function resolveAppliedHistory(
  receiptId: number,
  deductions: DeductionRow[],
  deductionReceipts: DeductionReceiptRow[],
  currentFingerprint: string,
  latestWorkflowOnly: boolean,
): AppliedReceiptHistory {
  const successfulDeductions = deductions.filter(
    (row) => Number(row.receipt_id) === receiptId && isSuccessfulDeduction(row)
  );
  const revertedDeductionIds = new Set(
    successfulDeductions
      .filter(
        (row) =>
          row.operation_type === "revert" && row.reversal_of_deduction_id != null
      )
      .map((row) => Number(row.reversal_of_deduction_id))
  );
  const activeAppliedDeductions = successfulDeductions.filter(
    (row) =>
      row.operation_type !== "revert" && !revertedDeductionIds.has(Number(row.id))
  );
  const successfulReceiptRows = deductionReceipts
    .filter(
      (row) =>
        Number(row.receipt_id) === receiptId && isSuccessfulDeductionReceipt(row)
    )
    .sort((left, right) =>
      compareIso(
        right.applied_at || right.updated_at || right.created_at,
        left.applied_at || left.updated_at || left.created_at
      )
    );
  const processedReceiptRows = successfulReceiptRows.filter(
    (row) =>
      row.workflow_type === "initial_apply" ||
      row.workflow_type === "reprocess_modified" ||
      row.workflow_type === "rollback_canceled"
  );
  const lastProcessedWithFingerprint = processedReceiptRows.find(
    (row) => Boolean(row.receipt_content_fingerprint)
  );
  const latestReceiptRow = successfulReceiptRows[0] ?? null;
  const lastDeductionAt = successfulDeductions.reduce<string | null>(
    (latest, row) => {
      const timestamp = row.applied_at || row.updated_at;
      return compareIso(timestamp, latest) > 0 ? timestamp : latest;
    },
    null
  );
  const lastReceiptAt =
    latestReceiptRow?.applied_at ||
    latestReceiptRow?.updated_at ||
    latestReceiptRow?.created_at ||
    null;

  return {
    activeAppliedDeductionIds: activeAppliedDeductions.map((row) =>
      Number(row.id)
    ),
    successfulWorkflowReceiptIds: successfulReceiptRows
      .map((row) => Number(row.id))
      .sort((left, right) => left - right),
    activeAppliedDeductionCount: activeAppliedDeductions.length,
    lastAppliedAt: lastDeductionAt,
    lastProcessedAt: compareIso(lastReceiptAt, lastDeductionAt) > 0
      ? lastReceiptAt
      : lastDeductionAt,
    lastProcessedFingerprint:
      lastProcessedWithFingerprint?.receipt_content_fingerprint ?? null,
    hasSuccessfulCurrentFingerprint: latestWorkflowOnly
      ? lastProcessedWithFingerprint?.receipt_content_fingerprint === currentFingerprint
      : processedReceiptRows.some((row) => row.receipt_content_fingerprint === currentFingerprint),
    hasSuccessfulInventoryProcessingHistory:
      processedReceiptRows.length > 0 || successfulDeductions.length > 0,
    isLegacyApplied:
      successfulDeductions.length > 0 &&
      !processedReceiptRows.some((row) =>
        Boolean(row.receipt_content_fingerprint)
      ),
  };
}

async function fetchReceipts(input: {
  businessDateFrom: string;
  businessDateTo: string;
  receiptIds: number[];
}, signal?: AbortSignal) {
  const fetchByColumns = (columns: string) => {
    signal?.throwIfAborted();
    const query = supabaseServer
      .from("pos_sales_receipts")
      .select(columns)
      .order("business_date", { ascending: true })
      .order("id", { ascending: true });

    if (input.receiptIds.length > 0) return query.in("id", input.receiptIds);
    return query.eq("payment_status", 3)
      .gte("business_date", input.businessDateFrom)
      .lte("business_date", input.businessDateTo);
  };

  const withProof = await fetchByColumns(`${RECEIPT_SELECT}, inventory_deduction_custom_edit_baseline`);
  // The optional column is absent until the CUSTOM migration is applied.
  const { data, error } = withProof.error?.code === "42703" || withProof.error?.code === "PGRST204"
    ? await fetchByColumns(RECEIPT_SELECT)
    : withProof;
  if (error) throw new Error(error.message);
  return (data || []) as unknown as ReceiptRow[];
}

function getOptionIdentity(rawJson: unknown) {
  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
    return null;
  }
  const row = rawJson as Record<string, unknown>;
  for (const key of [
    "InventoryItemAdditionID",
    "InventoryItemAdditionId",
    "AdditionID",
    "AdditionId",
    "OptionID",
    "OptionId",
    "additionId",
  ]) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

async function fetchLines(receiptIds: number[]) {
  if (receiptIds.length === 0) return [] as LineRow[];
  const { data, error } = await supabaseServer
    .from("pos_sales_receipt_lines")
    .select(LINE_SELECT)
    .in("receipt_id", receiptIds);
  if (error) throw new Error(error.message);
  return normalizeInventoryWorkLines(data ?? []);
}

export function normalizeInventoryWorkLines(data: Pick<
  InventoryDeductionPreviewData["lines"][number],
  "receipt_id" | "item_id" | "item_code" | "raw_json" | "ref_detail_id" | "parent_ref_detail_id" |
  "quantity" | "is_option" | "is_excluded" | "is_canceled" | "ref_detail_type" | "inventory_item_type"
>[]) {
  return data.map((line) => ({
    receipt_id: line.receipt_id == null ? null : Number(line.receipt_id),
    itemId: line.item_id,
    itemCode: line.item_code,
    optionIdentity: getOptionIdentity(line.raw_json),
    refDetailId: line.ref_detail_id,
    parentRefDetailId: line.parent_ref_detail_id,
    quantity: line.quantity,
    isOption: line.is_option,
    isExcluded: line.is_excluded,
    isCanceled: line.is_canceled,
    refDetailType: line.ref_detail_type,
    inventoryItemType: line.inventory_item_type,
    raw_json: line.raw_json,
  })) as LineRow[];
}

async function fetchDeductions(receiptIds: number[]) {
  if (receiptIds.length === 0) return [] as DeductionRow[];
  const { data, error } = await supabaseServer
    .from("pos_inventory_deductions")
    .select(DEDUCTION_SELECT)
    .in("receipt_id", receiptIds);
  if (error) throw new Error(error.message);
  return (data || []) as DeductionRow[];
}

async function fetchDeductionReceipts(receiptIds: number[]) {
  if (receiptIds.length === 0) return [] as DeductionReceiptRow[];
  const { data, error } = await supabaseServer
    .from("pos_inventory_deduction_receipts")
    .select(DEDUCTION_RECEIPT_SELECT)
    .in("receipt_id", receiptIds);
  if (error) throw new Error(error.message);
  return (data || []) as DeductionReceiptRow[];
}

function classifyReceipt(params: {
  receipt: ReceiptRow;
  previewReceipt: PreviewReceipt | null;
  currentFingerprint: string;
  history: AppliedReceiptHistory;
  customOnlyChange?: boolean;
  inventorySettled?: boolean;
}) {
  const { receipt, previewReceipt, currentFingerprint, history } = params;
  const previewClassification = previewReceipt
    ? getLineClassification(previewReceipt, receipt)
    : getEmptyLineClassification();
  const blockingReasons = [...previewClassification.blockingReasons];
  const hasActiveDeduction = history.activeAppliedDeductionCount > 0;
  const hasProcessingHistory =
    history.hasSuccessfulInventoryProcessingHistory;
  const isCanceled = receipt.is_canceled === true;
  const modifiedAfterLegacyApply =
    history.lastProcessedFingerprint === null &&
    receipt.inventory_deduction_reprocess_required === true;
  const modifiedAfterFingerprintApply =
    params.customOnlyChange !== true &&
    history.lastProcessedFingerprint !== null &&
    history.lastProcessedFingerprint !== currentFingerprint;
  const needsReprocess =
    hasProcessingHistory &&
    !history.hasSuccessfulCurrentFingerprint &&
    (modifiedAfterLegacyApply || modifiedAfterFingerprintApply) &&
    (hasActiveDeduction || previewClassification.actionableLineCount > 0);
  const workIntent = isCanceled
    ? hasActiveDeduction && !history.hasSuccessfulCurrentFingerprint ? "rollback_canceled" as const : null
    : needsReprocess ? "reprocess_modified" as const : null;

  if (receipt.inventory_deduction_processing_paused === true) {
    return {
      ...previewClassification,
      operationType: "needs_check" as const,
      workIntent,
      canExecute: false,
      blockingReasons: ["receipt_processing_paused"],
    };
  }

  if (receipt.inventory_deduction_processing_error) {
    return {
      ...previewClassification,
      operationType: "needs_check" as const,
      workIntent,
      canExecute: false,
      blockingReasons: [receipt.inventory_deduction_processing_error],
    };
  }

  // Settled receipts (edit deltas / Owner waiver) are never recomputed from full content:
  // no initial apply, reprocess or resurrection of a waived or failed difference. A cancel only
  // reverts deductions actually applied (rollback_canceled below); with none there is no work.
  const settled = previewReceipt?.inventorySettled === true || params.inventorySettled === true;
  if (settled && (!isCanceled || !hasActiveDeduction)) {
    return {
      ...previewClassification,
      operationType: "no_op" as const,
      workIntent: null,
      canExecute: false,
      blockingReasons: [],
    };
  }

  return {
    ...previewClassification,
    workIntent,
    ...classifyInventoryDeductionWorkflow({
      isPaid: receipt.payment_status === 3,
      isCanceled,
      hasProcessingHistory,
      hasActiveDeduction,
      hasSuccessfulCurrentFingerprint:
        history.hasSuccessfulCurrentFingerprint,
      needsReprocess,
      actionableLineCount: previewClassification.actionableLineCount,
      blockingReasons,
    }),
  };
}

export async function buildUnifiedInventoryDeductionPreview(input: {
  businessDateFrom: string;
  businessDateTo: string;
  receiptIds?: number[];
}, options?: {
  rawPreview?: InventoryDeductionPreview | Promise<InventoryDeductionPreview>;
  /** Optional: once aborted, no further query is issued (checked between phases and pages). */
  signal?: AbortSignal;
}) {
  if (!isBusinessDate(input.businessDateFrom) || !isBusinessDate(input.businessDateTo)) {
    throw new Error("businessDateFrom and businessDateTo must use YYYY-MM-DD format.");
  }
  if (input.businessDateFrom > input.businessDateTo) {
    throw new Error("businessDateFrom cannot be later than businessDateTo.");
  }

  const receiptIds = Array.from(new Set(input.receiptIds ?? []));
  const receipts = await fetchReceipts({
    businessDateFrom: input.businessDateFrom,
    businessDateTo: input.businessDateTo,
    receiptIds,
  }, options?.signal);
  const fetchedReceiptIds = receipts.map((receipt) => Number(receipt.id));
  options?.signal?.throwIfAborted();
  const previewPromise =
    options?.rawPreview
      ? Promise.resolve(options.rawPreview)
      : fetchedReceiptIds.length > 0
      ? buildInventoryDeductionPreview({
          businessDateFrom: input.businessDateFrom,
          businessDateTo: input.businessDateTo,
          receiptIds: fetchedReceiptIds,
        }, options?.signal ? { signal: options.signal } : undefined)
      : Promise.resolve({ receipts: [] } as unknown as InventoryDeductionPreview);
  const [lines, preview, deductions, deductionReceipts, settledReceiptIds] = await Promise.all([
    fetchLines(fetchedReceiptIds),
    previewPromise,
    fetchDeductions(fetchedReceiptIds),
    fetchDeductionReceipts(fetchedReceiptIds),
    // Canceled receipts are outside the raw preview; settlement is read for every receipt.
    fetchSettledReceiptIds(fetchedReceiptIds),
  ]);

  return evaluateUnifiedInventoryDeductionPreview(input, receipts, lines, preview, deductions, deductionReceipts, {
    latestWorkflowOnly: false,
    settledReceiptIds,
  });
}

export function evaluateUnifiedInventoryDeductionPreview(
  input: { businessDateFrom: string; businessDateTo: string },
  receipts: ReceiptRow[],
  lines: LineRow[],
  preview: Pick<InventoryDeductionPreview, "receipts">,
  deductions: DeductionRow[],
  deductionReceipts: DeductionReceiptRow[],
  options?: { latestWorkflowOnly: boolean; settledReceiptIds?: number[] },
) {
  const settledReceiptIdSet = new Set((options?.settledReceiptIds ?? []).map(Number));
  const groupByReceipt = <T extends { receipt_id: number | null }>(rows: T[]) => {
    const grouped = new Map<number, T[]>();
    for (const row of rows) {
      if (row.receipt_id == null) continue;
      const id = Number(row.receipt_id);
      const items = grouped.get(id) ?? [];
      items.push(row);
      grouped.set(id, items);
    }
    return grouped;
  };
  const deductionsByReceipt = groupByReceipt(deductions);
  const workflowsByReceipt = groupByReceipt(deductionReceipts);
  const linesByReceiptId = new Map<number, LineRow[]>();
  for (const line of lines) {
    if (line.receipt_id == null) continue;
    const grouped = linesByReceiptId.get(line.receipt_id) ?? [];
    grouped.push(line);
    linesByReceiptId.set(line.receipt_id, grouped);
  }
  const previewReceiptById = new Map(
    preview.receipts.map((receipt) => [receipt.receiptId, receipt])
  );

  const resultReceipts = receipts.map((receipt) => {
    const currentInput = {
      receiptId: Number(receipt.id),
      refId: receipt.ref_id,
      source: receipt.source,
      paymentStatus: receipt.payment_status,
      isCanceled: receipt.is_canceled,
      lines: linesByReceiptId.get(Number(receipt.id)) ?? [],
    };
    const currentFingerprint = getReceiptContentFingerprint(currentInput);
    const history = resolveAppliedHistory(
      Number(receipt.id),
      deductionsByReceipt.get(Number(receipt.id)) ?? [],
      workflowsByReceipt.get(Number(receipt.id)) ?? [],
      currentFingerprint,
      options?.latestWorkflowOnly === true,
    );
    const previewReceipt = previewReceiptById.get(Number(receipt.id)) ?? null;
    const baseline = resolveCustomInventoryBaseline(receipt.inventory_deduction_custom_edit_baseline, currentInput);
    const customOnlyChange = receipt.inventory_deduction_reprocess_required !== true && baseline !== null &&
      history.lastProcessedFingerprint !== null &&
      getReceiptContentFingerprint(baseline) === history.lastProcessedFingerprint;
    const classified = classifyReceipt({
      receipt,
      previewReceipt,
      currentFingerprint,
      history,
      customOnlyChange,
      inventorySettled: settledReceiptIdSet.has(Number(receipt.id)),
    });
    const stockShortage = isStockShortageHold(receipt, previewReceipt, classified.canExecute);
    const actionableSalesLines = Array.from(
      new Map(
        (previewReceipt?.lines ?? [])
          .filter((line) => line.deductions.length > 0)
          .map((line) => [
            line.receiptLineId,
            {
              receiptLineId: line.receiptLineId,
              posItemCode: line.posItemCode,
              itemName: line.itemName,
              quantitySold: line.quantitySold,
            },
          ])
      ).values()
    );

    return {
      operationType: classified.operationType,
      ...(options?.latestWorkflowOnly ? { workIntent: classified.workIntent } : {}),
      receiptId: Number(receipt.id),
      source: receipt.source,
      refNo: receipt.ref_no,
      currentFingerprint,
      lastProcessedFingerprint: history.lastProcessedFingerprint,
      activeDeductionCount: history.activeAppliedDeductionCount,
      activeDeductionIds: history.activeAppliedDeductionIds,
      successfulWorkflowReceiptIds: history.successfulWorkflowReceiptIds,
      actionableLineCount: classified.actionableLineCount,
      actionableSalesLines,
      neutralLineCount: classified.neutralLineCount,
      blockingReasons: classified.blockingReasons,
      rawPreviewStatus: previewReceipt?.status ?? null,
      stockShortage,
      stockShortageItems: stockShortage ? getStockShortageItems(previewReceipt) : [],
      canExecute: classified.canExecute,
      isLegacyApplied: history.isLegacyApplied,
      inventoryAffectingHash: previewReceipt?.inventoryAffectingHash ?? null,
      updatedAt: receipt.updated_at,
    };
  });

  const summary = resultReceipts.reduce(
    (counts, receipt) => {
      counts.totalReceiptCount += 1;
      if (receipt.operationType === "initial_apply") counts.initialApplyCount += 1;
      if (receipt.operationType === "reprocess_modified") {
        counts.reprocessModifiedCount += 1;
      }
      if (receipt.operationType === "rollback_canceled") {
        counts.rollbackCanceledCount += 1;
      }
      if (receipt.operationType === "needs_check") counts.needsCheckCount += 1;
      if (receipt.operationType === "no_op") counts.noOpCount += 1;
      if (receipt.canExecute) counts.executableCount += 1;
      return counts;
    },
    {
      totalReceiptCount: 0,
      initialApplyCount: 0,
      reprocessModifiedCount: 0,
      rollbackCanceledCount: 0,
      needsCheckCount: 0,
      noOpCount: 0,
      executableCount: 0,
    }
  );

  return {
    generatedAt: new Date().toISOString(),
    businessDateFrom: input.businessDateFrom,
    businessDateTo: input.businessDateTo,
    summary,
    receipts: resultReceipts,
  } satisfies UnifiedInventoryDeductionPreview;
}
