import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadTs } from "./helpers/sales-auth-harness.mjs";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

test("the summary waits for the core read, never past the limit, and leaves no timer or listener", async t => {
  const { waitForLedgerCore, INVENTORY_WORK_MAX_WAIT_MS } = loadTs("lib/ledger/inventory-work-start.ts", {});
  assert.equal(INVENTORY_WORK_MAX_WAIT_MS, 3000);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const watch = (core, controller = new AbortController()) => {
    const state = { done: false, controller };
    state.wait = waitForLedgerCore(core, controller.signal).then(() => { state.done = true; });
    return state;
  };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const none = watch(null);
  await none.wait;

  for (const settle of ["resolve", "reject"]) {
    let end;
    const run = watch(new Promise((resolve, reject) => { end = { resolve, reject }[settle]; }));
    t.mock.timers.tick(2999);
    await flush();
    assert.equal(run.done, false);
    end(new Error("core read failed"));
    await run.wait;
    assert.equal(getEventListeners(run.controller.signal, "abort").length, 0);
  }

  const stuck = watch(new Promise(() => {}));
  t.mock.timers.tick(2999);
  await flush();
  assert.equal(stuck.done, false);
  t.mock.timers.tick(1);
  await stuck.wait;

  const left = watch(new Promise(() => {}));
  left.controller.abort();
  await left.wait;
  assert.equal(getEventListeners(left.controller.signal, "abort").length, 0);
});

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
  // The page reloads after a correction through onResolved, like after every other save.
  "@/components/ledger/InventoryProjectionResolution": `module.exports=({onResolved})=>
    require("react").createElement("button",{id:"resolved",onClick:()=>void onResolved().catch(()=>{})});`,
  "./entries.module.css": cssModule,
  "./SettlementPeriodSummary.module.css": cssModule,
  "./KeepingUi.module.css": cssModule,
  "./card-settlements.module.css": cssModule,
  "@/components/Container": "module.exports=({children})=>children;",
  "@/components/bar/keeping/KeepingUi": 'module.exports=require("../components/bar/keeping/KeepingUi");',
};
const ledgerBody = month => ({
  month, fundsView: { month, mode: "provisional", asOf: `${month}-01`, businessDateExclusive: null },
  summary: { receivedIncome: 0, otherIncome: 0, actualCashOutflow: 0, displayedExpense: 0,
    cardGrossSales: 0, monthlySettledGross: 0, cardSettlementDifference: 0 },
  accounts: [], categories: [], partners: [], entries: [],
});
const work = total => ({ complete: true, total, selected: total, groups: total
  ? { pending: { count: total, selected: total, targets: [{ rootId: 17019, logId: 17019, date: "2026-11-02" }] } } : {} });

test("the real ledger page starts one summary per read after its core reads, and keeps months, accounts and failures apart", {
  skip: !process.env.PLAYWRIGHT_MODULE_PATH,
}, async () => {
  const css = ["components/work-banner/WorkBanner.module.css", "components/LoadingState.module.css",
    "app/(protected)/admin/ledger/entries/entries.module.css"].map(file => readFileSync(file, "utf8")).join("\n");
  const fixture = await maintenanceFixture("app/(protected)/admin/ledger/entries/page.tsx", stubs, { css });
  const root = process.env.INVENTORY_WORK_QA_ROOT;
  try {
    const { page } = fixture;
    const urls = {
      ledger: month => `/api/admin/ledger?month=${month}&scope=entries`,
      close: month => `/api/admin/ledger/month-close?month=${month}&mode=status`,
      summary: month => `/api/admin/ledger/inventory-work?month=${month}`,
    };
    const count = url => page.evaluate(url => window.qa.requests.filter(request => request.url === url).length, url);
    const requested = (url, total = 1) => page.waitForFunction(
      ({ url, total }) => window.qa.requests.filter(request => request.url === url).length >= total, { url, total });
    // Answers the newest request for the URL (or the given one), even one the page has cancelled.
    const answer = async (url, body, { status = 200, index = -1 } = {}) => {
      await requested(url);
      await page.evaluate(({ url, body, status, index }) => window.qa.requests.filter(request => request.url === url).at(index)
        .resolve(Response.json(body, { status })), { url, body, status, index });
    };
    const core = async month => {
      await answer(urls.ledger(month), ledgerBody(month));
      await answer(urls.close(month), { month, state: "open" });
    };
    const start = async (lang, width) => {
      await page.setViewportSize({ width, height: 800 });
      await page.reload();
      await page.evaluate(lang => {
        window.qa.lang = lang;
        window.qa.pathname = "/admin/ledger/entries";
        window.qa.query = "month=2026-11";
        window.qa.router.push = window.qa.router.replace;
        localStorage.setItem("baba_user", JSON.stringify({ id: 1, role: "owner" }));
        window.fetch = window.qa.fetch;
        window.mount();
      }, lang);
      await requested(urls.ledger("2026-11"));
    };
    const user = next => page.evaluate(next => {
      localStorage.setItem("baba_user", JSON.stringify(next));
      window.dispatchEvent(new Event("baba_user_updated"));
    }, next);
    const summary = urls.summary("2026-11");
    const pending = page.locator('[data-work-banner="pending"]').filter({ hasText: /입고 장부 확인 필요|Phiếu nhập cần kiểm tra ghi sổ/ });
    const failure = page.locator('[data-work-banner="failure"]').filter({ hasText: /입고 장부 업무 확인 불가|Chưa xác minh được việc ghi sổ/ });
    const checking = page.getByRole("status").filter({ hasText: /입고 장부 업무 확인 중|Đang kiểm tra việc ghi sổ/ });

    for (const [lang, width] of [["ko", 320], ["vi", 390], ["ko", 1280], ["vi", 1280]]) {
      await start(lang, width);
      await checking.waitFor();
      await answer(urls.ledger("2026-11"), ledgerBody("2026-11"));
      await page.waitForTimeout(100);
      assert.equal(await count(summary), 0, "month-close is still open");
      if (root) await page.screenshot({ path: `${root}/checking-${lang}-${width}.png` });
      await answer(urls.close("2026-11"), { month: "2026-11", state: "open" });
      await answer(summary, { ok: true, month: "2026-11", summary: work(2) });
      await pending.waitFor();
      await checking.waitFor({ state: "hidden" });
      assert.equal(await count(summary), 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      if (root) await page.screenshot({ path: `${root}/pending-${lang}-${width}.png` });
    }

    // A failed core read releases the summary. A summary failure is never shown as zero or retried on its own.
    await start("ko", 390);
    await answer(urls.ledger("2026-11"), { code: "LEDGER_LOAD_FAILED" }, { status: 500 });
    await answer(urls.close("2026-11"), { month: "2026-11", state: "open" });
    await answer(summary, { ok: false, code: "INVENTORY_WORK_UNAVAILABLE" }, { status: 503 });
    await failure.waitFor();
    await page.waitForTimeout(400);
    assert.equal(await count(summary), 1, "no automatic retry");
    if (root) await page.screenshot({ path: `${root}/failure-ko-390.png` });
    const again = failure.getByRole("button", { name: "다시 확인" });
    if (!await again.isVisible()) await failure.locator("[aria-expanded=false]").click();
    await again.click();
    await checking.waitFor();
    await failure.waitFor();
    await requested(summary, 2);
    await answer(summary, { ok: true, month: "2026-11", summary: work(0) });
    await failure.waitFor({ state: "hidden" });
    await checking.waitFor({ state: "hidden" });
    assert.equal(await count(summary), 2);

    // A stuck ledger holds the summary for the limit only, and the late ledger still lands.
    await start("ko", 390);
    const startedAt = Date.now();
    await requested(summary);
    const waited = Date.now() - startedAt;
    assert.ok(waited > 2500 && waited < 3900, `bounded wait, got ${waited}ms`);
    await answer(summary, { ok: true, month: "2026-11", summary: work(1) });
    await pending.waitFor();
    await core("2026-11");
    await page.waitForTimeout(100);
    assert.equal(await count(summary), 1, "the late ledger starts no second summary");

    // Leaving a month before its core read ends sends no summary for it, and late answers cannot cross over.
    await start("ko", 390);
    await page.evaluate(() => window.qa.router.replace("/admin/ledger/entries?month=2026-10"));
    await core("2026-10");
    await core("2026-11");
    await answer(urls.summary("2026-10"), { ok: true, month: "2026-10", summary: work(3) });
    await pending.waitFor();
    assert.equal(await count(summary), 0);

    // Two saves in a row: the superseded reload sends no summary, and the last result stays visible as being rechecked.
    await start("ko", 390);
    await answer(urls.ledger("2026-11"), { ...ledgerBody("2026-11"), inventoryProjectionIssues: [{ inventoryLogId: 17019 }] });
    await answer(urls.close("2026-11"), { month: "2026-11", state: "open" });
    await answer(summary, { ok: true, month: "2026-11", summary: work(2) });
    await pending.waitFor();
    await page.locator("#resolved").evaluate(button => button.click());
    await requested(urls.ledger("2026-11"), 2);
    await page.locator("#resolved").evaluate(button => button.click());
    await requested(urls.ledger("2026-11"), 3);
    await checking.waitFor();
    assert.equal(await pending.count(), 1);
    await answer(urls.ledger("2026-11"), ledgerBody("2026-11"), { index: 1 });
    await answer(urls.close("2026-11"), { month: "2026-11", state: "open" }, { index: 1 });
    await page.waitForTimeout(100);
    assert.equal(await count(summary), 1, "the superseded reload released nothing");
    if (root) await page.screenshot({ path: `${root}/rechecking-ko-390.png` });
    await core("2026-11");
    await answer(summary, { ok: true, month: "2026-11", summary: work(0) });
    await pending.waitFor({ state: "hidden" });
    await checking.waitFor({ state: "hidden" });
    assert.equal(await count(summary), 2);

    // Another account: the first account's late answer is dropped. Refused accounts see no state at all.
    await start("ko", 390);
    await core("2026-11");
    await requested(summary);
    await user({ id: 2, role: "master" });
    await requested(summary, 2);
    await answer(summary, { ok: true, month: "2026-11", summary: work(9) }, { index: 0 });
    await page.waitForTimeout(100);
    assert.equal(await pending.count(), 0);
    await answer(summary, { ok: false }, { status: 403 });
    await checking.waitFor({ state: "hidden" });
    assert.equal(await pending.count() + await failure.count(), 0);
    await user({ id: 3, role: "manager" });
    await page.waitForTimeout(100);
    assert.equal(await count(summary), 2);

    // Leaving the page while waiting sends nothing.
    await start("ko", 390);
    await page.evaluate(() => window.leave());
    await page.waitForTimeout(3300);
    assert.equal(await count(summary), 0);
  } finally { await fixture.close(); }
});
