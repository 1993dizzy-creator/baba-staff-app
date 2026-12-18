import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

const css = readFileSync("components/work-banner/WorkBanner.module.css", "utf8");
const stubs = {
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

async function run(fn, { lang = "ko", date = "2026-10-31T17:00:00Z" } = {}) {
  const { page, close } = await maintenanceFixture("app/(protected)/admin/settings/store/page.tsx", stubs, { css });
  try {
    await page.setViewportSize({ width: 320, height: 850 });
    await page.clock.setFixedTime(new Date(date));
    await page.evaluate(lang => {
      window.qa.lang = lang;
      localStorage.setItem("baba_user", JSON.stringify({ id: 1, role: "owner" }));
      window.fetch = window.qa.fetch;
      window.mount();
    }, lang);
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
      await banner.locator("button[aria-expanded=false]").press("Enter");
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
      const tet = dialog.getByRole("button").filter({ hasText: /02\/05.*02\/09/ });
      await tet.click();
      await dialog.getByRole("button", { name: lang === "ko" ? "09/01 + 09/02" : "01/09 + 02/09", exact: true }).click();
      assert.equal(await dialog.getByRole("listitem").count(), 13);
      const submit = dialog.getByRole("button", { name: lang === "ko" ? "준비 완료" : "Hoàn tất chuẩn bị", exact: true });
      assert.equal(await submit.isEnabled(), true);
      assert.equal(await count(), 3);
      assert.equal(await page.getByText("Stale year", { exact: true }).count(), 0);
      const box = await banner.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= 320);
      assert.equal(await page.getByText(lang === "ko" ? /아직 2027년 공휴일이 준비되지/ : /Chưa chuẩn bị ngày lễ năm 2027/).count(), 0);
      await submit.click();
      assert.deepEqual(await request(3, storeUrl + "/holidays/prepare-year", "POST"),
        { year: 2027, tetOption: "before1", nationalDayOption: "before" });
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
  assert.equal(await submit.isDisabled(), true);
  await dialog.getByRole("button").first().click();
  await dialog.getByRole("button", { name: "09/01 + 09/02", exact: true }).click();
  await submit.click();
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

for (const lang of ["ko", "vi"]) {
  test(`${lang}: a draft exposes single-date selection without a payroll badge and records official differences`, options, async () => {
    await run(async ({ page, request, reply, count }) => {
      const year = 2028;
      const revision = "2028-01-01T01:00:00+00:00";
      const draft = {
        ...prepared(year, "QA draft"),
        calendar: { year, countryCode: "VN", confirmed: false, needsReview: true, revision },
        review: { available: true, reviews: [] },
      };
      draft.holidays[0].internalPayMultiplier = 2;
      await request(1, yearUrl(year));
      await reply(1, draft);
      const reviewTitle = lang === "ko" ? "공식 발표 확인" : "Xác minh công bố chính thức";
      await page.getByRole("heading", { name: reviewTitle, exact: true }).waitFor();
      assert.equal(await page.locator("[data-premium]").count(), 0);
      await page.getByTestId("holiday-policy-toggle").click();
      assert.equal(await page.getByRole("button", { name: "01/01", exact: true }).getAttribute("aria-pressed"), "true");
      await page.locator('input[type="url"]').fill("https://example.test/official");
      await page.locator('input[type="date"]').fill("2027-12-01");
      await page.locator("textarea").fill("2028-01-02");
      await page.getByRole("button", { name: lang === "ko" ? "비교 후 확인 기록" : "So sánh và ghi nhận" }).click();
      assert.deepEqual(await request(2, storeUrl + "/holidays/review", "POST"), {
        year, revision, sourceUrl: "https://example.test/official", publishedAt: "2027-12-01", dates: ["2028-01-02"],
      });
      await reply(2, { ok: true, outcome: "difference" });
      await request(3, yearUrl(year));
      await reply(3, { ...draft, review: { available: true, reviews: [{
        id: 1, source_url: "https://example.test/official", source_published_at: "2027-12-01",
        verified_at: "2028-01-01T02:00:00Z", verified_by: 1, outcome: "difference",
        calculated_dates: ["2028-01-01"], official_dates: ["2028-01-02"],
      }] } });
      await page.getByText(lang === "ko" ? /공식 발표에만 포함.*2028-01-02/ : /Chỉ có trong công bố.*2028-01-02/).waitFor();
      assert.equal(await page.locator("[data-premium]").count(), 0);
      assert.equal(await count(), 4);
    }, { lang, date: "2028-01-01T00:00:00Z" });
  });
}

test("an unknown toggle plus a failed reread stays locked until a current GET clears the error", options, async () => {
  await run(async ({ page, request, reply, count, banner }) => {
    await request(1, yearUrl(2026));
    await request(2, yearUrl(2027));
    await reply(1, toggleYear(2026));
    await reply(2, missing(2027));
    await banner.waitFor();
    await page.getByTestId("holiday-policy-toggle").click();
    const toggle = page.getByRole("button", { name: "09/01", exact: true });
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
    await page.getByTestId("holiday-policy-toggle").click();
    const toggle = page.getByRole("button", { name: "09/01", exact: true });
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
      await page.getByTestId("holiday-policy-toggle").click();
      await page.getByRole("button", { name: "09/01", exact: true }).click();
      await request(3, storeUrl + "/holidays", "POST");
      if (transition === "year") {
        await next.click();
        await page.getByText("QA 2027", { exact: true }).waitFor();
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
