import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const {
  buildProvisionalOperatingProfit,
  currentCardFeeRate,
  previousCardFeeRate,
  MAX_PLAUSIBLE_CARD_FEE_RATE,
} = createRequire(import.meta.url)("../lib/ledger/provisional-operating-profit.ts") as typeof import("../lib/ledger/provisional-operating-profit");

const dashboardPage = readFileSync("app/(protected)/admin/ledger/page.tsx", "utf8");
const dashboardCompact = dashboardPage.replace(/\s+/g, "");
const helperSource = readFileSync("lib/ledger/provisional-operating-profit.ts", "utf8");
const payrollCostServer = readFileSync("lib/ledger/payroll-cost-server.ts", "utf8");

// Ledger summary already includes welfare costs (회식, 숙박, 주거비 ...) inside expense.
const summary = { income: 1_000_000, expense: 400_000, operatingProfit: 600_000 };
// Month payroll cost from /api/admin/ledger/payroll-cost (predicted: no completed batch yet).
const payroll = { month: "2026-10", status: "predicted" as const, amount: 220_000, recognizedAmount: 0, adjustment: 220_000, batchStatus: null };
const currentCard = { monthlyCardGross: 300_000, monthlySettledGross: 200_000, monthlySettlementDifference: 4_000, actualDifferenceRate: 0.5 };
const previousCard = { monthlyCardGross: 500_000, monthlySettledGross: 500_000, monthlySettlementDifference: 12_500, actualDifferenceRate: 0.025 };
const input = { isCurrentMonth: true, summary, payroll, currentCard, previousCard };

test("current month adds the predicted payroll cost and the current settled card rate", () => {
  const result = buildProvisionalOperatingProfit(input);
  assert.equal(result.mode, "provisional");
  assert.equal(result.needsCheck, false);
  assert.equal(result.recognizedRevenue, summary.income);
  assert.equal(result.recognizedExpense, summary.expense);
  assert.equal(result.payrollAdjustment, 220_000);
  assert.equal(result.cardFeeRateSource, "current");
  assert.equal(result.cardFeeRate, 0.02);
  assert.equal(result.unsettledCardGross, 100_000);
  assert.equal(result.estimatedCardFee, 2_000);
  assert.equal(result.provisionalExpense, summary.expense + 220_000 + 2_000);
  assert.equal(result.operatingProfit, summary.income - (summary.expense + 220_000 + 2_000));
  assert.deepEqual(result.warnings, []);
});

test("payroll uses the resolved month cost, never the Payroll overview's projected or meal-inclusive totals", () => {
  // The ledger payroll-cost server reads loadPayrollOverview() directly: its raw summary has no meal allowance.
  assert.match(payrollCostServer, /const overview = await loadPayrollOverview\(month\);\s*const companyCost = Number\(overview\.summary\.totalCompanyCostAmount\);/);
  assert.doesNotMatch(payrollCostServer.replace(/\/\/.*$/gm, ""), /projectedSummary|mealAllowance/);
  assert.doesNotMatch(helperSource.replace(/\/\/.*$/gm, ""), /projectedSummary|mealAllowanceAmount/);
});

test("Payroll cost already booked by a completed batch is not added again", () => {
  const finalizedBooked = { ...payroll, status: "finalized" as const, amount: 220_000, recognizedAmount: 220_000, adjustment: 0, batchStatus: "completed" };
  assert.equal(buildProvisionalOperatingProfit({ ...input, payroll: finalizedBooked }).payrollAdjustment, 0);
  const finalizedMissing = { ...finalizedBooked, recognizedAmount: 200_000, adjustment: 20_000 };
  assert.equal(buildProvisionalOperatingProfit({ ...input, payroll: finalizedMissing }).payrollAdjustment, 20_000);
  assert.equal(buildProvisionalOperatingProfit({ ...input, payroll: { ...payroll, batchStatus: "paying" } }).payrollAdjustment, 220_000);
});

test("existing ledger expenses (welfare, housing, trips) are kept, never replaced", () => {
  const result = buildProvisionalOperatingProfit(input);
  assert.equal(result.recognizedExpense, summary.expense);
  assert.ok(result.provisionalExpense! >= summary.expense);
  assert.doesNotMatch(helperSource, /인건비|categor/i);
});

test("card fee falls back to the previous month's confirmed rate when the current rate is missing", () => {
  const noCurrentRate = { ...currentCard, monthlySettledGross: 0, monthlySettlementDifference: 0 };
  const result = buildProvisionalOperatingProfit({ ...input, currentCard: noCurrentRate });
  assert.equal(result.cardFeeRateSource, "previous");
  assert.equal(result.cardFeeRate, 0.025);
  assert.equal(result.unsettledCardGross, 300_000);
  assert.equal(result.estimatedCardFee, 7_500);
  assert.equal(result.needsCheck, false);
});

test("no trustworthy rate gives an unavailable estimate, never a hard-coded rate", () => {
  const noCurrentRate = { ...currentCard, monthlySettledGross: 0, monthlySettlementDifference: 0 };
  const result = buildProvisionalOperatingProfit({ ...input, currentCard: noCurrentRate, previousCard: { ...previousCard, actualDifferenceRate: null } });
  assert.equal(result.cardFeeRateSource, "unavailable");
  assert.equal(result.estimatedCardFee, null);
  assert.deepEqual(result.warnings, ["CARD_FEE_RATE_UNAVAILABLE"]);
  assert.doesNotMatch(helperSource, /0\.0[1-9]\b|\b2%/);
});

test("rate guards reject non-positive settled gross, negative, NaN, Infinity and implausible rates", () => {
  assert.equal(currentCardFeeRate({ monthlySettledGross: 0, monthlySettlementDifference: 10 }), null);
  assert.equal(currentCardFeeRate({ monthlySettledGross: -5, monthlySettlementDifference: 10 }), null);
  assert.equal(currentCardFeeRate({ monthlySettledGross: 100, monthlySettlementDifference: -1 }), null);
  assert.equal(currentCardFeeRate({ monthlySettledGross: 100, monthlySettlementDifference: Number.NaN }), null);
  assert.equal(currentCardFeeRate({ monthlySettledGross: 100, monthlySettlementDifference: Number.POSITIVE_INFINITY }), null);
  assert.equal(currentCardFeeRate({ monthlySettledGross: 100, monthlySettlementDifference: 100 * MAX_PLAUSIBLE_CARD_FEE_RATE + 1 }), null);
  assert.equal(currentCardFeeRate({ monthlySettledGross: "1000", monthlySettlementDifference: "25" }), 0.025);
  assert.equal(previousCardFeeRate({ actualDifferenceRate: null }), null);
  assert.equal(previousCardFeeRate({ actualDifferenceRate: 0.5 }), null);
  assert.equal(previousCardFeeRate({ actualDifferenceRate: 0.021 }), 0.021);
});

test("fee estimate applies only to gross not yet matched, so booked fees are not added twice", () => {
  const allSettled = buildProvisionalOperatingProfit({ ...input, currentCard: { ...currentCard, monthlySettledGross: 300_000, monthlySettlementDifference: 6_000 } });
  assert.equal(allSettled.unsettledCardGross, 0);
  assert.equal(allSettled.estimatedCardFee, null);
  assert.equal(allSettled.provisionalExpense, summary.expense + 220_000);
  // Partial allocations have no booked fee yet, so the base is gross − matched (settled) gross.
  const partial = buildProvisionalOperatingProfit({ ...input, currentCard: { ...currentCard, monthlyUnreconciledGross: 40_000 } as typeof currentCard });
  assert.equal(partial.unsettledCardGross, 100_000);
});

test("past months: finalized payroll keeps the final ledger operating profit; predicted payroll makes it provisional", () => {
  const finalized = { ...payroll, month: "2026-08", status: "finalized" as const, amount: 220_000, recognizedAmount: 220_000, adjustment: 0, batchStatus: "completed" };
  const final = buildProvisionalOperatingProfit({ ...input, isCurrentMonth: false, payroll: finalized });
  assert.equal(final.mode, "final");
  assert.equal(final.operatingProfit, summary.operatingProfit);
  assert.equal(final.provisionalExpense, summary.expense);
  assert.equal(final.payrollAdjustment, 0);
  assert.equal(final.estimatedCardFee, null);
  assert.equal(final.payroll.status, "finalized");
  // September closed before its 10/10 payroll: P&L carries the predicted cost, no card estimate.
  const predicted = buildProvisionalOperatingProfit({ ...input, isCurrentMonth: false, payroll: { ...payroll, month: "2026-09" } });
  assert.equal(predicted.mode, "provisional");
  assert.equal(predicted.needsCheck, false);
  assert.equal(predicted.payrollAdjustment, 220_000);
  assert.equal(predicted.estimatedCardFee, null);
  assert.equal(predicted.provisionalExpense, summary.expense + 220_000);
  assert.equal(predicted.operatingProfit, summary.income - summary.expense - 220_000);
  assert.equal(predicted.payroll.status, "predicted");
  // Months before payroll tracking, or without a payroll source, stay final.
  assert.equal(buildProvisionalOperatingProfit({ ...input, isCurrentMonth: false, payroll: { ...payroll, status: "not_tracked" as const, amount: 0, adjustment: 0 } }).mode, "final");
  assert.equal(buildProvisionalOperatingProfit({ ...input, isCurrentMonth: false, payroll: null }).mode, "provisional");
});

test("an unavailable or still-loading payroll estimate is never treated as 0", () => {
  const unavailable = { ...payroll, status: "unavailable" as const, amount: null, adjustment: null };
  for (const isCurrentMonth of [true, false]) {
    const result = buildProvisionalOperatingProfit({ ...input, isCurrentMonth, payroll: unavailable });
    assert.equal(result.mode, "provisional");
    assert.equal(result.needsCheck, true);
    assert.equal(result.operatingProfit, null);
    assert.ok(result.warnings.includes("PAYROLL_UNAVAILABLE"));
    const loading = buildProvisionalOperatingProfit({ ...input, isCurrentMonth, payroll: null, payrollLoading: true });
    assert.equal(loading.operatingProfit, null);
    assert.ok(loading.warnings.includes("PAYROLL_LOADING"));
    assert.equal(loading.payroll.status, "loading");
  }
});

test("a failed Payroll or card source marks the provisional profit as needs-check instead of assuming 0", () => {
  for (const failed of [{ payroll: null }, { payroll: { ...payroll, status: "unavailable" as const, amount: null, adjustment: null } }]) {
    const result = buildProvisionalOperatingProfit({ ...input, ...failed });
    assert.equal(result.needsCheck, true);
    assert.equal(result.operatingProfit, null);
    assert.equal(result.provisionalExpense, null);
  }
  const noPreviousFallback = buildProvisionalOperatingProfit({ ...input, currentCard: { ...currentCard, monthlySettledGross: 0 }, previousCard: null });
  assert.equal(noPreviousFallback.needsCheck, true);
  assert.deepEqual(noPreviousFallback.warnings, ["CARD_FEE_RATE_UNAVAILABLE"]);
  const noCard = buildProvisionalOperatingProfit({ ...input, currentCard: null });
  assert.equal(noCard.needsCheck, true);
  assert.equal(noCard.estimatedCardFee, null);
  assert.equal(noCard.operatingProfit, 380_000);
  // Previous month is only needed as a fallback.
  assert.equal(buildProvisionalOperatingProfit({ ...input, previousCard: null }).needsCheck, false);
});

test("dashboard loads payroll independently and requests the previous rate on demand", () => {
  assert.match(dashboardPage, /void payrollPromise\.then/);
  assert.doesNotMatch(dashboardPage, /await payrollPromise|\/api\/admin\/ledger\/card-settlements/);
  assert.match(dashboardPage, /requestSequence !== requestSequenceRef\.current/);
  assert.match(dashboardPage, /controller\.abort/);
  assert.match(dashboardPage, /dashboardState\.current\.cardEstimateInputs/);
  assert.match(dashboardPage, /cardStatus === "rate_unavailable"/);
  assert.match(dashboardPage, /scope=card-rate/);
});

test("KPI, shared detail sheet, and residual use the same management result", () => {
  assert.match(dashboardCompact, /label=\{copy\.managementProfit\}amount=\{managementProfit\}/);
  assert.match(dashboardCompact, /<OperatingResidualCard[^>]*operatingProfit=\{managementProfit\}/);
  assert.doesNotMatch(dashboardPage, /signedTrend\(report\.kpis\.operatingProfitChange|inputs\.closed/);
  assert.match(dashboardCompact, /<BarSheetkind="full"compacttrapFocustitle=\{copy\.managementProfit\}/);
  assert.match(dashboardPage, /amount=\{payroll\.recognizedAmount\}/);
  assert.match(dashboardPage, /amount=\{operatingResult\.payrollAdjustment\}/);
  assert.match(dashboardPage, /amount=\{operatingResult\.estimatedCardFee\}/);
});
