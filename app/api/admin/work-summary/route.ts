import { NextResponse } from "next/server";
import { adminWorkDates, adminWorkRoles, adminWorkUnits, type AdminWorkSummary, type WorkCount } from "@/lib/auth/admin-work-summary";
import { requireRole } from "@/lib/auth/server-auth";
import { KEEPING_MAX_EXPIRY_DATE } from "@/lib/bar/keeping";
import { canReactivateBarKeeping } from "@/lib/bar/permissions";
import { activePendingReserveSchedules } from "@/lib/ledger/reserve-schedules-server";
import { supabaseServer } from "@/lib/supabase/server";
import { holidayPreparationStatus } from "@/lib/store-settings/holidays-data";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

type CountRead = PromiseLike<{ count: number | null; error: unknown }>;

async function exactCount(read: CountRead) {
  const { count, error } = await read;
  if (error || count === null) throw new Error("Exact count unavailable");
  return count;
}

function checked(count: number): WorkCount {
  return { status: "ready", count, checkedAt: new Date().toISOString() };
}

async function readWork(allowed: boolean, load: () => Promise<WorkCount>): Promise<WorkCount> {
  if (!allowed) return { status: "forbidden" };
  try {
    return await load();
  } catch {
    return { status: "failed" };
  }
}

async function holidayWork(currentYear: number, nextYear: number | null, signal: AbortSignal) {
  const years = nextYear === null ? [currentYear] : [currentYear, nextYear];
  // The validated calendar_year FK excludes orphan holidays. Limit the embedded
  // relation to one row to check existence without loading dates or pay policies.
  const { data, error } = await supabaseServer.from("store_holiday_calendars")
    .select("*,holidays:store_holidays(id)").in("year", years)
    .limit(1, { referencedTable: "holidays" }).limit(years.length).abortSignal(signal);
  function status(year: number | null): WorkCount {
    if (year === null) return { status: "out-of-season" };
    if (error || !data) return { status: "failed" };
    const calendar = data.find(row => row.year === year);
    const preparation = holidayPreparationStatus(calendar ? {
      countryCode: calendar.country_code, babaSelection: calendar.baba_selection,
    } : null, calendar?.holidays?.length ?? 0);
    if (preparation === "incomplete") return { status: "incomplete" };
    return checked(preparation === "missing" ? 1 : 0);
  }
  return { current: status(currentYear), next: status(nextYear) };
}

export async function GET(request: Request) {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  try {
    const auth = await requireRole(adminWorkRoles, signal);
    if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code }, { status: auth.status, headers });
    signal.throwIfAborted();
    const { actor } = auth;
    const admin = actor.role === "owner" || actor.role === "master";
    const dates = adminWorkDates();
    const barFilter = `expires_at.lte.${dates.bar.through},expires_at.is.null,expires_at.gt.${KEEPING_MAX_EXPIRY_DATE}`;
    const failedHoliday: WorkCount = { status: "failed" };
    const [supplier, reserves, bar, holiday] = await Promise.all([
      readWork(admin, async () => checked(await exactCount(supabaseServer.from("business_partner_supplier_aliases")
        .select("id", { count: "exact", head: true }).eq("status", "pending").abortSignal(signal)))),
      readWork(admin, async () => checked(await exactCount(activePendingReserveSchedules(
        "id,plan:ledger_reserve_plans!inner()", { count: "exact", head: true })
        .lte("scheduled_month", dates.reserveMonth).abortSignal(signal)))),
      readWork(canReactivateBarKeeping({ ...actor, is_active: true }), async () => checked(await exactCount(supabaseServer.from("bar_keepings")
        .select("id", { count: "exact", head: true }).eq("status", "active").or(barFilter).abortSignal(signal)))),
      holidayWork(Number(dates.bar.today.slice(0, 4)), dates.holidayYear, signal).catch(() => ({
        current: failedHoliday, next: dates.holidayYear === null ? { status: "out-of-season" as const } : failedHoliday,
      })),
    ]);
    const body: AdminWorkSummary = {
      ok: true,
      identity: [actor.id, actor.role, actor.part],
      dates,
      units: adminWorkUnits,
      holidayAccess: admin ? "manage" : "read",
      currentHoliday: holiday.current,
      work: { supplier, reserves, bar, holidays: holiday.next },
    };
    return NextResponse.json(body, { headers });
  } catch {
    return NextResponse.json({ ok: false, code: "WORK_SUMMARY_UNAVAILABLE" }, { status: 503, headers });
  }
}
