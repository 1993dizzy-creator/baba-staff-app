import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

const pagePath = "app/(protected)/bar/keeping/page.tsx";
const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const css = readFileSync("components/work-banner/WorkBanner.module.css", "utf8");
const verified = (expired, soon, unknown = 0) => ({
  ok: true, counts: { active: 47, closed: 3 }, expiryWork: { expired, soon, unknown },
});
const list = (id, nextCursor = null, manage = true) => ({
  items: id == null ? [] : [{ id }], nextCursor, hasMore: !!nextCursor, capabilities: { manage },
});
const stubs = {
  "@/components/bar/keeping/KeepingUi": 'module.exports=require("../components/bar/keeping/KeepingUi");',
  "./KeepingUi.module.css": "module.exports={};",
  "@/lib/styles/ui": 'module.exports=require("../lib/styles/ui");',
  "@/components/bar/keeping/KeepingBasics": `const React=require("react"); exports.KeepingSkeleton=()=>null;
    exports.KeepingListCard=({item,href})=>React.createElement("a",{"data-item":item.id,href},item.id);`,
  "@/lib/bar/client-auth": `exports.fetchBarApi=(...args)=>window.qa.fetch(...args);
    exports.handleBarApiUnauthorized=response=>{if(response.status!==401)return false;
      localStorage.removeItem("baba_user"); window.dispatchEvent(new Event("baba_session_expired")); return true;};`,
};

async function start(page, lang, query = "") {
  await page.setViewportSize({ width: lang === "ko" ? 320 : 390, height: 740 });
  await page.reload();
  await page.evaluate(({ lang, query }) => {
    localStorage.setItem("baba_user", JSON.stringify({ id: 1, role: "owner" }));
    window.qa.lang = lang;
    window.qa.pathname = "/bar/keeping";
    window.qa.query = query;
    window.qa.router.push = window.qa.router.replace;
    window.mount();
  }, { lang, query });
}

async function respond(page, kind, index, data, status = 200) {
  await page.waitForFunction(({ kind, index }) => window.qa.requests.filter(r => r.url.endsWith("/counts") === (kind === "counts")).length > index, { kind, index });
  return page.evaluate(({ kind, index, data, status }) => {
    const request = window.qa.requests.filter(r => r.url.endsWith("/counts") === (kind === "counts"))[index];
    request.resolve(Response.json(data, { status }));
    return request.url;
  }, { kind, index, data, status });
}

test("KO/VI banners expose exact totals, clear scoped filters, preserve sort and invalidate the old cursor", options, async () => {
  const fixture = await maintenanceFixture(pagePath, stubs, { css });
  try {
    const { page } = fixture;
    for (const lang of ["ko", "vi"]) {
      const expired = lang === "ko" ? "만료 키핑" : "Rượu giữ đã hết hạn";
      const soon = lang === "ko" ? "만료 예정 키핑" : "Rượu giữ sắp hết hạn";
      const open = lang === "ko" ? "확인" : "Xem";
      const initial = "status=active&q=guest&zone=B1&sort=old_activity&cursor=stale";
      await start(page, lang, initial);
      assert.doesNotMatch(await respond(page, "list", 0, list(1, "cursor-2")), /cursor=/);
      await page.getByRole("status").filter({ hasText: lang === "ko" ? "만료 업무 확인 중" : "Đang kiểm tra hạn lưu giữ" }).waitFor();
      await respond(page, "counts", 0, verified(25, 3, 1));
      const banners = page.locator("[data-work-banner=pending]");
      assert.match(await banners.first().innerText(), new RegExp(expired + ".*25"));
      assert.match(await banners.nth(1).innerText(), new RegExp(soon + ".*3"));
      const scope = page.locator(".bar-keeping-scroll");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      if (process.env.KEEPING_EXPIRY_SCREENSHOTS) {
        mkdirSync(process.env.KEEPING_EXPIRY_SCREENSHOTS, { recursive: true });
        await scope.locator(".group").screenshot({ path: `${process.env.KEEPING_EXPIRY_SCREENSHOTS}/${lang}.png` });
      }

      await page.getByRole("button", { name: lang === "ko" ? "더 보기" : "Xem thêm", exact: true }).click();
      await page.waitForFunction(() => window.qa.requests.some(r => r.url.includes("cursor=cursor-2")));
      await banners.first().locator("button[aria-expanded=false]").press("Enter");
      assert.equal(await page.evaluate(() => window.qa.requests.length), 3);
      await page.getByRole("button", { name: `${expired} · ${open}`, exact: true }).click();
      const expiredQuery = await respond(page, "list", 2, list(25, "expired-next"));
      assert.match(expiredQuery, /expiry=expired/);
      assert.match(expiredQuery, /status=active/);
      assert.match(expiredQuery, /sort=expiry_soon/);
      assert.doesNotMatch(expiredQuery, /[?&](?:q|zone|cursor)=/);
      await page.locator('[data-item="25"]').waitFor();
      await respond(page, "list", 1, list(99));
      assert.equal(await page.locator('[data-item="99"]').count(), 0);
      assert.match(decodeURIComponent((await page.locator('[data-item="25"]').getAttribute("href")).split("from=")[1]), /expiry=expired/);
      assert.equal(await page.getByRole("textbox").inputValue(), "");
      assert.equal(await page.getByRole("combobox").inputValue(), "expiry_soon");

      await banners.nth(1).locator("button[aria-expanded=false]").click();
      await page.getByRole("button", { name: `${soon} · ${open}`, exact: true }).click();
      assert.match(await respond(page, "list", 3, list(3)), /expiry=soon/);
      await page.getByRole("button", { name: lang === "ko" ? "만료 필터 해제" : "Bỏ lọc theo hạn" }).click();
      assert.doesNotMatch(await respond(page, "list", 4, list(2)), /expiry=/);
      await page.evaluate(() => window.qa.setQuery("status=active&expiry=expired&sort=expiry_soon"));
      assert.match(await respond(page, "list", 5, list(4)), /expiry=expired/);
      await page.getByRole("tab").nth(1).click();
      const closedQuery = await respond(page, "list", 6, list(5));
      assert.match(closedQuery, /status=closed/);
      assert.doesNotMatch(closedQuery, /expiry=/);
      assert.equal(await page.evaluate(() => window.qa.requests.filter(r => r.url.endsWith("/counts")).length), 1);
    }
  } finally {
    await fixture.close();
  }
});

test("known zero, partial evidence, errors and authorization remain distinct across scope changes", options, async () => {
  const fixture = await maintenanceFixture(pagePath, stubs, { css });
  try {
    const { page } = fixture;
    const pending = page.locator("[data-work-banner=pending]");
    await start(page, "ko");
    await respond(page, "list", 0, list(1));
    await respond(page, "counts", 0, { ...verified(0, 0), expiryWork: null });
    const expiryAlert = page.getByRole("alert").filter({ hasText: "만료 업무를 확인할 수 없습니다." });
    await expiryAlert.locator("..").locator("button[aria-expanded=false]").click();
    assert.equal(await pending.count(), 0);
    await page.getByRole("button", { name: "다시 시도" }).click();
    await respond(page, "counts", 1, verified(0, 0, 1));
    await page.locator('[data-work-banner="follow-up"] button[aria-expanded=false]').click();
    await page.getByText("보관 중 1건의 만료일을 확인할 수 없습니다.").waitFor();
    assert.equal(await pending.count(), 0);

    const switchScope = (...ids) => page.evaluate(ids => {
      for (const id of ids) {
        localStorage.setItem("baba_user", JSON.stringify({ id, role: id === 1 ? "owner" : "staff" }));
        window.dispatchEvent(new Event("baba_user_updated"));
      }
    }, ids);
    await switchScope(2);
    await respond(page, "list", 1, list(2));
    await page.waitForFunction(() => window.qa.requests.filter(r => r.url.endsWith("/counts")).length === 3);
    await switchScope(1, 2);
    await respond(page, "list", 2, list(3, null, false));
    await respond(page, "counts", 3, { ok: true, counts: { active: 1, closed: 0 } });
    await respond(page, "counts", 2, verified(99, 0));
    await page.getByRole("tab", { name: "보관 중 키핑 1건" }).waitFor();
    assert.equal(await pending.count(), 0);

    await switchScope(1);
    await respond(page, "list", 3, list(4));
    const zero = { ...verified(0, 0), counts: { active: 2, closed: 0 } };
    await respond(page, "counts", 4, zero);
    await page.getByRole("tab", { name: "보관 중 키핑 2건" }).waitFor();
    assert.equal(await page.locator("[data-work-banner]").count(), 0);
    await switchScope(2, 1);
    await respond(page, "list", 4, list(5));
    await respond(page, "counts", 5, verified(1, 0));
    await pending.getByText(/만료 키핑/).waitFor();
    assert.equal(await pending.count(), 1);
    await switchScope(2);
    await respond(page, "list", 5, list(6));
    await respond(page, "counts", 6, verified(0, 1));
    await pending.getByText(/만료 예정 키핑/).waitFor();
    assert.equal(await pending.count(), 1);
    await switchScope(1);
    await respond(page, "counts", 7, { ok: false }, 401);
    await pending.waitFor({ state: "hidden" });
    assert.equal(await page.getByText(/만료 업무를 확인할 수 없습니다/).count(), 0);
  } finally {
    await fixture.close();
  }
});

test("failed expiry filters hide the previous list and a failed next page retains the current list", options, async () => {
  const fixture = await maintenanceFixture(pagePath, stubs, { css });
  try {
    const { page } = fixture;
    await start(page, "ko");
    await respond(page, "list", 0, list(1, "old-cursor"));
    await respond(page, "counts", 0, verified(3, 2));
    const cards = page.locator("[data-item]");
    const listError = page.getByRole("alert").filter({ hasText: "키핑 목록을 불러오지 못했습니다." });
    const banners = page.locator("[data-work-banner=pending]");
    await cards.first().waitFor();
    await banners.first().locator("button[aria-expanded=false]").click();
    await page.getByRole("button", { name: "만료 키핑 · 확인", exact: true }).click();
    assert.match(await respond(page, "list", 1, { ok: false }, 500), /expiry=expired/);
    await listError.waitFor();
    assert.equal(await cards.count(), 0);
    assert.equal(await page.getByText("검색 조건에 맞는 키핑술이 없습니다.").count(), 0);
    await listError.getByRole("button", { name: "다시 시도" }).click();
    const expiredRetry = await respond(page, "list", 2, list(2));
    assert.match(expiredRetry, /expiry=expired/);
    assert.doesNotMatch(expiredRetry, /cursor=/);
    await cards.filter({ hasText: "2" }).waitFor();

    await banners.nth(1).locator("button[aria-expanded=false]").click();
    await page.getByRole("button", { name: "만료 예정 키핑 · 확인", exact: true }).click();
    assert.match(await respond(page, "list", 3, { ok: false }, 500), /expiry=soon/);
    await listError.waitFor();
    assert.equal(await cards.count(), 0);
    await listError.getByRole("button", { name: "다시 시도" }).click();
    const soonRetry = await respond(page, "list", 4, list(3, "soon-next"));
    assert.match(soonRetry, /expiry=soon/);
    assert.doesNotMatch(soonRetry, /cursor=/);
    await cards.filter({ hasText: "3" }).waitFor();

    await page.getByRole("button", { name: "더 보기", exact: true }).click();
    assert.match(await respond(page, "list", 5, { ok: false }, 500), /expiry=soon.*cursor=soon-next/);
    const pageError = page.getByRole("alert").filter({ hasText: "추가 키핑을 불러오지 못했습니다." });
    await pageError.waitFor();
    assert.deepEqual(await cards.allTextContents(), ["3"]);
    await pageError.getByRole("button", { name: "다시 시도" }).click();
    assert.match(await respond(page, "list", 6, list(4)), /expiry=soon.*cursor=soon-next/);
    await cards.filter({ hasText: "4" }).waitFor();
    assert.deepEqual(await cards.allTextContents(), ["3", "4"]);
    assert.equal(await page.evaluate(() => window.qa.requests.filter(r => r.url.endsWith("/counts")).length), 1);
  } finally {
    await fixture.close();
  }
});

test("independent list and counts failures can be retried without inferring management permission", options, async () => {
  const fixture = await maintenanceFixture(pagePath, stubs, { css });
  try {
    const { page } = fixture;
    await start(page, "ko");
    await respond(page, "counts", 0, { ok: false }, 500);
    const countsAlert = page.getByRole("alert").filter({ hasText: "키핑 건수를 불러오지 못했습니다." });
    await countsAlert.waitFor();
    assert.equal(await page.getByRole("tab", { name: /0건/ }).count(), 0);
    await respond(page, "list", 0, { ok: false }, 500);
    const listAlert = page.getByRole("alert").filter({ hasText: "키핑 목록을 불러오지 못했습니다." });
    await listAlert.waitFor();
    assert.equal(await page.getByText("만료 업무를 확인할 수 없습니다.").count(), 0);
    assert.equal(await page.locator("[data-work-banner=pending]").count(), 0);

    await listAlert.getByRole("button", { name: "다시 시도" }).click();
    await respond(page, "list", 1, list(7, null, false));
    await page.locator('[data-item="7"]').waitFor();
    await countsAlert.locator("..").locator("button[aria-expanded=false]").click();
    await page.getByRole("button", { name: "건수 다시 조회" }).click();
    await respond(page, "counts", 1, { ok: false }, 403);
    await page.getByText("키핑 건수를 볼 권한이 없습니다.").waitFor();
    assert.equal(await countsAlert.count(), 0);
    assert.equal(await page.getByRole("button", { name: "건수 다시 조회" }).count(), 0);
    assert.equal(await page.getByText("만료 업무를 확인할 수 없습니다.").count(), 0);
    assert.equal(await page.locator("[data-work-banner=pending]").count(), 0);
    await page.getByRole("combobox").selectOption("old_activity");
    await respond(page, "list", 2, { ok: false }, 403);
    await page.getByRole("alert").filter({ hasText: "키핑 목록을 볼 권한이 없습니다." }).waitFor();
    assert.equal(await page.locator("[data-item]").count(), 0);
    assert.equal(await listAlert.count(), 0);

    await start(page, "ko");
    await respond(page, "counts", 0, { ok: false }, 500);
    await respond(page, "list", 0, list(8, null, false));
    await countsAlert.locator("..").locator("button[aria-expanded=false]").click();
    await page.getByRole("button", { name: "건수 다시 조회" }).click();
    await respond(page, "counts", 1, { ok: true, counts: { active: 0, closed: 0 } });
    await page.getByRole("tab", { name: "보관 중 키핑 0건" }).waitFor();
    assert.equal(await page.locator("[data-work-banner]").count(), 0);
    assert.equal(await page.getByRole("link", { name: /새 키핑 등록/ }).count(), 0);

    await start(page, "ko");
    await respond(page, "counts", 0, verified(4, 1));
    await page.getByText("만료 키핑 · 4건", { exact: true }).waitFor();
    await respond(page, "list", 0, { ok: false }, 403);
    await page.getByRole("alert").filter({ hasText: "키핑 목록을 볼 권한이 없습니다." }).waitFor();
    assert.equal(await page.locator("[data-work-banner=pending]").count(), 0);
  } finally {
    await fixture.close();
  }
});
