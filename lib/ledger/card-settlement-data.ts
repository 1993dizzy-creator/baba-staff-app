import { supabaseServer } from "@/lib/supabase/server";
import { allocateCardDifferenceBySaleMonth, type CardDifferenceLine } from "@/lib/ledger/card-difference-attribution";
import { cardFeeRowsAsAllocationLines, sumCardMoney, type CardAllocationLine, type CardFeeAllocationRow, type CardSale } from "@/lib/ledger/card-settlements";

export async function loadCardRows<T>(query: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
  const rows: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await query(from, from + 999);
    if (error) throw error;
    rows.push(...data ?? []);
    if ((data?.length ?? 0) < 1000) return rows;
  }
}

export function isMissingCardSalesView(error: unknown) {
  const value = error as { code?: string; message?: string } | null;
  return (value?.code === "42P01" || value?.code === "PGRST205")
    && value.message?.includes("ledger_card_sales_v1") === true;
}

function loadSalesRows(start?: string, end?: string, withManual = true) {
  return loadCardRows((from, to) => {
    let query = supabaseServer.from(withManual ? "ledger_card_sales_v1" : "ledger_transactions")
      .select("id,business_date,amount,source_key,memo,source_type");
    if (!withManual) query = query.eq("status", "confirmed").eq("source_type", "pos_sales_daily_payment").like("source_key", "pos:%:card");
    if (start) query = query.gte("business_date", start);
    if (end) query = query.lt("business_date", end);
    return query.order("business_date").order("id").range(from, to);
  });
}

export async function loadCardSalesSource(start?: string, end?: string) {
  try {
    return { sales: await loadSalesRows(start, end), supportsManualCardSales: true };
  } catch (error) {
    if (!isMissingCardSalesView(error)) throw error;
    return { sales: await loadSalesRows(start, end, false), supportsManualCardSales: false };
  }
}

export async function loadCardSales(start?: string, end?: string) {
  return (await loadCardSalesSource(start, end)).sales;
}

export async function loadCardAllocationLines(saleIds?: readonly number[], includeMatchedAmounts = false): Promise<CardAllocationLine[]> {
  const chunks = saleIds === undefined ? [null] : Array.from({ length: Math.ceil(saleIds.length / 200) }, (_, i) => saleIds.slice(i * 200, i * 200 + 200));
  const rows: CardAllocationLine[] = [];
  for (const ids of chunks) {
    const lines = await loadCardRows((from, to) => {
      let query = supabaseServer.from("ledger_card_reconciliation_lines")
        .select(`id,reconciliation_id,pos_card_transaction_id,allocated_gross_amount,reconciliation:ledger_card_reconciliations!inner(status,deposit_date${includeMatchedAmounts ? ",matched_gross_amount,difference_amount" : ""})`)
        .neq("reconciliation.status", "cancelled");
      if (ids) query = query.in("pos_card_transaction_id", ids);
      return query.order("id").range(from, to);
    });
    rows.push(...lines as unknown as CardAllocationLine[]);
    // Active month-end fee allocations consume sale gross exactly like deposit lines.
    const feeLines = await loadCardRows((from, to) => {
      let query = supabaseServer.from("ledger_card_fee_allocation_lines")
        .select("id,closure_id,pos_card_transaction_id,allocated_fee_amount,closure:ledger_card_fee_closures!inner(status,fee_month,finalization_business_date)")
        .neq("closure.status", "cancelled");
      if (ids) query = query.in("pos_card_transaction_id", ids);
      return query.order("id").range(from, to);
    });
    rows.push(...cardFeeRowsAsAllocationLines(feeLines as unknown as CardFeeAllocationRow[]));
  }
  return rows;
}

export async function loadMatchedCardDifference(month: string, sales: readonly CardSale[], lines: readonly CardAllocationLine[]) {
  const dates = new Map(sales.map(sale => [Number(sale.id), sale.business_date]));
  const groups = new Map<number, CardDifferenceLine[]>();
  for (const line of lines) {
    const reconciliation = line.reconciliation;
    if (reconciliation?.status !== "matched") continue;
    const businessDate = dates.get(Number(line.pos_card_transaction_id));
    if (!businessDate || reconciliation.matched_gross_amount == null || reconciliation.difference_amount == null) throw new Error("MATCHED_CARD_LINE_INCOMPLETE");
    const reconciliationId = Number(line.reconciliation_id);
    const group = groups.get(reconciliationId) ?? [];
    group.push({ reconciliationId, businessDate, allocatedGrossAmount: line.allocated_gross_amount, matchedGrossAmount: reconciliation.matched_gross_amount, differenceAmount: reconciliation.difference_amount });
    groups.set(reconciliationId, group);
  }
  const complete: CardDifferenceLine[] = [];
  const partialIds: number[] = [];
  for (const [id, group] of groups) {
    if (sumCardMoney(group.map(line => line.allocatedGrossAmount)) === Number(group[0].matchedGrossAmount)) complete.push(...group);
    else partialIds.push(id);
  }
  // Read sibling allocations only when this month's rows do not cover the matched deposit.
  for (let offset = 0; offset < partialIds.length; offset += 200) {
    const ids = partialIds.slice(offset, offset + 200);
    const siblings = await loadCardRows((from, to) => supabaseServer.from("ledger_card_reconciliation_lines")
      .select("id,reconciliation_id,allocated_gross_amount,sale:ledger_transactions!inner(business_date)")
      .in("reconciliation_id", ids).order("id").range(from, to));
    const seen = new Set<number>();
    for (const line of siblings) {
      const reconciliationId = Number(line.reconciliation_id);
      const original = groups.get(reconciliationId)![0];
      const sale = line.sale as unknown as { business_date: string };
      complete.push({ ...original, businessDate: sale.business_date, allocatedGrossAmount: line.allocated_gross_amount });
      seen.add(reconciliationId);
    }
    if (seen.size !== ids.length) throw new Error("MATCHED_CARD_LINES_MISSING");
  }
  return allocateCardDifferenceBySaleMonth(complete)[month] ?? 0;
}
