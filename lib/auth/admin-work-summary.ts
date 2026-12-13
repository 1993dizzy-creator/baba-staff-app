import { keepingExpiryWindow, vietnamToday } from "@/lib/bar/keeping";
import { getBusinessDate } from "@/lib/common/business-time";

export const adminWorkRoles = ["owner", "master", "manager", "leader"] as const;

export type WorkCount = { status: "ready"; count: number; checkedAt: string }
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
  work: Record<"supplier" | "reserves" | "bar" | "holidays", WorkCount>;
};
