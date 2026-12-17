import "server-only";
import {
  evaluateInventoryDeductionPreview,
  type InventoryDeductionCatalog,
  type InventoryDeductionPreviewData,
} from "@/lib/sales/inventory-deduction-preview";
import { getInventoryBlockingLineReason } from "@/lib/sales/inventory-deduction-unified-preview";

type ReceiptRow = InventoryDeductionPreviewData["receipts"][number];
export type ReceiptEditLineRow = InventoryDeductionPreviewData["lines"][number];

/** Same normalized identity the delta writer recomputes under its receipt lock. */
export type ReceiptEditInventoryBasis = {
  id: number;
  ref: string | null;
  parent: string | null;
  item: string | null;
  code: string | null;
  quantity: number | null;
  type: number | null;
  inventoryType: number | null;
  option: boolean;
  excluded: boolean;
  canceled: boolean;
  rawParent: string | null;
  optionIdentity: string | null;
}[];

export type ReceiptEditInventoryChange = {
  refDetailId: string;
  inventoryItemId: number;
  mappingType: string;
  mappingId: number | null;
  recipeId: number | null;
  posItemCode: string | null;
  posItemName: string | null;
  quantitySold: number;
  deductQuantityPerUnit: number;
  quantity: number;
  mappingSnapshot: Record<string, unknown> | null;
};

/** Mapping/recipe rows the delta was computed from; the writer re-verifies them under lock. */
export type ReceiptEditInventoryCatalogEvidence =
  | { kind: "mapping"; id: number; type: string | null; inventoryItemId: number | null; multiplier: number | null; version: number }
  | { kind: "recipes"; mappingId: number; rows: { id: number; inventoryItemId: number | null; quantity: number | null; version: number | null }[] }
  | { kind: "unmapped"; productId: number };

const round = (value: number) => Number(value.toFixed(6));
const numberOrNull = (value: unknown) =>
  value === null || value === undefined || value === "" ? null : Number(value);

const OPTION_IDENTITY_KEYS = [
  "InventoryItemAdditionID", "InventoryItemAdditionId", "AdditionID", "AdditionId", "OptionID", "OptionId", "additionId",
] as const;

/** jsonb ->> text of a raw_json value (strings as-is, other scalars as their JSON text). */
function rawText(value: unknown) {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

function rawObject(raw: unknown) {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function optionIdentity(raw: unknown) {
  const value = rawObject(raw);
  for (const key of OPTION_IDENTITY_KEYS) {
    const text = rawText(value[key])?.trim();
    if (text) return text;
  }
  return null;
}

const integerOrNull = (value: unknown) => {
  const parsed = numberOrNull(value);
  return parsed === null || !Number.isFinite(parsed) ? null : Math.trunc(parsed);
};

/** Mirrors public.custom_receipt_inventory_projection fields, per line id, as the writer builds them. */
export function getReceiptEditInventoryBasis(lines: ReceiptEditLineRow[]): ReceiptEditInventoryBasis {
  return [...lines]
    .sort((left, right) => Number(left.id) - Number(right.id))
    .map((line) => ({
      id: Number(line.id),
      ref: line.ref_detail_id ?? null,
      parent: line.parent_ref_detail_id ?? null,
      item: line.item_id ?? null,
      code: line.item_code ?? null,
      quantity: line.quantity === null || line.quantity === undefined ? null : round(Number(line.quantity)),
      type: integerOrNull(line.ref_detail_type),
      inventoryType: integerOrNull(line.inventory_item_type),
      option: line.is_option === true,
      excluded: line.is_excluded === true,
      canceled: line.is_canceled === true,
      rawParent: rawText(rawObject(line.raw_json).ParentID),
      optionIdentity: optionIdentity(line.raw_json),
    }));
}

function lineKey(line: Pick<ReceiptEditLineRow, "id" | "ref_detail_id">) {
  return line.ref_detail_id ?? `line:${line.id}`;
}

function rawIdentity(raw: unknown) {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return [
    "ParentID", "InventoryItemAdditionID", "InventoryItemAdditionId", "AdditionID",
    "AdditionId", "OptionID", "OptionId", "additionId",
  ].map((key) => (value[key] == null ? null : String(value[key])));
}

function lineSignature(line: ReceiptEditLineRow) {
  return JSON.stringify([
    line.item_id ?? null, line.item_code ?? null, numberOrNull(line.quantity),
    line.parent_ref_detail_id ?? null, line.is_option === true, line.is_excluded === true,
    line.is_canceled === true, numberOrNull(line.ref_detail_type), numberOrNull(line.inventory_item_type),
    rawIdentity(line.raw_json),
  ]);
}

/** True when any line's inventory-relevant identity or quantity differs (custom lines included). */
export function hasReceiptEditInventoryLineChange(
  before: ReceiptEditLineRow[],
  after: ReceiptEditLineRow[]
) {
  const signatures = (lines: ReceiptEditLineRow[]) =>
    new Map(lines.filter((line) => line.is_excluded !== true).map((line) => [lineKey(line), lineSignature(line)]));
  const left = signatures(before);
  const right = signatures(after);
  if (left.size !== right.size) return true;
  for (const [key, signature] of left) if (right.get(key) !== signature) return true;
  return false;
}

/**
 * Gross deductions of one receipt version under today's catalog. Applied history and stock are
 * deliberately ignored: the edit delta is after - before, never a reconciliation with the past.
 */
function grossDeductions(
  receipt: ReceiptRow,
  lines: ReceiptEditLineRow[],
  catalog: InventoryDeductionCatalog
) {
  const preview = evaluateInventoryDeductionPreview(
    { businessDateFrom: receipt.business_date, businessDateTo: receipt.business_date },
    {
      receipts: [receipt],
      lines,
      ...catalog,
      inventoryRows: catalog.inventoryRows.map((row) => ({ ...row, quantity: null })),
      payments: [],
      appliedDeductions: [],
      settledReceiptIds: [],
    },
    { receiptLocalStock: true }
  );
  return preview.receipts[0]?.lines ?? [];
}

export function buildReceiptEditInventoryDelta(input: {
  receipt: ReceiptRow;
  beforeLines: ReceiptEditLineRow[];
  afterLines: ReceiptEditLineRow[];
  catalog: InventoryDeductionCatalog;
}) {
  const basis = getReceiptEditInventoryBasis(input.beforeLines);
  const changedKeys = new Set<string>();
  const beforeByKey = new Map(input.beforeLines.filter((line) => line.is_excluded !== true).map((line) => [lineKey(line), line]));
  const afterByKey = new Map(input.afterLines.filter((line) => line.is_excluded !== true).map((line) => [lineKey(line), line]));
  for (const key of new Set([...beforeByKey.keys(), ...afterByKey.keys()])) {
    const left = beforeByKey.get(key);
    const right = afterByKey.get(key);
    if (!left || !right || lineSignature(left) !== lineSignature(right)) changedKeys.add(key);
  }
  if (changedKeys.size === 0) {
    return { basis, contentChanged: false, changes: [] as ReceiptEditInventoryChange[], catalog: [] as ReceiptEditInventoryCatalogEvidence[], blockedReason: null };
  }

  const evidence = new Map<string, ReceiptEditInventoryCatalogEvidence>();
  const addMapping = (mappingId: number | null | undefined) => {
    if (mappingId == null || evidence.has(`mapping:${mappingId}`)) return;
    const mapping = input.catalog.mappings.find((row) => Number(row.id) === Number(mappingId));
    if (!mapping) return;
    evidence.set(`mapping:${mappingId}`, {
      kind: "mapping", id: Number(mapping.id), type: mapping.mapping_type ?? null,
      inventoryItemId: numberOrNull(mapping.inventory_item_id), multiplier: numberOrNull(mapping.quantity_multiplier),
      version: Number(mapping.mapping_version ?? 1),
    });
    evidence.set(`recipes:${mappingId}`, {
      kind: "recipes", mappingId: Number(mapping.id),
      rows: input.catalog.recipes
        .filter((recipe) => Number(recipe.mapping_id) === Number(mapping.id) && recipe.is_active === true)
        .sort((left, right) => Number(left.id) - Number(right.id))
        .map((recipe) => ({
          id: Number(recipe.id), inventoryItemId: numberOrNull(recipe.inventory_item_id),
          quantity: numberOrNull(recipe.quantity_per_pos_unit), version: numberOrNull(recipe.version),
        })),
    });
  };

  const totals = new Map<string, ReceiptEditInventoryChange>();
  let blockedReason: string | null = null;
  for (const [sign, lines] of [[-1, input.beforeLines], [1, input.afterLines]] as const) {
    for (const line of grossDeductions(input.receipt, lines, input.catalog)) {
      const key = line.refDetailId ?? `line:${line.receiptLineId}`;
      // A changed line (or a line under a changed parent) whose effect is undeterminable fails
      // the whole delta instead of being counted as zero.
      const parentChanged = line.parentRefDetailId ? changedKeys.has(line.parentRefDetailId) : false;
      if (changedKeys.has(key) || parentChanged) {
        if (!blockedReason) blockedReason = getInventoryBlockingLineReason(line, input.receipt);
        addMapping(line.mappingId);
        const comboParent = line.mappingSnapshot?.comboParentMappingId;
        if (typeof comboParent === "number") addMapping(comboParent);
        if (line.mappingId == null && line.posProductId != null && !line.isOption) {
          evidence.set(`unmapped:${line.posProductId}`, { kind: "unmapped", productId: Number(line.posProductId) });
        }
      }
      for (const deduction of line.deductions) {
        const totalKey = [key, deduction.inventoryItemId, line.mappingId ?? "", deduction.recipeId ?? ""].join("|");
        const current = totals.get(totalKey) ?? {
          refDetailId: key,
          inventoryItemId: deduction.inventoryItemId,
          mappingType: line.mappingType ?? "direct",
          mappingId: line.mappingId,
          recipeId: deduction.recipeId,
          posItemCode: line.posItemCode,
          posItemName: line.itemName,
          quantitySold: 0,
          deductQuantityPerUnit: deduction.deductQuantityPerUnit,
          quantity: 0,
          mappingSnapshot: line.mappingSnapshot
            ? {
                ...line.mappingSnapshot,
                recipeId: deduction.recipeId,
                recipeVersion: deduction.recipeVersion,
                inventoryItemId: deduction.inventoryItemId,
                deductQuantityPerUnit: deduction.deductQuantityPerUnit,
              }
            : null,
        };
        current.quantity = round(current.quantity + sign * deduction.deductQuantity);
        current.quantitySold = round(current.quantitySold + sign * line.quantitySold);
        if (sign > 0) {
          current.mappingType = line.mappingType ?? current.mappingType;
          current.posItemCode = line.posItemCode;
          current.posItemName = line.itemName;
        }
        totals.set(totalKey, current);
      }
    }
  }

  const changes = Array.from(totals.values())
    .filter((change) => change.quantity !== 0)
    .map((change) => ({ ...change, quantitySold: Math.abs(change.quantitySold) }))
    .sort((left, right) =>
      left.inventoryItemId - right.inventoryItemId || left.refDetailId.localeCompare(right.refDetailId)
    );
  // The writer refuses a mapped change without evidence; cover every mapping that moved stock.
  for (const change of changes) addMapping(change.mappingId);
  return { basis, contentChanged: true, changes, catalog: Array.from(evidence.values()), blockedReason };
}
