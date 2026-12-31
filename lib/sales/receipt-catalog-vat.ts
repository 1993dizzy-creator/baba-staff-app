import { receiptTaxPeriod } from "./custom-receipt-line.ts";
import type { supabaseServer } from "@/lib/supabase/server";

type Database = Pick<typeof supabaseServer, "from">;
type Product = { id: number; tax_rate: number | string | null; pos_item_id?: string | null; source?: string | null };
export type ReceiptVatOption = { productId: number; additionId: string };
export const receiptOptionVatKey = (productId: number, additionId: string) => `${productId}:${additionId}`;

export const HISTORICAL_VAT_REQUIRED = "historical_vat_required";
export const HISTORICAL_VAT_MESSAGE = "The original POS VAT for this item and sale time could not be verified.";
export const CATALOG_VAT_REQUIRED = "catalog_vat_required";
export const CATALOG_VAT_MESSAGE = "The current POS catalog VAT for this item could not be verified.";

function validRate(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const rate = Number(value);
  return Number.isFinite(rate) && rate >= 0 && rate <= 100 ? rate : null;
}

/** Use only known native POS VAT evidence from the sale's ICT calendar day, up to its timestamp. */
export async function loadReceiptCatalogVat(db: Database, products: readonly Product[], refDate: unknown, options: readonly ReceiptVatOption[] = []) {
  const rates = new Map<number, number>();
  const optionRates = new Map<string, number>();
  const result = { rates, optionRates };
  const period = receiptTaxPeriod(refDate);
  if (!period || !products.length || typeof refDate !== "string") return result;
  if (period === "current") {
    for (const product of products) {
      const rate = product.source === "receipt_history" ? null : validRate(product.tax_rate);
      if (rate !== null) rates.set(product.id, rate);
    }
    for (const { productId, additionId } of options) {
      const rate = rates.get(productId);
      if (rate !== undefined) optionRates.set(receiptOptionVatKey(productId, additionId), rate);
    }
    return result;
  }

  const saleTime = Date.parse(refDate);
  const localDay = new Date(saleTime + 7 * 3600000).toISOString().slice(0, 10);
  const { data: observations, error } = await db.from("pos_product_vat_evidence")
    .select("product_id,receipt_ref_id,observed_at,rates")
    .in("product_id", [...new Set(products.map(product => product.id))])
    .gte("observed_at", `${localDay}T00:00:00+07:00`)
    .lte("observed_at", refDate).limit(501);
  if (error) throw error;
  if (!observations?.length || observations.length > 500) return result;

  // An ingested observation can outlive a native receipt's cancellation or APP edit.
  const { data: receipts, error: receiptError } = await db.from("pos_sales_receipts")
    .select("ref_id,ref_date,is_modified")
    .eq("source", "cukcuk").eq("payment_status", 3).eq("is_canceled", false)
    .in("ref_id", [...new Set(observations.map(row => row.receipt_ref_id))]);
  if (receiptError) throw receiptError;
  const originalTimes = new Map((receipts || []).filter(row => row.is_modified !== true && row.ref_date)
    .map(row => [row.ref_id, Date.parse(row.ref_date)]));
  const conflicts = new Set<number>();
  const productsByReceipt = new Map<string, Set<number>>();
  for (const row of observations) {
    if (originalTimes.get(row.receipt_ref_id) !== Date.parse(row.observed_at)) continue;
    const rate = Array.isArray(row.rates) && row.rates.length === 1 ? validRate(row.rates[0]) : null;
    const previous = rates.get(row.product_id);
    if (rate === null || (previous !== undefined && previous !== rate)) conflicts.add(row.product_id);
    else {
      rates.set(row.product_id, rate);
      const ids = productsByReceipt.get(row.receipt_ref_id) ?? new Set<number>();
      ids.add(row.product_id);
      productsByReceipt.set(row.receipt_ref_id, ids);
    }
  }
  for (const id of conflicts) rates.delete(id);
  // Native add-ons can carry a different VAT rate from their parent. Historical
  // add-on evidence must match both the stable parent identity and the addition ID.
  const requested = new Set(options.filter(option => rates.has(option.productId))
    .map(option => receiptOptionVatKey(option.productId, option.additionId)));
  const wantedParents = new Map(products.filter(product => rates.has(product.id) && product.pos_item_id)
    .map(product => [product.pos_item_id as string, product.id]));
  if (!requested.size || !wantedParents.size || !productsByReceipt.size) return result;
  const { data: parents, error: parentError } = await db.from("pos_sales_receipt_lines")
    .select("receipt_ref_id,ref_detail_id,item_id,is_excluded")
    .eq("source", "cukcuk").eq("ref_detail_type", 1).eq("is_option", false).eq("is_canceled", false)
    .in("receipt_ref_id", [...productsByReceipt.keys()]).in("item_id", [...wantedParents.keys()])
    .limit(501);
  if (parentError) throw parentError;
  if (!parents?.length || parents.length > 500) return result;
  const parentProducts = new Map<string, number>();
  const refs = new Set<string>();
  const lineKey = (receipt: string, line: string) => JSON.stringify([receipt, line]);
  for (const parent of parents) {
    const productId = wantedParents.get(parent.item_id);
    if (!parent.ref_detail_id || parent.is_excluded === true || productId === undefined ||
      !productsByReceipt.get(parent.receipt_ref_id)?.has(productId)) continue;
    parentProducts.set(lineKey(parent.receipt_ref_id, parent.ref_detail_id), productId);
    refs.add(parent.ref_detail_id);
  }
  if (!refs.size) return result;
  const { data: additions, error: additionError } = await db.from("pos_sales_receipt_lines")
    .select("receipt_ref_id,parent_ref_detail_id,tax_rate,is_excluded,raw_json")
    .eq("source", "cukcuk").eq("is_canceled", false).eq("is_option", true)
    .in("receipt_ref_id", [...productsByReceipt.keys()]).in("parent_ref_detail_id", [...refs]).limit(501);
  if (additionError) throw additionError;
  if (!additions?.length || additions.length > 500) return result;
  const optionConflicts = new Set<string>();
  for (const addition of additions) {
    if (addition.is_excluded === true) continue;
    const parentProduct = parentProducts.get(lineKey(addition.receipt_ref_id, addition.parent_ref_detail_id));
    const raw = addition.raw_json;
    const additionId = raw?.InventoryItemAdditionID ?? raw?.InventoryItemAdditionId;
    if (parentProduct === undefined || (typeof additionId !== "string" && typeof additionId !== "number")) continue;
    const key = receiptOptionVatKey(parentProduct, String(additionId));
    if (!requested.has(key)) continue;
    const rate = validRate(addition.tax_rate);
    const originalRate = validRate(raw?.TaxRate ?? raw?.taxRate);
    const previous = optionRates.get(key);
    if (rate === null || rate !== originalRate || (previous !== undefined && previous !== rate)) optionConflicts.add(key);
    else optionRates.set(key, rate);
  }
  for (const key of optionConflicts) optionRates.delete(key);
  return result;
}
