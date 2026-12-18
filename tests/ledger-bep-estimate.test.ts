// BABA-LEDGER-BEP-02: estimated BEP policy, POS-registered average daily sales and the
// tab-specific ledger dashboard KPIs (synthetic fixtures only, no DB or POS access).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import ts from "typescript";
import {
  buildAverageDailySales,
  buildMonthlyBepProgress,
  ESTIMATED_BEP_POLICY,
  isBepReferenceMonth,
} from "../lib/ledger/bep-estimate.ts";

const require = createRequire(import.meta.url);
const pos = (date: string, amount: number, bucket = "cash", extra: Record<string, unknown> = {}) =>
  ({ type: "sales", source_type: "pos_sales_daily_payment", business_date: date, amount, source_key: `${date}:${bucket}`, ...extra });

test("policy constants are the Owner-adopted 2026-08..11 estimate and stay internally consistent", () => {
  assert.equal(ESTIMATED_BEP_POLICY.dailyTarget, 20_000_000);
  assert.equal(ESTIMATED_BEP_POLICY.monthlyTarget, 600_000_000);
  assert.equal(ESTIMATED_BEP_POLICY.dailyTarget * ESTIMATED_BEP_POLICY.standardDays, ESTIMATED_BEP_POLICY.monthlyTarget);
  assert.equal(ESTIMATED_BEP_POLICY.formulaMonthlyBep, 590_155_012);
  assert.equal(Math.round(ESTIMATED_BEP_POLICY.formulaMonthlyBep / 30), ESTIMATED_BEP_POLICY.formulaDailyBep);
  assert.equal(ESTIMATED_BEP_POLICY.contributionMarginRate, 0.5961);
  assert.equal(ESTIMATED_BEP_POLICY.vatExclusiveMonthlyBep, 541_183_943);
  assert.equal(ESTIMATED_BEP_POLICY.vatGrossUpFactor, 1.0904887694);
  // VAT-excluded BEP x effective mixed-VAT factor reproduces the VAT-included formula BEP (within 1 VND).
  assert.ok(Math.abs(ESTIMATED_BEP_POLICY.vatExclusiveMonthlyBep * ESTIMATED_BEP_POLICY.vatGrossUpFactor - ESTIMATED_BEP_POLICY.formulaMonthlyBep) < 1);
  assert.equal(ESTIMATED_BEP_POLICY.fixedCostBudget, 322_609_238);
  assert.deepEqual([ESTIMATED_BEP_POLICY.periodFrom, ESTIMATED_BEP_POLICY.periodTo, ESTIMATED_BEP_POLICY.adoptedOn], ["2026-08", "2026-11", "2026-12-18"]);
  assert.equal(isBepReferenceMonth("2026-11"), true);
  assert.equal(isBepReferenceMonth("2026-12"), false);
});

test("average daily sales: distinct registered POS days before today, same days for sales and denominator", () => {
  const result = buildAverageDailySales({ month: "2026-12", currentBusinessDate: "2026-12-18", rows: [
    pos("2026-12-01", 10_000_000, "cash"), pos("2026-12-01", 8_000_000, "card"), pos("2026-12-01", 2_000_000, "transfer"),
    pos("2026-12-02", 16_000_000),
    pos("2026-12-17", 30_000_000),
    pos("2026-12-18", 99_000_000), // today's day: never counted (no partial-day mixing)
    pos("2026-11-30", 50_000_000), // previous month
    { type: "sales", source_type: "manual", business_date: "2026-12-03", amount: 40_000_000 },
    { type: "sales", source_type: "ledger_correction", business_date: "2026-12-03", amount: -1_000_000 },
    { type: "income", source_type: "pos_sales_daily_payment", business_date: "2026-12-04", amount: 1 },
  ] });
  assert.deepEqual(result, { basis: "pos_daily_registered", sales: 66_000_000, registeredDays: 3, completedDays: 17,
    unregisteredDays: 14, throughDate: "2026-12-18", average: 22_000_000 });
});

test("average daily sales: closed, empty, future and sign-corrected months are safe", () => {
  const closed = buildAverageDailySales({ month: "2026-11", currentBusinessDate: "2026-12-18",
    rows: [pos("2026-11-01", 20_000_000), pos("2026-11-30", 10_000_000), pos("2026-11-30", 5_000_000, "card", { economic_effect_sign: -1 })] });
  assert.equal(closed.completedDays, 30);
  assert.equal(closed.registeredDays, 2);
  assert.equal(closed.unregisteredDays, 28);
  assert.equal(closed.sales, 25_000_000);
  assert.equal(closed.average, 12_500_000);
  assert.equal(closed.throughDate, "2026-12-01");
  const february = buildAverageDailySales({ month: "2027-02", currentBusinessDate: "2027-03-02", rows: [] });
  assert.equal(february.completedDays, 28);
  assert.equal(february.average, null); // no registered day: never 0, never imputed
  assert.equal(february.unregisteredDays, 28);
  const future = buildAverageDailySales({ month: "2027-01", currentBusinessDate: "2026-12-18", rows: [pos("2027-01-02", 1)] });
  assert.deepEqual([future.completedDays, future.registeredDays, future.average, future.throughDate], [0, 0, null, null]);
  const firstDay = buildAverageDailySales({ month: "2026-12", currentBusinessDate: "2026-12-01", rows: [pos("2026-12-01", 5)] });
  assert.deepEqual([firstDay.completedDays, firstDay.average], [0, null]);
});

test("monthly BEP progress: real rate, bar capped to 0..100, remaining vs excess (never profit)", () => {
  assert.deepEqual(buildMonthlyBepProgress(300_000_000), { sales: 300_000_000, target: 600_000_000, rate: 50, barPercent: 50, remaining: 300_000_000, excess: 0 });
  const over = buildMonthlyBepProgress(650_000_000)!;
  assert.equal(Number(over.rate.toFixed(4)), 108.3333);
  assert.deepEqual([over.barPercent, over.remaining, over.excess], [100, 0, 50_000_000]);
  const exact = buildMonthlyBepProgress(600_000_000)!;
  assert.deepEqual([exact.rate, exact.remaining, exact.excess], [100, 0, 0]);
  const zero = buildMonthlyBepProgress(0)!;
  assert.deepEqual([zero.rate, zero.barPercent, zero.remaining], [0, 0, 600_000_000]);
  const negative = buildMonthlyBepProgress(-5_000_000)!;
  assert.deepEqual([negative.barPercent, negative.remaining, negative.excess], [0, 605_000_000, 0]);
  assert.equal(buildMonthlyBepProgress(null), null);
  assert.equal(buildMonthlyBepProgress(undefined), null);
  assert.equal(buildMonthlyBepProgress(Number.NaN), null);
});

// ---- Dashboard render (SSR of the real page component with real helper modules) ----
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const realModules: Record<string, string> = {
  "@/lib/ledger/bep-estimate": "../lib/ledger/bep-estimate.ts",
  "@/lib/ledger/dashboard-money": "../lib/ledger/dashboard-money.ts",
  "@/lib/ledger/dashboard-report": "../lib/ledger/dashboard-report.ts",
  "@/lib/ledger/provisional-operating-profit": "../lib/ledger/provisional-operating-profit.ts",
  "@/lib/ledger/month-query": "../lib/ledger/month-query.ts",
  "@/lib/ledger/rent-text": "../lib/ledger/rent-text.ts",
};
const stubComponent = () => null;
type PageExports = { Report: (props: Record<string, unknown>) => unknown; BepDetail: (props: Record<string, unknown>) => unknown; text: Record<string, Record<string, string>> };
const pageModule = { exports: {} as PageExports };
const pageCode = ts.transpileModule(readFileSync("app/(protected)/admin/ledger/page.tsx", "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
new Function("require", "module", "exports", pageCode + "\nexports.Report = DashboardReport; exports.BepDetail = BepDetail; exports.text = text;")((name: string) => {
  if (name === "react" || name === "react/jsx-runtime") return require(name);
  if (realModules[name]) return require(realModules[name]);
  if (name.endsWith(".css")) return { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) };
  if (name === "./DashboardCharts") return { CashComparison: stubComponent, Distribution: stubComponent, MonthlyBalances: stubComponent,
    Waterfall: stubComponent, expenseCategoryColor: () => "#000" };
  if (name === "@/components/bar/keeping/KeepingUi") return { BarSheet: ({ children }: { children: unknown }) => React.createElement("dialog", null, children) };
  if (name === "@/lib/ledger/operating-residual") return { calculateOperatingResidual: () => null };
  return { __esModule: true, default: stubComponent };
}, pageModule, pageModule.exports);
const { buildDashboardReport } = require("../lib/ledger/dashboard-report.ts");
const { buildProvisionalOperatingProfit } = require("../lib/ledger/provisional-operating-profit.ts");

const dashboardData = (overrides: Record<string, unknown> = {}) => ({
  month: "2026-12", fundsView: { mode: "live" }, periodAvailable: true,
  summary: { income: 410_000_000, salesIncome: 400_000_000, otherIncome: 10_000_000, receivedIncome: 395_000_000, netReceipts: 395_000_000,
    expense: 250_000_000, operatingProfit: 160_000_000, actualCashOutflow: 300_000_000, recognizedPayroll: 0, cardAttributionAdjustment: 0 },
  accounts: [{ code: "bank", type: "bank", display_name: "BABA", is_business_fund: true, balance: 500_000_000, openingBalance: 420_000_000 }],
  categories: [], profitTransactions: [], transactions: [], cashBasis: "movement",
  cashReport: { expenseBreakdown: [], investmentCashFlow: 0, otherFundAdjustment: 0, operatingIncomeMovement: 395_000_000 },
  averageDailySales: buildAverageDailySales({ month: "2026-12", currentBusinessDate: "2026-12-18",
    rows: [pos("2026-12-01", 22_000_000), pos("2026-12-02", 19_000_000)] }),
  ...overrides,
});

type DashboardFixture = ReturnType<typeof dashboardData> & { fundsView: { mode: string }; summary: Record<string, number> };
function renderDashboard({ lang = "ko", tab = "profit", data = dashboardData() as DashboardFixture, month = "2026-12" }: { lang?: "ko" | "vi"; tab?: "profit" | "cash"; data?: DashboardFixture; month?: string } = {}) {
  const report = buildDashboardReport(data);
  const operatingResult = buildProvisionalOperatingProfit({ isCurrentMonth: month === "2026-12", summary: data.summary,
    payroll: null, payrollLoading: false, currentCard: null, previousCard: null });
  return renderToStaticMarkup(React.createElement(pageModule.exports.Report, {
    copy: pageModule.exports.text[lang], lang, fundsMode: data.fundsView.mode, data, report, month, detailEmoji: () => "",
    salesReceiptExplanation: undefined, operatingResult, accrual: undefined, expandedExpenses: new Set(), onToggleExpense() {},
    activeTab: tab, setActiveTab() {} }));
}
const kpiLabels = (html: string) => [...(html.match(/<section class="kpiGrid" aria-label="KPI">.*?<\/section>/)?.[0] ?? "")
  .matchAll(/<span class="kpiLabel">([^<]*)/g)].map(match => match[1]);

for (const lang of ["ko", "vi"] as const) {
  test(lang + " tabs sit above tab-specific KPI rows (profit 4 / cash 4) with unchanged existing values", () => {
    const profit = renderDashboard({ lang, tab: "profit" });
    const cash = renderDashboard({ lang, tab: "cash" });
    const copy = pageModule.exports.text[lang];
    assert.ok(profit.indexOf('class="tabs"') < profit.indexOf('class="kpiGrid"'));
    assert.ok(cash.indexOf('class="tabs"') < cash.indexOf('class="kpiGrid"'));
    assert.deepEqual(kpiLabels(profit), lang === "ko" ? ["판매매출", "관리용 손익", "POS 평균 일매출", "일일 추정 BEP"]
      : ["Doanh thu bán hàng", "Lợi nhuận quản trị", "Doanh thu POS TB/ngày", "BEP ước tính/ngày"]);
    assert.deepEqual(kpiLabels(cash), [copy.balance, lang === "ko" ? "자금 증감" : "Biến động quỹ", copy.receivedIncome, copy.cashExpense]);
    if (lang === "ko") assert.deepEqual(kpiLabels(cash).slice(2), ["실제 수입", "실제 지출"]);
    assert.equal((profit.match(/class="kpiCard"/g) ?? []).length, 4);
    assert.equal((cash.match(/class="kpiCard"/g) ?? []).length, 4);
    // Existing values keep their formulas: sales, holdings, month change, actual receipts and outflow.
    const titles = (html: string) => [...(html.match(/<section class="kpiGrid".*?<\/section>/)?.[0] ?? "").matchAll(/title="([^"]*)"/g)].map(match => match[1]);
    // Management profit shows "needs check" here (payroll input missing), exactly as before.
    assert.deepEqual(titles(profit), ["400.000.000 ₫", "20.500.000 ₫", "20.000.000 ₫"]);
    assert.deepEqual(titles(cash), ["500.000.000 ₫", "80.000.000 ₫", "395.000.000 ₫", "300.000.000 ₫"]);
    // Average: 41,000,000 / 2 registered days; 15 unconfirmed days excluded, not imputed.
    assert.ok(profit.includes(lang === "ko" ? "완료 일계 2일 기준 · 미확인 15일 제외" : "Theo 2 ngày đã chốt · Loại 15 ngày chưa xác nhận"));
    // Monthly progress only in the profit tab: 400M / 600M = 66.7%, remaining 200M.
    assert.ok(profit.includes("66,7%"));
    assert.ok(profit.includes("200.000.000 ₫"));
    assert.ok(profit.includes('style="width:66.66666666666666%"'));
    assert.ok(!cash.includes("data-bep-progress") || /hidden=""[^>]*class="tabPanel"><section class="reportCard" data-bep-progress/.test(cash));
  });
}

test("over 100% shows the real rate and excess sales (not profit), bar capped at 100%", () => {
  const html = renderDashboard({ data: dashboardData({ summary: { ...dashboardData().summary, salesIncome: 660_000_000 } }) });
  assert.ok(html.includes("110%"));
  assert.ok(html.includes("초과 매출 (이익 아님)"));
  assert.ok(html.includes("60.000.000 ₫"));
  assert.ok(!html.includes("잔여 매출"));
  assert.ok(html.includes('style="width:100%"'));
});

test("unavailable, empty and reference months never invent numbers", () => {
  const empty = renderDashboard({ data: dashboardData({ periodAvailable: false, averageDailySales: undefined }) });
  assert.ok(!/NaN|Infinity/.test(empty));
  assert.ok(empty.includes('aria-valuetext="—"'));
  const noDays = renderDashboard({ data: dashboardData({ averageDailySales: buildAverageDailySales({ month: "2026-12", currentBusinessDate: "2026-12-18", rows: [] }) }) });
  assert.ok(noDays.includes("등록 영업일 없음"));
  const reference = renderDashboard({ month: "2026-11", data: dashboardData({ month: "2026-11", fundsView: { mode: "closed_snapshot" } }) });
  assert.ok(reference.includes("추정 · VAT 포함 · 참고 비교"));
  assert.ok(reference.includes("현재 채택 기준의 참고 비교"));
});

test("rendering either tab performs no request and the page keeps one month-keyed load effect", () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; throw new Error("unexpected"); }) as typeof fetch;
  try {
    renderDashboard({ tab: "profit" });
    renderDashboard({ tab: "cash" });
    renderDashboard({ lang: "vi", tab: "cash" });
  } finally { globalThis.fetch = original; }
  assert.equal(calls, 0);
  const page = readFileSync("app/(protected)/admin/ledger/page.tsx", "utf8");
  const before = execFileSync("git", ["show", "origin/main:app/(protected)/admin/ledger/page.tsx"], { encoding: "utf8" });
  const count = (source: string, pattern: RegExp) => (source.match(pattern) ?? []).length;
  assert.equal(count(page, /fetch\(/g), count(before, /fetch\(/g));
  assert.match(page, /\}, \[month, previousMonth, isCurrentMonth\]\);/);
  assert.ok(!/useEffect\([^]*?\[[^\]]*activeTab[^\]]*\]\)/.test(page));
  assert.ok(!page.includes("bep-core"));
});

test("ledger API adds the aggregate from already-loaded rows: no new query, bep-core stays unconnected", () => {
  const route = readFileSync("app/api/admin/ledger/route.ts", "utf8");
  const before = execFileSync("git", ["show", "origin/main:app/api/admin/ledger/route.ts"], { encoding: "utf8" });
  const count = (source: string, pattern: RegExp) => (source.match(pattern) ?? []).length;
  for (const pattern of [/\.from\(/g, /\.rpc\(/g, /loadLedgerAggregateRows\(/g]) assert.equal(count(route, pattern), count(before, pattern), String(pattern));
  assert.match(route, /averageDailySales: buildAverageDailySales\(\{ month, currentBusinessDate, rows: businessMonthRows \}\)/);
  assert.ok(!route.includes("bep-core"));
  assert.equal(count(route, /averageDailySales/g), 1);
});

for (const lang of ["ko", "vi"] as const) {
  test(lang + " BEP detail shows the VAT-excluded BEP, the effective mixed-VAT factor and the margin basis", () => {
    const html = renderToStaticMarkup(React.createElement(pageModule.exports.BepDetail, { lang, month: "2026-12",
      progress: buildMonthlyBepProgress(400_000_000), averageDaily: dashboardData().averageDailySales, reference: false }));
    for (const value of ["590.155.012 ₫", "541.183.943 ₫", "× 1,0904887694", "59,61%", "322.609.238 ₫", "20.500.000 ₫"]) assert.ok(html.includes(value), value);
    const texts = lang === "ko"
      ? ["VAT 제외 월 BEP", "VAT 포함 환산계수", "8~11월 실효 VAT 혼합 추정 · 법정 단일세율 아님", "추정 공헌이익률 (VAT 제외 매출 기준)", "POS 평균 일매출 (완료 일계 기준)"]
      : ["BEP tháng chưa gồm VAT", "Hệ số quy đổi gồm VAT", "không phải thuế suất luật định duy nhất", "trên doanh thu chưa gồm VAT", "Doanh thu POS TB/ngày (theo ngày đã chốt)"];
    for (const text of texts) assert.ok(html.includes(text), text);
    assert.ok(!/NaN|Infinity/.test(html));
  });
}
