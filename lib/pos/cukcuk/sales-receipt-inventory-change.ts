import { isCustomReceiptLine } from "../../sales/custom-receipt-line.ts";

export type InventoryAffectingSalesLine = {
  refDetailId: string | null;
  parentRefDetailId: string | null;
  itemId: string | null;
  itemCode: string | null;
  quantity: number | string | null;
  refDetailType: number | null;
  inventoryItemType: number | null;
  isOption: boolean | null;
  isExcluded: boolean | null;
  isCanceled: boolean | null;
  rawJson?: unknown;
};

function normalizedNumber(value: number | string | null) {
  if (value === null || value === "") return null;
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? Number(numberValue.toFixed(6)) : null;
}

function optionIdentity(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  for (const key of ["InventoryItemAdditionID", "InventoryItemAdditionId", "AdditionID", "AdditionId", "OptionID", "OptionId", "additionId"]) {
    if (typeof row[key] === "string" && row[key].trim()) return row[key].trim();
  }
  return null;
}

function rawParent(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = (raw as Record<string, unknown>).ParentID;
  return value == null || String(value).trim() === "" ? null : String(value).trim();
}

export function hasInventoryAffectingSalesLineChanged(
  existing: InventoryAffectingSalesLine,
  next: InventoryAffectingSalesLine
) {
  const custom = (line: InventoryAffectingSalesLine) => isCustomReceiptLine({
    ref_detail_type: line.refDetailType, inventory_item_type: line.inventoryItemType,
    is_option: line.isOption, parent_ref_detail_id: line.parentRefDetailId,
    item_id: line.itemId, item_code: line.itemCode, raw_json: line.rawJson,
  });
  if (custom(existing) && custom(next)) return false;
  if (custom(existing) !== custom(next)) return true;
  return (
    existing.refDetailId !== next.refDetailId ||
    existing.parentRefDetailId !== next.parentRefDetailId ||
    existing.itemId !== next.itemId ||
    existing.itemCode !== next.itemCode ||
    normalizedNumber(existing.quantity) !== normalizedNumber(next.quantity) ||
    existing.refDetailType !== next.refDetailType ||
    existing.inventoryItemType !== next.inventoryItemType ||
    optionIdentity(existing.rawJson) !== optionIdentity(next.rawJson) ||
    rawParent(existing.rawJson) !== rawParent(next.rawJson) ||
    existing.isOption === true !== (next.isOption === true) ||
    existing.isExcluded === true !== (next.isExcluded === true) ||
    existing.isCanceled === true !== (next.isCanceled === true)
  );
}
