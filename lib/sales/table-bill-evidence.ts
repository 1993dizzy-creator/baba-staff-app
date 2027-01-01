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

export type BillLine = {
  /** The bill's own line ID, and that of the line an option belongs to. */
  lineId: string | null; parentLineId: string | null;
  orderDetailId: string | null; itemId: string | null; itemName: string | null; additionId: string | null;
  /** The POS sent quantity, price and amount as numbers, and they are the stored ones. False: a 0 may be a gap. */
  explicit: boolean | null;
  quantity: number | null; price: number | null; amount: number | null; discount: number | null; canceled: boolean | null;
  /** Replaced by a later issue of the same bill and kept for audit: no longer on the bill. Not a cancellation. */
  excluded: boolean | null };
export type BillRow = { receiptId: number; number: string | null; paymentStatus: number | null; isCanceled: boolean | null;
  refDate: string | null; receivedAmount: number | null;
  /** Before VAT, same basis as an order header. */
  itemAmount: number | null; finalAmount: number | null;
  /** The POS's own count of bill lines: a line that was not stored is found even when it costs nothing. */
  itemCount: number | null;
  /** Corrected by hand in the app: its lines are no longer the POS bill. null: the stored facts contradict each other. */
  modified: boolean | null; lines: BillLine[];
  /** Lines of the linked order, as last collected, whose price and amount the POS itself sent as 0. */
  freeOrderLines?: string[];
  /** Hash of the whole stored bill, lines of every source included. The saving functions compare it again under their locks. */
  evidence?: string };
export type BillReviewReason = "no_bill" | "bill_canceled" | "multiple_bills" | "bill_mismatch" | "partial_payment"
  | "items_changed" | "paid_remaining" | "paid_changed" | "paid_unverified" | "unavailable";
/** Display evidence of one order. unbilled: the order holds items its bill does not. same: exactly the bill. */
export type OrderBill = { relation: "unbilled" | "same" | "review"; reason?: BillReviewReason;
  receiptId?: number; number?: string | null; issuedAt?: string | null;
  itemAmount?: number | null; finalAmount?: number | null; unbilledAmount?: number;
  /** Ordered items no bill covers (options only when nothing else is left). Counts free items, which have no amount. */
  unbilledQuantity?: number };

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
export type BillReceipt = ReceiptLink & { itemTotal?: number | null | "invalid"; tableName?: string | null; paidAt?: string | null };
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

const tableKey = (name: string | null | undefined) => name?.normalize("NFC").trim().toLowerCase() ?? "";
const mergedInto = (order: CollectedOrder, orders: CollectedOrder[]) =>
  orders.some(other => [other.mergeTargetOrderId, other.closureMergedIntoOrderId].some(target => target && id(target) === id(order.orderId)));
/**
 * A documented open order (Status 1/3) that the POS still listed AFTER the time of its single paid bill: its
 * items must be the bill's. Before that time the order is simply older than its final bill, and the existing
 * paid rule applies. Merged, moved, closed, quarantined and composite-table orders keep their own rules.
 */
export function paidCoverOrder(order: CollectedOrder, orders: CollectedOrder[], receipts: BillReceipt[], businessDate: string) {
  if (order.businessDate !== businessDate || order.status !== 1 && order.status !== 3 || order.quarantinedAt
    || order.closureReceiptId || order.closureMergedIntoOrderId || order.mergeTargetOrderId || !paidBill(order, receipts)) return false;
  const receipt = billsOf(order, receipts).find(activeBill)!, table = tableKey(order.tableName);
  return receipt.businessDate === businessDate && !!table && !table.includes(",") && table === tableKey(receipt.tableName)
    && Date.parse(order.providerObservedAt ?? "") > Date.parse(receipt.paidAt ?? "")
    && !mergedInto(order, orders);
}

/**
 * Paid, but the order was last listed unfinished at or before the time of its bill: nothing collected since shows
 * that it ended. The bill's time is no proof of a departure or of received money. The board may show the payment;
 * a cleaning, a timer and an automatic return wait for the next collection. Ended (Status 4/5), closed, merged
 * and quarantined orders keep their own proofs. A missing or unreadable time is no proof either.
 * tables_save_evidence repeats this rule in the database, for every order of the table.
 */
export function paidEndingPending(order: CollectedOrder, orders: CollectedOrder[], receipts: BillReceipt[], businessDate: string) {
  if (order.businessDate !== businessDate || order.status === 4 || order.status === 5 || order.quarantinedAt
    || order.closureReceiptId || order.closureMergedIntoOrderId || order.mergeTargetOrderId || !paidBill(order, receipts) || mergedInto(order, orders)) return false;
  return !(Date.parse(order.providerObservedAt ?? "") > Date.parse(billsOf(order, receipts).find(activeBill)!.paidAt ?? ""));
}
/** The paid bills such orders hold back. */
export const pendingReceiptIds = (orders: CollectedOrder[], receipts: BillReceipt[], businessDate: string) => new Set(orders
  .filter(order => paidEndingPending(order, orders, receipts, businessDate)).map(order => billsOf(order, receipts).find(activeBill)!.receiptId));

/** Every bill a table's state rests on: its latest one and the paid bill of each order placed on it. A payment is
 * only as good as the weakest of them. tables_save_evidence finds the same bills itself and compares. */
export function tableBillIds(orderIds: readonly string[], latest: number | undefined, receipts: BillReceipt[]) {
  const orders = new Set(orderIds.map(id)), ids = new Set(latest === undefined ? [] : [latest]);
  for (const receipt of receipts) if (orders.has(id(receipt.orderId)) && activeBill(receipt) && receipt.paymentStatus === ORDER_RECEIPT_PAID) ids.add(receipt.receiptId);
  return [...ids].sort((a, b) => a - b);
}

/** Bills worth reading: normally none, so an ordinary board costs no extra read. */
export function billReceiptIds(orders: CollectedOrder[], receipts: BillReceipt[], businessDate: string) {
  const ids = new Set<number>();
  for (const order of orders) {
    if (!order.lines?.length || !billReviewOrder(order, businessDate) && !paidBelowOrder(order, receipts, businessDate)
      && !paidCoverOrder(order, orders, receipts, businessDate)) continue;
    const active = billsOf(order, receipts).filter(activeBill);
    if (active.length === 1 && (active[0].paymentStatus === ORDER_RECEIPT_PAID || active[0].paymentStatus === 1 && order.tableName?.trim())) ids.add(active[0].receiptId);
  }
  return [...ids].sort((a, b) => a - b);
}

/** Status 2 orders with an issued, unpaid bill and a line at 0: only there can a free item decide the state. */
export function freeLineOrders(orders: CollectedOrder[], receipts: BillReceipt[], businessDate: string) {
  return orders.filter(order => {
    const active = billsOf(order, receipts).filter(activeBill);
    return billReviewOrder(order, businessDate) && active.length === 1 && active[0].paymentStatus === 1 && !!order.providerObservedAt
      && order.lines?.some(line => !line.isCanceled && line.price === 0 && line.amount === 0);
  });
}

/** same: exactly the bill. unbilled / unbilled_free: all of the bill and more; free when every item left costs 0.
 * changed: the bill holds something the order no longer does (removed, replaced, other price or quantity). */
export type BillRelation = "same" | "unbilled" | "unbilled_free" | "changed";
/** removedOnly: of a discounted bill, the order merely holds less than was billed. */
type Comparison = { relation: BillRelation | null; unbilledQuantity: number; freeLines: string[]; removedOnly?: true };
const UNPROVEN: Comparison = { relation: null, unbilledQuantity: 0, freeLines: [] };

/**
 * Both directions, by item. The POS prints several order lines of one item as ONE bill line that carries the
 * ID of one of them (2026-12-24: order lines of 4 and 6 stayed, one bill line of 10). So every bill line must
 * name a line the order still has, and quantities are compared per item, option, unit price and parent item.
 * Options are then compared with the very line they belong to, see placeOptions.
 * Anything missing, doubled, orphaned or unverified is no result (null), never a proof.
 * itemsOnly (a discounted bill): prices are not compared and a difference is only reported when the order
 * holds more than the bill; nothing about discounts is calculated.
 */
export function compareItems(order: { totalAmount: number; lines: OrderLine[] | null }, bill: BillRow, itemsOnly = false): Comparison {
  if (bill.modified !== false || !order.lines?.length || !itemsOnly && !finite(bill.itemAmount)) return UNPROVEN;
  // Lines of an earlier issue are no evidence, in either direction: an order line that only they name is unbilled.
  if (bill.lines.some(line => typeof line.excluded !== "boolean")) return UNPROVEN;
  const billLines = bill.lines.filter(line => line.excluded === false);
  if (!billLines.length || bill.itemCount !== billLines.length) return UNPROVEN;
  const current = new Map<string, OrderLine>();
  let orderSum = 0, billSum = 0;
  for (const line of order.lines) {
    if (line.isCanceled) continue;
    // Line Status 6 is not verified as active or canceled, so it cannot prove an open item.
    if (line.isOrphanOption || line.lineStatus === 6 || !id(line.detailId) || current.has(id(line.detailId))
      || ![line.quantity, line.price, line.amount].every(value => finite(value) && value >= 0) || line.quantity === 0
      || !itemsOnly && !near(line.amount, line.quantity * line.price)) return UNPROVEN;
    current.set(id(line.detailId), line);
    orderSum += line.amount;
  }
  const item = (line: OrderLine) => JSON.stringify([id(line.itemId) || (id(line.additionId) ? "" : `name:${id(line.itemName)}`), id(line.additionId),
    itemsOnly ? "" : line.price.toFixed(2)]);
  const keys = new Map<string, string>(), ordered = new Map<string, number>();
  for (const [detailId, line] of current) {
    const parent = id(line.parentDetailId), source = parent ? current.get(parent) : undefined;
    if (parent && (!source || id(source.parentDetailId)) || !id(line.itemId) && !id(line.additionId) && !id(line.itemName)) return UNPROVEN;
    const key = `${item(line)}${source ? `<${item(source)}` : ""}`;
    keys.set(detailId, key); ordered.set(key, (ordered.get(key) ?? 0) + line.quantity);
  }
  const printed = new Map<string, BillLine>();
  for (const line of billLines) {
    if (line.canceled === true) continue;
    if (line.canceled !== false || !id(line.lineId) || printed.has(id(line.lineId))) return UNPROVEN;
    printed.set(id(line.lineId), line);
  }
  const billed = new Map<string, number>();
  const roots = new Map<string, OptionRoot>(), billRoots = new Map<string, OptionRoot>();
  for (const [detailId, line] of current) if (!id(line.parentDetailId)) roots.set(detailId, { item: item(line), quantity: line.quantity, options: new Map() });
  for (const line of current.values()) if (id(line.parentDetailId)) count(roots.get(id(line.parentDetailId))!.options, item(line), line.quantity);
  const billRoot = (detailId: string) => {
    if (!billRoots.has(detailId)) billRoots.set(detailId, { item: roots.get(detailId)?.item ?? "", quantity: 0, options: new Map() });
    return billRoots.get(detailId)!;
  };
  let changed = false, moved = false;
  for (const line of printed.values()) {
    if (!id(line.orderDetailId) || line.explicit !== true || ![line.quantity, line.price, line.amount].every(value => finite(value) && value >= 0) || !line.quantity
      || !itemsOnly && (line.discount !== 0 || !near(line.amount!, line.quantity * line.price!))) return UNPROVEN;
    billSum += line.amount!;
    const detailId = id(line.orderDetailId), source = current.get(detailId);
    if (!source) {
      // The same item under another order line: the link is lost, which says nothing about a change.
      if ([...current.values()].some(other => id(other.itemId) === id(line.itemId) && id(other.additionId) === id(line.additionId)
        && (id(line.itemId) || id(line.additionId) || id(other.itemName) === id(line.itemName)))) return UNPROVEN;
      changed = true; continue;
    }
    const sameName = !!id(line.itemName) && id(line.itemName) === id(source.itemName);
    if (id(line.itemId) !== id(source.itemId) && !(sameName && !(id(line.itemId) && id(source.itemId)))
      || id(line.additionId) !== id(source.additionId)) {
      // An ID only one side has is a gap, not another item.
      if (!(id(line.itemId) && id(source.itemId)) && !(id(line.additionId) && id(source.additionId))) return UNPROVEN;
      changed = true; continue;
    }
    if (!id(line.itemId) && !id(source.itemId) && !id(line.additionId) && !sameName) { if (!id(line.itemName)) return UNPROVEN; changed = true; continue; }
    if (!itemsOnly && !near(line.price!, source.price)) {
      if (source.price === 0) return UNPROVEN; // the order's 0 may be a price the POS did not send
      changed = true; continue;
    }
    const parent = id(line.parentLineId), parentLine = parent ? printed.get(parent) : undefined, sourceParent = id(source.parentDetailId);
    if (!!parent !== !!sourceParent || parent && (!parentLine || id(parentLine.parentLineId))) return UNPROVEN;
    if (parentLine) {
      const named = keys.get(id(parentLine.orderDetailId));
      if (!named) return UNPROVEN;
      if (named !== keys.get(sourceParent)) { changed = moved = true; continue; }
      const root = billRoot(id(parentLine.orderDetailId));
      count(root.options, item(source), line.quantity); if (id(parentLine.orderDetailId) !== sourceParent) root.crossed = true;
    } else billRoot(detailId).quantity += line.quantity;
    const key = keys.get(detailId)!;
    billed.set(key, (billed.get(key) ?? 0) + line.quantity);
  }
  let priced = false, items = 0, options = 0;
  const freeLines: string[] = [];
  for (const [key, quantity] of ordered) {
    const left = quantity - (billed.get(key) ?? 0);
    if (left < 0) changed = true;
    if (left <= 0) continue;
    const lines = [...current].filter(([detailId]) => keys.get(detailId) === key);
    if (lines[0][1].isOption) options += left; else items += left;
    if (lines.some(([, line]) => line.price > 0)) priced = true; else freeLines.push(...lines.map(([detailId]) => detailId));
  }
  const placed = placeOptions(roots, billRoots);
  if (placed === "moved") changed = moved = true;
  const left = items || options, unbilled = { relation: priced ? "unbilled" as const : "unbilled_free" as const, unbilledQuantity: left, freeLines };
  if (itemsOnly && !moved) {
    if (left) return unbilled;
    if (changed) return { ...UNPROVEN, relation: "changed", removedOnly: true };
    return placed ? UNPROVEN : { ...UNPROVEN, relation: "same" };
  }
  if (changed) return { ...UNPROVEN, relation: "changed" };
  // Unmarked leftovers of an earlier issue, or a partly stored bill, do not add up.
  if (!near(orderSum, order.totalAmount) || !near(billSum, bill.itemAmount!)) return UNPROVEN;
  // More of an item or option than billed stays a remainder wherever the rest belongs.
  return left ? unbilled : placed ? UNPROVEN : { ...UNPROVEN, relation: "same" };
}
type OptionRoot = { item: string; quantity: number; options: Map<string, number>; crossed?: true };
const count = (map: Map<string, number>, key: string, quantity: number) => map.set(key, (map.get(key) ?? 0) + quantity);
const EPSILON = 1e-6;
/**
 * Equal totals do not say which of two burgers got the cheese. Per item that has options on either side:
 * - no bill line holds more than the order line it names: each is compared with that very line. An option the
 *   line does not have: "moved". An option linked to another line than its parent: "unclear".
 * - one holds more: the POS printed several order lines as one. Their options must then be the billed ones per
 *   unit; otherwise the bill does not say which line had what: "unclear".
 * null: nothing contradicts the totals.
 */
function placeOptions(order: Map<string, OptionRoot>, bill: Map<string, OptionRoot>): "moved" | "unclear" | null {
  let unclear = false;
  const named = [...bill].filter(([detailId]) => order.has(detailId)), all = [...order];
  for (const group of new Set(named.map(([, root]) => root.item))) {
    const printed = named.filter(([, root]) => root.item === group), lines = all.filter(([, root]) => root.item === group);
    if (![...printed, ...lines].some(([, root]) => root.options.size)) continue;
    if (!printed.some(([detailId, root]) => root.quantity > order.get(detailId)!.quantity + EPSILON)) {
      const more = (a: OptionRoot | undefined, b: OptionRoot | undefined) => [...(a?.options ?? [])].some(([key, quantity]) => quantity > (b?.options.get(key) ?? 0) + EPSILON);
      // Without a line that gained one, options were only removed; the totals already say so.
      if (printed.some(([detailId, root]) => more(root, order.get(detailId))) && lines.some(([detailId, root]) => more(root, bill.get(detailId)))) return "moved";
      if (printed.some(([, root]) => root.crossed)) unclear = true;
      continue;
    }
    const units = (roots: [string, OptionRoot][]) => { const sum = new Map<string, number>();
      for (const [, root] of roots) count(sum, JSON.stringify([...root.options].map(([key, quantity]) => [key, (quantity / root.quantity).toFixed(6)]).sort()), root.quantity);
      return sum; };
    const have = units(lines);
    if ([...units(printed)].some(([options, quantity]) => quantity > (have.get(options) ?? 0) + EPSILON)) unclear = true;
  }
  return unclear ? "unclear" : null;
}
export const compareOrderBill = (order: { totalAmount: number; lines: OrderLine[] | null }, bill: BillRow) => compareItems(order, bill).relation;

/** Every fact a paid bill needs before an exception may be made for it: amounts and marks that are there and
 * possible. A gap, a wrong type or a negative value is no discount and no correction. */
function soundBill(row: BillRow) {
  const amount = (value: unknown) => finite(value) && value >= 0;
  const lines = row.lines.filter(line => line.excluded !== true && line.canceled !== true);
  return typeof row.modified === "boolean" && [row.receivedAmount, row.itemAmount, row.finalAmount].every(amount) && lines.length > 0
    && row.lines.every(line => typeof line.excluded === "boolean" && typeof line.canceled === "boolean")
    && lines.every(line => [line.quantity, line.price, line.amount, line.discount].every(amount));
}

/**
 * The bill evidence of one billReviewOrder, paidBelowOrder or (cover) paidCoverOrder. null only when the existing
 * paid rules apply: a paid bill proven to cover the whole order, or, for cover alone, a bill read and found to be
 * corrected by hand or discounted, whose prices this module does not judge. Of a discounted one the items must
 * still be comparable, and the order may hold nothing more. Incomplete or impossible facts are neither.
 * A bill that could not be read never ends the order.
 * bills holds verified versions only (table-bill-evidence-server); sameTable/sameDay are the board's rules.
 */
export function orderBillEvidence(input: { order: CollectedOrder; receipts: BillReceipt[];
  bills: ReadonlyMap<number, BillRow>; businessDate: string; now: Date;
  sameTable: (receiptTable: string | null | undefined) => boolean; sameDay: (at: Date) => boolean; cover?: boolean }): OrderBill | null {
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
    // CUKCUK often leaves the received amount of a paid bill at 0; only a smaller positive one contradicts it.
    const partial = !!row && (row.receivedAmount === null || row.finalAmount === null || row.receivedAmount > 0 && row.receivedAmount < row.finalAmount);
    const readable = matches && current && !abnormal && soundBill(row);
    const corrected = !!input.cover && !!row && row.modified === true;
    const discounted = !!input.cover && !!row && (receipt.itemTotal === null || row.lines.some(line => line.excluded === false && finite(line.discount) && line.discount > 0));
    const { relation, unbilledQuantity, removedOnly } = readable ? compareItems(order, row, discounted) : UNPROVEN;
    if (readable && !partial && (relation === "same" || corrected || removedOnly)) return null;
    // An order last seen before the bill's time may simply be older than its final bill.
    const later = observed > issued;
    return later && (relation === "unbilled" || relation === "unbilled_free")
      ? { relation: "review", reason: "paid_remaining", ...facts, unbilledQuantity,
        ...(relation === "unbilled" && !discounted ? { unbilledAmount: order.totalAmount - row!.itemAmount! } : {}) }
      : { relation: "review", reason: later && relation === "changed" ? "paid_changed" : "paid_unverified", ...facts };
  }
  if (receipt.paymentStatus !== 1 || !matches) return { relation: "review", reason: "bill_mismatch", ...facts };
  // A bill issued after the order was last seen cannot be compared with that order yet.
  if (!current || !(observed >= issued)) return { relation: "review", reason: "unavailable" };
  if (abnormal) return { relation: "review", reason: "bill_mismatch", ...facts };
  if (row.receivedAmount !== 0) return { relation: "review", reason: row.receivedAmount === null ? "unavailable" : "partial_payment", ...facts };
  const { relation, unbilledQuantity, freeLines } = compareItems(order, row);
  if (relation === "changed") return { relation: "review", reason: "items_changed", ...facts };
  if (relation === "same") return { relation, ...facts };
  if (relation === "unbilled") return { relation, ...facts, unbilledQuantity, unbilledAmount: order.totalAmount - row.itemAmount! };
  // A free item left over is an open order only when the POS itself sent its 0.
  return relation && freeLines.every(line => row.freeOrderLines?.includes(line)) ? { relation: "unbilled", ...facts, unbilledQuantity }
    : { relation: "review", reason: "unavailable", ...facts };
}
