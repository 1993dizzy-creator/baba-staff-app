import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ledgerSettingsText, reserveWorkText } from "../lib/ledger/settings-text.ts";
import { ledgerSettingsTabText } from "../lib/partners/settings-view.ts";
import { reserveKindLabel } from "../lib/ledger/reserve-text.ts";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

const path = "app/(protected)/admin/ledger";
const css = [`${path}/ledger-settings.module.css`, "components/work-banner/WorkBanner.module.css"]
  .map(file => readFileSync(file, "utf8")).join("\n");
const stubs = {
  "@/components/Container": "module.exports=({children})=>children;",
  "@/components/partners/PartnerSettingsPanel": "module.exports=()=>null;",
  "@/components/ledger/ReserveEntryHistoryList": "module.exports=()=>null;",
  "./RentManagementPanel": "module.exports=()=>null;",
  "../ledger-settings.module.css": 'module.exports=new Proxy({}, { get: (_, key) => key === "__esModule" ? false : key });',
};
const reservesUrl = "/api/admin/ledger/reserves";
const older = { id: 3, scheduledMonth: "2026-11-01", plannedAmount: 60000000, status: "pending" };
const current = { ...older, id: 4, scheduledMonth: "2026-12-01" };
const future = { ...older, id: 5, scheduledMonth: "2027-01-01" };
const snapshot = (pending = [older, current, future], name = "QA Reserve") => ({
  ok: true, pendingSchedulesComplete: true, eligibleAccounts: [],
  plans: [{
    id: 91, name, is_active: true, target_amount: 120000000, target_date: null, memo: null, fund_account_id: null,
    fundAccount: null, currentAmount: 60000000, remainingAmount: 60000000, entries: [], recurring: null,
    pendingSchedule: pending[0] ?? null, pendingSchedules: pending, recentSchedules: [], targetReached: false,
  }],
});
const skip = !process.env.PLAYWRIGHT_MODULE_PATH;

async function runFixture(run, lang = "ko", role = "owner") {
  const { page, close } = await maintenanceFixture(`${path}/settings/page.tsx`, stubs, { css });
  try {
    await page.setViewportSize({ width: 320, height: 844 });
    await page.clock.setFixedTime(new Date("2026-12-10T06:00:00Z"));
    await page.evaluate(({ lang, role }) => {
      localStorage.setItem("baba_user", JSON.stringify({ id: 1, role }));
      window.qa.lang = lang;
      window.qa.query = "tab=reserves";
      window.fetch = window.qa.fetch;
      window.mount();
    }, { lang, role });
    const request = async (index, url, method = "GET", payload) => {
      await page.waitForFunction(index => Boolean(window.qa.requests[index]), index);
      const actual = await page.evaluate(index => {
        const { url, init } = window.qa.requests[index];
        return [url, init?.method ?? "GET", init?.body ? JSON.parse(init.body) : null];
      }, index);
      assert.deepEqual(actual.slice(0, 2), [url, method]);
      if (typeof payload === "function") payload(actual[2]);
      else assert.deepEqual(actual[2], payload ?? null);
    };
    const reply = (index, body, status = 200) => page.evaluate(({ index, body, status }) => {
      window.qa.requests[index].resolve(Response.json(body, { status }));
    }, { index, body, status });
    const requestCount = () => page.evaluate(() => window.qa.requests.length);
    const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const tab = key => page.getByRole("tab", { name: ledgerSettingsTabText[lang][key], exact: true });
    const switchProfiles = (...profiles) => page.evaluate(profiles => {
      for (const profile of profiles) {
        if (profile) localStorage.setItem("baba_user", JSON.stringify(profile));
        else localStorage.removeItem("baba_user");
        window.dispatchEvent(new Event("baba_user_updated"));
      }
    }, profiles);
    await run({ page, request, reply, requestCount, frame, tab, switchProfiles,
      pending: page.locator('[data-work-banner="pending"]'), copy: ledgerSettingsText[lang], work: reserveWorkText[lang] });
  } finally {
    await close();
  }
}

for (const [lang, role] of [["ko", "owner"], ["vi", "master"]]) {
  test(`${lang} mobile reserve work uses one GET and focuses only the existing first panel (${role})`, { skip }, async () => {
    await runFixture(async ({ page, request, reply, requestCount, pending, work, copy }) => {
      await request(0, reservesUrl);
      await page.getByText(work.loading, { exact: true }).waitFor();
      assert.equal(await pending.count(), 0);
      await reply(0, snapshot());
      await pending.getByText(work.title, { exact: false }).waitFor();
      assert.match(await pending.innerText(), new RegExp(`2${lang === "ko" ? "건" : " mục"}`));
      assert.match(await pending.innerText(), / · /);
      await pending.locator("button[aria-expanded]").click();
      assert.deepEqual(await pending.locator("li > strong").allTextContents(), ["QA Reserve", "QA Reserve"]);
      assert.deepEqual(await pending.locator("li time").allTextContents(), ["2026-11", "2026-12"]);
      assert.deepEqual(await pending.locator("li dd").allTextContents(), ["60.000.000 ₫", "60.000.000 ₫"]);
      const action = pending.getByRole("button", { name: work.openPanel });
      assert.equal(await action.count(), 1);
      await action.click();
      assert.equal(await page.evaluate(() => document.activeElement.id), "reserve-schedule-3");
      assert.equal(await page.locator("#reserve-schedule-4").count(), 0);
      assert.equal(await page.getByRole("button", { name: copy.confirmAllocation, exact: true }).count(), 1);
      assert.equal(await requestCount(), 1);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    }, lang, role);
  });
}

test("confirmed and skipped work is replaced only by its one successful reread; reread failure preserves save success", { skip }, async () => {
  await runFixture(async ({ page, request, reply, requestCount, pending, copy, work }) => {
    await request(0, reservesUrl);
    await reply(0, snapshot());
    await pending.waitFor();
    await page.getByRole("button", { name: copy.confirmAllocation, exact: true }).click();
    await request(1, `${reservesUrl}/schedule/3`, "POST", { action: "confirm" });
    assert.equal(await pending.count(), 0);
    await reply(1, { ok: true, result: { status: "confirmed" } });
    await request(2, reservesUrl);
    await page.getByText(work.loading, { exact: true }).waitFor();
    assert.equal(await page.locator("#reserve-schedule-3").count(), 0);
    await reply(2, snapshot([current, future]));
    await pending.waitFor();
    await page.locator("#reserve-schedule-4").waitFor();
    page.once("dialog", dialog => dialog.accept("QA reason"));
    await page.getByRole("button", { name: copy.skip, exact: true }).click();
    await request(3, `${reservesUrl}/schedule/4`, "POST", { action: "skip", reason: "QA reason" });
    await reply(3, { ok: true, result: { status: "skipped" } });
    await request(4, reservesUrl);
    await reply(4, { ok: false, code: "QA_READ_FAILED" }, 500);
    await page.getByRole("alert").getByText(/QA_READ_FAILED/).waitFor();
    await page.getByText(copy.saved, { exact: true }).waitFor();
    assert.equal(await pending.count(), 0);
    assert.equal(await page.locator("#reserve-schedule-4").count(), 0);
    assert.equal(await requestCount(), 5);
  });
});

test("old payload, complete zero, permission rejection, and uncertain save remain separate", { skip }, async () => {
  await runFixture(async ({ page, tab, request, reply, frame, requestCount, switchProfiles, pending, copy, work }) => {
    await request(0, reservesUrl);
    const legacy = snapshot();
    delete legacy.pendingSchedulesComplete;
    delete legacy.plans[0].pendingSchedules;
    await reply(0, legacy);
    await page.getByText(work.unavailable, { exact: true }).waitFor();
    await page.locator("#reserve-schedule-3").waitFor();
    assert.equal(await pending.count(), 0);
    await tab("partners").click();
    await tab("reserves").click();
    await request(1, reservesUrl);
    await reply(1, snapshot([]));
    await page.getByRole("heading", { name: "QA Reserve", exact: true }).waitFor();
    assert.equal(await pending.count(), 0);
    assert.equal(await page.getByText(work.unavailable, { exact: true }).count(), 0);
    await tab("partners").click();
    await tab("reserves").click();
    await request(2, reservesUrl);
    await reply(2, snapshot());
    await page.getByRole("button", { name: copy.confirmAllocation, exact: true }).click();
    await request(3, `${reservesUrl}/schedule/3`, "POST", { action: "confirm" });
    await reply(3, { ok: false, code: "QA_REJECTED" }, 400);
    await page.getByRole("alert").getByText(/QA_REJECTED/).waitFor();
    await pending.waitFor();
    await page.getByRole("button", { name: copy.confirmAllocation, exact: true }).click();
    await request(4, `${reservesUrl}/schedule/3`, "POST", { action: "confirm" });
    await tab("partners").click();
    await tab("reserves").click();
    await page.getByText(work.saving, { exact: true }).waitFor();
    await frame();
    assert.equal(await requestCount(), 5);
    await reply(4, { ok: false, code: "QA_UNCERTAIN" }, 500);
    await page.getByRole("alert").getByText(work.saveUnknown, { exact: false }).waitFor();
    assert.equal(await pending.count(), 0);
    assert.equal(await page.locator("#reserve-schedule-3").count(), 0);
    assert.equal(await page.getByText(copy.saved, { exact: true }).count(), 0);
    await frame();
    assert.equal(await requestCount(), 5);
    await tab("partners").click();
    await tab("reserves").click();
    await page.getByRole("alert").getByText(work.saveUnknown, { exact: false }).waitFor();
    await frame();
    assert.equal(await requestCount(), 5);
    await switchProfiles({ id: 2, role: "master" });
    await request(5, reservesUrl);
    await reply(5, snapshot(), 403);
    await page.getByRole("alert").waitFor();
    assert.equal(await pending.count(), 0);
    assert.equal(await page.getByRole("heading", { name: "QA Reserve", exact: true }).count(), 0);
  });
});

test("manual allocation stays locked during tab reentry and retains the request key after input rejection", { skip }, async () => {
  await runFixture(async ({ page, request, reply, frame, requestCount, tab, pending, copy, work }) => {
    await request(0, reservesUrl);
    await reply(0, snapshot());
    await page.getByRole("button", { name: copy.sectionEntry, exact: true }).click();
    const amount = page.getByLabel(`💰 ${copy.amount}`, { exact: true });
    const submit = page.getByRole("button", { name: copy.recordEntry(reserveKindLabel("extra", "ko")), exact: true });
    await amount.fill("500");
    await submit.click();
    let originalKey;
    await request(1, `${reservesUrl}/91/entries`, "POST", body => { originalKey = body.requestKey; });
    await tab("basic").click();
    await request(2, "/api/admin/ledger?month=2026-12&scope=accounts");
    await request(3, "/api/admin/ledger/owners?throughMonth=2026-12&mode=settings");
    await reply(2, { accounts: [] });
    await reply(3, { users: [], participants: [] });
    await tab("reserves").click();
    await page.getByText(work.saving, { exact: true }).waitFor();
    assert.equal(await pending.count(), 0);
    assert.equal(await submit.isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: reserveKindLabel("extra", "ko"), exact: true }).isDisabled(), true);
    assert.equal(await amount.inputValue(), "500");
    await submit.evaluate(button => button.click());
    await frame();
    assert.equal(await requestCount(), 4);

    await reply(1, { ok: false, code: "INVALID_ENTRY" }, 400);
    await request(4, reservesUrl);
    await page.getByText(work.loading, { exact: true }).waitFor();
    assert.equal(await pending.count(), 0);
    assert.equal(await submit.isDisabled(), true);
    await reply(4, snapshot());
    await pending.waitFor();
    await page.getByRole("alert").getByText(/INVALID_ENTRY/).waitFor();
    await amount.fill("600");
    await submit.click();
    await request(5, `${reservesUrl}/91/entries`, "POST", body => {
      assert.match(originalKey, /^[a-f0-9-]{36}$/);
      assert.equal(body.requestKey, originalKey);
      assert.equal(body.amount, 600);
    });
    await reply(5, { ok: true, result: { status: "created" } });
    await request(6, reservesUrl);
    await reply(6, snapshot([current]));
    await pending.waitFor();
    assert.equal(await amount.inputValue(), "");
    assert.equal(await requestCount(), 7);
  });
});

for (const action of ["confirm", "skip"]) {
  test(`${action} in flight survives tab reentry and reads once after settlement`, { skip }, async () => {
    await runFixture(async ({ page, request, reply, frame, requestCount, tab, pending, copy, work }) => {
      await request(0, reservesUrl);
      await reply(0, snapshot());
      const submit = page.getByRole("button", { name: action === "confirm" ? copy.confirmAllocation : copy.skip, exact: true });
      if (action === "skip") page.once("dialog", dialog => dialog.accept("QA reason"));
      await submit.click();
      await request(1, `${reservesUrl}/schedule/3`, "POST", action === "skip" ? { action, reason: "QA reason" } : { action });
      await tab("partners").click();
      await tab("reserves").click();
      await page.getByText(work.saving, { exact: true }).waitFor();
      await frame();
      assert.equal(await submit.isDisabled(), true);
      assert.equal(await pending.count(), 0);
      assert.equal(await requestCount(), 2);
      if (action === "skip") await tab("partners").click();
      await reply(1, { ok: true, result: { status: action === "skip" ? "skipped" : "confirmed" } });
      if (action === "skip") {
        await frame();
        assert.equal(await requestCount(), 2);
        await tab("reserves").click();
      }
      await request(2, reservesUrl);
      await page.getByText(work.loading, { exact: true }).waitFor();
      assert.equal(await pending.count(), 0);
      await reply(2, snapshot([current]));
      await pending.waitFor();
      await page.locator("#reserve-schedule-4").waitFor();
      assert.equal(await requestCount(), 3);
    });
  });
}

for (const code of ["NOT_PENDING", "NOT_FOUND", "INVALID_PLAN"]) {
  test(`${code} invalidates stale work without optimistic resolution or an automatic request`, { skip }, async () => {
    await runFixture(async ({ page, request, reply, frame, requestCount, tab, pending, copy, work }) => {
      await request(0, reservesUrl);
      await reply(0, snapshot());
      if (code === "INVALID_PLAN") {
        await page.getByRole("button", { name: copy.sectionEntry, exact: true }).click();
        await page.getByLabel(`💰 ${copy.amount}`, { exact: true }).fill("500");
        await page.getByRole("button", { name: copy.recordEntry(reserveKindLabel("extra", "ko")), exact: true }).click();
        await request(1, `${reservesUrl}/91/entries`, "POST", body => assert.equal(body.amount, 500));
      } else {
        await page.getByRole("button", { name: copy.confirmAllocation, exact: true }).click();
        await request(1, `${reservesUrl}/schedule/3`, "POST", { action: "confirm" });
      }
      await reply(1, { ok: false, code, result: code === "NOT_PENDING" ? { currentStatus: "confirmed" } : {} }, 400);
      await page.getByRole("alert").getByText(work.refresh, { exact: false }).waitFor();
      assert.match(await page.getByRole("alert").innerText(), new RegExp(code));
      assert.equal(await pending.count(), 0);
      assert.equal(await page.locator("#reserve-schedule-3").count(), 0);
      assert.equal(await page.getByText(copy.saved, { exact: true }).count(), 0);
      await page.getByRole("button", { name: copy.sectionPlan, exact: true }).click();
      assert.equal(await page.getByRole("button", { name: copy.updatePlan, exact: true }).isDisabled(), true);
      await frame();
      assert.equal(await requestCount(), 2);
      await tab("partners").click();
      await tab("reserves").click();
      await request(2, reservesUrl);
      await reply(2, { ...snapshot([]), plans: [] });
      await page.getByRole("heading", { name: "QA Reserve", exact: true }).waitFor({ state: "detached" });
      assert.equal(await pending.count(), 0);
      assert.equal(await requestCount(), 3);
    });
  });
}

test("tab interruption and A–B–A reject delayed results; role downgrade and logout remove work", { skip }, async () => {
  await runFixture(async ({ page, request, reply, frame, requestCount, tab, switchProfiles, pending, copy, work }) => {
    await request(0, reservesUrl);
    await reply(0, snapshot());
    await page.getByRole("button", { name: copy.confirmAllocation, exact: true }).click();
    await request(1, `${reservesUrl}/schedule/3`, "POST", { action: "confirm" });
    await reply(1, { ok: true });
    await request(2, reservesUrl);
    await tab("partners").click();
    await tab("reserves").click();
    await request(3, reservesUrl);
    await reply(2, snapshot([older], "Old tab"));
    await page.getByText(work.loading, { exact: true }).waitFor();
    assert.equal(await pending.count(), 0);
    await switchProfiles({ id: 2, role: "master" }, { id: 1, role: "owner" });
    await request(4, reservesUrl);
    await reply(4, snapshot([current], "Current scope"));
    await page.getByRole("heading", { name: "Current scope" }).waitFor();
    await reply(3, snapshot([older], "Old scope"));
    await frame();
    await pending.waitFor();
    for (const name of ["Old tab", "Old scope"]) assert.equal(await page.getByRole("heading", { name }).count(), 0);
    await page.getByRole("button", { name: copy.confirmAllocation, exact: true }).click();
    await request(5, `${reservesUrl}/schedule/4`, "POST", { action: "confirm" });
    await switchProfiles({ id: 1, role: "manager" });
    await pending.waitFor({ state: "detached" });
    await reply(5, { ok: true });
    await switchProfiles(null);
    await frame();
    assert.equal(await page.getByRole("heading", { name: "Current scope" }).count(), 0);
    assert.equal(await requestCount(), 6);
  });
});

test("an outstanding write from the previous account cannot refresh or show a result for the new account", { skip }, async () => {
  await runFixture(async ({ page, request, reply, frame, requestCount, tab, switchProfiles, pending, copy }) => {
    await request(0, reservesUrl);
    await reply(0, snapshot([older], "First account"));
    await page.getByRole("button", { name: copy.confirmAllocation, exact: true }).click();
    await request(1, `${reservesUrl}/schedule/3`, "POST", { action: "confirm" });
    await tab("partners").click();
    await switchProfiles({ id: 2, role: "master" });
    await tab("reserves").click();
    await request(2, reservesUrl);
    await reply(2, snapshot([current], "Second account"));
    await pending.waitFor();
    await reply(1, { ok: true, result: { status: "confirmed" } });
    await frame();
    assert.equal(await page.getByRole("heading", { name: "First account" }).count(), 0);
    assert.equal(await page.getByRole("heading", { name: "Second account" }).count(), 1);
    assert.equal(await page.getByText(copy.saved, { exact: true }).count(), 0);
    assert.equal(await requestCount(), 3);
  });
});

test("plan editing, manual allocation, and schedule generation retain their payloads and one reread each", { skip }, async () => {
  await runFixture(async ({ page, request, reply, pending, copy, work, requestCount }) => {
    const recurring = { monthlyAmount: 500, recurringDay: 1, startMonth: "2026-12-01", endMonth: null, autoGenerate: false };
    const active = snapshot();
    active.plans[0].recurring = recurring;
    await request(0, reservesUrl);
    await reply(0, active);
    await pending.waitFor();
    await page.getByRole("button", { name: copy.sectionPlan, exact: true }).click();
    await page.getByRole("button", { name: copy.updatePlan, exact: true }).click();
    await request(1, `${reservesUrl}/91`, "PATCH", { targetAmount: 120000000, targetDate: null, fundAccountId: null, memo: "" });
    await reply(1, { ok: true });
    await request(2, reservesUrl);
    await page.getByText(work.loading, { exact: true }).waitFor();
    assert.equal(await pending.count(), 0);
    await reply(2, active);
    await pending.waitFor();

    await page.getByRole("button", { name: copy.sectionEntry, exact: true }).click();
    const amount = page.getByLabel(`💰 ${copy.amount}`, { exact: true });
    await amount.fill("500");
    await page.getByRole("button", { name: copy.recordEntry(reserveKindLabel("extra", "ko")), exact: true }).click();
    await request(3, `${reservesUrl}/91/entries`, "POST", ({ requestKey, ...payload }) => {
      assert.match(requestKey, /^[a-f0-9-]{36}$/);
      assert.deepEqual(payload, { kind: "extra", amount: 500, restoresEntryId: null, memo: null });
    });
    await reply(3, { ok: true, result: { status: "created" } });
    await request(4, reservesUrl);
    const next = snapshot([]);
    next.plans[0].recurring = recurring;
    await reply(4, next);
    await page.waitForFunction(() => Array.from(document.querySelectorAll("input")).every(input => input.value !== "500"));

    await page.getByRole("button", { name: copy.sectionRecurring, exact: true }).click();
    await page.getByRole("button", { name: copy.generateThisMonth, exact: true }).click();
    await request(5, `${reservesUrl}/schedule`, "POST", { month: "2026-12" });
    await reply(5, { ok: true });
    await request(6, reservesUrl);
    assert.equal(await pending.count(), 0);
    await reply(6, active);
    await pending.waitFor();
    assert.equal(await requestCount(), 7);
  });
});
