import type { CollectedOrder, OrderLine, ReceiptLink } from "../pos/cukcuk/open-orders-core.ts";

/**
 * POS order Status 2 is missing from CUKCUK's documented order states, so it never proves anything by
 * itself. Observed 2026-12-23..31: orders with an issued bill left Status 1/3 when their items changed,
 * then returned to 3 or went to 4. What can be verified is the bill: every bill line carries the POS
 * order line it was issued for (OrderDetailID). This module compares one such order with its single
 * active bill, line by line. It never proves a payment, an ending or a vacancy.
 */
export const ORDER_STATUS_UNDOCUMENTED = 2;
const ORDER_RECEIPT_PAID = 3;

export type BillLine = { orderDetailId: string | null; itemId: string | null; additionId: string | null;
  quantity: number | null; price: number | null; amount: number | null; discount: number | null; canceled: boolean };
export type BillRow = { receiptId: number; number: string | null; paymentStatus: number | null; isCanceled: boolean | null;
  refDate: string | null; receivedAmount: number | null;
  /** Before VAT, same basis as an order header. */
  itemAmount: number | null; finalAmount: number | null;
  /** Corrected by hand in the app: its lines are no longer the POS bill. */
  modified: boolean; lines: BillLine[] };
export type BillReviewReason = "no_bill" | "bill_canceled" | "multiple_bills" | "bill_mismatch" | "partial_payment"
  | "items_changed" | "paid_remaining" | "unavailable";
/** Display evidence of one order. unbilled: the order holds items its bill does not. same: exactly the bill. */
export type OrderBill = { relation: "unbilled" | "same" | "review"; reason?: BillReviewReason;
  receiptId?: number; number?: string | null; issuedAt?: string | null;
  itemAmount?: number | null; finalAmount?: number | null; unbilledAmount?: number };

const id = (value: string | null | undefined) => value?.trim().toLowerCase() ?? "";
const near = (a: number, b: number) => Math.abs(a - b) <= 0.005;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
export const activeBill = (receipt: { isCanceled: boolean | null; paymentStatus: number | null }) =>
  !(receipt.isCanceled === true || receipt.paymentStatus === 4 || receipt.paymentStatus === 5);

/** An ordinary Status 2 order still listed at a table. Merge, closure and quarantine rules stay separate. */
export const billReviewOrder = (order: CollectedOrder, businessDate: string) => order.businessDate === businessDate
  && order.status === ORDER_STATUS_UNDOCUMENTED && !!order.tableName?.trim() && !order.quarantinedAt
  && !order.closureReceiptId && !order.closureMergedIntoOrderId && !order.mergeTargetOrderId;

/** Bills worth reading: normally none, so an ordinary board costs no extra read. */
export function billReceiptIds(orders: CollectedOrder[], receipts: ReceiptLink[], businessDate: string) {
  const ids = new Set<number>();
  for (const order of orders) {
    if (!billReviewOrder(order, businessDate) || !order.lines?.length) continue;
    const active = receipts.filter(receipt => id(receipt.orderId) === id(order.orderId) && activeBill(receipt));
    if (active.length === 1 && (active[0].paymentStatus === 1 || active[0].paymentStatus === ORDER_RECEIPT_PAID)) ids.add(active[0].receiptId);
  }
  return [...ids].sort((a, b) => a - b);
}

/** Exact comparison by POS order line. Any gap, changed price, removed or reduced item is not comparable. */
export function compareOrderBill(order: { totalAmount: number; lines: OrderLine[] | null }, bill: BillRow): "unbilled" | "same" | null {
  if (bill.modified || !order.lines?.length || !finite(bill.itemAmount)) return null;
  const current = new Map<string, OrderLine>();
  let orderSum = 0;
  for (const line of order.lines) {
    if (line.isCanceled) continue;
    // Line Status 6 is not verified as active or canceled, so it cannot prove an open item.
    if (line.isOrphanOption || line.lineStatus === 6 || !id(line.detailId) || current.has(id(line.detailId))
      || ![line.quantity, line.price, line.amount].every(value => finite(value) && value >= 0)) return null;
    current.set(id(line.detailId), line);
    orderSum += line.amount;
  }
  if (!near(orderSum, order.totalAmount)) return null;
  const billed = new Map<string, number>();
  let billSum = 0;
  for (const line of bill.lines) {
    if (line.canceled) continue;
    const key = id(line.orderDetailId), source = current.get(key);
    if (!source || !finite(line.quantity) || line.quantity <= 0 || !finite(line.price) || !finite(line.amount) || line.discount
      || !near(line.price, source.price) || !near(line.amount, line.quantity * line.price)
      || id(line.itemId) !== id(source.itemId) || id(line.additionId) !== id(source.additionId)) return null;
    billed.set(key, (billed.get(key) ?? 0) + line.quantity);
    billSum += line.amount;
  }
  // Leftover lines of an earlier issue of this bill, or a partly stored bill, do not add up.
  if (!billed.size || !near(billSum, bill.itemAmount)) return null;
  let unbilled = false;
  for (const [key, line] of current) {
    const quantity = billed.get(key) ?? 0;
    if (quantity > line.quantity) return null;
    if (line.quantity > quantity) unbilled = true;
  }
  return unbilled ? "unbilled" : "same";
}

/**
 * The bill evidence of one billReviewOrder, or null when existing rules already decide (a paid bill
 * without a proven remainder). sameTable/validTime are the board's own table and date rules.
 */
export function orderBillEvidence(input: { order: CollectedOrder; receipts: (ReceiptLink & { tableName?: string | null; paidAt?: string | null })[];
  bills: ReadonlyMap<number, BillRow>; businessDate: string; now: Date;
  sameTable: (receiptTable: string | null | undefined) => boolean; sameDay: (at: Date) => boolean }): OrderBill | null {
  const { order } = input;
  const linked = input.receipts.filter(receipt => id(receipt.orderId) === id(order.orderId));
  const active = linked.filter(activeBill);
  if (!active.length) return { relation: "review", reason: linked.length ? "bill_canceled" : "no_bill" };
  if (active.length > 1) return { relation: "review", reason: "multiple_bills" };
  const receipt = active[0], row = input.bills.get(receipt.receiptId), paid = receipt.paymentStatus === ORDER_RECEIPT_PAID;
  const issued = Date.parse(receipt.paidAt ?? ""), observed = Date.parse(order.providerObservedAt ?? "");
  const matches = receipt.isCanceled === false && receipt.businessDate === input.businessDate && input.sameTable(receipt.tableName)
    && Number.isFinite(issued) && Date.parse(order.orderDate) <= issued && issued <= input.now.getTime() && input.sameDay(new Date(issued));
  // The row is read after the board's receipts: a bill that changed in between proves nothing yet.
  const current = !!row && row.paymentStatus === receipt.paymentStatus && row.isCanceled === receipt.isCanceled
    && Date.parse(row.refDate ?? "") === issued;
  const facts = row ? { receiptId: row.receiptId, number: row.number, issuedAt: row.refDate, itemAmount: row.itemAmount, finalAmount: row.finalAmount } : {};
  // Paid: the order list may simply be older than the payment. Only an order seen after it that still
  // holds items outside the paid bill is contradictory.
  if (paid) return matches && current && observed > issued && compareOrderBill(order, row) === "unbilled"
    ? { relation: "review", reason: "paid_remaining", ...facts, unbilledAmount: order.totalAmount - row.itemAmount! } : null;
  if (receipt.paymentStatus !== 1 || !matches) return { relation: "review", reason: "bill_mismatch", ...facts };
  // A bill issued after the order was last seen cannot be compared with that order yet.
  if (!current || !(observed >= issued)) return { relation: "review", reason: "unavailable" };
  if (row.receivedAmount !== 0) return { relation: "review", reason: row.receivedAmount === null ? "unavailable" : "partial_payment", ...facts };
  const relation = compareOrderBill(order, row);
  return !relation ? { relation: "review", reason: "items_changed", ...facts }
    : { relation, ...facts, ...(relation === "unbilled" ? { unbilledAmount: order.totalAmount - row.itemAmount! } : {}) };
}
