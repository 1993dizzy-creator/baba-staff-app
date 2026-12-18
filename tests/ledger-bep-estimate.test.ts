// BABA-LEDGER-BEP-02: estimated BEP policy, POS-registered average daily sales and the
// tab-specific ledger dashboard KPIs (synthetic fixtures only, no DB or POS access).
// BABA-LEDGER-BEP-02-UI-FIX: the four KPI detail sheets show a short default view and keep
// every existing figure in a collapsed evidence section.
// BABA-LEDGER-BEP-02-UI-FIX-2: other income composition, profit evidence order, whole-VND POS
// display and the BEP source/calculation steps.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
type Render = (props: Record<string, unknown>) => unknown;
type PageExports = { Report: Render; BepDetail: Render; AverageDailyDetail: Render; OperatingProfitSheet: Render; text: Record<string, Record<string, string>>;
  otherIncomeDetailName: (name: string, lang: "ko" | "vi") => string };
// Test-only: the sheet state can start open so a sheet renders in static markup (no clicks in SSR).
const initialSheet: { value: string | null } = { value: null };
function loadPage(source: string) {
  const pageModule = { exports: {} as PageExports };
  const patched = source.replace("useState<Sheet | null>(null)", "useState<Sheet | null>(__initialSheet.value as Sheet | null)");
  assert.notEqual(patched, source);
  const pageCode = ts.transpileModule(patched, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exportsCode = ["Report = DashboardReport", "BepDetail = BepDetail", "text = text",
    ...(source.includes("function otherIncomeDetailName") ? ["otherIncomeDetailName = otherIncomeDetailName"] : []),
    ...(source.includes("function AverageDailyDetail") ? ["AverageDailyDetail = AverageDailyDetail"] : []), "OperatingProfitSheet = OperatingProfitSheet"];
  new Function("require", "module", "exports", "__initialSheet", pageCode + "\n" + exportsCode.map(line => "exports." + line + ";").join("\n"))((name: string) => {
    if (name === "react" || name === "react/jsx-runtime") return require(name);
    if (realModules[name]) return require(realModules[name]);
    if (name.endsWith(".css")) return { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) };
    if (name === "./DashboardCharts") return { CashComparison: stubComponent, Distribution: stubComponent, MonthlyBalances: stubComponent,
      Waterfall: stubComponent, expenseCategoryColor: () => "#000" };
    if (name === "@/components/bar/keeping/KeepingUi") return { BarSheet: ({ title, children }: { title: string; children: unknown }) =>
      React.createElement("dialog", { "data-title": title }, children) };
    if (name === "@/lib/ledger/operating-residual") return { calculateOperatingResidual: () => null };
    return { __esModule: true, default: stubComponent };
  }, pageModule, pageModule.exports, initialSheet);
  return pageModule;
}
const pageModule = loadPage(readFileSync("app/(protected)/admin/ledger/page.tsx", "utf8"));
const { buildDashboardReport, buildOtherIncomeBreakdown, otherIncomeMemoContent } = require("../lib/ledger/dashboard-report.ts");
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

type DashboardFixture = ReturnType<typeof dashboardData> & { fundsView: { mode: string }; summary: Record<string, number>; cardDepositDifference?: { movement: number; reconciliation: number } };
function renderDashboard({ lang = "ko", tab = "profit", data = dashboardData() as DashboardFixture, month = "2026-12", sheet = null, payroll = null, page = pageModule }: {
  lang?: "ko" | "vi"; tab?: "profit" | "cash"; data?: DashboardFixture; month?: string; sheet?: string | null; payroll?: Record<string, unknown> | null; page?: typeof pageModule;
} = {}) {
  const report = buildDashboardReport(data);
  const operatingResult = buildProvisionalOperatingProfit({ isCurrentMonth: month === "2026-12", summary: data.summary,
    payroll, payrollLoading: false, currentCard: null, previousCard: null });
  initialSheet.value = sheet;
  try { return renderToStaticMarkup(React.createElement(page.exports.Report, {
    copy: pageModule.exports.text[lang], lang, fundsMode: data.fundsView.mode, data, report, month, detailEmoji: () => "",
    salesReceiptExplanation: undefined, operatingResult, accrual: undefined, expandedExpenses: new Set(), onToggleExpense() {},
    activeTab: tab, setActiveTab() {} })); } finally { initialSheet.value = null; }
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
  const count = (source: string, pattern: RegExp) => (source.match(pattern) ?? []).length;
  // Fixed contract: the page keeps its two existing fetch sites (dashboard load + entries load).
  assert.equal(count(page, /fetch\(/g), 2);
  assert.match(page, /\}, \[month, previousMonth, isCurrentMonth\]\);/);
  assert.ok(!/useEffect\([^]*?\[[^\]]*activeTab[^\]]*\]\)/.test(page));
  assert.ok(!page.includes("bep-core"));
});

test("ledger API adds the aggregate from already-loaded rows: no new query, bep-core stays unconnected", () => {
  const route = readFileSync("app/api/admin/ledger/route.ts", "utf8");
  const count = (source: string, pattern: RegExp) => (source.match(pattern) ?? []).length;
  // Fixed contract (route as of BEP-02, unchanged by UI-FIX): no query was added for the average.
  for (const [pattern, expected] of [[/\.from\(/g, 37], [/\.rpc\(/g, 1], [/loadLedgerAggregateRows\(/g, 11]] as const) assert.equal(count(route, pattern), expected, String(pattern));
  assert.match(route, /averageDailySales: buildAverageDailySales\(\{ month, currentBusinessDate, rows: businessMonthRows \}\)/);
  assert.ok(!route.includes("bep-core"));
  assert.equal(count(route, /averageDailySales/g), 1);
});

for (const lang of ["ko", "vi"] as const) {
  test(lang + " BEP detail shows the VAT-excluded BEP, the effective mixed-VAT factor and the margin basis", () => {
    const html = renderToStaticMarkup(React.createElement(pageModule.exports.BepDetail, { lang, month: "2026-12",
      progress: buildMonthlyBepProgress(400_000_000), reference: false }));
    for (const value of ["590.155.012 ₫", "19.671.834 ₫", "541.183.943 ₫", "× 1,0904887694", "59,61%", "40,39%", "59,6117535%", "322.609.238 ₫", "600.000.000 ₫", "20.000.000 ₫",
      "3.001.754.410 ₫", "≈ 2.752.668.798 ₫", "50.000.000 ₫", "60.000.000 ₫"]) assert.ok(html.includes(value), value);
    const texts = lang === "ko"
      ? ["산정 출처 (2026년 8~11월 장부)", "120영업일", "법정 단일세율 아님", "추정 변동비율", "추정 공헌이익률 (100% − 변동비율)", "11월 인건비(최신)와 8~11월 평균 비용 기준", "2026년 8~11월"]
      : ["Nguồn số liệu (sổ tháng 8–11/2026)", "120 ngày", "không phải thuế suất luật định duy nhất", "Tỷ lệ biến phí ước tính", "Lương tháng 11", "Tháng 8–11/2026"];
    for (const text of texts) assert.ok(html.includes(text), text);
    // Calculation order: VAT-excluded month -> VAT-included month -> day -> management target.
    const steps = ["①", "②", "③", "④"].map(step => html.indexOf(step));
    assert.ok(steps.every((index, i) => index > 0 && (i === 0 || index > steps[i - 1])), String(steps));
    assert.ok(html.indexOf("541.183.943 ₫") < html.indexOf("590.155.012 ₫") && html.indexOf("590.155.012 ₫") < html.indexOf("19.671.834 ₫"));
    // Adoption date/version are not displayed; "formula" wording is replaced by "estimate".
    for (const text of ["2026-12-18", " v1", "산식", "theo công thức", "Ngày áp dụng", "채택일"]) assert.ok(!html.includes(text), text);
    assert.ok(!/NaN|Infinity/.test(html));
  });
}

// ---- BEP-02-UI-FIX: short default view, collapsed evidence, warnings outside it ----
// Default view = everything before the collapsed evidence section (a row's own composition is part of its row).
const defaultPart = (html: string) => { const index = html.search(/<details class="sheetDetails"/); return index < 0 ? html : html.slice(0, index); };
const detailsCount = (html: string) => (html.match(/<details/g) ?? []).length;
const openDetails = (html: string) => (html.match(/<details[^>]*\sopen=""/g) ?? []).length;
const amount = (text: string) => Number(text.replace(/[^0-9,−+-]/g, "").replace("−", "-").replace(",", "."));
const summaryRows = (html: string) => [...html.matchAll(/<div class="comparisonRow reportValueRow"><span class="comparisonName">([^<]*)<\/span><strong class="comparisonAmount[^"]*">([^<]*)<\/strong><\/div>/g)]
  .map(match => [match[1], match[2]] as const);

test("daily BEP sheet: headline and adopted basis by default, formula and monthly progress collapsed", () => {
  const html = renderToStaticMarkup(React.createElement(pageModule.exports.BepDetail, { lang: "ko", month: "2026-12",
    progress: buildMonthlyBepProgress(400_000_000), reference: false }));
  const head = defaultPart(html);
  for (const text of ["20.000.000 ₫", "VAT 포함 관리용 추정치 · 실제 소비원가 기반 정밀 BEP 아님", "600.000.000 ₫", "322.609.238 ₫", "59,61%", "2026년 8~11월"]) assert.ok(head.includes(text), text);
  // Formula, VAT conversion and the monthly achievement stay out of the default view.
  for (const text of ["590.155.012 ₫", "541.183.943 ₫", "1,0904887694", "달성률", "잔여 매출", "초과 매출"]) assert.ok(!head.includes(text), text);
  assert.equal(detailsCount(html), 2);
  assert.equal(openDetails(html), 0);
  for (const text of ["상세 계산 근거", "월간 달성률 산출 근거", "66,7%", "200.000.000 ₫", "50.000.000 ₫", "60.000.000 ₫", "2027년 VAT"]) assert.ok(html.includes(text), text);
  // The monthly BEP card opens the same sheet with its achievement basis already expanded.
  const monthly = renderToStaticMarkup(React.createElement(pageModule.exports.BepDetail, { lang: "ko", month: "2026-12",
    progress: buildMonthlyBepProgress(660_000_000), reference: false, monthlyOpen: true }));
  assert.equal(openDetails(monthly), 1);
  assert.match(monthly, /<details class="sheetDetails" open=""><summary>월간 달성률 산출 근거/);
  for (const text of ["110%", "초과 매출 (이익 아님)", "60.000.000 ₫"]) assert.ok(monthly.includes(text), text);
  assert.ok(!monthly.includes("잔여 매출"));
  const reference = renderToStaticMarkup(React.createElement(pageModule.exports.BepDetail, { lang: "ko", month: "2026-11",
    progress: buildMonthlyBepProgress(400_000_000), reference: true }));
  assert.ok(defaultPart(reference).includes("현재 채택 기준과의 참고 비교"));
  const page = renderDashboard({ sheet: "bepMonthly" });
  assert.ok(page.includes('data-title="월간 추정 BEP 달성률"'));
  assert.match(page, /open=""><summary>월간 달성률 산출 근거/);
  assert.ok(renderDashboard({ sheet: "bep" }).includes('data-title="일일 추정 BEP"'));
});

test("POS average sheet: average, basis, simple BEP comparison; never profit, never invented", () => {
  const render = (averageDaily: unknown, lang: "ko" | "vi" = "ko") => renderToStaticMarkup(React.createElement(pageModule.exports.AverageDailyDetail,
    { lang, averageDaily, fallback: pageModule.exports.text[lang].needsCheck }));
  const make = (amounts: number[]) => buildAverageDailySales({ month: "2026-12", currentBusinessDate: "2026-12-18",
    rows: amounts.map((value, index) => pos(`2026-12-${String(index + 1).padStart(2, "0")}`, value)) });
  const above = render(make([22_000_000, 19_000_000]));
  const head = defaultPart(above);
  for (const text of ["20.500.000 ₫", "완료 일계 2일 기준 · 미확인 15일 제외", "41.000.000 ₫", "2일", "20.000.000 ₫", "+2,5%", "일평균 500.000 ₫ 초과 매출 (이익 아님)"]) assert.ok(head.includes(text), text);
  assert.ok(!head.includes("이익입니다"));
  for (const text of ["집계 기준", "경과한 완료 영업일", "17일", "미확인 영업일 (분모 제외)", "15일", "03:00 ICT"]) assert.ok(above.includes(text), text);
  assert.equal(openDetails(above), 0);
  const below = render(make([18_000_000, 18_000_000]));
  for (const text of ["−10%", "일평균 2.000.000 ₫ 미달"]) assert.ok(defaultPart(below).includes(text), text);
  assert.ok(defaultPart(render(make([20_000_000]))).includes("BEP와 같음"));
  // Spec example: 24,407,707 average → +22.04% and 4,407,707 above the daily target.
  const example = render({ basis: "pos_daily_registered", sales: 414_931_020, registeredDays: 17, completedDays: 17, unregisteredDays: 0, throughDate: "2026-12-17", average: 414_931_020 / 17 });
  // Whole VND on screen (24,407,707.06 -> 24,407,707); the rate still uses the unrounded average.
  assert.match(defaultPart(example), /sheetHeadlineAmount">24\.407\.707 ₫</);
  assert.ok(!/24\.407\.707,|4\.407\.707,/.test(example));
  for (const text of ["+22,04%", "일평균 4.407.707 ₫ 초과 매출 (이익 아님)", "완료 일계 17일 기준"]) assert.ok(defaultPart(example).includes(text), text);
  assert.ok(!defaultPart(example).includes("미확인"));
  for (const [state, expected] of [[render(make([])), "완료 일계가 없어 산정할 수 없습니다 · 미확인 17일 제외"], [render(null), "계산 확인 필요"]] as const) {
    assert.ok(defaultPart(state).includes(expected), expected);
    assert.ok(!state.includes("BEP 대비"));
    assert.ok(!/NaN|Infinity/.test(state));
    assert.match(defaultPart(state), /sheetHeadlineAmount">—</);
  }
  // A confirmed zero aggregate (no completed close yet) is shown as such; only an unavailable aggregate is "—".
  const zero = render(make([]));
  const zeroRows = summaryRows(defaultPart(zero));
  assert.deepEqual(zeroRows.slice(0, 2), [["POS 누적 매출", "0 ₫"], ["영업일수", "0일"]]);
  for (const text of ["POS 일계 매출 합계", "0 ₫", "경과한 완료 영업일", "17일", "미확인 영업일 (분모 제외)"]) assert.ok(zero.includes(text), text);
  const missing = render(null);
  assert.deepEqual(summaryRows(defaultPart(missing)).slice(0, 2), [["POS 누적 매출", "—"], ["영업일수", "—"]]);
  assert.ok(!/>0 ₫<|>0일</.test(missing));
  assert.ok(defaultPart(render(make([]), "vi")).includes("Chưa có ngày đã chốt nên không tính được · Loại 17 ngày chưa xác nhận"));
  const vi = render(make([22_000_000, 19_000_000]), "vi");
  for (const text of ["Theo 2 ngày đã chốt · Loại 15 ngày chưa xác nhận", "So với BEP", "(không phải lợi nhuận)", "Cơ sở tổng hợp"]) assert.ok(vi.includes(text), text);
  // Opened from its own KPI card, separate from the BEP sheet.
  const page = renderDashboard({ sheet: "average" });
  assert.ok(page.includes('data-title="POS 평균 일매출"'));
  assert.ok(!page.includes("상세 계산 근거"));
});

const payrollPredicted = { month: "2026-12", status: "predicted", amount: 120_000_000, recognizedAmount: 0, adjustment: 120_000_000, batchStatus: null };
test("management profit sheet: sales + other income − total cost = profit by default, every existing line kept collapsed", () => {
  const data = dashboardData() as DashboardFixture;
  for (const [payroll, profitText] of [[payrollPredicted, "40.000.000 ₫"], [{ ...payrollPredicted, amount: 300_000_000, adjustment: 300_000_000 }, "−140.000.000 ₫"],
    [{ ...payrollPredicted, amount: 160_000_000, adjustment: 160_000_000 }, "0 ₫"]] as const) {
    const html = renderDashboard({ sheet: "profit", data, payroll });
    const head = defaultPart(html.slice(html.indexOf('data-title="관리용 손익')));
    const rows = summaryRows(head);
    assert.deepEqual(rows.map(row => row[0]), ["판매매출", "총비용"]);
    // Other income is a collapsed summary row between sales and total cost.
    const otherRow = head.match(/<details class="sheetRowDetails"><summary><span class="comparisonName">기타수입<\/span><strong class="comparisonAmount">([^<]*)</);
    assert.ok(otherRow && head.indexOf("판매매출") < head.indexOf("sheetRowDetails") && head.indexOf("sheetRowDetails") < head.indexOf("총비용"));
    const [sales, cost] = rows.map(row => amount(row[1]));
    const other = amount(otherRow![1]);
    assert.equal(sales + other + cost, amount(profitText), profitText);
    assert.match(head, new RegExp(`sheetHeadlineAmount">${profitText}<`));
    assert.ok(head.includes("인건비 예상분 반영"));
    // Every existing evidence line stays one tap away (fixed labels and the profit contract's own values).
    const copy = pageModule.exports.text.ko as Record<string, string>;
    const result = buildProvisionalOperatingProfit({ isCurrentMonth: true, summary: data.summary, payroll, payrollLoading: false, currentCard: null, previousCard: null });
    const evidence = html.slice(html.indexOf("상세 산출 근거"));
    for (const text of [copy.managementNote, copy.accrualSales, copy.otherIncome, copy.ledgerExpense, copy.currentSalesProfit, copy.currentLedgerProfit,
      copy.payrollCompanyTotal, copy.payrollRecognized, "+ 예상 인건비 (미확정)", "+ " + copy.cardFeeEstimate, copy.provisionalExpense, "추가 반영 비용 합계"]) assert.ok(evidence.includes(text), text);
    for (const value of [result.recognizedRevenue - result.otherIncome, result.otherIncome, result.bookedExpense, result.salesLedgerProfit, result.ledgerProfit,
      result.payroll.amount, result.payroll.recognizedAmount, result.payrollAdjustment, result.provisionalExpense]) {
      assert.ok(evidence.includes(new Intl.NumberFormat("vi-VN").format(value) + " ₫"), String(value));
    }
    // Order: current ledger -> added costs -> final management profit (verification nested and closed).
    const order = ["① 현재 장부 기준", "② 추가 반영 비용", "③ 최종 관리용 손익", "검산 근거"].map(text => evidence.indexOf(text));
    assert.ok(order.every((index, i) => index > 0 && (i === 0 || index > order[i - 1])), String(order));
    const final = evidence.slice(order[2], order[3]);
    const finalValues = [...final.matchAll(/<strong class="comparisonAmount[^"]*">([^<]*)</g)].map(match => amount(match[1]));
    assert.equal(finalValues.length, 3);
    assert.equal(finalValues[0] - finalValues[1], finalValues[2]);
    assert.equal(finalValues[2], result.operatingProfit);
    assert.equal(finalValues[1], result.payrollAdjustment + (result.estimatedCardFee ?? 0));
    assert.equal(openDetails(html), 0);
  }
  const unavailable = renderDashboard({ sheet: "profit", data });
  const head = defaultPart(unavailable.slice(unavailable.indexOf('data-title="관리용 손익')));
  assert.match(head, /sheetHeadlineAmount">계산 확인 필요<\/strong><\/div>/);
  assert.ok(head.includes("급여 산출 불가"));
  const mismatch = renderDashboard({ sheet: "profit", data, payroll: { ...payrollPredicted, status: "review_required", reason: "PAYROLL_RECOGNITION_MISMATCH", reviewCount: 2 } });
  assert.ok(defaultPart(mismatch.slice(mismatch.indexOf('data-title="관리용 손익'))).includes('class="sheetWarning"'));
});

const incomeCategories = [{ id: 10, name: "영업외수입", kind: "income", parent_id: null }, { id: 11, name: "예금이자", kind: "income", parent_id: 10 }];
const incomeRow = (id: number, value: number, category: number | null, sign = 1) => ({ id, type: "income", amount: value, economic_effect_sign: sign, category_id: category });
const incomeDetail = (id: number, memo: string) => ({ id, type: "income", amount: 0, memo, category: null, recognition_month: "2026-12-01" });
test("other income composition: signed recognition rows minus the sales reclassification equal the P&L other income", () => {
  const breakdown = buildOtherIncomeBreakdown({ categories: incomeCategories, month: "2026-12", reclassifiedToSales: 2_000_000, total: 7_000_000,
    rows: [incomeRow(1, 5_000_000, 11), incomeRow(2, 3_000_000, 10), incomeRow(3, 1_000_000, 10, -1), incomeRow(4, 2_000_000, null),
      { id: 5, type: "sales", amount: 9_000_000, economic_effect_sign: 1, category_id: 10 }],
    detailRows: [incomeDetail(1, "12월 예금이자"), incomeDetail(2, "폐유 판매"), incomeDetail(3, "폐유 판매 정정")] });
  assert.equal(breakdown.originalTotal, 9_000_000);
  assert.equal(breakdown.reclassifiedToSales, 2_000_000);
  assert.equal(breakdown.difference, 0);
  assert.equal(breakdown.rowsWithoutDetail, 1);
  assert.equal(breakdown.rows.reduce((sum: number, row: { amount: number }) => sum + row.amount, 0), breakdown.originalTotal);
  const group = breakdown.rows.find((row: { id: number }) => row.id === 10);
  assert.equal(group.amount, 7_000_000);
  // A correction keeps its economic sign; the child category stays visible on the detail.
  assert.deepEqual(group.details.map((row: { name: string; amount: number }) => [row.name, row.amount]),
    [["예금이자 · 12월 예금이자", 5_000_000], ["폐유 판매", 3_000_000], ["폐유 판매 정정", -1_000_000]]);
  // A row without a loaded memo is listed by its transaction number; nothing is made up.
  const uncategorized = breakdown.rows.find((row: { id: number }) => row.id === -2);
  assert.deepEqual([uncategorized.amount, uncategorized.details.map((row: { name: string; amount: number }) => [row.name, row.amount])], [2_000_000, [["적요 미확인 #4", 2_000_000]]]);
  // Rows that do not explain the P&L figure are reported as a difference, never filled in.
  const gap = buildOtherIncomeBreakdown({ categories: incomeCategories, month: "2026-12", reclassifiedToSales: 0, total: 10_000_000, rows: [incomeRow(1, 9_000_000, 10)], detailRows: [] });
  assert.deepEqual([gap.difference, gap.rowsWithoutDetail], [1_000_000, 1]);
  const none = buildOtherIncomeBreakdown({ categories: incomeCategories, month: "2026-12", reclassifiedToSales: 0, total: 0, rows: [], detailRows: [] });
  assert.deepEqual([none.originalTotal, none.difference, none.rows.length], [0, 0, 0]);
});

test("profit sheet other income row: collapsed composition, reclassification, zero, gap and load-failure states", () => {
  const withBreakdown = (breakdown: unknown, summary: Record<string, number> = {}) => {
    const data = dashboardData({ summary: { ...dashboardData().summary, ...summary }, otherIncomeBreakdown: breakdown }) as DashboardFixture;
    const html = renderDashboard({ sheet: "profit", data, payroll: payrollPredicted });
    return html.slice(html.indexOf('data-title="관리용 손익'));
  };
  const breakdown = buildOtherIncomeBreakdown({ categories: incomeCategories, month: "2026-12", reclassifiedToSales: 2_000_000, total: 10_000_000,
    rows: [incomeRow(1, 9_000_000, 11), incomeRow(2, 3_000_000, 10)], detailRows: [incomeDetail(1, "12월 예금이자"), incomeDetail(2, "폐유 판매")] });
  const sheet = withBreakdown(breakdown);
  const row = sheet.slice(sheet.indexOf('<details class="sheetRowDetails">'), sheet.indexOf("</details>", sheet.indexOf('<details class="sheetRowDetails">')));
  assert.ok(!/<details class="sheetRowDetails" open/.test(sheet));
  for (const text of ["기타수입 구성", "12.000.000 ₫", "영업외수입", "− 매출로 재분류", "2.000.000 ₫", "손익 반영 기타수입", "10.000.000 ₫"]) assert.ok(row.includes(text), text);
  assert.ok(!defaultPart(sheet).includes("차이"));
  // Not the cash receipt composition.
  assert.ok(!row.includes(">" + pageModule.exports.text.ko.incomeComposition + "<"));
  const zero = withBreakdown(buildOtherIncomeBreakdown({ categories: incomeCategories, month: "2026-12", reclassifiedToSales: 0, total: 0, rows: [], detailRows: [] }), { otherIncome: 0, income: 400_000_000 });
  assert.ok(zero.includes("이번 달 기타수입 거래가 없습니다."));
  const failed = withBreakdown(undefined);
  assert.ok(failed.includes("기타수입 구성 자료를 불러오지 못했습니다. 합계만 확인할 수 있습니다."));
  assert.ok(!failed.includes("이번 달 기타수입 거래가 없습니다."));
  const gap = withBreakdown(buildOtherIncomeBreakdown({ categories: incomeCategories, month: "2026-12", reclassifiedToSales: 0, total: 10_000_000, rows: [incomeRow(1, 9_000_000, 10)], detailRows: [] }));
  assert.ok(defaultPart(gap).includes("기타수입 구성 합계와 손익 반영액 차이 +1.000.000 ₫"));
  assert.ok(gap.includes("1건은 이번 달 원본 행에서 적요를 찾지 못해 거래번호로만 표시합니다."));
  const vi = renderDashboard({ sheet: "profit", lang: "vi", payroll: payrollPredicted, data: dashboardData({ otherIncomeBreakdown: breakdown }) as DashboardFixture });
  for (const text of ["Cơ cấu thu nhập khác", "Phân loại lại thành doanh thu", "① Theo sổ hiện tại", "Chi phí lương dự kiến (chưa chốt)"]) assert.ok(vi.includes(text), text);
});

test("other income memo gaps: missing, null, empty or blank memos all show the transaction no. in KO and VI", () => {
  const breakdown = buildOtherIncomeBreakdown({ categories: incomeCategories, month: "2026-12", reclassifiedToSales: 0, total: 10_000_000,
    rows: [incomeRow(21, 1_000_000, 11), incomeRow(22, 2_000_000, 11), incomeRow(23, 3_000_000, 10), incomeRow(24, 4_000_000, 10)],
    detailRows: [{ ...incomeDetail(21, ""), memo: null }, incomeDetail(22, ""), incomeDetail(23, "   ")] });
  assert.equal(breakdown.rowsWithoutDetail, 4);
  assert.equal(breakdown.difference, 0);
  const names = breakdown.rows[0].details.map((row: { name: string }) => row.name).sort();
  // Child-category rows keep the category name in front of the marker.
  assert.deepEqual(names, ["예금이자 · 적요 미확인 #21", "예금이자 · 적요 미확인 #22", "적요 미확인 #23", "적요 미확인 #24"]);
  // Detail rows render only after a category is opened; the shown names come from this mapping.
  const name = pageModule.exports.otherIncomeDetailName;
  assert.deepEqual(names.map((value: string) => name(value, "ko")), names);
  assert.deepEqual(names.map((value: string) => name(value, "vi")),
    ["예금이자 · Chưa có diễn giải #21", "예금이자 · Chưa có diễn giải #22", "Chưa có diễn giải #23", "Chưa có diễn giải #24"]);
  assert.equal(name("폐유 판매", "vi"), "폐유 판매");
  const render = (lang: "ko" | "vi") => renderDashboard({ sheet: "profit", lang, payroll: payrollPredicted,
    data: dashboardData({ otherIncomeBreakdown: breakdown }) as DashboardFixture });
  const ko = render("ko");
  assert.ok(ko.includes("4건은 이번 달 원본 행에서 적요를 찾지 못해 거래번호로만 표시합니다."));
  assert.ok(render("vi").includes("4 giao dịch không tìm thấy diễn giải"));
  // No reclassification: plain title.
  assert.ok(ko.includes(">기타수입 구성<") && !ko.includes("매출 재분류 전"));
});

test("other income composition title says 'before reclassification' when a sales reclassification is subtracted", () => {
  const breakdown = buildOtherIncomeBreakdown({ categories: incomeCategories, month: "2026-12", reclassifiedToSales: 2_000_000, total: 10_000_000,
    rows: [incomeRow(1, 12_000_000, 10)], detailRows: [incomeDetail(1, "단체 대관")] });
  for (const [lang, title] of [["ko", "기타수입 구성 (매출 재분류 전)"], ["vi", "Cơ cấu thu nhập khác (trước phân loại lại thành doanh thu)"]] as const) {
    const html = renderDashboard({ sheet: "profit", lang, payroll: payrollPredicted, data: dashboardData({ otherIncomeBreakdown: breakdown }) as DashboardFixture });
    const card = html.slice(html.indexOf(">" + title + "<"));
    assert.ok(card.length < html.length, title);
    // Composition total (before) vs the P&L figure (after) stay distinct.
    assert.ok(card.indexOf("12.000.000 ₫") < card.indexOf("10.000.000 ₫"));
  }
});

// Synthetic memos in the ledger's real formats (approval prefix, sheet cell, bookkeeping notes).
const memoCases: Array<[string, string | null]> = [
  ["Owner 승인 · GPT 12월!J21 단체 대관 이용대금 카드결제 · 시트 100 - POS #1 50 = 50 VND · 카드 정산대기 · 입금 미배분 · 시각 미상 정오 기장", "단체 대관 이용대금 카드결제"],
  ["Owner 기존 시트 정본·명확한 수입 반영 승인 · 12월!G33 ruou pha che · 실제 현금 수입 180000 VND · POS 일계/원영수증 합산과 중복 없음 · 정오 기장", "ruou pha che"],
  ["Owner 승인 · GPT 12월 시트 행 146 · 12:00 ICT 기장 hoan 1% khi lap may pos", "hoan 1% khi lap may pos"],
  ["2026-10-17 BABA Sheet 10월 246행 tien lai gui 예금이자 72,016 법인계좌", "tien lai gui 예금이자 72,016 법인계좌"],
  ["11/27 영업분 14번 테이블 별도 현금 추가금 · 11월 장부 G456", "11/27 영업분 14번 테이블 별도 현금 추가금"],
  ["Lãi tiền gửi", "Lãi tiền gửi"],
  // Nothing but approval/bookkeeping text and a bare number: no content is invented.
  ["Owner 기존 시트 정본·명확한 수입 반영 승인 · 12월!G16 14 · 실제 현금 수입 606000 VND · 정오 기장", null],
  ["", null],
];
test("other income memo content: real transaction text is preferred over approval/bookkeeping notes, never invented", () => {
  for (const [memo, expected] of memoCases) {
    const content = otherIncomeMemoContent(memo);
    assert.equal(content, expected, memo);
    // Selection only: the shown text is always a piece of the original memo.
    if (content !== null) assert.ok(memo.includes(content), memo);
  }
  const breakdown = buildOtherIncomeBreakdown({ categories: incomeCategories, month: "2026-12", reclassifiedToSales: 0, total: 10_000_000,
    rows: [incomeRow(31, 1_000_000, 11), incomeRow(32, 2_000_000, 10), incomeRow(33, 3_000_000, 10), incomeRow(34, 4_000_000, 10)],
    detailRows: [incomeDetail(31, memoCases[1][0]), incomeDetail(32, memoCases[0][0]), incomeDetail(33, memoCases[6][0]), incomeDetail(34, "Lãi tiền gửi")] });
  const details = new Map(breakdown.rows[0].details.map((row: { id: number }) => [row.id, row]));
  // Child category name stays in front; the original memo is attached when only part of it is shown.
  assert.deepEqual(details.get(31), { id: 31, name: "예금이자 · ruou pha che", amount: 1_000_000, memo: memoCases[1][0] });
  assert.deepEqual(details.get(32), { id: 32, name: "단체 대관 이용대금 카드결제", amount: 2_000_000, memo: memoCases[0][0] });
  // No clear content: the whole original memo is the shown text (no separate memo needed).
  assert.deepEqual(details.get(33), { id: 33, name: memoCases[6][0], amount: 3_000_000 });
  // Plain memo: shown as is.
  assert.deepEqual(details.get(34), { id: 34, name: "Lãi tiền gửi", amount: 4_000_000 });
  // Amounts, totals and the missing-memo count are unchanged by the display text.
  assert.deepEqual([breakdown.originalTotal, breakdown.difference, breakdown.rowsWithoutDetail], [10_000_000, 0, 0]);
  // The cash receipt composition (fund flow) keeps its existing names and carries no memo field.
  const cash = buildDashboardReport(dashboardData({ categories: incomeCategories,
    profitTransactions: [{ type: "income", amount: 2_000_000, category_id: 10 }],
    transactions: [{ id: 32, type: "income", amount: 2_000_000, recognition_month: "2026-12-01", memo: memoCases[0][0], category: { id: 10 } }] }));
  const cashDetails = cash.income.flatMap((row: { details: object[] }) => row.details);
  assert.ok(cashDetails.every((row: object) => !("memo" in row)));
  assert.ok(cashDetails.some((row: { name: string }) => row.name === "Owner 승인"), JSON.stringify(cashDetails));
});

test("payroll lines separate estimated from finalized-but-unbooked payroll and never show 0 for unknown values", () => {
  const evidenceOf = (payroll: Record<string, unknown> | null) => { const html = renderDashboard({ sheet: "profit", payroll }); return html.slice(html.indexOf("상세 산출 근거")); };
  assert.ok(evidenceOf(payrollPredicted).includes("+ 예상 인건비 (미확정)"));
  const finalized = evidenceOf({ ...payrollPredicted, status: "finalized", batchStatus: "completed", recognizedAmount: 100_000_000, adjustment: 20_000_000 });
  assert.ok(finalized.includes("+ 확정 인건비 미반영분"));
  assert.ok(!finalized.includes("예상 인건비 (미확정)"));
  assert.ok(evidenceOf({ ...payrollPredicted, status: "review_required", batchStatus: "completed", reason: "PAYROLL_RECOGNITION_MISMATCH" }).includes("확정 인건비 미반영분 · 검토 필요"));
  const unavailable = evidenceOf(null);
  const section = unavailable.slice(unavailable.indexOf("② 추가 반영 비용"), unavailable.indexOf("검산 근거"));
  assert.ok(!/>0 ₫</.test(section), section);
  assert.ok(section.includes(pageModule.exports.text.ko.estimateUnavailable));
  assert.ok(section.includes("계산 확인 필요"));
});

test("fund change sheet: default movement rows always add up to the actual change; gaps warn outside the details", () => {
  const base = dashboardData() as DashboardFixture;
  const variants: DashboardFixture[] = [
    base,
    dashboardData({ cashReport: { ...base.cashReport, investmentCashFlow: -157_000_000, otherFundAdjustment: 29_670 } }) as DashboardFixture,
    dashboardData({ cashBasis: "legacy", summary: { ...base.summary, netReceipts: undefined },
      cashReport: { ...base.cashReport, reclassifiedFundMovements: { incoming: 12_000_000, outgoing: 2_000_000 }, operatingIncomeMovement: 380_000_000 },
      cardDepositDifference: { movement: 50_000_000, reconciliation: 49_500_000 } }) as DashboardFixture,
    // Legacy month whose fund-movement net differs from the KPI difference (395M − 300M vs 380M − 310M).
    dashboardData({ cashBasis: "legacy", cashReport: { ...base.cashReport, operatingIncomeMovement: 380_000_000, actualCashOutflowMovement: 310_000_000 } }) as DashboardFixture,
    dashboardData({ accounts: [{ ...base.accounts[0], balance: 420_000_000 }], summary: { ...base.summary, receivedIncome: 300_000_000, netReceipts: 300_000_000 },
      cashReport: { ...base.cashReport, operatingIncomeMovement: 300_000_000 } }) as DashboardFixture,
  ];
  const netCases = new Set<boolean>();
  for (const data of variants) for (const lang of ["ko", "vi"] as const) {
    const html = renderDashboard({ sheet: "cash", data, lang, tab: "cash" });
    const sheet = html.slice(html.indexOf('data-title="' + pageModule.exports.text[lang].cashFlow));
    assert.ok(sheet.length < html.length);
    const head = defaultPart(sheet);
    const report = buildDashboardReport(data);
    const change = report.cashFlow.closingBalance - report.cashFlow.openingBalance;
    const rows = summaryRows(head);
    assert.equal(rows.length, report.cashFlow.reclassifiedMovements ? 7 : 6);
    const [opening, closing, ...movements] = rows.map(row => amount(row[1]));
    assert.equal(opening, report.cashFlow.openingBalance);
    assert.equal(closing, report.cashFlow.closingBalance);
    assert.equal(movements.reduce((sum, value) => sum + value, 0), change, JSON.stringify(rows));
    assert.ok(head.includes((change > 0 ? "+" : change < 0 ? "−" : "") + new Intl.NumberFormat("vi-VN").format(Math.abs(change))), String(change));
    assert.equal(rows.some(row => row[0] === (lang === "ko" ? "매출 재분류 자금" : "Dòng tiền phân loại lại")), Boolean(report.cashFlow.reclassifiedMovements));
    const mismatch = Math.abs(report.cashFlow.reconciliationDifference) >= 0.0005;
    assert.equal(head.includes(pageModule.exports.text[lang].reconciliationWarning), mismatch);
    if (data.cardDepositDifference) assert.ok(head.includes(lang === "ko" ? "카드 입금 차이 확인 필요 +500.000 ₫" : "Cần kiểm tra chênh lệch tiền thẻ +500.000 ₫"));
    assert.ok(head.includes(lang === "ko" ? "영업손익이 아닙니다" : "không phải lợi nhuận kinh doanh"));
    assert.equal(openDetails(sheet), 0);
    // Fund-movement net vs the actual income/expense KPI difference: both kept, the basis is named when they differ.
    const fundNet = report.cashFlow.receivedIncome - report.cashFlow.actualCashOutflow;
    const differs = fundNet !== report.kpis.cashDifference;
    netCases.add(differs);
    assert.equal(rows[2][0], differs ? (lang === "ko" ? "수입·지출 차액 (자금 변동 기준)" : "Chênh lệch thu chi (theo biến động quỹ)") : (lang === "ko" ? "수입·지출 차액" : "Chênh lệch thu chi"));
    const kpiNet = (report.kpis.cashDifference > 0 ? "+" : report.kpis.cashDifference < 0 ? "−" : "") + new Intl.NumberFormat("vi-VN").format(Math.abs(report.kpis.cashDifference)) + " ₫";
    assert.equal(head.includes(lang === "ko" ? "실제 수입·지출 KPI 기준 차액 " + kpiNet : "theo KPI thực thu và thực chi " + kpiNet), differs);
    // Existing evidence stays inside the details (fixed labels, report values).
    const copy = pageModule.exports.text[lang] as Record<string, string>;
    const evidence = sheet.slice(sheet.indexOf("<details"));
    const money = (value: number) => new Intl.NumberFormat("vi-VN").format(value) + " ₫";
    for (const text of [copy.openingBalance, copy.receivedIncome, copy.cashExpense, copy.investment, copy.otherAdjustment, copy.balance,
      lang === "ko" ? "수입·지출 차액" : "Chênh lệch thực thu và thực chi", copy.incomeComposition, copy.expenseComposition,
      money(report.cashFlow.openingBalance), money(Math.abs(report.cashFlow.receivedIncome)), money(Math.abs(report.cashFlow.actualCashOutflow)),
      money(report.kpis.cashDifference), money(report.cashFlow.closingBalance)]) assert.ok(evidence.includes(text), text);
    assert.ok(evidence.includes(mismatch ? copy.reconciliationWarning : copy.cashFlowMatched));
    if (report.cashFlow.reclassifiedMovements) for (const text of [copy.reclassifiedIncoming, copy.reclassifiedOutgoing]) assert.ok(evidence.includes(text), text);
    if (data.cardDepositDifference) for (const value of [data.cardDepositDifference.movement, data.cardDepositDifference.reconciliation]) assert.ok(evidence.includes(money(value)), String(value));
  }
  assert.deepEqual([...netCases].sort(), [false, true]);
  const noFunds = renderDashboard({ sheet: "cash", tab: "cash", data: dashboardData({ accounts: [] }) as DashboardFixture });
  assert.ok(noFunds.includes("보유금 자료를 확인할 수 없습니다."));
  assert.ok(!/NaN|Infinity/.test(noFunds));
});

test("income, outflow, sales and funds sheets keep their original single-card layout", () => {
  const data = dashboardData({ categories: [{ id: 1, name: "영업수입", kind: "income", parent_id: null }],
    profitTransactions: [{ type: "income", amount: 10_000_000, category_id: 1 }],
    cashReport: { ...dashboardData().cashReport, expenseBreakdown: [{ id: 2, name: "식자재", amount: 300_000_000, details: [{ id: 3, name: "식자재 매입", amount: 300_000_000 }] }] } }) as DashboardFixture;
  for (const lang of ["ko", "vi"] as const) {
    const copy = pageModule.exports.text[lang] as Record<string, string>;
    const dialog = (sheet: string) => { const html = renderDashboard({ sheet, data, lang, tab: "cash" }); return html.slice(html.indexOf("<dialog"), html.indexOf("</dialog>")); };
    const expected: Record<string, [string, string[], string[]]> = {
      income: [copy.incomeComposition, [copy.incomeComposition, "10.000.000 ₫"], [copy.expenseComposition, copy.openingBalance]],
      outflow: [copy.expenseComposition, [copy.expenseComposition, "300.000.000 ₫", "breakdownName", ...(lang === "ko" ? ["식자재"] : [])], [copy.incomeComposition, copy.openingBalance]],
      sales: [lang === "ko" ? "판매매출" : "Doanh thu bán hàng", ["400.000.000 ₫"], []],
      funds: [copy.balance, ["500.000.000 ₫"], []],
    };
    for (const [sheet, [title, present, absent]] of Object.entries(expected)) {
      const html = dialog(sheet);
      assert.ok(html.startsWith('<dialog data-title="' + title + '"'), sheet + " " + lang);
      // The UI-FIX structure (headline, collapsed details) is not applied to these sheets.
      assert.ok(!/<details|sheetHeadline|sheetRows/.test(html), sheet);
      for (const text of present) assert.ok(html.includes(text), sheet + " " + text);
      for (const text of absent) assert.ok(!html.includes(text), sheet + " " + text);
    }
  }
});
