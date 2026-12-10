export const RESERVE_SCHEDULE_READ_LIMIT = 120;

export type ReservePendingSchedule = {
  id: number;
  scheduledMonth: string;
  plannedAmount: number;
  status: string;
};

type Plan = {
  id: number;
  name: string;
  is_active: boolean;
  pendingSchedule: { id: number } | null;
  pendingSchedules?: ReservePendingSchedule[];
};

type Work = ReservePendingSchedule & { planName: string; panelId: string | null };

export const reserveSchedulePanelId = (id: number) => `reserve-schedule-${id}`;

export function classifyReserveWork(plans: Plan[], complete: unknown, businessDate: string) {
  if (complete !== true) return null;
  const month = businessDate.slice(0, 7);
  const seen = new Set<number>();
  const previous: Work[] = [];
  const current: Work[] = [];
  for (const plan of plans) {
    if (!plan.is_active) continue;
    if (!Array.isArray(plan.pendingSchedules)) return null;
    for (const row of plan.pendingSchedules) {
      if (!row || typeof row.status !== "string") return null;
      if (row.status !== "pending") continue;
      if (!Number.isSafeInteger(row.id) || row.id < 1 || !/^\d{4}-(0[1-9]|1[0-2])-01$/.test(row.scheduledMonth) || !Number.isFinite(row.plannedAmount)) return null;
      const scheduledMonth = row.scheduledMonth.slice(0, 7);
      if (scheduledMonth > month || seen.has(row.id)) continue;
      seen.add(row.id);
      (scheduledMonth < month ? previous : current).push({
        ...row,
        planName: plan.name,
        panelId: plan.pendingSchedule?.id === row.id ? reserveSchedulePanelId(row.id) : null,
      });
    }
  }
  const oldestFirst = (a: Work, b: Work) => a.scheduledMonth.localeCompare(b.scheduledMonth) || a.id - b.id;
  return { previous: previous.sort(oldestFirst), current: current.sort(oldestFirst) };
}
