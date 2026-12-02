import assert from "node:assert/strict";
import test from "node:test";
import { aggregateEffectiveRevenue, calculateEffectiveReceipts, type RevenueReclassProjection } from "./effective-revenue.ts";
import { projectionMatchesPreflight, readRevenueReclassification } from "./effective-revenue-read.ts";
import { computeDashboardFundFlows } from "./dashboard-cash-report.ts";
import { buildDashboardReport, type DashboardLedgerData } from "./dashboard-report.ts";
import { calculateMonthCloseOperatingSummary, normalizeLegacyCloseRevenue } from "./month-close-operating.ts";
import { calculateSalesReceiptExplanation } from "./card-settlements.ts";

const november = "2026-11";
const day = "2026-11-23";

const novemberSwitch: RevenueReclassProjection = {
  id: 2, transactionId: 5397, originalType: "balance_adjustment", businessDate: day,
  recognitionMonth: "2026-11-01", originalRecognitionMonth: null, salesAmount: 1_408_100,
  paymentSwitchAmount: 847_100, remainingAmount: 0, evidence: "verified two-leg split",
  linked: [{ transactionId: 5396, salesAmount: 99_000 }],
};

const november13: RevenueReclassProjection = {
  ...novemberSwitch, id: 1, transactionId: 5391, businessDate: "2026-11-13", salesAmount: 242_000,
  paymentSwitchAmount: 382_800, remainingAmount: 0, reconciliationDifference: 6_000, linked: [{ transactionId: 5390 }],
};

const november20: RevenueReclassProjection = {
  ...novemberSwitch, id: 3, transactionId: 5393, businessDate: "2026-11-20", salesAmount: 572_400,
  paymentSwitchAmount: 0, remainingAmount: 10_000, reconciliationDifference: 10_000, linked: [],
};

test("11/13 compound receipt keeps the ₫6,000 residual even when anchor remainder is zero", () => {
  const effective = aggregateEffectiveRevenue(november, [november13]);
  assert.equal(effective.balanceAdjustmentRemainder, 6_000);
  assert.equal(effective.paymentSwitchReceipts, 382_800);
  assert.equal(calculateEffectiveReceipts(0, 0, effective).netReceipts, 242_000);
  assert.equal(624_800 - 376_800, effective.salesReceipts + effective.balanceAdjustmentRemainder);
});

test("11/20 groups #5393's original credit and keeps only ₫10,000 as the displayed adjustment", () => {
  const effective = aggregateEffectiveRevenue(november, [november20]);
  const raw = [{ id: 5393, type: "balance_adjustment", business_date: november20.businessDate, source_type: "manual",
    movements: [{ amount: 582_400, fund_account: { id: 1 } }] }];
  const fundIds = new Set([1]);
  const actual = computeDashboardFundFlows(raw, fundIds, november, effective.reclassifiedFundTransactionIds);
  assert.equal(computeDashboardFundFlows(raw, fundIds, november).otherFundAdjustment, 582_400);
  assert.equal(actual.otherFundAdjustment, 0);
  assert.deepEqual(actual.reclassifiedFundMovements, { incoming: 582_400, outgoing: 0 });
  assert.equal(effective.reclassifiedFundSales, 572_400);
  assert.equal(effective.balanceAdjustmentRemainder, 10_000);
  assert.equal(effective.reclassifiedFundSales + effective.balanceAdjustmentRemainder, actual.reclassifiedFundMovements?.incoming);
});

test("November sales total uses the verified two-leg sale once and excludes switch and residual", () => {
  assert.equal(-748_100 + Number(novemberSwitch.paymentSwitchAmount), 99_000);
  assert.equal(2_156_200 - Number(novemberSwitch.paymentSwitchAmount), 1_309_100);
  assert.equal(99_000 + 1_309_100, novemberSwitch.salesAmount);
  const single = { ...november20, paymentSwitchAmount: 0, remainingAmount: 0, reconciliationDifference: 0 };
  const november18: RevenueReclassProjection = {
    ...single, id: 4, transactionId: 5392, businessDate: "2026-11-18", salesAmount: 396_000,
  };
  const incomeSource = { ...single, originalType: "income", originalRecognitionMonth: "2026-11-01" };
  const november24 = { ...incomeSource, id: 5, transactionId: 5426, businessDate: "2026-11-24", salesAmount: 13_000_000 };
  const november27 = { ...incomeSource, id: 10, transactionId: 5465, businessDate: "2026-11-27", salesAmount: 627_000 };
  const projections = [november27, november13, novemberSwitch, november20, november18, november24];
  const effective = aggregateEffectiveRevenue(november, projections);
  assert.equal(effective.reclassifiedSales, 16_245_500);
  assert.equal(effective.salesReceipts, 16_245_500);
  assert.equal(effective.paymentSwitchReceipts, 1_229_900);
  assert.equal(effective.reclassifiedFundSales, 2_618_500);
  assert.equal(effective.balanceAdjustmentRemainder, 16_000);
  assert.equal(effective.otherIncomeReduction, 13_627_000);
  assert.deepEqual([...effective.reclassifiedFundTransactionIds], ["5391", "5390", "5397", "5396", "5393", "5392"]);
  assert.equal(projectionMatchesPreflight(projections, "1,2,3,4,5,10"), true);
  assert.equal(projectionMatchesPreflight([novemberSwitch], "1,2,3,4,5,10"), false);

  const movements = [
    { id: 5391, amount: 624_800, account: 2, date: november13.businessDate },
    { id: 5390, amount: -376_800, account: 1, date: november13.businessDate },
    { id: 5392, amount: 396_000, account: 1, date: november18.businessDate },
    { id: 5393, amount: 582_400, account: 1, date: november20.businessDate },
    { id: 5397, amount: 2_156_200, account: 2, date: day },
    { id: 5396, amount: -748_100, account: 1, date: day },
    { id: 5426, amount: 13_000_000, account: 2, date: november24.businessDate },
    { id: 5465, amount: 627_000, account: 2, date: november27.businessDate },
  ].map(({ id, amount, account, date }) => ({
    id, type: projections.find(row => row.transactionId === id)?.originalType ?? "balance_adjustment",
    business_date: date, source_type: "manual",
    movements: [{ amount, fund_account: { id: account } }],
  }));
  const fundIds = new Set([1, 2]);
  const asIs = computeDashboardFundFlows(movements, fundIds, november);
  const actual = computeDashboardFundFlows(movements, fundIds, november, effective.reclassifiedFundTransactionIds);
  assert.deepEqual(actual.reclassifiedFundMovements, { incoming: 3_759_400, outgoing: 1_124_900 });
  assert.equal(actual.otherFundAdjustment, 0);
  assert.equal(asIs.otherFundAdjustment, 2_634_500);

  const data: DashboardLedgerData = {
    month: november, fundsView: { mode: "provisional" }, accounts: [{ type: "cash", is_business_fund: true, openingBalance: 0, balance: 16_261_500 }],
    summary: {
      income: effective.reclassifiedSales, expense: 0, operatingProfit: effective.reclassifiedSales,
      actualCashOutflow: 0, receivedIncome: asIs.operatingIncomeMovement, otherIncome: 0,
      ...calculateEffectiveReceipts(0, asIs.operatingIncomeMovement, effective), paymentSwitchReceipts: effective.paymentSwitchReceipts,
      reclassifiedFundSales: effective.reclassifiedFundSales, balanceAdjustmentRemainder: effective.balanceAdjustmentRemainder,
    },
    categories: [], profitTransactions: [], cashReport: { expenseBreakdown: [], ...actual },
  };
  const dashboard = buildDashboardReport(data, data);
  assert.equal(dashboard.kpis.income, 16_245_500);
  assert.equal(dashboard.cashFlow.receivedIncome, 13_627_000);
  assert.equal(dashboard.cashFlow.balanceAdjustmentRemainder, 16_000);
  assert.equal(dashboard.cashFlow.reconciliationDifference, 0);
});

test("manual income moves sales only and close profit uses the sales basis", () => {
  const projection: RevenueReclassProjection = {
    ...novemberSwitch, id: 1, transactionId: 9000, originalType: "income", originalRecognitionMonth: "2026-11-01",
    salesAmount: 300, paymentSwitchAmount: 0, remainingAmount: 700, linked: [],
  };
  const effective = aggregateEffectiveRevenue(november, [projection]);
  assert.equal(effective.otherIncomeReduction, 300);
  assert.equal(effective.cashIncomeRemainders.get("9000"), 700);
  assert.deepEqual(calculateEffectiveReceipts(800, 1000, effective), { salesReceipts: 1100, otherCashIncome: 700, netReceipts: 1800 });

  const rows = [
    { type: "sales", amount: 800, source_type: "pos_sales_daily_payment", source_key: "pos:2026-11-23:cash" },
    { type: "income", amount: 1000, source_type: "manual", source_key: null },
    { type: "expense", amount: 400, source_type: "manual", source_key: null },
  ].map(row => ({ ...row, economic_effect_sign: 1, category: null }));
  const legacy = calculateMonthCloseOperatingSummary(november, rows, []);
  const empty = calculateMonthCloseOperatingSummary(november, rows, [], aggregateEffectiveRevenue(november, []));
  assert.equal(empty.operatingResult.otherIncome, 1000);
  assert.equal(empty.operatingResult.incomeInclusiveProfit, 1400);
  assert.deepEqual(normalizeLegacyCloseRevenue(empty, legacy), legacy);
  const closed = calculateMonthCloseOperatingSummary(november, rows, [], effective);
  assert.equal(closed.revenue.cash, 800);
  assert.equal(closed.revenue.total, 1100);
  assert.equal(closed.operatingResult.operatingProfit, 700);
  assert.equal(closed.operatingResult.incomeInclusiveProfit, 1400);
  assert.notDeepEqual(normalizeLegacyCloseRevenue(closed, legacy), legacy);
  const explanation = calculateSalesReceiptExplanation({ posSales: 800, otherSalesReceipts: 300,
    actualSalesReceipts: 1100, monthEndUnsettledCardSales: 0, allocations: [], start: "2026-11-01", end: "2026-12-01" });
  assert.equal(explanation.allocationDifference, 0);
});

test("release read uses an inclusive last day, and only missing RPC errors fall back", async () => {
  const read = (code: string, message: string) => readRevenueReclassification({
    async rpc(name, args) {
      assert.equal(name, "ledger_revenue_reclass_projection_v1");
      assert.deepEqual(args, { p_from: "2026-11-01", p_to: "2026-11-30" });
      return { data: null, error: { code, message } };
    },
  }, "2026-11-01", "2026-12-01");
  assert.equal(await read("PGRST202", "Could not find the function public.ledger_revenue_reclass_projection_v1(p_from, p_to) in the schema cache"), null);
  assert.equal(await read("42883", "function public.ledger_revenue_reclass_projection_v1(date, date) does not exist"), null);
  await assert.rejects(read("42883", "function internal_helper(date) does not exist"), { code: "42883" });
  await assert.rejects(read("42501", "permission denied"), { code: "42501" });
  await assert.rejects(readRevenueReclassification({ async rpc() { return { data: null, error: null }; } }, "2026-11-01", "2026-12-01"), /INVALID_LEDGER_REVENUE_PROJECTION/);
  assert.equal(projectionMatchesPreflight([], ""), true);
  assert.equal(projectionMatchesPreflight(null, undefined), true);
  assert.equal(projectionMatchesPreflight(null, "2"), false);
});
