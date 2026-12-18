import { NextResponse } from "next/server";
import { adminWorkDates, adminWorkRoles, adminWorkUnits, type AdminWorkSummary, type WorkCount } from "@/lib/auth/admin-work-summary";
import { requireRole } from "@/lib/auth/server-auth";
import { WORK_DETAIL_LIMIT, type WorkDetail } from "@/lib/auth/work-summary-details";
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

function checked(count: number, items?: WorkDetail[]): WorkCount {
  return { status: "ready", count, checkedAt: new Date().toISOString(), ...(items && { items }) };
}

function checkedDetails<Row>(result: { data: Row[] | null; count: number | null; error: unknown },
  toItem: (row: Row) => WorkDetail): WorkCount {
  const { data, count, error } = result;
  if (error || count === null) throw new Error("Exact count unavailable");
  return checked(count, data?.length === Math.min(count, WORK_DETAIL_LIMIT) ? data.map(toItem) : undefined);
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
    .select(`year,country_code,created_at,holidays:store_holidays(id),${HOLIDAY_CONFIRMATION_COLUMNS}`).in("year", years)
    .limit(1, { referencedTable: "holidays" }).limit(years.length).abortSignal(signal);
  function status(year: number | null): WorkCount {
    if (year === null) return { status: "out-of-season" };
    if (error || !data) return { status: "failed" };
    const calendar = data.find(row => row.year === year);
    if (!calendar) return checked(1);
    if (calendar.country_code !== "VN" || calendar.holidays?.length !== 1) return { status: "incomplete" };
    if (year < FIRST_EXPLICIT_HOLIDAY_YEAR || !holidayCalendarNeedsReview(calendar)) return checked(0);
    // Creation shares a timestamp with the initial revision. A difference review
    // advances the revision while leaving the (optional) last confirmation intact.
    const reference = calendar.confirmed_at ?? calendar.created_at;
    const difference = calendar.updated_at && reference && Date.parse(calendar.updated_at) > Date.parse(reference);
    return { status: "ready", count: 1, checkedAt: new Date().toISOString(), holidayReview: true,
      ...(difference ? { holidayDifference: true as const } : {}) };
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
    const includeDetails = new URL(request.url).searchParams.get("details") === "1";
    const barFilter = `expires_at.lte.${dates.bar.through},expires_at.is.null,expires_at.gt.${KEEPING_MAX_EXPIRY_DATE}`;
    const failedHoliday: WorkCount = { status: "failed" };
    const [supplier, reserves, bar, holiday] = await Promise.all([
      readWork(admin, async () => {
        const table = supabaseServer.from("business_partner_supplier_aliases");
        if (!includeDetails) return checked(await exactCount(table
          .select("id", { count: "exact", head: true }).eq("status", "pending").abortSignal(signal)));
        const result = await table.select("id,supplier_name,business_partner_id", { count: "exact" })
          .eq("status", "pending").order("last_seen_at", { ascending: false }).order("id").limit(WORK_DETAIL_LIMIT).abortSignal(signal);
        return checkedDetails(result, row => ({
          kind: "supplier", id: Number(row.id), name: row.supplier_name, unlinked: row.business_partner_id === null,
        }));
      }),
      readWork(admin, async () => {
        if (!includeDetails) return checked(await exactCount(activePendingReserveSchedules(
          "id,plan:ledger_reserve_plans!inner()", { count: "exact", head: true })
          .lte("scheduled_month", dates.reserveMonth).abortSignal(signal)));
        const result = await activePendingReserveSchedules(
          "id,scheduled_month,planned_amount,plan:ledger_reserve_plans!inner(name)", { count: "exact" })
          .lte("scheduled_month", dates.reserveMonth).order("scheduled_month").order("id").limit(WORK_DETAIL_LIMIT).abortSignal(signal);
        return checkedDetails(result, row => {
          const plan = Array.isArray(row.plan) ? row.plan[0] : row.plan;
          return { kind: "reserves", id: Number(row.id), name: plan?.name ?? null,
            month: row.scheduled_month, amount: Number(row.planned_amount) };
        });
      }),
      readWork(canReactivateBarKeeping({ ...actor, is_active: true }), async () => {
        const table = supabaseServer.from("bar_keepings");
        if (!includeDetails) return checked(await exactCount(table
          .select("id", { count: "exact", head: true }).eq("status", "active").or(barFilter).abortSignal(signal)));
        const result = await table.select("id,customer_name,liquor_name,expires_at", { count: "exact" })
          .eq("status", "active").or(barFilter).order("expires_at").order("id").limit(WORK_DETAIL_LIMIT).abortSignal(signal);
        return checkedDetails(result, row => ({
          kind: "bar", id: Number(row.id), name: row.customer_name, product: row.liquor_name, expiresAt: row.expires_at,
        }));
      }),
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
