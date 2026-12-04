import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { offlineUiBase } from "./helpers/offline-ui-base.mjs";

const enabled = Boolean(process.env.PLAYWRIGHT_MODULE_PATH && process.env.QA_UI_BASE_URL);
const { createServerSessionToken } = createRequire(import.meta.url)("../lib/auth/session-token.ts");
const output = ".local/ledger-dashboard-01/browser";
const november = "2026-11";
const october = "2026-10";
const summary = {
  income: 788_520_231, salesIncome: 788_225_520, otherIncome: 294_711, expense: 443_975_716,
  operatingProfit: 344_544_515, receivedIncome: 779_999_402, actualCashOutflow: 509_554_527,
  recognizedPayroll: 0, cardAttributionAdjustment: 0, cardFeePending: true,
};
const payroll = { status: "review_required", amount: 191_430_626, adjustment: 191_430_626, recognizedAmount: 0, reviewCount: 1 };
const snapshot = { revision: 1, snapshotOperatingProfit: 318_354_019, revenueChange: 0, expenseChange: 192_116_811, ledgerChange: -192_116_811,
  cardAttribution: 0, otherIncome: 72_016, dashboardOperatingProfit: 126_309_224, drift: true };

function dashboard(month) {
  const report = month === november ? summary : { ...summary, income: 788_297_536, otherIncome: 72_016, operatingProfit: 126_309_224,
    expense: 661_988_312, recognizedPayroll: 192_116_811, cardFeePending: false };
  return { summary: report, fundsView: { mode: month === november ? "provisional" : "closed_snapshot" },
    accounts: [{ code: "bank", type: "bank", is_business_fund: true, balance: 489_055_940, openingBalance: 218_611_065 }],
    profitTransactions: [], categories: [], transactions: [],
    cashReport: { expenseBreakdown: [], investmentCashFlow: 0, otherFundAdjustment: 0, operatingIncomeMovement: 779_999_402, actualCashOutflowMovement: 509_554_527 },
    accrual: month === october ? { close: snapshot, expenses: [], totalExpense: report.expense, operatingExpense: report.expense,
      technical: { items: [], total: 0 }, revenueAdjustments: [], nonExpense: {} } : null };
}

test("ledger management and card balances render in both languages and viewports and tolerate stale/failed optional reads", { skip: !enabled }, async () => {
  const base = offlineUiBase();
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE_PATH);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.QA_CHROME_PATH });
  mkdirSync(output, { recursive: true });
  try {
    for (const lang of ["ko", "vi"]) for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport, locale: lang === "ko" ? "ko-KR" : "vi-VN", isMobile: viewport.width < 500, hasTouch: viewport.width < 500, serviceWorkers: "block" });
      await context.addCookies([{ url: base, name: "baba_session", value: createServerSessionToken(1), httpOnly: true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(25_000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.clock.setFixedTime(new Date("2026-12-04T06:00:00Z"));
      await page.addInitScript(language => localStorage.setItem("baba_user", JSON.stringify({ id: 1, role: "owner", name: "QA", language })), lang);
      const requests = [];
      let holdNovember = null;
      let novemberRequested = false;
      let failPayroll = false;
      let failFee = false;
      await context.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin !== new URL(base).origin) return route.abort();
        if (!url.pathname.startsWith("/api/")) return route.continue();
        assert.equal(route.request().method(), "GET");
        const month = url.searchParams.get("month");
        requests.push([url.pathname, month]);
        let data = {};
        switch (url.pathname) {
          case "/api/admin/ledger": data = dashboard(month); break;
          case "/api/admin/ledger/payroll-cost":
            if (month === november && holdNovember) { novemberRequested = true; await holdNovember; }
            if (month === november && failPayroll) return route.fulfill({ status: 503, json: { ok: false } });
            data = month === november ? payroll : { status: "finalized", amount: 192_116_811, recognizedAmount: 192_116_811, adjustment: 0 };
            break;
          case "/api/admin/ledger/rent-contracts":
            data = { residual: { month, rentRecognized: 50_000_000, newReserve: 0 } }; break;
          case "/api/admin/ledger/card-settlements":
            data = { priorUnreconciledSales: [], reconciliations: [], summary: { monthlyCardGross: 200_000_000, monthlySettledGross: 191_479_171,
              monthlyUnreconciledGross: 8_520_829, monthlyUnallocatedGross: 4_625_613, monthlyPending: 4_625_613,
              cardPendingBalance: 37_424_413, bookedExceptionFees: 5_699_112, totalUnreconciledGross: 43_123_525, actualCardDeposits: 200_000_000 } };
            break;
          case "/api/admin/ledger/card-fees":
            if (failFee) return route.fulfill({ status: 503, json: { ok: false } });
            data = { hasCardSales: true, settlementStatus: "awaiting_confirmation", currentOutstanding: 4_625_613,
              historicalConfirmedFee: 0, estimate: { gross: 200_000_000, manualExpenseTotal: 0 }, closure: null }; break;
        }
        await route.fulfill({ json: { ok: true, month, ...data } }).catch(error => {
          if (!/aborted|canceled|already handled/i.test(error.message)) throw error;
        });
      });
      const prefix = `${output}/${lang}-${viewport.width < 500 ? "mobile" : "desktop"}`;
      const detailButton = page.getByRole("button", { name: lang === "ko" ? "상세보기 ›" : "Chi tiết ›", exact: true }).first();
      await page.goto(`${base}/admin/ledger?month=${november}`, { timeout: 90_000 });
      await page.locator('[data-operating-residual]').getByText(/203\.113\.889/).waitFor();
      await detailButton.click();
      let detail = page.getByRole("dialog");
      for (const amount of [/344\.544\.515/, /344\.249\.804/, /191\.430\.626/, /153\.113\.889/]) await detail.getByText(amount).first().waitFor();
      await detail.getByText(lang === "ko" ? /인건비 검토 필요/ : /Cần kiểm tra chi phí nhân công/).first().waitFor();
      await detail.getByText(lang === "ko" ? /미확정 · 추가 미반영/ : /chưa xác nhận · chưa tính thêm/).waitFor();
      assert.ok(await detail.locator('[class*="comparisonName"], [class*="reportPending"]').evaluateAll(labels =>
        labels.every(label => getComputedStyle(label).whiteSpace === "normal" && label.scrollWidth <= label.clientWidth)));
      await page.screenshot({ path: `${prefix}-november-profit.png`, fullPage: true });
      assert.equal(requests.filter(([endpoint]) => endpoint === "/api/admin/ledger/card-settlements").length, 0);
      await page.keyboard.press("Escape");
      await page.screenshot({ path: `${prefix}-november-dashboard.png`, fullPage: true });
      await page.locator('input[type="month"]').fill(october);
      await page.locator('[data-operating-residual]').getByText(/176\.309\.224/).waitFor();
      await detailButton.click();
      detail = page.getByRole("dialog");
      await detail.getByText(/318\.354\.019/).waitFor();
      await detail.getByText(/126\.309\.224/).first().waitFor();
      await page.screenshot({ path: `${prefix}-october-history.png`, fullPage: true });
      await page.keyboard.press("Escape");

      let release;
      holdNovember = new Promise(resolve => { release = resolve; });
      await page.locator('input[type="month"]').fill(november);
      await page.waitForFunction(() => document.querySelector('input[type="month"]')?.value === "2026-11");
      await page.getByText(lang === "ko" ? "확인 중" : "Đang kiểm tra", { exact: true }).waitFor();
      assert.ok(novemberRequested);
      await page.locator('input[type="month"]').fill(october);
      release();
      holdNovember = null;
      await page.waitForURL(`**month=${october}`);
      await page.locator('[data-operating-residual]').getByText(/176\.309\.224/).waitFor();
      assert.equal(await page.getByText(/153\.113\.889/).count(), 0);
      failPayroll = true;
      await page.goto(`${base}/admin/ledger?month=${november}`, { timeout: 90_000 });
      await page.locator('[aria-label="KPI"]').getByText(lang === "ko" ? "계산 확인 필요" : "Cần kiểm tra", { exact: true }).waitFor();
      await page.getByText(/270\.444\.875/).waitFor();
      await detailButton.click();
      await page.getByRole("dialog").getByText(/344\.544\.515/).waitFor();
      assert.equal(await page.getByRole("dialog").getByText(/153\.113\.889/).count(), 0);

      await page.goto(`${base}/admin/ledger/card-settlements?month=${november}`, { timeout: 90_000 });
      for (const amount of [/8\.520\.829/, /4\.625\.613/, /37\.424\.413/, /5\.699\.112/, /43\.123\.525/]) await page.getByText(amount).first().waitFor();
      await page.getByText(lang === "ko" ? /미확정 잔액은 추가 수수료 비용/ : /Số dư chưa xác nhận chưa được tính thêm/).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: `${prefix}-cards.png`, fullPage: true });
      failFee = true;
      await page.reload();
      await page.getByText(/37\.424\.413/).waitFor();
      await page.getByText(lang === "ko" ? "조회 실패" : "Tải thất bại", { exact: true }).waitFor();
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});
