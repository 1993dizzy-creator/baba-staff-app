import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

const path = "app/(protected)/admin/ledger/entries/page.tsx";
const css = readFileSync("components/work-banner/WorkBanner.module.css", "utf8") +
  readFileSync("app/(protected)/admin/ledger/entries/entries.module.css", "utf8");
const cssModule = 'module.exports=new Proxy({}, {get:(_,key)=>key==="__esModule"?false:key});';
const stubs = {
  ...Object.fromEntries([
    "./MonthCloseSheet", "./PartnerSelect", "./ManualDisplayEditor", "./ManualTransactionForm",
    "./CancelledManualTransactions", "./ManualDisplayHistory", "./RevenueReclassification", "./PaymentVerificationSection",
    "@/components/ledger/InventoryProjectionResolution", "@/components/ledger/InventoryPurchaseCaseSummary",
    "@/components/ledger/InventoryPurchaseCaseDetails", "@/components/ledger/PurchaseSettlementDetails",
    "@/components/ledger/ReserveEntryHistoryList", "@/components/ledger/PayablePaymentRecovery",
    "@/components/inventory/InventoryLoadingCard",
  ].map(key => [key, "module.exports=()=>null;"])),
  "./entries.module.css": cssModule,
  "./SettlementPeriodSummary.module.css": cssModule,
  "./KeepingUi.module.css": cssModule,
  "./card-settlements.module.css": cssModule,
  "@/components/Container": "module.exports=({children})=>children;",
  "@/components/bar/keeping/KeepingUi": 'module.exports=require("../components/bar/keeping/KeepingUi");',
  "@/components/ledger/InventoryWorkBanner": "exports.InventoryWorkBanner=()=>null;",
};
const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const month = "2026-11";
const day = "2026-11-15";
const policy = { paymentMode: "postpaid", settlementMode: "scheduled", settlementRule: "monthly_twice", settlementDays: [15, 0], defaultPaymentTermDays: null };
const period = (start, end, referenceDate, position) => ({ start, end, referenceDate, position, kind: "period", key: `${start}~${end}`, payableCount: 1, remainingAmount: 100 });
const supplier = (partyId, name, periods, settlementPolicy = policy) => ({
  partyId, partyName: name, settlementMonth: month, settlementAsOf: day, settlementPolicy, balanceAnchors: [],
  closingOutstanding: periods.length * 100, outstandingAmount: periods.length * 100, openCount: periods.length,
  settlementPeriods: periods, periodPurchases: periods.length * 100, periodPayments: 0,
});
const parties = [
  supplier(12, "Fixture supplier", [
    period("2026-10-16", "2026-10-31", "2026-10-31", "reference_passed"),
    period("2026-11-01", "2026-11-15", day, "open"),
  ]),
  supplier(14, "Fixture weekly supplier", [period("2026-11-09", "2026-11-15", "2026-11-17", "open")],
    { ...policy, settlementRule: "weekly", settlementDays: [2] }),
];

async function start(page, lang) {
  await page.setViewportSize({ width: lang === "ko" ? 320 : 390, height: 800 });
  await page.reload();
  await page.clock.setFixedTime(new Date("2026-11-15T01:00:00Z"));
  await page.evaluate(({ lang, month }) => {
    window.qa.lang = lang;
    window.qa.pathname = "/admin/ledger/entries";
    window.qa.query = "month=" + month;
    window.qa.router.push = window.qa.router.replace;
    localStorage.setItem("baba_user", JSON.stringify({ id: 1, role: "owner" }));
    window.fetch = window.qa.fetch;
    window.mount();
  }, { lang, month });
}

async function respond(page, endpoint, data, status = 200) {
  await page.waitForFunction(url => window.qa.requests.some(request => request.url === url && !request.resolved), endpoint);
  await page.evaluate(({ endpoint, data, status }) => {
    const request = window.qa.requests.find(request => request.url === endpoint && !request.resolved);
    request.resolved = true;
    request.resolve(Response.json(data, { status }));
  }, { endpoint, data, status });
}

async function settleLedger(page, viewedMonth) {
  await respond(page, `/api/admin/ledger?month=${viewedMonth}&scope=entries`, {
    month: viewedMonth, fundsView: { month: viewedMonth, mode: "provisional", asOf: `${viewedMonth}-01`, businessDateExclusive: null },
    summary: { receivedIncome: 0, otherIncome: 0, actualCashOutflow: 0, displayedExpense: 0,
      cardGrossSales: 0, monthlySettledGross: 0, cardSettlementDifference: 0 },
    accounts: [], categories: [], partners: [], entries: [],
  });
  await respond(page, `/api/admin/ledger/month-close?month=${viewedMonth}&mode=status`, { month: viewedMonth, state: "open" });
  await respond(page, `/api/admin/ledger/investments?month=${viewedMonth}&mode=summary`, { month: viewedMonth, configured: false });
}

test("monthly payable response drives KO/VI settlement work and opens the existing focused period without selecting payment", options, async () => {
  const fixture = await maintenanceFixture(path, stubs, { css });
  try {
    const { page } = fixture;
    for (const lang of ["ko", "vi"]) {
      await start(page, lang);
      await settleLedger(page, month);
      await respond(page, `/api/admin/ledger/payables?month=${month}`, { month, totalOutstanding: 300, payables: [], parties });
      const payableSummary = page.locator(".payableSummary");
      const banners = payableSummary.locator("[data-work-banner]");
      await banners.nth(2).waitFor();
      assert.match(await banners.nth(0).innerText(), lang === "ko" ? /오늘 정산 확인/ : /Kiểm tra kỳ thanh toán hôm nay/);
      assert.match(await banners.nth(1).innerText(), lang === "ko" ? /정산 기준일 경과/ : /Còn số dư sau ngày đối chiếu/);
      assert.match(await banners.nth(2).innerText(), lang === "ko" ? /정산 예정/ : /Kỳ thanh toán sắp tới/);
      assert.equal(await banners.nth(2).locator("button[aria-expanded=false]").count(), 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      assert.equal(await page.evaluate(() => window.qa.requests.length), 4);

      await banners.nth(0).locator("button[aria-expanded=false]").click();
      if (process.env.SETTLEMENT_WORK_SCREENSHOTS) {
        mkdirSync(process.env.SETTLEMENT_WORK_SCREENSHOTS, { recursive: true });
        await payableSummary.screenshot({ path: `${process.env.SETTLEMENT_WORK_SCREENSHOTS}/${lang}.png` });
      }
      await banners.nth(0).getByRole("button", { name: `Fixture supplier · ${day} →` }).click();
      await respond(page, "/api/admin/ledger/payables/12", {
        totalOutstanding: 200, payments: [],
        payables: [
          { id: 21, party_id: 12, original_amount: 100, outstandingAmount: 100, expense: { business_date: "2026-10-27" } },
          { id: 22, party_id: 12, original_amount: 100, outstandingAmount: 100, expense: { business_date: "2026-11-08" } },
        ],
      });
      await page.waitForFunction(() => document.activeElement?.id === "payable-period-2026-11-01~2026-11-15");
      assert.equal(await page.getByRole("dialog").locator("input[type=checkbox]:checked").count(), 0);
      assert.equal(await page.evaluate(() => window.qa.requests.length), 5);
      await page.evaluate(() => {
        for (const role of ["staff", "owner"]) {
          localStorage.setItem("baba_user", JSON.stringify({ id: 1, role }));
          window.dispatchEvent(new Event("baba_user_updated"));
        }
      });
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await banners.first().waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => window.qa.requests.length), 5);
    }
  } finally {
    await fixture.close();
  }
});

test("failed, empty, other-month and older-scope responses do not turn into settlement work", options, async () => {
  const fixture = await maintenanceFixture(path, stubs, { css });
  try {
    const { page } = fixture;
    await start(page, "ko");
    await settleLedger(page, month);
    await respond(page, `/api/admin/ledger/payables?month=${month}`, { ok: false }, 500);
    await page.getByRole("alert").filter({ hasText: "미납금을 불러오지 못했습니다" }).waitFor();
    assert.equal(await page.locator(".payableSummary [data-work-banner]").count(), 0);

    await page.getByRole("button", { name: "이전 달" }).click();
    await settleLedger(page, "2026-10");
    await respond(page, "/api/admin/ledger/payables?month=2026-10", { month: "2026-10", totalOutstanding: 300, payables: [], parties });
    await page.getByRole("heading", { name: /미납금 현황.*10월/ }).waitFor();
    assert.equal(await page.locator(".payableSummary [data-work-banner]").count(), 0);
    await page.getByRole("button", { name: "다음 달" }).click();
    await settleLedger(page, month);
    await respond(page, `/api/admin/ledger/payables?month=${month}`, { month, totalOutstanding: 0, payables: [], parties: [] });
    await page.locator('.payableSummary [aria-label="월말 미납"]').filter({ hasText: "0 ₫" }).waitFor();
    assert.equal(await page.locator(".payableSummary [data-work-banner]").count(), 0);

    await start(page, "ko");
    await settleLedger(page, month);
    await page.evaluate(() => {
      localStorage.setItem("baba_user", JSON.stringify({ id: 2, role: "staff" }));
      window.dispatchEvent(new Event("baba_user_updated"));
    });
    await respond(page, `/api/admin/ledger/payables?month=${month}`, { month, totalOutstanding: 300, payables: [], parties });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator(".payableSummary [data-work-banner]").count(), 0);
    assert.equal(await page.getByText("Fixture supplier · 2026-11-15 →").count(), 0);
  } finally {
    await fixture.close();
  }
});
