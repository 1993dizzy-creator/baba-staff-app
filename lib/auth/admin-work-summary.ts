import { keepingExpiryWindow, vietnamToday } from "@/lib/bar/keeping";
import { canReactivateBarKeeping } from "@/lib/bar/permissions";
import { getBusinessDate } from "@/lib/common/business-time";
import { readWorkDetails, type WorkDetail } from "./work-summary-details";

export const adminWorkRoles = ["owner", "master", "manager", "leader"] as const;

export type WorkCount = { status: "ready"; count: number; checkedAt: string; items?: WorkDetail[]; holidayReview?: true; holidayDifference?: true }
  | { status: "failed" | "forbidden" | "out-of-season" | "incomplete" };

export function adminWorkDates(now = new Date()) {
  const bar = keepingExpiryWindow(vietnamToday(now));
  const year = Number(bar.today.slice(0, 4));
  return {
    reserveMonth: getBusinessDate(now).slice(0, 7) + "-01",
    bar,
    holidayYear: bar.today.slice(5, 7) >= "11" && year < 2100 ? year + 1 : null,
  };
}

export const adminWorkUnits = { supplier: "alias", reserves: "allocation", bar: "keeping", holidays: "year" } as const;

export type AdminWorkSummary = {
  ok: true;
  identity: [number, string, string | null];
  dates: ReturnType<typeof adminWorkDates>;
  units: typeof adminWorkUnits;
  holidayAccess: "manage" | "read";
  currentHoliday?: WorkCount;
  work: Record<"supplier" | "reserves" | "bar" | "holidays", WorkCount>;
};

export const adminWorkKeys = ["supplier", "reserves", "bar", "holidays"] as const;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isoInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function parseDates(value: unknown): AdminWorkSummary["dates"] | null {
  if (!record(value) || !record(value.bar) || typeof value.bar.today !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value.bar.today)) return null;
  const today = value.bar.today;
  const midnight = new Date(`${today}T00:00:00+07:00`);
  if (!Number.isFinite(midnight.getTime()) || vietnamToday(midnight) !== today) return null;
  const early = adminWorkDates(midnight);
  const afterCutoff = adminWorkDates(new Date(midnight.getTime() + 3 * 3_600_000));
  if (value.bar.through !== early.bar.through || value.holidayYear !== early.holidayYear ||
    (value.reserveMonth !== early.reserveMonth && value.reserveMonth !== afterCutoff.reserveMonth)) return null;
  return { reserveMonth: value.reserveMonth, bar: early.bar, holidayYear: early.holidayYear };
}

function parseWork(value: unknown, available: boolean, offSeason: boolean, key: typeof adminWorkKeys[number]): WorkCount {
  const holiday = key === "holidays";
  if (!record(value)) return { status: "failed" };
  if (!available) return { status: value.status === "forbidden" ? "forbidden" : "failed" };
  if (offSeason) return { status: value.status === "out-of-season" ? "out-of-season" : "failed" };
  if (value.status === "ready" && typeof value.count === "number" && Number.isSafeInteger(value.count) &&
    value.count >= 0 && (!holiday || value.count <= 1) && isoInstant(value.checkedAt)) {
    const items = holiday ? undefined : readWorkDetails(value.items, value.count, key);
    return { status: "ready", count: value.count, checkedAt: value.checkedAt,
      ...(items && { items }),
      ...(holiday && value.count === 1 && value.holidayReview === true ? {
        holidayReview: true as const,
        ...(value.holidayDifference === true ? { holidayDifference: true as const } : {}),
      } : {}) };
  }
  return { status: holiday && value.status === "incomplete" ? "incomplete" : "failed" };
}

export function parseAdminWorkSummary(value: unknown): AdminWorkSummary | null {
  if (!record(value) || value.ok !== true || !Array.isArray(value.identity) || value.identity.length !== 3 ||
    !record(value.work) || !record(value.units)) return null;
  const [id, role, part] = value.identity;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 ||
    typeof role !== "string" || !adminWorkRoles.some(allowed => allowed === role) ||
    (part !== null && typeof part !== "string")) return null;
  const admin = role === "owner" || role === "master";
  const holidayAccess = admin ? "manage" : "read";
  if (value.holidayAccess !== holidayAccess) return null;
  const dates = parseDates(value.dates);
  if (!dates) return null;
  const { work, units } = value;
  const read = (key: typeof adminWorkKeys[number], available = true) =>
    parseWork(units[key] === adminWorkUnits[key] ? work[key] : null, available,
      key === "holidays" && dates.holidayYear === null, key);
  return {
    ok: true, identity: [id, role, part], dates, units: adminWorkUnits, holidayAccess,
    ...(value.currentHoliday !== undefined ? { currentHoliday: parseWork(value.currentHoliday, true, false, "holidays") } : {}),
    work: {
      supplier: read("supplier", admin),
      reserves: read("reserves", admin),
      bar: read("bar", canReactivateBarKeeping({ role, part, is_active: true })),
      holidays: read("holidays"),
    },
  };
}
