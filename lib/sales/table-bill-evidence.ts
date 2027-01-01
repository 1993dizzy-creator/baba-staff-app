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
  quantity: number | null; price: number | null; amount: number | null; discount: number | null; canceled: boolean | null;
  /** Replaced by a later issue of the same bill and kept for audit: no longer on the bill. Not a cancellation. */
  excluded: boolean | null };
export type BillRow = { receiptId: number; number: string | null; paymentStatus: number | null; isCanceled: boolean | null;
  refDate: string | null; receivedAmount: number | null;
  /** Before VAT, same basis as an order header. */
  itemAmount: number | null; finalAmount: number | null;
  /** The POS's own count of bill lines: a line that was not stored is found even when it costs nothing. */
  itemCount: number | null;
  /** Corrected by hand in the app: its lines are no longer the POS bill. */
  modified: boolean | null; lines: BillLine[] };
export type BillReviewReason = "no_bill" | "bill_canceled" | "multiple_bills" | "bill_mismatch" | "partial_payment"
  | "items_changed" | "paid_remaining" | "paid_unverified" | "unavailable";
/** Display evidence of one order. unbilled: the order holds items its bill does not. same: exactly the bill. */
export type OrderBill = { relation: "unbilled" | "same" | "review"; reason?: BillReviewReason;
  receiptId?: number; number?: string | null; issuedAt?: string | null;
  itemAmount?: number | null; finalAmount?: number | null; unbilledAmount?: number };

const id = (value: string | null | undefined) => value?.trim().toLowerCase() ?? "";
const near = (a: number, b: number) => Math.abs(a - b) <= 0.005;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
export const activeBill = (receipt: { isCanceled: boolean | null; paymentStatus: number | null }) =>
  !(receipt.isCanceled === true || receipt.paymentStatus === 4 || receipt.paymentStatus === 5);

/** A Status 2 order the board still has to decide. Closure, link and quarantine rules stay separate. */
export const billReviewOrder = (order: CollectedOrder, businessDate: string) => order.businessDate === businessDate
  && order.status === ORDER_STATUS_UNDOCUMENTED && !order.quarantinedAt
  && !order.closureReceiptId && !order.closureMergedIntoOrderId && !order.mergeTargetOrderId;
const billsOf = <T extends ReceiptLink>(order: CollectedOrder, receipts: T[]) => receipts.filter(receipt => id(receipt.orderId) === id(order.orderId));
/** Paid bill of a Status 2 order: a payment, not yet the end of the order. */
export const paidBill = (order: CollectedOrder, receipts: ReceiptLink[]) => {
  const active = billsOf(order, receipts).filter(activeBill);
  return active.length === 1 && active[0].paymentStatus === ORDER_RECEIPT_PAID;
};

/** itemTotal: the POS's own item total of a paid bill, before VAT. null: the POS sent no amount comparable
 * with an order (none, or discounted). "invalid": the POS value is there but is no amount. */
export type BillReceipt = ReceiptLink & { itemTotal?: number | null | "invalid" };
/** The POS facts of a bill as received, so a correction made in the app does not change them.
 * undefined: the answer itself is incomplete (a field or discount missing, or a wrong type). That is a
 * failed read, which the caller must treat as one; it never means "nothing to compare". */
export function posItemTotal(facts: unknown): number | null | "invalid" | undefined {
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) return undefined;
  const { itemTotal, discounts } = facts as { itemTotal?: unknown; discounts?: unknown };
  if (!Array.isArray(discounts) || discounts.length !== 3) return undefined;
  const values = [itemTotal, ...discounts];
  if (!values.every(value => value === null || typeof value === "string" || typeof value === "number")) return undefined;
  if (values.some(value => value !== null && (!/^-?\d+(\.\d+)?$/.test(String(value)) || !Number.isFinite(Number(value)) || Number(value) < 0))) return "invalid";
  return itemTotal !== null && discounts.every(value => value !== null && Number(value) === 0) ? Number(itemTotal) : null;
}
/** itemTotal of a receipt row; only a paid bill needs one. Throws when its facts did not arrive complete. */
export function paidItemTotal(row: { payment_status: number | null; is_canceled: boolean | null }, facts: unknown) {
  if (row.payment_status !== ORDER_RECEIPT_PAID || row.is_canceled !== false) return null;
  const total = posItemTotal(facts);
  if (total === undefined) throw Error("BILL_TOTALS_INVALID");
  return total;
}

/**
 * A documented open order (Status 1/3) worth more than its single paid bill, both before VAT as the POS
 * sent them. Equal for every kept paid order without exception (2026-12-24..31, 152 of 152), so any
 * difference beyond the two stored decimals is real. An unreadable POS amount proves no payment
 * either. Uses only the facts the board itself is built from: a failed bill read, an empty cache or another
 * server gives the same answer. It says that the payment is not proven to cover the order; only the line
 * comparison can say what is missing.
 */
export function paidBelowOrder(order: CollectedOrder, receipts: BillReceipt[], businessDate: string) {
  if (order.businessDate !== businessDate || order.status !== 1 && order.status !== 3 || order.quarantinedAt
    || order.closureReceiptId || order.closureMergedIntoOrderId || order.mergeTargetOrderId || !paidBill(order, receipts)) return false;
  const total = billsOf(order, receipts).find(activeBill)!.itemTotal;
  return total === "invalid" || finite(total) && order.totalAmount - total > 0.005;
}

/** Bills worth reading: normally none, so an ordinary board costs no extra read. */
export function billReceiptIds(orders: CollectedOrder[], receipts: BillReceipt[], businessDate: string) {
  const ids = new Set<number>();
  for (const order of orders) {
    if (!billReviewOrder(order, businessDate) && !paidBelowOrder(order, receipts, businessDate) || !order.lines?.length) continue;
    const active = billsOf(order, receipts).filter(activeBill);
    if (active.length === 1 && (active[0].paymentStatus === ORDER_RECEIPT_PAID || active[0].paymentStatus === 1 && order.tableName?.trim())) ids.add(active[0].receiptId);
  }
  return [...ids].sort((a, b) => a - b);
}

/** Exact comparison by POS order line. A missing fact, a gap, a changed price or a removed item is not
 * comparable. A remainder without a price is no proof either way (a free line may be missing). */
export function compareOrderBill(order: { totalAmount: number; lines: OrderLine[] | null }, bill: BillRow): "unbilled" | "same" | null {
  if (bill.modified !== false || !order.lines?.length || !finite(bill.itemAmount)) return null;
  // Lines of an earlier issue are no evidence, in either direction: an order line that only they name is unbilled.
  if (bill.lines.some(line => typeof line.excluded !== "boolean")) return null;
  const billLines = bill.lines.filter(line => line.excluded === false);
  if (!billLines.length || bill.itemCount !== billLines.length) return null;
  const current = new Map<string, OrderLine>();
  let orderSum = 0;
  for (const line of order.lines) {
    if (line.isCanceled) continue;
    // Line Status 6 is not verified as active or canceled, so it cannot prove an open item.
    if (line.isOrphanOption || line.lineStatus === 6 || !id(line.detailId) || current.has(id(line.detailId))
      || ![line.quantity, line.price, line.amount].every(value => finite(value) && value >= 0)
      || !near(line.amount, line.quantity * line.price)) return null;
    current.set(id(line.detailId), line);
    orderSum += line.amount;
  }
  if (!near(orderSum, order.totalAmount)) return null;
  const billed = new Map<string, number>();
  let billSum = 0;
  for (const line of billLines) {
    if (line.canceled === true) continue;
    const key = id(line.orderDetailId), source = current.get(key);
    if (line.canceled !== false || !source || !finite(line.quantity) || line.quantity <= 0 || !finite(line.price) || !finite(line.amount) || line.discount !== 0
      || !near(line.price, source.price) || !near(line.amount, line.quantity * line.price)
      || id(line.itemId) !== id(source.itemId) || id(line.additionId) !== id(source.additionId)) return null;
    billed.set(key, (billed.get(key) ?? 0) + line.quantity);
    billSum += line.amount;
  }
  // Unmarked leftovers of an earlier issue, or a partly stored bill, do not add up.
  if (!billed.size || !near(billSum, bill.itemAmount)) return null;
  let remaining = false, priced = false;
  for (const [key, line] of current) {
    const quantity = billed.get(key) ?? 0, parent = id(line.parentDetailId);
    if (quantity > line.quantity || quantity > 0 && parent && !billed.has(parent)) return null;
    if (line.quantity > quantity) { remaining = true; priced ||= line.price > 0; }
  }
  return !remaining ? "same" : priced ? "unbilled" : null;
}

/**
 * The bill evidence of one billReviewOrder or paidBelowOrder. null only for a paid bill proven to cover the whole order:
 * the existing paid rules then apply. A paid bill that cannot be compared never ends the order.
 * bills holds verified versions only (table-bill-evidence-server); sameTable/sameDay are the board's rules.
 */
export function orderBillEvidence(input: { order: CollectedOrder; receipts: (ReceiptLink & { tableName?: string | null; paidAt?: string | null })[];
  bills: ReadonlyMap<number, BillRow>; businessDate: string; now: Date;
  sameTable: (receiptTable: string | null | undefined) => boolean; sameDay: (at: Date) => boolean }): OrderBill | null {
  const { order } = input;
  const linked = billsOf(order, input.receipts);
  const active = linked.filter(activeBill);
  if (!active.length) return { relation: "review", reason: linked.length ? "bill_canceled" : "no_bill" };
  if (active.length > 1) return { relation: "review", reason: "multiple_bills" };
  const receipt = active[0], row = input.bills.get(receipt.receiptId), paid = receipt.paymentStatus === ORDER_RECEIPT_PAID;
  // The bill's own reference time. It is not proof of when the money was received.
  const issued = Date.parse(receipt.paidAt ?? ""), observed = Date.parse(order.providerObservedAt ?? "");
  const matches = receipt.isCanceled === false && receipt.businessDate === input.businessDate && input.sameTable(receipt.tableName)
    && Number.isFinite(issued) && Date.parse(order.orderDate) <= issued && issued <= input.now.getTime() && input.sameDay(new Date(issued));
  const current = !!row && row.paymentStatus === receipt.paymentStatus && row.isCanceled === receipt.isCanceled
    && Date.parse(row.refDate ?? "") === issued;
  // An amount below zero is no bill of a finished or unpaid order, whatever its lines say.
  const abnormal = !!row && [row.receivedAmount, row.itemAmount, row.finalAmount].some(value => value !== null && !(finite(value) && value >= 0));
  const facts = row ? { receiptId: row.receiptId, number: row.number, issuedAt: row.refDate, itemAmount: row.itemAmount, finalAmount: row.finalAmount } : {};
  if (paid) {
    const relation = matches && current && !abnormal ? compareOrderBill(order, row) : null;
    // CUKCUK often leaves the received amount of a paid bill at 0; only a smaller positive one contradicts it.
    const partial = !!row && (row.receivedAmount === null || row.finalAmount === null || row.receivedAmount > 0 && row.receivedAmount < row.finalAmount);
    if (relation === "same" && !partial) return null;
    // An order last seen before the bill's time may simply be older than its final bill.
    return relation === "unbilled" && observed > issued
      ? { relation: "review", reason: "paid_remaining", ...facts, unbilledAmount: order.totalAmount - row!.itemAmount! }
      : { relation: "review", reason: "paid_unverified", ...facts };
  }
  if (receipt.paymentStatus !== 1 || !matches) return { relation: "review", reason: "bill_mismatch", ...facts };
  // A bill issued after the order was last seen cannot be compared with that order yet.
  if (!current || !(observed >= issued)) return { relation: "review", reason: "unavailable" };
  if (abnormal) return { relation: "review", reason: "bill_mismatch", ...facts };
  if (row.receivedAmount !== 0) return { relation: "review", reason: row.receivedAmount === null ? "unavailable" : "partial_payment", ...facts };
  const relation = compareOrderBill(order, row);
  return !relation ? { relation: "review", reason: "items_changed", ...facts }
    : { relation, ...facts, ...(relation === "unbilled" ? { unbilledAmount: order.totalAmount - row.itemAmount! } : {}) };
}
