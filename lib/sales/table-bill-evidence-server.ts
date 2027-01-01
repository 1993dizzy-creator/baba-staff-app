import "server-only";
import { supabaseServer } from "@/lib/supabase/server";
import type { CollectedOrder } from "@/lib/pos/cukcuk/open-orders-core";
import { billReceiptIds, freeLineOrders, type BillReceipt, type BillRow } from "./table-bill-evidence";
import { logTablesReadFailure, type TablesReadBudget } from "./table-read-diagnostics";

/** Optional evidence must never hold the board: the read gets a short share of its budget. */
const BILL_READ_TIMEOUT_MS = 3_000, MAX_VERIFIED = 64;
const number = (value: unknown) => (typeof value === "number" || typeof value === "string" && value.trim() !== "")
  && Number.isFinite(Number(value)) ? Number(value) : null;
const textOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
/** tables_bill_evidence_v3: every POS line the version hashes, with its own ID, its parent and whether the POS
 * sent its numbers, plus the order lines the POS itself sent at 0. */
const CONTRACT = 3;
type Line = { item_id: string | null; quantity: unknown; unit_price: unknown; amount: unknown; discount_amount: unknown;
  is_canceled: boolean; is_excluded: boolean; order_detail_id: string | null; addition_id: string | null;
  line_id: string | null; parent_line_id: string | null; item_name: string | null; is_explicit: boolean };
type Row = { id: number; version: string; evidence: string; other_lines: unknown; ref_no: string | null; payment_status: number | null; is_canceled: boolean | null;
  ref_date: string | null; receive_amount: unknown; total_amount: unknown; final_amount: unknown; is_modified: boolean | null; item_count: unknown; lines: Line[] };
const validLine = (line: unknown): line is Line => object(line) && typeof line.is_excluded === "boolean" && typeof line.is_canceled === "boolean" && typeof line.is_explicit === "boolean"
  && [line.item_id, line.order_detail_id, line.addition_id, line.line_id, line.parent_line_id, line.item_name].every(textOrNull);
/** SQL numbers arrive as numbers or text. A value that is there but is none (NaN, text) is not "no value". */
const numeric = (value: unknown) => value !== true && value !== false && number(value) !== null;
/** Anything but a complete answer of this contract is no evidence. Never repaired, never stored. */
const validRow = (row: unknown): row is Row => object(row) && typeof row.id === "number" && typeof row.version === "string" && !!row.version && typeof row.evidence === "string" && !!row.evidence
  && typeof row.is_modified === "boolean" && Number.isSafeInteger(row.other_lines) && Number(row.other_lines) >= 0
  && [row.receive_amount, row.total_amount, row.final_amount, row.item_count].every(value => value === null || numeric(value))
  && textOrNull(row.ref_no) && textOrNull(row.ref_date) && Array.isArray(row.lines) && row.lines.every(validLine)
  && row.lines.every(line => [line.quantity, line.unit_price, line.amount, line.discount_amount].every(numeric))
  && row.line_count === row.lines.length && row.excluded_count === row.lines.filter(line => line.is_excluded).length;
const billRow = (row: Row): BillRow => ({ receiptId: row.id, number: row.ref_no, paymentStatus: row.payment_status, isCanceled: row.is_canceled,
  refDate: row.ref_date, receivedAmount: number(row.receive_amount), itemAmount: number(row.total_amount), finalAmount: number(row.final_amount),
  itemCount: number(row.item_count),
  // Lines added in the app always come with the mark of a correction; without it the bill contradicts itself.
  modified: row.is_modified || row.other_lines === 0 ? row.is_modified : null, evidence: row.evidence,
  lines: row.lines.map(line => ({ orderDetailId: line.order_detail_id, itemId: line.item_id, additionId: line.addition_id,
    lineId: line.line_id, parentLineId: line.parent_line_id, itemName: line.item_name, explicit: line.is_explicit,
    quantity: number(line.quantity), price: number(line.unit_price), amount: number(line.amount), discount: number(line.discount_amount),
    canceled: line.is_canceled, excluded: line.is_excluded })) });

/** receipt id -> receipt_version_v1 (a hash of the whole receipt and all of its POS lines). */
export type BillVersions = ReadonlyMap<number, string>;
/** Bills already proven to be exactly that version, for the order exactly as observed at that time. The version is
 * the POS content; lines of another source are outside it, so the next collection reads the bill again. */
const verified = new Map<number, { version: string; seen: string | null; bill: BillRow }>();
/** Free lines of one order exactly as observed at that time; the next collection is another key. */
const observedFree = new Map<string, string[]>();
const remember = <K, V>(cache: Map<K, V>, key: K, value: V) => {
  cache.delete(key); cache.set(key, value);
  if (cache.size > MAX_VERIFIED) cache.delete(cache.keys().next().value!);
};
const key = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";

/**
 * Bills of the orders billReceiptIds names, each at exactly the version the caller's context decided on. The
 * database returns header, lines and their version from one snapshot, so no change in between can mix two states.
 * Another version, a failed read or a database without the function: no evidence for that order only.
 * Nothing is read without such an order, or while all of it is already verified. One call reads all.
 */
export async function readVerifiedBills(input: { orders: CollectedOrder[]; receipts: BillReceipt[]; businessDate: string; scope: string;
  versions: BillVersions; budget: TablesReadBudget;
  /** Just before a write: nothing remembered is used. */
  fresh?: boolean }): Promise<BillRow[]> {
  const { versions, budget, businessDate } = input;
  const ids = billReceiptIds(input.orders, input.receipts, businessDate).filter(id => versions.get(id));
  // Held for this call, so a full cache cannot drop a bill between reading and using it.
  const bills = new Map<number, BillRow>(), free = new Map<string, string[]>();
  const linked = new Map(input.receipts.map(receipt => [receipt.receiptId, key(receipt.orderId)])), asked = new Set(ids.map(id => linked.get(id)));
  const seenAt = new Map(input.orders.map(order => [key(order.orderId), order.providerObservedAt ?? null])), seen = (id: number) => seenAt.get(linked.get(id) ?? "") ?? null;
  if (!input.fresh) for (const id of ids) { const hit = verified.get(id); if (hit && hit.version === versions.get(id) && hit.seen === seen(id)) { bills.set(id, hit.bill); remember(verified, id, hit); } }
  const freeKey = (order: string, at: unknown) => JSON.stringify([input.scope, businessDate, order, at]);
  const freeOrders = new Map(freeLineOrders(input.orders, input.receipts, businessDate).filter(order => asked.has(key(order.orderId)))
    .map(order => [key(order.orderId), order.providerObservedAt!]));
  if (!input.fresh) for (const [order, at] of freeOrders) { const hit = observedFree.get(freeKey(order, at)); if (hit) { free.set(order, hit); remember(observedFree, freeKey(order, at), hit); } }
  // The database answers at most MAX_VERIFIED bills: the newest first, the rest stays unproven (unknown) until the next read.
  const missing = ids.filter(id => !bills.has(id)).sort((a, b) => b - a).slice(0, MAX_VERIFIED), missingFree = [...freeOrders.keys()].filter(order => !free.has(order)).slice(0, MAX_VERIFIED);
  if ((missing.length || missingFree.length) && budget.allows()) {
    const started = Date.now();
    try {
      const result = await supabaseServer.rpc("tables_bill_evidence_v3", { p_receipts: missing, p_scope: input.scope, p_day: businessDate, p_orders: missingFree })
        .abortSignal(AbortSignal.timeout(Math.max(1, Math.min(BILL_READ_TIMEOUT_MS, budget.remaining()))));
      if (result.error) throw result.error;
      const data: unknown = result.data;
      if (!object(data) || data.contract !== CONTRACT || !Array.isArray(data.bills) || !Array.isArray(data.orders)) throw Error("BILL_EVIDENCE_INVALID");
      const rows: unknown[] = data.bills, answers = (id: unknown) => rows.filter(row => object(row) && row.id === id).length;
      for (const row of rows) {
        if (!validRow(row) || !missing.includes(row.id) || answers(row.id) !== 1 || row.version !== versions.get(row.id)) continue;
        const bill = billRow(row);
        bills.set(row.id, bill); remember(verified, row.id, { version: row.version, seen: seen(row.id), bill });
      }
      for (const row of data.orders as unknown[]) {
        // Only the very observation this board is built from; a newer collection is another order state.
        const order = object(row) ? key(row.order_id) : "";
        if (!object(row) || !missingFree.includes(order) || row.observed_at !== freeOrders.get(order)
          || !Array.isArray(row.free_lines) || !row.free_lines.every(line => key(line))) continue;
        const lines = row.free_lines.map(key);
        free.set(order, lines); remember(observedFree, freeKey(order, row.observed_at), lines);
      }
    } catch (error) { logTablesReadFailure("bill_evidence", error, started); }
  }
  return ids.flatMap(id => { const bill = bills.get(id), lines = free.get(linked.get(id) ?? ""); return !bill ? [] : lines ? { ...bill, freeOrderLines: lines } : bill; });
}
