import { NextResponse } from "next/server";
import { getVietnamDateParts } from "@/lib/common/business-time";
import { buildHolidayManifest, FIRST_EXPLICIT_HOLIDAY_YEAR, parseBabaHolidaySelection } from "@/lib/store-settings/holidays-data";
import { reviseHolidayManifest, saveBabaHolidaySelection } from "@/lib/store-settings/holidays-server";
import { canMutateStoreSettings, getStoreSettingsActor } from "@/lib/store-settings/server";
import { type NationalDayOption, type TetOption } from "@/lib/store-settings/vietnam-holiday-calendar";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
  const reply = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status, headers });
  try {
    const auth = await getStoreSettingsActor();
    if (auth.response || !auth.actor) return auth.response;
    if (!canMutateStoreSettings(auth.actor)) return reply("FORBIDDEN", 403);

    const body = await request.json().catch(() => null);
    const { year, tetOption, nationalDayOption, revision } = body ?? {};
    const baba = body && ("tetDates" in Object(body) || "nationalDates" in Object(body));
    const keys = baba ? ["year", "tetDates", "nationalDates", "premiumDates", "revision"] : ["year", "tetOption", "nationalDayOption", "revision"];
    if (!body || Object.keys(body).some(key => !keys.includes(key)) ||
      !Number.isSafeInteger(year) || year < FIRST_EXPLICIT_HOLIDAY_YEAR || year > 2100 ||
      (!baba && (!["before1", "before2", "before3"].includes(tetOption) || !["before", "after"].includes(nationalDayOption))) ||
      (revision !== null && (typeof revision !== "string" || !Number.isFinite(Date.parse(revision))))) {
      return reply("INVALID_PREPARE_REQUEST", 400);
    }
    const currentYear = getVietnamDateParts().year;
    if (year < currentYear || (!baba && year === currentYear)) return reply("CALENDAR_LOCKED", 409);
    const selection = baba ? parseBabaHolidaySelection(year, body) : null;
    if (baba && !selection) return reply("INVALID_PREPARE_REQUEST", 400);
    const result = selection
      ? await saveBabaHolidaySelection(year, selection, revision, auth.actor.id, false)
      : await reviseHolidayManifest(year, buildHolidayManifest(year, tetOption as TetOption, nationalDayOption as NationalDayOption), revision, auth.actor.id);
    switch (result) {
      case "ok": return NextResponse.json({ ok: true, year }, { headers });
      case "forbidden": return reply("FORBIDDEN", 403);
      case "not_found": return reply("NOT_FOUND", 404);
      case "calendar_locked": return reply("CALENDAR_LOCKED", 409);
      case "stale": return reply("STALE_REVISION", 409);
      case "invalid_dates": return reply("INVALID_DATES", 400);
      case "schema_unavailable": return reply("SCHEMA_UNAVAILABLE", 503);
      default: return reply("HOLIDAY_SAVE_FAILED", 500);
    }
  } catch (error) {
    console.error("[STORE_HOLIDAYS_REVISE_FAILED]", error);
    return reply("HOLIDAY_SAVE_FAILED", 500);
  }
}
