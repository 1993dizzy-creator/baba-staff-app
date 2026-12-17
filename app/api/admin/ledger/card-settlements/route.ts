import { calculateCardGross, calculateCardGrossAtMonthEnd, calculateCardDepositSummary, calculateMonthlySettlementDifference, reconcileCardPending, sumCardMoney } from "@/lib/ledger/card-settlements";
import { CARD_FEE_ESTIMATE_EXCEPTION_ACTION, cardFeeExceptionTransactionId, verifyCardFeeEstimateExceptions } from "@/lib/ledger/card-fee-exception";
import { CARD_FEE_EXPENSE_CATEGORY_NAME } from "@/lib/ledger/card-fee-estimate";
import { loadCardRows, loadCardSalesSource, loadCardAllocationLines } from "@/lib/ledger/card-settlement-data";
import {ledgerJson,requireLedgerActor} from "@/lib/ledger/server";
import {supabaseServer} from "@/lib/supabase/server";
export const dynamic="force-dynamic";
const MONTH=/^\d{4}-(0[1-9]|1[0-2])$/;

async function loadBookedFeeExceptions() {
  const audit = await loadCardRows((from, to) => supabaseServer.from("ledger_audit_logs").select("id,after_snapshot,reason,created_at")
    .eq("action", CARD_FEE_ESTIMATE_EXCEPTION_ACTION).order("id").range(from, to));
  const ids = [...new Set(audit.map(cardFeeExceptionTransactionId).filter(id => id !== null))];
  if (!ids.length) return [];
  const [vouchers, corrections] = await Promise.all([
    loadCardRows((from, to) => supabaseServer.from("ledger_transactions")
      .select("id,recognition_month,amount,economic_effect_sign,category:ledger_categories!inner(name),movements:ledger_movements(amount,fund_account:ledger_fund_accounts(code))")
      .in("id", ids).eq("status", "confirmed").eq("type", "expense").eq("source_type", "manual")
      .eq("category.name", CARD_FEE_EXPENSE_CATEGORY_NAME).order("id").range(from, to)),
    loadCardRows((from, to) => supabaseServer.from("ledger_transactions").select("id,correction_of_id")
      .in("correction_of_id", ids).eq("status", "confirmed").order("id").range(from, to)),
  ]);
  const corrected = new Set(corrections.map(row => Number(row.correction_of_id)));
  return verifyCardFeeEstimateExceptions(audit, vouchers.flatMap(row => {
    const movements = row.movements as unknown as { amount: number | string; fund_account: { code: string } | null }[];
    const amount = Number(row.amount) * Number(row.economic_effect_sign ?? 1);
    if (!row.recognition_month || corrected.has(Number(row.id)) || movements.length !== 1
      || movements[0].fund_account?.code !== "card_clearing" || Number(movements[0].amount) !== -amount) return [];
    return [{ id: Number(row.id), month: row.recognition_month.slice(0, 7), amount }];
  }));
}

export async function GET(request: Request) {
  const auth = await requireLedgerActor(); if (auth.response) return auth.response;
  const month = new URL(request.url).searchParams.get("month") ?? "";
  if (!MONTH.test(month)) return ledgerJson({ ok: false, code: "INVALID_MONTH" }, 400);
  try {
    const start = month + "-01", next = new Date(start + "T00:00:00Z");
    next.setUTCMonth(next.getUTCMonth() + 1);
    const end = next.toISOString().slice(0, 10);
    const [accounts, { sales: saleRows, supportsManualCardSales }, reconciliations, lines, verifiedExceptions] = await Promise.all([
      loadCardRows((from, to) => supabaseServer.from("ledger_fund_accounts").select("id,code,display_name,type,is_active").order("sort_order").order("id").range(from, to)),
      loadCardSalesSource(),
      loadCardRows((from, to) => supabaseServer.from("ledger_card_reconciliations").select("id,deposit_transaction_id,deposit_date,destination_fund_account_id,deposit_amount,matched_gross_amount,difference_amount,status,confirmed_at,confirmed_by,cancelled_at,cancelled_by,cancel_reason,memo,destination:ledger_fund_accounts(display_name)").order("deposit_date", { ascending: true }).order("id", { ascending: true }).range(from, to)),
      loadCardAllocationLines(),
      loadBookedFeeExceptions().catch(error => {
        console.error("[LEDGER_CARD_FEE_EXCEPTION_LOOKUP_FAILED]", error);
        return null;
      }),
    ]);
    const clearing = accounts.find(account => account.code === "card_clearing");
    const movements = clearing ? await loadCardRows((from, to) => supabaseServer.from("ledger_movements").select("id,amount,transaction:ledger_transactions!inner(status)").eq("fund_account_id", clearing.id).eq("transaction.status", "confirmed").order("id").range(from, to)) : [];
    const gross = calculateCardGross(saleRows, lines, start, end);
    const monthEndGross = calculateCardGrossAtMonthEnd(saleRows, lines, start, end);
    const deposits = calculateCardDepositSummary(reconciliations, start, end);
    const cardPendingBalance = sumCardMoney(movements.map(row => row.amount));
    const pending = reconcileCardPending({ month, monthlyUnallocatedGross: gross.monthlyUnreconciledGross,
      totalUnallocatedGross: gross.totalUnreconciledGross, accountBalance: cardPendingBalance, verifiedExceptions });
    return ledgerJson({
      ok: true, month, accounts: accounts.filter(account => account.is_active),
      canVerifyManualSales: supportsManualCardSales && auth.actor?.role === "owner",
      reconciliations: reconciliations.filter(row => row.deposit_date >= start && row.deposit_date < end),
      totalReconciliationCount: reconciliations.filter(row => row.status !== "cancelled").length,
      totalHistoryCount: reconciliations.length,
      totalCancelledCount: reconciliations.filter(row => row.status === "cancelled").length,
      latestActiveDepositDate: supportsManualCardSales ? reconciliations.findLast(row => row.status !== "cancelled")?.deposit_date ?? null : null,
      sales: gross.sales.filter(sale => sale.outstandingGrossAmount > 0),
      monthlySales: gross.sales.filter(sale => sale.business_date >= start && sale.business_date < end),
      priorUnreconciledSales: gross.sales.filter(sale => sale.business_date < start && sale.outstandingGrossAmount > 0),
      summary: {
        monthlyCardGross: monthEndGross.monthlyCardGross,
        monthlyReconciledGross: monthEndGross.monthlyReconciledGross,
        monthlySettledGross: monthEndGross.monthlySettledGross,
        monthlyUnreconciledGross: monthEndGross.monthlyUnreconciledGross,
        monthlySettlementDifference: calculateMonthlySettlementDifference(saleRows, lines, reconciliations, start, end),
        totalUnreconciledGross: gross.totalUnreconciledGross,
        cardPendingBalance,
        ...pending,
        legacyDepositReviewCount: reconciliations.filter(row => row.status === "unmatched" || row.status === "partial").length,
        ...deposits,
        // Preserve original response fields for existing consumers.
        unsettledCardGross: gross.totalUnreconciledGross,
        unmatchedDeposits: deposits.monthlyUnmatchedDeposits,
        completedGross: deposits.monthlyCompletedGross,
        completedDeposit: deposits.monthlyCompletedDeposit,
        completedDifference: deposits.monthlyCompletedDifference,
      },
    });
  } catch (error) {
    console.error("[LEDGER_CARD_SETTLEMENTS_GET_FAILED]", error);
    return ledgerJson({ ok: false, code: "CARD_SETTLEMENTS_LOAD_FAILED" }, 500);
  }
}

export async function POST(request: Request) {
  const auth = await requireLedgerActor();
  if (auth.response || !auth.actor) return auth.response;
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const allowed = new Set(["depositAt", "amount", "memo"]);
  if (!body || Object.keys(body).some(key => !allowed.has(key)) || !body.depositAt || !Number.isFinite(Number(body.amount)) || Number(body.amount) <= 0) return ledgerJson({ ok: false, code: "INVALID_BODY" }, 400);
  try {
    const account = await supabaseServer.from("ledger_fund_accounts").select("id")
      .eq("code", "baba_corporate_bank").eq("is_active", true).neq("type", "card_clearing").maybeSingle();
    if (account.error) throw account.error;
    if (!account.data) return ledgerJson({ ok: false, code: "CORPORATE_BANK_ACCOUNT_MISSING" }, 400);
    // One RPC registers the deposit and allocates exactly its amount FIFO; the RPC re-checks the corporate bank.
    const { data, error } = await supabaseServer.rpc("ledger_create_card_deposit_auto_allocate_v1", {
      p_deposit_at: body.depositAt, p_amount: body.amount, p_destination_account_id: account.data.id,
      p_memo: body.memo || null, p_actor_user_id: auth.actor.id,
    });
    if (error) throw error;
    const result = data as { status?: string };
    if (result.status !== "created") {
      const status = result.status;
      return ledgerJson({ ok: false, code: String(status ?? "CARD_DEPOSIT_FAILED").toUpperCase(), result }, status === "forbidden" ? 403 : ["month_closed", "insufficient_unsettled_card_sales", "insufficient_card_pending", "card_fifo_preview_required", "duplicate_card_deposit"].includes(String(status)) ? 409 : 400);
    }
    return ledgerJson({ ok: true, result }, 201);
  } catch (error) {
    console.error("[LEDGER_CARD_DEPOSIT_FAILED]", error);
    return ledgerJson({ ok: false, code: "CARD_DEPOSIT_FAILED" }, 500);
  }
}
