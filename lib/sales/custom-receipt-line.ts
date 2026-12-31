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

export const CURRENT_RECEIPT_VAT_RATE = 10;
export const VAT_CUTOVER_ICT = "2027-01-01T00:00:00+07:00";

export function receiptTaxPeriod(refDate: unknown): "historical" | "current" | null {
  if (typeof refDate !== "string" || !/T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(refDate)) return null;
  const timestamp = Date.parse(refDate);
  if (!Number.isFinite(timestamp)) return null;
  return timestamp < Date.parse(VAT_CUTOVER_ICT) ? "historical" : "current";
}

export function getCustomReceiptTaxRate(category: unknown, refDate: unknown): 8 | 10 | null {
  const period = receiptTaxPeriod(refDate);
  if (!period || (category !== "food" && category !== "beverage")) return null;
  return period === "historical" && category === "food" ? 8 : CURRENT_RECEIPT_VAT_RATE;
}

/** The configured cutoff determines the calendar date, never the VAT period. */
export function resolveManualReceiptTime(value: unknown, businessDate: string, cutoffHour: number) {
  if (typeof value !== "string") return null;
  const match = /^(?:(\d{4}-\d{2}-\d{2})T)?([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(value.trim());
  if (!match || (match[1] && match[1] !== businessDate)) return null;
  const date = new Date(`${businessDate}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== businessDate) return null;
  if (Number(match[2]) < cutoffHour) date.setUTCDate(date.getUTCDate() + 1);
  return new Date(`${date.toISOString().slice(0, 10)}T${match[2]}:${match[3]}:${match[4] ?? "00"}+07:00`).toISOString();
}
