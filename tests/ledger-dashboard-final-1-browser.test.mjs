import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { offlineUiBase } from "./helpers/offline-ui-base.mjs";

const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.PLAYWRIGHT_MODULE_PATH && process.env.QA_UI_BASE_URL);
const { createServerSessionToken } = require("../lib/auth/session-token.ts");
const output = ".local/ledger-dashboard-02d-final-1/browser";

function dashboard(month) {
  const open = month === "2026-11";
  return {
    ok: true, month, periodAvailable: true, fundsView: { mode: open ? "provisional" : "closed_snapshot" },
    summary: { income: 788_520_231, salesIncome: 788_225_520, otherIncome: 294_711, expense: 443_975_716,
      operatingProfit: 344_544_515, receivedIncome: 775_392_482, netReceipts: 775_392_482, salesReceipts: 775_099_771,
      actualCashOutflow: 511_457_289, recognizedPayroll: 0, cardFeePending: true },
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
      operatingIncomeMovement: 775_392_482, expenseBreakdown: [{ id: 2, name: "기타 실제지출", amount: 511_457_289, details: [] }] },
  };
}

test("FINAL-1 dashboard opens four KPI sheets and expense sources with touch, keyboard, and retained month/tab", { skip: !enabled }, async t => {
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
      await context.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin !== new URL(base).origin) return route.abort();
        if (!url.pathname.startsWith("/api/")) return route.continue();
        assert.equal(route.request().method(), "GET");
        const month = url.searchParams.get("month");
        let json = { ok: true, month };
        if (url.pathname.startsWith("/api/admin/ledger")) requests.push(url.pathname);
        switch (url.pathname) {
          case "/api/admin/ledger": json = dashboard(month); break;
          case "/api/admin/ledger/payroll-cost": json = { ...json, status: "predicted", amount: 191_430_626, adjustment: 191_430_626, recognizedAmount: 0 }; break;
          case "/api/admin/ledger/rent-contracts": json.residual = { month, rentRecognized: 50_000_000, newReserve: 0 }; break;
          case "/api/session": json = { authenticated: true, user: { id: 1, role: "owner", name: "QA", language: lang } }; break;
          case "/api/attendance/leave-pending-summary": json.pendingCount = 0; break;
        }
        await route.fulfill({ json });
      });
      const prefix = `${output}/${lang}-${width}`;
      await page.goto(`${base}/admin/ledger?month=2026-11`, { timeout: 90_000 });
      await page.locator('[data-cash-review="partial"]').waitFor();
      const kpis = page.locator('[aria-label="KPI"]').getByRole("button");
      await kpis.nth(1).getByText("153,11 tr", { exact: true }).waitFor();
      assert.equal(await kpis.count(), 4);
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
        await page.screenshot({ path: `${prefix}-${name}.png` });
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        assert.equal(await button.evaluate(element => document.activeElement === element), true);
      }

      const cost = page.getByRole("button", { name: lang === "ko" ? /식자재.*245 tr/ : /Nguyên liệu.*245 tr/ });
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
      await page.locator('input[type="month"]').fill("2026-10");
      await page.locator('[data-cash-review="not_required"]').waitFor();
      assert.equal(await cashTab.getAttribute("aria-pressed"), "true");
      assert.equal(await page.locator('input[type="month"]').inputValue(), "2026-10");
      await page.getByText(lang === "ko" ? "월마감 완료" : "Đã chốt tháng", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(errors, []);
      t.diagnostic(`${lang} ${width}px: four KPI sheets, relevant expense source and retained cash tab PASS`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});
