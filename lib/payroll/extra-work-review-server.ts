import "server-only";
import { supabaseServer } from "@/lib/supabase/server";
import { loadPayrollMonthSnapshot, resolvePayrollOverviewPeriod, type AttendanceRow } from "@/lib/payroll/monthly-run";
import { sameNameLabels, type NamedEmployee } from "@/lib/common/employee-display-name";
import type { PartTimeExtraWorkCandidate } from "@/lib/payroll/part-time-extra-work";

// BABA-NOTIFICATION-10E: extra work of the records behind the notification cards. The payroll calculation itself
// (loadPayrollMonthSnapshot) limited to the employees concerned: one set of reads per payroll month whatever
// the number of cards, without the tax, bonus and adjustment reads of the whole payroll overview.
// 11-B2-PERF-FIX: also without the reads of the month snapshot that cannot change extra work (extraWorkOnly).

export type ExtraWorkReview = {
  attendanceRecordId: number; userId: number; name: string; month: string; businessDate: string;
  checkInAt: string; checkOutAt: string; actualMinutes: number | null;
  scheduleStartTime: string; scheduleEndTime: string; scheduledMinutes: number | null;
  candidateMinutes: number; candidateAmount: number;
  /** 11-B2: the calculation's own parts of those minutes, for display only. */
  beforeScheduleMinutes: number; afterScheduleMinutes: number; excludedBeforeOpenMinutes: number; excludedAfterCloseMinutes: number;
  status: PartTimeExtraWorkCandidate["status"]; sourceHash: string;
  decisionId: number | null; previousDecision: "approved" | "rejected" | null;
  /** The active decision was made by the account that asks; null without one. */
  decidedByMe: boolean | null; paid: boolean;
};
export type ExtraWorkReviewSource = { name: string; user: NamedEmployee | undefined; candidate: PartTimeExtraWorkCandidate; actualMinutes: number | null; scheduledMinutes: number | null };

/** Current candidates of these employees in one payroll month (completed business days only, like the payroll screen). */
async function loadExtraWorkOfUsers(month: string, userIds: readonly number[],
  known?: { period: Awaited<ReturnType<typeof resolvePayrollOverviewPeriod>>; attendance: AttendanceRow[] }): Promise<ExtraWorkReviewSource[]> {
  const period = known?.period ?? await resolvePayrollOverviewPeriod(month);
  if (!period.calculationEndDate || userIds.length === 0) return [];
  const snapshot = await loadPayrollMonthSnapshot(month, {
    calculationEndDate: period.calculationEndDate,
    userIds,
    extraWorkOnly: true,
    ...(known ? { attendancePromise: Promise.resolve({ data: known.attendance, error: null }) } : null),
    // The early-leave decision changes deductions, never extra work: its month-wide read is not needed here.
    earlyLeaveContextsRead: { start: `${month}-01`, end: period.calculationEndDate, userId: undefined, promise: Promise.resolve(new Map()) },
  });
  const users = new Map(snapshot.context.users.map((user) => [user.id, user]));
  return snapshot.employees.flatMap((employee) => {
    const days = (employee.attendanceSnapshot.days ?? []) as Array<{ date: string; facts?: { actualMinutes?: number | null; scheduledMinutes?: number | null } }>;
    return employee.partTimeExtraWork.map((candidate) => {
      const facts = days.find((day) => day.date === candidate.businessDate)?.facts;
      return { name: employee.employeeName, user: users.get(employee.userId), candidate, actualMinutes: facts?.actualMinutes ?? null, scheduledMinutes: facts?.scheduledMinutes ?? null };
    });
  });
}

/**
 * The current extra work of one record for its decision, or null: nothing to decide (gone, another payroll month, no
 * extra work now). The record is read once, whole, next to the business date; its employee comes from it, never
 * from the request. The database checks every one of these values again under its locks before it saves.
 */
export async function loadExtraWorkOfRecord(month: string, id: number): Promise<PartTimeExtraWorkCandidate | null> {
  const [record, period] = await Promise.all([
    supabaseServer.from("attendance_records")
      .select("id,user_id,status,work_date,check_in_at,check_out_at,late_minutes,early_leave_minutes,work_minutes,note,approval_status,updated_at")
      .eq("id", id).maybeSingle(),
    resolvePayrollOverviewPeriod(month),
  ]);
  if (record.error) throw new Error("EXTRA_WORK_RECORD_READ_FAILED");
  const row = record.data as AttendanceRow | null;
  if (!row || String(row.work_date).slice(0, 7) !== month) return null;
  const sources = await loadExtraWorkOfUsers(month, [Number(row.user_id)], { period, attendance: [row] });
  return sources.find(({ candidate }) => Number(candidate.attendanceRecordId) === id)?.candidate ?? null;
}

/** The record's own employee and date: never taken from the request. */
async function readExtraWorkRecords(ids: readonly number[]) {
  const { data, error } = await supabaseServer.from("attendance_records").select("id,user_id,work_date").in("id", [...ids]);
  if (error) throw new Error("EXTRA_WORK_RECORD_READ_FAILED");
  return (data ?? []).map((row) => ({ id: Number(row.id), userId: Number(row.user_id), month: String(row.work_date).slice(0, 7) }));
}

async function paidUserIds(month: string, userIds: readonly number[]) {
  const { data, error } = await supabaseServer.from("payroll_employee_payments")
    .select("user_id,payroll_payment_batches!inner(payroll_month)")
    .eq("payment_status", "paid").eq("payroll_payment_batches.payroll_month", `${month}-01`).in("user_id", [...userIds]);
  if (error) throw new Error("EXTRA_WORK_PAYMENT_READ_FAILED");
  return new Set((data ?? []).map((row) => Number(row.user_id)));
}

/** All requested records in one answer; a record without current extra work is simply not in it. */
export async function loadExtraWorkReviews(ids: readonly number[], actorId: number): Promise<ExtraWorkReview[]> {
  const records = await readExtraWorkRecords(ids);
  const wanted = new Set(records.map((record) => record.id));
  const months = new Map<string, Set<number>>();
  for (const record of records) months.set(record.month, (months.get(record.month) ?? new Set<number>()).add(record.userId));
  const reviews: ExtraWorkReview[] = [];
  const named = new Map<number, NamedEmployee>();
  for (const [month, users] of months) {
    const userIds = [...users];
    const [sources, paid] = await Promise.all([loadExtraWorkOfUsers(month, userIds), paidUserIds(month, userIds)]);
    for (const { user } of sources) if (user) named.set(user.id, user);
    for (const { name, candidate, actualMinutes, scheduledMinutes } of sources) {
      if (!wanted.has(Number(candidate.attendanceRecordId))) continue;
      reviews.push({
        attendanceRecordId: Number(candidate.attendanceRecordId), userId: candidate.userId, name, month, businessDate: candidate.businessDate,
        checkInAt: candidate.checkInAt, checkOutAt: candidate.checkOutAt, actualMinutes,
        scheduleStartTime: candidate.scheduleStartTime, scheduleEndTime: candidate.scheduleEndTime, scheduledMinutes,
        candidateMinutes: candidate.candidateMinutes, candidateAmount: candidate.candidateAmount,
        beforeScheduleMinutes: candidate.beforeScheduleMinutes, afterScheduleMinutes: candidate.afterScheduleMinutes,
        excludedBeforeOpenMinutes: candidate.excludedBeforeOpenMinutes, excludedAfterCloseMinutes: candidate.excludedAfterCloseMinutes,
        status: candidate.status, sourceHash: candidate.sourceHash,
        decisionId: candidate.decision?.id ?? null, previousDecision: candidate.decision?.decision ?? null,
        decidedByMe: candidate.decision ? candidate.decision.decidedBy === actorId : null, paid: paid.has(candidate.userId),
      });
    }
  }
  // Told apart among the employees read here only: no further employee is read for a name.
  const labels = sameNameLabels([...named.values()]);
  return reviews.map((review) => ({ ...review, name: labels.get(review.userId) ?? review.name }));
}
