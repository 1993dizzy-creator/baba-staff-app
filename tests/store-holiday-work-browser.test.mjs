import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";
import { buildHolidayManifest } from "../lib/store-settings/holidays-data.ts";
import { getVietnamHolidayChoices } from "../lib/store-settings/vietnam-holiday-calendar.ts";

const css = readFileSync("components/work-banner/WorkBanner.module.css", "utf8");
const stubs = {
  "@/lib/styles/ui": ts.transpileModule(readFileSync("lib/styles/ui.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText,
  "@/components/Container": "module.exports=({children})=>children;",
  "@/components/notifications/NotificationSettingsTab": "module.exports=()=>null;",
};
const storeUrl = "/api/admin/store-settings";
const yearUrl = year => `${storeUrl}/holidays?year=${year}`;
const missing = (year, mutate = true) => ({ ok: true, year, calendar: null, holidays: [], capabilities: { mutate } });
const prepared = (year, name = `QA ${year}`, mutate = true) => ({
  ...missing(year, mutate),
  calendar: { year, countryCode: "VN" },
  holidays: [{
    id: 1, holidayDate: `${year}-01-01`, holidayGroup: "NEW_YEAR",
    nameKo: name, nameVi: name, internalPayMultiplier: null,
  }],
});
const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const dayButton = (dialog, date) => dialog.getByRole("button", { name: date, exact: true });
const pressed = async button => (await button.getAttribute("aria-pressed")) === "true";

async function checkHolidayRows(list, width, expected) {
  const rows = await list.getByRole("listitem").evaluateAll(nodes => nodes.map(row => {
    const [date, name, control] = row.children;
    const target = control?.tagName === "BUTTON" ? control : null;
    const status = target?.firstElementChild ?? control;
    const box = row.getBoundingClientRect();
    const rowStyle = getComputedStyle(row);
    const nameStyle = getComputedStyle(name);
    const statusStyle = status && getComputedStyle(status);
    return {
      fits: box.left >= 0 && box.right <= innerWidth,
      height: box.height,
      background: rowStyle.backgroundColor,
      lines: Math.round((name.getBoundingClientRect().height - 8) / parseFloat(nameStyle.lineHeight)),
      layout: [date.getBoundingClientRect().width, rowStyle.padding,
        nameStyle.fontFamily, nameStyle.fontSize, nameStyle.fontWeight, nameStyle.lineHeight],
      target: target && [target.offsetWidth, target.offsetHeight],
      gap: status && Math.round(box.right - status.getBoundingClientRect().right),
      status: status && [status.offsetWidth, status.offsetHeight, statusStyle.borderRadius,
        statusStyle.backgroundColor, statusStyle.color, statusStyle.borderColor, statusStyle.fontWeight, statusStyle.fontSize],
      label: status?.textContent,
    };
  }));
  assert.equal(await list.evaluate(() => innerWidth), width);
  assert.ok(rows.length >= 3);
  for (const row of rows) {
    assert.equal(row.fits, true);
    assert.deepEqual(row.layout, rows[0].layout);
    assert.deepEqual(row.layout.slice(0, 2), [44, "0px 8px"]);
    assert.equal(row.background, row.label === "X" ? "rgb(238, 240, 243)" : "rgb(255, 255, 255)");
    assert.ok(row.height >= 44);
    if (row.lines <= 2) assert.equal(row.height, 44);
    if (row.target) assert.deepEqual(row.target, [48, 44]);
    if (!row.status) continue;
    assert.equal(row.gap, 11);
    assert.deepEqual(row.status.slice(0, 3), [42, 18, "999px"]);
    assert.deepEqual(row.status.slice(3), row.label === "200%"
      ? ["rgb(17, 24, 39)", "rgb(255, 255, 255)", "rgb(17, 24, 39)", "800", "11px"]
      : ["rgb(255, 255, 255)", "rgb(55, 65, 81)", "rgb(209, 213, 219)", "800", "11px"]);
  }
  assert.deepEqual(new Set(rows.map(row => row.label)), new Set(expected));
}

async function run(fn, { lang = "ko", date = "2026-10-31T17:00:00Z", width = 320, role = "owner" } = {}) {
  const { page, close } = await maintenanceFixture("app/(protected)/admin/settings/store/page.tsx", stubs, { css });
  try {
    await page.setViewportSize({ width, height: 850 });
    await page.clock.setFixedTime(new Date(date));
    await page.evaluate(({ lang, role }) => {
      window.qa.lang = lang;
      localStorage.setItem("baba_user", JSON.stringify({ id: 1, role }));
      window.fetch = window.qa.fetch;
      window.mount();
    }, { lang, role });
    async function request(index, url, method = "GET") {
      await page.waitForFunction(index => !!window.qa.requests[index], index);
      const actual = await page.evaluate(index => {
        const { url, init } = window.qa.requests[index];
        return [url, init?.method ?? "GET", init?.body ? JSON.parse(init.body) : null];
      }, index);
      assert.deepEqual(actual.slice(0, 2), [url, method]);
      return actual[2];
    }
    const reply = (index, data, status = 200) => page.evaluate(({ index, data, status }) => {
      window.qa.requests[index].resolve(Response.json(data, { status }));
    }, { index, data, status });
    const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const count = () => page.evaluate(() => window.qa.requests.length);
    const holidays = page.getByRole("button", { name: lang === "ko" ? "공휴일" : "Ngày lễ", exact: true });
    const next = page.getByRole("button", { name: lang === "ko" ? "다음 연도" : "Năm sau", exact: true });
    const previous = page.getByRole("button", { name: lang === "ko" ? "이전 연도" : "Năm trước", exact: true });
    const banner = page.locator('[data-work-banner="pending"]');
    const account = profiles => page.evaluate(profiles => {
      for (const profile of profiles) {
        localStorage.setItem("baba_user", JSON.stringify(profile));
        window.dispatchEvent(new Event("baba_user_updated"));
      }
    }, profiles);
    await request(0, storeUrl);
    await reply(0, { ok: true, overview: { businessDate: "2026-10-31", current: null, scheduled: null }, capabilities: { mutate: true, audit: false } });
    await holidays.click();
    await fn({ page, request, reply, frame, count, banner, next, previous, account, holidays });
  } finally {
    await close();
  }
}

for (const lang of ["ko", "vi"]) {
  test(`${lang}: Vietnam November midnight, verified reminder, no duplicate read, and card focus at 320px`, options, async () => {
    await run(async ({ page, request, reply, frame, count, banner, next }) => {
      await request(1, yearUrl(2026));
      await request(2, yearUrl(2027));
      await next.click();
      await reply(2, missing(2027));
      await banner.waitFor();
      await reply(1, prepared(2026, "Stale year"));
      const gap = async () => {
        const box = await banner.boundingBox();
        const card = await page.getByTestId("holiday-year-card").boundingBox();
        return Math.round(card.y - box.y - box.height);
      };
      assert.equal(await gap(), 12);
      await banner.locator("button[aria-expanded=false]").press("Enter");
      assert.equal(await gap(), 12);
      assert.equal(await count(), 3);
      const action = banner.locator(".actions").getByRole("button");
      await action.press("Enter");
      await page.waitForFunction(() => document.activeElement.tagName === "SECTION" &&
        document.activeElement.tabIndex === -1 && document.activeElement.innerText.includes("2027"));
      await frame();
      assert.equal(await count(), 3);
      assert.equal(await page.getByRole("dialog").count(), 0);
      const prepare = page.getByRole("button", { name: lang === "ko" ? "2027년 공휴일 준비" : "Chuẩn bị ngày lễ năm 2027", exact: true });
      await prepare.click();
      const dialog = page.getByRole("dialog");
      await dialog.waitFor();
      const submit = dialog.getByRole("button", { name: lang === "ko" ? "준비 완료" : "Hoàn tất chuẩn bị", exact: true });
      for (const day of [3, 5, 6, 7, 8]) await dayButton(dialog, `2027-02-0${day}`).click();
      await dayButton(dialog, "2027-09-01").click();
      const second = dayButton(dialog, "2027-09-02");
      assert.equal(await pressed(second), false);
      await second.click();
      assert.equal(await pressed(second), true);
      assert.equal(await submit.isEnabled(), true);
      await dayButton(dialog, "2027-02-03").click();
      await dayButton(dialog, "2027-02-09").click();
      await dialog.getByText(lang === "ko" ? "5일 선택" : "Đã chọn 5 ngày", { exact: true }).waitFor();
      assert.equal(await submit.isEnabled(), true);
      assert.equal(await count(), 3);
      assert.equal(await page.getByText("Stale year", { exact: true }).count(), 0);
      const box = await banner.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= 320);
      assert.equal(await page.getByText(lang === "ko" ? /아직 2027년 공휴일이 준비되지/ : /Chưa chuẩn bị ngày lễ năm 2027/).count(), 0);
      await submit.click();
      assert.deepEqual(await request(3, storeUrl + "/holidays/prepare-year", "POST"),
        { year: 2027, tetDates: getVietnamHolidayChoices(2027).tetOptions[0].dates,
          nationalDates: ["2027-09-01", "2027-09-02"],
          premiumDates: buildHolidayManifest(2027, "before1", "before").map(row => row.date) });
      await reply(3, { ok: false, code: "SCHEMA_UNAVAILABLE" }, 503);
      await dialog.getByText(lang === "ko" ? /운영 DB 적용 후/ : /sau khi cập nhật cơ sở dữ liệu/).waitFor();
    }, { lang });
  });
}

test("season starts at Vietnam midnight and the initial year rolls over by the same calendar", options, async () => {
  await run(async ({ request, reply, frame, count, banner }) => {
    await request(1, yearUrl(2026));
    await reply(1, prepared(2026));
    await frame();
    assert.equal(await count(), 2);
    assert.equal(await banner.count(), 0);
  }, { date: "2026-10-31T16:59:59Z" });
  await run(async ({ request, reply, frame, count }) => {
    await request(1, yearUrl(2027));
    await reply(1, missing(2027));
    await frame();
    assert.equal(await count(), 2);
  }, { date: "2026-12-31T17:00:00Z" });
});

test("malformed and failed reads stay unavailable; year and account round trips discard late results", options, async () => {
  await run(async ({ page, request, reply, frame, count, banner, next, previous, account }) => {
    await request(1, yearUrl(2026));
    await request(2, yearUrl(2027));
    await reply(2, { ...missing(2027), holidays: prepared(2027).holidays });
    await page.getByText(/2027년 공휴일 상태를 확인할 수 없습니다/).waitFor();
    assert.equal(await banner.count(), 0);
    await next.click();
    await request(3, yearUrl(2027));
    await previous.click();
    await request(4, yearUrl(2026));
    await reply(1, prepared(2026, "Old selected"));
    await reply(4, prepared(2026, "Current selected"));
    await page.getByText("Current selected", { exact: true }).waitFor();
    assert.equal(await page.getByText("Old selected", { exact: true }).count(), 0);
    await account([{ id: 2, role: "master" }, { id: 1, role: "owner" }]);
    await request(5, yearUrl(2026));
    await request(6, yearUrl(2027));
    await reply(5, prepared(2026, "Latest account"));
    await reply(6, missing(2027, false));
    const reminder = page.locator('[data-work-banner="info"]').filter({ hasText: "2027년 공휴일 준비 필요" });
    await reminder.waitFor();
    await reply(3, missing(2027, true));
    await frame();
    assert.equal(await banner.count(), 0);
    assert.equal(await reminder.locator(".actions button").count(), 0);
    await next.click();
    assert.equal(await page.getByRole("button", { name: "2027년 공휴일 준비", exact: true }).count(), 0);
    assert.equal(await count(), 7);
  });
});

async function openPrepare(page, banner) {
  await banner.locator("button[aria-expanded=false]").click();
  await banner.locator(".actions").getByRole("button").click();
  await page.getByRole("button", { name: "2028년 공휴일 준비", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const submit = dialog.getByRole("button", { name: "준비 완료", exact: true });
  assert.equal(await submit.isEnabled(), true);
  for (const date of getVietnamHolidayChoices(2028).tetOptions[0].dates) {
    await dayButton(dialog, date).click();
  }
  await dayButton(dialog, "2028-09-01").click();
  await dayButton(dialog, "2028-09-02").click();
  await submit.click();
}

for (const lang of ["ko", "vi"]) for (const width of [320, 400, 1280]) {
  test(`${lang} ${width}px: square date toggles and initial daily premiums survive the saved calendar read`, options, async () => {
    await run(async ({ page, request, reply, next }) => {
      await request(1, yearUrl(2026));
      await request(2, yearUrl(2027));
      const capture = process.env.HOLIDAY_CAPTURE_DIR;
      await reply(1, { ...prepared(2026), holidays: [
        { id: 1, holidayDate: "2026-01-01", holidayGroup: "NEW_YEAR", nameKo: "신정",
          nameVi: "Tết Dương lịch", internalPayMultiplier: null },
        ...toggleYear(2026, true).holidays,
      ] });
      await reply(2, missing(2027));
      const legacy = page.getByTestId("holiday-list");
      await legacy.waitFor();
      await checkHolidayRows(legacy, width, ["200%", "X"]);
      assert.equal(await legacy.getByRole("button").count(), 2);
      assert.equal(await legacy.locator("[data-premium]").textContent(), "200%");
      if (capture) await page.screenshot({ path: join(capture, `${lang}-${width}-2026.png`) });
      await next.click();
      await page.getByRole("button", { name: lang === "ko" ? "2027년 공휴일 준비" : "Chuẩn bị ngày lễ năm 2027", exact: true }).click();
      const dialog = page.getByRole("dialog");
      const dateControls = dialog.getByRole("button", { name: /^2027-/ });
      assert.equal(await dateControls.count(), 10);
      assert.equal(await dialog.locator('input[type="checkbox"], input[type="radio"]').count(), 0);
      assert.ok((await dateControls.evaluateAll(nodes => nodes.map(node => {
        const box = node.getBoundingClientRect();
        return [box.width, box.height, box.left, box.right, node.textContent];
      }))).every(([w, h, left, right, label]) => w === 44 && h === 44 && left >= 0 && right <= width && /^\d{2}$/.test(label)));

      for (const date of getVietnamHolidayChoices(2027).tetOptions[0].dates) await dayButton(dialog, date).click();
      const national = dayButton(dialog, "2027-09-02");
      await national.click();
      await dayButton(dialog, "2027-09-01").click();
      const submit = dialog.getByRole("button", { name: lang === "ko" ? "준비 완료" : "Hoàn tất chuẩn bị", exact: true });
      assert.equal(await submit.isEnabled(), true);
      assert.equal(await national.evaluate(node => getComputedStyle(node).backgroundColor), "rgb(17, 24, 39)");
      assert.equal(await national.evaluate(node => getComputedStyle(node).color), "rgb(255, 255, 255)");
      await national.click();
      await dayButton(dialog, "2027-09-03").click();
      assert.equal(await pressed(national), false);
      assert.equal(await submit.isEnabled(), true);
      await dayButton(dialog, "2027-09-03").click();
      await national.click();

      const premiums = dialog.getByTestId("holiday-prepare-premiums");
      const buttons = premiums.getByRole("button");
      assert.equal(await buttons.count(), 13);
      assert.deepEqual(await buttons.allTextContents(), Array(13).fill("200%"));
      const single = premiums.getByRole("button", { name: /^01\/01/ });
      const multi = premiums.getByRole("button", { name: /^02\/05/ });
      assert.equal(await pressed(single), true);
      assert.equal(await single.locator("span").evaluate(node => getComputedStyle(node).backgroundColor), "rgb(17, 24, 39)");
      await single.click({ position: { x: 24, y: 5 } });
      assert.equal(await pressed(single), false);
      assert.equal(await single.textContent(), "X");
      assert.equal(await single.locator("span").evaluate(node => getComputedStyle(node).backgroundColor), "rgb(255, 255, 255)");
      await single.click();
      await multi.click();
      await dayButton(dialog, "2027-02-05").click();
      await dayButton(dialog, "2027-02-05").click();
      assert.equal(await pressed(multi), false);
      await checkHolidayRows(premiums.getByRole("list"), width, ["200%", "X"]);
      if (capture) {
        await dialog.getByRole("heading").first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(capture, `${lang}-${width}-dates.png`) });
        await premiums.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(capture, `${lang}-${width}-premium.png`) });
        await submit.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(capture, `${lang}-${width}-save.png`) });
      }
      await submit.click();
      const payload = await request(3, storeUrl + "/holidays/prepare-year", "POST");
      assert.deepEqual(payload, { year: 2027, tetDates: getVietnamHolidayChoices(2027).tetOptions[0].dates.filter(date => date !== "2027-02-05").concat("2027-02-05"),
        nationalDates: ["2027-09-01", "2027-09-02"],
        premiumDates: buildHolidayManifest(2027, "before1", "before").map(row => row.date).filter(date => date !== "2027-02-05") });
      await reply(3, { ok: true });
      await request(4, yearUrl(2027));
      await reply(4, { ...prepared(2027), holidays: [],
        calendar: { year: 2027, countryCode: "VN", draft: true, needsReview: true,
          babaSelection: { rows: buildHolidayManifest(2027, "before1", "before"), premiumDates: payload.premiumDates } },
        review: { available: true, reviews: [] },
      });
      await dialog.waitFor({ state: "detached" });
      const registered = page.getByTestId("baba-holiday-list");
      await checkHolidayRows(registered, width, ["200%", "X"]);
      const registeredSingle = registered.getByRole("button", { name: /^01\/01/ });
      assert.equal(await pressed(registeredSingle), true);
      assert.equal(await pressed(registered.getByRole("button", { name: /^02\/05/ })), false);
      assert.equal(await registered.locator("input").count(), 0);
      const review = page.locator("#holiday-official-review");
      const reviewToggle = review.locator("button[aria-expanded]");
      const banner = page.getByTestId("holiday-banners");
      async function checkMobileLayout() {
        const card = page.getByTestId("holiday-year-card");
        const bannerBox = await banner.boundingBox();
        assert.equal(Math.round((await card.boundingBox()).y - bannerBox.y - bannerBox.height), 12);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
      assert.equal(await reviewToggle.getAttribute("aria-expanded"), "false");
      assert.equal(await review.locator('[data-work-banner="info"]').count(), 1);
      assert.ok(await review.locator("strong").evaluate(title =>
        title.getBoundingClientRect().height <= parseFloat(getComputedStyle(title).lineHeight) + 1));
      assert.equal(await page.locator('[data-work-banner="pending"]').count(), 0);
      const guidance = review.getByText(lang === "ko" ? /확인 담당 · GPT/ : /Phụ trách xác minh · GPT/);
      assert.equal(await guidance.isVisible(), false);
      assert.equal(await page.locator('input[type="url"]').count(), 0);
      await checkMobileLayout();
      if (capture) await page.screenshot({ path: join(capture, `${lang}-${width}-schedule.png`) });
      await reviewToggle.click();
      await guidance.waitFor();
      await review.getByText(lang === "ko" ? /사용자 추가 조치 · 없음/ : /Người dùng không cần thao tác thêm/).waitFor();
      await checkMobileLayout();
      if (capture) await page.screenshot({ path: join(capture, `${lang}-${width}-pending-details.png`) });
      await reviewToggle.click();
      const maintenance = page.getByRole("button", { name: lang === "ko" ? "공식 일정 유지관리" : "Quản lý lịch chính thức" });
      assert.equal(await maintenance.count(), 0);
      assert.equal(await page.locator("dialog").count(), 0);
      await registeredSingle.click();
      assert.deepEqual(await request(5, storeUrl + "/holidays", "POST"), { year: 2027, date: "2027-01-01", selected: false });
      await reply(5, { ok: true });
      await request(6, yearUrl(2027));
      const rows = buildHolidayManifest(2027, "before1", "before");
      await reply(6, { ...prepared(2027),
        calendar: { year: 2027, countryCode: "VN", confirmed: true, needsReview: false, sourceUrl: "https://example.test/official",
          sourcePublishedAt: "2026-12-01", confirmedAt: "2026-12-05T01:00:00Z", confirmedBy: 1,
          babaSelection: { rows, premiumDates: payload.premiumDates.filter(date => date !== "2027-01-01") } },
        holidays: rows.map((row, id) => ({ id: id + 1, holidayDate: row.date, holidayGroup: row.code,
          nameKo: row.nameKo, nameVi: row.nameVi, internalPayMultiplier: null })),
        review: { available: true, reviews: [] },
      });
      const official = page.getByTestId("official-holiday-review-dates");
      assert.equal(await official.isVisible(), false);
      await reviewToggle.click();
      await official.waitFor();
      await checkMobileLayout();
      assert.equal(await review.getByRole("link").getAttribute("href"), "https://example.test/official");
      assert.equal(await review.locator("form").count(), 0);
      assert.equal(await maintenance.count(), 0);
      assert.equal(await page.locator("dialog").count(), 0);
      await checkHolidayRows(official, width, [undefined]);
      await checkHolidayRows(registered, width, ["200%", "X"]);
      if (capture) {
        await page.screenshot({ path: join(capture, `${lang}-${width}-2027-official.png`) });
        await registered.getByRole("listitem").first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(capture, `${lang}-${width}-2027-baba.png`) });
      }
    }, { lang, width });
  });
}

test("successful prepare and concurrent 409 both require a GET to establish the year state", options, async () => {
  for (const status of [200, 409, 500]) {
    await run(async ({ page, request, reply, frame, count, banner }) => {
      await request(1, yearUrl(2027));
      await request(2, yearUrl(2028));
      await reply(1, prepared(2027));
      await reply(2, missing(2028));
      await openPrepare(page, banner);
      const sent = await request(3, storeUrl + "/holidays/prepare-year", "POST");
      assert.equal(sent.year, 2028);
      assert.equal(await banner.count(), 0);
      await reply(3, status === 200 ? { ok: true, year: 2028 }
        : { ok: false, code: status === 409 ? "YEAR_ALREADY_EXISTS" : "STORE_HOLIDAYS_PREPARE_FAILED" }, status);
      if (status !== 200) {
        await page.getByRole("dialog").waitFor();
        await page.getByRole("button", { name: "취소", exact: true }).click();
        await frame();
        assert.equal(await count(), 4);
        await page.getByRole("button", { name: "다시 조회", exact: true }).click();
      }
      await request(4, yearUrl(2028));
      assert.equal(await page.getByTestId("holiday-list").count(), 0);
      await reply(4, status === 500 ? missing(2028) : prepared(2028));
      if (status === 500) await banner.waitFor();
      else {
        await page.getByTestId("holiday-list").waitFor();
        assert.equal(await banner.count(), 0);
      }
      assert.equal(await count(), 5);
    }, { date: "2027-10-31T17:00:00Z" });
  }
});

test("next-year GET 401 uses the existing session expiry path", options, async () => {
  await run(async ({ page, request, reply }) => {
    await request(1, yearUrl(2026));
    await request(2, yearUrl(2027));
    await reply(1, prepared(2026));
    page.once("dialog", dialog => dialog.accept());
    await reply(2, { ok: false }, 401);
    await page.waitForURL("**/login");
    assert.equal(await page.evaluate(() => localStorage.getItem("baba_user")), null);
  });
});

test("an old prepare callback cannot revive work after account and holiday tab reentry", options, async () => {
  await run(async ({ page, request, reply, frame, count, banner, account, holidays, next }) => {
    await request(1, yearUrl(2027));
    await request(2, yearUrl(2028));
    await reply(1, prepared(2027));
    await reply(2, missing(2028));
    await openPrepare(page, banner);
    await request(3, storeUrl + "/holidays/prepare-year", "POST");
    await account([{ id: 2, role: "master" }]);
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await page.getByRole("button", { name: "운영시간", exact: true }).click();
    await holidays.click();
    await request(6, yearUrl(2027));
    await request(7, yearUrl(2028));
    await reply(6, prepared(2027));
    await reply(7, missing(2028, false));
    await page.locator('[data-work-banner="info"]').filter({ hasText: "2028년 공휴일 준비 필요" }).waitFor();
    await account([{ id: 1, role: "owner" }]);
    await request(8, yearUrl(2027));
    await reply(8, prepared(2027));
    await next.click();
    await frame();
    assert.equal(await count(), 9);
    assert.equal(await banner.count(), 0);
    await reply(3, { ok: true, year: 2028 });
    const retry = page.getByRole("button", { name: "다시 조회", exact: true });
    await retry.waitFor();
    assert.equal(await count(), 9);
    assert.equal(await banner.count(), 0);
    await retry.click();
    await request(9, yearUrl(2028));
    await reply(9, { ...prepared(2028), holidays: [] });
    await page.getByText("공휴일 정보를 불러오지 못했습니다.", { exact: true }).waitFor();
    assert.equal(await banner.count(), 0);
    await retry.click();
    await request(10, yearUrl(2028));
    await reply(10, prepared(2028));
    await page.getByText("QA 2028", { exact: true }).waitFor();
    assert.equal(await count(), 11);
  }, { date: "2027-10-31T17:00:00Z" });
});

const toggleYear = (year, selected = false) => ({
  ...prepared(year),
  holidays: ["09-01", "09-02"].map((date, index) => ({
    id: 20 + index, holidayDate: `${year}-${date}`, holidayGroup: "NATIONAL_DAY",
    nameKo: "국경일", nameVi: "Quốc khánh", internalPayMultiplier: selected && index === 0 ? 2 : null,
  })),
});

test("empty and all-X saved schedules clear the reminder even when official review is unavailable or stale", options, async () => {
  const rows = buildHolidayManifest(2027, "before1", "before");
  for (const [selectedRows, reviewAvailable, status] of [
    [[], false, /확인 이력 조회 불가/],
    [rows, true, /GPT 확인 대기/],
  ]) {
    await run(async ({ page, request, reply, next, banner, count }) => {
      await request(1, yearUrl(2026));
      await request(2, yearUrl(2027));
      await reply(1, prepared(2026));
      await reply(2, {
        ...missing(2027),
        calendar: { year: 2027, countryCode: "VN", confirmed: true, needsReview: true,
          sourceUrl: "https://example.test/older-source", sourcePublishedAt: "2026-11-01",
          confirmedAt: "2026-11-02T01:00:00Z", confirmedBy: 1,
          babaSelection: { rows: selectedRows, premiumDates: [] } },
        review: { available: reviewAvailable, reviews: [] },
      });
      await next.click();
      await page.locator("#holiday-official-review").getByRole("button", { name: status }).waitFor();
      assert.equal(await banner.count(), 0);
      assert.equal(await page.getByRole("button", { name: /2027년 공휴일 준비/ }).count(), 0);
      assert.equal(await page.getByText(/일정 불일치/).count(), 0);
      const selections = page.getByRole("region", { name: "BABA 선택 일정" });
      await selections.waitFor();
      assert.equal(await selections.getByText("X", { exact: true }).count(), selectedRows.length);
      assert.equal(await count(), 3);
    }, { date: "2026-12-01T05:00:00Z" });
  }
});

for (const [lang, role] of [["ko", "owner"], ["vi", "owner"], ["ko", "master"], ["vi", "master"]]) {
  test(`${lang} ${role}: a recorded official difference shows evidence without becoming a task`, options, async () => {
    await run(async ({ page, request, reply, count }) => {
      const year = 2028;
      const source = "https://example.test/official";
      const draft = {
        ...prepared(year, "QA draft"),
        calendar: { year, countryCode: "VN", confirmed: false, needsReview: true },
        review: { available: true, reviews: [{
          id: 1, source_url: source, source_published_at: "2027-12-01",
          verified_at: "2028-01-01T02:00:00Z", verified_by: 1, outcome: "difference",
          calculated_dates: ["2028-01-01"], official_dates: ["2028-01-02"],
        }] },
      };
      draft.holidays[0].internalPayMultiplier = 2;
      await request(1, yearUrl(year));
      await reply(1, draft);
      const banner = page.locator("#holiday-official-review");
      const status = lang === "ko" ? /일정 불일치/ : /Lệch lịch công bố/;
      await banner.getByRole("button", { name: status }).click();
      assert.equal(await pressed(page.getByTestId("holiday-list").getByRole("button", { name: /01\/01.*QA draft/ })), true);
      await banner.getByText(lang === "ko" ? /공식 발표에만 포함.*2028-01-02/ : /Chỉ có trong công bố.*2028-01-02/).waitFor();
      assert.equal(await banner.getByRole("link").getAttribute("href"), source);
      assert.equal(await page.locator('[data-work-banner="pending"]').count(), 0);
      assert.equal(await page.getByRole("button", { name: /공식 일정 유지관리|Quản lý lịch chính thức/ }).count(), 0);
      assert.equal(await page.locator('dialog, input[type="url"], textarea').count(), 0);
      assert.equal(await count(), 2);
    }, { lang, role, date: "2028-01-01T00:00:00Z" });
  });
}

test("read-only accounts can expand official evidence at desktop width without accessing maintenance", options, async () => {
  await run(async ({ page, request, reply }) => {
    await request(1, yearUrl(2027));
    await reply(1, { ...prepared(2027, "QA official", false),
      calendar: { year: 2027, countryCode: "VN", confirmed: true, needsReview: false,
        sourceUrl: "https://example.test/official", sourcePublishedAt: "2026-12-01",
        confirmedAt: "2026-12-05T01:00:00Z", confirmedBy: 1 },
      review: { available: true, reviews: [] },
    });
    const banner = page.locator("#holiday-official-review");
    await banner.getByRole("button").click();
    assert.equal(await banner.getByRole("link").getAttribute("href"), "https://example.test/official");
    assert.equal(await page.getByTestId("holiday-list").getByRole("button").isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "공식 일정 유지관리" }).count(), 0);
    assert.equal(await page.locator('input[type="url"]').count(), 0);
  }, { date: "2027-01-01T00:00:00Z", role: "manager", width: 1280 });
});

test("future draft reopens with saved dates and each premium date keeps its own toggle", options, async () => {
  const data = (tet, national, selected, confirmed = false) => ({
    ...prepared(2027),
    calendar: { year: 2027, countryCode: "VN", draft: !confirmed, confirmed, needsReview: !confirmed,
      revision: "2026-11-01T00:00:00Z" },
    holidays: buildHolidayManifest(2027, tet, national).map((item, id) => ({
      id: id + 1, holidayDate: item.date, holidayCode: item.code, holidayGroup: item.code,
      nameKo: item.nameKo, nameVi: item.nameVi, internalPayMultiplier: selected.includes(item.date) ? 2 : null,
    })),
    review: { available: true, reviews: [] },
  });
  await run(async ({ page, request, reply, next, holidays, count }) => {
    await request(1, yearUrl(2026));
    await request(2, yearUrl(2027));
    await reply(1, prepared(2026));
    await reply(2, data("before1", "before", []));
    await next.click();
    const revise = page.getByRole("button", { name: "초안 일정 수정", exact: true });
    await revise.waitFor();
    const banner = page.getByTestId("holiday-banners");
    assert.equal(Math.round((await page.getByTestId("holiday-year-card").boundingBox()).y
      - (await banner.boundingBox()).y - (await banner.boundingBox()).height), 12);
    const list = page.getByTestId("holiday-list");
    assert.equal(await list.getByRole("button").count(), 13);
    const single = list.getByRole("button", { name: /01\/01.*신정/ });
    const multi = list.getByRole("button", { name: /02\/09.*음력설/ });
    assert.equal(await pressed(single), false);
    assert.equal(await pressed(multi), false);
    await single.click();
    assert.deepEqual(await request(3, storeUrl + "/holidays", "POST"), { holidayId: 1, selected: true });
    await reply(3, { ok: true });
    await request(4, yearUrl(2027));
    await reply(4, data("before1", "before", ["2027-01-01"]));
    await multi.click();
    assert.deepEqual(await request(5, storeUrl + "/holidays", "POST"), { holidayId: 6, selected: true });
    await reply(5, { ok: true });
    await request(6, yearUrl(2027));
    await reply(6, data("before1", "before", ["2027-01-01", "2027-02-09"]));
    assert.equal(await pressed(single), true);
    assert.equal(await pressed(multi), true);
    assert.equal(await page.locator("[data-premium]").count(), 0);
    await revise.click();
    const modal = page.getByRole("dialog");
    assert.equal(await pressed(dayButton(modal, "2027-02-09")), true);
    await dayButton(modal, "2027-02-09").click();
    await dayButton(modal, "2027-02-04").click();
    await dayButton(modal, "2027-09-01").click();
    await dayButton(modal, "2027-09-03").click();
    await modal.getByText("기존 일정에서 제외 · 02/09, 09/01", { exact: true }).waitFor();
    await modal.getByText("새 일정에 추가 · 02/04, 09/03", { exact: true }).waitFor();
    const premiums = modal.getByTestId("holiday-prepare-premiums");
    assert.equal(await pressed(premiums.getByRole("button", { name: /^01\/01/ })), true);
    assert.equal(await pressed(premiums.getByRole("button", { name: /^02\/05/ })), false);
    assert.equal(await pressed(premiums.getByRole("button", { name: /^02\/04/ })), true);
    assert.equal(await pressed(premiums.getByRole("button", { name: /^09\/03/ })), true);
    const save = modal.getByRole("button", { name: "변경 저장", exact: true });
    assert.equal(await save.isDisabled(), true);
    await modal.getByRole("button", { name: "변경 날짜를 확인했습니다" }).click();
    await save.click();
    assert.deepEqual(await request(7, storeUrl + "/holidays/revise-year", "POST"),
      { year: 2027, tetDates: ["2027-02-05", "2027-02-06", "2027-02-07", "2027-02-08", "2027-02-04"],
        nationalDates: ["2027-09-02", "2027-09-03"], premiumDates: ["2027-01-01", "2027-02-04", "2027-09-03"], revision: "2026-11-01T00:00:00Z" });
    await reply(7, { ok: true });
    await request(8, yearUrl(2027));
    await reply(8, data("before2", "after", ["2027-01-01", "2027-02-04", "2027-09-03"]));
    await modal.waitFor({ state: "detached" });
    assert.equal(await pressed(single), true);
    assert.equal(await pressed(list.getByRole("button", { name: /02\/04.*음력설/ })), true);
    await page.getByRole("button", { name: "운영시간", exact: true }).click();
    await holidays.click();
    await request(9, yearUrl(2026));
    await request(10, yearUrl(2027));
    await reply(9, prepared(2026));
    await reply(10, data("before2", "after", ["2027-01-01", "2027-02-04", "2027-09-03"], true));
    await next.click();
    await list.waitFor();
    assert.equal(await pressed(single), true);
    assert.equal(await revise.count(), 0);
    assert.equal(await banner.locator('[data-work-banner="info"]').count(), 1);
    assert.equal(await count(), 11);
  });
});

test("an unknown toggle plus a failed reread stays locked until a current GET clears the error", options, async () => {
  await run(async ({ page, request, reply, count, banner }) => {
    await request(1, yearUrl(2026));
    await request(2, yearUrl(2027));
    await reply(1, toggleYear(2026));
    await reply(2, missing(2027));
    await banner.waitFor();
    const toggle = page.getByRole("button", { name: /^09\/01/ });
    const retry = page.getByRole("button", { name: "다시 조회", exact: true });
    await toggle.click();
    assert.deepEqual(await request(3, storeUrl + "/holidays", "POST"), { holidayId: 20, selected: true });
    assert.equal(await toggle.count(), 0);
    assert.equal(await retry.count(), 0);
    assert.equal(await banner.count(), 1);
    await page.evaluate(() => window.qa.requests[3].reject(new Error("QA response lost")));
    await page.getByText(/저장 결과를 확인하지 못했습니다/).waitFor();
    assert.equal(await page.getByText("공휴일 정보를 불러오지 못했습니다.", { exact: true }).count(), 0);
    await retry.click();
    await request(4, yearUrl(2026));
    await reply(4, { ok: false }, 500);
    await page.getByText("공휴일 정보를 불러오지 못했습니다.", { exact: true }).waitFor();
    assert.equal(await toggle.count(), 0);
    await retry.click();
    await request(5, yearUrl(2026));
    await reply(5, toggleYear(2026, true));
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    assert.equal(await page.getByText("공휴일 정보를 불러오지 못했습니다.", { exact: true }).count(), 0);
    assert.equal(await page.getByText(/저장 결과를 확인하지 못했습니다/).count(), 0);
    assert.equal(await count(), 6);
  });
});

test("a definite toggle rejection is kept separately from a verified reread", options, async () => {
  await run(async ({ page, request, reply, count }) => {
    await request(1, yearUrl(2026));
    await request(2, yearUrl(2027));
    await reply(1, toggleYear(2026));
    await reply(2, prepared(2027));
    const toggle = page.getByRole("button", { name: /^09\/01/ });
    await toggle.click();
    await request(3, storeUrl + "/holidays", "POST");
    await reply(3, { ok: false, code: "FORBIDDEN" }, 403);
    const rejected = page.getByText("공휴일 적용 변경이 거절되었습니다.", { exact: true });
    await rejected.waitFor();
    assert.equal(await page.getByText(/저장 결과를 확인하지 못했습니다/).count(), 0);
    assert.equal(await count(), 4);
    await page.getByRole("button", { name: "다시 조회", exact: true }).click();
    await request(4, yearUrl(2026));
    await reply(4, toggleYear(2026));
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"), "false");
    assert.equal(await rejected.count(), 1);
    assert.equal(await page.getByText("공휴일 정보를 불러오지 못했습니다.", { exact: true }).count(), 0);
    assert.equal(await count(), 5);
  });
});

for (const transition of ["year", "account and tab"]) {
  test(`a late rejected toggle cannot add an error after ${transition} changes`, options, async () => {
    await run(async ({ page, request, reply, frame, count, next, account, holidays }) => {
      await request(1, yearUrl(2026));
      await request(2, yearUrl(2027));
      await reply(1, toggleYear(2026));
      await reply(2, prepared(2027));
      await page.getByRole("button", { name: /^09\/01/ }).click();
      await request(3, storeUrl + "/holidays", "POST");
      if (transition === "year") {
        await next.click();
        await page.getByTestId("holiday-list").getByText("QA 2027", { exact: true }).waitFor();
      } else {
        await page.getByRole("button", { name: "운영시간", exact: true }).click();
        await account([{ id: 2, role: "master" }]);
        await holidays.click();
        await request(4, yearUrl(2026));
        await request(5, yearUrl(2027));
        await reply(4, prepared(2026, "New account"));
        await reply(5, prepared(2027));
        await page.getByText("New account", { exact: true }).waitFor();
      }
      const before = await count();
      await reply(3, { ok: false, code: "FORBIDDEN" }, 403);
      await frame();
      assert.equal(await page.getByText("공휴일 적용 변경이 거절되었습니다.", { exact: true }).count(), 0);
      assert.equal(await page.getByText(/저장 결과를 확인하지 못했습니다/).count(), 0);
      assert.equal(await count(), before);
    });
  });
}
