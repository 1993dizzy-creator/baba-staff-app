import { NextResponse } from "next/server";
import { adminWorkDates, adminWorkRoles, adminWorkUnits, type AdminWorkSummary, type WorkCount } from "@/lib/auth/admin-work-summary";
import { requireRole } from "@/lib/auth/server-auth";
import { KEEPING_MAX_EXPIRY_DATE } from "@/lib/bar/keeping";
import { canReactivateBarKeeping } from "@/lib/bar/permissions";
import { activePendingReserveSchedules } from "@/lib/ledger/reserve-schedules-server";
import { supabaseServer } from "@/lib/supabase/server";
import { FIRST_EXPLICIT_HOLIDAY_YEAR } from "@/lib/store-settings/holidays-data";
import { HOLIDAY_CONFIRMATION_COLUMNS, holidayCalendarNeedsReview } from "@/lib/store-settings/holidays-policy";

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

async function holidayWork(year: number | null, signal: AbortSignal): Promise<WorkCount> {
  if (year === null) return { status: "out-of-season" };
  // The validated calendar_year FK excludes orphan holidays. Limit the embedded
  // relation to one row to check existence without loading dates or pay policies.
  const { data, error } = await supabaseServer.from("store_holiday_calendars")
    .select(`country_code,holidays:store_holidays(id),${HOLIDAY_CONFIRMATION_COLUMNS}`).eq("year", year)
    .limit(1, { referencedTable: "holidays" }).abortSignal(signal).maybeSingle();
  if (error) throw error;
  if (!data) return checked(1);
  if (data.country_code !== "VN" || data.holidays?.length !== 1) return { status: "incomplete" };
  return year >= FIRST_EXPLICIT_HOLIDAY_YEAR && holidayCalendarNeedsReview(data)
    ? { status: "ready", count: 1, checkedAt: new Date().toISOString(), holidayReview: true }
    : checked(0);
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
    const [supplier, reserves, bar, holidays] = await Promise.all([
      readWork(admin, async () => checked(await exactCount(supabaseServer.from("business_partner_supplier_aliases")
        .select("id", { count: "exact", head: true }).eq("status", "pending").abortSignal(signal)))),
      readWork(admin, async () => checked(await exactCount(activePendingReserveSchedules("id,plan:ledger_reserve_plans!inner()", { count: "exact", head: true })
        .lte("scheduled_month", dates.reserveMonth).abortSignal(signal)))),
      readWork(canReactivateBarKeeping({ ...actor, is_active: true }), async () => checked(await exactCount(supabaseServer.from("bar_keepings")
        .select("id", { count: "exact", head: true }).eq("status", "active")
        .or(`expires_at.lte.${dates.bar.through},expires_at.is.null,expires_at.gt.${KEEPING_MAX_EXPIRY_DATE}`).abortSignal(signal)))),
      readWork(true, () => holidayWork(dates.holidayYear, signal)),
    ]);
    const body: AdminWorkSummary = {
      ok: true,
      identity: [actor.id, actor.role, actor.part],
      dates,
      units: adminWorkUnits,
      holidayAccess: admin ? "manage" : "read",
      work: { supplier, reserves, bar, holidays },
    };
    return NextResponse.json(body, { headers });
  } catch {
    return NextResponse.json({ ok: false, code: "WORK_SUMMARY_UNAVAILABLE" }, { status: 503, headers });
  }
}
