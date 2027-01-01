// CUKCUK in-progress (open) order collection: pure policy, no I/O.
//
// Server-only callers inject a transport (lib/pos/cukcuk/open-orders-sync-server.ts).
// Browsers never reach this module's transport; they read the central snapshot.
//
// Contract notes (verify with a read-only probe before activation):
// - Order Status=1 is in progress; Status=3 requests payment (not yet paid).
//   Confirmed by the operator's 2026-11-10 Status 1 -> 3 -> 4 observation. Status=4 is
//   documented only as "looks paid" (docs/cukcuk-api-capability-map.md). Status=5
//   is canceled (official meaning supplied by the operator, 2026-11-11).
//   Other values stay unknown. Status=1/3 can count toward the open estimate.
// - Order Status is NOT the receipt payment_status (pos_sales_receipts); the two
//   are never mixed. Receipts link to orders through receipt raw_json.OrderId.
// - ErrorType/Code 102 is CUKCUK's concurrent-request rejection (existing sync).
//   Code 7 and HTTP/Code 401 are treated as credential problems: one re-login,
//   then the run fails. The exact meaning of 7 is not documented in this repo.
import { addStoreDays, calculateStoreBusinessDate } from "../../store-settings/business-time-core.ts";
import { buildOrderChangeLog, withOrderChangeLog } from "./open-orders-change-log.ts";
import { buildItemObservations, withItemObservations, type ListingUncertainty } from "./open-orders-item-observations.ts";

export const ORDER_PAGE_LIMIT = 100;
export const ORDER_STATUS_OPEN = 1;
export const ORDER_STATUS_PAYMENT_REQUESTED = 3;
export const ORDER_STATUS_PAID_CANDIDATE = 4;
export const ORDER_STATUS_CANCELED = 5;
export const DEFAULT_STALE_AFTER_MS = 10 * 60 * 1000;

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

export type OrderStatusClass = "open" | "paid_candidate" | "canceled" | "unknown";

const OPEN_ORDER_ERROR_CODES = [
  "provider_http_failure", "provider_timeout", "provider_token_expired", "provider_error_7",
  "provider_busy_102", "provider_failure", "orders_total_missing", "orders_total_changed",
  "orders_page_count_mismatch", "orders_duplicate_id", "orders_invalid_row", "orders_page_bound",
  "order_detail_mismatch", "order_detail_lines_missing", "order_detail_duplicate_line",
  "orders_vanished_unconfirmed", "run_deadline_exceeded",
] as const;
export type OpenOrderErrorCode = typeof OPEN_ORDER_ERROR_CODES[number];

const DIAGNOSTIC_STAGES = ["page", "detail", "vanished_detail", "vanished_limit", "run"] as const;
const DIAGNOSTIC_REASONS = [
  "row_not_object", "order_id_missing", "order_id_invalid", "order_date_invalid", "total_amount_invalid",
  "page_data_not_array", "detail_data_missing", "detail_data_invalid", "detail_id_mismatch", "vanished_id_mismatch",
  "vanished_business_date_mismatch", "vanished_limit", "unexpected_error",
] as const;
type OpenOrderDiagnosticContext = {
  stage?: typeof DIAGNOSTIC_STAGES[number];
  reason?: typeof DIAGNOSTIC_REASONS[number];
  causeCode?: OpenOrderErrorCode;
  page?: number;
  rowIndex?: number;
  vanishedCount?: number;
  confirmedCount?: number;
};
export type OpenOrderSyncDiagnostic = OpenOrderDiagnosticContext & { code: string; quarantinedCount?: number };

export class OpenOrderSyncError extends Error {
  code: OpenOrderErrorCode;
  diagnostic?: OpenOrderDiagnosticContext;
  /** Internal only (never logged): the provider sent the empty GUID as the order Id. */
  emptyIdentity?: boolean;
  constructor(code: OpenOrderErrorCode, detail?: string, diagnostic?: OpenOrderDiagnosticContext) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "OpenOrderSyncError";
    this.code = code;
    this.diagnostic = diagnostic;
  }
}

function withDiagnostic(error: unknown, context: OpenOrderDiagnosticContext) {
  if (!(error instanceof OpenOrderSyncError)) return error;
  error.diagnostic = { ...error.diagnostic, ...context, causeCode: error.diagnostic?.causeCode ?? error.code };
  return error;
}

/** Strict projection for logs: never message/stack/IDs/raw rows or arbitrary provider values. */
function syncFailureDiagnostic(error: unknown, code: string): OpenOrderSyncDiagnostic {
  const allowedCodes: readonly string[] = [...OPEN_ORDER_ERROR_CODES, ...OPEN_ORDERS_DB_ERRORS,
    "open_orders_permission_denied", "open_orders_rpc_missing", "open_orders_persistence_failed", "collection_failed",
    "orders_vanished_quarantined"];
  const context = error instanceof OpenOrderSyncError ? error.diagnostic : undefined;
  const diagnostic: OpenOrderSyncDiagnostic = { code: allowedCodes.includes(code) ? code : "collection_failed", stage: "run" };
  if (context?.stage && DIAGNOSTIC_STAGES.includes(context.stage)) diagnostic.stage = context.stage;
  if (context?.reason && DIAGNOSTIC_REASONS.includes(context.reason)) diagnostic.reason = context.reason;
  if (context?.causeCode && (OPEN_ORDER_ERROR_CODES as readonly string[]).includes(context.causeCode)) diagnostic.causeCode = context.causeCode;
  for (const key of ["page", "rowIndex", "vanishedCount", "confirmedCount"] as const) {
    const value = context?.[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) diagnostic[key] = value;
  }
  return diagnostic;
}

type Json = Record<string, unknown>;

export type OrderRequest =
  | { kind: "page"; page: number; limit: number; branchId: string; lastSyncDate: string }
  | { kind: "detail"; orderId: string };

export type OrderTransport = {
  /** Refreshes the credentials the transport uses for later sends. */
  login(): Promise<void>;
  /** Must throw OpenOrderSyncError("provider_timeout") when the request times out. */
  send(request: OrderRequest): Promise<{ status: number | null; json: unknown }>;
  sleep?(ms: number): Promise<void>;
};

const isObject = (value: unknown): value is Json =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const pick = (record: Json, keys: string[]) => {
  for (const key of keys) if (record[key] !== undefined && record[key] !== null) return record[key];
  return undefined;
};

const toId = (value: unknown) => {
  if (typeof value !== "string") return "";
  const id = value.trim().toLowerCase();
  return id && id !== ZERO_UUID ? id : "";
};

const toFiniteNumber = (value: unknown) => {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

export function classifyOrderStatus(status: unknown): OrderStatusClass {
  const value = toFiniteNumber(status);
  if (value === ORDER_STATUS_OPEN || value === ORDER_STATUS_PAYMENT_REQUESTED) return "open";
  if (value === ORDER_STATUS_PAID_CANDIDATE) return "paid_candidate";
  if (value === ORDER_STATUS_CANCELED) return "canceled";
  return "unknown";
}

/** Maps one provider response to a failure code, or null when it is a usable success. */
export function providerFailureCode(httpStatus: number | null, json: unknown): OpenOrderErrorCode | null {
  const envelope = isObject(json) ? json : null;
  const code = toFiniteNumber(envelope?.Code);
  const errorType = toFiniteNumber(envelope?.ErrorType);
  if (httpStatus === 401 || code === 401) return "provider_token_expired";
  if (code === 102 || errorType === 102) return "provider_busy_102";
  if (code === 7 || errorType === 7) return "provider_error_7";
  if (httpStatus === null || httpStatus < 200 || httpStatus >= 300) return "provider_http_failure";
  if (!envelope || envelope.Success !== true) return "provider_failure";
  return null;
}

/** Must equal the claim lease in docs/sql/pos-open-orders-v1-draft.sql ("3 minutes"). */
export const OPEN_ORDERS_LEASE_MS = 180_000;
/** Upper bound of one CUKCUK request (transport AbortSignal timeout, also used for login). */
export const OPEN_ORDERS_REQUEST_TIMEOUT_MS = 15_000;
/**
 * Collection budget measured from a successful claim. A request only starts if it can
 * finish (worst case: its timeout) before this deadline, so collection ends by
 * claim + 150s and the commit still has >= 30s of lease. Past the deadline the run
 * fails (run_deadline_exceeded) instead of racing a newer run after lease expiry.
 */
export const OPEN_ORDERS_RUN_BUDGET_MS = 150_000;

export type ProviderCallState = { relogins: number; maxRelogins: number; deadlineAt?: number; now?: () => number };

/** Throws when an action needing `needMs` could not finish before the run deadline. */
export function assertWithinDeadline(state: ProviderCallState, needMs: number, what: string) {
  if (state.deadlineAt === undefined) return;
  if ((state.now ?? Date.now)() + needMs > state.deadlineAt) throw new OpenOrderSyncError("run_deadline_exceeded", what);
}

/**
 * One logical call: 102 backs off serially (3 attempts), a credential failure
 * re-logs in once per run. Timeouts and everything else fail the run; the
 * next scheduled run retries from scratch (no partial cursor is kept).
 */
export async function callProvider(
  transport: OrderTransport,
  request: OrderRequest,
  state: ProviderCallState,
  retryDelayMs = 1500
) {
  const sleep = transport.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let busyAttempts = 0;
  for (;;) {
    assertWithinDeadline(state, OPEN_ORDERS_REQUEST_TIMEOUT_MS, request.kind);
    const { status, json } = await transport.send(request);
    const failure = providerFailureCode(status, json);
    if (!failure) return json as Json;
    if ((failure === "provider_token_expired" || failure === "provider_error_7") && state.relogins < state.maxRelogins) {
      state.relogins++;
      assertWithinDeadline(state, 2 * OPEN_ORDERS_REQUEST_TIMEOUT_MS, "relogin");
      await transport.login();
      continue;
    }
    if (failure === "provider_busy_102" && busyAttempts < 2) {
      busyAttempts++;
      assertWithinDeadline(state, retryDelayMs * busyAttempts + OPEN_ORDERS_REQUEST_TIMEOUT_MS, "busy_backoff");
      await sleep(retryDelayMs * busyAttempts);
      continue;
    }
    const envelope = isObject(json) ? json : {};
    throw new OpenOrderSyncError(
      failure,
      `${request.kind} HTTP ${status ?? "none"} Code ${String(envelope.Code ?? "none")} ErrorType ${String(envelope.ErrorType ?? "none")}`
    );
  }
}

export type OrderSummary = {
  orderId: string;
  orderNo: string | null;
  status: number | null;
  statusClass: OrderStatusClass;
  orderDate: string;
  totalAmount: number;
  raw: Json;
};

export function normalizeOrderSummary(row: unknown): OrderSummary {
  if (!isObject(row)) throw new OpenOrderSyncError("orders_invalid_row", undefined, { reason: "row_not_object" });
  const rawId = pick(row, ["Id", "ID", "OrderId", "OrderID"]);
  const orderId = toId(rawId);
  const orderDate = pick(row, ["Date", "OrderDate"]);
  const totalAmount = toFiniteNumber(pick(row, ["TotalAmount", "Amount"]));
  if (!orderId) {
    const error = new OpenOrderSyncError("orders_invalid_row", undefined, {
      reason: rawId === undefined || (typeof rawId === "string" && !rawId.trim()) ? "order_id_missing" : "order_id_invalid",
    });
    // The empty GUID is "no identity", unlike a number/object Id (malformed) or another order's Id.
    if (typeof rawId === "string" && rawId.trim().toLowerCase() === ZERO_UUID) error.emptyIdentity = true;
    throw error;
  }
  if (typeof orderDate !== "string" || !Number.isFinite(Date.parse(orderDate))) {
    throw new OpenOrderSyncError("orders_invalid_row", undefined, { reason: "order_date_invalid" });
  }
  if (totalAmount === null || totalAmount < 0) throw new OpenOrderSyncError("orders_invalid_row", undefined, { reason: "total_amount_invalid" });
  const status = toFiniteNumber(row.Status);
  const orderNo = pick(row, ["No", "OrderNo", "Code"]);
  return {
    orderId,
    orderNo: typeof orderNo === "string" || typeof orderNo === "number" ? String(orderNo) : null,
    status,
    statusClass: classifyOrderStatus(status),
    orderDate: new Date(orderDate).toISOString(),
    totalAmount,
    raw: row,
  };
}

/**
 * Collects every page implied by Total (max 100 per page). A changed Total, a
 * short/long page or an ID seen twice (rows shifted between pages) fails the
 * whole run: a partial list is never returned.
 */
export async function fetchAllOrderPages(
  transport: OrderTransport,
  params: { branchId: string; lastSyncDate: string; limit?: number; maxPages?: number; retryDelayMs?: number },
  state: ProviderCallState
) {
  const limit = params.limit ?? ORDER_PAGE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > ORDER_PAGE_LIMIT) throw new OpenOrderSyncError("orders_page_bound", "limit");
  const maxPages = params.maxPages ?? 50;
  const orders: OrderSummary[] = [];
  const seen = new Set<string>();
  let total: number | null = null;
  let pages = 0;
  for (let page = 1; ; page++) {
    try {
      if (page > maxPages) throw new OpenOrderSyncError("orders_page_bound");
      const json = await callProvider(transport, { kind: "page", page, limit, branchId: params.branchId, lastSyncDate: params.lastSyncDate }, state, params.retryDelayMs);
      const pageTotal = json.Total;
      if (typeof pageTotal !== "number" || !Number.isSafeInteger(pageTotal) || pageTotal < 0) throw new OpenOrderSyncError("orders_total_missing");
      if (total === null) total = pageTotal;
      else if (pageTotal !== total) throw new OpenOrderSyncError("orders_total_changed", `${total} -> ${pageTotal}`);
      if (!Array.isArray(json.Data)) throw new OpenOrderSyncError("orders_invalid_row", undefined, { reason: "page_data_not_array" });
      const expected = Math.min(limit, Math.max(0, total - (page - 1) * limit));
      if (json.Data.length !== expected) throw new OpenOrderSyncError("orders_page_count_mismatch", `page ${page} expected ${expected} got ${json.Data.length}`);
      pages++;
      for (const [rowIndex, row] of json.Data.entries()) {
        let order: OrderSummary;
        try { order = normalizeOrderSummary(row); }
        catch (error) { throw withDiagnostic(error, { stage: "page", page, rowIndex }); }
        if (seen.has(order.orderId)) throw new OpenOrderSyncError("orders_duplicate_id", order.orderId);
        seen.add(order.orderId);
        orders.push(order);
      }
      if (orders.length >= total) break;
    } catch (error) { throw withDiagnostic(error, { stage: "page", page }); }
  }
  if (orders.length !== total) throw new OpenOrderSyncError("orders_page_count_mismatch", "final");
  return { orders, total, pages };
}

export type OrderLine = {
  detailId: string;
  parentDetailId: string | null;
  additionId: string | null;
  itemId: string | null;
  itemName: string;
  unitName: string | null;
  quantity: number;
  price: number;
  amount: number;
  lineStatus: number | null;
  isOption: boolean;
  isOrphanOption: boolean;
  isCanceled: boolean;
};

/** Price, UnitPrice and Amount normalize to 0 when the POS did not send them. Only lines of THIS response whose
 * 0 the POS really sent are in here; a stored line read back from the DB never is. */
const sentFree = new WeakSet<OrderLine>();
export const ORDER_FREE_LINES_KEY = "orderFreeLines";
export const MAX_FREE_LINE_ORDERS = 20, MAX_FREE_LINES = 50;

/**
 * Optional evidence in the existing run manifest: the lines of Status 2 orders that are free in the POS itself.
 * Nothing is added without one, and an order beyond the limits is left out (unproven), never cut short.
 */
export function withFreeLines(manifest: Record<string, unknown>, orders: CollectedOrder[]) {
  if (Object.prototype.hasOwnProperty.call(manifest, ORDER_FREE_LINES_KEY)) return manifest;
  const found = orders.flatMap((order) => {
    const lines = order.status === 2 && !order.quarantineReason && !order.closureReceiptId && !order.mergeTargetOrderId
      ? (order.lines ?? []).filter((line) => sentFree.has(line)).map((line) => line.detailId) : [];
    return lines.length && lines.length <= MAX_FREE_LINES ? [{ orderId: order.orderId, lines }] : [];
  }).slice(0, MAX_FREE_LINE_ORDERS);
  return found.length ? { ...manifest, [ORDER_FREE_LINES_KEY]: { version: 1, orders: found } } : manifest;
}

function normalizeLine(row: unknown): OrderLine {
  if (!isObject(row)) throw new OpenOrderSyncError("order_detail_lines_missing", "line");
  const detailId = toId(pick(row, ["Id", "ID", "OrderDetailId", "OrderDetailID"]));
  const quantity = toFiniteNumber(row.Quantity);
  if (!detailId || quantity === null) throw new OpenOrderSyncError("order_detail_lines_missing", detailId || "line id");
  const parentDetailId = toId(pick(row, ["ParentId", "ParentID"])) || null;
  const additionId = toId(pick(row, ["AdditionId", "AdditionID", "InventoryItemAdditionID"])) || null;
  const itemName = pick(row, ["ItemName", "Name"]);
  const unitName = pick(row, ["UnitName"]);
  const line: OrderLine = {
    detailId,
    parentDetailId,
    additionId,
    itemId: toId(pick(row, ["ItemId", "ItemID"])) || null,
    itemName: typeof itemName === "string" ? itemName.trim() : "",
    unitName: typeof unitName === "string" ? unitName.trim() : null,
    quantity,
    price: toFiniteNumber(pick(row, ["Price", "UnitPrice"])) ?? 0,
    amount: toFiniteNumber(row.Amount) ?? 0,
    // Line Status is a separate POS field (probe: header 4 with every line 1). It is stored
    // raw and never used for order classification or line cancellation.
    lineStatus: toFiniteNumber(row.Status),
    isOption: Boolean(parentDetailId || additionId),
    isOrphanOption: false,
    // Quantity reduced to zero (or negative return lines) carries no current sale.
    isCanceled: quantity <= 0,
  };
  // Every price field the POS sent must be that 0: one it contradicts proves nothing.
  const prices = [row.Price, row.UnitPrice].filter((value) => value !== undefined && value !== null);
  if (quantity > 0 && prices.length && prices.every((value) => toFiniteNumber(value) === 0) && toFiniteNumber(row.Amount) === 0) sentFree.add(line);
  return line;
}

/**
 * Detail lines are de-duplicated by detail ID (identical repeats collapse, conflicting
 * repeats fail). Options/additions are lines with a parent or addition reference; an
 * option whose parent is absent is kept as an option and flagged, never promoted.
 */
export function normalizeOrderLines(rows: unknown): OrderLine[] {
  if (!Array.isArray(rows)) throw new OpenOrderSyncError("order_detail_lines_missing");
  const byId = new Map<string, { line: OrderLine; fingerprint: string }>();
  for (const row of rows) {
    const line = normalizeLine(row);
    const fingerprint = JSON.stringify(line);
    const existing = byId.get(line.detailId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new OpenOrderSyncError("order_detail_duplicate_line", line.detailId);
      if (!sentFree.has(line)) sentFree.delete(existing.line);
      continue;
    }
    byId.set(line.detailId, { line, fingerprint });
  }
  const lines = [...byId.values()].map((entry) => entry.line);
  for (const line of lines) {
    if (line.parentDetailId && !byId.has(line.parentDetailId)) line.isOrphanOption = true;
  }
  return lines;
}

export type CollectedOrder = OrderSummary & {
  businessDate: string;
  tableName: string | null;
  lines: OrderLine[] | null;
  /** Independent DB receipt evidence; status/ID remain last observed provider facts. */
  closureReceiptId?: number | null;
  closureConfirmedAt?: string | null;
  /** Set only with closureReceiptId: this order was merged in POS into that surviving order. */
  closureMergedIntoOrderId?: string | null;
  providerObservedAt?: string | null;
  /**
   * Read contract >= 4: a previously unfinished order that vanished without a provable
   * ending. Every other field is its last provider fact, never a fresh observation.
   */
  quarantinedAt?: string | null;
  /** Collector -> commit only ("vanished_unconfirmed"); the DB stores its own preserved row. */
  quarantineReason?: string | null;
  /**
   * DB read only (never sent to commit): for a Status 4 row without a TableName, the table the
   * provider last listed for this same order and date, and when. Past evidence, never current.
   */
  lastTableName?: string | null;
  lastTableObservedAt?: string | null;
  /**
   * Read contract >= 6: merged in POS into this order and not paid yet (a relation, never a
   * payment or an ending). Every other field is this order's last provider fact. After the
   * target's paid receipt closes it, the link is kept as history next to the closure.
   */
  mergeTargetOrderId?: string | null;
  mergeLinkedAt?: string | null;
  /** The target's TableName when the link was first verified (e.g. "BAR9, 2"). */
  mergeTargetTable?: string | null;
};

/** Applies GET orders/{id}: the detail must be the same order and carry OrderDetails. */
export function mergeOrderDetail(summary: OrderSummary, detailJson: unknown, cutoff: string): CollectedOrder {
  const data = isObject(detailJson) && isObject(detailJson.Data) ? detailJson.Data : null;
  if (!data) throw new OpenOrderSyncError("order_detail_mismatch", undefined,
    { reason: isObject(detailJson) && detailJson.Data != null ? "detail_data_invalid" : "detail_data_missing" });
  const detailSummary = normalizeOrderSummary(data);
  if (detailSummary.orderId !== summary.orderId) throw new OpenOrderSyncError("order_detail_mismatch", undefined, { reason: "detail_id_mismatch" });
  const tableName = pick(data, ["TableName"]);
  // The detail is newer than the list row: its status, amount and lines win.
  return {
    ...detailSummary,
    businessDate: calculateStoreBusinessDate(detailSummary.orderDate, cutoff),
    tableName: typeof tableName === "string" ? tableName : null,
    lines: normalizeOrderLines(pick(data, ["OrderDetails", "Details"])),
  };
}

export function summaryOnly(summary: OrderSummary, cutoff: string): CollectedOrder {
  return { ...summary, businessDate: calculateStoreBusinessDate(summary.orderDate, cutoff), tableName: null, lines: null };
}

export function orderLineTotals(lines: OrderLine[]) {
  const active = lines.filter((line) => !line.isCanceled);
  const menu = active.filter((line) => !line.isOption);
  return {
    menuLineCount: menu.length,
    optionLineCount: active.length - menu.length,
    itemQuantity: menu.reduce((sum, line) => sum + line.quantity, 0),
    lineAmount: active.reduce((sum, line) => sum + line.amount, 0),
    orphanOptionCount: active.filter((line) => line.isOrphanOption).length,
  };
}

/** Read-time diagnostics only: never remove Status 6 or use it as a cancellation rule. */
export function orderDetailReview(order: CollectedOrder & { lines: OrderLine[] }) {
  const totals = orderLineTotals(order.lines);
  return {
    orderId: order.orderId,
    orderNo: order.orderNo,
    headerAmount: order.totalAmount,
    lineAmount: totals.lineAmount,
    amountMismatch: totals.lineAmount !== order.totalAmount,
    // Status 6 has been observed but its menu-level meaning is still unverified.
    unverifiedLineStatusCount: order.lines.filter((line) => line.lineStatus === 6).length,
    orphanOptionCount: totals.orphanOptionCount,
  };
}

export type ReceiptLink = { orderId: string; receiptId: number; paymentStatus: number | null; isCanceled: boolean | null; businessDate?: string };

/** Receipt cancellation alone never proves order cancellation. Same/next business day only. */
export function singlePaidOrderReceipt(orderId: string, businessDate: string, receipts: ReceiptLink[]) {
  if (!toId(orderId)) return null;
  const matches = receipts.filter((receipt) => toId(receipt.orderId) === toId(orderId)
    && [businessDate, addStoreDays(businessDate, 1)].includes(receipt.businessDate ?? ""));
  const unique = new Map<number, ReceiptLink>();
  for (const receipt of matches) {
    if (!Number.isSafeInteger(receipt.receiptId) || receipt.receiptId <= 0) return null;
    const prior = unique.get(receipt.receiptId);
    if (prior && (prior.paymentStatus !== receipt.paymentStatus || prior.isCanceled !== receipt.isCanceled
      || prior.businessDate !== receipt.businessDate)) return null;
    unique.set(receipt.receiptId, receipt);
  }
  const active = [...unique.values()].filter((receipt) => !(receipt.isCanceled === true || receipt.paymentStatus === 4 || receipt.paymentStatus === 5));
  return active.length === 1 && active[0].paymentStatus === 3 ? active[0] : null;
}

export type UncertainReason =
  | "multiple_receipts"
  | "paid_without_receipt"
  | "unknown_status"
  | "open_without_lines"
  | "closure_evidence_changed"
  | "open_after_canceled_receipt"
  /** Quarantined: vanished from the POS without a provable ending (never open, never a sale). */
  | "vanished_unconfirmed";

export type ClassifiedOrders = {
  open: (CollectedOrder & { lines: OrderLine[] })[];
  uncertain: { orderId: string; orderNo: string | null; reason: UncertainReason; amount: number }[];
  converted: number;
  /** Merged in POS into another order whose single paid receipt contains it (already in paid sales once). */
  merged: number;
  /** Merged in POS into another listed order, not paid yet: its menu is in that order's amount. */
  mergedPending: number;
  canceled: number;
  receiptPending: number;
  receiptCanceled: number;
  otherBusinessDate: number;
  /** Raw POS order Status counts for the business date ("null" when absent). */
  statusCounts: Record<string, number>;
};

/**
 * Splits a snapshot for one business date against the receipts table (the paid-sales
 * source of truth). An order with a paid receipt is already in paid sales and is never
 * added again; anything that cannot be placed with certainty is reported, not summed.
 */
export function classifyOrdersForBusinessDate(
  orders: CollectedOrder[],
  receipts: ReceiptLink[],
  businessDate: string
): ClassifiedOrders {
  const links = new Map<string, ReceiptLink[]>();
  const receiptSeen = new Set<number>();
  for (const receipt of receipts) {
    const orderId = toId(receipt.orderId);
    if (!orderId || receiptSeen.has(receipt.receiptId)) continue;
    receiptSeen.add(receipt.receiptId);
    links.set(orderId, [...(links.get(orderId) ?? []), receipt]);
  }
  const result: ClassifiedOrders = { open: [], uncertain: [], converted: 0, merged: 0, mergedPending: 0, canceled: 0, receiptPending: 0, receiptCanceled: 0, otherBusinessDate: 0, statusCounts: {} };
  const liveTargets = new Set(orders.filter((order) => order.businessDate === businessDate && !order.mergeTargetOrderId
    && !order.closureMergedIntoOrderId && !order.quarantinedAt && classifyOrderStatus(order.status) !== "canceled").map((order) => toId(order.orderId)));
  for (const order of orders) {
    if (order.businessDate !== businessDate) {
      result.otherBusinessDate++;
      continue;
    }
    const statusKey = String(order.status);
    result.statusCounts[statusKey] = (result.statusCounts[statusKey] ?? 0) + 1;
    // Preserved last facts of a vanished order: neither a current open order nor a sale.
    // Any receipt it may have is counted once by the paid (receipt) source only.
    if (order.quarantinedAt) {
      result.uncertain.push({ orderId: order.orderId, orderNo: order.orderNo, reason: "vanished_unconfirmed", amount: order.totalAmount });
      continue;
    }
    // Pending merge link: counted once inside its target's amount, never as its own open order.
    if (order.mergeTargetOrderId && !order.closureReceiptId) {
      if (liveTargets.has(toId(order.mergeTargetOrderId))) result.mergedPending++;
      else result.uncertain.push({ orderId: order.orderId, orderNo: order.orderNo, reason: "closure_evidence_changed", amount: order.totalAmount });
      continue;
    }
    const linked = links.get(order.orderId) ?? [];
    // Persisted snapshots may still classify Status 3 as unknown. Raw header status
    // is authoritative for this policy; no migration or stored-data rewrite needed.
    const statusClass = classifyOrderStatus(order.status);
    const uncertain = (reason: UncertainReason) =>
      result.uncertain.push({ orderId: order.orderId, orderNo: order.orderNo, reason, amount: order.totalAmount });
    const classifyUnpaid = () => {
      if (statusClass === "open") {
        if (order.lines) result.open.push({ ...order, statusClass, lines: order.lines });
        else uncertain("open_without_lines");
      } else if (statusClass === "canceled") result.canceled++;
      else if (statusClass === "paid_candidate") uncertain("paid_without_receipt");
      else uncertain("unknown_status");
    };
    // A canceled receipt re-issued as a paid one (seen in production: status 4 + 3 on one
    // OrderId) is one sale. Only non-canceled receipts decide; two of those stay uncertain.
    const active = linked.filter((receipt) => !(receipt.isCanceled === true || receipt.paymentStatus === 4 || receipt.paymentStatus === 5));
    if (order.closureReceiptId && order.closureMergedIntoOrderId) {
      // Never counted as open again; the surviving order's receipt is the one sale.
      const target = links.get(toId(order.closureMergedIntoOrderId))?.filter(activeReceipt) ?? [];
      if (!active.length && target.length === 1 && target[0].receiptId === order.closureReceiptId && target[0].paymentStatus === 3) result.merged++;
      else uncertain("closure_evidence_changed");
      continue;
    }
    if (active.length > 1) uncertain("multiple_receipts");
    else if (active.length === 1) {
      if (active[0].paymentStatus === 3) result.converted++;
      else {
        result.receiptPending++;
        // Payment Status 1 is pending, not paid. Count the linked order's header
        // once (never add the receipt amount). Other receipt statuses stay excluded.
        if (order.closureReceiptId) uncertain("closure_evidence_changed");
        else if (active[0].paymentStatus === 1) classifyUnpaid();
      }
    } else if (linked.length > 0) {
      // Only canceled receipts: an order still open in POS may have been re-opened.
      if (statusClass === "open") uncertain("open_after_canceled_receipt");
      else result.receiptCanceled++;
    } else if (order.closureReceiptId) uncertain("closure_evidence_changed");
    else classifyUnpaid();
  }
  return result;
}

/**
 * Orders that were not finished in the previous snapshot (open or unverified status).
 * A verified merge closure is carried forward separately (its receipt is revalidated
 * every run) instead of re-reading a detail the POS no longer has.
 */
export function unfinishedOrderIds(previous: { orderId: string; statusClass: OrderStatusClass; status?: number | null;
  closureMergedIntoOrderId?: string | null }[]) {
  return previous.filter((order) => order.statusClass !== "paid_candidate" && order.statusClass !== "canceled"
    && order.status !== ORDER_STATUS_CANCELED && !order.closureMergedIntoOrderId).map((order) => toId(order.orderId)).filter(Boolean);
}

/** One CUKCUK receipt with the fields a merge proof needs (no customer data). */
export type MergeReceiptEvidence = ReceiptLink & {
  branchId: string | null;
  totalAmount: number | null;
  discountAmount: number | null;
  /** Raw header DiscountAmount / PromotionAmount / PromotionItemsAmount. */
  headerDiscounts: unknown[];
  /** Raw SAInvoiceDetails. */
  details: unknown;
  /** Raw header TableName (contract 6 only: a merge link's receipt must name the merged table). */
  tableName?: string | null;
  /** Receipt RefDate (contract 6 only: a merge link's payment cannot predate the merged orders). */
  refDate?: string | null;
};

/**
 * Merge proof contract. 1 (DB read contract 3/4): item-ID lines only, surviving order +
 * merged orders = receipt. 2 (DB read contract >= 6, migration 20261125123044): also exact
 * manual (no item ID) lines by name, and merge links (detectMergeLinks). Mirrors the DB.
 */
export type MergeProofVersion = 1 | 2;
/** First DB read contract that verifies version 2 proofs and stores merge links. */
export const MERGE_LINK_CONTRACT = 6;
const MERGE_RETRY_CONTRACT = 7;
type MergeRetryEvidence = { target: CollectedOrder; memberIds: string[]; paidTotal: number };

type MenuEntry = { item: string; price: number; quantity: number; amount: number };
type MenuMap = Map<string, MenuEntry>;
const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;
const isZeroOrAbsent = (value: unknown) => value === undefined || value === null || value === 0;
const blank = (value: unknown) => value === undefined || value === null || (typeof value === "string" && !value.trim());
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
/** Same as the DB btrim(x, E' \t\r\n'): no case folding or inner-space changes. */
const plainText = (value: unknown) => typeof value === "string" ? value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "") : "";
/** Manual menu key (contract 2). Item IDs are lowercase GUIDs, so the prefix cannot collide. */
const manualKey = (name: unknown) => { const text = plainText(name); return text ? `name:${text}` : null; };

/**
 * Sorted distinct table names of a POS TableName ("BAR9, 2" -> ["2", "BAR9"]), or null when
 * absent or when any part is empty or repeated. Mirrors the DB merge_table_tokens_v1.
 */
export function mergeTableTokens(name: unknown) {
  if (typeof name !== "string") return null;
  const tokens = name.split(",").map(plainText);
  if (tokens.some((token) => !token) || new Set(tokens).size !== tokens.length) return null;
  return tokens.sort();
}

function addMenu(menu: MenuMap, item: string, price: number, quantity: number, amount: number) {
  const key = `${item}|${round(price, 2)}`;
  const entry = menu.get(key) ?? { item, price: round(price, 2), quantity: 0, amount: 0 };
  entry.quantity = round(entry.quantity + quantity, 4);
  entry.amount = round(entry.amount + amount, 2);
  menu.set(key, entry);
}

/**
 * Menu of preserved snapshot orders by item and unit price, or null when any order lacks
 * lines, its header differs from its lines, or a non-canceled line is an option/addition/
 * child or malformed. Mirrors the DB merge_order_menu_v1 helper; with version 2 (DB
 * merge_order_menu_v2) a line without an item ID is keyed by its exact menu name instead.
 */
export function mergeOrderMenu(orders: CollectedOrder[], version: MergeProofVersion = 1) {
  const menu: MenuMap = new Map();
  for (const order of orders) {
    if (!Array.isArray(order.lines) || !finite(order.totalAmount)) return null;
    let sum = 0;
    for (const line of order.lines) {
      if (line.isCanceled === true) continue;
      const key = !blank(line.itemId) ? String(line.itemId).trim().toLowerCase() : version === 2 ? manualKey(line.itemName) : null;
      if (line.isOption || line.isOrphanOption || !blank(line.additionId) || !blank(line.parentDetailId) || !key
        || !finite(line.quantity) || !finite(line.price) || !finite(line.amount) || line.quantity <= 0 || line.price < 0
        || Math.abs(line.amount - line.quantity * line.price) > 0.005) return null;
      addMenu(menu, key, line.price, line.quantity, line.amount);
      sum += line.amount;
    }
    if (Math.abs(round(sum, 2) - order.totalAmount) > 0.005) return null;
  }
  return orders.length ? menu : null;
}

/**
 * Plain receipt menu, or null. Version 1 (DB merge_receipt_menu_v1): item lines only
 * (RefDetailType 1 with an ItemID). Version 2 (DB merge_receipt_menu_v2) also accepts a
 * manual line (RefDetailType 3, no ItemID, named) keyed by its exact name. Options,
 * additions, children, line promotions/discounts and any other line type stay rejected.
 */
export function mergeReceiptMenu(details: unknown, version: MergeProofVersion = 1) {
  if (!Array.isArray(details) || !details.length) return null;
  const menu: MenuMap = new Map();
  for (const line of details) {
    if (!isObject(line)) return null;
    const key = line.RefDetailType === 1 && typeof line.ItemID === "string" && !blank(line.ItemID) ? line.ItemID.trim().toLowerCase()
      : version === 2 && line.RefDetailType === 3 && blank(line.ItemID) ? manualKey(line.ItemName) : null;
    if (!key || !blank(line.ParentID) || !blank(line.InventoryItemAdditionID)
      || ![line.PromotionAmount, line.PromotionRate, line.DiscountRate, line.SAInvoicePromotionAmount].every(isZeroOrAbsent)
      || !finite(line.Quantity) || !finite(line.UnitPrice) || !finite(line.Amount) || line.Quantity <= 0 || line.UnitPrice < 0
      || Math.abs(line.Amount - line.Quantity * line.UnitPrice) > 0.005) return null;
    addMenu(menu, key, line.UnitPrice, line.Quantity, line.Amount);
  }
  return menu;
}

const menuWithin = (part: MenuMap, whole: MenuMap) => [...part].every(([key, entry]) => {
  const own = whole.get(key);
  return own && own.quantity >= entry.quantity && own.amount >= entry.amount;
});
const menuEqual = (a: MenuMap, b: MenuMap) => a.size === b.size
  && [...a].every(([key, entry]) => { const own = b.get(key); return own && own.quantity === entry.quantity && own.amount === entry.amount; });

/** The single table name of an order, or null (absent, composite or malformed). */
const singleTable = (order: CollectedOrder) => { const tokens = mergeTableTokens(order.tableName); return tokens?.length === 1 ? tokens[0] : null; };
const plainOpen = (order: CollectedOrder) => (order.statusClass === "open" || order.statusClass === "unknown") && order.status !== ORDER_STATUS_CANCELED;
const noEvidence = (order: CollectedOrder) => !order.closureReceiptId && !order.closureMergedIntoOrderId && !order.quarantinedAt
  && !order.quarantineReason && !order.mergeTargetOrderId;

export type MergeLink = { targetOrderId: string; targetTable: string };

/**
 * CUKCUK order merge, observed BEFORE payment (production 2026-11-24 #9081: table 2's order
 * merged into BAR9 at 22:12). A merge is a relation, never a payment. In ONE run, comparing the
 * previous committed snapshot with this run's complete listing:
 *
 * B. Into an existing order T (same id and start time in both snapshots, still open):
 *    T's TableName keeps all its previous tables and newly adds the vanished orders' tables;
 *    each added table has exactly one vanished candidate; T's menu now = T's previous menu + the
 *    candidates' menus exactly (item ID or exact manual name, price, quantity, amount, header).
 * C. Into a new order N (not in the previous snapshot): >= 2 vanished candidates whose single
 *    tables are exactly N's tables, one per table; N's menu and header = their sum exactly; N
 *    started no earlier than any of them.
 *
 * A candidate is a previously plain open order (never quarantined, linked or closed) whose
 * detail now answers without identity. Two targets claiming one candidate, a second vanished
 * order on a merged table, any option/addition/canceled-quantity or menu/amount difference ->
 * no link (the order follows the existing receipt proof / quarantine rules). Pure; the DB
 * (20261125123044 commit_v1) re-verifies every new link independently.
 */
export function detectMergeLinks(input: { businessDate: string; candidates: CollectedOrder[]; previousOrders: CollectedOrder[];
  listed: CollectedOrder[]; alsoVanished?: CollectedOrder[] }) {
  const previous = new Map(input.previousOrders.map((order) => [toId(order.orderId), order]));
  // Vanished in THIS run: previously plain (never quarantined, linked or closed). An older
  // quarantined order on the same table is unrelated to this merge and never a member.
  const fresh = [...input.candidates, ...(input.alsoVanished ?? [])].filter((order) => order.businessDate === input.businessDate && noEvidence(order));
  const vanishedByTable = new Map<string, number>();
  for (const order of fresh) {
    const table = singleTable(order);
    if (table) vanishedByTable.set(table, (vanishedByTable.get(table) ?? 0) + 1);
  }
  const eligible = input.candidates.filter((order) => fresh.includes(order) && plainOpen(order) && Array.isArray(order.lines) && singleTable(order));
  const groups: { link: MergeLink; members: string[] }[] = [];
  for (const target of input.listed) {
    const tables = mergeTableTokens(target.tableName);
    if (target.businessDate !== input.businessDate || !plainOpen(target) || !Array.isArray(target.lines) || !tables || tables.length < 2) continue;
    const before = previous.get(toId(target.orderId));
    let added: string[];
    if (before) {
      const old = mergeTableTokens(before.tableName);
      if (Date.parse(before.orderDate) !== Date.parse(target.orderDate) || before.businessDate !== input.businessDate || !plainOpen(before)
        || !noEvidence(before) || !Array.isArray(before.lines) || !old || !old.every((table) => tables.includes(table))) continue;
      added = tables.filter((table) => !old.includes(table));
    } else added = tables;
    const members = eligible.filter((order) => added.includes(singleTable(order)!));
    if (!members.length || (!before && (members.length < 2 || members.length !== tables.length))) continue;
    // Exactly one vanished order per merged table (none other on it), one member per table.
    if (members.some((order) => vanishedByTable.get(singleTable(order)!) !== 1)) continue;
    if (!before && members.some((order) => Date.parse(order.orderDate) > Date.parse(target.orderDate))) continue;
    const parts = before ? [before, ...members] : members;
    const expected = mergeOrderMenu(parts, 2);
    const actual = mergeOrderMenu([target], 2);
    if (!expected || !actual || !menuEqual(expected, actual)
      || Math.abs(parts.reduce((sum, order) => sum + order.totalAmount, 0) - target.totalAmount) > 0.005) continue;
    groups.push({ link: { targetOrderId: toId(target.orderId), targetTable: target.tableName! }, members: members.map((order) => toId(order.orderId)) });
  }
  // A member claimed by two targets voids both groups entirely.
  const uses = new Map<string, number>();
  for (const group of groups) for (const id of group.members) uses.set(id, (uses.get(id) ?? 0) + 1);
  const links = new Map<string, MergeLink>();
  for (const group of groups) if (group.members.every((id) => uses.get(id) === 1)) for (const id of group.members) links.set(id, group.link);
  return links;
}

/**
 * Stored links of ONE target stay valid only together: the target is listed and either still
 * open with every member's table in its TableName and ALL members' menus summed inside its menu
 * (two members with the same item need the target to hold both quantities), or already a
 * payment candidate (Status 4, no lines: the POS dropped them). Anything else releases every
 * member of that target (no member is picked by guess) and each follows the quarantine rules
 * (re-split, cancel, quantity change, re-change). Mirrors the DB commit_v1 carried-link check.
 */
export function mergeLinksStillValid(members: CollectedOrder[], target: CollectedOrder | undefined) {
  if (!members.length || !target || target.closureMergedIntoOrderId || target.mergeTargetOrderId || target.quarantineReason
    || members.some((member) => target.businessDate !== member.businessDate || !singleTable(member))) return false;
  if (Array.isArray(target.lines)) {
    const tables = mergeTableTokens(target.tableName);
    const own = mergeOrderMenu(members, 2), whole = mergeOrderMenu([target], 2);
    return plainOpen(target) && !!tables && members.every((member) => tables.includes(singleTable(member)!))
      && !!own && !!whole && menuWithin(own, whole);
  }
  return target.status === ORDER_STATUS_PAID_CANDIDATE;
}
/** One member alone (kept for callers comparing a single link). */
export const mergeLinkStillValid = (member: CollectedOrder, target: CollectedOrder | undefined) => mergeLinksStillValid([member], target);

/**
 * Payment of a linked merge: the target's single paid receipt (same/next business day, same
 * branch) names the member's table and is at least the members' amount, and no member has an
 * active receipt of its own. The menu was already verified when the link was made, so the
 * target's lines are not needed (receipt saved after the order reached Status 4).
 */
export function linkedMergeReceipt(input: { businessDate: string; branchId: string; targetOrderId: string; members: CollectedOrder[];
  receipts: MergeReceiptEvidence[]; target?: CollectedOrder; now?: number }) {
  const receipt = singlePaidOrderReceipt(input.targetOrderId, input.businessDate, input.receipts);
  const evidence = receipt && input.receipts.find((row) => row.receiptId === receipt.receiptId);
  const tables = mergeTableTokens(evidence?.tableName);
  // Same target identity (listed with this id and date) and a payment time after every merged
  // order started and not in the future (the DB rechecks with its own clock, later than ours).
  const paidAt = typeof evidence?.refDate === "string" ? Date.parse(evidence.refDate) : NaN;
  const starts = [...input.members, ...(input.target ? [input.target] : [])].map((order) => Date.parse(order.orderDate));
  if (!input.target || toId(input.target.orderId) !== toId(input.targetOrderId) || input.target.businessDate !== input.businessDate
    || !Number.isFinite(paidAt) || paidAt > (input.now ?? Date.now()) || starts.some((start) => !Number.isFinite(start) || paidAt < start)) return null;
  if (!evidence || evidence.branchId !== input.branchId || !tables || !finite(evidence.totalAmount)
    || input.members.some((member) => !tables.includes(singleTable(member) ?? "\u0000"))
    || evidence.totalAmount < input.members.reduce((sum, member) => sum + member.totalAmount, 0) - 0.005
    || input.receipts.some((row) => activeReceipt(row) && input.members.some((member) => toId(member.orderId) === toId(row.orderId)))) return null;
  return evidence.receiptId;
}

const activeReceipt = (receipt: ReceiptLink) => !(receipt.isCanceled === true || receipt.paymentStatus === 4 || receipt.paymentStatus === 5);

/** The DB captures a whole cohort, not a selectable subset of vanished orders. */
function retryMergedOrders(input: Parameters<typeof proveMergedOrders>[0], evidence: MergeRetryEvidence,
  listed: CollectedOrder[], cutoff: string, now: number) {
  const { target, memberIds, paidTotal } = evidence;
  const currentTarget = listed.find(order => order.orderId === target.orderId);
  const candidates = input.candidates;
  if (!currentTarget || currentTarget.status !== ORDER_STATUS_PAID_CANDIDATE || currentTarget.lines !== null
    || currentTarget.totalAmount !== paidTotal
    || currentTarget.businessDate !== input.businessDate || Date.parse(currentTarget.orderDate) !== Date.parse(target.orderDate)
    || !candidates.length || candidates.length !== memberIds.length
    || !candidates.every(order => memberIds.includes(order.orderId) && !!order.quarantinedAt && !order.mergeTargetOrderId)) return null;
  const parts = [target, ...candidates];
  const tables = mergeTableTokens(parts.map(order => singleTable(order) ?? "").join(","));
  if (!tables || (currentTarget.tableName && JSON.stringify(mergeTableTokens(currentTarget.tableName)) !== JSON.stringify(tables))) return null;
  if (listed.some(order => plainOpen(order) && mergeTableTokens(order.tableName)?.some(table => tables.includes(table)))) return null;
  const starts = parts.map(order => Date.parse(order.orderDate));
  if (!starts.every(Number.isFinite)) return null;
  const selectable = input.receipts.filter(receipt => receipt.orderId === target.orderId && receipt.businessDate === input.businessDate
    && receipt.branchId === input.branchId && receipt.paymentStatus === 3 && receipt.isCanceled === false
    && JSON.stringify(mergeTableTokens(receipt.tableName)) === JSON.stringify(tables)
    && typeof receipt.refDate === "string" && Date.parse(receipt.refDate) >= Math.max(...starts) && Date.parse(receipt.refDate) <= now
    && calculateStoreBusinessDate(receipt.refDate, cutoff) === input.businessDate);
  if (selectable.length !== 1) return null;
  const receipt = selectable[0];
  // Even a different candidate payment on a member's table can make attribution ambiguous.
  if (input.receipts.some(other => other.receiptId !== receipt.receiptId && other.businessDate === input.businessDate
    && other.branchId === input.branchId && other.paymentStatus === 3 && activeReceipt(other)
    && (typeof other.refDate !== "string" || Date.parse(other.refDate) >= Math.min(...starts))
    && mergeTableTokens(other.tableName)?.some(table => tables.includes(table)))) return null;
  const proof = proveMergedOrders({ ...input,
    previousOrders: input.previousOrders.map(order => order.orderId === target.orderId ? target : order) });
  return proof.size === memberIds.length && memberIds.every(id => proof.get(id)?.receiptId === receipt.receiptId
    && proof.get(id)?.targetOrderId === target.orderId) ? proof : null;
}

/**
 * CUKCUK order merge: merged orders vanish from the list and never get their own receipt.
 * A vanished order is closed only when exactly one combination of vanished orders plus one
 * surviving order (previous snapshot, still listed) equals, item by item, the single paid
 * receipt of that surviving order. Amount-only matches, discounts, options, unpaid or
 * duplicated receipts, other days/branches and any ambiguity stay unconfirmed.
 * Version 2 adds exact manual lines. A surviving order whose snapshot already holds the merged
 * menu is never matched here (it would count twice); that case is a merge link.
 */
export function proveMergedOrders(input: {
  businessDate: string; branchId: string; candidates: CollectedOrder[]; previousOrders: CollectedOrder[];
  listedIds: Set<string>; receipts: MergeReceiptEvidence[]; version?: MergeProofVersion;
}) {
  const version = input.version ?? 1;
  const days = [input.businessDate, addStoreDays(input.businessDate, 1)];
  const candidateIds = new Set(input.candidates.map((order) => toId(order.orderId)));
  const ownReceipt = new Set(input.receipts.filter(activeReceipt).map((receipt) => toId(receipt.orderId)));
  const pool = input.candidates.filter((order) => !ownReceipt.has(toId(order.orderId)) && order.businessDate === input.businessDate);
  const groups: { receiptId: number; targetOrderId: string; members: string[] }[] = [];
  const ambiguous = new Set<string>();
  for (const receipt of input.receipts) {
    const targetId = toId(receipt.orderId);
    const target = input.previousOrders.find((order) => toId(order.orderId) === targetId);
    if (!target || candidateIds.has(targetId) || !input.listedIds.has(targetId) || target.businessDate !== input.businessDate
      || receipt.paymentStatus !== 3 || receipt.isCanceled === true || !days.includes(receipt.businessDate ?? "")
      || receipt.branchId !== input.branchId || !isZeroOrAbsent(receipt.discountAmount) || !receipt.headerDiscounts.every(isZeroOrAbsent)
      || singlePaidOrderReceipt(targetId, input.businessDate, input.receipts)?.receiptId !== receipt.receiptId) continue;
    const receiptMenu = mergeReceiptMenu(receipt.details, version);
    const targetMenu = mergeOrderMenu([target], version);
    if (!receiptMenu || !targetMenu || !finite(receipt.totalAmount)
      || Math.abs([...receiptMenu.values()].reduce((sum, entry) => sum + entry.amount, 0) - receipt.totalAmount) > 0.005) continue;
    // What the surviving order alone does not explain; nothing may be left negative.
    const needed = new Map(receiptMenu);
    let explainable = true;
    for (const [key, entry] of targetMenu) {
      const left = needed.get(key);
      if (!left || left.quantity < entry.quantity || left.amount < entry.amount) { explainable = false; break; }
      const rest = { ...left, quantity: round(left.quantity - entry.quantity, 4), amount: round(left.amount - entry.amount, 2) };
      if (rest.quantity === 0 && rest.amount === 0) needed.delete(key); else needed.set(key, rest);
    }
    if (!explainable || !needed.size) continue;
    const fits = pool.map((order) => ({ order, menu: mergeOrderMenu([order], version) })).filter((entry) => entry.menu
      && [...entry.menu].every(([key, part]) => { const left = needed.get(key); return left && left.quantity >= part.quantity && left.amount >= part.amount; }));
    if (fits.length > 12) { // Too many look-alikes to rule out ambiguity: stay unconfirmed.
      for (const entry of fits) ambiguous.add(toId(entry.order.orderId));
      continue;
    }
    const solutions: CollectedOrder[][] = [];
    for (let mask = 1; mask < 1 << fits.length; mask++) {
      const group = fits.filter((_, index) => mask & (1 << index)).map((entry) => entry.order);
      const menu = mergeOrderMenu([target, ...group], version);
      if (!menu || !menuEqual(menu, receiptMenu)) continue;
      if (Math.abs([target, ...group].reduce((sum, order) => sum + order.totalAmount, 0) - receipt.totalAmount) > 0.005) continue;
      solutions.push(group);
    }
    if (solutions.length > 1) { // Several explanations: never pick one.
      for (const group of solutions) for (const order of group) ambiguous.add(toId(order.orderId));
    } else if (solutions.length === 1) {
      groups.push({ receiptId: receipt.receiptId, targetOrderId: targetId, members: solutions[0].map((order) => toId(order.orderId)) });
    }
  }
  // An order explained by two receipts, or by an ambiguous one, voids its whole group.
  const uses = new Map<string, number>();
  for (const group of groups) for (const id of group.members) uses.set(id, (uses.get(id) ?? 0) + 1);
  const proven = new Map<string, { receiptId: number; targetOrderId: string }>();
  for (const group of groups) {
    if (group.members.some((id) => ambiguous.has(id) || uses.get(id) !== 1)) continue;
    for (const id of group.members) proven.set(id, { receiptId: group.receiptId, targetOrderId: group.targetOrderId });
  }
  return proven;
}

export const MAX_VANISHED_CONFIRMATIONS = 20;
const CLEARED_QUARANTINE = { quarantinedAt: null, quarantineReason: null } as const;

/**
 * FULL collection of one business date — the only mode used. Incremental collection
 * (LastSyncDate near "now" to fetch only changed orders) is NOT used anywhere: the
 * 2026-11-09 read-only probe returned Total=0 for it, and nothing guarantees it returns
 * every changed order. LastSyncDate here is a fixed wide lower bound (24h before the
 * business day starts), never a cursor; membership comes from each order's own Date;
 * completeness comes from Total + page checks; every run replaces the snapshot.
 *
 * Termination is never inferred from absence. The probe showed finished (paid) orders
 * stay listed with Status=4, so an order unfinished in the previous snapshot that is
 * missing from a full list is re-read by ID; if that read cannot confirm it, the run
 * fails (orders_vanished_unconfirmed) and the previous snapshot is kept instead of
 * being overwritten by a false "0 open orders". A list where every order is finished
 * (or a day that never had orders) still commits a real 0.
 */
export async function collectOpenOrderSnapshot(
  transport: OrderTransport,
  input: { branchId: string; businessDate: string; windowFrom: string; cutoff: string; limit?: number; retryDelayMs?: number;
    previousUnfinishedIds?: string[]; previousOrders?: CollectedOrder[];
    loadReceiptEvidence?: () => Promise<ReceiptLink[]>;
    /** Only with a DB that revalidates merge proofs (read contract >= 3). */
    loadMergeReceiptEvidence?: () => Promise<MergeReceiptEvidence[]>;
    /** Only with a DB that verifies and preserves quarantined orders (read contract >= 4). */
    quarantineUnproven?: boolean;
    /** 2 only with a DB that verifies the same proof (read contract >= 5). */
    mergeProofVersion?: MergeProofVersion;
    mergeRetry?: MergeRetryEvidence;
    deadlineAt?: number; now?: () => number }
) {
  const windowStart = Date.parse(input.windowFrom);
  if (!Number.isFinite(windowStart)) throw new OpenOrderSyncError("orders_page_bound", "window");
  const state: ProviderCallState = { relogins: 0, maxRelogins: 1, deadlineAt: input.deadlineAt, now: input.now };
  const lastSyncDate = new Date(windowStart - 24 * 3600_000).toISOString();
  const listed = await fetchAllOrderPages(transport, { branchId: input.branchId, lastSyncDate, limit: input.limit, retryDelayMs: input.retryDelayMs }, state);
  const selected = listed.orders.filter((order) => calculateStoreBusinessDate(order.orderDate, input.cutoff) === input.businessDate);
  const orders: CollectedOrder[] = [];
  const unverifiedListings = new Map<string, ListingUncertainty>();
  let detailCount = 0;
  // Serial detail reads: CUKCUK rejects concurrent requests (102). Unverified statuses
  // (e.g. 7/8) are also read, so their menu lines exist once the mapping is confirmed;
  // until then they are reported as uncertain and the KPI is marked incomplete.
  for (const summary of selected) {
    if (summary.statusClass === "paid_candidate" || summary.statusClass === "canceled") {
      orders.push(summaryOnly(summary, input.cutoff));
      continue;
    }
    try {
      const detail = await callProvider(transport, { kind: "detail", orderId: summary.orderId }, state, input.retryDelayMs);
      detailCount++;
      const collected = mergeOrderDetail(summary, detail, input.cutoff);
      if (collected.orderDate !== summary.orderDate) unverifiedListings.set(summary.orderId, "listing_start_mismatch");
      orders.push(collected);
    } catch (error) { throw withDiagnostic(error, { stage: "detail" }); }
  }

  const listedIds = new Set(selected.map((order) => order.orderId));
  let receiptEvidence: Promise<ReceiptLink[]> | undefined;
  const loadLinks = async () => {
    assertWithinDeadline(state, OPEN_ORDERS_REQUEST_TIMEOUT_MS, "receipt_evidence");
    receiptEvidence ??= input.loadReceiptEvidence!();
    const links = await receiptEvidence;
    assertWithinDeadline(state, 0, "receipt_evidence");
    return links;
  };
  // A verified merge closure stays closed while its receipt is still the single paid
  // receipt of the surviving order and the merged order has none of its own (the DB
  // rechecks the receipt is unchanged). Otherwise it is rechecked like any vanished order.
  const recheck: string[] = [];
  for (const previous of input.previousOrders ?? []) {
    const id = toId(previous.orderId);
    if (!previous.closureMergedIntoOrderId || !previous.closureReceiptId || previous.businessDate !== input.businessDate || listedIds.has(id)) continue;
    let carried = false;
    if (input.loadMergeReceiptEvidence && input.loadReceiptEvidence) {
      try {
        const links = await loadLinks();
        carried = listedIds.has(toId(previous.closureMergedIntoOrderId))
          && singlePaidOrderReceipt(previous.closureMergedIntoOrderId, input.businessDate, links)?.receiptId === previous.closureReceiptId
          && !links.some((receipt) => toId(receipt.orderId) === id && activeReceipt(receipt));
      } catch (error) {
        if (error instanceof OpenOrderSyncError && error.code === "run_deadline_exceeded") throw error;
      }
    }
    if (carried) orders.push({ ...previous, raw: {} });
    else recheck.push(id);
  }
  const vanished = [...new Set([...(input.previousUnfinishedIds ?? []), ...recheck])].map(toId).filter((id) => id && !listedIds.has(id));
  if (vanished.length > MAX_VANISHED_CONFIRMATIONS) throw new OpenOrderSyncError("orders_vanished_unconfirmed", undefined,
    { stage: "vanished_limit", reason: "vanished_limit", vanishedCount: vanished.length, confirmedCount: 0 });
  let confirmedCount = 0;
  // Vanished orders whose detail cannot confirm an ending and that have no paid receipt of
  // their own: they may still be proven merged once all vanished orders are known.
  const mergeCandidates: { previous: CollectedOrder; context: OpenOrderDiagnosticContext }[] = [];
  // Vanished orders closed by their own paid receipt: they can make a merged table ambiguous.
  const receiptClosedVanished: CollectedOrder[] = [];
  for (const orderId of vanished) {
    let confirmed: CollectedOrder;
    try {
      const detail = await callProvider(transport, { kind: "detail", orderId }, state, input.retryDelayMs);
      detailCount++;
      const data = isObject(detail.Data) ? detail.Data : null;
      if (!data) throw new OpenOrderSyncError("order_detail_mismatch", undefined,
        { reason: detail.Data != null ? "detail_data_invalid" : "detail_data_missing" });
      const detailSummary = normalizeOrderSummary(data);
      // Validate identity/date before menu parsing, so absent lines cannot hide a
      // wrong-order response or a response outside this business day.
      if (detailSummary.orderId !== orderId) throw new OpenOrderSyncError("order_detail_mismatch", undefined, { reason: "vanished_id_mismatch" });
      if (calculateStoreBusinessDate(detailSummary.orderDate, input.cutoff) !== input.businessDate) {
        throw new OpenOrderSyncError("order_detail_mismatch", undefined, { reason: "vanished_business_date_mismatch" });
      }
      confirmed = mergeOrderDetail(detailSummary, detail, input.cutoff);
    } catch (error) {
      // Never repair provider Data.Id. Only missing identity/data may use an independent
      // paid receipt; wrong identity/date and provider errors remain hard failures.
      const missingIdentity = error instanceof OpenOrderSyncError
        && ["order_id_missing", "detail_data_missing"].includes(error.diagnostic?.reason ?? "");
      const previous = input.previousOrders?.find((order) => toId(order.orderId) === orderId);
      if (missingIdentity && input.loadReceiptEvidence && previous?.businessDate === input.businessDate
        && Number.isFinite(Date.parse(previous.orderDate)) && calculateStoreBusinessDate(previous.orderDate, input.cutoff) === input.businessDate
        && Number.isFinite(previous.totalAmount) && previous.totalAmount >= 0 && (previous.lines === null || Array.isArray(previous.lines))) {
        try {
          assertWithinDeadline(state, OPEN_ORDERS_REQUEST_TIMEOUT_MS, "receipt_evidence");
          receiptEvidence ??= input.loadReceiptEvidence();
          const receipt = singlePaidOrderReceipt(orderId, input.businessDate, await receiptEvidence);
          assertWithinDeadline(state, 0, "receipt_evidence");
          if (receipt) {
            // A proof ends a previous quarantine: never resend its stored quarantine fields.
            orders.push({ ...previous, raw: {}, closureReceiptId: receipt.receiptId, closureMergedIntoOrderId: null, ...CLEARED_QUARANTINE });
            receiptClosedVanished.push(previous);
            confirmedCount++;
            continue;
          }
        } catch (evidenceError) {
          if (evidenceError instanceof OpenOrderSyncError && evidenceError.code === "run_deadline_exceeded") throw evidenceError;
          // An unavailable receipt read is not evidence. Keep the original missing-ID failure.
        }
      }
      const context: OpenOrderDiagnosticContext = { ...(error instanceof OpenOrderSyncError ? error.diagnostic : {}),
        stage: "vanished_detail", vanishedCount: vanished.length, confirmedCount,
        ...(error instanceof OpenOrderSyncError ? {} : { reason: "unexpected_error" as const }),
        causeCode: error instanceof OpenOrderSyncError ? error.code : undefined };
      if (error instanceof OpenOrderSyncError && error.code === "run_deadline_exceeded") throw withDiagnostic(error, context);
      // Only a successful detail response without an order identity may be explained by a merge:
      // missing Id/Data, or the empty GUID the POS returns for a merged-away order (production
      // 2026-11-14: order_id_invalid / orders_invalid_row). Provider/HTTP failures, timeouts,
      // malformed (non-GUID) Ids and wrong identity/day responses stay hard failures.
      const mergeEligible = Boolean(input.loadMergeReceiptEvidence) && error instanceof OpenOrderSyncError
        && (missingIdentity || (error.emptyIdentity === true && error.diagnostic?.reason === "order_id_invalid"))
        && previous?.businessDate === input.businessDate && Array.isArray(previous.lines);
      if (mergeEligible && previous) { mergeCandidates.push({ previous, context }); continue; }
      throw new OpenOrderSyncError("orders_vanished_unconfirmed", undefined, context);
    }
    if (confirmed.orderId !== orderId || confirmed.businessDate !== input.businessDate) {
      throw new OpenOrderSyncError("orders_vanished_unconfirmed", undefined, { stage: "vanished_detail",
        reason: confirmed.orderId !== orderId ? "vanished_id_mismatch" : "vanished_business_date_mismatch",
        vanishedCount: vanished.length, confirmedCount });
    }
    orders.push(confirmed);
    // An unfinished order found by ID alone has ambiguous listing/placement evidence.
    if (confirmed.statusClass === "open" || confirmed.statusClass === "unknown") unverifiedListings.set(orderId, "listing_absent");
    confirmedCount++;
  }
  const quarantined: OpenOrderDiagnosticContext[] = [];
  if (mergeCandidates.length) {
    let proven = new Map<string, { receiptId: number; targetOrderId: string }>();
    let evidenceRead = false;
    let receipts: MergeReceiptEvidence[] = [];
    try {
      assertWithinDeadline(state, OPEN_ORDERS_REQUEST_TIMEOUT_MS, "merge_evidence");
      receipts = await input.loadMergeReceiptEvidence!();
      assertWithinDeadline(state, 0, "merge_evidence");
      evidenceRead = true;
    } catch (error) {
      if (error instanceof OpenOrderSyncError && error.code === "run_deadline_exceeded") throw error;
      // An unavailable receipt read is not evidence. Keep the original vanished failure.
    }
    // Merge links (contract 6): relations observed before payment, resolved first.
    const settled = new Set<string>();
    if (input.mergeProofVersion === 2) {
      const listed = orders.filter((order) => listedIds.has(order.orderId));
      const listedById = new Map(listed.map((order) => [toId(order.orderId), order]));
      // 1. Stored links: revalidated per target as one group against the latest listing, closed by
      //    the target's receipt. A link already closed by a receipt that was since canceled or
      //    reissued is rechecked here too: closed again by the new single paid receipt, otherwise
      //    back to payment confirmation (pending link), never a payment and never a quarantine of
      //    a once-closed order (which the DB rejects for the whole run).
      const byTarget = new Map<string, CollectedOrder[]>();
      for (const { previous } of mergeCandidates) {
        if (!previous.mergeTargetOrderId || (previous.closureReceiptId
          && toId(previous.closureMergedIntoOrderId ?? "") !== toId(previous.mergeTargetOrderId))) continue;
        const targetId = toId(previous.mergeTargetOrderId);
        byTarget.set(targetId, [...(byTarget.get(targetId) ?? []), previous]);
      }
      for (const [targetId, members] of byTarget) {
        const target = listedById.get(targetId);
        if (!mergeLinksStillValid(members, target)) continue; // all released: quarantine rules below
        const receiptId = evidenceRead ? linkedMergeReceipt({ businessDate: input.businessDate, branchId: input.branchId,
          targetOrderId: targetId, members, receipts, target }) : null;
        for (const member of members) {
          settled.add(toId(member.orderId));
          orders.push(receiptId
            ? { ...member, raw: {}, closureReceiptId: receiptId, closureMergedIntoOrderId: targetId, ...CLEARED_QUARANTINE }
            : { ...member, raw: {}, closureReceiptId: null, closureMergedIntoOrderId: null, ...CLEARED_QUARANTINE });
          confirmedCount++;
        }
      }
      // 2. New links observed in this run (B: into an existing order, C: into a new order).
      const links = detectMergeLinks({ businessDate: input.businessDate, previousOrders: input.previousOrders ?? [], listed,
        candidates: mergeCandidates.map((candidate) => candidate.previous).filter((order) => !settled.has(toId(order.orderId))),
        alsoVanished: receiptClosedVanished });
      for (const { previous } of mergeCandidates) {
        const link = links.get(toId(previous.orderId));
        if (!link || settled.has(toId(previous.orderId))) continue;
        settled.add(toId(previous.orderId));
        orders.push({ ...previous, raw: {}, closureReceiptId: null, closureMergedIntoOrderId: null, ...CLEARED_QUARANTINE,
          mergeTargetOrderId: link.targetOrderId, mergeTargetTable: link.targetTable, mergeLinkedAt: null });
        confirmedCount++;
      }
    }
    const remaining = mergeCandidates.filter((candidate) => !settled.has(toId(candidate.previous.orderId)));
    if (evidenceRead) {
      const proofInput: Parameters<typeof proveMergedOrders>[0] = { businessDate: input.businessDate, branchId: input.branchId,
        candidates: remaining.map((candidate) => candidate.previous), previousOrders: input.previousOrders ?? [], listedIds, receipts,
        version: input.mergeProofVersion ?? 1 };
      proven = proveMergedOrders(proofInput);
      if (!proven.size && input.mergeRetry && settled.size === 0 && receiptClosedVanished.length === 0) {
        const listed = orders.filter(order => listedIds.has(order.orderId));
        proven = retryMergedOrders(proofInput, input.mergeRetry, listed, input.cutoff, (input.now ?? Date.now)()) ?? proven;
      }
    }
    for (const candidate of remaining) {
      const proof = proven.get(toId(candidate.previous.orderId));
      if (!proof) {
        // Partial collection (read contract >= 4): the full list was complete and valid and
        // the POS answered successfully that this order has no identity any more, but no
        // receipt proves how it ended. Keep its last facts as quarantined instead of failing
        // every other order. An unreadable receipt source still fails the run.
        if (input.quarantineUnproven && evidenceRead) {
          // A released merge link (re-split, cancel, re-change) is never resent as a link.
          orders.push({ ...candidate.previous, raw: {}, closureReceiptId: null, closureMergedIntoOrderId: null,
            mergeTargetOrderId: null, quarantineReason: "vanished_unconfirmed" });
          quarantined.push(candidate.context);
          continue;
        }
        throw new OpenOrderSyncError("orders_vanished_unconfirmed", undefined, { ...candidate.context, confirmedCount });
      }
      // Preserved provider facts plus independent evidence; never a synthesized Status 4.
      // A previously quarantined order (2026-11-24) must not carry its stored quarantine fields
      // into the payload: the DB counts quarantineReason against the manifest.
      orders.push({ ...candidate.previous, raw: {}, closureReceiptId: proof.receiptId, closureMergedIntoOrderId: proof.targetOrderId,
        mergeTargetOrderId: null, ...CLEARED_QUARANTINE });
      confirmedCount++;
    }
  }
  return {
    orders,
    quarantined,
    unverifiedListings,
    manifest: {
      businessDate: input.businessDate,
      mode: "full",
      lastSyncDate,
      total: listed.total,
      pages: listed.pages,
      enumeratedCount: listed.orders.length,
      selectedCount: selected.length,
      previousUnfinishedCount: input.previousUnfinishedIds?.length ?? 0,
      vanishedConfirmedCount: vanished.length,
      detailCount,
      relogins: state.relogins,
      // Only sent to read contract >= 4, whose commit requires it to match the payload.
      ...(input.quarantineUnproven ? { quarantinedCount: quarantined.length } : {}),
    },
  };
}

/**
 * The only RPC names the server calls: public SECURITY INVOKER wrappers (service_role
 * only) over the private SECURITY DEFINER functions (docs/sql/pos-open-orders-v1-draft.sql).
 */
export const OPEN_ORDERS_RPC = {
  claim: "pos_open_orders_claim",
  commit: "pos_open_orders_commit",
  fail: "pos_open_orders_fail",
  read: "pos_open_orders_read",
} as const;

/** Error messages raised by the internal functions; passed through unchanged. */
export const OPEN_ORDERS_DB_ERRORS = [
  "open_orders_lease_lost",
  "open_orders_payload_invalid",
  "open_orders_run_conflict",
  "open_orders_scope_invalid",
  "open_orders_business_date_out_of_range",
  "open_orders_vanished",
] as const;

/** Maps a Supabase RPC error to a safe code (no SQL detail leaves the server). */
export function openOrdersRpcErrorCode(error: { message?: string; code?: string }) {
  const message = error.message ?? "";
  if ((OPEN_ORDERS_DB_ERRORS as readonly string[]).includes(message)) return message;
  if (error.code === "42501") return "open_orders_permission_denied";
  if (error.code === "PGRST202" || error.code === "42883") return "open_orders_rpc_missing";
  return "open_orders_persistence_failed";
}

export type OpenOrderRpc = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
export type OpenOrderCommitted = (runId: string) => void;

/**
 * Claim -> collect -> commit, or record the failure. The DB claim is the single
 * run lock (one active lease per scope) and also throttles: a fresh success makes
 * extra triggers return without calling CUKCUK.
 */
export async function runOpenOrderSync(
  deps: { rpc: OpenOrderRpc; transport: OrderTransport; uuid: () => string; now?: () => number;
    onDiagnostic?: (diagnostic: OpenOrderSyncDiagnostic) => void;
    onCommitted?: OpenOrderCommitted;
    loadReceiptEvidence?: (businessDate: string) => Promise<ReceiptLink[]>;
    loadMergeReceiptEvidence?: (businessDate: string) => Promise<MergeReceiptEvidence[]> },
  input: { scope: string; branchId: string; businessDate: string; windowFrom: string; cutoff: string; limit?: number; retryDelayMs?: number }
): Promise<Record<string, unknown>> {
  const now = deps.now ?? Date.now;
  const runId = deps.uuid();
  const ownerToken = deps.uuid();
  const claim = await deps.rpc(OPEN_ORDERS_RPC.claim, {
    p_run_id: runId, p_owner_token: ownerToken, p_scope: input.scope, p_branch_id: input.branchId, p_business_date: input.businessDate,
  });
  if (claim.status !== "collecting") return claim;
  // The DB lease started at claim; the app deadline is measured from the same point.
  const deadlineAt = now() + OPEN_ORDERS_RUN_BUDGET_MS;
  try {
    // The previous snapshot of this date decides which orders must still be accounted for.
    const previous = await deps.rpc(OPEN_ORDERS_RPC.read, { p_scope: input.scope, p_business_date: input.businessDate });
    const previousOrders = Array.isArray(previous?.orders) ? (previous.orders as CollectedOrder[]) : [];
    const contract = previous?.recoveryContractVersion;
    const retryEnabled = typeof contract === "number" && contract >= MERGE_RETRY_CONTRACT;
    assertWithinDeadline({ relogins: 0, maxRelogins: 0, deadlineAt, now }, OPEN_ORDERS_REQUEST_TIMEOUT_MS, "login");
    await deps.transport.login();
    const mergeEvidence = typeof contract === "number" && contract >= 3 && deps.loadReceiptEvidence && deps.loadMergeReceiptEvidence;
    const { orders, manifest, quarantined, unverifiedListings } = await collectOpenOrderSnapshot(deps.transport, {
      ...input, previousOrders, previousUnfinishedIds: unfinishedOrderIds(previousOrders), deadlineAt, now,
      // Old commit RPCs ignore unknown JSON fields: never send receipt fallback to
      // an unupgraded DB that cannot preserve/validate its independent evidence.
      // Contract 2 validates single-order receipts; 3 also revalidates merge proofs;
      // 4 also verifies quarantined orders (an older DB would store them as fresh rows).
      loadReceiptEvidence: typeof contract === "number" && contract >= 2 && deps.loadReceiptEvidence
        ? () => deps.loadReceiptEvidence!(input.businessDate) : undefined,
      loadMergeReceiptEvidence: mergeEvidence ? () => deps.loadMergeReceiptEvidence!(input.businessDate) : undefined,
      quarantineUnproven: Boolean(mergeEvidence) && typeof contract === "number" && contract >= 4,
      // Contract 6 commits verify manual lines and merge links; an older DB would reject such a
      // proof (or store a link as a fresh open row), so it keeps the version 1 proof only.
      mergeProofVersion: mergeEvidence && typeof contract === "number" && contract >= MERGE_LINK_CONTRACT ? 2 : 1,
      mergeRetry: retryEnabled && mergeEvidence && previous.mergeRetry ? previous.mergeRetry as MergeRetryEvidence : undefined,
    });
    // Raw provider rows (customer names/phones) are not persisted.
    const payload = orders.map((order) => ({
      orderId: order.orderId, orderNo: order.orderNo, status: order.status, statusClass: order.statusClass,
      orderDate: order.orderDate, businessDate: order.businessDate, totalAmount: order.totalAmount,
      tableName: order.tableName, lines: order.lines,
      ...(order.closureReceiptId ? { closureReceiptId: order.closureReceiptId } : {}),
      ...(order.closureReceiptId && order.closureMergedIntoOrderId ? { closureMergedIntoOrderId: order.closureMergedIntoOrderId } : {}),
      ...(order.quarantineReason ? { quarantineReason: order.quarantineReason } : {}),
      // Pending merge link only (the DB keeps a closed link's history itself).
      ...(order.mergeTargetOrderId && !order.closureReceiptId ? { mergeTargetOrderId: order.mergeTargetOrderId } : {}),
    }));
    // Diagnostic only: compares against the previous committed snapshot after every decision
    // above is final; it never changes the payload, and a builder error never fails the run.
    const manifestWithChanges = withOrderChangeLog(manifest, () => buildOrderChangeLog({
      runId, detectedAt: new Date(now()).toISOString(), businessDate: input.businessDate, previousOrders, orders,
    }));
    const observedManifest = typeof contract === "number" && contract >= MERGE_LINK_CONTRACT
      ? withItemObservations(manifestWithChanges, () => deadlineAt - now(), (checkpoint) => buildItemObservations({
        businessDate: input.businessDate, windowFrom: input.windowFrom,
        baseline: { orders: Array.isArray(previous.orders) ? previousOrders : null, sync: previous.sync },
        orders, unverifiedListings, detectedAt: now(), staleAfterMs: DEFAULT_STALE_AFTER_MS,
      }, checkpoint))
      : manifestWithChanges;
    const evidenceManifest = withFreeLines(observedManifest, orders);
    let commitManifest: Record<string, unknown> = retryEnabled ? { ...evidenceManifest, mergeRetryVersion: 1 } : evidenceManifest;
    const scopedReservationEvidence = Boolean(deps.onCommitted) && previous.reservationScopeVersion === 1;
    const baselineSync = previous.sync as { lastSuccessAt?: unknown } | null | undefined;
    if (scopedReservationEvidence) {
      commitManifest = { ...commitManifest, reservationScopeVersion: 1 };
    }
    if (deps.onCommitted && (scopedReservationEvidence || !quarantined.length) && Array.isArray(previous.orders)) {
      try {
        const known = new Set(previousOrders.map(order => order.orderId));
        const fresh = orders.filter(order => order.businessDate === input.businessDate && order.statusClass === "open"
          && !order.quarantineReason && !order.mergeTargetOrderId && !known.has(order.orderId));
        if (fresh.length > 0 && fresh.length <= 200) {
          commitManifest = { ...commitManifest,
            ...(scopedReservationEvidence ? { reservationBaselineFinishedAt: baselineSync?.lastSuccessAt } : {}),
            reservationNewOrders: fresh.map(({ orderId, orderDate, tableName }) => ({ orderId, orderDate, tableName })) };
        }
      } catch { /* Optional evidence never fails collection. */ }
    }
    const committed = await deps.rpc(OPEN_ORDERS_RPC.commit, {
      p_run_id: runId, p_owner_token: ownerToken, p_manifest: commitManifest,
      p_orders: payload,
    });
    if (quarantined.length) {
      // Committed, but partial: the same fixed fields as a failure diagnostic, never IDs.
      try {
        const first = quarantined[0];
        deps.onDiagnostic?.({ ...syncFailureDiagnostic(new OpenOrderSyncError("orders_vanished_unconfirmed", undefined, first),
          "orders_vanished_quarantined"), quarantinedCount: quarantined.length });
      } catch { /* Diagnostics never change the run outcome. */ }
    }
    // For upgraded DBs, only the commit can attest the final quarantine scope.
    const reservationCanObserve = scopedReservationEvidence ? committed.reservationScopeReady === true
      : !quarantined.length && !(Number(committed.quarantined) > 0);
    if (deps.onCommitted && committed.status === "committed" && committed.replay !== true && reservationCanObserve) {
      try { deps.onCommitted(runId); } catch { /* An observer cannot fail a committed collection. */ }
    }
    return committed;
  } catch (error) {
    // DB guard codes (e.g. open_orders_vanished from commit) are kept; anything else is generic.
    const code = error instanceof OpenOrderSyncError
      ? error.code
      : error instanceof Error && /^open_orders_[a-z_]{1,40}$/.test(error.message) ? error.message : "collection_failed";
    try {
      await deps.rpc(OPEN_ORDERS_RPC.fail, { p_run_id: runId, p_owner_token: ownerToken, p_code: code });
    } catch {
      /* The lease expires on its own; the last good snapshot stays marked by its time. */
    }
    try { deps.onDiagnostic?.(syncFailureDiagnostic(error, code)); } catch { /* Diagnostics never change the run outcome. */ }
    return { status: "failed", code };
  }
}

export type OpenOrderSyncState = {
  businessDate: string;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastErrorCode: string | null;
};

export type OpenOrderKpiStatus = "not_enabled" | "closed" | "unavailable" | "incomplete" | "stale" | "ok";

/** The latest attempt could not confirm that previously unfinished orders ended. */
export const INCOMPLETE_SYNC_CODES = new Set(["orders_vanished_unconfirmed", "open_orders_vanished"]);

export type OpenOrderKpi = {
  status: OpenOrderKpiStatus;
  businessDate: string;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastErrorCode: string | null;
  ageSeconds: number | null;
  paid: { amount: number; receiptCount: number };
  open: { amount: number; orderCount: number; menuLineCount: number; optionLineCount: number; itemQuantity: number } | null;
  uncertain: { orderCount: number; amount: number; reasons: Partial<Record<UncertainReason, number>> } | null;
  provisional: { amount: number; count: number; averageAmount: number } | null;
  /** Open-order menu diagnostics, separate from excluded uncertain order amounts. */
  detailWarnings: ReturnType<typeof orderDetailReview>[] | null;
  /**
   * True only for status "ok" with no uncertain order and no option line whose parent is
   * missing, no detail amount mismatch and no unverified Status 6 line.
   * Header-based Status=1/3 estimates remain included when only menu details need review.
   */
  complete: boolean;
  statusCounts: Record<string, number> | null;
  /**
   * Status "ok" only: orders kept from an earlier observation because they vanished without
   * a provable ending (partial collection). Excluded from open and provisional amounts.
   */
  quarantinedOrderCount: number | null;
};

/**
 * Daily KPI contract. Paid values are the existing receipt-based numbers, unchanged.
 * Open estimates exist only for the live, unclosed business date with a fresh,
 * successful snapshot; otherwise they are null (never 0) with the last good time.
 */
export function buildOpenOrderKpi(input: {
  enabled: boolean;
  businessDate: string;
  isLiveBusinessDay: boolean;
  isClosed: boolean;
  paid: { amount: number; receiptCount: number };
  sync: OpenOrderSyncState | null;
  classified: ClassifiedOrders | null;
  now: Date;
  staleAfterMs?: number;
}): OpenOrderKpi {
  const sync = input.sync && input.sync.businessDate === input.businessDate ? input.sync : null;
  const lastSuccessAt = sync?.lastSuccessAt ?? null;
  const ageMs = lastSuccessAt ? input.now.getTime() - Date.parse(lastSuccessAt) : null;
  const base = {
    businessDate: input.businessDate,
    lastSuccessAt,
    lastAttemptAt: sync?.lastAttemptAt ?? null,
    lastErrorCode: sync?.lastErrorCode ?? null,
    ageSeconds: ageMs === null || !Number.isFinite(ageMs) ? null : Math.max(0, Math.round(ageMs / 1000)),
    paid: input.paid,
    open: null,
    uncertain: null,
    provisional: null,
    detailWarnings: null,
    complete: false,
    statusCounts: null,
    quarantinedOrderCount: null,
  };
  if (!input.enabled) return { ...base, status: "not_enabled" };
  // After close (or for any non-live date) the estimate is never added to confirmed sales.
  if (input.isClosed || !input.isLiveBusinessDay) return { ...base, status: "closed" };
  if (!sync || !lastSuccessAt || !input.classified || ageMs === null || !Number.isFinite(ageMs)) return { ...base, status: "unavailable" };
  // last_error_code is cleared on every success, so a vanished code means the newest
  // attempt failed to confirm order endings: the older snapshot is not shown as current.
  if (sync.lastErrorCode && INCOMPLETE_SYNC_CODES.has(sync.lastErrorCode)) return { ...base, status: "incomplete" };
  if (ageMs > (input.staleAfterMs ?? DEFAULT_STALE_AFTER_MS)) return { ...base, status: "stale" };

  const detailWarnings = input.classified.open.map(orderDetailReview).filter(
    (review) => review.amountMismatch || review.unverifiedLineStatusCount > 0 || review.orphanOptionCount > 0
  );
  const open = input.classified.open.reduce(
    (sum, order) => {
      const totals = orderLineTotals(order.lines);
      sum.amount += order.totalAmount;
      sum.orderCount += 1;
      sum.menuLineCount += totals.menuLineCount;
      sum.optionLineCount += totals.optionLineCount;
      sum.itemQuantity += totals.itemQuantity;
      return sum;
    },
    { amount: 0, orderCount: 0, menuLineCount: 0, optionLineCount: 0, itemQuantity: 0 }
  );
  const reasons: Partial<Record<UncertainReason, number>> = {};
  for (const item of input.classified.uncertain) reasons[item.reason] = (reasons[item.reason] ?? 0) + 1;
  const count = input.paid.receiptCount + open.orderCount;
  const amount = input.paid.amount + open.amount;
  return {
    ...base,
    status: "ok",
    open,
    uncertain: {
      orderCount: input.classified.uncertain.length,
      amount: input.classified.uncertain.reduce((sum, item) => sum + item.amount, 0),
      reasons,
    },
    provisional: { amount, count, averageAmount: count > 0 ? Math.round(amount / count) : 0 },
    detailWarnings,
    complete: input.classified.uncertain.length === 0 && detailWarnings.length === 0,
    statusCounts: input.classified.statusCounts,
    quarantinedOrderCount: reasons.vanished_unconfirmed ?? 0,
  };
}
