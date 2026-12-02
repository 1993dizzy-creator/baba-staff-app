type CustomReceiptLine = {
  ref_detail_type?: number | null;
  inventory_item_type?: number | null;
  is_option?: boolean | null;
  parent_ref_detail_id?: string | null;
  item_id?: string | null;
  item_code?: string | null;
  raw_json?: unknown;
};

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function hasIdentity(value: unknown) {
  return value != null && (typeof value !== "string" || value.trim() !== "");
}

export const CUSTOM_LINE_OPTION_KEYS = [
  "ParentID", "InventoryItemAdditionID", "InventoryItemAdditionId", "AdditionID",
  "AdditionId", "OptionID", "OptionId", "additionId",
] as const;

/** CUSTOM is a standalone sale with no catalog or option identity. */
export function isCustomReceiptLine(line: CustomReceiptLine): boolean {
  const raw = object(line.raw_json);
  return line.ref_detail_type === 3 && line.inventory_item_type === 9 &&
    line.is_option !== true && !hasIdentity(line.parent_ref_detail_id) &&
    !hasIdentity(line.item_id) && !hasIdentity(line.item_code) &&
    !CUSTOM_LINE_OPTION_KEYS.some(key => hasIdentity(raw?.[key]));
}

export function normalizeCustomItemName(value: unknown): string {
  return typeof value === "string" ? value.normalize("NFC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("vi") : "";
}

export function getCustomSalesCategory(raw: unknown): "food" | "beverage" | null {
  const category = object(object(raw)?.appCustomItem)?.salesCategory;
  return category === "food" || category === "beverage" ? category : null;
}

export function getCustomReceiptTaxRate(category: unknown): 8 | 10 | null {
  if (category === "food") return 8;
  if (category === "beverage") return 10;
  return null;
}
