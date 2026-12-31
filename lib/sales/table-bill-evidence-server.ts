import "server-only";
import { supabaseServer } from "@/lib/supabase/server";
import type { CollectedOrder, ReceiptLink } from "@/lib/pos/cukcuk/open-orders-core";
import { billReceiptIds, type BillRow } from "./table-bill-evidence";
import { logTablesReadFailure, type TablesReadBudget } from "./table-read-diagnostics";

/** Optional evidence must never hold the board: it gets a short share of the request's own budget. */
const BILL_READ_TIMEOUT_MS = 3_000;
const number = (value: unknown) => (typeof value === "number" || typeof value === "string" && value.trim() !== "")
  && Number.isFinite(Number(value)) ? Number(value) : null;
type Row = { id: number; ref_no: string | null; payment_status: number | null; is_canceled: boolean | null; ref_date: string | null;
  receive_amount: unknown; total_amount: unknown; final_amount: unknown; is_modified: boolean | null;
  lines: { item_id: string | null; quantity: unknown; unit_price: unknown; amount: unknown; discount_amount: unknown;
    is_canceled: boolean | null; order_detail_id: string | null; addition_id: string | null }[] | null };
export type BillReader = (orders: CollectedOrder[], receipts: ReceiptLink[], businessDate: string, budget: TablesReadBudget) => Promise<BillRow[]>;

/** One indexed read, only while a Status 2 order with a single active bill exists; shared within one
 * request. A failed read returns no rows: those orders stay unknown and the board is unaffected. */
export function createBillReader(): BillReader {
  const read = new Map<number, BillRow>();
  return async (orders, receipts, businessDate, budget) => {
    const ids = billReceiptIds(orders, receipts, businessDate), missing = ids.filter(id => !read.has(id));
    if (missing.length && budget.allows()) {
      const started = Date.now();
      try {
        const result = await supabaseServer.from("pos_sales_receipts")
          .select("id,ref_no,payment_status,is_canceled,ref_date,receive_amount,total_amount,final_amount,is_modified,lines:pos_sales_receipt_lines(item_id,quantity,unit_price,amount,discount_amount,is_canceled,order_detail_id:raw_json->>OrderDetailID,addition_id:raw_json->>InventoryItemAdditionID)")
          .eq("source", "cukcuk").in("id", missing)
          .abortSignal(AbortSignal.timeout(Math.max(1, Math.min(BILL_READ_TIMEOUT_MS, budget.remaining()))));
        if (result.error) throw result.error;
        for (const row of (result.data ?? []) as unknown as Row[]) read.set(row.id, { receiptId: row.id, number: row.ref_no,
          paymentStatus: row.payment_status, isCanceled: row.is_canceled, refDate: row.ref_date, receivedAmount: number(row.receive_amount),
          itemAmount: number(row.total_amount), finalAmount: number(row.final_amount), modified: row.is_modified === true,
          lines: (row.lines ?? []).map(line => ({ orderDetailId: line.order_detail_id, itemId: line.item_id, additionId: line.addition_id,
            quantity: number(line.quantity), price: number(line.unit_price), amount: number(line.amount), discount: number(line.discount_amount),
            canceled: line.is_canceled === true })) });
      } catch (error) { logTablesReadFailure("bill_evidence", error, started); }
    }
    return ids.flatMap(id => read.get(id) ?? []);
  };
}
