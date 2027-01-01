import "server-only";
import { supabaseServer } from "@/lib/supabase/server";
import type { CollectedOrder, ReceiptLink } from "@/lib/pos/cukcuk/open-orders-core";
import { billReceiptIds, type BillRow } from "./table-bill-evidence";
import { logTablesReadFailure, type TablesReadBudget } from "./table-read-diagnostics";

/** Optional evidence must never hold the board: the read gets a short share of its budget. */
const BILL_READ_TIMEOUT_MS = 3_000, MAX_VERIFIED = 64;
const number = (value: unknown) => (typeof value === "number" || typeof value === "string" && value.trim() !== "")
  && Number.isFinite(Number(value)) ? Number(value) : null;
const textOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
/** tables_bill_evidence_v2: every POS line the version hashes, each marked current or excluded. */
const CONTRACT = 2;
type Line = { item_id: string | null; quantity: unknown; unit_price: unknown; amount: unknown; discount_amount: unknown;
  is_canceled: boolean; is_excluded: boolean; order_detail_id: string | null; addition_id: string | null };
type Row = { id: number; version: string; other_lines: unknown; ref_no: string | null; payment_status: number | null; is_canceled: boolean | null;
  ref_date: string | null; receive_amount: unknown; total_amount: unknown; final_amount: unknown; is_modified: boolean | null; item_count: unknown; lines: Line[] };
const validLine = (line: unknown): line is Line => object(line) && typeof line.is_excluded === "boolean" && typeof line.is_canceled === "boolean"
  && [line.item_id, line.order_detail_id, line.addition_id].every(textOrNull);
/** Anything but a complete answer of this contract is no evidence. Never repaired, never stored. */
const validRow = (row: unknown): row is Row => object(row) && row.contract === CONTRACT && typeof row.id === "number" && typeof row.version === "string" && !!row.version
  && textOrNull(row.ref_no) && textOrNull(row.ref_date) && Array.isArray(row.lines) && row.lines.every(validLine)
  && row.line_count === row.lines.length && row.excluded_count === row.lines.filter(line => line.is_excluded).length;
const billRow = (row: Row): BillRow => ({ receiptId: row.id, number: row.ref_no, paymentStatus: row.payment_status, isCanceled: row.is_canceled,
  refDate: row.ref_date, receivedAmount: number(row.receive_amount), itemAmount: number(row.total_amount), finalAmount: number(row.final_amount),
  itemCount: number(row.item_count),
  // Lines the version does not cover (added in the app) make it something else than the POS bill.
  modified: number(row.other_lines) === 0 ? row.is_modified : true,
  lines: row.lines.map(line => ({ orderDetailId: line.order_detail_id, itemId: line.item_id, additionId: line.addition_id,
    quantity: number(line.quantity), price: number(line.unit_price), amount: number(line.amount), discount: number(line.discount_amount),
    canceled: line.is_canceled, excluded: line.is_excluded })) });

/** receipt id -> receipt_version_v1 (a hash of the whole receipt and all of its POS lines). */
export type BillVersions = ReadonlyMap<number, string>;
/** Bills already proven to be exactly that version. The version is the content, so this never goes stale. */
const verified = new Map<number, { version: string; bill: BillRow }>();

/**
 * Bills of Status 2 orders, each at exactly the version the caller's context decided on. The database
 * returns header, lines and their version from one snapshot, so no change in between can mix two states.
 * Another version, a failed read or a database without the function: no evidence for that order only.
 * Nothing is read without such an order, or while its bill's version is already verified.
 */
export async function readVerifiedBills(input: { orders: CollectedOrder[]; receipts: ReceiptLink[]; businessDate: string;
  versions: BillVersions; budget: TablesReadBudget }): Promise<BillRow[]> {
  const { versions, budget } = input;
  const ids = billReceiptIds(input.orders, input.receipts, input.businessDate).filter(id => versions.get(id));
  const known = (id: number) => { const hit = verified.get(id); return hit && hit.version === versions.get(id) ? hit.bill : null; };
  const missing = ids.filter(id => !known(id));
  if (missing.length && budget.allows()) {
    const started = Date.now();
    try {
      const result = await supabaseServer.rpc("tables_bill_evidence_v2", { p_receipts: missing })
        .abortSignal(AbortSignal.timeout(Math.max(1, Math.min(BILL_READ_TIMEOUT_MS, budget.remaining()))));
      if (result.error) throw result.error;
      if (!Array.isArray(result.data)) throw Error("BILL_EVIDENCE_INVALID");
      const rows: unknown[] = result.data, answers = (id: unknown) => rows.filter(row => object(row) && row.id === id).length;
      for (const row of rows) {
        if (!validRow(row) || !missing.includes(row.id) || answers(row.id) !== 1 || row.version !== versions.get(row.id)) continue;
        verified.delete(row.id); verified.set(row.id, { version: row.version, bill: billRow(row) });
        if (verified.size > MAX_VERIFIED) verified.delete(verified.keys().next().value!);
      }
    } catch (error) { logTablesReadFailure("bill_evidence", error, started); }
  }
  return ids.flatMap(id => known(id) ?? []);
}
