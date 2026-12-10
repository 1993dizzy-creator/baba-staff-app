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
    await page.getByRole("alert").filter({ hasText: "만료 업무를 확인할 수 없습니다." }).waitFor();
    assert.equal(await pending.count(), 0);
    await page.getByRole("button", { name: "다시 시도" }).click();
    await respond(page, "counts", 1, verified(0, 0, 1));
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
