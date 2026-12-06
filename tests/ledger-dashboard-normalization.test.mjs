import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { dashboardApi } from "./helpers/ledger-dashboard-api-fixture.mjs";
import { dashboardTables } from "./helpers/ledger-dashboard-tables.mjs";
import { buildDashboardReport } from "../lib/ledger/dashboard-report.ts";
import { buildProvisionalOperatingProfit } from "../lib/ledger/provisional-operating-profit.ts";
import { compactLedgerMoney } from "../lib/ledger/dashboard-money.ts";
import { calculateOperatingResidual } from "../lib/ledger/operating-residual.ts";

const month = "2026-11";
const read = async api => {
  const response = await api.get(month, "&scope=dashboard");
  assert.equal(response.status, 200);
  return response.json();
};

function november() {
  const tables = dashboardTables();
  tables.ledger_transactions = [];
  tables.ledger_movements = [];
  tables.ledger_card_reconciliations = [];
  tables.ledger_card_reconciliation_lines = [];
  tables.ledger_categories.push({ id: 75, name: "보험", kind: "expense", parent_id: 5, is_active: true });
  const cash = tables.ledger_fund_accounts[0];
  const bank = tables.ledger_fund_accounts[1];
  const card = tables.ledger_fund_accounts[2];
  const evidence = [];
  function add(id, type, amount, movement, extra = {}, account = cash) {
    const business_date = extra.business_date ?? "2026-11-20";
    const category_id = extra.category_id ?? (type === "income" ? 2 : 4);
    const row = {
      id, type, amount, business_date, occurred_at: `${business_date}T12:00:00+07:00`, status: "confirmed", source_type: "manual",
      recognition_month: ["income", "sales", "expense", "expense_recognition"].includes(type) ? "2026-11-01" : null,
      economic_effect_sign: 1, category_id, category: { id: category_id }, ...extra,
      movements: movement ? [{ amount: movement, fund_account: account }] : [],
    };
    tables.ledger_transactions.push(row);
    if (movement) tables.ledger_movements.push({ id, fund_account_id: account.id, amount: movement, transaction: row });
    return row;
  }
  function classify(id, kind, amount, related = null, audit = id) {
    evidence.push({ id, transaction_id: id, related_transaction_id: related, kind, amount, evidence_audit_id: audit });
  }
  add(100, "opening", 314_195_186, 314_195_186, { business_date: "2026-11-01" });
  add(101, "sales", 490_231_220, 490_231_220, { source_type: "pos_sales_daily_payment", source_key: "pos:2026-11-20:cash" });
  add(4776, "sales", 9_927_920, 9_927_920, {
    business_date: "2026-11-07", source_type: "pos_sales_daily_payment", source_key: "pos:2026-11-07:cash",
    source_snapshot: { bucket: "cash", payments: [{ receiptId: 8796, paymentId: 9722, paymentAmount: 4_604_920 }] },
  });
  const cardSale = add(102, "sales", 288_066_380, 288_066_380, { source_type: "pos_sales_daily_payment", source_key: "pos:2026-11-20:card" }, card);
  for (const [id, date, deposit] of [[103, "2026-11-25", 279_545_551], [104, "2026-12-01", 3_895_216]]) {
    const reconciliation = { id, status: "auto_allocated", deposit_date: date, deposit_amount: deposit, matched_gross_amount: deposit, difference_amount: 0 };
    tables.ledger_card_reconciliations.push(reconciliation);
    tables.ledger_card_reconciliation_lines.push({ id, reconciliation_id: id, pos_card_transaction_id: cardSale.id, allocated_gross_amount: deposit, reconciliation, sale: cardSale });
    add(id, "card_settlement_deposit", deposit, deposit, { business_date: date }, bank);
  }
  add(105, "income", 292_711, 292_711);
  add(5159, "expense", 4_604_920, -4_604_920);
  classify(5159, "noncash_writeoff", 4_604_920, 4776, 9158);
  add(5428, "payable_payment", 5_372_000, -5_372_000);
  add(5615, "income", 2_000, 2_000);
  classify(5615, "settlement_discount", 2_000, 5428, 9934);
  add(106, "payroll_payment", 168_027_323, -168_027_323, { source_snapshot: { payrollMonth: "2026-10-01" } });
  add(107, "payroll_payment", 7_000_000, -7_000_000, { source_snapshot: { paymentKind: "advance" } });
  add(108, "payroll_payment", 7_000_000, -7_000_000, { source_snapshot: { paymentKind: "advance" } });
  add(109, "payroll_payment", 7_000_000, 7_000_000, {
    source_type: "payroll_advance_payment_reversal", correction_of_id: 108, economic_effect_sign: -1,
  });
  add(5376, "expense", 11_360_000, -11_360_000, { category_id: 75 }, bank);
  add(5377, "expense", 2_700_000, -2_700_000, { category_id: 75 }, bank);
  add(110, "expense", 310_490_284, -310_490_284);
  add(111, "expense_recognition", 114_820_512, 0);
  add(112, "investment", 89_000_000, -89_000_000, { source_type: "owner_investment_recovery" });
  add(113, "balance_adjustment", 74_439, -74_439, { memo: "Unknown residual" });
  for (const [id, kind, amount] of [
    [5389, "payroll_advance", 2_000_000], [5610, "payroll_advance", 1_000_000],
    [5388, "supplier_payment", 3_100_000], [5164, "supplier_difference", 366_112], [5161, "supplier_difference", 43_200],
    [4129, "supplier_difference", 1_000], [5163, "supplier_difference", -600], [5395, "supplier_difference", -30],
  ]) {
    add(id, "balance_adjustment", Math.abs(amount), -amount);
    classify(id, kind, amount);
  }
  return { tables, evidence, add };
}

test("November GET keeps recognized amounts and reconciles actual receipts, payments and detailed evidence", async t => {
  const { tables, evidence } = november();
  const original = JSON.stringify(tables);
  const options = { businessDate: "2026-12-06" };
  const before = await read(dashboardApi(tables, options));
  const api = dashboardApi(tables, { ...options, cashEvidence: evidence });
  const after = await read(api);
  const report = buildDashboardReport(after);
  assert.deepEqual(before.cashClassification, { installed: false, applied: 0, invalid: 0, status: "unavailable", revenueConflicts: 0 });
  assert.deepEqual(after.cashClassification, { installed: true, applied: 10, invalid: 0, status: "partial", revenueConflicts: 0 });
  assert.equal(before.summary.receivedIncome, 779_999_402);
  assert.equal(before.summary.actualCashOutflow, 509_554_527);
  assert.equal(after.summary.salesReceipts, 775_099_771);
  assert.equal(after.summary.otherCashIncome, 292_711);
  assert.equal(after.summary.receivedIncome, 775_392_482);
  assert.equal(report.kpis.income, 775_392_482);
  assert.equal(report.kpis.expense, 511_457_289);
  assert.equal(report.kpis.cashDifference, 263_935_193);
  assert.equal(report.income.reduce((total, row) => total + row.amount, 0), report.kpis.income);
  assert.equal(report.expenses.reduce((total, row) => total + row.amount, 0), report.kpis.expense);
  assert.deepEqual(report.cashFlow, {
    openingBalance: 314_195_186, receivedIncome: 775_392_482, actualCashOutflow: 511_457_289,
    investmentCashFlow: -89_000_000, otherFundAdjustment: -74_439, closingBalance: 489_055_940, reconciliationDifference: 0,
  });
  const detailTotals = name => report.expenses.flatMap(row => row.details).filter(detail => detail.name === name)
    .reduce((total, detail) => total + detail.amount, 0);
  assert.equal(detailTotals("당월 가불 지급"), 10_000_000);
  assert.equal(detailTotals("전월 급여 지급"), 168_027_323);
  assert.equal(detailTotals("정산 할인"), -2_000);
  assert.equal(after.cashReceiptEvidence.find(row => row.kind === "noncash_writeoff").amount, 4_604_920);
  assert.equal(after.cashReceiptEvidence.find(row => row.kind === "noncash_writeoff").relatedId, "4776");
  assert.equal(after.cashReceiptEvidence.find(row => row.kind === "settlement_discount").paymentBeforeDiscount, 5_372_000);
  assert.equal(after.salesReceiptExplanation.noncashWriteoff, 4_604_920);
  assert.equal(after.summary.expense, 443_975_716);
  assert.equal(after.summary.otherIncome, 294_711);
  assert.equal(after.summary.salesIncome, 788_225_520);
  assert.equal(after.insuranceReview, true);
  assert.deepEqual(after.cardPending, { monthEnd: 8_520_829, outstanding: 4_625_613 });
  assert.equal(JSON.stringify(tables), original);
  t.diagnostic(JSON.stringify({ before: before.summary, after: after.summary, cashFlow: report.cashFlow, queries: api.calls.length }));
});

test("Unconfirmed evidence and deleted or duplicate classifications cannot double-count", async () => {
  const { tables, evidence } = november();
  const options = { businessDate: "2026-12-06" };
  const malformed = [{ ...evidence[0], amount: 1 }, evidence[1], { ...evidence[1], id: 9 }];
  const invalid = await read(dashboardApi(tables, { ...options, cashEvidence: malformed }));
  assert.deepEqual(invalid.cashClassification, { installed: true, applied: 0, invalid: 3, status: "review_required", revenueConflicts: 0 });
  assert.equal(invalid.summary.actualCashOutflow, 509_554_527);
  const revoked = await read(dashboardApi(tables, { ...options, cashEvidence: [] }));
  assert.equal(revoked.summary.actualCashOutflow, invalid.summary.actualCashOutflow);
});

test("Revenue reclassification preserves a verified residual and a synthetic card bridge difference unrelated to the sheet gap", async () => {
  const { tables, evidence, add } = november();
  const cashSale = tables.ledger_transactions.find(row => row.id === 101);
  const cashSaleMovement = tables.ledger_movements.find(row => row.id === 101);
  cashSale.amount -= 100_000;
  cashSale.movements[0].amount -= 100_000;
  cashSaleMovement.amount -= 100_000;
  const existingAdjustment = tables.ledger_transactions.find(row => row.id === 113);
  existingAdjustment.amount -= 6_000;
  existingAdjustment.movements[0].amount += 6_000;
  tables.ledger_movements.find(row => row.id === 113).amount += 6_000;
  add(114, "balance_adjustment", 100_000, 100_000);
  add(115, "balance_adjustment", 6_000, -6_000);
  tables.ledger_card_reconciliations[0].deposit_amount += 13_561;
  tables.ledger_movements.find(row => row.id === 103).amount += 13_561;
  tables.ledger_transactions.find(row => row.id === 103).movements[0].amount += 13_561;
  const after = await read(dashboardApi(tables, { businessDate: "2026-12-06", cashEvidence: evidence, revenueProjection: [{
    id: 114, transactionId: 114, originalType: "balance_adjustment", businessDate: "2026-11-20", recognitionMonth: "2026-11-01",
    salesAmount: 100_000, paymentSwitchAmount: 0, remainingAmount: -6_000, reconciliationDifference: -6_000,
    linked: [{ transactionId: 115 }],
  }] }));
  assert.equal(after.summary.salesIncome, 788_225_520);
  assert.equal(after.salesReceiptExplanation.allocationDifference, 13_561);
  const { cashFlow } = buildDashboardReport(after);
  assert.equal(cashFlow.otherFundAdjustment, -74_439);
  assert.equal(cashFlow.reconciliationDifference, 0);
});

test("Movement-based receipts exclude accrual-only income, isolate deposit-month cash, and flag unverified reclassification", async () => {
  const { tables, evidence, add } = november();
  add(120, "income", 8_000, 0);
  add(121, "sales", 14_000, 0, { source_type: "ledger_correction", economic_effect_sign: -1 });
  add(122, "income", 10_000, 12_000, { recognition_month: "2026-10-01" });
  add(123, "balance_adjustment", 94_000, 94_000);
  tables.ledger_card_reconciliations[0].deposit_amount += 500;
  const data = await read(dashboardApi(tables, { businessDate: "2026-12-06", cashEvidence: evidence, revenueProjection: [{
    id: 123, transactionId: 123, originalType: "balance_adjustment", businessDate: "2026-11-20", recognitionMonth: "2026-11-01",
    salesAmount: 100_000, paymentSwitchAmount: 0, remainingAmount: -6_000, reconciliationDifference: -6_000,
  }] }));
  const actual = buildDashboardReport(data);
  assert.equal(data.summary.salesReceipts, 775_099_771);
  assert.equal(data.summary.otherCashIncome, 304_711);
  assert.equal(actual.income.reduce((sum, row) => sum + row.amount, 0), 775_404_482);
  assert.equal(actual.cashFlow.otherFundAdjustment, 19_561);
  assert.equal(actual.cashFlow.reconciliationDifference, 0);
  assert.equal(data.cashClassification.status, "review_required");
  assert.equal(data.cashClassification.revenueConflicts, 1);
  assert.deepEqual(data.cardDepositDifference, { movement: 279_545_551, reconciliation: 279_546_051 });
});

test("Only an explicit valid monthly review can report completion or no classification required", async () => {
  const { tables, evidence } = november();
  for (const [records, review, invalid, expected] of [
    [[], "pending", 0, "unregistered"], [[evidence[0]], "pending", 0, "partial"],
    [evidence, "confirmed", 0, "complete"], [[], "confirmed", 0, "not_required"],
    [evidence, "stale", 0, "review_required"], [evidence, "confirmed", 1, "review_required"],
  ]) {
    const api = dashboardApi(tables, { cashEvidence: { records, review, invalid }, businessDate: "2026-12-06" });
    assert.equal((await read(api)).cashClassification.status, expected);
  }
});

test("Insurance review and approved offset scenarios use the same payroll, fee and cash contracts", async () => {
  const { tables, evidence, add } = november();
  const api = dashboardApi(tables, { businessDate: "2026-12-06", cashEvidence: evidence });
  const pending = await read(api);
  for (const [id, root, amount] of [[1000, 5376, 11_360_000], [1001, 5377, 2_700_000]]) {
    add(id, "expense", amount, 0, {
      source_type: "ledger_correction", source_key: `payroll-insurance-offset:4:${root}`, correction_of_id: root,
      source_snapshot: { adjustmentType: "payroll_insurance_duplicate", batchId: 4, economicDelta: -amount },
      economic_effect_sign: -1, category_id: 75,
    });
  }
  const offset = await read(api);
  const payroll = { status: "review_required", amount: 191_430_626, adjustment: 191_430_626, recognizedAmount: 0 };
  const result = data => buildProvisionalOperatingProfit({
    isCurrentMonth: false, summary: data.summary, payroll, currentCard: data.cardEstimateInputs, previousCard: null,
  });
  assert.equal(result(pending).provisionalExpense, 635_406_342);
  assert.equal(result(pending).operatingProfit, 153_113_889);
  assert.equal(result(offset).provisionalExpense, 621_346_342);
  assert.equal(result(offset).operatingProfit, 167_173_889);
  assert.equal(result(offset).estimatedCardFee, null);
  assert.equal(result(offset).cardStatus, "past_unconfirmed");
  assert.equal(offset.insuranceReview, false);
  for (const [data, expected] of [[pending, 203_113_889], [offset, 217_173_889]]) {
    assert.equal(calculateOperatingResidual({ operatingProfit: result(data).operatingProfit, rentRecognized: 50_000_000, newReserve: 0 }).residual, expected);
  }
  assert.deepEqual(buildDashboardReport(offset).cashFlow, buildDashboardReport(pending).cashFlow);
});

test("Previous card fallback queries only settlement data and uses a smaller response", async t => {
  const tables = dashboardTables();
  const baseline = dashboardApi(tables);
  const optimized = dashboardApi(tables);
  const before = await (await baseline.get("2026-10", "&scope=dashboard")).text();
  const afterResponse = await optimized.get("2026-10", "&scope=card-rate");
  assert.equal(afterResponse.status, 200);
  const after = await afterResponse.text();
  assert.equal(JSON.parse(after).cardEstimateInputs.actualDifferenceRate, JSON.parse(before).cardEstimateInputs.actualDifferenceRate);
  assert.ok(optimized.calls.length < baseline.calls.length);
  assert.ok(optimized.calls.every(call => call.table.startsWith("ledger_card_") || call.table === "ledger_transactions"));
  assert.ok(Buffer.byteLength(after) < Buffer.byteLength(before));
  t.diagnostic(JSON.stringify({ dashboardScope: { queries: baseline.calls.length + baseline.rpcCalls.length, bytes: Buffer.byteLength(before) },
    cardRate: { queries: optimized.calls.length, bytes: Buffer.byteLength(after) } }));
});

test("Residual scope keeps legacy and explicit attribution and avoids loading contracts' payment and schedule detail", async t => {
  const localRequire = createRequire(import.meta.url);
  const code = ts.transpileModule(readFileSync("app/api/admin/ledger/rent-contracts/route.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const tables = {
    ledger_rent_contracts: [{ id: 1, recurring_plan_id: 3, period_start: "2026-07-01", period_end: "2027-06-30", annual_amount: 600_000_000, monthly_expense_amount: 50_000_000 }],
    ledger_rent_contract_payments: [],
    ledger_recurring_expense_plans: [{ id: 3, source_key_prefix: "store-rent" }, { id: 4, source_key_prefix: "store-rent" }],
    ledger_transactions: [
      { type: "opening", status: "confirmed", business_date: "2026-08-01" },
      { type: "expense_recognition", status: "confirmed", source_type: "recurring_expense", source_key: "recurring:4:2026-11-01",
        recognition_month: "2026-11-01", amount: 50_000_000, economic_effect_sign: 1 },
    ],
    ledger_reserve_plans: [],
    ledger_reserve_entries: [
      { entry_type: "allocate", amount: 7, attribution_month: "2026-11-01", occurred_at: "2026-12-01T01:00:00Z", allocation_kind: "extra" },
      { entry_type: "allocate", amount: 5, attribution_month: null, occurred_at: "2026-11-30T19:59:00Z" },
      { entry_type: "allocate", amount: 100, attribution_month: null, occurred_at: "2026-11-30T20:00:00Z" },
      { entry_type: "allocate", amount: 100, attribution_month: "2026-11-01", occurred_at: "2026-11-20T01:00:00Z", allocation_kind: "restore" },
      { entry_type: "release", amount: 100, attribution_month: "2026-11-01", occurred_at: "2026-11-20T02:00:00Z" },
    ],
    ledger_reserve_scheduled_allocations: [],
    ledger_fund_accounts: [],
  };
  let reads = [];
  const db = {
    from(table) {
      reads.push(table);
      let rows = tables[table];
      const query = {
        select() { return query; },
        order() { return query; },
        limit(n) { rows = rows.slice(0, n); return query; },
        eq(key, value) { rows = rows.filter(row => row[key] === value); return query; },
        or(filter) {
          const [, monthStart, start, end] = /^attribution_month\.eq\.([^,]+),and\(attribution_month\.is\.null,occurred_at\.gte\.([^,]+),occurred_at\.lt\.([^)]+)\)$/.exec(filter);
          rows = rows.filter(row => row.attribution_month === monthStart || row.attribution_month === null &&
            Date.parse(row.occurred_at) >= Date.parse(start) && Date.parse(row.occurred_at) < Date.parse(end));
          return query;
        },
        then(resolve, reject) { return Promise.resolve({ data: rows, error: null }).then(resolve, reject); },
      };
      return query;
    },
  };
  const routeModule = { exports: {} };
  new Function("require", "module", "exports", code)(name => {
    if (name === "@/lib/supabase/server") return { supabaseServer: db };
    if (name === "@/lib/ledger/server") return { requireLedgerActor: async () => ({}), ledgerJson: Response.json.bind(Response) };
    return localRequire(name.replace(/^@\//, "../") + ".ts");
  }, routeModule, routeModule.exports);
  const fetch = async suffix => {
    reads = [];
    const response = await routeModule.exports.GET(new Request("http://offline/api/admin/ledger/rent-contracts?month=2026-11" + suffix));
    assert.equal(response.status, 200);
    const body = await response.text();
    return { body: JSON.parse(body), reads, bytes: Buffer.byteLength(body) };
  };
  const full = await fetch("");
  const scoped = await fetch("&scope=residual");
  assert.deepEqual(scoped.body.residual, { month, rentRecognized: 50_000_000, newReserve: 12 });
  assert.deepEqual(scoped.body.residual, full.body.residual);
  assert.equal(full.reads.length, 9);
  assert.equal(scoped.reads.length, 4);
  assert.ok(scoped.bytes < full.bytes);
  t.diagnostic(JSON.stringify({ full: { queries: full.reads.length, bytes: full.bytes }, residual: { queries: scoped.reads.length, bytes: scoped.bytes } }));
});

test("Compact Vietnamese money handles missing values, sign, small amounts and unit boundaries", () => {
  for (const [amount, expected] of [[788_225_520, "788tr230k"], [154_450_000, "154tr450k"], [190_100_000, "190tr100k"],
    [50_000_000, "50tr"], [1_500_000, "1tr500k"], [292_711, "292,71k"], [-74_439, "−74,44k"],
    [999_994, "999,99k"], [999_995, "1tr"], [1_000_000, "1tr"], [1_004_999, "1tr"], [1_005_000, "1tr10k"],
    [1_995_000, "2tr"], [-999_999, "−1tr"], [-15, "−0,02k"], [1, "<0,01k"], [-1, "−<0,01k"],
    [0, "0k"], [-0, "0k"], [null, "—"], [undefined, "—"], [NaN, "—"], [Infinity, "—"]])
    assert.equal(compactLedgerMoney(amount), expected);
  assert.equal(compactLedgerMoney(788_225_520, "axis"), "788,23 tr");
  assert.match(readFileSync("app/(protected)/admin/ledger/page.tsx", "utf8"), /maximumFractionDigits: 3/);
});
