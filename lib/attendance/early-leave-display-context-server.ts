import "server-only";
import { supabaseServer } from "@/lib/supabase/server";
import {
  buildEarlyLeaveDisplayContexts,
  type EarlyLeaveDisplayAttendance,
  type EarlyLeaveDisplaySchedule,
  type EarlyLeaveDisplayTarget,
  type EarlyLeaveDisplayContext,
} from "./early-leave-display-context";

export async function loadEarlyLeaveDisplayContexts(
  targets: readonly EarlyLeaveDisplayTarget[],
  openRecords: readonly { user_id: number; work_date: string }[] = [],
): Promise<Map<number, EarlyLeaveDisplayContext>> {
  if (targets.length === 0) return new Map();
  const dates = [...new Set(targets.map((record) => record.work_date))].sort();
  const firstDate = dates[0];
  const lastDate = dates[dates.length - 1];

  // Batch by dates, never by cards. Page large backlogs rather than silently truncating at the API row limit.
  const attendanceQuery = () => supabaseServer.from("attendance_records")
    .select("id,user_id,work_date,status,check_out_at,updated_at").in("work_date", dates)
    .not("check_out_at", "is", null).order("id");
  const scheduleQuery = () => supabaseServer.from("employee_work_schedule_versions")
    .select("id,user_id,start_time,end_time,effective_from,effective_to")
    .lte("effective_from", lastDate).or(`effective_to.is.null,effective_to.gt.${firstDate}`).order("id");
  async function readAll<T>(query: () => {
    range(start: number, end: number): PromiseLike<{ data: unknown[] | null; error: unknown }>;
  }): Promise<T[]> {
    const rows: T[] = [];
    const pageSize = 1000;
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await query().range(offset, offset + pageSize - 1);
      if (error) throw new Error("EARLY_LEAVE_DISPLAY_CONTEXT_READ_FAILED");
      rows.push(...(data ?? []) as unknown as T[]);
      if (!data || data.length < pageSize) return rows;
    }
  }
  const [attendance, schedules] = await Promise.all([
    readAll<EarlyLeaveDisplayAttendance>(attendanceQuery),
    readAll<EarlyLeaveDisplaySchedule>(scheduleQuery),
  ]);
  return buildEarlyLeaveDisplayContexts(targets, attendance, schedules, openRecords);
}

/**
 * 10D-FIX: the store-wide check-out evidence of one business day as it is now, read in one statement so the
 * average and both counts belong together. Same calculation as the card. Throws when it cannot be read.
 */
export async function loadStoreCheckoutEvidence(target: EarlyLeaveDisplayTarget): Promise<
  Pick<EarlyLeaveDisplayContext, "storeAverageCheckOutAt" | "storeCheckOutCount" | "storeOpenCount">
> {
  const { data, error } = await supabaseServer.from("attendance_records")
    .select("id,user_id,work_date,status,check_in_at,check_out_at").eq("work_date", target.work_date);
  if (error || !data) throw new Error("STORE_CHECKOUT_EVIDENCE_READ_FAILED");
  const day = data as (EarlyLeaveDisplayAttendance & { check_in_at: string | null })[];
  const context = buildEarlyLeaveDisplayContexts([target], day, [],
    day.filter((record) => record.check_in_at !== null && record.check_out_at === null)).get(target.id)!;
  return { storeAverageCheckOutAt: context.storeAverageCheckOutAt, storeCheckOutCount: context.storeCheckOutCount,
    storeOpenCount: context.storeOpenCount };
}
