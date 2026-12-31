import { effectivePartnerEmoji } from "@/lib/partners/emoji";
import type { PartnerType } from "@/lib/partners/policy";
import { calculateCardGross, calculateCardGrossAtMonthEnd, cardMoney, sumCardMoney, calculateSalesReceiptExplanation, type PriorMonthCardDepositAllocation } from "@/lib/ledger/card-settlements";
import { loadCardRows, loadCardSales, loadCardAllocationLines, loadMatchedCardDifference } from "@/lib/ledger/card-settlement-data";
import { isDepositMonthCardDifference } from "@/lib/ledger/card-difference-attribution";
import { supabaseServer } from "@/lib/supabase/server";
import { withInventoryDisplay, loadInventoryProjectionIssues } from "@/lib/ledger/inventory-display";
import { buildLedgerEntries, buildReserveLedgerEntries, type CandidateRow, type MealCandidateSource, type PartnerLedgerDefault, type TransactionRow } from "@/lib/ledger/entries";
import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { computePaidExpenseTotal, calculatePurchaseSettlement, confirmedAllocationsThroughMonth, type PayablePayment } from "@/lib/ledger/payables";
import { reservesByFundAccount } from "@/lib/ledger/reserve-balances";
import { computeDisplayedExpense, computeReceivedIncome } from "@/lib/ledger/summary";
import { businessFundMovementNet, computeActualCashOutflow } from "@/lib/ledger/cash-outflow";
import { getBusinessDate, getBusinessMonthEndBoundary } from "@/lib/common/business-time";
import { buildFundAccountView, fundAccountViewMode, fundMovementInScope, fundOpeningBoundaries, normalizeFundMovementRows, type FundAccountReservePlan, type FundAccountViewMode, type FundMovement, type FundMovementSourceRow } from "@/lib/ledger/fund-account-view";
import { buildDashboardCashReport, type PayableAllocationCategory } from "@/lib/ledger/dashboard-cash-report";
import { buildAverageDailySales } from "@/lib/ledger/bep-estimate";
import { buildOtherIncomeBreakdown } from "@/lib/ledger/dashboard-report";
import { cashClassificationStatus, classifyDashboardCash, readDashboardCashClassifications } from "@/lib/ledger/dashboard-cash-classification";
import { prepaymentApplicationDate } from "@/lib/ledger/supplier-prepayments";
import { buildAccrualReport, type AccrualCloseSnapshot, type AccrualCorrectionRow } from "@/lib/ledger/accrual-report";
import { aggregateEffectiveRevenue, calculateEffectiveReceipts } from "@/lib/ledger/effective-revenue";
import { readRevenueReclassification } from "@/lib/ledger/effective-revenue-read";
import { fixedSheetEntryProblem, isPayrollAdvanceManualAction, manualExpenseCategoryNameForPartner } from "@/lib/ledger/manual-entry-policy";

import { analyzePayrollPaymentGroups } from "@/lib/ledger/payroll-payment-groups";
import { createEntriesDiagnostics, type EntriesDiagnostics, type EntriesQueryGroup } from "@/lib/ledger/entries-diagnostics";

export const dynamic = "force-dynamic";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const TYPES = new Set(["expense", "income", "transfer", "balance_adjustment"]);
const TRANSACTION_SELECT = "id,operation_id,type,occurred_at,updated_at,business_date,recognition_month,amount,economic_effect_sign,correction_of_id,status,source_type,source_key,source_snapshot,display_snapshot,source_synced_at,memo,party_id,category:ledger_categories(id,name,kind),party:ledger_parties(name),movements:ledger_movements(amount,fund_account:ledger_fund_accounts(id,code,display_name)),payable:ledger_payables(id,original_amount,due_date,status,allocations:ledger_payable_allocations(allocated_amount,payment:ledger_transactions!payment_transaction_id(id,type,source_type,source_key,source_snapshot,amount,economic_effect_sign,memo,business_date,status,movements:ledger_movements(amount,fund_account:ledger_fund_accounts(id,code,display_name)))))";

// Cash/report inputs only: no payable allocations, display snapshots or source item joins.
const DASHBOARD_TRANSACTION_SELECT = "id,type,business_date,recognition_month,amount,economic_effect_sign,correction_of_id,status,source_type,source_key,source_snapshot,memo,party_id,category:ledger_categories(id),movements:ledger_movements(amount,fund_account:ledger_fund_accounts(id,code))";
const EMPTY_ROWS = { data: [] as never[], error: null };

type BuildFundAccountsInput = Parameters<typeof buildFundAccountView>[0];
// One balance Source of Truth for the full ledger GET and the settings
// accounts scope: same queries, same reserve scope, same buildFundAccountView.
function buildLedgerFundAccounts<T extends BuildFundAccountsInput["accounts"][number]>({ month, fundsViewMode, now, accountRows, openingRows, priorConfirmedMovements, movementRows, reservePlanRows, reserveEntryRows, closeSummary }: {
  month: string;
  fundsViewMode: FundAccountViewMode;
  now: Date;
  accountRows: T[];
  // Raw relation-select rows; normalized below so the general ledger read and
  // scope=accounts share one normalization and balance calculation path.
  openingRows: readonly FundMovementSourceRow[];
  priorConfirmedMovements: readonly FundMovementSourceRow[];
  movementRows: readonly FundMovementSourceRow[];
  reservePlanRows: Array<Omit<FundAccountReservePlan, "entries">>;
  reserveEntryRows: Array<{ reserve_plan_id: number | string; entry_type: string; amount: number | string; occurred_at: string }>;
  closeSummary: unknown;
}) {
  const reserveEntriesByPlan = new Map<number, Array<{ entry_type: string; amount: number | string }>>();
  // Keep existing upper cutoffs and stored close snapshots. The four seeded
  // cash accounts additionally exclude pre-August movements after the cutover.
  const reserveBalanceEntries = fundsViewMode === "closed_snapshot"
    ? []
    : fundsViewMode === "live"
      ? reserveEntryRows.filter((entry) => Date.parse(entry.occurred_at) <= now.getTime())
      : reserveEntryRows;
  for (const entry of reserveBalanceEntries) {
    const planId = Number(entry.reserve_plan_id);
    const entries = reserveEntriesByPlan.get(planId) ?? [];
    entries.push({ entry_type: entry.entry_type, amount: entry.amount });
    reserveEntriesByPlan.set(planId, entries);
  }
  const reservePlans = fundsViewMode === "closed_snapshot" ? [] : reservePlanRows.map((plan) => ({
    ...plan,
    entries: reserveEntriesByPlan.get(Number(plan.id)) ?? [],
  }));
  const accountCodes = new Map(accountRows.map(account => [Number(account.id), account.code]));
  const normalizedMovements = normalizeFundMovementRows(movementRows);
  const boundaries = fundOpeningBoundaries(normalizedMovements, month);
  const inScope = (row: FundMovement) =>
    fundMovementInScope(accountCodes.get(Number(row.fund_account_id)), row.transaction?.business_date ?? "", month, boundaries.get(Number(row.fund_account_id)));
  return buildFundAccountView({
    accounts: accountRows,
    openingMovements: normalizeFundMovementRows(openingRows),
    priorConfirmedMovements: normalizeFundMovementRows(priorConfirmedMovements).filter(inScope),
    movements: normalizedMovements.filter(inScope),
    reservePlans,
    groupReserves: reservesByFundAccount,
    mode: fundsViewMode,
    closeSummary: closeSummary as BuildFundAccountsInput["closeSummary"],
  });
}

export async function GET(request: Request) {
  // Request-local timings only: fixed stage names and durations, never row data.
  const clock = () => typeof performance === "undefined" ? Date.now() : performance.now();
  const started = clock();
  let stageStarted = started;
  const timings: string[] = [];
  const mark = (stage: string) => {
    const now = clock();
    timings.push(`${stage};dur=${Math.max(0, now - stageStarted).toFixed(2)}`);
    stageStarted = now;
  };
  // scope=entries only: query-group timings and one log line for slow requests.
  let diagnostics: EntriesDiagnostics | null = null;
  const respond: typeof ledgerJson = (body, status = 200) => {
    mark("postprocess");
    const response = ledgerJson(body, status);
    mark("serialize");
    const total = clock() - started;
    response.headers?.set("Server-Timing", [...timings, ...(diagnostics?.serverTiming() ?? []), `total;dur=${total.toFixed(2)}`].join(", "));
    diagnostics?.logIfSlow(month, timings.map((timing) => [timing.slice(0, timing.indexOf(";")), Number(timing.slice(timing.indexOf("dur=") + 4))] as const), total);
    return response;
  };
  const auth = await requireLedgerActor();
  mark("auth");
  if (auth.response) return auth.response;
  const url = new URL(request.url);
  const month = url.searchParams.get("month") ?? "";
  // scope=accounts: 장부설정 자금계정 only needs balances, not the month ledger.
  const accountsOnly = url.searchParams.get("scope") === "accounts";
  const dashboardOnly = url.searchParams.get("scope") === "dashboard";
  const cardRateOnly = url.searchParams.get("scope") === "card-rate";
  const entriesOnly = url.searchParams.get("scope") === "entries";
  if (!MONTH.test(month)) return respond({ ok: false, code: "INVALID_MONTH" }, 400);
  if (entriesOnly) diagnostics = createEntriesDiagnostics();
  // Settles exactly like the original promise; only records when it did.
  const tracked = <P extends PromiseLike<unknown>>(group: EntriesQueryGroup, promise: P) => diagnostics ? diagnostics.group(group, promise) : promise;
  const monthStart = `${month}-01`;
  const { businessDateExclusive: nextMonth, cutoffAt: monthEndCutoffAt } = getBusinessMonthEndBoundary(month);
  // Business day starts at 03:00 Asia/Ho_Chi_Minh, so the month window does too.
  const monthStartCutoffAt = `${monthStart}T03:00:00+07:00`;

  try {
    if (cardRateOnly) {
      const [sales, deposits] = await Promise.all([
        loadCardSales(monthStart, nextMonth),
        loadCardRows((from, to) => supabaseServer.from("ledger_card_reconciliations")
          .select("difference_amount,status,matched_gross_amount").neq("status", "cancelled")
          .gte("deposit_date", monthStart).lt("deposit_date", nextMonth).order("id").range(from, to)),
      ]);
      const lines = await loadCardAllocationLines(sales.map(row => Number(row.id)));
      const matched = deposits.filter(row => row.status === "matched");
      const gross = sumCardMoney(matched.map(row => row.matched_gross_amount));
      return respond({ ok: true, month, cardEstimateInputs: {
        actualDifferenceRate: gross > 0 ? sumCardMoney(matched.map(row => row.difference_amount)) / gross : null,
        hasFifo: deposits.some(row => row.status === "auto_allocated") || lines.some(line => line.reconciliation?.status === "auto_allocated"),
      } });
    }
    const now = new Date();
    const currentBusinessDate = getBusinessDate(now);
    const closureResult = month === currentBusinessDate.slice(0, 7)
      ? { data: null, error: null }
      : await supabaseServer.from("ledger_month_closures")
          .select("status,revision,summary_snapshot")
          .eq("month", monthStart)
          .eq("status", "closed")
          .maybeSingle();
    mark("closure_read");
    diagnostics?.startBaseReads();
    if (closureResult.error) throw closureResult.error;
    const fundsViewMode = fundAccountViewMode(month, currentBusinessDate, Boolean(closureResult.data));
    const cashTrendPromise = dashboardOnly && month >= "2026-08" ? Promise.resolve(supabaseServer.from("ledger_month_closures")
      .select("month,funds:summary_snapshot->funds->accounts").eq("status", "closed")
      .gte("month", "2026-08-01").lt("month", nextMonth).order("month")).catch(() => null) : null;
    const accountsPromise = supabaseServer.from("ledger_fund_accounts").select("id,code,type,holder_name,display_name,is_active,is_business_fund,sort_order").order("sort_order");
    const categoriesPromise = supabaseServer.from("ledger_categories").select("id,name,kind,parent_id,cost_behavior,is_active,parent:ledger_categories!parent_id(name)").eq("is_active", true).order("kind").order("name");
    const partiesPromise = dashboardOnly || entriesOnly ? Promise.resolve(EMPTY_ROWS) : supabaseServer.from("ledger_parties").select("id,name,type,is_active").eq("is_active", true).order("name");
    const partnerPromise = supabaseServer.from("business_partners").select("id,name,partner_type,partner_subtype_id,payment_mode,default_fund_account_id,is_active").order("name");
    const partnerSubtypePromise = supabaseServer.from("business_partner_subtypes").select("id,code,emoji");
    const bridgePromise = supabaseServer.from("business_partner_ledger_parties").select("business_partner_id,ledger_party_id");
    const movementsQuery = () => supabaseServer.from("ledger_movements").select("fund_account_id,amount,transaction:ledger_transactions!inner(status,occurred_at,business_date,type)").eq("transaction.status", "confirmed");
    const movementsPromise = fundsViewMode === "closed_snapshot"
      ? Promise.resolve({ data: [], error: null })
      : loadLedgerAggregateRows((from, to) => {
          const query = movementsQuery();
          const scoped = fundsViewMode === "live"
            ? query.lte("transaction.occurred_at", now.toISOString())
            : query.lt("transaction.business_date", nextMonth);
          return scoped.order("id", { ascending: true }).range(from, to);
        });
    const openingPromise = loadLedgerAggregateRows((from, to) => supabaseServer.from("ledger_movements").select("fund_account_id,amount,transaction:ledger_transactions!inner(status,type,business_date,source_type)").eq("transaction.status", "confirmed").eq("transaction.type", "opening").eq("transaction.business_date", monthStart).order("id", { ascending: true }).range(from, to));
    // Plans are also needed in closed months to label the reserve history rows.
    const reservesPromise = dashboardOnly && fundsViewMode === "closed_snapshot" ? Promise.resolve(EMPTY_ROWS) : loadLedgerAggregateRows((from, to) => supabaseServer.from("ledger_reserve_plans")
      .select("id,name,is_active,fund_account_id,linked_recurring_plan:ledger_recurring_expense_plans(source_key_prefix)")
      .order("id", { ascending: true }).range(from, to));
    // One query serves both the cumulative reserve balance and the month's
    // informational reserve history rows. Open months load every entry up to the
    // month-end cutoff (balance filtering happens in memory below); a closed
    // month uses its snapshot balance, so only the month window is loaded.
    const reserveEntriesQuery = () => supabaseServer.from("ledger_reserve_entries")
      .select("id,reserve_plan_id,entry_type,amount,occurred_at,memo")
      .lt("occurred_at", monthEndCutoffAt);
    // The dashboard's accrual view lists the month's reserve entries (not costs), so a
    // closed month loads its month window too; closed balances still use the snapshot.
    const reserveEntriesPromise = loadLedgerAggregateRows((from, to) => {
      const query = reserveEntriesQuery();
      const scoped = fundsViewMode === "closed_snapshot"
        ? query.gte("occurred_at", monthStartCutoffAt)
        : query;
      return scoped.order("id", { ascending: true }).range(from, to);
    });
    if (accountsOnly) {
      const [accountsResult, movementsResult, openingResult, reservesResult, reserveEntriesResult] = await Promise.all([
        accountsPromise, movementsPromise, openingPromise, reservesPromise, reserveEntriesPromise,
      ]);
      mark("base_reads");
      for (const result of [accountsResult, movementsResult, openingResult, reservesResult, reserveEntriesResult]) if (result.error) throw result.error;
      const priorConfirmedMovements = (openingResult.data?.length ?? 0) > 0 ? [] : await loadPriorConfirmedFundMovements(monthStart);
      mark("prior_movements");
      const accounts = buildLedgerFundAccounts({
        month, fundsViewMode, now, accountRows: accountsResult.data ?? [], openingRows: openingResult.data ?? [], priorConfirmedMovements,
        movementRows: movementsResult.data ?? [], reservePlanRows: reservesResult.data ?? [], reserveEntryRows: reserveEntriesResult.data ?? [],
        closeSummary: closureResult.data?.summary_snapshot,
      });
      return respond({ ok: true, month, scope: "accounts", fundsView: { month, mode: fundsViewMode, asOf: fundsViewMode === "live" ? now.toISOString() : monthEndCutoffAt, businessDateExclusive: fundsViewMode === "live" ? null : nextMonth }, accounts });
    }
    const profitPromise = dashboardOnly
      ? loadLedgerAggregateRows((from, to) => supabaseServer.from("ledger_transactions").select("id,type,amount,economic_effect_sign,category_id,source_type,business_date").eq("status", "confirmed").gte("recognition_month", monthStart).lt("recognition_month", nextMonth).in("type", ["income", "expense", "sales", "expense_recognition"]).order("id", { ascending: true }).range(from, to))
      : loadLedgerAggregateRows((from, to) => supabaseServer.from("ledger_transactions").select("type,amount,economic_effect_sign,category_id").eq("status", "confirmed").gte("recognition_month", monthStart).lt("recognition_month", nextMonth).in("type", ["income", "expense", "sales"]).order("id", { ascending: true }).range(from, to));
    const recognitionProfitPromise = dashboardOnly ? Promise.resolve(EMPTY_ROWS) : loadLedgerAggregateRows((from, to) => supabaseServer.from("ledger_transactions").select("type,amount,economic_effect_sign,category_id").eq("status", "confirmed").gte("recognition_month", monthStart).lt("recognition_month", nextMonth).eq("type", "expense_recognition").order("id", { ascending: true }).range(from, to));
    // Card gross sales include verified manual card income, before card-company fees.
    const cardGrossSalesPromise = loadCardSales(monthStart, nextMonth);
    // Actual card deposits: this month's real bank deposits from the card company (deposit_date scoped, not the sale's month).
    const actualCardDepositsPromise = loadCardRows((from, to) => {
      const deposits = supabaseServer.from("ledger_card_reconciliations");
      const query = dashboardOnly ? deposits.select("deposit_amount,difference_amount,status,matched_gross_amount") : deposits.select("deposit_amount,difference_amount,status");
      return query.neq("status", "cancelled").gte("deposit_date", monthStart).lt("deposit_date", nextMonth).order("id").range(from, to);
    });
    // Earlier sale months, actual selected-month deposits: no estimate from an
    // earlier month's outstanding balance. Every allocation page is read.
    const priorMonthCardDepositsPromise = loadCardRows((from, to) => supabaseServer.from("ledger_card_reconciliation_lines")
      .select("reconciliation_id,allocated_gross_amount,sale:ledger_transactions!inner(business_date,source_type,source_key),reconciliation:ledger_card_reconciliations!inner(status,deposit_date,deposit_amount,matched_gross_amount)")
      .eq("sale.status", "confirmed")
      .lt("sale.business_date", monthStart).neq("reconciliation.status", "cancelled")
      .gte("reconciliation.deposit_date", monthStart).lt("reconciliation.deposit_date", nextMonth)
      .order("id", { ascending: true }).range(from, to));
    // Root expense/expense_recognition transactions recognized this month, with their
    // linked payable (if any) — the base population for the paidExpense formula below.
    const paidExpenseRootsPromise = dashboardOnly ? Promise.resolve(EMPTY_ROWS) : loadLedgerAggregateRows((from, to) => supabaseServer.from("ledger_transactions").select("id,amount,economic_effect_sign,source_type,correction_of_id,payable:ledger_payables(status,allocations:ledger_payable_allocations(allocated_amount,payment:ledger_transactions!payment_transaction_id(id,type,source_type,source_key,source_snapshot,amount,economic_effect_sign,memo,business_date,status,movements:ledger_movements(amount))))").eq("status", "confirmed").gte("recognition_month", monthStart).lt("recognition_month", nextMonth).in("type", ["expense", "expense_recognition"]).order("id", { ascending: true }).range(from, to));
    // Confirmed corrections targeting ANY transaction (not date-scoped: ledger_create_correction_v1
    // always books a correction into a different, later month than its — closed — original, so a
    // correction of this month's root can itself be recognized in any later open month).
    const paidExpenseCorrectionsPromise = dashboardOnly ? Promise.resolve(EMPTY_ROWS) : loadLedgerAggregateRows((from, to) => supabaseServer.from("ledger_transactions").select("correction_of_id,amount,economic_effect_sign").eq("status", "confirmed").eq("source_type", "ledger_correction").not("correction_of_id", "is", null).order("id", { ascending: true }).range(from, to));
    const confirmedMealCandidatesPromise = dashboardOnly ? Promise.resolve(EMPTY_ROWS) : supabaseServer.from("ledger_candidates")
      .select("resolved_transaction_id,source_snapshot,source_drift_snapshot,source_drift_fingerprint")
      .eq("candidate_type", "employee_meal").eq("source_type", "attendance_meal_daily")
      .eq("status", "confirmed").gte("business_date", monthStart).lt("business_date", nextMonth)
      .not("resolved_transaction_id", "is", null);
    // Dashboard-only accrual view inputs (display only, lib/ledger/accrual-report.ts):
    // every category incl. inactive ones, and this month's ledger corrections.
    const accrualInputsPromise = dashboardOnly ? Promise.all([
      supabaseServer.from("ledger_categories").select("id,name,kind,parent_id").order("id"),
      loadLedgerAggregateRows((from, to) => supabaseServer.from("ledger_transactions").select("id,type,business_date,amount,economic_effect_sign,category_id,source_type,source_key,correction_of_id,memo,source_snapshot").eq("status", "confirmed").eq("source_type", "ledger_correction").gte("recognition_month", monthStart).lt("recognition_month", nextMonth).in("type", ["sales", "expense", "expense_recognition"]).order("id", { ascending: true }).range(from, to)),
    ]) : null;
    // Awaited in the dashboard branch; a failure before that must not be unhandled.
    accrualInputsPromise?.catch(() => undefined);
    const [accountsResult, categoriesResult, partiesResult, partnerResult, partnerSubtypeResult, bridgeResult, profitResult, recognitionProfitResult, movementsResult, openingResult, cardGrossSalesResult, actualCardDepositsResult, reservesResult, reserveEntriesResult, paidExpenseRootsResult, paidExpenseCorrectionsResult, confirmedMealCandidatesResult, transactions, candidates, priorMonthCardDepositAllocations, revenueProjection, cashEvidence] = await Promise.all([
      tracked("ref", accountsPromise), tracked("ref", categoriesPromise), partiesPromise, tracked("ref", partnerPromise), tracked("ref", partnerSubtypePromise), tracked("ref", bridgePromise), tracked("prof", profitPromise),
      tracked("prof", recognitionProfitPromise), fundsViewMode === "closed_snapshot" ? movementsPromise : tracked("fund", movementsPromise), tracked("fund", openingPromise), tracked("card", cardGrossSalesPromise), tracked("card", actualCardDepositsPromise), tracked("fund", reservesPromise), tracked("fund", reserveEntriesPromise), tracked("pexp", paidExpenseRootsPromise), tracked("pcor", paidExpenseCorrectionsPromise),
      tracked("cand", confirmedMealCandidatesPromise), dashboardOnly ? loadDashboardTransactions(monthStart, nextMonth) : loadMonthTransactions(monthStart, nextMonth, diagnostics), dashboardOnly ? Promise.resolve([] as CandidateRow[]) : tracked("cand", loadPendingInventoryCandidates(monthStart, nextMonth)), tracked("card", priorMonthCardDepositsPromise),
      readRevenueReclassification(supabaseServer, monthStart, nextMonth),
      dashboardOnly ? readDashboardCashClassifications(supabaseServer, monthStart, nextMonth) : null,
    ]);
    diagnostics?.endBaseReads();
    mark("base_reads");
    for (const result of [accountsResult,categoriesResult,partiesResult,partnerResult,partnerSubtypeResult,bridgeResult,profitResult,recognitionProfitResult,movementsResult,openingResult,reservesResult,reserveEntriesResult,paidExpenseRootsResult,paidExpenseCorrectionsResult,confirmedMealCandidatesResult]) if (result.error) throw result.error;
    const priorConfirmedMovements = (openingResult.data?.length ?? 0) > 0
      ? []
      : await loadPriorConfirmedFundMovements(monthStart);
    mark("prior_movements");
    const profitRows = dashboardOnly
      ? [...(profitResult.data ?? []).filter(row => row.type !== "expense_recognition"), ...(profitResult.data ?? []).filter(row => row.type === "expense_recognition")]
      : [...(profitResult.data??[]),...(recognitionProfitResult.data??[])];
    const effective = revenueProjection?.length ? aggregateEffectiveRevenue(month, revenueProjection) : null;
    const signedAmount = (row: { amount: number | string; economic_effect_sign?: number | string | null }) => Number(row.amount) * Number(row.economic_effect_sign ?? 1);
    const originalSales = profitRows.filter(row => row.type === "sales").reduce((sum, row) => sum + signedAmount(row), 0);
    const originalOtherIncome = profitRows.filter(row => row.type === "income").reduce((sum, row) => sum + signedAmount(row), 0);
    const salesIncome = originalSales + (effective?.reclassifiedSales ?? 0);
    const otherIncome = originalOtherIncome - (effective?.otherIncomeReduction ?? 0);
    const recognizedIncome = salesIncome + otherIncome;
    const expense = profitRows.filter((row) => row.type === "expense" || row.type === "expense_recognition").reduce((sum,row) => sum + Number(row.amount) * Number(row.economic_effect_sign ?? 1),0);
    const salesOperatingProfit = salesIncome - expense;
    mark("profit_processing");
    const lines = await loadCardAllocationLines(cardGrossSalesResult.map(row => Number(row.id)), dashboardOnly);
    const matchedCardDifference = dashboardOnly ? loadMatchedCardDifference(month, cardGrossSalesResult, lines).catch(error => {
      console.error("[LEDGER_DASHBOARD_CARD_ATTRIBUTION_FAILED]", error);
      return null;
    }) : null;
    mark("card_allocations_read");
    const cardGross = calculateCardGrossAtMonthEnd(cardGrossSalesResult, lines, monthStart, nextMonth);
    const cardGrossSales = cardGross.monthlyCardGross;
    const manualCardGross = sumCardMoney(cardGrossSalesResult.filter(row => row.source_type === "manual").map(row => row.amount));
    mark("card_gross_processing");
    const feeClosureResult = await supabaseServer.from("ledger_card_fee_closures").select("id").eq("fee_month",monthStart).eq("status","confirmed").maybeSingle();
    mark("card_fee_read");
    if (feeClosureResult.error) throw feeClosureResult.error;
    const cardFeePending = cardGrossSales > 0 && !feeClosureResult.data;
    const reconciledCardGross = cardGross.monthlyReconciledGross;
    const unreconciledCardGross = cardGross.monthlyUnreconciledGross;
    const actualCardDeposits = sumCardMoney(actualCardDepositsResult.map(row => row.deposit_amount));
    const cardSettlementDifference = sumCardMoney(actualCardDepositsResult.filter(row => row.status === "matched").map(row => row.difference_amount ?? 0));
    const unsettledCardGross = unreconciledCardGross;
    const receivedIncome = computeReceivedIncome(originalSales + originalOtherIncome, cardGrossSales, actualCardDeposits);
    const businessMonthRows = transactions.filter(row => row.business_date >= monthStart && row.business_date < nextMonth);
    const businessFundAccountIds = new Set((accountsResult.data ?? []).filter(account => account.is_business_fund).map(account => Number(account.id)));
    const balanceAccountIds = new Set((accountsResult.data ?? [])
      .filter((account) => account.is_business_fund && account.type !== "card_clearing" && account.code !== "card_clearing")
      .map((account) => Number(account.id)));
    const classified = classifyDashboardCash(businessMonthRows, cashEvidence?.records ?? null, balanceAccountIds, new Set([
      ...(effective?.reclassifiedFundTransactionIds ?? []),
      ...(effective?.cashIncomeRemainders.keys() ?? []),
    ]));
    const useBusinessDate = Boolean(effective) || cashEvidence !== null;
    const baseCashIncome = useBusinessDate ? businessMonthRows.filter(row => row.type === "income").reduce((sum, row) => sum + signedAmount(row), 0) : originalOtherIncome;
    const baseCashSales = useBusinessDate ? businessMonthRows.filter(row => row.type === "sales").reduce((sum, row) => sum + signedAmount(row), 0) : originalSales;
    const posSalesRows = businessMonthRows.filter(row => row.type === "sales" && row.source_type === "pos_sales_daily_payment");
    const receiptPosSales = useBusinessDate ? posSalesRows.reduce((sum, row) => sum + signedAmount(row), 0) : originalSales;
    const posSales = posSalesRows.filter(row => row.recognition_month === monthStart).reduce((sum, row) => sum + signedAmount(row), 0);
    const receipts = effective && calculateEffectiveReceipts(computeReceivedIncome(baseCashSales, cardGrossSales - manualCardGross, actualCardDeposits), baseCashIncome - manualCardGross, effective);
    const reportingSummary = {
      income: recognizedIncome, otherIncome, receivedIncome, expense, operatingProfit: recognizedIncome - expense, cardFeePending,
      ...(manualCardGross > 0 && !effective ? { salesReceipts: receivedIncome - otherIncome + manualCardGross, otherCashIncome: otherIncome - manualCardGross } : {}),
      ...(effective && receipts ? {
        salesIncome, posSales, otherSales: salesIncome - posSales, ...receipts,
        paymentSwitchReceipts: effective.paymentSwitchReceipts, reclassifiedFundSales: effective.reclassifiedFundSales,
        balanceAdjustmentRemainder: effective.balanceAdjustmentRemainder,
        salesOperatingProfit, incomeInclusiveProfit: recognizedIncome - expense,
      } : {}),
    };
    const actualCashOutflow = computeActualCashOutflow(transactions, businessFundAccountIds, month);
    mark("cash_processing");
    const [payableAllocationCategories, prepaidCategoryIds] = entriesOnly
      ? [[] as PayableAllocationCategory[], new Map<number, number>()] as const
      : await Promise.all([
      loadPayableAllocationCategories(
        transactions.filter((row) => row.type === "payable_payment").map((row) => Number(row.id)),
        // Supplier prepayments (선결제): a link to a later receipt never re-categorizes this month.
        new Map(transactions.filter((row) => row.type === "payable_payment" && row.source_snapshot?.prepayment === true).map((row) => [Number(row.id), String(row.business_date)])),
        nextMonth,
      ),
      loadPrepaidCategoryIds(transactions),
    ]);
    mark("cash_inputs");
    const cashTransactions = entriesOnly ? [] : transactions.map((row) => {
      if (row.type !== "prepaid_expense_payment") return row;
      const planId = Number(row.source_snapshot?.planId);
      const categoryId = prepaidCategoryIds.get(planId);
      return categoryId == null ? row : {
        ...row,
        source_snapshot: { ...(row.source_snapshot ?? {}), categoryId },
      };
    });
    const cashReportResult = entriesOnly ? null : buildDashboardCashReport(
      cashTransactions,
      categoriesResult.data ?? [],
      payableAllocationCategories,
      businessFundAccountIds,
      month,
      balanceAccountIds,
      effective?.reclassifiedFundTransactionIds,
      cashEvidence ? classified : undefined,
      cashEvidence ? revenueProjection ?? [] : undefined,
    );
    const { receipts: movementReceipts, ...cashReportParts } = cashReportResult ?? { receipts: undefined };
    const cashReport = entriesOnly ? null : cashReportParts;
    const eligiblePriorCardDeposits = priorMonthCardDepositAllocations.filter(row => {
      const sale = row.sale as unknown as { source_type: string; source_key: string | null };
      return sale?.source_type === "manual" || (sale?.source_type === "pos_sales_daily_payment" && sale.source_key?.endsWith(":card"));
    });
    const salesReceiptExplanation = calculateSalesReceiptExplanation({
      posSales: receiptPosSales, otherSalesReceipts: manualCardGross + (useBusinessDate ? baseCashSales - receiptPosSales + (effective?.salesReceipts ?? 0) : 0),
      noncashWriteoff: classified.salesReduction,
      actualSalesReceipts: movementReceipts?.salesReceipts ?? receipts?.salesReceipts ?? receivedIncome - otherIncome + manualCardGross,
      monthEndUnsettledCardSales: cardGross.monthlyUnreconciledGross,
      allocations: eligiblePriorCardDeposits as unknown as PriorMonthCardDepositAllocation[], start: monthStart, end: nextMonth,
    });
    const reserveEntryRows = reserveEntriesResult.data ?? [];
    const accounts = buildLedgerFundAccounts({
      month, fundsViewMode, now, accountRows: accountsResult.data ?? [], openingRows: openingResult.data ?? [], priorConfirmedMovements,
      movementRows: movementsResult.data ?? [], reservePlanRows: reservesResult.data ?? [], reserveEntryRows,
      closeSummary: closureResult.data?.summary_snapshot,
    });
    const accountById = new Map(accounts.map(account => [Number(account.id), account]));
    const partnerById = new Map((partnerResult.data ?? []).map(partner => [Number(partner.id), partner]));
    const partnerSubtypeById = new Map((partnerSubtypeResult.data ?? []).map(subtype => [Number(subtype.id), subtype]));
    const activeCategoryByName = new Map((categoriesResult.data ?? []).map(category => [String(category.name), category]));
    const partnerDefaultsByParty = new Map<number, PartnerLedgerDefault>();
    const partners = (bridgeResult.data ?? []).flatMap(bridge => {
      const partner = partnerById.get(Number(bridge.business_partner_id));
      if (!partner) return [];
      const defaultFundAccountId = partner.default_fund_account_id === null ? null : Number(partner.default_fund_account_id);
      const partnerSubtypeId = partner.partner_subtype_id === null ? null : Number(partner.partner_subtype_id);
      const partnerSubtype = partnerSubtypeId === null ? null : partnerSubtypeById.get(partnerSubtypeId) ?? null;
      const partnerSubtypeCode = partnerSubtype?.code ?? null;
      const manualExpenseCategoryName = manualExpenseCategoryNameForPartner(partner.partner_type, partnerSubtypeCode);
      const manualExpenseCategory = manualExpenseCategoryName === null ? null : activeCategoryByName.get(manualExpenseCategoryName) ?? null;
      partnerDefaultsByParty.set(Number(bridge.ledger_party_id), {
        paymentMode: partner.payment_mode, defaultFundAccountId,
        defaultFundAccountName: defaultFundAccountId === null ? null : accountById.get(defaultFundAccountId)?.display_name ?? null,
      });
      return [{
        id: Number(partner.id), name: partner.name, ledgerPartyId: Number(bridge.ledger_party_id),
        partnerType: partner.partner_type, partnerSubtypeId, partnerSubtypeCode,
        emoji: effectivePartnerEmoji(partner.partner_type as PartnerType, partnerSubtype),
        manualExpenseCategoryId: manualExpenseCategory ? Number(manualExpenseCategory.id) : null,
        manualExpenseCategoryName,
        paymentMode: partner.payment_mode, defaultFundAccountId, isActive: partner.is_active,
      }];
    });
    if (dashboardOnly) {
      const [reportCategoriesResult, accrualCorrectionsResult] = await accrualInputsPromise!;
      if (reportCategoriesResult.error) throw reportCategoriesResult.error;
      const attributed = await matchedCardDifference;
      const recognizedCosts = (profitResult.data ?? []) as Array<{ type: string; source_type?: string; amount: number | string; economic_effect_sign?: number | string | null }>;
      const recognizedDifference = cardMoney(recognizedCosts.filter(row => (row.type === "expense" || row.type === "expense_recognition") && isDepositMonthCardDifference(row.source_type)).reduce((sum, row) => sum + signedAmount(row), 0));
      const recognizedPayroll = cardMoney(recognizedCosts.filter(row => row.type === "expense_recognition" && row.source_type === "payroll_completed_batch").reduce((sum, row) => sum + signedAmount(row), 0));
      const currentGross = calculateCardGross(cardGrossSalesResult, lines, monthStart, nextMonth);
      const matchedDepositGross = sumCardMoney(actualCardDepositsResult.filter(row => row.status === "matched").map(row => "matched_gross_amount" in row ? Number(row.matched_gross_amount ?? 0) : 0));
      const fifoSaleAllocations = lines.some(line => line.reconciliation?.status === "auto_allocated");
      const currentSummary = { ...reportingSummary, salesIncome, recognizedPayroll,
        ...(movementReceipts ? { salesReceipts: movementReceipts.salesReceipts, otherCashIncome: movementReceipts.otherCashIncome,
          receivedIncome: movementReceipts.netReceipts, netReceipts: movementReceipts.netReceipts } : {}),
        cardFeePending: cardFeePending && (fifoSaleAllocations || currentGross.monthlyCardGross > currentGross.monthlySettledGross),
        cardAttributionAdjustment: attributed === null ? null : cardMoney(attributed - recognizedDifference) };
      const cardEstimateInputs = {
        monthlyCardGross: currentGross.monthlyCardGross,
        monthlySettledGross: currentGross.monthlySettledGross,
        monthlySettlementDifference: attributed,
        actualDifferenceRate: matchedDepositGross > 0 ? cardSettlementDifference / matchedDepositGross : null,
        hasFifo: fifoSaleAllocations || actualCardDepositsResult.some(row => row.status === "auto_allocated"),
        feeFinalized: Boolean(feeClosureResult.data),
      };
      const monthWindow = [Date.parse(monthStartCutoffAt), Date.parse(monthEndCutoffAt)];
      const accrual = buildAccrualReport({
        categories: reportCategoriesResult.data ?? [],
        profitRows,
        corrections: (accrualCorrectionsResult.data ?? []) as AccrualCorrectionRow[],
        prepaidRows: transactions,
        businessFundAccountIds,
        reserveEntries: reserveEntryRows.filter((entry) => Date.parse(entry.occurred_at) >= monthWindow[0] && Date.parse(entry.occurred_at) < monthWindow[1]),
        summary: currentSummary,
        closeSnapshot: closureResult.data?.summary_snapshot as AccrualCloseSnapshot,
        closeRevision: closureResult.data?.revision == null ? null : Number(closureResult.data.revision),
      });
      const incomeMovementById = movementReceipts && new Map(movementReceipts.incomeRows.map(({ transaction, amount }) => [String(transaction.id), amount]));
      const cashIncomeRows = effective || movementReceipts ? businessMonthRows.filter(row => row.type === "income")
        .map(row => {
          const remaining = incomeMovementById ? incomeMovementById.get(String(row.id)) ?? 0 : effective?.cashIncomeRemainders.get(String(row.id));
          return remaining === undefined ? row : { ...row, amount: remaining, economic_effect_sign: 1 };
        }).filter(row => signedAmount(row) !== 0) : null;
      const trendRows = (await cashTrendPromise)?.data ?? [];
      const cashTrend = trendRows.flatMap(({ month: date, funds }) => {
        if (!Array.isArray(funds)) return [];
        const included = funds.flatMap(account => {
          if (account === null || typeof account !== "object" || Array.isArray(account) || !balanceAccountIds.has(Number(account.id))) return [];
          return [account.balance == null ? NaN : Number(account.balance)];
        });
        if (!included.length || included.some(balance => !Number.isFinite(balance))) return [];
        return [{ month: String(date).slice(0, 7), balance: cardMoney(included.reduce((sum, balance) => sum + balance, 0)) }];
      });
      const discountPayments = new Map(businessMonthRows.filter(row => row.type === "payable_payment").map(row => [String(row.id), row]));
      const invalid = classified.invalid + (cashEvidence?.invalid ?? 0) + (movementReceipts?.conflicts ?? 0);
      const recognizedPos = cardMoney(recognizedCosts.filter(row => row.type === "sales" && row.source_type === "pos_sales_daily_payment")
        .reduce((sum, row) => sum + signedAmount(row), 0));
      // The report helpers receive the same cash/profit/balance inputs. Detail
      // rows below are only the income drilldown; every transaction above was
      // retained when calculating cash flows, including reversals/corrections.
      return respond({
        ok: true, month, scope: "dashboard", accrual,
        periodAvailable: Boolean(closureResult.data) || (month <= currentBusinessDate.slice(0, 7) &&
          (businessMonthRows.length > 0 || profitRows.length > 0)),
        fundsView: { month, mode: fundsViewMode, asOf: fundsViewMode === "live" ? now.toISOString() : monthEndCutoffAt, businessDateExclusive: fundsViewMode === "live" ? null : nextMonth },
        salesReceiptExplanation,
        summary: { ...currentSummary, actualCashOutflow: (movementReceipts ? cashReportResult?.actualCashOutflowMovement :
          cashReportResult?.expenseBreakdown.reduce((total, row) => total + row.amount, 0)) ?? actualCashOutflow }, cardEstimateInputs,
        cashBasis: movementReceipts ? "movement" : "legacy",
        ...(movementReceipts && movementReceipts.cardDeposits !== actualCardDeposits ? {
          cardDepositDifference: { movement: movementReceipts.cardDeposits, reconciliation: actualCardDeposits },
        } : {}),
        salesBreakdown: { pos: recognizedPos, additional: cardMoney(originalSales - recognizedPos), reclassified: effective?.reclassifiedSales ?? 0 },
        cashClassification: { installed: classified.installed, applied: classified.applied, invalid,
          status: cashClassificationStatus(cashEvidence, classified.applied, invalid), revenueConflicts: movementReceipts?.conflicts ?? 0 },
        cashReceiptEvidence: [...classified.outflow.values()].filter(row => row.kind === "noncash_writeoff" || row.kind === "settlement_discount")
          .map(({ evidence }) => {
            const relatedId = String(evidence.related_transaction_id);
            const payment = evidence.kind === "settlement_discount" ? discountPayments.get(relatedId) : undefined;
            return { kind: evidence.kind, transactionId: String(evidence.transaction_id), auditId: String(evidence.evidence_audit_id),
              relatedId, amount: Number(evidence.amount),
              ...(payment ? { paymentBeforeDiscount: -businessFundMovementNet(payment, balanceAccountIds) } : {}) };
          }),
        insuranceReview: accrual.expenses.some(row => row.details.some(detail => detail.name === "보험" && detail.amount > 0))
          && businessMonthRows.some(row => row.type === "expense" && Number(row.amount) > 0 &&
            (reportCategoriesResult.data ?? []).some(category => category.id === row.category?.id && category.name === "보험")
            && row.movements?.some(movement => Number(movement.amount) < 0)),
        cardPending: { monthEnd: cardGross.monthlyUnreconciledGross, outstanding: currentGross.monthlyUnreconciledGross },
        cashTrend,
        // Display-only BEP-02 aggregate of the rows loaded above (no extra query).
        averageDailySales: buildAverageDailySales({ month, currentBusinessDate, rows: businessMonthRows }),
        // Display-only P&L other income composition from the rows loaded above (no extra query).
        otherIncomeBreakdown: buildOtherIncomeBreakdown({ categories: reportCategoriesResult.data ?? [], rows: profitRows.flatMap(row => "id" in row ? [{ ...row, id: Number(row.id) }] : []), detailRows: transactions,
          month, reclassifiedToSales: effective?.otherIncomeReduction ?? 0, total: otherIncome }),
        cashReport,
        accounts: accounts.map(({ code, type, display_name, is_business_fund, balance, openingBalance }) => ({ code, type, display_name, is_business_fund, balance, openingBalance })),
        categories: (categoriesResult.data ?? []).map(({ id, name, kind, parent_id }) => ({ id, name, kind, parent_id })),
        profitTransactions: cashIncomeRows?.map(({ type, amount, economic_effect_sign, category }) => ({ type, amount, economic_effect_sign, category_id: category?.id })) ?? profitRows.filter(row => row.type === "income"),
        partners: partners.map(({ ledgerPartyId, emoji }) => ({ ledgerPartyId, emoji })),
        transactions: (cashIncomeRows ?? transactions.filter(row => row.type === "income")).map(({ id, type, amount, economic_effect_sign, recognition_month, memo, party_id, category }) => ({ id, type, amount, economic_effect_sign, recognition_month, memo, party_id, category })),
      });
    }
    const correctionsByRoot = new Map<number, { amount: number; economicEffectSign: number }[]>();
    for (const row of paidExpenseCorrectionsResult.data ?? []) {
      const key = Number(row.correction_of_id);
      const list = correctionsByRoot.get(key) ?? [];
      list.push({ amount: Number(row.amount), economicEffectSign: Number(row.economic_effect_sign) });
      correctionsByRoot.set(key, list);
    }
    const paidExpenseRoots = (paidExpenseRootsResult.data ?? []).map((row) => ({
      id: Number(row.id),
      amount: Number(row.amount),
      economicEffectSign: Number(row.economic_effect_sign),
      sourceType: String(row.source_type),
      correctionOfId: row.correction_of_id == null ? null : Number(row.correction_of_id),
      payableStatus: (row.payable as unknown as { status: string; allocations?: { allocated_amount: number | string; payment?: { business_date: string; status: string } | null }[] } | null)?.status ?? null,
      allocatedAmount: calculatePurchaseSettlement(row.amount,confirmedAllocationsThroughMonth((row.payable as unknown as {allocations?:{allocated_amount:number|string;payment?:PayablePayment|null}[]}|null)?.allocations??[],month),{transactionId:row.id}).cashPaidAmount,
      corrections: [...(correctionsByRoot.get(Number(row.id)) ?? []),...calculatePurchaseSettlement(row.amount,confirmedAllocationsThroughMonth((row.payable as unknown as {allocations?:{allocated_amount:number|string;payment?:PayablePayment|null}[]}|null)?.allocations??[],month),{transactionId:row.id}).adjustments.map(a=>({amount:-a.amount,economicEffectSign:-1}))],
    }));
    const paidExpense = computePaidExpenseTotal(paidExpenseRoots);
    const displayedExpense = computeDisplayedExpense(paidExpense, transactions);
    const mealCandidateSources: MealCandidateSource[] = (confirmedMealCandidatesResult.data ?? []).map((candidate) => ({
      resolvedTransactionId: Number(candidate.resolved_transaction_id),
      sourceSnapshot: candidate.source_snapshot as Record<string, unknown> | null,
      sourceDriftSnapshot: candidate.source_drift_snapshot as Record<string, unknown> | null,
      sourceDriftFingerprint: candidate.source_drift_fingerprint,
    }));
    mark("accounting_processing");
    const [displayTransactions, inventoryProjectionIssues] = await Promise.all([
      withInventoryDisplay(transactions, { concurrency: entriesOnly ? 2 : 1 }), loadInventoryProjectionIssues(monthStart, nextMonth, auth.actor.id),
    ]);
    mark("inventory_display");
    const { issues: payrollPaymentGroupIssues } = analyzePayrollPaymentGroups(displayTransactions);
    const saleByTransaction = new Map<number, number>();
    for (const allocation of revenueProjection ?? []) {
      let anchorSale = Number(allocation.salesAmount);
      for (const leg of allocation.linked ?? []) {
        const sales = Number(leg.salesAmount ?? 0);
        if (sales > 0) saleByTransaction.set(Number(leg.transactionId), sales);
        anchorSale -= sales;
      }
      if (anchorSale > 0) saleByTransaction.set(Number(allocation.transactionId), anchorSale);
    }
    const ledgerEntries = buildLedgerEntries(displayTransactions, candidates, partnerDefaultsByParty, mealCandidateSources, month);
    const entries = [
      ...(saleByTransaction.size ? ledgerEntries.map(entry => {
        const reclassifiedSalesAmount = saleByTransaction.get(Number(entry.transactionId));
        return reclassifiedSalesAmount ? { ...entry, reclassifiedSalesAmount } : entry;
      }) : ledgerEntries),
      // Informational only: never added to summary, cashReport or balances above.
      ...buildReserveLedgerEntries(
        reserveEntryRows,
        reservesResult.data ?? [],
        new Map((accountsResult.data ?? []).map((account) => [Number(account.id), String(account.display_name)])),
        month,
        getBusinessDate,
      ),
    ];
    if (entriesOnly) {
      // Preserve the complete entry/edit/candidate contract. Raw audit rows and
      // dashboard compositions duplicate data that the entries page never reads.
      return respond({ ok: true, month, scope: "entries",
        fundsView: { month, mode: fundsViewMode, asOf: fundsViewMode === "live" ? now.toISOString() : monthEndCutoffAt, businessDateExclusive: fundsViewMode === "live" ? null : nextMonth },
        inventoryProjectionIssues, payrollPaymentGroupIssues,
        summary: { ...reportingSummary, salesIncome, paidExpense, displayedExpense, actualCashOutflow, cardSettlementDifference, cardGrossSales, monthlySettledGross: cardGross.monthlySettledGross, reconciledCardGross, unreconciledCardGross, actualCardDeposits, unsettledCardGross },
        accounts, categories: categoriesResult.data ?? [], partners, entries,
      });
    }
    return respond({ ok: true, month, fundsView: { month, mode: fundsViewMode, asOf: fundsViewMode === "live" ? now.toISOString() : monthEndCutoffAt, businessDateExclusive: fundsViewMode === "live" ? null : nextMonth }, inventoryProjectionIssues, payrollPaymentGroupIssues, salesReceiptExplanation, summary: { ...reportingSummary, salesIncome, paidExpense, displayedExpense, actualCashOutflow, cardSettlementDifference, cardGrossSales, monthlySettledGross: cardGross.monthlySettledGross, reconciledCardGross, unreconciledCardGross, actualCardDeposits, unsettledCardGross }, cashReport, accounts, categories: categoriesResult.data ?? [], profitTransactions: profitRows, parties: partiesResult.data ?? [], partners, transactions: displayTransactions, entries });
  } catch (error) {
    console.error("[LEDGER_GET_FAILED]", error);
    return respond({ ok: false, code: "LEDGER_LOAD_FAILED" }, 500);
  }
}

// Each page uses the caller's unchanged filters and a stable, unique ordering.
// Throw before returning any rows if a page fails: aggregate totals must be complete.
async function loadLedgerAggregateRows<T>(loadPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
  const data: T[] = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const page = await loadPage(from, from + pageSize - 1);
    if (page.error) throw page.error;
    data.push(...(page.data ?? []));
    if ((page.data?.length ?? 0) < pageSize) return { data, error: null };
  }
}

async function loadPrepaidCategoryIds(transactions: readonly TransactionRow[]) {
  const planIds = [...new Set(transactions
    .filter((row) => row.type === "prepaid_expense_payment")
    .map((row) => Number(row.source_snapshot?.planId))
    .filter((id) => Number.isFinite(id) && id > 0))];
  const result = new Map<number, number>();
  const chunkSize = 200;
  for (let offset = 0; offset < planIds.length; offset += chunkSize) {
    const { data, error } = await supabaseServer.from("ledger_recurring_expense_plans")
      .select("id,category_id")
      .in("id", planIds.slice(offset, offset + chunkSize));
    if (error) throw error;
    for (const row of data ?? []) if (row.category_id != null) result.set(Number(row.id), Number(row.category_id));
  }
  return result;
}

async function loadPayableAllocationCategories(paymentTransactionIds: number[], prepaymentDates: ReadonlyMap<number, string> = new Map(), businessDateExclusive?: string): Promise<PayableAllocationCategory[]> {
  if (paymentTransactionIds.length === 0) return [];
  const allocations: Array<{ payment_transaction_id: number; payable_id: number; allocated_amount: number | string }> = [];
  const chunkSize = 200;
  for (let offset = 0; offset < paymentTransactionIds.length; offset += chunkSize) {
    const paymentIds = paymentTransactionIds.slice(offset, offset + chunkSize);
    const pageSize = 1000;
    for (let from = 0; ; from += pageSize) {
      const { data, error } = await supabaseServer.from("ledger_payable_allocations")
        .select("payment_transaction_id,payable_id,allocated_amount")
        .in("payment_transaction_id", paymentIds)
        .order("id", { ascending: true })
        .range(from, from + pageSize - 1);
      if (error) throw error;
      allocations.push(...(data ?? []));
      if ((data?.length ?? 0) < pageSize) break;
    }
  }
  const payableIds = [...new Set(allocations.map((row) => Number(row.payable_id)))];
  const payables: Array<{ id: number; expense_transaction_id: number }> = [];
  for (let offset = 0; offset < payableIds.length; offset += chunkSize) {
    const { data, error } = await supabaseServer.from("ledger_payables")
      .select("id,expense_transaction_id")
      .in("id", payableIds.slice(offset, offset + chunkSize));
    if (error) throw error;
    payables.push(...(data ?? []));
  }
  const expenseIds = [...new Set(payables.map((row) => Number(row.expense_transaction_id)))];
  const expenseCategories = new Map<number, number | null>();
  const expenseDates = new Map<number, string>();
  for (let offset = 0; offset < expenseIds.length; offset += chunkSize) {
    const { data, error } = await supabaseServer.from("ledger_transactions")
      .select("id,category_id,business_date")
      .in("id", expenseIds.slice(offset, offset + chunkSize));
    if (error) throw error;
    for (const row of data ?? []) {
      expenseCategories.set(Number(row.id), row.category_id == null ? null : Number(row.category_id));
      expenseDates.set(Number(row.id), String(row.business_date));
    }
  }
  const expenseIdByPayable = new Map(payables.map((row) => [Number(row.id), Number(row.expense_transaction_id)]));
  return allocations.filter((row) => {
    const prepaymentDate = prepaymentDates.get(Number(row.payment_transaction_id));
    if (prepaymentDate === undefined || businessDateExclusive === undefined) return true;
    return prepaymentApplicationDate(prepaymentDate, expenseDates.get(expenseIdByPayable.get(Number(row.payable_id)) ?? -1)) < businessDateExclusive;
  }).map((row) => ({
    paymentTransactionId: Number(row.payment_transaction_id),
    allocatedAmount: Number(row.allocated_amount),
    expenseCategoryId: expenseCategories.get(expenseIdByPayable.get(Number(row.payable_id)) ?? -1) ?? null,
  }));
}

async function loadPriorConfirmedFundMovements(monthStart: string) {
  // Keep the embedded transaction (business_date) for the August boundary filter.
  const rows: FundMovementSourceRow[] = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabaseServer.from("ledger_movements")
      .select("id,fund_account_id,amount,transaction:ledger_transactions!inner(status,business_date)")
      .eq("transaction.status", "confirmed")
      .lt("transaction.business_date", monthStart)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    rows.push(...(data ?? []));
    if ((data?.length ?? 0) < pageSize) break;
  }
  return rows;
}

async function loadDashboardTransactions(start: string, end: string): Promise<TransactionRow[]> {
  const result = await loadLedgerAggregateRows((from, to) => supabaseServer.from("ledger_transactions")
    .select(DASHBOARD_TRANSACTION_SELECT)
    .eq("status", "confirmed").gte("business_date", start).lt("business_date", end)
    .order("business_date", { ascending: false }).order("id", { ascending: false }).range(from, to));
  return result.data as TransactionRow[];
}

async function loadMonthTransactions(start: string, end: string, diagnostics?: Pick<EntriesDiagnostics, "monthPagesLoaded" | "monthCorrectionsLoaded"> | null) {
  const rows: TransactionRow[] = [];
  const pageSize = 1000;
  let pages = 0;
  for (let from = 0; ; from += pageSize) {
    pages += 1;
    const { data, error } = await supabaseServer.from("ledger_transactions")
      .select(TRANSACTION_SELECT)
      .eq("status", "confirmed").gte("business_date", start).lt("business_date", end)
      .order("business_date", { ascending: false }).order("id", { ascending: false }).range(from, from + pageSize - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as TransactionRow[]));
    if ((data?.length ?? 0) < pageSize) break;
  }

  // A meal can be adjusted after a calendar-month boundary while its original
  // recognition month is still open. Fetch only corrections linked to meal
  // originals in this page set; never scan unrelated correction history.
  const mealOriginalIds = rows
    .filter((row) => row.source_type === "attendance_meal_daily_candidate")
    .map((row) => Number(row.id));
  diagnostics?.monthPagesLoaded(pages);
  const linked: TransactionRow[] = [];
  const idChunkSize = 200;
  let correctionRequests = 0;
  for (let offset = 0; offset < mealOriginalIds.length; offset += idChunkSize) {
    const ids = mealOriginalIds.slice(offset, offset + idChunkSize);
    for (let from = 0; ; from += pageSize) {
      correctionRequests += 1;
      const { data, error } = await supabaseServer.from("ledger_transactions")
        .select(TRANSACTION_SELECT)
        .eq("status", "confirmed")
        .eq("source_type", "ledger_correction")
        .in("correction_of_id", ids)
        .order("id", { ascending: true })
        .range(from, from + pageSize - 1);
      if (error) throw error;
      linked.push(...((data ?? []) as TransactionRow[]));
      if ((data?.length ?? 0) < pageSize) break;
    }
  }
  diagnostics?.monthCorrectionsLoaded(correctionRequests);
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  for (const row of linked) byId.set(Number(row.id), row);
  return [...byId.values()];
}

async function loadPendingInventoryCandidates(start: string, end: string) {
  const rows: CandidateRow[] = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabaseServer.from("ledger_candidates")
      .select("id,business_date,proposed_amount,proposed_category_id,proposed_party_id,source_snapshot,source_fingerprint,source_key,category:ledger_categories(name),party:ledger_parties(name)")
      .eq("candidate_type", "inventory_purchase").eq("status", "pending")
      .gte("business_date", start).lt("business_date", end)
      .order("business_date", { ascending: false }).order("id", { ascending: false }).range(from, from + pageSize - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as CandidateRow[]));
    if ((data?.length ?? 0) < pageSize) return rows;
  }
}

export async function POST(request: Request) {
  const auth = await requireLedgerActor();
  if (auth.response || !auth.actor) return auth.response;
  const body = await request.json().catch(() => null) as Record<string,unknown> | null;
  if (!body) return ledgerJson({ ok: false, code: "INVALID_BODY" }, 400);
  const allowed = new Set(["type","occurredAt","recognitionMonth","amount","categoryId","partyId","businessPartnerId","fromAccountId","toAccountId","memo","reason","sourceKey"]);
  if (Object.keys(body).some((key) => !allowed.has(key)) || !TYPES.has(String(body.type))) return ledgerJson({ ok: false, code: "INVALID_BODY" }, 400);
  const sourceKey = typeof body.sourceKey === "string" ? body.sourceKey.trim() : "";
  // The audited POS sheet import uses this namespace for settlement provenance.
  if (/^sheet-recon:(?:\d{4}-\d{2}:pos-\d{4}-(?:cash|cho):v1|[^:]+:pos-cash:)/i.test(sourceKey)) {
    return ledgerJson({ ok: false, code: "RESERVED_SOURCE_KEY" }, 400);
  }
  // 👥 가불 is a UI-only special action, never a ledger_categories id. It must go
  // through /api/admin/ledger/payroll-advances so it is not booked as a P&L expense.
  if (isPayrollAdvanceManualAction(body.categoryId)) return ledgerJson({ ok: false, code: "PAYROLL_ADVANCE_REQUIRES_DEDICATED_ENDPOINT" }, 400);
  try {
    if (/^pos-balance:/i.test(sourceKey)) {
      const accountId = body.fromAccountId ?? body.toAccountId;
      if (body.type !== "balance_adjustment" || sourceKey !== body.sourceKey
        || !/^pos-balance:\d{4}-\d{2}-\d{2}:[1-9]\d*:daily-close$/.test(sourceKey)
        || typeof body.occurredAt !== "string" || !Number.isFinite(Date.parse(body.occurredAt))
        || typeof body.amount !== "number" || !Number.isSafeInteger(body.amount) || body.amount <= 0
        || body.recognitionMonth != null || body.categoryId != null || body.partyId != null || body.businessPartnerId != null
        || ((body.fromAccountId == null) === (body.toAccountId == null)) || typeof accountId !== "number" || !Number.isSafeInteger(accountId) || accountId < 1)
        return ledgerJson({ ok: false, code: "INVALID_POS_CASH_ADJUSTMENT" }, 400);
      const { data, error } = await supabaseServer.rpc("ledger_create_fixed_pos_cash_adjustment_v1", {
        p_occurred_at: body.occurredAt, p_amount: body.amount, p_from_account_id: body.fromAccountId ?? null,
        p_to_account_id: body.toAccountId ?? null, p_memo: body.memo || null, p_reason: body.reason || null,
        p_actor_user_id: auth.actor.id, p_source_key: sourceKey,
      });
      if (error?.code === "PGRST202") return ledgerJson({ ok: false, code: "POS_CASH_GUARD_UNAVAILABLE" }, 503);
      if (error) throw error;
      const result = data as { status?: string } | null;
      if (result?.status === "created") return ledgerJson({ ok: true, result }, 201);
      const status = result?.status ?? "pos_cash_guard_unavailable";
      return ledgerJson({ ok: false, code: status.toUpperCase() }, status === "forbidden" ? 403 : 409);
    }
    if (/^sheet-entry:/i.test(sourceKey) && (body.type === "income" || body.type === "transfer")) {
      // The RPC accepts any active account and income category; a fixed sheet entry only real money and separate income.
      const occurredAt = typeof body.occurredAt === "string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(body.occurredAt) ? Date.parse(body.occurredAt) : NaN;
      if (!Number.isFinite(occurredAt)) return ledgerJson({ ok: false, code: "INVALID_DATE" }, 400);
      const [accounts, categories] = await Promise.all([
        supabaseServer.from("ledger_fund_accounts").select("id,type,is_active,is_business_fund"),
        supabaseServer.from("ledger_categories").select("id,name,kind").eq("kind", "income").eq("is_active", true),
      ]);
      if (accounts.error || categories.error) throw accounts.error ?? categories.error;
      const problem = fixedSheetEntryProblem({
        sourceKey: String(body.sourceKey), type: body.type, occurredAt: String(body.occurredAt), businessDate: getBusinessDate(new Date(occurredAt)),
        recognitionMonth: (body.recognitionMonth ?? null) as string | null, amount: body.amount as number,
        categoryId: (body.categoryId ?? null) as number | null, partyId: (body.partyId ?? null) as number | null,
        businessPartnerId: (body.businessPartnerId ?? null) as number | null, fromAccountId: (body.fromAccountId ?? null) as number | null,
        toAccountId: (body.toAccountId ?? null) as number | null, memo: "", reason: "",
      }, accounts.data ?? [], categories.data ?? []);
      if (problem) return ledgerJson({ ok: false, code: problem }, 400);
    }
    let categoryId = body.categoryId || null;
    let partyId = body.partyId || null;
    if (body.businessPartnerId !== null && body.businessPartnerId !== undefined && body.businessPartnerId !== "") {
      if (body.type !== "expense") return ledgerJson({ ok: false, code: "INVALID_BUSINESS_PARTNER_CONTEXT" }, 400);
      const businessPartnerId = Number(body.businessPartnerId);
      if (!Number.isSafeInteger(businessPartnerId) || businessPartnerId < 1) return ledgerJson({ ok: false, code: "INVALID_BUSINESS_PARTNER_ID" }, 400);
      const [partnerResult, bridgeResult] = await Promise.all([
        supabaseServer.from("business_partners")
          .select("id,partner_type,partner_subtype_id")
          .eq("id", businessPartnerId).maybeSingle(),
        supabaseServer.from("business_partner_ledger_parties")
          .select("ledger_party_id")
          .eq("business_partner_id", businessPartnerId).maybeSingle(),
      ]);
      if (partnerResult.error || bridgeResult.error) throw partnerResult.error ?? bridgeResult.error;
      if (!partnerResult.data) return ledgerJson({ ok: false, code: "BUSINESS_PARTNER_NOT_FOUND" }, 400);
      if (!bridgeResult.data) return ledgerJson({ ok: false, code: "PARTNER_LEDGER_PARTY_MISSING" }, 400);
      const partnerSubtypeId = partnerResult.data.partner_subtype_id === null ? null : Number(partnerResult.data.partner_subtype_id);
      const subtypeResult = partnerSubtypeId === null
        ? { data: null, error: null }
        : await supabaseServer.from("business_partner_subtypes").select("code").eq("id", partnerSubtypeId).maybeSingle();
      if (subtypeResult.error) throw subtypeResult.error;
      const categoryName = manualExpenseCategoryNameForPartner(partnerResult.data.partner_type, subtypeResult.data?.code ?? null);
      if (!categoryName) return ledgerJson({ ok: false, code: "PARTNER_CATEGORY_MAPPING_MISSING" }, 400);
      const categoryResult = await supabaseServer.from("ledger_categories")
        .select("id").eq("name", categoryName).eq("kind", "expense").eq("is_active", true).maybeSingle();
      if (categoryResult.error) throw categoryResult.error;
      if (!categoryResult.data) return ledgerJson({ ok: false, code: "PARTNER_CATEGORY_MISSING", categoryName }, 400);
      categoryId = Number(categoryResult.data.id);
      partyId = Number(bridgeResult.data.ledger_party_id);
      if (typeof body.sourceKey === "string" && body.sourceKey.startsWith("sheet-entry:")
        && (categoryId !== body.categoryId || partyId !== body.partyId)) {
        return ledgerJson({ ok: false, code: "MANUAL_PARTNER_MAPPING_CHANGED" }, 409);
      }
    }
    const { data, error } = await supabaseServer.rpc("ledger_create_manual_transaction_v1", {
      p_type: body.type, p_occurred_at: body.occurredAt, p_recognition_month: body.recognitionMonth || null,
      p_amount: body.amount, p_category_id: categoryId, p_party_id: partyId,
      p_from_account_id: body.fromAccountId || null, p_to_account_id: body.toAccountId || null,
      p_memo: body.memo || null, p_reason: body.reason || null, p_actor_user_id: auth.actor.id, p_source_key: body.sourceKey || null,
    });
    if (error?.code === "P0001" && error.message === "LEDGER_MONTH_CLOSED")
      return ledgerJson({ ok: false, code: "MONTH_CLOSED" }, 409);
    if (error) throw error;
    const result = data as { status?: string };
    if (result.status !== "created") {
      const conflict = result.status === "duplicate_source";
      return ledgerJson({ ok: false, code: String(result.status ?? "LEDGER_CREATE_FAILED").toUpperCase() }, conflict ? 409 : result.status === "forbidden" ? 403 : 400);
    }
    return ledgerJson({ ok: true, result }, 201);
  } catch (error) {
    console.error("[LEDGER_POST_FAILED]", error);
    return ledgerJson({ ok: false, code: "LEDGER_CREATE_FAILED" }, 500);
  }
}
