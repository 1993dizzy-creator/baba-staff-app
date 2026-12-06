import { chooseLedgerDashboardMonth, ledgerDashboardMonthPicker } from "./helpers/ledger-dashboard-month-picker.mjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { offlineUiBase } from "./helpers/offline-ui-base.mjs";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.PLAYWRIGHT_MODULE_PATH && process.env.QA_UI_BASE_URL);
const { createServerSessionToken } = require("../lib/auth/session-token.ts");
const output = ".local/ledger-dashboard-02e-ui-final/captures";
// The viewport captures show the fixed nav. Hide it during full-page capture so it cannot cover a chart.
const fullPageStyle = 'nav[style*="position: fixed"] { visibility: hidden !important; }';

test("Ledger month picker shows a single localized date and supports touch and keyboard", {
  skip: !process.env.PLAYWRIGHT_MODULE_PATH,
}, async () => {
  const directory = "app/(protected)/admin/ledger";
  const fixture = await maintenanceFixture(`${directory}/page.tsx`, {
    "./ledger-dashboard.module.css": `module.exports=new Proxy({},{get:(_,key)=>key==='__esModule'?false:key});`,
    "@/components/ledger/DashboardDetailRow": "module.exports=()=>null;",
    "@/components/ledger/SalesReceiptDetails": "module.exports=()=>null;",
    "@/lib/common/business-time": 'exports.getBusinessDate=()=>"2026-12-04";',
  }, { css: readFileSync(`${directory}/ledger-dashboard.module.css`, "utf8") });
  try {
    const { page } = fixture;
    const client = await page.context().newCDPSession(page);
    for (const lang of ["ko", "vi"]) for (const width of [320, 1280]) {
      const mobile = width === 320;
      const ko = lang === "ko";
      const monthText = (year, month) => ko ? `${year}년 ${month}월` : `Tháng ${month}/${year}`;
      await client.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile });
      await client.send("Emulation.setTouchEmulationEnabled", { enabled: mobile });
      await page.reload();
      await page.evaluate(language => {
        window.qa.lang = language;
        window.qa.pathname = "/admin/ledger";
        window.qa.query = "month=2026-11";
        window.qa.router.push = window.qa.router.replace;
        window.fetch = window.qa.fetch;
        window.mount({});
      }, lang);
      const picker = ledgerDashboardMonthPicker(page);
      const summary = picker.locator("summary");
      const year = picker.locator('input[name="year"]');
      const month = picker.locator('select[name="month"]');
      await summary.getByText(monthText(2026, 11), { exact: true }).waitFor();
      assert.equal(await picker.getByText(monthText(2026, 11), { exact: true }).count(), 1);
      assert.equal(await picker.locator('input[type="month"]').count(), 0);
      assert.equal(await year.isVisible(), false);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (mobile) {
        const { x, y, width: w, height: h } = await summary.boundingBox();
        await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x + w / 2, y: y + h / 2 }] });
        await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await summary.press("Enter");
        await page.keyboard.press("Tab");
        assert.equal(await year.evaluate(element => element === document.activeElement), true);
      }
      await year.waitFor();
      assert.equal(await picker.getByText(monthText(2026, 11), { exact: true }).count(), 1);
      await year.fill("2024");
      await year.press("Escape");
      await year.waitFor({ state: "hidden" });
      assert.equal(await summary.evaluate(element => element === document.activeElement), true);
      await summary.press("Space");
      assert.equal(await year.inputValue(), "2026");
      await year.fill("2025");
      if (mobile) await month.selectOption("03");
      else {
        await month.press("Home");
        await month.press("ArrowDown");
        await month.press("ArrowDown");
        assert.equal(await month.inputValue(), "03");
      }
      await picker.getByRole("button", { name: ko ? "조회" : "Xem báo cáo" }).press("Enter");
      await summary.getByText(monthText(2025, 3), { exact: true }).waitFor();
      assert.equal(await summary.evaluate(element => element === document.activeElement), true);
      await page.waitForFunction(() => window.qa.requests.some(request => request.url === "/api/admin/ledger?month=2025-03&scope=dashboard"));
      const region = page.getByRole("region", { name: ko ? "조회 월" : "Tháng báo cáo", exact: true });
      await region.getByRole("button", { name: ko ? "이전 달" : "Tháng trước" }).click();
      await summary.getByText(monthText(2025, 2), { exact: true }).waitFor();
      await region.getByRole("button", { name: ko ? "다음 달" : "Tháng sau" }).click();
      await summary.getByText(monthText(2025, 3), { exact: true }).waitFor();
    }
  } finally {
    await fixture.close();
  }
});

function dashboard(month) {
  const open = month === "2026-11";
  return {
    ok: true, month, periodAvailable: true, fundsView: { mode: open ? "provisional" : "closed_snapshot" },
    summary: { income: 788_520_231, salesIncome: 788_225_520, otherIncome: 294_711, expense: 443_975_716,
      operatingProfit: 344_544_515, receivedIncome: 775_392_482, netReceipts: 775_392_482, salesReceipts: 775_099_771,
      actualCashOutflow: 511_457_289, recognizedPayroll: 0, cardFeePending: true },
    insuranceReview: open,
    cashTrend: [
      { month: "2026-08", balance: 327_538_240 },
      { month: "2026-10", balance: 314_195_186 },
    ],
    cardPending: { monthEnd: 8_520_829, outstanding: 4_625_613 },
    salesBreakdown: { pos: 770_000_000, additional: 1_225_520, reclassified: 17_000_000 },
    accounts: [
      { code: "bank", type: "bank", display_name: "BABA Bank", is_business_fund: true, balance: 389_055_940, openingBalance: 250_000_000 },
      { code: "cash", type: "cash", display_name: "BABA Cash", is_business_fund: true, balance: 100_000_000, openingBalance: 64_195_186 },
      { code: "card_clearing", type: "card_clearing", display_name: "CARD EXCLUDED", is_business_fund: true, balance: 8_520_829, openingBalance: 0 },
    ],
    categories: [{ id: 1, name: "영업수입", kind: "income", parent_id: null }],
    profitTransactions: [{ type: "income", amount: 292_711, category_id: 1 }],
    accrual: {
      expenses: [
        { id: 1, name: "식자재", amount: 245_000_000, details: [{ id: 5, name: "식자재 매입", amount: 245_000_000 }],
          transactions: [{ id: "51", businessDate: "2026-10-24", amount: 245_000_000 }] },
        { id: 2, name: "임대료", amount: 50_000_000, details: [] },
        { id: 3, name: "기타 비용", amount: 148_975_716, details: [] },
      ],
      technical: { total: 0, items: [] }, totalExpense: 443_975_716, operatingExpense: 443_975_716, revenueAdjustments: [], nonExpense: {},
    },
    cashBasis: "movement", cashClassification: { installed: true, applied: open ? 1 : 0, invalid: 0, status: open ? "partial" : "not_required" },
    cashReport: { actualCashOutflowMovement: 511_457_289, investmentCashFlow: -89_000_000, otherFundAdjustment: -74_439,
      operatingIncomeMovement: 775_392_482, expenseBreakdown: [
        { id: 2, name: "식자재", amount: 319_369_966, details: [] },
        { id: 3, name: "인건비", amount: 178_027_323, details: [
          { id: 40, name: "전월 급여 지급", amount: 168_027_323 },
          { id: 41, name: "당월 가불 지급", amount: 10_000_000 },
        ] },
        { id: 4, name: "보험", amount: 14_060_000, details: [] },
      ] },
  };
}

test("Final dashboard charts, four KPI sheets, focus and month isolation in KO/VI at mobile and desktop", { skip: !enabled }, async t => {
  const base = offlineUiBase();
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.QA_CHROME_PATH });
  mkdirSync(output, { recursive: true });
  try {
    for (const lang of ["ko", "vi"]) for (const width of [390, 1280]) {
      const mobile = width === 390;
      const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : 900 }, locale: lang, isMobile: mobile, hasTouch: mobile, serviceWorkers: "block" });
      await context.addCookies([{ url: base, name: "baba_session", value: createServerSessionToken(1), httpOnly: true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(18_000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.clock.setFixedTime(new Date("2026-12-04T06:00:00Z"));
      await page.addInitScript(language => localStorage.setItem("baba_user", JSON.stringify({ id: 1, role: "owner", name: "QA", language })), lang);
      const requests = [];
      let releaseStale;
      const stale = new Promise(resolve => { releaseStale = resolve; });
      let markStaleStarted;
      const staleStarted = new Promise(resolve => { markStaleStarted = resolve; });
      await context.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin !== new URL(base).origin) return route.abort();
        if (!url.pathname.startsWith("/api/")) return route.continue();
        assert.equal(route.request().method(), "GET");
        const month = url.searchParams.get("month");
        let json = { ok: true, month };
        if (url.pathname.startsWith("/api/admin/ledger")) requests.push(url.pathname);
        switch (url.pathname) {
          case "/api/admin/ledger":
            if (month === "2026-09") {
              markStaleStarted();
              await stale;
              json = { ...dashboard(month), periodAvailable: false };
            } else if (month === "2026-07") {
              return route.fulfill({ status: 500, json: { ok: false } });
            } else {
              json = dashboard(month);
              if (month === "2026-08") {
                json.accounts[0].balance = -json.accounts[1].balance;
                json.accrual.expenses.unshift({ id: 9, name: "Correction", amount: -30, details: [] });
                json.summary.expense = 800_000_000;
                json.summary.cardFeePending = false;
              }
              if (month === "2026-06") {
                json = emptyDashboard(month);
              }
            }
            break;
          case "/api/admin/ledger/payroll-cost": json = { ...json, status: "predicted", amount: 191_430_626, adjustment: 191_430_626, recognizedAmount: 0 }; break;
          case "/api/admin/ledger/rent-contracts": json.residual = { month, rentRecognized: 50_000_000, newReserve: 0 }; break;
          case "/api/session": json = { authenticated: true, user: { id: 1, role: "owner", name: "QA", language: lang } }; break;
          case "/api/attendance/leave-pending-summary": json.pendingCount = 0; break;
        }
        await route.fulfill({ json }).catch(error => {
          if (month !== "2026-09") throw error;
        });
      });
      const prefix = `${output}/${lang}-${width}`;
      await page.goto(`${base}/admin/ledger?month=2026-11`, { timeout: 90_000 });
      await page.locator('[data-cash-review="partial"]').waitFor();
      const kpis = page.locator('[aria-label="KPI"]').getByRole("button");
      await kpis.nth(1).getByText("153tr110k", { exact: true }).waitFor();
      assert.equal(await kpis.count(), 4);
      await kpis.nth(1).getByText(/19,42%/).waitFor();
      await ledgerDashboardMonthPicker(page).getByText(lang === "ko" ? "2026년 11월" : "Tháng 11/2026", { exact: true }).waitFor();
      const profitWaterfall = page.locator("[data-waterfall]:visible");
      assert.deepEqual(await profitWaterfall.locator("[data-end]").evaluateAll(nodes => nodes.map(node => Number(node.dataset.end))), [788520231, 344544515, 153113889, 153113889]);
      await profitWaterfall.getByText(lang === "ko" ? "예상" : "Ước tính", { exact: true }).waitFor();
      const donut = page.locator('[data-distribution="donut"]');
      await donut.locator('[title="635.406.342 ₫"]').waitFor();
      await donut.getByText("38,6%", { exact: true }).waitFor();
      await page.locator('[data-operating-residual] [title="203.113.889 ₫"]').waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: prefix + "-profit-full.png", fullPage: true, style: fullPageStyle });
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.screenshot({ path: prefix + "-profit-lower.png" });
      await page.evaluate(() => window.scrollTo(0, 0));
      const dialog = page.getByRole("dialog");
      for (const [index, [name, amounts]] of [
        ["sales", ["770.000.000", "1.225.520", "17.000.000", "788.225.520"]],
        ["profit", ["443.975.716", "191.430.626", "153.113.889"]],
        ["funds", ["389.055.940", "100.000.000", "489.055.940"]],
        ["cash-change", ["314.195.186", "511.457.289", "263.935.193", "489.055.940"]],
      ].entries()) {
        const button = kpis.nth(index);
        if (mobile) await button.tap();
        else {
          await button.focus();
          await button.press(index % 2 ? "Space" : "Enter");
        }
        for (const amount of amounts) await dialog.getByText(`${amount} ₫`, { exact: true }).first().waitFor();
        assert.equal(await dialog.getByText("CARD EXCLUDED").count(), 0);
        if (!mobile && index === 0) {
          await page.keyboard.press("Shift+Tab");
          const closeButtons = dialog.getByRole("button", { name: lang === "ko" ? "닫기" : "Đóng" });
          assert.equal(await closeButtons.last().evaluate(element => document.activeElement === element), true);
          await page.keyboard.press("Tab");
          assert.equal(await closeButtons.first().evaluate(element => document.activeElement === element), true);
        }
        if (name === "profit" || name === "cash-change") await page.screenshot({ path: prefix + "-" + name + ".png" });
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        assert.equal(await button.evaluate(element => document.activeElement === element), true);
      }

      const cost = page.getByRole("button", { name: lang === "ko" ? /식자재.*245tr/ : /Nguyên liệu.*245tr/ });
      if (mobile) await cost.tap(); else await cost.press("Enter");
      if (mobile) await dialog.locator("summary").tap(); else await dialog.locator("summary").click();
      const source = dialog.getByRole("link", { name: /#51/ });
      assert.equal(await source.getAttribute("href"), "/admin/ledger/entries?month=2026-10&transactionId=51");
      await dialog.getByText("+245.000.000 ₫", { exact: true }).waitFor();
      await page.screenshot({ path: `${prefix}-expense-source.png` });
      await page.keyboard.press("Escape");
      assert.equal(requests.length, 3);

      const cashTab = page.getByRole("navigation", { name: lang === "ko" ? "장부 대시보드" : "Bảng điều hành sổ quỹ" }).getByRole("button").nth(1);
      await cashTab.click();
      const cashSummary = page.locator("[data-cash-overview]");
      for (const amount of ["775.392.482", "511.457.289", "263.935.193"]) await cashSummary.locator('[title="' + amount + ' ₫"]').waitFor();
      const cashWaterfall = page.locator("[data-waterfall]:visible");
      assert.deepEqual(await cashWaterfall.locator("[data-end]").evaluateAll(nodes => nodes.map(node => Number(node.dataset.end))),
        [314195186, 1089587668, 578130379, 489130379, 489055940, 489055940]);
      await page.getByText(/0 ₫$/, { exact: false }).filter({ hasText: lang === "ko" ? /잔액 대조/ : /đối chiếu số dư/i }).first().waitFor();
      await page.locator('[data-distribution="stack"]').getByText("389.055.940 ₫", { exact: true }).waitFor();
      assert.equal(await page.getByText("CARD EXCLUDED").count(), 0);
      await page.getByText("8.520.829 ₫", { exact: true }).waitFor();
      await page.getByText("4.625.613 ₫", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: prefix + "-cash-full.png", fullPage: true, style: fullPageStyle });
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const bottomClearance = await page.evaluate(() => {
        const fixedNav = Array.from(document.querySelectorAll("nav")).find(node => getComputedStyle(node).position === "fixed");
        return fixedNav ? fixedNav.getBoundingClientRect().top - document.querySelector("main section:last-child").getBoundingClientRect().bottom : null;
      });
      assert.ok(bottomClearance !== null && bottomClearance >= 0, "bottom navigation clears the last chart");
      await page.screenshot({ path: prefix + "-cash-lower.png" });
      const breakdowns = page.locator('[data-distribution="bars"]:visible');
      assert.equal(await breakdowns.count(), 2);
      for (const [index, amount] of ["775.392.482", "511.457.289"].entries()) {
        const button = breakdowns.nth(index).getByRole("button").first();
        if (mobile) await button.tap(); else await button.press("Enter");
        await dialog.getByText(amount + " ₫", { exact: true }).first().waitFor();
        if (mobile) await page.screenshot({ path: prefix + (index ? "-outflow.png" : "-income.png") });
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        assert.equal(await button.evaluate(element => document.activeElement === element), true);
      }
      assert.equal(requests.length, 3);
      await chooseLedgerDashboardMonth(page, "2026-10");
      await page.locator('[data-cash-review="not_required"]').waitFor();
      assert.equal(await cashTab.getAttribute("aria-pressed"), "true");
      await ledgerDashboardMonthPicker(page).getByText(lang === "ko" ? "2026년 10월" : "Tháng 10/2026", { exact: true }).waitFor();
      await page.getByText(lang === "ko" ? "월마감 완료" : "Đã chốt tháng", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (lang === "ko" && mobile) {
        await page.setViewportSize({ width: 320, height: 780 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await chooseLedgerDashboardMonth(page, "2026-09");
        await staleStarted;
        await chooseLedgerDashboardMonth(page, "2026-08");
        await page.locator('[data-distribution="signed"]:visible').first().waitFor();
        releaseStale();
        await page.locator('[data-distribution="signed"]:visible').getByText("-100.000.000 ₫", { exact: true }).waitFor();
        const profitTab = page.getByRole("navigation", { name: "장부 대시보드" }).getByRole("button").first();
        await profitTab.click();
        await page.locator('[data-distribution="signed"]:visible').getByText("−0,03k", { exact: true }).waitFor();
        await page.locator('[aria-label="KPI"] [title="0 ₫"]').first().waitFor();
        await ledgerDashboardMonthPicker(page).getByText("2026년 8월", { exact: true }).waitFor();
        await chooseLedgerDashboardMonth(page, "2026-07");
        await page.getByRole("alert").waitFor();
        await chooseLedgerDashboardMonth(page, "2026-06");
        await page.getByText("조회 가능한 월 자료가 없습니다.", { exact: true }).waitFor();
        assert.equal(await page.locator('[aria-label="KPI"] strong').filter({ hasText: "—" }).count(), 4);
        t.diagnostic("320px layout, delayed previous response discarded, signed distribution, exact zero, fetch error and empty month PASS");
      }
      assert.deepEqual(errors, []);
      t.diagnostic(`${lang} ${width}px: vertical waterfalls, donut and cash distributions, account/card amounts, four KPI sheets and focus, no overflow, cash tab retained; 3 ledger requests`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});


const displayReviewOutput = ".local/ledger-dashboard-02e-ui-final-1/captures";

function emptyDashboard(month) {
  return { ...dashboard(month), periodAvailable: false, cashTrend: [] };
}

test("UI-FINAL-1 month status, signed shares and cost coverage in KO and VI", { skip: !enabled }, async t => {
  const base = offlineUiBase();
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.QA_CHROME_PATH });
  mkdirSync(displayReviewOutput, { recursive: true });
  try {
    for (const lang of ["ko", "vi"]) {
      const ko = lang === "ko";
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: lang, isMobile: true, hasTouch: true, serviceWorkers: "block" });
      await context.addCookies([{ url: base, name: "baba_session", value: createServerSessionToken(1), httpOnly: true }]);
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.clock.setFixedTime(new Date("2026-12-04T06:00:00Z"));
      const user = { id: 1, role: "owner", name: "QA", language: lang };
      await page.addInitScript(user => localStorage.setItem("baba_user", JSON.stringify(user)), user);
      await context.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin !== base) return route.abort();
        if (!url.pathname.startsWith("/api/")) return route.continue();
        assert.equal(route.request().method(), "GET");
        const month = url.searchParams.get("month");
        let json = { ok: true, month };
        switch (url.pathname) {
          case "/api/admin/ledger":
            if (month === "2026-07") return route.fulfill({ status: 500, json: { ok: false } });
            json = month === "2026-06" ? emptyDashboard(month) : dashboard(month);
            json.summary.cardFeePending = month === "2026-11";
            if (month === "2026-05") delete json.accrual;
            if (month === "2026-03") json.summary.expense += 100_000;
            if (month === "2026-08" || month === "2026-02") {
              const zero = month === "2026-02";
              const total = zero ? 0 : 100_000;
              json.cashReport.actualCashOutflowMovement = total;
              json.summary.actualCashOutflow = total;
              json.cashReport.expenseBreakdown = [
                { id: 21, name: "식자재", amount: total + 1, details: [] },
                { id: 22, name: "보험", amount: -1, details: [] },
              ];
            }
            break;
          case "/api/admin/ledger/payroll-cost":
            if (month === "2026-04") return route.fulfill({ status: 503, json: { ok: false } });
            json = month === "2026-10"
              ? { ...json, status: "finalized", amount: 0, adjustment: 0, recognizedAmount: 0 }
              : { ...json, status: "predicted", amount: 191_430_626, adjustment: 191_430_626, recognizedAmount: 0 };
            break;
          case "/api/admin/ledger/rent-contracts": json.residual = { month, rentRecognized: 50_000_000, newReserve: 0 }; break;
          case "/api/session": json = { authenticated: true, user }; break;
          case "/api/attendance/leave-pending-summary": json.pendingCount = 0; break;
        }
        await route.fulfill({ json });
      });

      await page.goto(base + "/admin/ledger?month=2026-11", { timeout: 90_000 });
      const top = page.getByRole("region", { name: ko ? "조회 월" : "Tháng báo cáo" });
      const donut = page.locator('[data-distribution="donut"]');
      const dialog = page.getByRole("dialog");
      const tabs = page.getByRole("navigation", { name: ko ? "장부 대시보드" : "Bảng điều hành sổ quỹ" }).getByRole("button");
      const screenshot = (target, name) => target.screenshot({ path: displayReviewOutput + "/" + lang + "-" + name + ".png", style: fullPageStyle });
      await top.getByText(ko ? "미마감 · 잠정" : "Chưa chốt · Tạm tính", { exact: true }).waitFor();
      await donut.locator('[title="635.406.342 ₫"]').waitFor();
      await donut.getByText(ko ? "표시 비용" : "Chi phí hiển thị", { exact: true }).waitFor();
      await donut.getByText(ko ? "미확정 카드수수료는 기존 잠정비용에서 제외" : "Chi phí tạm tính chưa gồm phí thẻ chưa xác nhận").waitFor();
      await screenshot(donut, "pending-cost");
      await page.getByRole("region", { name: "KPI" }).getByRole("button").nth(1).tap();
      for (const amount of ["635.406.342 ₫", "153.113.889 ₫"]) await dialog.getByText(amount, { exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });

      await tabs.nth(1).tap();
      await page.locator('[data-distribution="bars"]:visible').first().getByRole("button").first().tap();
      for (const value of [">99,9%", "<0,1%", "775.392.482 ₫"]) await dialog.getByText(value, { exact: true }).waitFor();
      await screenshot(dialog, "income-shares");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });

      await chooseLedgerDashboardMonth(page, "2026-08");
      await page.locator('[data-distribution="signed"]:visible').getByRole("button").first().tap();
      for (const value of [">100%", ">−0,1%", "-1 ₫"]) await dialog.getByText(value, { exact: true }).waitFor();
      if (ko) await screenshot(dialog, "signed-shares");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await chooseLedgerDashboardMonth(page, "2026-02");
      await page.locator('[data-distribution="signed"]:visible').getByRole("button").first().tap();
      assert.equal(await dialog.getByText("—", { exact: true }).count(), 2);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });

      await chooseLedgerDashboardMonth(page, "2026-10");
      await top.getByText(ko ? "월마감 완료" : "Đã chốt tháng", { exact: true }).waitFor();
      await tabs.first().tap();
      await donut.getByText(ko ? "총비용" : "Tổng chi phí", { exact: true }).waitFor();
      await donut.locator('[class*="donutCenter"] [title="443.975.716 ₫"]').waitFor();

      await chooseLedgerDashboardMonth(page, "2026-05");
      await donut.getByText(ko ? "발생비용 구성 자료 없음" : "Thiếu dữ liệu cơ cấu chi phí dồn tích").waitFor();
      await donut.getByText(ko ? "표시 비용" : "Chi phí hiển thị", { exact: true }).waitFor();
      await donut.locator('[class*="donutCenter"] [title="191.430.626 ₫"]').waitFor();

      await chooseLedgerDashboardMonth(page, "2026-04");
      await donut.getByText(ko ? "급여 산출 불가" : "Không tính được chi phí lương", { exact: true }).waitFor();
      await donut.getByText(ko ? "표시 비용" : "Chi phí hiển thị", { exact: true }).waitFor();
      await donut.locator('[class*="donutCenter"] [title="443.975.716 ₫"]').waitFor();
      if (ko) await screenshot(donut, "missing-payroll");

      await chooseLedgerDashboardMonth(page, "2026-03");
      await donut.getByText(ko ? "비용 구성 합계가 잠정비용과 다름" : "Tổng cơ cấu khác chi phí tạm tính").waitFor();

      await chooseLedgerDashboardMonth(page, "2026-12");
      await donut.getByText(ko ? "카드 정산 자료 조회 불가" : "Không tải được dữ liệu đối soát thẻ").waitFor();
      await donut.getByText(ko ? "표시 비용" : "Chi phí hiển thị", { exact: true }).waitFor();

      await chooseLedgerDashboardMonth(page, "2026-07");
      const loadError = page.getByRole("alert").filter({ hasText: ko ? "월간 경영 리포트를 불러오지 못했습니다." : "Không thể tải báo cáo quản trị tháng." });
      await loadError.waitFor();
      const closeStatus = ko ? /월마감 완료|미마감 · 잠정/ : /Đã chốt tháng|Chưa chốt · Tạm tính/;
      assert.equal(await top.getByText(closeStatus).count(), 0);
      await chooseLedgerDashboardMonth(page, "2026-06");
      await top.getByText(ko ? "조회 가능한 월 자료가 없습니다." : "Chưa có dữ liệu cho tháng đã chọn.", { exact: true }).waitFor();
      assert.equal(await top.getByText(closeStatus).count(), 0);
      assert.equal(await loadError.count(), 0);
      assert.equal(await page.locator('[aria-label="KPI"] strong').filter({ hasText: "—" }).count(), 4);
      await screenshot(top, "empty-month");
      assert.deepEqual(errors, []);
      t.diagnostic(lang + " PASS: open/closed/empty/error states; tiny, near 100%, signed and zero-denominator shares; pending, missing and confirmed costs; November totals");
      await context.close();
    }
  } finally {
    await browser.close();
  }
});


test("UI-FINAL-2 compact amounts, close readiness and stable expense colors", { skip: !enabled }, async t => {
  const base = offlineUiBase();
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.QA_CHROME_PATH });
  const captures = ".local/ledger-dashboard-02e-ui-final-2/captures";
  mkdirSync(captures, { recursive: true });
  try {
    for (const lang of ["ko", "vi"]) for (const width of [390, 1280]) {
      const mobile = width === 390;
      const ko = lang === "ko";
      const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : 900 }, locale: lang, isMobile: mobile, hasTouch: mobile, serviceWorkers: "block" });
      await context.addCookies([{ url: base, name: "baba_session", value: createServerSessionToken(1), httpOnly: true }]);
      const page = await context.newPage();
      const errors = [];
      const requests = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.clock.setFixedTime(new Date("2026-12-04T06:00:00Z"));
      const user = { id: 1, role: "owner", name: "QA", language: lang };
      await page.addInitScript(user => localStorage.setItem("baba_user", JSON.stringify(user)), user);
      await context.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin !== base) return route.abort();
        if (!url.pathname.startsWith("/api/")) return route.continue();
        assert.equal(route.request().method(), "GET");
        const month = url.searchParams.get("month");
        let json = { ok: true, month };
        if (url.pathname.startsWith("/api/admin/ledger")) requests.push(url.pathname);
        switch (url.pathname) {
          case "/api/admin/ledger": {
            if (month === "2026-07") return route.fulfill({ status: 500, json: { ok: false } });
            json = month === "2026-06" ? emptyDashboard(month) : dashboard(month);
            json.summary.cardFeePending = month === "2026-11";
            if (month === "2026-10") {
              json.accrual.expenses[0].amount = 100_000_000;
              json.accrual.expenses[1].amount = 270_000_000;
              json.accrual.expenses[2].amount = 73_975_716;
            }
            if (month === "2026-09") json.cashClassification = { installed: false, applied: 0, invalid: 0, status: "unavailable" };
            if (month === "2026-08") json.cashClassification = { installed: true, applied: 0, invalid: 0, status: "unregistered" };
            if (month === "2026-05") {
              json.accrual.expenses[2].amount -= 20_000_000;
              json.accrual.expenses.push(
                { id: 6, name: "공과금", amount: 16_000_000, details: [] },
                { id: 7, name: "보험", amount: 3_000_000, details: [] },
                { id: 8, name: "일반관리비", amount: 1_000_000, details: [] },
              );
            }
            if (month === "2026-04") json.cardDepositDifference = { movement: 23_000, reconciliation: 22_000 };
            break;
          }
          case "/api/admin/ledger/payroll-cost":
            json = { ...json, status: "finalized", amount: 0, adjustment: 0, recognizedAmount: 0 };
            if (month === "2026-11") json = { ...json, status: "predicted", amount: 191_430_626, adjustment: 191_430_626 };
            if (month === "2026-04") json = { ...json, status: "review_required", reason: "PAYROLL_RECOGNITION_MISMATCH", amount: 100, adjustment: 100 };
            break;
          case "/api/admin/ledger/rent-contracts": json.residual = { month, rentRecognized: 50_000_000, newReserve: 0 }; break;
          case "/api/session": json = { authenticated: true, user }; break;
          case "/api/attendance/leave-pending-summary": json.pendingCount = 0; break;
        }
        await route.fulfill({ json });
      });
      await page.goto(base + "/admin/ledger?month=2026-11", { timeout: 90_000 });
      const kpis = page.getByRole("region", { name: "KPI" });
      const readiness = page.locator("details[data-cash-review]");
      const summary = readiness.locator("summary");
      const dialog = page.getByRole("dialog");
      const donut = page.locator('[data-distribution="donut"]:visible');
      const colour = (row) => row.locator('[aria-hidden="true"][style*="background"]').evaluate(marker => getComputedStyle(marker).backgroundColor);
      const photo = (name, fullPage = false) => page.screenshot({ path: captures + "/" + lang + "-" + width + "-" + name + ".png", fullPage, style: fullPage ? fullPageStyle : undefined });
      const purchase = donut.getByRole("button", { name: ko ? /식자재/ : /Nguyên liệu/ });
      const rent = donut.getByRole("button", { name: ko ? /임대료/ : /Tiền thuê/ });
      await kpis.getByText("788tr230k", { exact: true }).waitFor();
      await kpis.getByText("153tr110k", { exact: true }).waitFor();
      await kpis.getByText("+174tr860k", { exact: true }).waitFor();
      assert.ok(await kpis.locator("small").evaluateAll(units => units.every(unit =>
        Number.parseFloat(getComputedStyle(unit).fontSize) < Number.parseFloat(getComputedStyle(unit.closest("strong")).fontSize))));
      assert.equal(await kpis.locator("strong").evaluateAll(amounts => amounts.every(amount =>
        [...amount.children].every(part => part.getBoundingClientRect().right <= amount.getBoundingClientRect().right + 1))), true);
      await donut.locator('[class*="donutCenter"] [title="635.406.342 ₫"]').waitFor();
      await donut.getByText("635tr410k", { exact: true }).waitFor();
      await summary.getByText(ko ? "월마감 준비 현황" : "Chuẩn bị chốt tháng", { exact: true }).waitFor();
      assert.equal(await readiness.getAttribute("open"), null);
      await photo("profit-collapsed", true);
      if (mobile) await summary.tap(); else await summary.press("Enter");
      for (const group of ko ? ["확인 필요","확정 대기","시스템 준비 상태"] : ["Cần kiểm tra","Chờ xác nhận","Trạng thái hệ thống"])
        await readiness.getByRole("heading", { name: group, exact: true }).waitFor();
      assert.equal(await readiness.getByRole("link").getAttribute("href"), "/admin/ledger/card-settlements?month=2026-11");
      await photo("readiness-expanded");
      const payrollLink = readiness.getByRole("button", { name: ko ? /예상 급여 반영/ : /Đã tính lương dự kiến/ });
      await payrollLink.click();
      for (const value of ["635.406.342 ₫", "153.113.889 ₫", ko ? "반영된 운영비용" : "Chi phí hoạt động đã ghi nhận"])
        await dialog.getByText(value, { exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await payrollLink.evaluate(button => button === document.activeElement), true);
      await summary.click();
      assert.equal(await readiness.getAttribute("open"), null);
      const colors = [await colour(purchase), await colour(rent)];
      assert.deepEqual(colors, ["rgb(181, 59, 65)", "rgb(50, 108, 177)"]);
      const estimated = donut.getByRole("button", { name: ko ? /추가 인건비/ : /Chi phí nhân công bổ sung/ });
      assert.equal(await colour(estimated), "rgb(154, 87, 13)");
      await estimated.getByText(ko ? /예상/ : /Dự kiến/).waitFor();
      const gradient = await donut.locator('[class*="donutCenter"]').evaluate(center => getComputedStyle(center.parentElement).backgroundImage);
      for (const color of [...colors, "rgb(154, 87, 13)"]) assert.ok(gradient.includes(color));
      assert.equal(requests.length, 3);

      await page.locator('[data-operating-residual] [title="203.113.889 ₫"]').waitFor();
      const tabs = page.getByRole("navigation", { name: ko ? "장부 대시보드" : "Bảng điều hành sổ quỹ" }).getByRole("button");
      await tabs.nth(1).click();
      for (const amount of ["775.392.482 ₫", "511.457.289 ₫", "263.935.193 ₫"]) {
        await page.locator('[data-cash-overview] [title="' + amount + '"]').waitFor();
      }
      await page.getByText("−74,44k", { exact: true }).waitFor();
      await page.getByText("292,71k", { exact: true }).waitFor();
      await page.locator('[data-waterfall]:visible [title="489.055.940 ₫"]').waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await photo("cash", true);
      await tabs.first().click();

      await chooseLedgerDashboardMonth(page, "2026-10");
      await donut.getByRole("button").first().getByText(ko ? "임대료" : "Tiền thuê mặt bằng", { exact: true }).waitFor();
      await donut.getByText(ko ? "총비용" : "Tổng chi phí", { exact: true }).waitFor();
      assert.deepEqual([await colour(purchase), await colour(rent)], colors);
      assert.equal(await readiness.count(), 0);
      if (mobile && ko) {
        await chooseLedgerDashboardMonth(page, "2026-09");
        await readiness.and(page.locator('[data-cash-review="unavailable"]')).locator("summary").click();
        await readiness.getByText(/분류 기능 미설치/).waitFor();
        await chooseLedgerDashboardMonth(page, "2026-08");
        await readiness.and(page.locator('[data-cash-review="unregistered"]')).locator("summary").click();
        await readiness.getByText(/분류 미등록/).waitFor();
        await chooseLedgerDashboardMonth(page, "2026-07");
        await page.getByRole("alert").filter({ hasText: /월간 경영 리포트/ }).waitFor();
        assert.equal(await readiness.count(), 0);
        await chooseLedgerDashboardMonth(page, "2026-06");
        await page.getByText("조회 가능한 월 자료가 없습니다.", { exact: true }).waitFor();
        assert.equal(await readiness.count(), 0);
        await chooseLedgerDashboardMonth(page, "2026-05");
        const more = donut.locator("summary");
        await more.waitFor();
        assert.equal(await colour(donut.locator("li").filter({ hasText: "나머지 항목" })), "rgb(102, 114, 129)");
        assert.equal(await colour(donut.getByRole("button", { name: /공과금/ })), "rgb(24, 121, 82)");
        await more.click();
        await donut.getByRole("button", { name: /보험/ }).waitFor();
        await chooseLedgerDashboardMonth(page, "2026-04");
        await readiness.locator("summary").click();
        await readiness.getByText("인건비 검토 필요", { exact: true }).waitFor();
        assert.equal(await readiness.getByText(/예상 급여 반영/).count(), 0);
        await readiness.getByRole("button", { name: /카드 입금액과 정산 기록이 다름/ }).click();
        await dialog.getByText("23.000 ₫", { exact: true }).waitFor();
        await page.keyboard.press("Escape");
      }
      assert.deepEqual(errors, []);
      t.diagnostic(lang + " " + width + "px PASS: formatted KPI and unit size, readiness and exact detail, color order independence, November amounts");
      await context.close();
    }
  } finally {
    await browser.close();
  }
});
