import { CURRENT_RECEIPT_VAT_RATE, receiptTaxPeriod } from "./custom-receipt-line.ts";
import type { supabaseServer } from "@/lib/supabase/server";

const MAX_OBSERVATIONS = 500;
const MAX_NATIVE_LINES = 1000;

type Database = Pick<typeof supabaseServer, "from">;
type Product = {
  id: number;
  tax_rate: number | string | null;
  pos_item_id?: string | null;
  source?: string | null;
  branch_id?: string | null;
  item_code?: string | null;
};

export type ReceiptVatOption = { productId: number; additionId: string };
export const receiptOptionVatKey = (productId: number, additionId: string) => `${productId}:${additionId}`;

export const HISTORICAL_VAT_REQUIRED = "historical_vat_required";
export const HISTORICAL_VAT_MESSAGE = "The original POS VAT for this item and sale time could not be verified.";
export const CATALOG_VAT_REQUIRED = "catalog_vat_required";
export const CATALOG_VAT_MESSAGE = "The current POS catalog VAT for this item could not be verified.";

function validRate(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value.trim()))) return null;
  const rate = Number(value);
  return Number.isFinite(rate) && rate >= 0 && rate <= 100 ? rate : null;
}

function timestampKey(value: unknown) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? "";
  return `${Date.parse(value)}:${fraction.slice(3).replace(/0+$/, "")}`;
}

function rawField(raw: Record<string, unknown> | null, ...keys: string[]) {
  const values = keys.map(key => raw?.[key]).filter(value => value != null);
  return values.length && values.every(value => String(value) === String(values[0])) ? values[0] : null;
}

const detailId = (raw: Record<string, unknown> | null) => rawField(raw, "RefDetailID", "RefDetailId", "refDetailID", "refDetailId");
const sourceItemId = (raw: Record<string, unknown> | null) => rawField(raw, "ItemID", "ItemId", "itemID", "itemId");
const sourceParentId = (raw: Record<string, unknown> | null) => rawField(raw, "ParentID", "ParentId", "parentID", "parentId");
const sourceAdditionId = (raw: Record<string, unknown> | null) => rawField(raw, "InventoryItemAdditionID", "InventoryItemAdditionId");
const rawRate = (raw: Record<string, unknown> | null) => validRate(rawField(raw, "TaxRate", "taxRate"));

/** Resolve historical VAT from both the dated observation and its still-valid native POS lines. */
export async function loadReceiptCatalogVat(db: Database, products: readonly Product[], refDate: unknown, options: readonly ReceiptVatOption[] = [], branchId?: string | null) {
  const rates = new Map<number, number>();
  const optionRates = new Map<string, number>();
  const result = { rates, optionRates };
  const period = receiptTaxPeriod(refDate);
  if (!period || !products.length || typeof refDate !== "string") return result;
  if (period === "current") {
    for (const product of products) {
      if (product.source === "cukcuk" && (!branchId || product.branch_id === branchId) &&
        validRate(product.tax_rate) === CURRENT_RECEIPT_VAT_RATE)
        rates.set(product.id, CURRENT_RECEIPT_VAT_RATE);
    }
    for (const { productId, additionId } of options) {
      const rate = rates.get(productId);
      if (rate !== undefined) optionRates.set(receiptOptionVatKey(productId, additionId), rate);
    }
    return result;
  }

  const candidates = products.filter(product => product.source === "cukcuk" && product.pos_item_id && product.branch_id &&
    (!branchId || branchId === product.branch_id));
  if (!candidates.length) return result;
  const productById = new Map(candidates.map(product => [product.id, product]));
  const localDay = new Date(Date.parse(refDate) + 7 * 3600000).toISOString().slice(0, 10);
  const { data: observations, count: observationCount, error } = await db.from("pos_product_vat_evidence")
    .select("product_id,receipt_ref_id,observed_at,rates", { count: "exact" })
    .in("product_id", [...productById.keys()])
    .gte("observed_at", `${localDay}T00:00:00+07:00`).lte("observed_at", refDate).limit(MAX_OBSERVATIONS);
  if (error) throw error;
  // A REST row cap may be lower than the requested limit. An exact count is
  // needed before accepting agreement across the returned historical evidence.
  if (!observations?.length || observationCount !== observations.length || observationCount > MAX_OBSERVATIONS) return result;

  const receiptRefs = [...new Set(observations.map(row => row.receipt_ref_id))];
  const { data: receipts, count: receiptCount, error: receiptError } = await db.from("pos_sales_receipts")
    .select("id,ref_id,ref_date,branch_id,is_modified,raw_json", { count: "exact" })
    .eq("source", "cukcuk").eq("payment_status", 3).eq("is_canceled", false).in("ref_id", receiptRefs);
  if (receiptError) throw receiptError;
  if (!receipts?.length || receiptCount !== receipts.length) return result;
  const receiptsByRef = new Map(receipts.map(row => [row.ref_id, row]));
  if (receiptsByRef.size !== receipts.length) return result;
  const nativeDetails = new Map<string, Record<string, unknown> | null>();
  const lineKey = (receipt: string, line: string) => JSON.stringify([receipt, line]);
  for (const receipt of receipts) {
    const raw = receipt.raw_json;
    const details = [raw?.SAInvoiceDetails, raw?.saInvoiceDetails, raw?.Details, raw?.details,
      raw?.InvoiceDetails, raw?.invoiceDetails].find(Array.isArray) ?? [];
    for (const detail of details) {
      const id = detailId(detail);
      if (typeof id !== "string") continue;
      const key = lineKey(receipt.ref_id, id);
      nativeDetails.set(key, nativeDetails.has(key) ? null : detail);
    }
  }
  const { data: parents, count: parentCount, error: parentError } = await db.from("pos_sales_receipt_lines")
    .select("receipt_id,receipt_ref_id,ref_detail_id,ref_date,item_id,item_code,quantity,final_amount,tax_rate,is_excluded,is_canceled,payment_status,ref_detail_type,parent_ref_detail_id,is_option,raw_json", { count: "exact" })
    .eq("source", "cukcuk").in("receipt_ref_id", receiptRefs)
    .in("item_id", [...new Set(candidates.map(product => product.pos_item_id))]).limit(MAX_NATIVE_LINES);
  if (parentError) throw parentError;
  if (!parents?.length || parentCount !== parents.length || parentCount > MAX_NATIVE_LINES) return result;

  const conflicts = new Set<number>();
  const parentProducts = new Map<string, { productId: number; receiptId: number; time: string }>();
  for (const observation of observations) {
    const product = productById.get(observation.product_id);
    const receipt = receiptsByRef.get(observation.receipt_ref_id);
    const time = timestampKey(observation.observed_at);
    const rate = Array.isArray(observation.rates) && observation.rates.length === 1 ? validRate(observation.rates[0]) : null;
    const matching = parents.filter(line => line.receipt_ref_id === observation.receipt_ref_id && line.item_id === product?.pos_item_id &&
      line.is_option === false && line.parent_ref_detail_id == null);
    const previous = rates.get(observation.product_id);
    if (!product || !receipt || receipt.is_modified === true || receipt.branch_id !== product.branch_id ||
      !time || timestampKey(receipt.ref_date) !== time || rate === null || (previous !== undefined && previous !== rate) ||
      !matching.length || new Set(matching.map(line => line.ref_detail_id)).size !== matching.length ||
      matching.some(line => {
        const original = nativeDetails.get(lineKey(line.receipt_ref_id, line.ref_detail_id)) ?? null;
        return line.receipt_id !== receipt.id || timestampKey(line.ref_date) !== time ||
          line.is_excluded === true || line.is_canceled !== false || line.payment_status !== 3 ||
          line.ref_detail_type !== 1 || !(Number(line.quantity) > 0 && Number(line.final_amount) > 0) ||
          !line.ref_detail_id || detailId(line.raw_json) !== line.ref_detail_id ||
          sourceItemId(line.raw_json) !== product.pos_item_id || sourceItemId(original) !== product.pos_item_id ||
          (line.item_code != null && line.item_code !== product.item_code) ||
          validRate(line.tax_rate) !== rate || rawRate(line.raw_json) !== rate || rawRate(original) !== rate;
      })) {
      conflicts.add(observation.product_id);
      continue;
    }
    rates.set(product.id, rate);
    for (const line of matching)
      parentProducts.set(lineKey(line.receipt_ref_id, line.ref_detail_id), { productId: product.id, receiptId: receipt.id, time });
  }
  for (const id of conflicts) rates.delete(id);
  const requested = new Set(options.filter(option => rates.has(option.productId))
    .map(option => receiptOptionVatKey(option.productId, option.additionId)));
  if (!requested.size || !parentProducts.size) return result;

  const { data: additions, count: additionCount, error: additionError } = await db.from("pos_sales_receipt_lines")
    .select("receipt_id,receipt_ref_id,ref_detail_id,parent_ref_detail_id,ref_date,tax_rate,is_excluded,is_canceled,payment_status,ref_detail_type,raw_json", { count: "exact" })
    .eq("source", "cukcuk").eq("is_option", true).in("receipt_ref_id", receiptRefs).limit(MAX_NATIVE_LINES);
  if (additionError) throw additionError;
  if (!additions?.length || additionCount !== additions.length || additionCount > MAX_NATIVE_LINES) return result;
  const optionConflicts = new Set<string>();
  const optionLines = new Set<string>();
  for (const addition of additions) {
    const parent = parentProducts.get(lineKey(addition.receipt_ref_id, addition.parent_ref_detail_id));
    const raw = addition.raw_json;
    const additionId = sourceAdditionId(raw);
    if (!parent || (typeof additionId !== "string" && typeof additionId !== "number")) continue;
    const key = receiptOptionVatKey(parent.productId, String(additionId));
    if (!requested.has(key)) continue;
    const rate = validRate(addition.tax_rate);
    const previous = optionRates.get(key);
    const identity = lineKey(addition.receipt_ref_id, addition.ref_detail_id);
    const original = nativeDetails.get(identity) ?? null;
    if (addition.receipt_id !== parent.receiptId || timestampKey(addition.ref_date) !== parent.time ||
      addition.is_excluded === true || addition.is_canceled !== false || addition.payment_status !== 3 ||
      !addition.ref_detail_id || detailId(raw) !== addition.ref_detail_id || optionLines.has(identity) ||
      sourceParentId(raw) !== addition.parent_ref_detail_id || sourceParentId(original) !== addition.parent_ref_detail_id ||
      String(sourceAdditionId(original)) !== String(additionId) ||
      rate === null || rate !== rawRate(raw) || rate !== rawRate(original) ||
      (previous !== undefined && previous !== rate)) optionConflicts.add(key);
    else optionRates.set(key, rate);
    optionLines.add(identity);
  }
  for (const key of optionConflicts) optionRates.delete(key);
  return result;
}
