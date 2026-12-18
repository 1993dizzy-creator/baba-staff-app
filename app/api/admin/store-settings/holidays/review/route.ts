import { NextResponse } from "next/server";
import { isStoreDateKey } from "@/lib/store-settings/business-time-core";
import { buildHolidayManifest, FIRST_EXPLICIT_HOLIDAY_YEAR } from "@/lib/store-settings/holidays-data";
import { getVietnamHolidayChoices, matchVietnamHolidayDates } from "@/lib/store-settings/vietnam-holiday-calendar";
import { reviewHolidayCalendar } from "@/lib/store-settings/holidays-server";
import { canMutateStoreSettings, getStoreSettingsActor } from "@/lib/store-settings/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const reply = (code: string, status: number) => NextResponse.json(
    { ok: false, code }, { status, headers: { "Cache-Control": "no-store" } }
  );
  try {
    const auth = await getStoreSettingsActor();
    if (auth.response || !auth.actor) return auth.response;
    if (!canMutateStoreSettings(auth.actor)) return reply("FORBIDDEN", 403);

    const body = await request.json().catch(() => null);
    const { year, sourceUrl, publishedAt, dates, revision } = body ?? {};
    const keys = ["year", "sourceUrl", "publishedAt", "dates", "revision"];
    const url = typeof sourceUrl === "string" && sourceUrl.length <= 2048
      ? URL.parse(sourceUrl) : null;
    if (!body || Object.keys(body).some(key => !keys.includes(key)) ||
      !Number.isSafeInteger(year) || year < FIRST_EXPLICIT_HOLIDAY_YEAR || year > 2100 ||
      url?.protocol !== "https:" || url.username || url.password ||
      !isStoreDateKey(publishedAt) || !Array.isArray(dates) || dates.length === 0 || dates.length > 31 ||
      dates.some(date => !isStoreDateKey(date) || !date.startsWith(`${year}-`)) ||
      new Set(dates).size !== dates.length ||
      (revision !== null && (typeof revision !== "string" || !Number.isFinite(Date.parse(revision))))) {
      return reply("INVALID_REVIEW", 400);
    }
    const choices = getVietnamHolidayChoices(year);
    const { tetOption, nationalDayOption } = matchVietnamHolidayDates(year,
      dates.filter(date => choices.tetOptions.some(option => option.dates.includes(date))),
      dates.filter(date => choices.nationalDayOptions.some(option => option.dates.includes(date))));
    const candidate = buildHolidayManifest(year, tetOption ?? "before2", nationalDayOption ?? "before");
    const officialRows = tetOption && nationalDayOption && candidate.length === dates.length && candidate.every(row => dates.includes(row.date))
      ? candidate : null;
    const result = await reviewHolidayCalendar(year, url.href, publishedAt, dates, revision, auth.actor.id,
      officialRows, candidate.map(row => row.date));
    switch (result) {
      case "confirmed":
      case "difference":
        return NextResponse.json({ ok: true, outcome: result }, { headers: { "Cache-Control": "no-store" } });
      case "forbidden": return reply("FORBIDDEN", 403);
      case "not_found": return reply("NOT_FOUND", 404);
      case "stale": return reply("STALE_REVIEW", 409);
      case "invalid_review": return reply("INVALID_REVIEW", 400);
      case "schema_unavailable": return reply("SCHEMA_UNAVAILABLE", 503);
      default: return reply("REVIEW_FAILED", 500);
    }
  } catch (error) {
    console.error("[STORE_HOLIDAY_REVIEW_FAILED]", error);
    return reply("REVIEW_FAILED", 500);
  }
}
