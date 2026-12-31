import "server-only";
import { supabaseServer } from "@/lib/supabase/server";
import type { CollectedOrder, ReceiptLink } from "@/lib/pos/cukcuk/open-orders-core";
import { billReceiptIds, type BillRow } from "./table-bill-evidence";
import { logTablesReadFailure, type TablesReadBudget } from "./table-read-diagnostics";

/** Optional evidence must never hold the board: both reads together get a short share of its budget. */
const BILL_READ_TIMEOUT_MS = 3_000, MAX_VERIFIED = 64;
const number = (value: unknown) => (typeof value === "number" || typeof value === "string" && value.trim() !== "")
  && Number.isFinite(Number(value)) ? Number(value) : null;
type Row = { id: number; ref_no: string | null; payment_status: number | null; is_canceled: boolean | null; ref_date: string | null;
  receive_amount: unknown; total_amount: unknown; final_amount: unknown; is_modified: boolean | null; item_count: unknown;
  lines: { item_id: string | null; quantity: unknown; unit_price: unknown; amount: unknown; discount_amount: unknown;
    is_canceled: boolean | null; order_detail_id: string | null; addition_id: string | null }[] | null };
const billRow = (row: Row): BillRow => ({ receiptId: row.id, number: row.ref_no, paymentStatus: row.payment_status, isCanceled: row.is_canceled,
  refDate: row.ref_date, receivedAmount: number(row.receive_amount), itemAmount: number(row.total_amount), finalAmount: number(row.final_amount),
  itemCount: number(row.item_count), modified: row.is_modified,
  lines: (row.lines ?? []).map(line => ({ orderDetailId: line.order_detail_id, itemId: line.item_id, additionId: line.addition_id,
    quantity: number(line.quantity), price: number(line.unit_price), amount: number(line.amount), discount: number(line.discount_amount),
    canceled: line.is_canceled })) });

/** receipt id -> receipt_version_v1 (a hash of the whole receipt and all of its lines). */
export type BillVersions = ReadonlyMap<number, string>;
/** Bills already proven to be exactly that version. The version is the content, so this never goes stale. */
const verified = new Map<number, { version: string; bill: BillRow }>();

/**
 * Bills of Status 2 orders, each proven to be the version the caller's context decided on: the context's
 * version, then the bill, then the version again. Unequal or unread means no evidence for that order only.
 * Nothing is read without such an order, or while its bill's version is already verified.
 */
export async function readVerifiedBills(input: { orders: CollectedOrder[]; receipts: ReceiptLink[]; businessDate: string;
  versions: BillVersions; budget: TablesReadBudget; rereadVersions: (signal: AbortSignal) => Promise<BillVersions> }): Promise<BillRow[]> {
  const { versions, budget } = input;
  const ids = billReceiptIds(input.orders, input.receipts, input.businessDate).filter(id => versions.get(id));
  const known = (id: number) => { const hit = verified.get(id); return hit && hit.version === versions.get(id) ? hit.bill : null; };
  const missing = ids.filter(id => !known(id));
  if (missing.length && budget.allows()) {
    const started = Date.now(), signal = AbortSignal.timeout(Math.max(1, Math.min(BILL_READ_TIMEOUT_MS, budget.remaining())));
    try {
      const result = await supabaseServer.from("pos_sales_receipts")
        .select("id,ref_no,payment_status,is_canceled,ref_date,receive_amount,total_amount,final_amount,is_modified,item_count:raw_json->>TotalItem,lines:pos_sales_receipt_lines(item_id,quantity,unit_price,amount,discount_amount,is_canceled,order_detail_id:raw_json->>OrderDetailID,addition_id:raw_json->>InventoryItemAdditionID)")
        .eq("source", "cukcuk").in("id", missing).abortSignal(signal);
      if (result.error) throw result.error;
      const rows = (result.data ?? []) as unknown as Row[];
      const after = rows.length ? await input.rereadVersions(signal) : versions;
      for (const row of rows) {
        const version = versions.get(row.id);
        if (!version || after.get(row.id) !== version) continue;
        verified.delete(row.id); verified.set(row.id, { version, bill: billRow(row) });
        if (verified.size > MAX_VERIFIED) verified.delete(verified.keys().next().value!);
      }
    } catch (error) { logTablesReadFailure("bill_evidence", error, started); }
  }
  return ids.flatMap(id => known(id) ?? []);
}
