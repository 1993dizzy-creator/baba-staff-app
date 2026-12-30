import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

const pagePath = "app/(protected)/bar/keeping/page.tsx";
const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const css = readFileSync("components/work-banner/WorkBanner.module.css", "utf8");
const day = offset => new Date(Date.now() + 7 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
const version = id => String(id).padStart(32, "a");
const due = (id, offset, extra = {}) => ({ id, customerName: `QA 손님 ${id}`, liquorName: `QA Gin ${id}`, liquorNameKo: null, liquorNameVi: null, liquorSource: "external",
  expiresAt: offset === null ? null : day(offset), ...(offset === null ? {} : { confirm: { id: 1000 + id, version: version(id) } }), ...extra });
const many = (from, count, offset) => Array.from({ length: count }, (_, n) => due(from + n, offset));
const answer = (items, extra = {}) => ({ ok: true, counts: { active: 47, closed: 3 },
  expiryWork: { expired: items.filter(i => i.expiresAt && i.expiresAt < day(0)).length, soon: items.filter(i => i.expiresAt >= day(0)).length, unknown: items.filter(i => !i.expiresAt).length },
  expiryItems: items, expiryCheck: "ok", ...extra });
const verified = (expired, soon, unknown = 0) => answer([...many(100, expired, -3), ...many(300, soon, 5), ...many(500, unknown, null)]);
const rowsOf = page => page.locator("[data-expiry-row]");
async function confirmReply(page, body, status = 200) {
  await page.waitForFunction(() => window.qa.requests.some(r => !r.done && r.url.endsWith("/api/notifications/check")));
  return page.evaluate(({ body, status }) => {
    const r = window.qa.requests.find(r => !r.done && r.url.endsWith("/api/notifications/check")); r.done = true;
    if (body) r.resolve(Response.json(body, { status })); else r.reject(new TypeError("network"));
    return JSON.parse(r.init.body);
  }, { body, status });
}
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
    window.fetch = window.qa.fetch;
    window.mount();
  }, { lang, query });
}

async function respond(page, kind, index, data, status = 200) {
  await page.waitForFunction(({ kind, index }) => window.qa.requests.filter(r => !r.url.includes("/api/notifications/") && r.url.endsWith("/counts") === (kind === "counts")).length > index, { kind, index });
  return page.evaluate(({ kind, index, data, status }) => {
    const request = window.qa.requests.filter(r => !r.url.includes("/api/notifications/") && r.url.endsWith("/counts") === (kind === "counts"))[index];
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
      // One line per keeping: ten at once, the rest on demand; no help text and no common button.
      assert.equal(await rowsOf(page).filter({ visible: true }).count(), 10);
      await page.getByRole("button", { name: lang === "ko" ? "15건 더 보기" : "Xem thêm 15 mục" }).click();
      assert.equal(await rowsOf(page).filter({ visible: true }).count(), 25);
      assert.equal(await banners.first().locator(".description,.actions").count(), 0);
      const href = await rowsOf(page).first().getByRole("link").getAttribute("href");
      assert.match(href, /^\/bar\/keeping\/100\?from=/); assert.match(decodeURIComponent(href.split("from=")[1]), /q=guest/);
      await page.evaluate(() => window.qa.setQuery("status=active&expiry=expired&sort=expiry_soon"));
      const expiredQuery = await respond(page, "list", 2, list(25, "expired-next"));
      assert.match(expiredQuery, /expiry=expired/);
      assert.doesNotMatch(expiredQuery, /cursor=/);
      await page.locator('[data-item="25"]').waitFor();
      await respond(page, "list", 1, list(99));
      assert.equal(await page.locator('[data-item="99"]').count(), 0);
      assert.match(decodeURIComponent((await page.locator('[data-item="25"]').getAttribute("href")).split("from=")[1]), /expiry=expired/);
      assert.equal(await page.getByRole("textbox").inputValue(), "");
      assert.equal(await page.getByRole("combobox").inputValue(), "expiry_soon");

      await page.evaluate(() => window.qa.setQuery("status=active&expiry=soon&sort=expiry_soon"));
      assert.match(await respond(page, "list", 3, list(3)), /expiry=soon/);
      await page.getByRole("button", { name: lang === "ko" ? "전체" : "Tất cả", exact: true }).click();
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
    assert.match(await rowsOf(page).filter({ visible: true }).innerText(), /만료일 확인 필요/);
    assert.equal(await rowsOf(page).getByRole("button").count(), 0, "nothing to confirm without a date");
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
    await banners.nth(1).waitFor();
    await page.evaluate(() => window.qa.setQuery("status=active&expiry=expired&sort=expiry_soon"));
    assert.match(await respond(page, "list", 1, { ok: false }, 500), /expiry=expired/);
    await listError.waitFor();
    assert.equal(await cards.count(), 0);
    assert.equal(await page.getByText("검색 조건에 맞는 키핑술이 없습니다.").count(), 0);
    await listError.getByRole("button", { name: "다시 시도" }).click();
    const expiredRetry = await respond(page, "list", 2, list(2));
    assert.match(expiredRetry, /expiry=expired/);
    assert.doesNotMatch(expiredRetry, /cursor=/);
    await cards.filter({ hasText: "2" }).waitFor();

    await page.evaluate(() => window.qa.setQuery("status=active&expiry=soon&sort=expiry_soon"));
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

test("KEEPING-01: one line per keeping, its own confirmation, and nothing confirmed that the server did not confirm", options, async () => {
  const fixture = await maintenanceFixture(pagePath, stubs, { css });
  try {
    const { page } = fixture;
    const shots = process.env.KEEPING_EXPIRY_SCREENSHOTS;
    if (shots) mkdirSync(shots, { recursive: true });
    const long = due(1, -11, { customerName: "Nguyễn Hoàng Phương Khánh Linh 아주 긴 손님 이름", liquorName: "The Macallan Sherry Oak 18 Years Old 700ml Limited" });
    for (const lang of ["ko", "vi"]) for (const width of [320, 390]) {
      const ko = lang === "ko", name = ko ? /^확인: / : /^Đã xem: /;
      const items = [long, due(2, -1), due(3, 0), due(4, null)];
      await start(page, lang); await page.setViewportSize({ width, height: 740 });
      await respond(page, "list", 0, list(1)); await respond(page, "counts", 0, answer(items));
      const pending = page.locator("[data-work-banner=pending]"), row = id => page.locator(`[data-expiry-row="${id}"]`);
      await row(1).waitFor({ state: "attached" });
      for (let left = await page.locator("[data-work-banner] button[aria-expanded=false]").count(); left > 0; left--) await page.locator("[data-work-banner] button[aria-expanded=false]").first().click();
      if (shots) await page.screenshot({ path: `${shots}/bar-${lang}-${width}.png` });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${lang} ${width}`);
      const box = async locator => locator.evaluate(n => { const r = n.getBoundingClientRect(); return { h: r.height, w: r.width, right: r.right, cut: n.scrollWidth > n.clientWidth }; });
      for (const id of [1, 2, 3]) {
        const [link, button] = [await box(row(id).getByRole("link")), await box(row(id).getByRole("button"))];
        assert.ok(link.h >= 44 && link.h < 60 && button.h >= 44 && button.w >= 44 && button.right <= width, JSON.stringify([link, button]));
      }
      assert.ok((await box(row(1).locator("[data-expiry-customer]"))).cut, "a long name is cut with an ellipsis");
      const shown = await row(1).getByRole("link").evaluate(n => { const l = n.getBoundingClientRect(), e = n.lastElementChild.getBoundingClientRect(); return [n.lastElementChild.textContent, e.right <= l.right + 0.5]; });
      assert.ok(shown[1], "the date is never cut"); assert.match(shown[0], ko ? / · 만료$/ : / · Hết hạn$/);
      const parts = [(await box(row(1).locator("[data-expiry-customer]"))).w, (await box(row(1).locator("[data-expiry-liquor]"))).w];
      assert.ok(parts.every(w => w >= 24), `something of both names stays: ${lang} ${width} ${parts}`);
      assert.equal(await row(4).getByRole("button").count(), 0);

      // Confirm: one request, no navigation, the row leaves, the counts are read again.
      const query = await page.evaluate(() => window.qa.query);
      await row(2).getByRole("button", { name }).evaluate(b => { b.click(); b.click(); });
      assert.equal(await row(1).getByRole("button").isDisabled(), true);
      assert.deepEqual(await confirmReply(page, { ok: true, available: true, already: false, check: { at: "2026-12-30T10:00:00Z", by: "QA" } }), { id: 1002, typeCode: "bar.keeping_expiry", version: version(2) });
      await row(2).waitFor({ state: "detached" });
      assert.equal(await page.evaluate(() => window.qa.requests.filter(r => r.url.endsWith("/api/notifications/check")).length), 1);
      assert.equal(await page.evaluate(() => window.qa.query), query);
      await respond(page, "counts", 1, answer(items.filter(i => i.id !== 2)));
      await page.getByRole("status").filter({ hasText: ko ? "확인 처리했습니다" : "Đã ghi nhận" }).waitFor();
      assert.match(await pending.first().innerText(), ko ? /만료 키핑 · 1건/ : /đã hết hạn · 1 mục/);
      assert.ok(await row(1).isVisible(), "the open banner stays open");
      if (shots) await page.screenshot({ path: `${shots}/bar-${lang}-${width}-confirmed.png` });

      // Refused, changed, not available, unknown: the row stays.
      let reads = 2;
      for (const [body, status] of [[{ ok: false, code: "FORBIDDEN" }, 403], [{ ok: false, code: "VERSION_CONFLICT" }, 409], [{ ok: true, available: false }, 200], [null, 0]]) {
        await row(1).getByRole("button").click(); await confirmReply(page, body, status);
        await page.getByRole("alert").filter({ hasText: /./ }).first().waitFor();
        await respond(page, "counts", reads++, answer(items.filter(i => i.id !== 2)));
        assert.ok(await row(1).isVisible(), String(status));
      }
      // The last ones: no banner left.
      await row(1).getByRole("button").click(); await confirmReply(page, { ok: true, available: true, already: true, check: null }); await respond(page, "counts", reads++, answer([due(3, 0)]));
      await row(3).getByRole("button").click(); await confirmReply(page, { ok: true, available: true, already: false, check: null });
      await respond(page, "counts", reads++, answer([], { expiryWork: { expired: 2, soon: 1, unknown: 0 } }));
      await page.waitForFunction(() => !document.querySelector("[data-work-banner]"));
    }

    // BAR staff and a DB without confirmations: the same lines without a button. Unread confirmations: said, all lines stay.
    const plain = [due(1, -1), due(2, 3)].map(({ confirm, ...item }) => { assert.ok(confirm); return item; });
    for (const [expiryCheck, failure] of [["none", 0], ["unsupported", 0], ["failed", 1]]) {
      await start(page, "ko"); await respond(page, "list", 0, list(1)); await respond(page, "counts", 0, answer(plain, { expiryCheck }));
      await rowsOf(page).first().waitFor({ state: "attached" });
      assert.deepEqual([await rowsOf(page).count(), await rowsOf(page).locator("button").count(), await page.locator("[data-work-banner=failure]").count()], [2, 0, failure], expiryCheck);
    }
    await page.locator("[data-work-banner=failure] button[aria-expanded]").click();
    await page.getByRole("button", { name: "다시 시도" }).click();
    await respond(page, "counts", 1, answer([due(1, -1)]));
    await page.locator("[data-work-banner=failure]").waitFor({ state: "detached" });
    assert.equal(await rowsOf(page).count(), 1);
  } finally {
    await fixture.close();
  }
});

test("KEEPING-01: 전체 | 만료 | 만료 예정 finds the due keepings also when all are confirmed and no banner is left", options, async () => {
  const fixture = await maintenanceFixture(pagePath, stubs, { css });
  try {
    const { page } = fixture;
    const shots = process.env.KEEPING_EXPIRY_SCREENSHOTS;
    if (shots) mkdirSync(shots, { recursive: true });
    const query = () => page.evaluate(() => Object.fromEntries(new URLSearchParams(window.qa.query)));
    for (const lang of ["ko", "vi"]) for (const width of [320, 390]) {
      const labels = lang === "ko" ? ["전체", "만료", "만료 예정"] : ["Tất cả", "Hết hạn", "Sắp hết hạn"];
      const group = page.getByRole("group", { name: lang === "ko" ? "만료 상태" : "Tình trạng hạn" });
      const buttons = group.getByRole("button"), pressed = () => buttons.evaluateAll(all => all.map(b => b.getAttribute("aria-pressed") === "true"));
      await start(page, lang, "status=active&q=guest&zone=B1&sort=old_activity&cursor=stale"); await page.setViewportSize({ width, height: 740 });
      await respond(page, "list", 0, list(1));
      await buttons.first().waitFor();
      assert.deepEqual(await buttons.allInnerTexts(), labels, "no number before it is known");
      // Everything confirmed: nothing to check, but 125 + 30 are still due.
      await respond(page, "counts", 0, answer([], { expiryWork: { expired: 125, soon: 30, unknown: 0 } }));
      await group.getByText("125").waitFor();
      assert.equal(await page.locator("[data-work-banner]").count(), 0);
      assert.deepEqual((await buttons.allInnerTexts()).map(text => text.replace(/\s+/g, " ")), [labels[0], `${labels[1]} 125`, `${labels[2]} 30`]);
      assert.deepEqual(await pressed(), [true, false, false]);
      const boxes = await buttons.evaluateAll(all => all.map(b => ({ h: b.offsetHeight, cut: b.scrollWidth > b.clientWidth })));
      assert.ok(boxes.every(b => b.h >= 44 && !b.cut), JSON.stringify(boxes));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${lang} ${width}`);

      await buttons.nth(1).click();
      assert.match(await respond(page, "list", 1, list(25, "expired-next")), /expiry=expired/);
      await page.locator('[data-item="25"]').waitFor();
      assert.deepEqual(await query(), { status: "active", q: "guest", zone: "B1", sort: "old_activity", expiry: "expired" });
      assert.deepEqual(await pressed(), [false, true, false]);
      assert.match(decodeURIComponent((await page.locator('[data-item="25"]').getAttribute("href")).split("from=")[1]), /expiry=expired/);
      if (shots) await page.screenshot({ path: `${shots}/filter-${lang}-${width}.png` });
      await page.getByRole("button", { name: lang === "ko" ? "더 보기" : "Xem thêm", exact: true }).click();
      assert.match(await respond(page, "list", 2, list(26)), /expiry=expired.*cursor=expired-next/);
      await page.locator('[data-item="26"]').waitFor();
      await page.getByRole("combobox").selectOption("expiry_soon");
      assert.match(await respond(page, "list", 3, list(27)), /sort=expiry_soon.*expiry=expired|expiry=expired.*sort=expiry_soon/);

      await buttons.nth(2).click();
      const soon = await respond(page, "list", 4, list(null));
      assert.match(soon, /expiry=soon/); assert.doesNotMatch(soon, /cursor=/);
      await buttons.first().click();
      assert.doesNotMatch(await respond(page, "list", 5, list(1)), /expiry=/);
      assert.deepEqual(await query(), { status: "active", q: "guest", zone: "B1", sort: "expiry_soon" });
      await buttons.nth(1).click(); await respond(page, "list", 6, list(25));
      await page.getByRole("tab").nth(1).click();
      assert.doesNotMatch(await respond(page, "list", 7, list(5)), /expiry=/);
      await group.waitFor({ state: "detached" });
      assert.equal(await page.evaluate(() => window.qa.requests.filter(r => r.url.endsWith("/counts")).length), 1, "one read of the counts");
    }

    // To check and really due are two numbers. Without the right to the due work the filter stays, without numbers.
    await start(page, "ko"); await respond(page, "list", 0, list(1));
    await respond(page, "counts", 0, answer([due(1, -1)], { expiryWork: { expired: 4, soon: 0, unknown: 0 } }));
    await page.getByText("만료 키핑 · 1건", { exact: true }).waitFor();
    assert.deepEqual((await page.getByRole("group", { name: "만료 상태" }).getByRole("button").allInnerTexts()).map(text => text.replace(/\s+/g, " ")), ["전체", "만료 4", "만료 예정 0"]);
    await start(page, "ko"); await respond(page, "list", 0, list(1, null, false));
    await respond(page, "counts", 0, { ok: true, counts: { active: 5, closed: 0 } });
    await page.getByRole("tab", { name: "보관 중 키핑 5건" }).waitFor();
    assert.deepEqual(await page.getByRole("group", { name: "만료 상태" }).getByRole("button").allInnerTexts(), ["전체", "만료", "만료 예정"]);
  } finally {
    await fixture.close();
  }
});
