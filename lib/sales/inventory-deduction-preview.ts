import "server-only";
import { isCustomReceiptLine } from "@/lib/sales/custom-receipt-line";

import { createHash } from "node:crypto";
import { supabaseServer } from "@/lib/supabase/server";
import {
  asObject,
  extractProductChildren,
  findProductForChild,
  getCatalogCode,
  type PosItemMappingRecipeRow,
  type PosItemMappingRow,
  type PosProductRow,
} from "@/lib/pos/mapping-catalog";
import { validatePosMappings } from "@/lib/pos/mapping-validation";
import { shouldBlockIncompleteRecipe } from "@/lib/sales/inventory-deduction-recipe-policy";

const HASH_VERSION = 1;
const PAGE_SIZE = 1000;
const RECEIPT_SELECT =
  "id, ref_id, ref_no, business_date, ref_date, source, payment_status, is_canceled, total_amount, discount_amount, vat_amount, final_amount, receive_amount, return_amount, is_modified, review_status, updated_at";
const LINE_SELECT =
  "id, receipt_id, receipt_ref_id, ref_detail_id, parent_ref_detail_id, sort_order, item_id, item_code, item_name, unit_name, quantity, unit_price, amount, discount_amount, final_amount, tax_rate, tax_amount, ref_detail_type, inventory_item_type, is_option, is_excluded, is_canceled, mapping_status, raw_json, ref_date, synced_at, updated_at";
const PRODUCT_SELECT =
  "id, source, branch_id, pos_item_id, item_id, item_code, item_name, item_name_vi, category_name, unit_name, is_active, is_sold, raw_json";
const MAPPING_SELECT =
  "id, pos_item_code, pos_item_name, pos_unit_name, mapping_type, inventory_item_id, quantity_multiplier, is_active, pos_product_id, target_type, pos_option_id, pos_product_code_snapshot, pos_product_name_snapshot, pos_option_name_snapshot, mapping_version, last_reconciled_at, updated_at, updated_by, archived_at, archived_by, archive_reason";
const RECIPE_SELECT =
  "id, mapping_id, inventory_item_id, quantity_per_pos_unit, is_active, is_required, version";

type ReceiptRow = {
  id: number;
  ref_id: string;
  ref_no: string | null;
  business_date: string;
  ref_date: string | null;
  source: string | null;
  payment_status: number | null;
  is_canceled: boolean | null;
  total_amount: number | string | null;
  discount_amount: number | string | null;
  vat_amount: number | string | null;
  final_amount: number | string | null;
  receive_amount: number | string | null;
  return_amount: number | string | null;
  is_modified: boolean | null;
  review_status: string | null;
  updated_at: string | null;
};

type LineRow = {
  id: number;
  receipt_id: number | null;
  receipt_ref_id: string;
  ref_detail_id: string | null;
  parent_ref_detail_id: string | null;
  sort_order: number | null;
  item_id: string | null;
  item_code: string | null;
  item_name: string | null;
  unit_name: string | null;
  quantity: number | string | null;
  unit_price: number | string | null;
  amount: number | string | null;
  discount_amount: number | string | null;
  final_amount: number | string | null;
  tax_rate: number | string | null;
  tax_amount: number | string | null;
  ref_detail_type: number | null;
  inventory_item_type: number | null;
  is_option: boolean | null;
  is_excluded: boolean | null;
  is_canceled: boolean | null;
  mapping_status: string | null;
  raw_json: unknown;
  ref_date: string | null;
  synced_at: string | null;
  updated_at: string | null;
};

type ProductRow = PosProductRow & {
  item_id: string | null;
};

type KegTrackingMappingRow = {
  id: number;
  inventory_item_id: number | string | null;
  target_type: string | null;
  pos_product_id: number | string | null;
  quantity_per_pos_unit: number | string | null;
  unit: string | null;
  is_active: boolean | null;
};

type ActiveKegSessionRow = {
  id: number | string;
  inventory_item_id: number | string | null;
  started_at: string | null;
  status: string | null;
};

type InventoryRow = {
  id: number;
  item_name: string | null;
  item_name_vi: string | null;
  code: string | null;
  unit: string | null;
  quantity: number | string | null;
  part?: string | null;
};

type PaymentRow = {
  receipt_id: number;
  payment_type: number | null;
  payment_name: string | null;
  card_name: string | null;
  amount: number | string | null;
};

type AppliedDeductionRow = {
  invoice_ref_id: string | null;
  receipt_line_id: number | string | null;
  inventory_item_id: number | string | null;
  mapping_id: number | string | null;
  recipe_id: number | string | null;
  applied_at: string | null;
  updated_at: string | null;
};

export type PreviewReceiptStatus =
  | "ready"
  | "skipped"
  | "missing_mapping"
  | "manual_review"
  | "invalid_mapping"
  | "incomplete_recipe"
  | "insufficient_stock"
  | "already_applied"
  | "applied_after_modified"
  | "review_required";

export type PreviewLineType =
  | "direct"
  | "recipe"
  | "option_direct"
  | "option_recipe"
  | "combo_direct"
  | "combo_recipe"
  | "combo_ignore"
  | "combo_incomplete_recipe"
  | "combo_missing_mapping"
  | "combo_invalid_mapping"
  | "manual"
  | "ignore"
  | "incomplete_recipe"
  | "missing_mapping"
  | "invalid_mapping";

type DeductionComponent = {
  inventoryItemId: number;
  inventoryPart?: string | null;
  inventoryItemName: string;
  inventoryCode: string | null;
  inventoryUnit: string | null;
  deductQuantity: number;
  currentQuantity: number;
  afterQuantity: number;
  status: "ok" | "insufficient_stock";
  recipeId: number | null;
  recipeVersion: number | null;
  deductQuantityPerUnit: number;
};

type PreviewLine = {
  receiptId: number;
  receiptLineId: number;
  refDetailId: string | null;
  parentRefDetailId: string | null;
  isOption: boolean;
  lineType: PreviewLineType;
  posProductId: number | null;
  posItemCode: string | null;
  itemName: string | null;
  quantitySold: number;
  mappingId: number | null;
  mappingType: string | null;
  mappingVersion: number | null;
  mappingSnapshot: Record<string, unknown> | null;
  isKegTracked?: boolean;
  status: string;
  blockedReason: string | null;
  blocksReceipt: boolean;
  deductions: DeductionComponent[];
};

type WorkingReceipt = {
  receipt: ReceiptRow;
  status: PreviewReceiptStatus;
  blockedReasons: string[];
  lines: PreviewLine[];
  inventoryAffectingHash: string;
  amountHash: string;
  canContributeStock: boolean;
};

type KegTrackingSummaryProduct = {
  posProductId: number;
  posItemCode: string | null;
  posItemName: string | null;
  inventoryItemId: number;
  inventoryItemName: string;
  inventoryCode: string | null;
  quantitySold: number;
  quantityPerPosUnit: number;
  expectedUsageMl: number;
  receiptCount: number;
  lineCount: number;
};

type KegTrackingSummaryInventoryTotal = {
  inventoryItemId: number;
  inventoryItemName: string;
  inventoryCode: string | null;
  expectedUsageMl: number;
  productCount: number;
  receiptCount: number;
  lineCount: number;
};

function toNumber(value: unknown) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeNumber(value: unknown) {
  return Number(toNumber(value).toFixed(6));
}

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function getString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function getOptionId(line: LineRow) {
  const raw = asObject(line.raw_json);
  return (
    getString(raw?.InventoryItemAdditionID) ||
    getString(raw?.InventoryItemAdditionId) ||
    getString(raw?.AdditionID) ||
    getString(raw?.AdditionId) ||
    getString(raw?.OptionID) ||
    getString(raw?.OptionId)
  );
}

function isOptionLine(line: LineRow) {
  if (isCustomReceiptLine(line)) return false;
  const raw = asObject(line.raw_json);
  return (
    line.is_option === true ||
    Boolean(line.parent_ref_detail_id) ||
    line.ref_detail_type !== 1 ||
    line.mapping_status === "option" ||
    Boolean(raw?.ParentID) ||
    Boolean(raw?.InventoryItemAdditionID)
  );
}

function inventoryName(item: InventoryRow | undefined, id: number) {
  return item?.item_name_vi || item?.item_name || `Inventory #${id}`;
}

function isAfter(left: string | null, right: string | null) {
  if (!left || !right) return false;
  return new Date(left).getTime() > new Date(right).getTime();
}

function getKegLineReferenceTime(line: LineRow, receipt: ReceiptRow | undefined) {
  const candidates = [
    line.ref_date,
    receipt?.ref_date,
    line.synced_at,
    line.updated_at,
    receipt?.updated_at,
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    const time = Date.parse(candidate);
    if (Number.isFinite(time)) return time;
  }

  return null;
}

export const INVENTORY_SETTLED_REASON = "재고 정산이 종결된 영수증입니다.";

/** Settled receipt ids; an environment without the settlement migration has none. */
export async function fetchSettledReceiptIds(receiptIds: number[]) {
  if (receiptIds.length === 0) return [] as number[];
  const { data, error } = await supabaseServer
    .from("pos_inventory_receipt_settlements")
    .select("receipt_id")
    .in("receipt_id", receiptIds);
  if (error) {
    if (error.code === "42P01" || error.code === "PGRST205") return [] as number[];
    throw new Error(error.message);
  }
  return Array.from(new Set((data ?? []).map((row) => Number(row.receipt_id))));
}

type PageQuery<T> = (from: number, to: number) => PromiseLike<{
  data: T[] | null;
  error: { message: string } | null;
}>;

async function fetchAllPages<T>(buildQuery: PageQuery<T>, signal?: AbortSignal) {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    // An abandoned caller (time budget) issues no further page.
    signal?.throwIfAborted();
    const { data, error } = await buildQuery(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) return rows;
  }
}

function addBlockedReason(receipt: WorkingReceipt, reason: string) {
  if (!receipt.blockedReasons.includes(reason)) {
    receipt.blockedReasons.push(reason);
  }
}

function resolveBlockedStatus(lines: PreviewLine[], receipt: ReceiptRow) {
  const hasDeductionLines = lines.some((line) => line.deductions.length > 0);
  const statuses = new Set(
    lines.filter((line) => line.blocksReceipt).map((line) => line.status)
  );
  if (!hasDeductionLines && statuses.has("manual_review")) {
    return "manual_review" as const;
  }
  if (statuses.has("invalid_mapping")) return "invalid_mapping" as const;
  if (
    lines.some(
      (line) =>
        (line.status === "incomplete_recipe" ||
          line.status === "combo_incomplete_recipe") &&
        shouldBlockIncompleteRecipe({
          source: receipt.source,
          isModified: receipt.is_modified,
          isOption: line.isOption,
        })
    )
  ) {
    return "incomplete_recipe" as const;
  }
  return null;
}

function hasDeductionCandidates(lines: PreviewLine[]) {
  return lines.some((line) => line.deductions.length > 0);
}

function getAppliedDeductionKey(row: {
  receiptLineId: number;
  inventoryItemId: number;
  mappingId: number | null;
  recipeId: number | null;
}) {
  return [
    row.receiptLineId,
    row.inventoryItemId,
    row.mappingId ?? "",
    row.recipeId ?? "",
  ].join(":");
}

export async function buildInventoryDeductionPreview(input: {
  businessDateFrom: string;
  businessDateTo: string;
  receiptIds?: number[];
}, options?: {
  /** Optional: once aborted, no further query is issued (checked between phases and pages). */
  signal?: AbortSignal;
}) {
  const signal = options?.signal;
  const fetchAll = <T,>(buildQuery: PageQuery<T>) => fetchAllPages<T>(buildQuery, signal);
  signal?.throwIfAborted();
  const validation = await validatePosMappings();
  signal?.throwIfAborted();
  let receiptQuery = supabaseServer
    .from("pos_sales_receipts")
    .select(RECEIPT_SELECT)
    .eq("payment_status", 3)
    .or("is_canceled.is.null,is_canceled.eq.false")
    .or(
      "inventory_deduction_processing_paused.is.null,inventory_deduction_processing_paused.eq.false"
    )
    .order("business_date", { ascending: true })
    .order("id", { ascending: true });

  if (input.receiptIds?.length) {
    receiptQuery = receiptQuery.in("id", input.receiptIds);
  } else {
    receiptQuery = receiptQuery
      .gte("business_date", input.businessDateFrom)
      .lte("business_date", input.businessDateTo);
  }

  const { data: receiptData, error: receiptError } = await receiptQuery;
  if (receiptError) throw new Error(receiptError.message);
  const receipts = (receiptData || []) as ReceiptRow[];
  signal?.throwIfAborted();
  const receiptIds = receipts.map((receipt) => Number(receipt.id));
  const receiptRefIds = receipts.map((receipt) => receipt.ref_id);

  const [lines, catalog, payments, appliedDeductions, settledReceiptIds] = await Promise.all([
    receiptIds.length
      ? fetchAll<LineRow>((from, to) =>
          supabaseServer
            .from("pos_sales_receipt_lines")
            .select(LINE_SELECT)
            .in("receipt_id", receiptIds)
            .order("receipt_id", { ascending: true })
            .order("sort_order", { ascending: true })
            .range(from, to)
        )
      : Promise.resolve([]),
    loadInventoryDeductionCatalog(signal),
    receiptIds.length
      ? fetchAll<PaymentRow>((from, to) =>
          supabaseServer
            .from("pos_sales_receipt_payments")
            .select(
              "receipt_id, payment_type, payment_name, card_name, amount"
            )
            .in("receipt_id", receiptIds)
            .order("id", { ascending: true })
            .range(from, to)
        )
      : Promise.resolve([]),
    receiptRefIds.length
      ? supabaseServer
          .from("pos_inventory_deductions")
          .select(
            "invoice_ref_id, receipt_line_id, inventory_item_id, mapping_id, recipe_id, applied_at, updated_at"
          )
          .in("invoice_ref_id", receiptRefIds)
          .or(
            "status.eq.applied,status.eq.success,applied_at.not.is.null,inventory_log_id.not.is.null"
          )
      : Promise.resolve({ data: [], error: null }),
    fetchSettledReceiptIds(receiptIds),
  ]);

  if (appliedDeductions.error) {
    throw new Error(appliedDeductions.error.message);
  }
  signal?.throwIfAborted();

  const preview = evaluateInventoryDeductionPreview(input, {
    receipts, lines, ...catalog, payments,
    appliedDeductions: (appliedDeductions.data || []) as AppliedDeductionRow[],
    settledReceiptIds,
  });
  return { ...preview, validationSummary: validation.summary };
}

/** Catalog rows shared by every preview (mappings, recipes, keg tracking, stock rows). */
export async function loadInventoryDeductionCatalog(signal?: AbortSignal) {
  const fetchAll = <T,>(buildQuery: PageQuery<T>) => fetchAllPages<T>(buildQuery, signal);
  signal?.throwIfAborted();
  const [products, mappings, kegTrackingMappings] = await Promise.all([
    fetchAll<ProductRow>((from, to) =>
      supabaseServer
        .from("pos_products")
        .select(PRODUCT_SELECT)
        .eq("source", "cukcuk")
        .range(from, to)
    ),
    fetchAll<PosItemMappingRow>((from, to) =>
      supabaseServer
        .from("pos_item_mappings")
        .select(MAPPING_SELECT)
        .eq("is_active", true)
        .is("archived_at", null)
        .range(from, to)
    ),
    fetchAll<KegTrackingMappingRow>((from, to) =>
      supabaseServer
        .from("inventory_keg_tracking_mappings")
        .select(
          "id, inventory_item_id, target_type, pos_product_id, quantity_per_pos_unit, unit, is_active"
        )
        .eq("is_active", true)
        .eq("target_type", "product")
        .range(from, to)
    ),
  ]);

  const mappingIds = mappings.map((mapping) => Number(mapping.id));
  signal?.throwIfAborted();
  const recipes = mappingIds.length
    ? await fetchAll<PosItemMappingRecipeRow>((from, to) =>
        supabaseServer
          .from("pos_item_mapping_recipes")
          .select(RECIPE_SELECT)
          .in("mapping_id", mappingIds)
          .range(from, to)
      )
    : [];
  signal?.throwIfAborted();

  const kegTrackingInventoryIds = Array.from(
    new Set(
      kegTrackingMappings
        .map((mapping) => Number(mapping.inventory_item_id))
        .filter((id) => Number.isInteger(id) && id > 0)
    )
  );
  const activeKegSessions = kegTrackingInventoryIds.length
    ? await fetchAll<ActiveKegSessionRow>((from, to) =>
        supabaseServer
          .from("inventory_keg_sessions")
          .select("id, inventory_item_id, started_at, status")
          .in("inventory_item_id", kegTrackingInventoryIds)
          .eq("status", "active")
          .range(from, to)
      )
    : [];
  const inventoryIds = Array.from(
    new Set(
      [
        ...mappings.map((mapping) => Number(mapping.inventory_item_id)),
        ...recipes.map((recipe) => Number(recipe.inventory_item_id)),
        ...kegTrackingMappings.map((mapping) =>
          Number(mapping.inventory_item_id)
        ),
      ].filter((id) => Number.isInteger(id) && id > 0)
    )
  );
  const inventoryRows = inventoryIds.length
    ? await fetchAll<InventoryRow>((from, to) =>
        supabaseServer
          .from("inventory")
          .select("id, item_name, item_name_vi, code, unit, quantity, part")
          .in("id", inventoryIds)
          .range(from, to)
      )
    : [];

  return { products, mappings, recipes, kegTrackingMappings, activeKegSessions, inventoryRows };
}

export type InventoryDeductionCatalog = Awaited<ReturnType<typeof loadInventoryDeductionCatalog>>;

export type InventoryDeductionPreviewData = {
  receipts: ReceiptRow[];
  lines: LineRow[];
  products: ProductRow[];
  mappings: PosItemMappingRow[];
  recipes: PosItemMappingRecipeRow[];
  payments: PaymentRow[];
  kegTrackingMappings: KegTrackingMappingRow[];
  appliedDeductions: AppliedDeductionRow[];
  activeKegSessions: ActiveKegSessionRow[];
  inventoryRows: InventoryRow[];
  /** Receipts closed by edit deltas or Owner waiver (pos_inventory_receipt_settlements). */
  settledReceiptIds?: number[];
};

export function evaluateInventoryDeductionPreview(
  input: { businessDateFrom: string; businessDateTo: string },
  data: InventoryDeductionPreviewData,
  options?: { receiptLocalStock: boolean },
) {
  const { receipts, lines, products, mappings, recipes, payments, kegTrackingMappings, inventoryRows, appliedDeductions } = data;
  const settledReceiptIdSet = new Set((data.settledReceiptIds ?? []).map(Number));
  const activeKegSessionByItemId = new Map<number, ActiveKegSessionRow>();
  for (const session of data.activeKegSessions) {
    const id = Number(session.inventory_item_id);
    if (Number.isInteger(id) && id > 0 && Number.isFinite(Date.parse(session.started_at ?? ""))) {
      activeKegSessionByItemId.set(id, session);
    }
  }
  const inventoryById = new Map(
    inventoryRows.map((item) => [Number(item.id), item])
  );
  const productsByPosItemId = new Map<string, ProductRow[]>();
  const productsByItemId = new Map<string, ProductRow[]>();
  const productsByCode = new Map<string, ProductRow[]>();
  for (const product of products) {
    for (const [key, target] of [
      [product.pos_item_id, productsByPosItemId],
      [product.item_id, productsByItemId],
      [getCatalogCode(product.item_code), productsByCode],
    ] as const) {
      if (!key) continue;
      const rows = target.get(key) ?? [];
      rows.push(product);
      target.set(key, rows);
    }
  }

  const mappingsByProduct = new Map<string, PosItemMappingRow[]>();
  for (const mapping of mappings) {
    if (!mapping.pos_product_id) continue;
    const key =
      mapping.target_type === "option"
        ? `${mapping.pos_product_id}:option:${mapping.pos_option_id || ""}`
        : `${mapping.pos_product_id}:product`;
    const rows = mappingsByProduct.get(key) ?? [];
    rows.push(mapping);
    mappingsByProduct.set(key, rows);
  }
  const recipesByMappingId = new Map<number, PosItemMappingRecipeRow[]>();
  for (const recipe of recipes) {
    const rows = recipesByMappingId.get(Number(recipe.mapping_id)) ?? [];
    rows.push(recipe);
    recipesByMappingId.set(Number(recipe.mapping_id), rows);
  }
  const linesByReceiptId = new Map<number, LineRow[]>();
  for (const line of lines) {
    if (!line.receipt_id) continue;
    const rows = linesByReceiptId.get(Number(line.receipt_id)) ?? [];
    rows.push(line);
    linesByReceiptId.set(Number(line.receipt_id), rows);
  }
  const paymentsByReceiptId = new Map<number, PaymentRow[]>();
  for (const payment of payments) {
    const rows = paymentsByReceiptId.get(Number(payment.receipt_id)) ?? [];
    rows.push(payment);
    paymentsByReceiptId.set(Number(payment.receipt_id), rows);
  }
  const receiptById = new Map(
    receipts.map((receipt) => [Number(receipt.id), receipt])
  );

  const kegMappingsByProductId = new Map<number, KegTrackingMappingRow[]>();
  const validKegTrackingProductIds = new Set<number>();
  for (const mapping of kegTrackingMappings) {
    const productId = Number(mapping.pos_product_id);
    const inventoryItemId = Number(mapping.inventory_item_id);
    const quantityPerPosUnit = normalizeNumber(mapping.quantity_per_pos_unit);
    if (
      !Number.isInteger(productId) ||
      productId <= 0 ||
      !Number.isInteger(inventoryItemId) ||
      inventoryItemId <= 0 ||
      quantityPerPosUnit <= 0 ||
      mapping.unit !== "ml"
    ) {
      continue;
    }

    validKegTrackingProductIds.add(productId);
    if (!activeKegSessionByItemId.has(inventoryItemId)) {
      continue;
    }

    const rows = kegMappingsByProductId.get(productId) ?? [];
    rows.push(mapping);
    kegMappingsByProductId.set(productId, rows);
  }

  const kegProductTotalsMap = new Map<
    number,
    KegTrackingSummaryProduct & {
      receiptIds: Set<number>;
      lineIds: Set<number>;
    }
  >();

  for (const line of lines) {
    if (line.is_excluded === true || isCustomReceiptLine(line) || isOptionLine(line)) continue;

    const productCandidates =
      (line.item_id &&
        (productsByPosItemId.get(line.item_id) ||
          productsByItemId.get(line.item_id))) ||
      productsByCode.get(getCatalogCode(line.item_code)) ||
      [];
    const product =
      productCandidates.length === 1 && productCandidates[0].is_active === true
        ? productCandidates[0]
        : null;
    if (!product) continue;

    const kegMappingCandidates = kegMappingsByProductId.get(Number(product.id)) ?? [];
    if (kegMappingCandidates.length !== 1) continue;

    const kegMapping = kegMappingCandidates[0];
    const inventoryItemId = Number(kegMapping.inventory_item_id);
    const activeSession = activeKegSessionByItemId.get(inventoryItemId);
    const receipt = receiptById.get(Number(line.receipt_id));
    const lineReferenceTime = getKegLineReferenceTime(line, receipt);
    const sessionStartedAt = activeSession?.started_at
      ? Date.parse(activeSession.started_at)
      : NaN;
    if (
      lineReferenceTime === null ||
      !Number.isFinite(sessionStartedAt) ||
      lineReferenceTime < sessionStartedAt
    ) {
      continue;
    }

    const quantitySold = normalizeNumber(line.quantity);
    const quantityPerPosUnit = normalizeNumber(
      kegMapping.quantity_per_pos_unit
    );
    const expectedUsageMl = normalizeNumber(quantitySold * quantityPerPosUnit);
    if (quantitySold <= 0 || expectedUsageMl <= 0) continue;

    const inventory = inventoryById.get(inventoryItemId);
    const current = kegProductTotalsMap.get(Number(product.id)) ?? {
      posProductId: Number(product.id),
      posItemCode: product.item_code ?? line.item_code,
      posItemName: product.item_name || line.item_name,
      inventoryItemId,
      inventoryItemName: inventoryName(inventory, inventoryItemId),
      inventoryCode: inventory?.code ?? null,
      quantitySold: 0,
      quantityPerPosUnit,
      expectedUsageMl: 0,
      receiptCount: 0,
      lineCount: 0,
      receiptIds: new Set<number>(),
      lineIds: new Set<number>(),
    };

    current.quantitySold = normalizeNumber(current.quantitySold + quantitySold);
    current.expectedUsageMl = normalizeNumber(
      current.expectedUsageMl + expectedUsageMl
    );
    current.receiptIds.add(Number(line.receipt_id));
    current.lineIds.add(Number(line.id));
    current.receiptCount = current.receiptIds.size;
    current.lineCount = current.lineIds.size;
    kegProductTotalsMap.set(Number(product.id), current);
  }

  const kegTrackingProducts = Array.from(kegProductTotalsMap.values())
    .map((product) => ({
      posProductId: product.posProductId,
      posItemCode: product.posItemCode,
      posItemName: product.posItemName,
      inventoryItemId: product.inventoryItemId,
      inventoryItemName: product.inventoryItemName,
      inventoryCode: product.inventoryCode,
      quantitySold: product.quantitySold,
      quantityPerPosUnit: product.quantityPerPosUnit,
      expectedUsageMl: product.expectedUsageMl,
      receiptCount: product.receiptCount,
      lineCount: product.lineCount,
    }))
    .sort((left, right) =>
      `${left.inventoryItemName}:${left.posItemCode ?? ""}:${left.posItemName ?? ""}`.localeCompare(
        `${right.inventoryItemName}:${right.posItemCode ?? ""}:${right.posItemName ?? ""}`,
        "ko"
      )
    );

  const kegInventoryTotalsMap = new Map<
    number,
    KegTrackingSummaryInventoryTotal & {
      productIds: Set<number>;
      receiptIds: Set<number>;
      lineIds: Set<number>;
    }
  >();
  for (const product of kegProductTotalsMap.values()) {
    const current = kegInventoryTotalsMap.get(product.inventoryItemId) ?? {
      inventoryItemId: product.inventoryItemId,
      inventoryItemName: product.inventoryItemName,
      inventoryCode: product.inventoryCode,
      expectedUsageMl: 0,
      productCount: 0,
      receiptCount: 0,
      lineCount: 0,
      productIds: new Set<number>(),
      receiptIds: new Set<number>(),
      lineIds: new Set<number>(),
    };

    current.expectedUsageMl = normalizeNumber(
      current.expectedUsageMl + product.expectedUsageMl
    );
    current.productIds.add(product.posProductId);
    for (const receiptId of product.receiptIds) current.receiptIds.add(receiptId);
    for (const lineId of product.lineIds) current.lineIds.add(lineId);
    current.productCount = current.productIds.size;
    current.receiptCount = current.receiptIds.size;
    current.lineCount = current.lineIds.size;
    kegInventoryTotalsMap.set(product.inventoryItemId, current);
  }

  const kegTrackingInventoryTotals = Array.from(kegInventoryTotalsMap.values())
    .map((total) => ({
      inventoryItemId: total.inventoryItemId,
      inventoryItemName: total.inventoryItemName,
      inventoryCode: total.inventoryCode,
      expectedUsageMl: total.expectedUsageMl,
      productCount: total.productCount,
      receiptCount: total.receiptCount,
      lineCount: total.lineCount,
    }))
    .sort((left, right) =>
      left.inventoryItemName.localeCompare(right.inventoryItemName, "ko")
    );

  const appliedReceiptByRefId = new Map<
    string,
    { appliedAt: string | null }
  >();
  const appliedDeductionKeys = new Set<string>();
  for (const row of appliedDeductions) {
    const refId = String(row.invoice_ref_id);
    const appliedAt = row.applied_at || row.updated_at || null;
    const current = appliedReceiptByRefId.get(refId);
    if (!current || isAfter(appliedAt, current.appliedAt)) {
      appliedReceiptByRefId.set(refId, { appliedAt });
    }

    const receiptLineId = Number(row.receipt_line_id);
    const inventoryItemId = Number(row.inventory_item_id);
    if (Number.isInteger(receiptLineId) && Number.isInteger(inventoryItemId)) {
      appliedDeductionKeys.add(
        getAppliedDeductionKey({
          receiptLineId,
          inventoryItemId,
          mappingId: row.mapping_id === null ? null : Number(row.mapping_id),
          recipeId: row.recipe_id === null ? null : Number(row.recipe_id),
        })
      );
    }
  }

  const workingReceipts: WorkingReceipt[] = receipts.map((receipt) => {
    const receiptLines = linesByReceiptId.get(Number(receipt.id)) ?? [];
    const previewLines: PreviewLine[] = receiptLines.flatMap((line) => {
      const result: PreviewLine | PreviewLine[] = (() => {
      const option = isOptionLine(line);
      const productCandidates =
        (line.item_id &&
          (productsByPosItemId.get(line.item_id) ||
            productsByItemId.get(line.item_id))) ||
        productsByCode.get(getCatalogCode(line.item_code)) ||
        [];
      const product =
        productCandidates.length === 1 ? productCandidates[0] : null;
      const optionId = option ? getOptionId(line) : null;
      const mappingKey = product
        ? option
          ? `${product.id}:option:${optionId || ""}`
          : `${product.id}:product`
        : "";
      const mappingCandidates = mappingKey
        ? mappingsByProduct.get(mappingKey) ?? []
        : [];
      const mapping =
        mappingCandidates.length === 1 ? mappingCandidates[0] : null;
      const quantitySold = normalizeNumber(line.quantity);
      const base = {
        receiptId: Number(receipt.id),
        receiptLineId: Number(line.id),
        refDetailId: line.ref_detail_id,
        parentRefDetailId: line.parent_ref_detail_id,
        isOption: option,
        posProductId: product ? Number(product.id) : null,
        posItemCode: line.item_code,
        itemName: line.item_name,
        quantitySold,
        mappingId: mapping ? Number(mapping.id) : null,
        mappingType: mapping?.mapping_type ?? null,
        mappingVersion: mapping
          ? Number(mapping.mapping_version ?? 1)
          : null,
        mappingSnapshot: mapping
          ? {
              id: Number(mapping.id),
              mappingType: mapping.mapping_type,
              mappingVersion: Number(mapping.mapping_version ?? 1),
              targetType: mapping.target_type,
              posProductId: mapping.pos_product_id,
              posOptionId: mapping.pos_option_id,
              inventoryItemId: mapping.inventory_item_id,
              quantityMultiplier: normalizeNumber(
                mapping.quantity_multiplier
              ),
            }
          : null,
        blocksReceipt: false,
      };

      if (isCustomReceiptLine(line) || line.is_excluded === true || line.is_canceled === true) {
        return {
          ...base,
          lineType: "ignore" as const,
          status: "ignored",
          blockedReason: null,
          deductions: [],
        };
      }
      if (
        productCandidates.length !== 1 ||
        product?.is_active !== true ||
        (option && !optionId) ||
        mappingCandidates.length > 1
      ) {
        return {
          ...base,
          lineType: "invalid_mapping" as const,
          status: "invalid_mapping",
          blocksReceipt:
            productCandidates.length > 1 ||
            mappingCandidates.length > 1 ||
            Boolean(product && product.is_active !== true),
          blockedReason:
            productCandidates.length > 1 || mappingCandidates.length > 1
              ? "POS 상품 또는 mapping 후보가 여러 개입니다."
              : product && product.is_active !== true
                ? "연결된 POS 상품이 비활성 상태입니다."
              : option && !optionId
                ? "옵션 line에서 POS 옵션 ID를 확인할 수 없습니다."
                : "POS 상품을 내부 카탈로그와 연결할 수 없습니다.",
          deductions: [],
        };
      }
      if (!mapping) {
        return {
          ...base,
          lineType: "missing_mapping" as const,
          status: "missing_mapping",
          blockedReason: option
            ? "옵션 mapping이 없습니다."
            : "상품 mapping이 없습니다.",
          deductions: [],
        };
      }
      if (mapping.mapping_type === "ignore") {
        return {
          ...base,
          lineType: "ignore" as const,
          status: "ignored",
          blockedReason: null,
          deductions: [],
        };
      }
      if (mapping.mapping_type === "manual") {
        const isKegTracked =
          product !== null && validKegTrackingProductIds.has(Number(product.id));
        return {
          ...base,
          lineType: "manual" as const,
          status: isKegTracked ? "keg_tracked" : "manual_review",
          isKegTracked,
          blockedReason: isKegTracked
            ? null
            : "Manual mapping은 관리자 검토가 필요합니다.",
          deductions: [],
        };
      }
      if (mapping.mapping_type === "combo") {
        if (option) {
          return {
            ...base,
            lineType: "combo_invalid_mapping" as const,
            status: "invalid_mapping",
            blocksReceipt: true,
            blockedReason: "Combo mapping은 POS 옵션에는 사용할 수 없습니다.",
            deductions: [],
          };
        }

        const comboChildren = product
          ? extractProductChildren(product).filter((child) => child.isActive)
          : [];
        if (comboChildren.length === 0) {
          return {
            ...base,
            lineType: "combo_invalid_mapping" as const,
            status: "invalid_mapping",
            blocksReceipt: true,
            blockedReason: "Combo 구성 상품을 POS catalog에서 확인할 수 없습니다.",
            deductions: [],
          };
        }

        return comboChildren.map((child) => {
          const childProducts = findProductForChild(child, products);
          const childProduct =
            childProducts.length === 1 ? childProducts[0] : null;
          const childMappingCandidates = childProduct
            ? mappingsByProduct.get(`${Number(childProduct.id)}:product`) ?? []
            : [];
          const childMapping =
            childMappingCandidates.length === 1
              ? childMappingCandidates[0]
              : null;
          const childQuantitySold = normalizeNumber(
            quantitySold * child.quantity
          );
          const comboSnapshot = {
            comboParentMappingId: Number(mapping.id),
            comboParentProductId: product ? Number(product.id) : null,
            comboParentCode: product?.item_code ?? line.item_code,
            comboParentName: product?.item_name ?? line.item_name,
            comboChildProductId: childProduct ? Number(childProduct.id) : null,
            comboChildCode: child.code,
            comboChildName: child.name,
            comboChildQuantity: child.quantity,
            comboChildIndex: child.index,
          };
          const childBase = {
            ...base,
            posProductId: childProduct ? Number(childProduct.id) : null,
            posItemCode: child.code ?? childProduct?.item_code ?? line.item_code,
            itemName: child.name || childProduct?.item_name || line.item_name,
            quantitySold: childQuantitySold,
            mappingId: childMapping ? Number(childMapping.id) : null,
            mappingType: childMapping?.mapping_type ?? null,
            mappingVersion: childMapping
              ? Number(childMapping.mapping_version ?? 1)
              : null,
            mappingSnapshot: childMapping
              ? {
                  id: Number(childMapping.id),
                  mappingType: childMapping.mapping_type,
                  mappingVersion: Number(childMapping.mapping_version ?? 1),
                  targetType: childMapping.target_type,
                  posProductId: childMapping.pos_product_id,
                  posOptionId: childMapping.pos_option_id,
                  inventoryItemId: childMapping.inventory_item_id,
                  quantityMultiplier: normalizeNumber(
                    childMapping.quantity_multiplier
                  ),
                  ...comboSnapshot,
                }
              : comboSnapshot,
          };

          if (
            childProducts.length !== 1 ||
            childMappingCandidates.length > 1
          ) {
            return {
              ...childBase,
              lineType: "combo_invalid_mapping" as const,
              status: "invalid_mapping",
              blocksReceipt: true,
              blockedReason:
                childProducts.length > 1 || childMappingCandidates.length > 1
                  ? "Combo 구성 상품 후보가 여러 개입니다."
                  : "Combo 구성 상품 매핑 확인이 필요합니다.",
              deductions: [],
            };
          }

          if (!childMapping) {
            return {
              ...childBase,
              lineType: "combo_missing_mapping" as const,
              status: "missing_mapping",
              blockedReason: "Combo 구성 상품 매핑 확인이 필요합니다.",
              deductions: [],
            };
          }

          if (childMapping.mapping_type === "combo") {
            return {
              ...childBase,
              lineType: "combo_invalid_mapping" as const,
              status: "invalid_mapping",
              blocksReceipt: true,
              blockedReason: "Combo 안에 Combo는 지원하지 않습니다.",
              deductions: [],
            };
          }

          if (childMapping.mapping_type === "ignore") {
            return {
              ...childBase,
              lineType: "combo_ignore" as const,
              status: "ignored",
              blockedReason: null,
              deductions: [],
            };
          }

          if (childMapping.mapping_type === "manual") {
            const isKegTracked =
              childProduct !== null &&
              validKegTrackingProductIds.has(Number(childProduct.id));
            return {
              ...childBase,
              lineType: "manual" as const,
              status: isKegTracked ? "keg_tracked" : "manual_review",
              isKegTracked,
              blockedReason: isKegTracked
                ? null
                : "Combo 구성 상품은 수동 확인이 필요합니다.",
              deductions: [],
            };
          }

          if (childMapping.mapping_type === "direct") {
            const inventoryItemId = Number(childMapping.inventory_item_id);
            const multiplier = normalizeNumber(childMapping.quantity_multiplier);
            const inventory = inventoryById.get(inventoryItemId);
            if (!inventory || inventoryItemId <= 0 || multiplier <= 0) {
              return {
                ...childBase,
                lineType: "combo_invalid_mapping" as const,
                status: "invalid_mapping",
                blocksReceipt: true,
                blockedReason:
                  "Combo 구성 상품 Direct mapping 설정이 올바르지 않습니다.",
                deductions: [],
              };
            }

            return {
              ...childBase,
              lineType: "combo_direct" as const,
              status: "ready",
              blockedReason: null,
              deductions: [
                {
                  inventoryItemId,
                  inventoryItemName: inventoryName(inventory, inventoryItemId),
                  inventoryPart: inventory.part,
                  inventoryCode: inventory.code,
                  inventoryUnit: inventory.unit,
                  deductQuantity: normalizeNumber(
                    childQuantitySold * multiplier
                  ),
                  currentQuantity: normalizeNumber(inventory.quantity),
                  afterQuantity: 0,
                  status: "ok" as const,
                  recipeId: null,
                  recipeVersion: null,
                  deductQuantityPerUnit: multiplier,
                },
              ],
            };
          }

          if (childMapping.mapping_type === "recipe") {
            const mappingRecipes =
              recipesByMappingId.get(Number(childMapping.id)) ?? [];
            const activeRecipes = mappingRecipes.filter(
              (recipe) => recipe.is_active === true
            );
            const activeRecipeInventoryIds = activeRecipes.map((recipe) =>
              Number(recipe.inventory_item_id)
            );
            const invalidRecipes =
              activeRecipes.length === 0 ||
              activeRecipes.some((recipe) => {
                const quantityPerPosUnit = Number(
                  recipe.quantity_per_pos_unit
                );
                return (
                  !inventoryById.has(Number(recipe.inventory_item_id)) ||
                  !Number.isFinite(quantityPerPosUnit) ||
                  quantityPerPosUnit <= 0
                );
              }) ||
              new Set(activeRecipeInventoryIds).size !==
                activeRecipeInventoryIds.length;

            if (invalidRecipes) {
              return {
                ...childBase,
                lineType: "combo_incomplete_recipe" as const,
                status: "incomplete_recipe",
                blockedReason:
                  "Combo 구성 상품 Recipe 미완성으로 차감 대상에서 제외했습니다.",
                deductions: [],
              };
            }

            return {
              ...childBase,
              lineType: "combo_recipe" as const,
              status: "ready",
              blockedReason: null,
              deductions: activeRecipes.map((recipe) => {
                const inventoryItemId = Number(recipe.inventory_item_id);
                const inventory = inventoryById.get(inventoryItemId);
                return {
                  inventoryItemId,
                  inventoryItemName: inventoryName(inventory, inventoryItemId),
                  inventoryPart: inventory?.part,
                  inventoryCode: inventory?.code ?? null,
                  inventoryUnit: inventory?.unit ?? null,
                  deductQuantity: normalizeNumber(
                    childQuantitySold * Number(recipe.quantity_per_pos_unit)
                  ),
                  currentQuantity: normalizeNumber(inventory?.quantity),
                  afterQuantity: 0,
                  status: "ok" as const,
                  recipeId: Number(recipe.id),
                  recipeVersion: Number(recipe.version ?? 1),
                  deductQuantityPerUnit: normalizeNumber(
                    recipe.quantity_per_pos_unit
                  ),
                };
              }),
            };
          }

          return {
            ...childBase,
            lineType: "combo_invalid_mapping" as const,
            status: "invalid_mapping",
            blocksReceipt: true,
            blockedReason: "Combo 구성 상품 mapping type을 지원하지 않습니다.",
            deductions: [],
          };
        });
      }
      if (mapping.mapping_type === "direct") {
        const inventoryItemId = Number(mapping.inventory_item_id);
        const multiplier = normalizeNumber(mapping.quantity_multiplier);
        const inventory = inventoryById.get(inventoryItemId);
        if (!inventory || inventoryItemId <= 0 || multiplier <= 0) {
          return {
            ...base,
            lineType: "invalid_mapping" as const,
            status: "invalid_mapping",
            blocksReceipt: true,
            blockedReason:
              "Direct mapping의 inventory 품목 또는 차감 배수가 유효하지 않습니다.",
            deductions: [],
          };
        }
        return {
          ...base,
          lineType: option ? ("option_direct" as const) : ("direct" as const),
          status: "ready",
          blockedReason: null,
          deductions: [
            {
              inventoryItemId,
              inventoryItemName: inventoryName(inventory, inventoryItemId),
              inventoryPart: inventory.part,
              inventoryCode: inventory.code,
              inventoryUnit: inventory.unit,
              deductQuantity: normalizeNumber(quantitySold * multiplier),
              currentQuantity: normalizeNumber(inventory.quantity),
              afterQuantity: 0,
              status: "ok" as const,
              recipeId: null,
              recipeVersion: null,
              deductQuantityPerUnit: multiplier,
            },
          ],
        };
      }
      if (mapping.mapping_type === "recipe") {
        const mappingRecipes =
          recipesByMappingId.get(Number(mapping.id)) ?? [];
        const activeRecipes = mappingRecipes.filter(
          (recipe) => recipe.is_active === true
        );
        const activeRecipeInventoryIds = activeRecipes.map((recipe) =>
          Number(recipe.inventory_item_id)
        );
        const hasDuplicateInventory =
          new Set(activeRecipeInventoryIds).size !==
          activeRecipeInventoryIds.length;
        const invalidRecipeRows = activeRecipes.some((recipe) => {
          const quantityPerPosUnit = Number(recipe.quantity_per_pos_unit);
          return (
            !inventoryById.has(Number(recipe.inventory_item_id)) ||
            !Number.isFinite(quantityPerPosUnit) ||
            quantityPerPosUnit <= 0
          );
        });
        if (
          activeRecipes.length === 0 ||
          invalidRecipeRows ||
          hasDuplicateInventory
        ) {
          return {
            ...base,
            lineType: "incomplete_recipe" as const,
            status: "incomplete_recipe",
            blockedReason:
              "Recipe 미완성으로 차감 대상에서 제외되었습니다.",
            deductions: [],
          };
        }
        return {
          ...base,
          lineType: option ? ("option_recipe" as const) : ("recipe" as const),
          status: "ready",
          blockedReason: null,
          deductions: activeRecipes.map((recipe) => {
            const inventoryItemId = Number(recipe.inventory_item_id);
            const inventory = inventoryById.get(inventoryItemId);
            return {
              inventoryItemId,
              inventoryItemName: inventoryName(inventory, inventoryItemId),
              inventoryPart: inventory?.part,
              inventoryCode: inventory?.code ?? null,
              inventoryUnit: inventory?.unit ?? null,
              deductQuantity: normalizeNumber(
                quantitySold * Number(recipe.quantity_per_pos_unit)
              ),
              currentQuantity: normalizeNumber(inventory?.quantity),
              afterQuantity: 0,
              status: "ok" as const,
              recipeId: Number(recipe.id),
              recipeVersion: Number(recipe.version ?? 1),
              deductQuantityPerUnit: normalizeNumber(
                recipe.quantity_per_pos_unit
              ),
            };
          }),
        };
      }
      return {
        ...base,
        lineType: "invalid_mapping" as const,
        status: "invalid_mapping",
        blocksReceipt: true,
        blockedReason: "지원하지 않는 mapping type입니다.",
        deductions: [],
      };
      })();
      return Array.isArray(result) ? result : [result];
    });

    const inventoryHashPayload = {
      hashVersion: HASH_VERSION,
      receiptId: Number(receipt.id),
      lines: previewLines
        .map((preview) => {
          const mapping = preview.mappingId
            ? mappings.find(
                (candidate) => Number(candidate.id) === preview.mappingId
              )
            : null;
          const mappingRecipes = mapping
            ? recipesByMappingId.get(Number(mapping.id)) ?? []
            : [];
          const includeRecipeRows =
            preview?.deductions.some(
              (deduction) => Number(deduction.recipeId) > 0
            ) ?? false;
          return {
            lineId: preview.receiptLineId,
            refDetailId: preview.refDetailId,
            itemCode: preview.posItemCode,
            quantity: preview.quantitySold,
            isOption: preview.isOption,
            parentRefDetailId: preview.parentRefDetailId,
            mappingId: preview?.mappingId ?? null,
            mappingType: preview?.mappingType ?? null,
            mappingVersion: preview?.mappingVersion ?? null,
            mappingSnapshot: preview.mappingSnapshot,
            recipeRows: includeRecipeRows
              ? mappingRecipes
                  .map((recipe) => ({
                    id: Number(recipe.id),
                    inventoryItemId: Number(recipe.inventory_item_id),
                    quantityPerPosUnit: normalizeNumber(
                      recipe.quantity_per_pos_unit
                    ),
                    isActive: recipe.is_active === true,
                    isRequired: recipe.is_required !== false,
                    version: Number(recipe.version ?? 1),
                  }))
                  .sort((left, right) => left.id - right.id)
              : [],
          };
        })
        .sort((left, right) => left.lineId - right.lineId),
    };
    const amountHashPayload = {
      hashVersion: HASH_VERSION,
      receiptId: Number(receipt.id),
      totalAmount: normalizeNumber(receipt.total_amount),
      discountAmount: normalizeNumber(receipt.discount_amount),
      vatAmount: normalizeNumber(receipt.vat_amount),
      finalAmount: normalizeNumber(receipt.final_amount),
      receiveAmount: normalizeNumber(receipt.receive_amount),
      returnAmount: normalizeNumber(receipt.return_amount),
      paymentStatus: receipt.payment_status,
      lines: receiptLines
        .map((line) => ({
          lineId: Number(line.id),
          unitPrice: normalizeNumber(line.unit_price),
          amount: normalizeNumber(line.amount),
          discountAmount: normalizeNumber(line.discount_amount),
          taxRate: normalizeNumber(line.tax_rate),
          taxAmount: normalizeNumber(line.tax_amount),
          finalAmount: normalizeNumber(line.final_amount),
        }))
        .sort((left, right) => left.lineId - right.lineId),
      payments: (paymentsByReceiptId.get(Number(receipt.id)) ?? [])
        .map((payment) => ({
          paymentType: payment.payment_type,
          paymentName: payment.payment_name,
          cardName: payment.card_name,
          amount: normalizeNumber(payment.amount),
        }))
        .sort((left, right) =>
          `${left.paymentType}:${left.paymentName}:${left.cardName}`.localeCompare(
            `${right.paymentType}:${right.paymentName}:${right.cardName}`
          )
        ),
    };
    const blockedStatus = resolveBlockedStatus(previewLines, receipt);
    const hasCandidates = hasDeductionCandidates(previewLines);
    let status: PreviewReceiptStatus =
      blockedStatus || (hasCandidates ? "ready" : "skipped");
    const blockedReasons = previewLines
      .map((line) => line.blockedReason)
      .filter((reason): reason is string => Boolean(reason));

    const appliedReceipt = appliedReceiptByRefId.get(receipt.ref_id);
    if (appliedReceipt) {
      status =
        receipt.is_modified === true &&
        isAfter(receipt.updated_at, appliedReceipt.appliedAt)
          ? "applied_after_modified"
          : "already_applied";
      blockedReasons.unshift(
        status === "applied_after_modified"
          ? "재고 차감 후 영수증이 수정되어 별도 보정 검토가 필요합니다."
          : "이미 재고 차감이 적용된 영수증입니다."
      );
      // TODO(sales-inventory-adjustment):
      // applied_after_modified receipts are intentionally blocked from standard apply.
      // Future delta apply must compare per-line applied deductions (pos_inventory_deductions
      // WHERE receipt_id = ? AND status = 'applied') with current preview lines, keyed by
      // (receipt_line_id, inventory_item_id, mapping_id, recipe_id), and allow only
      // new/increased-quantity lines through a separate adjustment flow.
      // See docs/sales-inventory-deduction-adjustment.md.
    } else if (
      previewLines.length === 0 ||
      previewLines.every((line) => line.lineType === "ignore")
    ) {
      status = "skipped";
    }
    if (settledReceiptIdSet.has(Number(receipt.id))) {
      // Settled by edit deltas or Owner waiver: never a full-content apply candidate again.
      status = "skipped";
      blockedReasons.unshift(INVENTORY_SETTLED_REASON);
    }

    return {
      receipt,
      status,
      blockedReasons: Array.from(new Set(blockedReasons)),
      lines: previewLines,
      inventoryAffectingHash: hash(inventoryHashPayload),
      amountHash: hash(amountHashPayload),
      canContributeStock: status === "ready",
    };
  });

  const inventoryTotalsMap = new Map<
    number,
    {
      inventoryItemId: number;
      inventoryItemName: string;
      inventoryCode: string | null;
      inventoryUnit: string | null;
      currentQuantity: number;
      deductQuantity: number;
      receiptIds: Set<number>;
      lineIds: Set<number>;
    }
  >();
  for (const receipt of workingReceipts.filter(
    (candidate) => !options?.receiptLocalStock && candidate.canContributeStock
  )) {
    for (const line of receipt.lines) {
      for (const deduction of line.deductions) {
        const current = inventoryTotalsMap.get(deduction.inventoryItemId) ?? {
          inventoryItemId: deduction.inventoryItemId,
          inventoryItemName: deduction.inventoryItemName,
          inventoryCode: deduction.inventoryCode,
          inventoryUnit: deduction.inventoryUnit,
          currentQuantity: deduction.currentQuantity,
          deductQuantity: 0,
          receiptIds: new Set<number>(),
          lineIds: new Set<number>(),
        };
        current.deductQuantity = normalizeNumber(
          current.deductQuantity + deduction.deductQuantity
        );
        current.receiptIds.add(receipt.receipt.id);
        current.lineIds.add(line.receiptLineId);
        inventoryTotalsMap.set(deduction.inventoryItemId, current);
      }
    }
  }

  const insufficientInventoryIds = new Set<number>();
  const inventoryTotals = Array.from(inventoryTotalsMap.values())
    .map((total) => {
      const afterQuantity = normalizeNumber(
        total.currentQuantity - total.deductQuantity
      );
      if (afterQuantity < 0) {
        insufficientInventoryIds.add(total.inventoryItemId);
      }
      return {
        inventoryItemId: total.inventoryItemId,
        inventoryItemName: total.inventoryItemName,
        inventoryCode: total.inventoryCode,
        inventoryUnit: total.inventoryUnit,
        currentQuantity: total.currentQuantity,
        deductQuantity: total.deductQuantity,
        afterQuantity,
        receiptCount: total.receiptIds.size,
        lineCount: total.lineIds.size,
        status: afterQuantity < 0 ? "insufficient_stock" : "ok",
      };
    })
    .sort((left, right) =>
      left.inventoryItemName.localeCompare(right.inventoryItemName, "ko")
    );

  for (const receipt of workingReceipts.filter(
    (candidate) => candidate.status === "ready"
  )) {
    const receiptQuantities = new Map<number, number>();
    if (options?.receiptLocalStock) {
      for (const line of receipt.lines) {
        for (const item of line.deductions) {
          receiptQuantities.set(item.inventoryItemId, normalizeNumber(
            (receiptQuantities.get(item.inventoryItemId) ?? 0) + item.deductQuantity
          ));
        }
      }
    }
    let insufficient = false;
    for (const line of receipt.lines) {
      line.deductions = line.deductions.map((deduction) => {
        const total = inventoryTotalsMap.get(deduction.inventoryItemId);
        const afterQuantity = options?.receiptLocalStock
          ? normalizeNumber(deduction.currentQuantity - (receiptQuantities.get(deduction.inventoryItemId) ?? 0))
          : total
          ? normalizeNumber(total.currentQuantity - total.deductQuantity)
          : deduction.currentQuantity;
        const stock = options?.receiptLocalStock ? inventoryById.get(deduction.inventoryItemId)?.quantity : null;
        const isInsufficient = options?.receiptLocalStock
          ? stock != null && String(stock).trim() !== "" && Number.isFinite(Number(stock)) && afterQuantity < 0
          : insufficientInventoryIds.has(
          deduction.inventoryItemId
        );
        if (isInsufficient) insufficient = true;
        return {
          ...deduction,
          afterQuantity,
          status: isInsufficient ? "insufficient_stock" : "ok",
        };
      });
    }
    if (insufficient) {
      receipt.status = "insufficient_stock";
      addBlockedReason(
        receipt,
        options?.receiptLocalStock ? "영수증 차감량 기준으로 재고가 부족합니다." : "전체 미리보기 누적 차감량 기준으로 재고가 부족합니다."
      );
    }
  }

  const resultReceipts = workingReceipts.map((working) => ({
    receiptId: Number(working.receipt.id),
    refId: working.receipt.ref_id,
    refNo: working.receipt.ref_no,
    businessDate: working.receipt.business_date,
    refDate: working.receipt.ref_date,
    previewedReceiptUpdatedAt: working.receipt.updated_at,
    status: working.status,
    inventorySettled: settledReceiptIdSet.has(Number(working.receipt.id)),
    blocked: !["ready", "skipped"].includes(working.status),
    blockedReasons: working.blockedReasons,
    inventoryAffectingHash: working.inventoryAffectingHash,
    amountHash: working.amountHash,
    hashVersion: HASH_VERSION,
    lines: working.lines.map((line) => {
      const directDeduction =
        line.lineType === "direct" || line.lineType === "option_direct"
          ? line.deductions[0] ?? null
          : null;
      return {
        ...line,
        isApplied: line.deductions.some((deduction) =>
          appliedDeductionKeys.has(
            getAppliedDeductionKey({
              receiptLineId: line.receiptLineId,
              inventoryItemId: deduction.inventoryItemId,
              mappingId: line.mappingId,
              recipeId: deduction.recipeId,
            })
          )
        ),
        inventoryItemId: directDeduction?.inventoryItemId ?? null,
        inventoryItemName: directDeduction?.inventoryItemName ?? null,
        deductQuantity: directDeduction?.deductQuantity ?? null,
        currentQuantity: directDeduction?.currentQuantity ?? null,
        afterQuantity: directDeduction?.afterQuantity ?? null,
      };
    }),
  }));
  const statusCounts = resultReceipts.reduce<Record<string, number>>(
    (counts, receipt) => {
      counts[receipt.status] = (counts[receipt.status] ?? 0) + 1;
      return counts;
    },
    {}
  );
  const partialReadyCount = resultReceipts.filter(
    (receipt) =>
      receipt.status === "ready" &&
      receipt.lines.some((line) => line.status === "incomplete_recipe")
  ).length;
  const incompleteRecipeCount = resultReceipts.filter((receipt) =>
    receipt.lines.some((line) => line.status === "incomplete_recipe")
  ).length;
  const incompleteRecipeLineCount = resultReceipts.reduce(
    (count, receipt) =>
      count +
      receipt.lines.filter((line) => line.status === "incomplete_recipe")
        .length,
    0
  );

  return {
    generatedAt: new Date().toISOString(),
    businessDateFrom: input.businessDateFrom,
    businessDateTo: input.businessDateTo,
    summary: {
      totalReceiptCount: resultReceipts.length,
      readyCount: statusCounts.ready ?? 0,
      partialReadyCount,
      blockedCount: resultReceipts.filter((receipt) => receipt.blocked).length,
      skippedCount: statusCounts.skipped ?? 0,
      missingMappingCount: statusCounts.missing_mapping ?? 0,
      manualReviewCount: statusCounts.manual_review ?? 0,
      invalidMappingCount: statusCounts.invalid_mapping ?? 0,
      incompleteRecipeCount,
      incompleteRecipeLineCount,
      insufficientStockCount: statusCounts.insufficient_stock ?? 0,
      alreadyAppliedCount: statusCounts.already_applied ?? 0,
      appliedAfterModifiedCount: statusCounts.applied_after_modified ?? 0,
      reviewRequiredCount: statusCounts.review_required ?? 0,
      canApply: false,
    },
    inventoryTotals,
    kegTrackingSummary: {
      products: kegTrackingProducts,
      inventoryTotals: kegTrackingInventoryTotals,
    },
    receipts: resultReceipts,
  };
}
