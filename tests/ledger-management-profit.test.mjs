import test from "node:test";
import assert from "node:assert/strict";
import { buildProvisionalOperatingProfit } from "../lib/ledger/provisional-operating-profit.ts";
import { resolveLedgerPayrollCost } from "../lib/ledger/payroll-cost.ts";
import { buildCloseComparison } from "../lib/ledger/accrual-report.ts";
import { buildDashboardReport } from "../lib/ledger/dashboard-report.ts";
import { calculateOperatingResidual, monthNewReserve, monthRentRecognized } from "../lib/ledger/operating-residual.ts";
import { dashboardApi } from "./helpers/ledger-dashboard-api-fixture.mjs";
import { dashboardTables } from "./helpers/ledger-dashboard-tables.mjs";

const month = "2026-11";
const payrollAmount = 191_430_626;
const salesIncome = 788_225_520;
const otherIncome = 294_711;
const expense = 443_975_716;
const summary = { income: salesIncome + otherIncome, salesIncome, otherIncome, expense,
  operatingProfit: salesIncome + otherIncome - expense, recognizedPayroll: 0, cardAttributionAdjustment: 0, cardFeePending: true };
const payrollCost = (options = {}) => resolveLedgerPayrollCost({ month, batch: null, firstPayrollMonth: "2026-08", recognizedAmount: 0,
  estimate: { ok: true, companyCost: payrollAmount, unavailableCount: 0, reviewCount: 0 }, ...options });
const management = (options = {}) => buildProvisionalOperatingProfit({ isCurrentMonth: false, summary,
  payroll: payrollCost(), currentCard: null, previousCard: null, ...options });

test("November keeps three P&L bases and cash figures across open, closed and reopened", async () => {
  const snapshot = { revenue: { total: salesIncome }, expense: { total: expense }, operatingResult: { operatingProfit: 344_249_804 } };
  const tables = dashboardTables();
  tables.ledger_transactions = [
    { id: 99, type: "sales", amount: salesIncome }, { id: 100, type: "income", amount: otherIncome }, { id: 101, type: "expense", amount: expense },
  ].map(row => ({ ...row, status: "confirmed", business_date: "2026-11-03", recognition_month: "2026-11-01", economic_effect_sign: 1 }));
  for (const status of ["open", "closed", "reopened"]) {
    tables.ledger_month_closures = status === "open" ? [] : [{ id: 1, month: `${month}-01`, status, revision: 1,
      summary_snapshot: { ...snapshot, funds: { accounts: [] } } }];
    const evidence = structuredClone(tables.ledger_month_closures);
    const response = await dashboardApi(tables, { businessDate: "2026-12-04" }).get(month, "&scope=dashboard");
    assert.equal(response.status, 200);
    const body = await response.json();
    const operating = management({ summary: { ...body.summary, cardFeePending: true } });
    assert.equal(operating.recognizedRevenue, 788_520_231);
    assert.equal(operating.recognizedExpense, 443_975_716);
    assert.equal(operating.salesLedgerProfit, 344_249_804);
    assert.equal(operating.ledgerProfit, 344_544_515);
    assert.equal(operating.estimatedCardFee, null);
    assert.equal(operating.operatingProfit, 153_113_889);
    const rentRecognized = monthRentRecognized([{ recognition_month: `${month}-01`, amount: 50_000_000 }], month);
    const newReserve = monthNewReserve([
      { attribution_month: `${month}-01`, occurred_at: "2026-11-30T17:00:00Z", entry_type: "allocate", allocation_kind: "restore", amount: 10 },
      { attribution_month: `${month}-01`, occurred_at: "2026-11-30T17:00:00Z", entry_type: "release", amount: 10 },
    ], month);
    assert.equal(calculateOperatingResidual({ operatingProfit: operating.operatingProfit, rentRecognized, newReserve }).residual, 203_113_889);
    assert.equal(body.accrual.close?.snapshotOperatingProfit ?? null, status === "closed" ? 344_249_804 : null);
    assert.deepEqual(tables.ledger_month_closures, evidence);

    const cashFixture = { ...body, summary: { ...body.summary, receivedIncome: 779_999_402, actualCashOutflow: 509_554_527 },
      accounts: [{ type: "bank", is_business_fund: true, openingBalance: 218_611_065, balance: 489_055_940 }],
      cashReport: { ...body.cashReport, operatingIncomeMovement: 779_999_402, actualCashOutflowMovement: 509_554_527 } };
    const report = buildDashboardReport(cashFixture, cashFixture);
    assert.equal(report.cashFlow.receivedIncome, 779_999_402);
    assert.equal(report.cashFlow.actualCashOutflow, 509_554_527);
    assert.equal(report.kpis.cashDifference, 270_444_875);
    assert.equal(report.cashFlow.closingBalance, 489_055_940);
  }
});

test("payroll moves from estimated to recognized without doubling or masking review states", () => {
  const paying = payrollCost({ batch: { status: "paying", actualCompanyCostTotal: 0 } });
  assert.equal(management({ payroll: paying }).operatingProfit, 153_113_889);
  for (const amount of [payrollAmount, 192_116_811]) {
    const batch = { status: "completed", actualCompanyCostTotal: amount };
    const pending = management({ payroll: payrollCost({ batch }) });
    assert.equal(pending.payroll.status, "review_required");
    assert.equal(pending.payrollAdjustment, amount);
    const booked = management({ payroll: payrollCost({ batch, recognizedAmount: amount }), summary: { ...summary, expense: expense + amount, recognizedPayroll: amount } });
    assert.equal(booked.payroll.status, "finalized");
    assert.equal(booked.payroll.recognizedAmount, amount);
    assert.equal(booked.payrollAdjustment, 0);
    assert.equal(booked.operatingProfit, pending.operatingProfit);
    assert.equal(booked.operatingProfit - 153_113_889, payrollAmount - amount);
    const race = management({ payroll: payrollCost({ batch, recognizedAmount: amount }) });
    assert.equal(race.payroll.status, "review_required");
    assert.equal(race.operatingProfit, booked.operatingProfit);
    const ledgerAhead = management({ payroll: paying, summary: { ...summary, expense: expense + amount, recognizedPayroll: amount } });
    assert.equal(ledgerAhead.payrollAdjustment, 0);
  }
  const partial = payrollCost({ recognizedAmount: 1_000_000 });
  assert.equal(management({ payroll: partial, summary: { ...summary, expense: expense + 1_000_000, recognizedPayroll: 1_000_000 } }).operatingProfit, 153_113_889);
  const review = payrollCost({ estimate: { ok: true, companyCost: payrollAmount, unavailableCount: 0, reviewCount: 1 } });
  assert.equal(review.status, "review_required");
  assert.equal(review.reviewCount, 1);
  assert.equal(management({ payroll: review }).operatingProfit, 153_113_889);
  assert.equal(management({ payroll: payrollCost({ batch: { status: "completed", actualCompanyCostTotal: null } }) }).operatingProfit, null);
  assert.equal(management({ payroll: null }).operatingProfit, null);
  assert.equal(management({ payroll: payrollCost({ month: "2026-07" }) }).operatingProfit, 344_544_515);
});

test("October retains the historical snapshot while confirmed payroll reaches current P&L", () => {
  const octoberSales = 600_000_000;
  const octoberOther = 72_016;
  const savedExpense = octoberSales - 318_354_019;
  const recognizedPayroll = 192_116_811;
  const snapshot = { revenue: { total: octoberSales }, expense: { total: savedExpense, cardAttributionAdjustment: 0 }, operatingResult: { operatingProfit: 318_354_019 } };
  const before = structuredClone(snapshot);
  const october = { income: octoberSales + octoberOther, salesIncome: octoberSales, otherIncome: octoberOther, expense: savedExpense + recognizedPayroll,
    operatingProfit: 126_309_224, cardAttributionAdjustment: 0, cardFeePending: true, recognizedPayroll };
  const compare = buildCloseComparison(snapshot, 1, october);
  assert.equal(compare.snapshotOperatingProfit, 318_354_019);
  assert.equal(compare.expenseChange, recognizedPayroll);
  assert.equal(compare.drift, true);
  assert.equal(compare.dashboardOperatingProfit, 126_309_224);
  const result = management({ summary: october, payroll: payrollCost({ month: "2026-10", batch: { status: "completed", actualCompanyCostTotal: recognizedPayroll }, recognizedAmount: recognizedPayroll }) });
  assert.equal(result.salesLedgerProfit, 126_237_208);
  assert.equal(result.ledgerProfit, 126_309_224);
  assert.equal(result.operatingProfit, 126_309_224);
  assert.deepEqual(snapshot, before);
  const offsetting = buildCloseComparison(snapshot, 1, { ...october, salesIncome: octoberSales + 0.001, expense: savedExpense + 0.001 });
  assert.equal(offsetting.ledgerChange, 0);
  assert.equal(offsetting.drift, true);
});

test("legacy matched zero is a valid fee estimate; FIFO principal and unavailable rates stay separate", () => {
  const card = { monthlyCardGross: 1_000, monthlySettledGross: 500, monthlySettlementDifference: 0 };
  const baseline = { isCurrentMonth: true, currentCard: card };
  const zero = management(baseline);
  assert.equal(zero.estimatedCardFee, 0);
  assert.equal(zero.cardStatus, "estimated");
  const fifo = management({ ...baseline, currentCard: { ...card, hasFifo: true }, previousCard: { actualDifferenceRate: 0.02 } });
  assert.equal(fifo.estimatedCardFee, null);
  assert.equal(fifo.cardStatus, "fifo_unconfirmed");
  const noRate = management({ ...baseline, currentCard: { ...card, monthlySettlementDifference: null } });
  assert.equal(noRate.estimatedCardFee, null);
  assert.equal(noRate.cardStatus, "rate_unavailable");
  assert.equal(noRate.operatingProfit, fifo.operatingProfit);
});

test("dashboard reads only the matched deposit's sibling lines and attributes each thousandth once", async () => {
  const tables = dashboardTables();
  const makeSale = (id, date) => ({ id, type: "sales", status: "confirmed", source_type: "pos_sales_daily_payment", source_key: `pos:${date}:card`,
    business_date: date, recognition_month: `${date.slice(0, 7)}-01`, amount: 10 });
  const sales = [makeSale(201, "2026-11-30"), makeSale(202, "2026-12-01")];
  const matched = { id: 201, status: "matched", deposit_date: "2026-12-02", deposit_amount: 1.999, matched_gross_amount: 2, difference_amount: 0.001 };
  const fifo = { id: 202, status: "auto_allocated", deposit_date: "2026-12-03", deposit_amount: 1, matched_gross_amount: 1, difference_amount: 0 };
  const fee = { id: 203, type: "expense_recognition", status: "confirmed", source_type: "card_settlement_difference",
    business_date: "2026-12-02", recognition_month: "2026-12-01", amount: 0.001, economic_effect_sign: 1 };
  const final = { ...fee, id: 204, source_type: "card_fee_month_close", recognition_month: "2026-11-01", amount: 2 };
  tables.ledger_transactions = [...sales, fee];
  tables.ledger_card_reconciliations = [matched, fifo];
  tables.ledger_card_reconciliation_lines = [
    ...sales.map((sale, index) => ({ id: 201 + index, reconciliation_id: matched.id, pos_card_transaction_id: sale.id, allocated_gross_amount: 1, reconciliation: matched, sale })),
    { id: 203, reconciliation_id: fifo.id, pos_card_transaction_id: sales[0].id, allocated_gross_amount: 1, reconciliation: fifo, sale: sales[0] },
  ];
  const apiFor = options => dashboardApi(tables, { businessDate: "2026-12-04", ...options });
  const read = async (api, month) => {
    const response = await api.get(month, "&scope=dashboard");
    assert.equal(response.status, 200);
    return response.json();
  };
  const api = apiFor();
  const nov = await read(api, "2026-11");
  const dec = await read(api, "2026-12");
  assert.equal(nov.summary.cardAttributionAdjustment, 0.001);
  assert.equal(dec.summary.cardAttributionAdjustment, -0.001);
  assert.equal(nov.cardEstimateInputs.hasFifo, true);
  for (const call of api.calls.filter(row => row.kind === 'matchedSiblings')) assert.deepEqual(call.filters, [["in", "reconciliation_id", [matched.id]]]);
  assert.equal(api.calls.filter(row => row.kind === 'matchedSiblings').length, 2);
  const failed = await read(apiFor({ failKind: "matchedSiblings" }), "2026-11");
  assert.equal(failed.summary.cardAttributionAdjustment, null);
  assert.deepEqual(failed.cashReport, nov.cashReport);

  tables.ledger_transactions.push(final);
  const finalized = await read(apiFor(), "2026-11");
  assert.equal(finalized.summary.expense + finalized.summary.cardAttributionAdjustment, 2.001);
  tables.ledger_transactions.push({ ...final, id: 205, source_type: "card_fee_month_close_reversal", economic_effect_sign: -1 });
  assert.equal((await read(apiFor(), "2026-11")).summary.cardAttributionAdjustment, 0.001);
  assert.equal((await read(apiFor(), "2026-11")).summary.expense, 0);
  matched.status = "cancelled";
  tables.ledger_transactions.push({ ...fee, id: 206, source_type: "card_settlement_difference_reversal", economic_effect_sign: -1 });
  assert.equal((await read(apiFor(), "2026-11")).summary.cardAttributionAdjustment, 0);
  assert.equal((await read(apiFor(), "2026-12")).summary.cardAttributionAdjustment, 0);
  const fifoOnly = await read(apiFor(), "2026-11");
  tables.ledger_card_reconciliations = [];
  tables.ledger_card_reconciliation_lines = [];
  const noDeposit = await read(apiFor(), "2026-11");
  assert.equal(fifoOnly.summary.operatingProfit, noDeposit.summary.operatingProfit);
  assert.equal(fifoOnly.summary.income, noDeposit.summary.income);
  assert.equal(fifoOnly.cardEstimateInputs.monthlySettledGross - noDeposit.cardEstimateInputs.monthlySettledGross, 1);
});
