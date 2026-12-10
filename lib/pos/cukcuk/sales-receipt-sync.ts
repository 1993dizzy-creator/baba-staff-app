import { supabaseServer } from "@/lib/supabase/server";
import { observeProductVat } from "@/lib/pos/cukcuk/product-vat-observation";
import { hasInventoryAffectingSalesLineChanged } from "@/lib/pos/cukcuk/sales-receipt-inventory-change";
import { stripVolatilePosSyncFields } from "@/lib/pos/cukcuk/sales-receipt-sync-compare";
import { getPaymentSnapshotFromInvoicePayload } from "@/lib/pos/cukcuk/payment-snapshot";
import { CUSTOM_LINE_OPTION_KEYS, isCustomReceiptLine } from "@/lib/sales/custom-receipt-line";
export { getPaymentSnapshotFromInvoicePayload } from "@/lib/pos/cukcuk/payment-snapshot";

export const CUKCUK_BASE_URL =
  process.env.CUKCUK_BASE_URL || "https://graphapi.cukcuk.vn";

export const SOURCE = "cukcuk";

export type JsonObject = Record<string, unknown>;

export type CukcukInvoice = JsonObject;
export type CukcukInvoiceDetail = JsonObject;

export type ReceiptRow = {
  id?: number;
  source: string;
  branch_id: string | null;
  branch_code: string | null;
  branch_name: string | null;
  ref_id: string;
  ref_no: string | null;
  business_date: string;
  ref_date: string | null;
  payment_status: number | null;
  is_canceled: boolean;
  total_amount: number;
  discount_amount: number;
  vat_amount: number;
  final_amount: number;
  receive_amount: number;
  return_amount: number;
  customer_name: string | null;
  table_name: string | null;
  raw_json: CukcukInvoice;
  synced_at: string;
  updated_at: string;
};

export type LineRow = {
  id?: number;
  source: string;
  receipt_id: number | null;
  receipt_ref_id: string;
  ref_detail_id: string | null;
  parent_ref_detail_id: string | null;
  business_date: string;
  ref_date: string | null;
  sort_order: number;
  item_id: string | null;
  item_code: string | null;
  item_name: string | null;
  unit_id: string | null;
  unit_name: string | null;
  quantity: number;
  unit_price: number;
  amount: number;
  discount_amount: number;
  final_amount: number;
  tax_rate: number | null;
  tax_amount: number;
  pre_tax_amount: number;
  tax_reduction_amount: number;
  ref_detail_type: number | null;
  inventory_item_type: number | null;
  is_option: boolean;
  payment_status: number | null;
  is_canceled: boolean;
  raw_json: CukcukInvoiceDetail;
  synced_at: string;
  updated_at: string;
};

export type ExistingReceiptRow = ReceiptRow & {
  id: number;
  is_modified?: boolean | null;
};

export type ExistingLineRow = LineRow & {
  id: number;
  is_excluded: boolean | null;
};

export type ExistingLineLookup = {
  rows: ExistingLineRow[];
  byRefDetailKey: Map<string, ExistingLineRow>;
  byFallbackKey: Map<string, ExistingLineRow[]>;
};

type StaleLineRow = Pick<ExistingLineRow,
  "id" | "receipt_ref_id" | "ref_detail_id" | "parent_ref_detail_id" | "sort_order" |
  "item_id" | "item_code" | "item_name" | "quantity" | "unit_price" | "final_amount" |
  "is_option" | "is_excluded" | "ref_detail_type" | "inventory_item_type"
> & Partial<Record<`option_evidence_${number}`, unknown>>;

const staleOptionEvidence = CUSTOM_LINE_OPTION_KEYS.map((key, index) => `option_evidence_${index}:raw_json->${key}`);
const STALE_LINE_COLUMNS = [
  "id, receipt_ref_id, ref_detail_id, parent_ref_detail_id, sort_order, item_id, item_code, item_name, quantity, unit_price, final_amount, is_option, is_excluded, ref_detail_type, inventory_item_type",
  ...staleOptionEvidence,
].join(", ");

function isCustomStaleLine(line: StaleLineRow) {
  if (line.ref_detail_type !== 3 || line.inventory_item_type !== 9) return false;
  const raw_json = Object.fromEntries(CUSTOM_LINE_OPTION_KEYS.map((key, index) => [key, line[`option_evidence_${index}`]]));
  return isCustomReceiptLine({ ...line, raw_json });
}
const SYNC_READ_PAGE_SIZE = 500;

// A receipt can move business dates: its previous lines must still be found.
async function readSyncRows<T extends { id: number }>(
  table: string, columns: string, filterColumn: string, filterValues: (string | number)[],
  source?: string
): Promise<T[]> {
  const rows: T[] = [];
  const values = [...new Set(filterValues)];
  // Bound IN URLs independently of the number of lines per receipt.
  for (let offset = 0; offset < values.length; offset += 100) {
    const batch = values.slice(offset, offset + 100);
    let afterId: number | undefined;
    for (;;) {
      let query = supabaseServer.from(table).select(columns).in(filterColumn, batch)
        .order("id", { ascending: true }).limit(SYNC_READ_PAGE_SIZE);
      if (source) query = query.eq("source", source);
      if (afterId !== undefined) query = query.gt("id", afterId);
      const { data, error } = await query.returns<T[]>();
      if (error) throw new Error(`Failed to fetch ${table}: ${error.message}`);
      const page = (data || []) as T[];
      rows.push(...page);
      if (page.length < SYNC_READ_PAGE_SIZE) break;
      afterId = Number(page[page.length - 1].id);
    }
  }
  return rows;
}

export type PaymentRow = {
  id?: number;
  source: string;
  receipt_id: number | null;
  receipt_ref_id: string;
  business_date: string;
  ref_date: string | null;
  payment_type: number | null;
  payment_name: string | null;
  card_id: string | null;
  card_name: string | null;
  amount: number;
  raw_json: JsonObject;
  synced_at: string;
  updated_at: string;
};

export function getString(record: JsonObject | null | undefined, keys: string[]) {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }

  return null;
}

export function getNumber(record: JsonObject | null | undefined, keys: string[]) {
  for (const key of keys) {
    const value = record?.[key];

    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }

    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }

  return null;
}

export function getInvoiceRefId(invoice: CukcukInvoice) {
  return getString(invoice, ["RefId", "RefID", "refId", "refID"]) || "";
}

export function getInvoiceRefNo(invoice: CukcukInvoice) {
  return getString(invoice, ["RefNo", "refNo"]);
}

export function getInvoiceDate(invoice: CukcukInvoice) {
  return getString(invoice, ["RefDate", "PostedDate", "refDate", "postedDate"]);
}

export function getPaymentStatus(invoice: CukcukInvoice) {
  return getNumber(invoice, ["PaymentStatus", "paymentStatus"]);
}

export function isCanceledPaymentStatus(paymentStatus: number | null) {
  return paymentStatus === 4 || paymentStatus === 5;
}

export function getDetailsFromInvoicePayload(payload: JsonObject): CukcukInvoiceDetail[] {
  const candidates = [
    payload.SAInvoiceDetails,
    payload.saInvoiceDetails,
    payload.Details,
    payload.details,
    payload.InvoiceDetails,
    payload.invoiceDetails,
  ];

  const found = candidates.find((item) => Array.isArray(item));

  return Array.isArray(found) ? (found as CukcukInvoiceDetail[]) : [];
}

export function getRefDetailId(detail: CukcukInvoiceDetail) {
  return getString(detail, ["RefDetailID", "RefDetailId", "refDetailID", "refDetailId"]);
}

export function getParentRefDetailId(detail: CukcukInvoiceDetail) {
  return getString(detail, ["ParentID", "ParentId", "parentID", "parentId"]);
}

export function getRefDetailType(detail: CukcukInvoiceDetail) {
  return getNumber(detail, ["RefDetailType", "refDetailType"]);
}

export function getPaymentsFromInvoicePayload(payload: JsonObject): JsonObject[] {
  return getPaymentSnapshotFromInvoicePayload(payload).payments;
}

export function isCashPayment(payment: JsonObject) {
  const paymentType = getNumber(payment, ["PaymentType", "paymentType"]);
  const paymentName = (
    getString(payment, ["PaymentName", "paymentName"]) || ""
  ).toLowerCase();

  return (
    paymentType === 1 ||
    paymentName.includes("tiền mặt") ||
    paymentName.includes("tien mat") ||
    paymentName.includes("cash")
  );
}

export function getPaymentAmount(payment: JsonObject) {
  return getNumber(payment, ["Amount", "amount"]) ?? 0;
}

export function getLineFinalAmount(detail: CukcukInvoiceDetail) {
  const amount = getNumber(detail, ["Amount", "amount"]) ?? 0;
  const discountAmount =
    getNumber(detail, ["DiscountAmount", "PromotionAmount", "discountAmount"]) ??
    0;

  return getNumber(detail, ["FinalAmount", "finalAmount"]) ?? amount - discountAmount;
}

export function getLineSalesAmount(payload: JsonObject) {
  const details = getDetailsFromInvoicePayload(payload);

  if (details.length === 0) return null;

  return details.reduce((sum, detail) => sum + getLineFinalAmount(detail), 0);
}

export function buildCukcukHeaders(accessToken: string, companyCode: string) {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${accessToken}`,
    CompanyCode: companyCode,
  };
}

export async function fetchSaInvoiceDetail(params: {
  accessToken: string;
  companyCode: string;
  refId: string;
}) {
  const response = await fetch(
    `${CUKCUK_BASE_URL}/api/v1/sainvoices/${encodeURIComponent(params.refId)}`,
    {
      method: "GET",
      headers: buildCukcukHeaders(params.accessToken, params.companyCode),
      cache: "no-store",
    }
  );

  const json = (await response.json()) as JsonObject;

  if (!response.ok || json.Success === false) {
    throw new Error(
      `sainvoices/${params.refId} failed: ${JSON.stringify(json).slice(0, 500)}`
    );
  }

  const data = json.Data;
  return data && typeof data === "object" ? (data as JsonObject) : json;
}

export const SAINVOICES_PAGING_WITH_DETAIL_ENDPOINT = "/api/v1/sainvoices/paging-with-detail";

// Thrown for any incomplete or inconsistent paging-with-detail collection. The
// sync route's catch marks the run failed, so a partial read never completes a day.
export class PagingWithDetailError extends Error {
  readonly code: string;
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "PagingWithDetailError";
    this.code = code;
  }
}

// FromDate/ToDate in the "+07:00" form verified by the 2026-11-05 read-only probe.
export function toCukcukLocalDateTime(value: string) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new PagingWithDetailError("paging_with_detail_invalid_window");
  return `${new Date(time + 7 * 3600_000).toISOString().slice(0, 19)}+07:00`;
}

// One call returns receipts with SAInvoiceDetails/SAInvoicePayments, replacing the
// list + per-receipt detail reads. Collects every page implied by Total and rejects
// a changed Total, short/long pages, missing or duplicate RefIds and missing lines.
export async function fetchSaInvoicesPagingWithDetail(params: {
  accessToken: string;
  companyCode: string;
  branchId: string;
  fromDate: string;
  toDate: string;
  limit: number;
  maxPages?: number;
  retryDelayMs?: number;
}) {
  const { limit } = params;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new PagingWithDetailError("paging_with_detail_invalid_limit");
  const fromDate = toCukcukLocalDateTime(params.fromDate);
  const toDate = toCukcukLocalDateTime(params.toDate);
  if (Date.parse(fromDate) >= Date.parse(toDate)) throw new PagingWithDetailError("paging_with_detail_invalid_window");
  const maxPages = params.maxPages ?? 200;
  const retryDelayMs = params.retryDelayMs ?? 1500;
  const invoices: CukcukInvoice[] = [];
  const seen = new Set<string>();
  let total: number | null = null;
  let pages = 0;

  for (let page = 1; ; page++) {
    if (page > maxPages) throw new PagingWithDetailError("paging_with_detail_page_bound");
    let response: Response | null = null;
    let json: JsonObject | null = null;
    // Code/ErrorType 102 is CUKCUK's documented concurrent-request rejection: back off serially, bounded.
    for (let attempt = 1; attempt <= 3; attempt++) {
      response = await fetch(`${CUKCUK_BASE_URL}${SAINVOICES_PAGING_WITH_DETAIL_ENDPOINT}`, {
        method: "POST",
        headers: buildCukcukHeaders(params.accessToken, params.companyCode),
        body: JSON.stringify({ Page: page, Limit: limit, BranchId: params.branchId, FromDate: fromDate, ToDate: toDate }),
        cache: "no-store",
      });
      json = (await response.json().catch(() => null)) as JsonObject | null;
      if (json?.Code !== 102 && json?.ErrorType !== 102) break;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    }
    if (!response?.ok || !json || json.Success !== true || !Array.isArray(json.Data)) {
      throw new PagingWithDetailError("paging_with_detail_failed",
        `page ${page} HTTP ${response?.status ?? "none"} Code ${String(json?.Code ?? "none")} ErrorType ${String(json?.ErrorType ?? "none")}`);
    }
    const pageTotal = json.Total;
    if (typeof pageTotal !== "number" || !Number.isSafeInteger(pageTotal) || pageTotal < 0) {
      throw new PagingWithDetailError("paging_with_detail_total_missing");
    }
    if (total === null) total = pageTotal;
    else if (pageTotal !== total) throw new PagingWithDetailError("paging_with_detail_total_changed");
    const expected = Math.min(limit, Math.max(0, total - (page - 1) * limit));
    if (json.Data.length !== expected) {
      throw new PagingWithDetailError("paging_with_detail_page_count_mismatch", `page ${page} expected ${expected} got ${json.Data.length}`);
    }
    pages++;
    for (const invoice of json.Data as unknown[]) {
      if (!invoice || typeof invoice !== "object" || Array.isArray(invoice)) throw new PagingWithDetailError("paging_with_detail_invalid_invoice");
      const key = getInvoiceRefId(invoice as CukcukInvoice).trim().toLowerCase();
      if (!key || seen.has(key)) throw new PagingWithDetailError("paging_with_detail_duplicate_or_missing_ref_id");
      seen.add(key);
      const hasLines = ["SAInvoiceDetails", "saInvoiceDetails", "Details", "details", "InvoiceDetails", "invoiceDetails"]
        .some((field) => Array.isArray((invoice as JsonObject)[field]));
      if (!hasLines) throw new PagingWithDetailError("paging_with_detail_lines_missing");
      invoices.push(invoice as CukcukInvoice);
    }
    if (invoices.length >= total) break;
  }
  if (invoices.length !== total) throw new PagingWithDetailError("paging_with_detail_count_mismatch");
  return { invoices, total, pages };
}

export function buildReceiptRow(params: {
  invoice: CukcukInvoice;
  detailPayload: JsonObject;
  businessDate: string;
  syncedAt: string;
}): ReceiptRow {
  const invoice = params.invoice;
  const detailPayload = params.detailPayload;
  const paymentStatus =
    getPaymentStatus(detailPayload) ?? getPaymentStatus(invoice);

  const discountAmount =
    getNumber(detailPayload, ["DiscountAmount", "SaleAmount", "PromotionAmount"]) ??
    getNumber(invoice, ["DiscountAmount", "SaleAmount", "PromotionAmount"]) ??
    0;
  const vatAmount =
    getNumber(detailPayload, ["VATAmount", "VatAmount", "TaxAmount"]) ??
    getNumber(invoice, ["VATAmount", "VatAmount", "TaxAmount"]) ??
    0;
  const finalAmount =
    getNumber(detailPayload, ["FinalAmount", "TotalAmount", "SaleAmount", "Amount"]) ??
    getNumber(invoice, ["FinalAmount", "TotalAmount", "SaleAmount", "Amount"]) ??
    0;
  const lineSalesAmount = getLineSalesAmount(detailPayload);
  const rawAmount =
    getNumber(detailPayload, ["Amount", "amount"]) ??
    getNumber(invoice, ["Amount", "amount"]);
  const totalAmount =
    lineSalesAmount ??
    rawAmount ??
    Math.max(0, finalAmount - vatAmount);
  const rawReceiveAmount =
    getNumber(detailPayload, [
      "ReceiveAmount",
      "ReceivedAmount",
      "CustomerPaidAmount",
      "TotalReceiveAmount",
      "CashReceivedAmount",
      "receiveAmount",
      "receivedAmount",
      "customerPaidAmount",
      "totalReceiveAmount",
      "cashReceivedAmount",
    ]) ??
    getNumber(invoice, [
      "ReceiveAmount",
      "ReceivedAmount",
      "CustomerPaidAmount",
      "TotalReceiveAmount",
      "CashReceivedAmount",
      "receiveAmount",
      "receivedAmount",
      "customerPaidAmount",
      "totalReceiveAmount",
      "cashReceivedAmount",
    ]) ??
    0;
  const returnAmount =
    getNumber(detailPayload, ["ReturnAmount", "ChangeAmount", "returnAmount", "changeAmount"]) ??
    getNumber(invoice, ["ReturnAmount", "ChangeAmount", "returnAmount", "changeAmount"]) ??
    0;
  const payments = getPaymentsFromInvoicePayload(detailPayload);
  const paymentAmount = payments.reduce(
    (sum, payment) => sum + getPaymentAmount(payment),
    0
  );
  const hasCashPayment = payments.some(isCashPayment);
  // CUKCUK 원본에 실제 받은금액이 없어 현금 결제만 결제액 + 거스름돈으로 보정한다.
  const receiveAmount =
    rawReceiveAmount > 0
      ? rawReceiveAmount
      : hasCashPayment && returnAmount > 0
        ? paymentAmount + returnAmount
        : rawReceiveAmount;

  return {
    source: SOURCE,
    branch_id:
      getString(detailPayload, ["BranchId", "BranchID", "branchId"]) ??
      getString(invoice, ["BranchId", "BranchID", "branchId"]),
    branch_code:
      getString(detailPayload, ["BranchCode", "branchCode"]) ??
      getString(invoice, ["BranchCode", "branchCode"]),
    branch_name:
      getString(detailPayload, ["BranchName", "branchName"]) ??
      getString(invoice, ["BranchName", "branchName"]),
    ref_id: getInvoiceRefId(invoice),
    ref_no: getInvoiceRefNo(detailPayload) ?? getInvoiceRefNo(invoice),
    business_date: params.businessDate,
    ref_date: getInvoiceDate(detailPayload) ?? getInvoiceDate(invoice),
    payment_status: paymentStatus,
    is_canceled: isCanceledPaymentStatus(paymentStatus),
    total_amount: totalAmount,
    discount_amount: discountAmount,
    vat_amount: vatAmount,
    final_amount: finalAmount,
    receive_amount: receiveAmount,
    return_amount: returnAmount,
    customer_name:
      getString(detailPayload, ["CustomerName", "customerName"]) ??
      getString(invoice, ["CustomerName", "customerName"]),
    table_name:
      getString(detailPayload, ["TableName", "tableName"]) ??
      getString(invoice, ["TableName", "tableName"]),
    raw_json: detailPayload,
    synced_at: params.syncedAt,
    updated_at: params.syncedAt,
  };
}

export function buildLineRow(params: {
  receiptId: number | null;
  receiptRefId: string;
  detail: CukcukInvoiceDetail;
  businessDate: string;
  refDate: string | null;
  paymentStatus: number | null;
  isCanceled: boolean;
  sortOrder: number;
  syncedAt: string;
}): LineRow {
  const detail = params.detail;
  const amount = getNumber(detail, ["Amount", "amount"]) ?? 0;
  const discountAmount =
    getNumber(detail, ["DiscountAmount", "PromotionAmount", "discountAmount"]) ??
    0;
  const finalAmount = getLineFinalAmount(detail);
  const taxRate = getNumber(detail, ["TaxRate", "taxRate"]);
  const taxAmount = getNumber(detail, ["TaxAmount", "taxAmount"]) ?? 0;
  const preTaxAmount = getNumber(detail, ["PreTaxAmount", "preTaxAmount"]) ?? amount;
  const taxReductionAmount =
    getNumber(detail, ["TaxReductionAmount", "taxReductionAmount"]) ?? 0;
  const refDetailType = getRefDetailType(detail);

  return {
    source: SOURCE,
    receipt_id: params.receiptId,
    receipt_ref_id: params.receiptRefId,
    ref_detail_id: getRefDetailId(detail),
    parent_ref_detail_id: getParentRefDetailId(detail),
    business_date: params.businessDate,
    ref_date: params.refDate,
    sort_order: params.sortOrder,
    item_id: getString(detail, ["ItemID", "ItemId", "itemID", "itemId"]),
    item_code: getString(detail, ["ItemCode", "itemCode"]),
    item_name: getString(detail, ["ItemName", "itemName"]),
    unit_id: getString(detail, ["UnitID", "UnitId", "unitID", "unitId"]),
    unit_name: getString(detail, ["UnitName", "unitName"]),
    quantity: getNumber(detail, ["Quantity", "quantity"]) ?? 0,
    unit_price: getNumber(detail, ["UnitPrice", "Price", "unitPrice", "price"]) ?? 0,
    amount,
    discount_amount: discountAmount,
    final_amount: finalAmount,
    tax_rate: taxRate,
    tax_amount: taxAmount,
    pre_tax_amount: preTaxAmount,
    tax_reduction_amount: taxReductionAmount,
    ref_detail_type: refDetailType,
    inventory_item_type: getNumber(detail, [
      "InventoryItemType",
      "inventoryItemType",
    ]),
    is_option: refDetailType === 2 || Boolean(getParentRefDetailId(detail)),
    payment_status: params.paymentStatus,
    is_canceled: params.isCanceled,
    raw_json: detail,
    synced_at: params.syncedAt,
    updated_at: params.syncedAt,
  };
}

export function buildPaymentRow(params: {
  receiptId: number | null;
  receiptRefId: string;
  businessDate: string;
  refDate: string | null;
  payment: JsonObject;
  syncedAt: string;
}): PaymentRow {
  const payment = params.payment;

  return {
    source: SOURCE,
    receipt_id: params.receiptId,
    receipt_ref_id: params.receiptRefId,
    business_date: params.businessDate,
    ref_date: params.refDate,
    payment_type: getNumber(payment, ["PaymentType", "paymentType"]),
    payment_name: getString(payment, ["PaymentName", "paymentName"]),
    card_id: getString(payment, ["CardID", "CardId", "cardID", "cardId"]),
    card_name: getString(payment, ["CardName", "cardName"]),
    amount: getNumber(payment, ["Amount", "amount"]) ?? 0,
    raw_json: payment,
    synced_at: params.syncedAt,
    updated_at: params.syncedAt,
  };
}

function normalizeForCompare(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeForCompare);
  }

  if (value && typeof value === "object") {
    return Object.keys(value as JsonObject)
      .sort()
      .reduce<JsonObject>((acc, key) => {
        acc[key] = normalizeForCompare((value as JsonObject)[key]);
        return acc;
      }, {});
  }

  return value;
}

function getComparableTime(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return null;
  if (!/^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/.test(value.trim())) return null;

  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

function isEqualValue(left: unknown, right: unknown) {
  const leftTime = getComparableTime(left);
  const rightTime = getComparableTime(right);

  if (leftTime !== null && rightTime !== null) {
    return leftTime === rightTime;
  }

  if (
    (typeof left === "number" || typeof right === "number") &&
    (typeof left === "number" || typeof left === "string") &&
    (typeof right === "number" || typeof right === "string")
  ) {
    const leftNumber = Number(left);
    const rightNumber = Number(right);

    if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) {
      return leftNumber === rightNumber;
    }
  }

  return JSON.stringify(normalizeForCompare(left)) === JSON.stringify(normalizeForCompare(right));
}

// paging-with-detail returns the same receipt in a differently shaped raw object.
// With this option a raw_json-only difference is not an update: every stored
// field must still match, so real amount/item/quantity/status changes still save.
export type SyncSaveOptions = { ignoreRawJsonOnlyChanges?: boolean };

type RetainedPaymentHeader = {
  receiptId: number;
  updatedAt: string;
  observedAt: string;
  finalAmount: number;
};

function hasReceiptChanged(existing: ExistingReceiptRow, next: ReceiptRow, options: SyncSaveOptions = {}) {
  const compareKeys: (keyof ReceiptRow)[] = [
    "source",
    "branch_id",
    "branch_code",
    "branch_name",
    "ref_id",
    "ref_no",
    "business_date",
    "ref_date",
    "payment_status",
    "is_canceled",
    "total_amount",
    "discount_amount",
    "vat_amount",
    "final_amount",
    "receive_amount",
    "return_amount",
    "customer_name",
    "table_name",
    "raw_json",
  ];

  return compareKeys.some((key) => {
    if (key === "raw_json") {
      if (options.ignoreRawJsonOnlyChanges) return false;
      return !isEqualValue(
        stripVolatilePosSyncFields(existing[key]),
        stripVolatilePosSyncFields(next[key])
      );
    }
    return !isEqualValue(existing[key], next[key]);
  });
}

function hasLineChanged(existing: ExistingLineRow, next: LineRow, options: SyncSaveOptions = {}) {
  const compareKeys: (keyof LineRow)[] = [
    "source",
    "receipt_id",
    "receipt_ref_id",
    "ref_detail_id",
    "parent_ref_detail_id",
    "business_date",
    "ref_date",
    "sort_order",
    "item_id",
    "item_code",
    "item_name",
    "unit_id",
    "unit_name",
    "quantity",
    "unit_price",
    "amount",
    "discount_amount",
    "final_amount",
    "tax_rate",
    "tax_amount",
    "pre_tax_amount",
    "tax_reduction_amount",
    "ref_detail_type",
    "inventory_item_type",
    "is_option",
    "payment_status",
    "is_canceled",
    "raw_json",
  ];

  return compareKeys.some((key) =>
    !(key === "raw_json" && options.ignoreRawJsonOnlyChanges) && !isEqualValue(existing[key], next[key]));
}

function getLineRefDetailKey(
  row: Pick<LineRow, "receipt_ref_id" | "ref_detail_id">
) {
  return `${row.receipt_ref_id}::${row.ref_detail_id}`;
}

function getLineFallbackKey(
  row: Pick<
    LineRow,
    | "receipt_ref_id"
    | "sort_order"
    | "item_id"
    | "item_code"
    | "item_name"
    | "quantity"
    | "unit_price"
    | "final_amount"
    | "is_option"
    | "parent_ref_detail_id"
  >
) {
  return [
    row.receipt_ref_id,
    row.sort_order,
    row.item_id || row.item_code || "",
    row.item_name || "",
    row.quantity,
    row.unit_price,
    row.final_amount,
    row.is_option ? "option" : "normal",
    row.parent_ref_detail_id || "",
  ].join("");
}

function getPaymentExternalId(row: Pick<PaymentRow, "raw_json">) {
  return getString(row.raw_json, [
    "SAInvoicePaymentID",
    "SAInvoicePaymentId",
    "saInvoicePaymentID",
    "saInvoicePaymentId",
  ]);
}

function getPaymentKey(
  row: Pick<
    PaymentRow,
    "receipt_ref_id" | "payment_type" | "payment_name" | "card_name" | "raw_json"
  >
) {
  const externalId = getPaymentExternalId(row);
  if (externalId) return `${row.receipt_ref_id}::external::${externalId}`;

  return [
    row.receipt_ref_id,
    row.payment_type ?? -1,
    row.payment_name || "",
    row.card_name || "",
  ].join("::");
}

export function stripRawJson<T extends { raw_json?: unknown }>(row: T) {
  const { raw_json, ...rest } = row;
  void raw_json;

  return rest;
}

export async function getExistingReceipts(refIds: string[]) {
  if (refIds.length === 0) return new Map<string, ExistingReceiptRow>();

  const { data, error } = await supabaseServer
    .from("pos_sales_receipts")
    .select(
      "id, source, branch_id, branch_code, branch_name, ref_id, ref_no, business_date, ref_date, payment_status, is_canceled, total_amount, discount_amount, vat_amount, final_amount, receive_amount, return_amount, customer_name, table_name, raw_json, synced_at, updated_at, is_modified"
    )
    .eq("source", SOURCE)
    .in("ref_id", refIds);

  if (error) {
    throw new Error(`Failed to fetch existing sales receipts: ${error.message}`);
  }

  const map = new Map<string, ExistingReceiptRow>();

  ((data || []) as ExistingReceiptRow[]).forEach((row) => {
    map.set(row.ref_id, {
      ...row,
      id: Number(row.id),
    });
  });

  return map;
}

export async function getModifiedReceiptRefIds(receiptRefIds: string[]) {
  if (receiptRefIds.length === 0) return new Set<string>();

  const { data, error } = await supabaseServer
    .from("pos_sales_receipts")
    .select("ref_id")
    .eq("source", SOURCE)
    .eq("is_modified", true)
    .in("ref_id", receiptRefIds);

  if (error) {
    throw new Error(`Failed to fetch modified sales receipts: ${error.message}`);
  }

  return new Set(((data || []) as { ref_id: string }[]).map((row) => row.ref_id));
}

// Receipts resolved by admin_resolve_pending_sales_receipt_v1 (audit row marker).
export async function getAdminResolvedPendingReceiptIds(receiptIds: number[]) {
  if (receiptIds.length === 0) return new Set<number>();

  const { data, error } = await supabaseServer
    .from("pos_sales_receipt_modifications")
    .select("receipt_id")
    .in("receipt_id", [...new Set(receiptIds)])
    .not("after_state->pendingResolution", "is", null);

  if (error) {
    throw new Error(`Failed to fetch pending payment resolutions: ${error.message}`);
  }

  return new Set(((data || []) as { receipt_id: number }[]).map((row) => Number(row.receipt_id)));
}

export async function getExistingLines(receiptRefIds: string[]): Promise<ExistingLineLookup> {
  if (receiptRefIds.length === 0) {
    return {
      rows: [],
      byRefDetailKey: new Map<string, ExistingLineRow>(),
      byFallbackKey: new Map<string, ExistingLineRow[]>(),
    };
  }

  const data = await readSyncRows<ExistingLineRow>(
    "pos_sales_receipt_lines",
    "id, source, receipt_id, receipt_ref_id, ref_detail_id, parent_ref_detail_id, business_date, ref_date, sort_order, item_id, item_code, item_name, unit_id, unit_name, quantity, unit_price, amount, discount_amount, final_amount, tax_rate, tax_amount, pre_tax_amount, tax_reduction_amount, ref_detail_type, inventory_item_type, is_option, is_excluded, payment_status, is_canceled, raw_json, synced_at, updated_at",
    "receipt_ref_id", receiptRefIds, SOURCE
  );

  const byRefDetailKey = new Map<string, ExistingLineRow>();
  const byFallbackKey = new Map<string, ExistingLineRow[]>();

  const rows = ((data || []) as ExistingLineRow[]).map((row) => ({
    ...row,
    id: Number(row.id),
  }));

  rows
    .filter((line) => line.is_excluded !== true)
    .forEach((line) => {
      const fallbackKey = getLineFallbackKey(line);
      const fallbackRows = byFallbackKey.get(fallbackKey) || [];

      fallbackRows.push(line);
      byFallbackKey.set(fallbackKey, fallbackRows);

      if (!line.ref_detail_id) return;
      byRefDetailKey.set(getLineRefDetailKey(line), line);
    });

  return {
    rows,
    byRefDetailKey,
    byFallbackKey,
  };
}

export async function getReceiptsWithAppliedDeductions(receiptIds: number[]) {
  const safeReceiptIds = receiptIds.filter(
    (id) => Number.isInteger(id) && id > 0
  );
  if (safeReceiptIds.length === 0) return new Set<number>();

  const [deductions, deductionReceipts] = await Promise.all([
    readSyncRows<{ id: number; receipt_id: number | null }>(
      "pos_inventory_deductions", "id, receipt_id", "receipt_id", safeReceiptIds),
    readSyncRows<{ id: number; receipt_id: number | null }>(
      "pos_inventory_deduction_receipts", "id, receipt_id", "receipt_id", safeReceiptIds),
  ]);

  return new Set(
    [
      ...deductions.map(
        (row) => Number(row.receipt_id)
      ),
      ...deductionReceipts.map(
        (row) => Number(row.receipt_id)
      ),
    ].filter((id) => Number.isInteger(id) && id > 0)
  );
}

function isOptionOrLinkedLine(
  row: Pick<
    LineRow,
    "is_option" | "parent_ref_detail_id" | "ref_detail_type"
  >
) {
  return (
    row.is_option === true ||
    Boolean(row.parent_ref_detail_id) ||
    (row.ref_detail_type !== null && row.ref_detail_type !== 1)
  );
}

function sumLineFinalAmount(
  rows: Pick<LineRow, "final_amount">[]
) {
  return rows.reduce((sum, row) => sum + Number(row.final_amount || 0), 0);
}

function isSameAmount(left: number, right: number) {
  return Math.abs(left - right) < 0.01;
}

function groupLinesByReceiptRefId<T extends Pick<LineRow, "receipt_ref_id">>(
  rows: T[]
) {
  const map = new Map<string, T[]>();

  rows.forEach((row) => {
    const current = map.get(row.receipt_ref_id) || [];
    current.push(row);
    map.set(row.receipt_ref_id, current);
  });

  return map;
}

function getMatchedActiveLineIds(params: {
  payloadRows: LineRow[];
  activeLines: StaleLineRow[];
}) {
  const byRefDetailKey = new Map<string, StaleLineRow>();
  const byFallbackKey = new Map<string, StaleLineRow[]>();

  params.activeLines.forEach((line) => {
    const fallbackKey = getLineFallbackKey(line);
    const fallbackRows = byFallbackKey.get(fallbackKey) || [];

    fallbackRows.push(line);
    byFallbackKey.set(fallbackKey, fallbackRows);

    if (line.ref_detail_id) {
      byRefDetailKey.set(getLineRefDetailKey(line), line);
    }
  });

  const matchedIds = new Set<number>();
  let ambiguousCount = 0;

  params.payloadRows.forEach((row) => {
    if (!row.ref_detail_id) return;

    const primaryExisting = byRefDetailKey.get(getLineRefDetailKey(row));
    if (primaryExisting) {
      matchedIds.add(primaryExisting.id);
      return;
    }

    const fallbackRows = (byFallbackKey.get(getLineFallbackKey(row)) || []).filter(
      (line) => !matchedIds.has(line.id)
    );

    if (fallbackRows.length === 1) {
      matchedIds.add(fallbackRows[0].id);
      return;
    }

    if (fallbackRows.length > 1) {
      ambiguousCount += 1;
    }
  });

  return {
    matchedIds,
    ambiguousCount,
  };
}

export async function excludeStaleLines(params: {
  rows: LineRow[];
  receiptRows: Map<string, ExistingReceiptRow>;
  skippedFallbackReceiptRefIds: Set<string>;
}) {
  const receiptRefIds = Array.from(
    new Set(params.rows.map((row) => row.receipt_ref_id))
  );

  if (receiptRefIds.length === 0) {
    return {
      candidateCount: 0,
      excludedCount: 0,
      skippedCount: 0,
      changedReceiptIds: [] as number[],
      timing: {
        initialQueriesMs: 0,
        staleCandidateBuildMs: 0,
        staleUpdateMs: 0,
      },
    };
  }

  // Note: this MUST be a fresh read, not the `existingLines` saveLines
  // already fetched earlier — saveLines' insert/update writes happen
  // between that fetch and this one, and the stale-line sum checks below
  // depend on seeing each line's just-written final_amount. Reusing the
  // pre-write snapshot here would silently change stale-line outcomes,
  // which is explicitly out of scope for this change.
  //
  // Perf: this read and the deduction-lookup below are independent of each
  // other, so they can run concurrently.
  const initialQueriesStartedAt = Date.now();
  const receiptIds = Array.from(params.receiptRows.values()).map((row) => row.id);
  const [latestLines, receiptsWithDeductions] = await Promise.all([
    readSyncRows<StaleLineRow>("pos_sales_receipt_lines", STALE_LINE_COLUMNS,
      "receipt_ref_id", receiptRefIds, SOURCE),
    getReceiptsWithAppliedDeductions(receiptIds),
  ]);
  const initialQueriesMs = Date.now() - initialQueriesStartedAt;
  const rowsByReceiptRefId = groupLinesByReceiptRefId(params.rows);
  const activeLinesByReceiptRefId = groupLinesByReceiptRefId(
    latestLines.filter((line) => line.is_excluded !== true)
  );
  let candidateCount = 0;
  let excludedCount = 0;
  let skippedCount = 0;
  let staleCandidateBuildMs = 0;
  let staleUpdateMs = 0;
  const changedReceiptIds = new Set<number>();

  for (const receiptRefId of receiptRefIds) {
    const buildStepStartedAt = Date.now();
    const receipt = params.receiptRows.get(receiptRefId);
    const payloadRows = rowsByReceiptRefId.get(receiptRefId) || [];
    const activeLines = activeLinesByReceiptRefId.get(receiptRefId) || [];

    if (!receipt || payloadRows.length === 0 || activeLines.length === 0) {
      staleCandidateBuildMs += Date.now() - buildStepStartedAt;
      continue;
    }

    const { matchedIds, ambiguousCount } = getMatchedActiveLineIds({
      payloadRows,
      activeLines,
    });
    const staleCandidates = activeLines.filter((line) => !matchedIds.has(line.id));

    if (staleCandidates.length === 0) {
      staleCandidateBuildMs += Date.now() - buildStepStartedAt;
      continue;
    }

    candidateCount += staleCandidates.length;

    const payloadSum = sumLineFinalAmount(payloadRows);
    const activeLineSum = sumLineFinalAmount(activeLines);
    const staleCandidateSum = sumLineFinalAmount(staleCandidates);
    const overageAmount = activeLineSum - receipt.total_amount;
    const payloadRefDetailIds = new Set(
      payloadRows
        .map((line) => line.ref_detail_id)
        .filter((id): id is string => Boolean(id))
    );
    const hasAuthoritativeDetailIds =
      payloadRefDetailIds.size === payloadRows.length &&
      staleCandidates.every(
        (line) =>
          Boolean(line.ref_detail_id) &&
          !payloadRefDetailIds.has(line.ref_detail_id as string)
      );
    const skipReason = (() => {
      if (receipt.is_modified === true) return "receipt_modified";
      if (receipt.is_canceled === true) return "receipt_canceled";
      if (ambiguousCount > 0) return "ambiguous_payload_match";
      if (params.skippedFallbackReceiptRefIds.has(receiptRefId)) {
        return "fallback_match_skipped";
      }
      if (!hasAuthoritativeDetailIds && receiptsWithDeductions.has(receipt.id)) {
        return "deduction_linked_without_authoritative_ids";
      }
      if (
        !hasAuthoritativeDetailIds &&
        (payloadRows.some(isOptionOrLinkedLine) ||
          activeLines.some(isOptionOrLinkedLine))
      ) {
        return "option_or_parent_lines_present";
      }
      if (
        !hasAuthoritativeDetailIds &&
        !isSameAmount(payloadSum, receipt.total_amount)
      ) {
        return "payload_sum_mismatch";
      }
      if (
        !hasAuthoritativeDetailIds &&
        (overageAmount <= 0 || !isSameAmount(staleCandidateSum, overageAmount))
      ) {
        return "stale_sum_mismatch";
      }
      return null;
    })();

    if (skipReason) {
      skippedCount += staleCandidates.length;
      console.warn("[SALES_SYNC_STALE_LINES_SKIPPED]", {
        receiptRefId,
        receiptId: receipt.id,
        reason: skipReason,
        staleCandidateLineIds: staleCandidates.map((line) => line.id),
        payloadSum,
        receiptTotalAmount: receipt.total_amount,
        activeLineSum,
        overageAmount,
        staleCandidateSum,
      });
      staleCandidateBuildMs += Date.now() - buildStepStartedAt;
      continue;
    }
    staleCandidateBuildMs += Date.now() - buildStepStartedAt;

    const updateStepStartedAt = Date.now();
    const staleLineIds = staleCandidates.map((line) => line.id);
    const { error } = await supabaseServer
      .from("pos_sales_receipt_lines")
      .update({
        is_excluded: true,
        updated_at: new Date().toISOString(),
      })
      .in("id", staleLineIds);

    if (error) {
      throw new Error(
        `Failed to exclude stale sales lines for ${receiptRefId}: ${error.message}`
      );
    }

    excludedCount += staleLineIds.length;
    if (staleCandidates.some((line) => !isCustomStaleLine(line))) {
      changedReceiptIds.add(receipt.id);
    }
    console.warn("[SALES_SYNC_STALE_LINES_EXCLUDED]", {
      receiptRefId,
      receiptId: receipt.id,
      staleLineIds,
      payloadSum,
      receiptTotalAmount: receipt.total_amount,
      activeLineSum,
      staleCandidateSum,
    });
    staleUpdateMs += Date.now() - updateStepStartedAt;
  }

  return {
    candidateCount,
    excludedCount,
    skippedCount,
    changedReceiptIds: Array.from(changedReceiptIds),
    timing: {
      initialQueriesMs,
      staleCandidateBuildMs,
      staleUpdateMs,
    },
  };
}

function buildReceiptIdMap(existingMap: Map<string, ExistingReceiptRow>) {
  const receiptIdMap = new Map<string, number>();

  existingMap.forEach((row, refId) => {
    receiptIdMap.set(refId, row.id);
  });

  return receiptIdMap;
}

export async function getReceiptPaymentSources(receiptRefIds: string[]) {
  if (receiptRefIds.length === 0) return new Map<string, ExistingReceiptRow>();

  const { data, error } = await supabaseServer
    .from("pos_sales_receipts")
    .select(
      "id, source, branch_id, branch_code, branch_name, ref_id, ref_no, business_date, ref_date, payment_status, is_canceled, total_amount, discount_amount, vat_amount, final_amount, receive_amount, return_amount, customer_name, table_name, raw_json, synced_at, updated_at"
    )
    .eq("source", SOURCE)
    .in("ref_id", receiptRefIds);

  if (error) {
    throw new Error(`Failed to fetch receipt payment sources: ${error.message}`);
  }

  const map = new Map<string, ExistingReceiptRow>();

  ((data || []) as ExistingReceiptRow[]).forEach((row) => {
    map.set(row.ref_id, {
      ...row,
      id: Number(row.id),
    });
  });

  return map;
}

export async function saveReceipts(rows: ReceiptRow[], options: SyncSaveOptions = {}) {
  const emptyTiming = {
    getExistingReceiptsMs: 0,
    compareReceiptsMs: 0,
    insertReceiptsMs: 0,
    updateReceiptsMs: 0,
    buildReceiptIdMapMs: 0,
  };

  if (rows.length === 0) {
    return {
      receiptIdMap: new Map<string, number>(),
      retainedPaymentHeaders: new Map<string, RetainedPaymentHeader>(),
      createdCount: 0,
      updatedCount: 0,
      statusChangedCount: 0,
      changedReceiptIds: [] as number[],
      autoEligibleReceiptIds: [] as number[],
      timing: emptyTiming,
    };
  }

  const getExistingStartedAt = Date.now();
  const existingMap = await getExistingReceipts(rows.map((row) => row.ref_id));
  const getExistingReceiptsMs = Date.now() - getExistingStartedAt;

  const compareStartedAt = Date.now();
  const inserts = rows.filter((row) => !existingMap.has(row.ref_id));
  const retainedPaymentHeaders = new Map<string, RetainedPaymentHeader>();
  const updates = rows.filter((row) => {
    const existing = existingMap.get(row.ref_id);
    if (!existing || existing.is_modified) return false;
    const changed = hasReceiptChanged(existing, row, options);
    if (!changed && options.ignoreRawJsonOnlyChanges && row.payment_status === 3 && !row.is_canceled
      && existing.updated_at) {
      const finalAmount = getNumber(row.raw_json, ["FinalAmount", "TotalAmount"]);
      if (finalAmount !== null && finalAmount === row.final_amount && Number.isSafeInteger(finalAmount)) {
        retainedPaymentHeaders.set(row.ref_id, {
          receiptId: existing.id, updatedAt: existing.updated_at, observedAt: row.synced_at, finalAmount,
        });
      }
    }
    return changed;
  });
  const protectedStatusCandidates = rows.filter((row) => {
    const existing = existingMap.get(row.ref_id);
    return (
      existing?.is_modified === true &&
      (existing.payment_status !== row.payment_status ||
        existing.is_canceled !== row.is_canceled)
    );
  });
  const adminResolvedIds = await getAdminResolvedPendingReceiptIds(
    protectedStatusCandidates
      .filter((row) => row.payment_status === 1 && !row.is_canceled)
      .map((row) => existingMap.get(row.ref_id)!.id)
  );
  // A stale CUKCUK "pending" must not undo an admin pending-payment resolution.
  const protectedStatusUpdates = protectedStatusCandidates.filter(
    (row) =>
      !(
        row.payment_status === 1 &&
        !row.is_canceled &&
        adminResolvedIds.has(existingMap.get(row.ref_id)!.id)
      )
  );
  const isStatusChange = (row: ReceiptRow) => {
    const existing = existingMap.get(row.ref_id);
    return Boolean(
      existing &&
        (existing.payment_status !== row.payment_status ||
          existing.is_canceled !== row.is_canceled)
    );
  };
  const statusChangedCount =
    inserts.filter((row) => row.is_canceled).length +
    updates.filter((row) => {
      const existing = existingMap.get(row.ref_id);
      return (
        existing &&
        (existing.payment_status !== row.payment_status ||
          existing.is_canceled !== row.is_canceled)
      );
    }).length +
    protectedStatusUpdates.length;
  const compareReceiptsMs = Date.now() - compareStartedAt;

  // Perf: the receipt ID for every ref_id we already had (whether updated or
  // left unchanged) is already known from existingMap — no need to re-fetch
  // it. Only brand-new inserts need their DB-generated id, which we get
  // straight from the insert's own response instead of a follow-up SELECT.
  const buildMapStartedAt = Date.now();
  const finalReceiptIdMap = buildReceiptIdMap(existingMap);
  let buildReceiptIdMapMs = Date.now() - buildMapStartedAt;

  let insertReceiptsMs = 0;
  if (inserts.length > 0) {
    const insertStartedAt = Date.now();
    const { data: insertedRows, error } = await supabaseServer
      .from("pos_sales_receipts")
      .insert(inserts)
      .select("id, ref_id");
    insertReceiptsMs = Date.now() - insertStartedAt;

    if (error) {
      throw new Error(`Failed to insert sales receipts: ${error.message}`);
    }

    const mapMergeStartedAt = Date.now();
    (insertedRows || []).forEach((row) => {
      finalReceiptIdMap.set(row.ref_id, Number(row.id));
    });
    buildReceiptIdMapMs += Date.now() - mapMergeStartedAt;
  }

  let updateReceiptsMs = 0;
  if (updates.length > 0) {
    const updateStartedAt = Date.now();
    for (const row of updates) {
      const id = existingMap.get(row.ref_id)?.id;
      // Conditional on still being unmodified: an admin edit/resolution that
      // committed after the read above must not be overwritten.
      const { error } = await supabaseServer
        .from("pos_sales_receipts")
        .update(isStatusChange(row) ? { ...row, status_changed_at: row.synced_at } : row)
        .eq("id", id)
        .or("is_modified.is.null,is_modified.eq.false");

      if (error) {
        throw new Error(`Failed to update sales receipt ${row.ref_id}: ${error.message}`);
      }
    }
    updateReceiptsMs = Date.now() - updateStartedAt;
  }

  if (protectedStatusUpdates.length > 0) {
    const updateStartedAt = Date.now();
    for (const row of protectedStatusUpdates) {
      const id = existingMap.get(row.ref_id)?.id;
      const { error } = await supabaseServer
        .from("pos_sales_receipts")
        .update({
          payment_status: row.payment_status,
          is_canceled: row.is_canceled,
          status_changed_at: row.synced_at,
          synced_at: row.synced_at,
          updated_at: row.updated_at,
        })
        .eq("id", id);
      if (error) {
        throw new Error(
          `Failed to update protected receipt status ${row.ref_id}: ${error.message}`
        );
      }
    }
    updateReceiptsMs += Date.now() - updateStartedAt;
  }

  return {
    receiptIdMap: finalReceiptIdMap,
    retainedPaymentHeaders,
    createdCount: inserts.length,
    updatedCount: updates.length + protectedStatusUpdates.length,
    statusChangedCount,
    changedReceiptIds: [...inserts, ...updates, ...protectedStatusUpdates]
      .map((row) => finalReceiptIdMap.get(row.ref_id))
      .filter((id): id is number => id !== undefined),
    autoEligibleReceiptIds: [
      ...inserts,
      ...updates.filter((row) => {
        const existing = existingMap.get(row.ref_id);
        return (
          existing &&
          (existing.payment_status !== row.payment_status ||
            existing.is_canceled !== row.is_canceled)
        );
      }),
      ...protectedStatusUpdates,
    ]
      .map((row) => finalReceiptIdMap.get(row.ref_id))
      .filter((id): id is number => id !== undefined),
    timing: {
      getExistingReceiptsMs,
      compareReceiptsMs,
      insertReceiptsMs,
      updateReceiptsMs,
      buildReceiptIdMapMs,
    },
  };
}

export async function markReceiptsInventoryDeductionEligible(
  receiptIds: number[],
  eligibleAt: string,
  inventoryChangedReceiptIds: number[] = []
) {
  const ids = Array.from(
    new Set(receiptIds.filter((id) => Number.isInteger(id) && id > 0))
  );
  if (ids.length === 0) return;

  const { error } = await supabaseServer
    .from("pos_sales_receipts")
    .update({
      inventory_deduction_auto_eligible_at: eligibleAt,
      inventory_deduction_last_checked_at: null,
      inventory_deduction_pending_fingerprint: null,
      inventory_deduction_pending_status: null,
    })
    .in("id", ids);

  if (error) {
    throw new Error(
      `Failed to mark sales receipts for automatic deduction: ${error.message}`
    );
  }

  const inventoryIds = Array.from(
    new Set(
      inventoryChangedReceiptIds.filter(
        (id) => ids.includes(id) && Number.isInteger(id) && id > 0
      )
    )
  );
  if (inventoryIds.length === 0) return;

  const { error: reprocessError } = await supabaseServer
    .from("pos_sales_receipts")
    .update({ inventory_deduction_reprocess_required: true })
    .in("id", inventoryIds)
    .or("is_modified.is.null,is_modified.eq.false");

  if (reprocessError) {
    throw new Error(
      `Failed to mark inventory-changing receipts: ${reprocessError.message}`
    );
  }
}

export async function saveLines(rows: LineRow[], options: SyncSaveOptions = {}) {
  const emptyTiming = {
    initialQueriesMs: 0,
    compareLinesMs: 0,
    insertLinesMs: 0,
    updateLinesMs: 0,
    excludeStaleLinesMs: 0,
    excludeStaleLinesDetail: {
      initialQueriesMs: 0,
      staleCandidateBuildMs: 0,
      staleUpdateMs: 0,
    },
  };

  if (rows.length === 0) {
    return {
      createdCount: 0,
      updatedCount: 0,
      statusChangedCount: 0,
      taxLineChangedCount: 0,
      fallbackMatchedCount: 0,
      fallbackSkippedCount: 0,
      staleCandidateCount: 0,
      staleExcludedCount: 0,
      staleSkippedCount: 0,
      inventoryChangedReceiptIds: [] as number[],
      timing: emptyTiming,
    };
  }

  const receiptRefIds = Array.from(
    new Set(rows.map((row) => row.receipt_ref_id))
  );
  // Perf: these three reads are independent of each other (different
  // tables/conditions, none depends on another's result) — running them
  // concurrently instead of sequentially doesn't change what any of them
  // return.
  const initialQueriesStartedAt = Date.now();
  const [existingLines, receiptRows, modifiedReceiptRefIds] = await Promise.all([
    getExistingLines(receiptRefIds),
    getExistingReceipts(receiptRefIds),
    getModifiedReceiptRefIds(receiptRefIds),
  ]);
  const initialQueriesMs = Date.now() - initialQueriesStartedAt;

  const compareStartedAt = Date.now();
  const editableRows = rows.filter(
    (row) => !modifiedReceiptRefIds.has(row.receipt_ref_id)
  );

  const inserts: LineRow[] = [];
  const updates: { row: LineRow; existing: ExistingLineRow }[] = [];
  const usedExistingLineIds = new Set<number>();
  const skippedFallbackReceiptRefIds = new Set<string>();
  let fallbackMatchedCount = 0;
  let fallbackSkippedCount = 0;

  editableRows.forEach((row) => {
    if (!row.ref_detail_id) return;
    const primaryKey = getLineRefDetailKey(row);
    const primaryExisting = existingLines.byRefDetailKey.get(primaryKey);

    if (primaryExisting) {
      usedExistingLineIds.add(primaryExisting.id);
      if (hasLineChanged(primaryExisting, row, options)) {
        updates.push({ row, existing: primaryExisting });
      }
      return;
    }

    const fallbackRows = (
      existingLines.byFallbackKey.get(getLineFallbackKey(row)) || []
    ).filter((line) => !usedExistingLineIds.has(line.id));

    if (fallbackRows.length === 1) {
      const fallbackExisting = fallbackRows[0];
      usedExistingLineIds.add(fallbackExisting.id);
      fallbackMatchedCount += 1;

      if (hasLineChanged(fallbackExisting, row, options)) {
        updates.push({ row, existing: fallbackExisting });
      }
      return;
    }

    if (fallbackRows.length > 1) {
      fallbackSkippedCount += 1;
      skippedFallbackReceiptRefIds.add(row.receipt_ref_id);
      console.warn(
        `[SALES_SYNC_LINE_FALLBACK_AMBIGUOUS] ${row.receipt_ref_id}/${row.ref_detail_id}: ${fallbackRows.length} candidate lines`
      );
      return;
    }

    inserts.push(row);
  });
  const statusChangedCount =
    inserts.filter((row) => row.is_canceled).length +
    updates.filter(({ row, existing }) => {
      return (
        existing &&
        (existing.payment_status !== row.payment_status ||
          existing.is_canceled !== row.is_canceled)
      );
    }).length;
  const taxLineChangedCount = [
    ...inserts,
    ...updates.map(({ row }) => row),
  ].filter(
    (row) =>
      row.tax_rate !== null ||
      row.tax_amount !== 0 ||
      row.pre_tax_amount !== 0 ||
      row.tax_reduction_amount !== 0
  ).length;
  const compareLinesMs = Date.now() - compareStartedAt;
  const inventoryChangedReceiptIds = new Set<number>(
    inserts
      .filter((row) => !isCustomReceiptLine(row))
      .map((row) => row.receipt_id)
      .filter((id): id is number => id !== null)
  );
  updates.forEach(({ row, existing }) => {
    if (
      row.receipt_id !== null &&
      hasInventoryAffectingSalesLineChanged(
        {
          refDetailId: existing.ref_detail_id,
          parentRefDetailId: existing.parent_ref_detail_id,
          itemId: existing.item_id,
          itemCode: existing.item_code,
          quantity: existing.quantity,
          refDetailType: existing.ref_detail_type,
          inventoryItemType: existing.inventory_item_type,
          isOption: existing.is_option,
          isExcluded: existing.is_excluded,
          isCanceled: existing.is_canceled,
          rawJson: existing.raw_json,
        },
        {
          refDetailId: row.ref_detail_id,
          parentRefDetailId: row.parent_ref_detail_id,
          itemId: row.item_id,
          itemCode: row.item_code,
          quantity: row.quantity,
          refDetailType: row.ref_detail_type,
          inventoryItemType: row.inventory_item_type,
          isOption: row.is_option,
          isExcluded: false,
          isCanceled: row.is_canceled,
          rawJson: row.raw_json,
        }
      )
    ) {
      inventoryChangedReceiptIds.add(row.receipt_id);
    }
  });

  let insertLinesMs = 0;
  if (inserts.length > 0) {
    const insertStartedAt = Date.now();
    const { error } = await supabaseServer
      .from("pos_sales_receipt_lines")
      .insert(inserts);
    insertLinesMs = Date.now() - insertStartedAt;

    if (error) {
      throw new Error(`Failed to insert sales lines: ${error.message}`);
    }
  }

  let updateLinesMs = 0;
  if (updates.length > 0) {
    const updateStartedAt = Date.now();
    for (const { row, existing } of updates) {
      const { error } = await supabaseServer
        .from("pos_sales_receipt_lines")
        .update(row)
        .eq("id", existing.id);

      if (error) {
        throw new Error(
          `Failed to update sales line ${row.receipt_ref_id}/${row.ref_detail_id}: ${error.message}`
        );
      }
    }
    updateLinesMs = Date.now() - updateStartedAt;
  }

  const excludeStaleLinesStartedAt = Date.now();
  const staleLineResult = await excludeStaleLines({
    rows: editableRows,
    receiptRows,
    skippedFallbackReceiptRefIds,
  });
  staleLineResult.changedReceiptIds.forEach((id) =>
    inventoryChangedReceiptIds.add(id)
  );
  const excludeStaleLinesMs = Date.now() - excludeStaleLinesStartedAt;

  // Reuse the native fetched payload, never the APP-edited persisted lines.
  const vatObservation = await observeProductVat(supabaseServer, editableRows);

  return {
    createdCount: inserts.length,
    updatedCount: updates.length,
    statusChangedCount,
    taxLineChangedCount,
    vatObservation,
    fallbackMatchedCount,
    fallbackSkippedCount,
    staleCandidateCount: staleLineResult.candidateCount,
    staleExcludedCount: staleLineResult.excludedCount,
    staleSkippedCount: staleLineResult.skippedCount,
    inventoryChangedReceiptIds: Array.from(inventoryChangedReceiptIds),
    timing: {
      initialQueriesMs,
      compareLinesMs,
      insertLinesMs,
      updateLinesMs,
      excludeStaleLinesMs,
      excludeStaleLinesDetail: staleLineResult.timing,
    },
  };
}

export async function savePayments(
  rows: PaymentRow[],
  snapshotReceiptRefIds = Array.from(
    new Set(rows.map((row) => row.receipt_ref_id))
  ),
  context: {
    syncRunId?: number | null;
    collectionComplete?: boolean;
    retainedPaymentHeaders?: ReadonlyMap<string, RetainedPaymentHeader>;
  } = {}
) {
  const emptyTiming = {
    reconcilePaymentsMs: 0,
  };

  const receiptRefIds = Array.from(new Set(snapshotReceiptRefIds));
  if (receiptRefIds.length === 0) {
    return {
      createdCount: 0,
      updatedCount: 0,
      staleDeletedCount: 0,
      timing: emptyTiming,
    };
  }

  const rowsByReceiptRefId = new Map<string, PaymentRow[]>();
  for (const receiptRefId of receiptRefIds) rowsByReceiptRefId.set(receiptRefId, []);
  for (const row of rows) {
    const current = rowsByReceiptRefId.get(row.receipt_ref_id);
    if (!current) {
      throw new Error(`Payment row is outside authoritative snapshot: ${row.receipt_ref_id}`);
    }
    current.push(row);
  }

  const snapshots = receiptRefIds.map((receiptRefId) => {
    const payments = rowsByReceiptRefId.get(receiptRefId) || [];
    const header = context.retainedPaymentHeaders?.get(receiptRefId);
    const collection = context.collectionComplete && context.syncRunId && header
      ? { ...header, runId: context.syncRunId }
      : undefined;
    return { receiptRefId, payments, ...(collection && { collection }) };
  });
  const reconcileStartedAt = Date.now();
  const { data, error } = await supabaseServer.rpc(
    "reconcile_sales_receipt_payments_v1",
    { p_snapshots: snapshots }
  );
  const reconcilePaymentsMs = Date.now() - reconcileStartedAt;
  if (error) {
    // PostgreSQL DETAIL can contain a whole failing row. Accept only the new
    // RPC's explicit diagnostic schema; never log the original error/payload.
    let detail: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(error.details || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
    } catch { /* Older RPCs have non-JSON DETAIL. */ }
    const token = (key: string, pattern: RegExp) =>
      typeof detail[key] === "string" && pattern.test(detail[key] as string) ? detail[key] : null;
    const diagnostic = {
      syncRunId: context.syncRunId ?? null,
      businessDate: token("businessDate", /^\d{4}-\d{2}-\d{2}$/),
      receiptRefId: token("receiptRefId", /^[a-zA-Z0-9-]{1,80}$/),
      receiptNo: token("receiptNo", /^[a-zA-Z0-9-]{1,80}$/),
      failureType: token("failureType", /^[a-z_]{1,80}$/) ??
        (error.code === "23505" ? "payment_unique_conflict" : "payment_reconciliation_failed"),
      identityEvent: token("identityEvent", /^[a-z_]{1,80}$/),
      uniqueConflict: error.code === "23505",
      sqlState: /^[A-Z0-9]{5}$/.test(error.code || "") ? error.code : null,
    };
    if (context.collectionComplete && context.syncRunId && diagnostic.sqlState === "22023"
      && diagnostic.failureType === "payment_snapshot_amount_mismatch" && diagnostic.receiptRefId) {
      const rejected = rowsByReceiptRefId.get(diagnostic.receiptRefId);
      if (rejected?.length && rejected.length <= 64) {
        const collection = snapshots.find(({ receiptRefId }) => receiptRefId === diagnostic.receiptRefId)?.collection;
        try {
          // A separate transaction can persist a witness after reconciliation
          // rolled back. The database verifies the original source independently.
          await supabaseServer.rpc("sales_work_record_collection_rejection_v1", {
            p_run: context.syncRunId, p_ref: diagnostic.receiptRefId, p_rows: rejected,
            ...(collection && { p_collection: collection }),
          }).abortSignal(AbortSignal.timeout(350));
        } catch { /* Preserve the original sync failure, including on older DBs. */ }
      }
    }
    throw new Error(`Failed to reconcile sales payments: ${JSON.stringify(diagnostic)}`);
  }

  const result = (data || {}) as Record<string, unknown>;
  const createdCount = Number(result.createdCount || 0);
  const updatedCount = Number(result.updatedCount || 0);
  const staleDeletedCount = Number(result.deletedCount || 0);

  return {
    createdCount,
    updatedCount,
    staleDeletedCount,
    timing: {
      reconcilePaymentsMs,
    },
  };
}

export function dedupePaymentRows(rows: PaymentRow[]) {
  const map = new Map<string, PaymentRow>();

  rows.forEach((row) => {
    map.set(getPaymentKey(row), row);
  });

  return Array.from(map.values());
}
