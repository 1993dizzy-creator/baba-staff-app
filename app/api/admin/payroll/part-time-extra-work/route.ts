import { supabaseServer } from "@/lib/supabase/server";
import { validPayrollMonth } from "@/lib/payroll/monthly-run";
import { loadPayrollOverview } from "@/lib/payroll/overview-server";
import { payrollJson, requirePayrollActor } from "@/lib/payroll/server";
import { paidExtraWorkAmount, paidExtraWorkRows } from "@/lib/payroll/paid-extra-work";
import { loadExtraWorkOfRecord, loadExtraWorkReviews } from "@/lib/payroll/extra-work-review-server";
import type { PartTimeExtraWorkCandidate } from "@/lib/payroll/part-time-extra-work";
import { scheduleWorkNotificationSweep, syncWorkSubject } from "@/lib/notifications/work";
import { EXTRA_WORK_NOTIFICATION_TYPE } from "@/lib/notifications/types";

export const dynamic = "force-dynamic";

const validId = (value: unknown) => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const MAX_REVIEW_RECORDS = 100;
/** Answers that prove the decision transaction was refused or rolled back: nothing was saved. */
const ROLLED_BACK = new Set(["22023", "42501", "55000", "55P03", "40P01", "40001", "23505", "23514"]);
/**
 * 11-B2-PERF-FIX: a decision whose reads took longer than this is not started any more. The window waits 20 s for the
 * answer and one database statement ends after 8 s: without this limit a slow request saves long after the window
 * gave up, while the record is shown as undecided.
 */
const WRITE_START_LIMIT_MS = 10_000;
const FUNCTION_MISSING = new Set(["PGRST202", "42883"]);

const decisionArgs = (month: string, candidate: PartTimeExtraWorkCandidate, decision: string, reason: string | null, actorId: number) => ({
  p_payroll_month: `${month}-01`,
  p_attendance_record_id: Number(candidate.attendanceRecordId),
  p_user_id: candidate.userId,
  p_business_date: candidate.businessDate,
  p_decision: decision,
  p_candidate_minutes: candidate.candidateMinutes,
  p_candidate_amount: candidate.candidateAmount,
  p_hourly_rate_amount: candidate.hourlyRateAmount,
  p_before_schedule_minutes: candidate.beforeScheduleMinutes,
  p_after_schedule_minutes: candidate.afterScheduleMinutes,
  p_excluded_before_open_minutes: candidate.excludedBeforeOpenMinutes,
  p_excluded_after_close_minutes: candidate.excludedAfterCloseMinutes,
  p_schedule_start_time: candidate.scheduleStartTime,
  p_schedule_end_time: candidate.scheduleEndTime,
  p_store_open_time: candidate.storeOpenTime,
  p_store_close_time: candidate.storeCloseTime,
  p_source_hash: candidate.sourceHash,
  p_source_snapshot: candidate.sourceSnapshot,
  p_decision_reason: reason,
  p_actor_user_id: actorId,
});

/**
 * Nothing was saved. `changed`: proven by the record, its source hash or its active decision, so a series may go on
 * with the next record. False: only rolled back (lock timeout, deadlock, serialization, another refusal).
 */
const notSaved = (changed: boolean) => payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_STALE", changed }, 409);

/**
 * 10E: a decision made on a notification card. The card's source hash and its active decision (none, or the one
 * that went stale) must still be the current ones: compared here on a fresh calculation of that one record,
 * then again by the database under the payroll locks. Any difference or failed read saves nothing.
 * `more`: another decision of the same series follows at once. The record's own notification is settled here every
 * time; the sweep of the whole group (other records) then runs once, after the last one.
 */
async function decideFromCard(input: { month: string; attendanceRecordId: number; decision: string; sourceHash: string;
  reason: string | null; expectedDecisionId: number | null; actorId: number; more: boolean; startedAt: number }) {
  const { month, attendanceRecordId, expectedDecisionId } = input;
  let candidate: PartTimeExtraWorkCandidate | null;
  try {
    candidate = await loadExtraWorkOfRecord(month, attendanceRecordId);
  } catch {
    return payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_UNAVAILABLE" }, 503);
  }
  if (!candidate || candidate.sourceHash !== input.sourceHash || (candidate.decision?.id ?? null) !== expectedDecisionId
    || (candidate.status !== "review_required" && candidate.status !== "stale")) {
    return notSaved(true);
  }
  if (Date.now() - input.startedAt > WRITE_START_LIMIT_MS) return payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_UNAVAILABLE" }, 503);
  const { data, error } = await supabaseServer.rpc("payroll_admin_set_extra_work_decision_checked_v1", {
    ...decisionArgs(month, candidate, input.decision, input.reason, input.actorId), p_expected_decision_id: expectedDecisionId,
  });
  if (error) {
    if (error.message.includes("PAID")) return payrollJson({ ok: false, code: "PAYROLL_EMPLOYEE_ALREADY_PAID" }, 409);
    if (error.message.includes("FORBIDDEN")) return payrollJson({ ok: false, code: "FORBIDDEN" }, 403);
    if (FUNCTION_MISSING.has(error.code ?? "")) return payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_UNAVAILABLE" }, 503);
    if (ROLLED_BACK.has(error.code ?? "")) return notSaved(error.message.includes("PAYROLL_EXTRA_WORK_STALE_SOURCE"));
    // No proof either way (timeout, lost connection): the card says so and reads the current state.
    return payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_DECISION_FAILED" }, 500);
  }
  if (data?.status === "changed") return notSaved(true);
  if (data?.status !== "created") return payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_DECISION_FAILED" }, 500);
  const settled = await syncWorkSubject(EXTRA_WORK_NOTIFICATION_TYPE, attendanceRecordId);
  if (!settled || !input.more) scheduleWorkNotificationSweep({ group: "extraWork" });
  return payrollJson({ ok: true, decision: data });
}

async function paidPaymentsByUser(month: string) {
  const { data: batch, error: batchError } = await supabaseServer
    .from("payroll_payment_batches").select("id").eq("payroll_month", `${month}-01`).maybeSingle();
  if (batchError) throw batchError;
  if (!batch) return new Map<number, Record<string, unknown>>();
  const { data, error } = await supabaseServer.from("payroll_employee_payments")
    .select("user_id,calculation_snapshot").eq("payroll_batch_id", batch.id).eq("payment_status", "paid");
  if (error) throw error;
  return new Map((data ?? []).map(row => [Number(row.user_id), row]));
}

export async function GET(request: Request) {
  const auth = await requirePayrollActor();
  if (auth.response) return auth.response;
  const url = new URL(request.url);
  const rawIds = url.searchParams.get("attendanceIds");
  if (rawIds !== null) {
    // 10E: the notification cards, all in one read.
    const ids = [...new Set(rawIds.split(","))];
    if (ids.length > MAX_REVIEW_RECORDS || ids.some((id) => !/^[1-9]\d{0,15}$/.test(id) || !validId(id))) {
      return payrollJson({ ok: false, code: "INVALID_EXTRA_WORK_QUERY" }, 400);
    }
    try {
      return payrollJson({ ok: true, reviews: await loadExtraWorkReviews(ids.map(Number)) });
    } catch {
      return payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_READ_FAILED" }, 500);
    }
  }
  const month = validPayrollMonth(url.searchParams.get("month"));
  const rawUserId = url.searchParams.get("userId");
  const userId = rawUserId === null ? undefined : validId(rawUserId) ?? undefined;
  if (!month || (rawUserId !== null && userId === undefined)) return payrollJson({ ok: false, code: "INVALID_EXTRA_WORK_QUERY" }, 400);
  try {
    const [overview, paid] = await Promise.all([loadPayrollOverview(month, { userId }), paidPaymentsByUser(month)]);
    const employees = overview.employees.filter(employee => employee.contract && employee.contract.calculationBasis !== "fixed_monthly").map(employee => {
      const paidPayment = paid.get(employee.userId);
      const snapshot = paidPayment?.calculation_snapshot as Record<string, unknown> | null | undefined;
      const candidates = paidPayment ? paidExtraWorkRows(snapshot ?? null) : employee.partTimeExtraWork;
      return {
      userId: employee.userId,
      name: employee.name,
      paid: Boolean(paidPayment),
      summary: {
        candidateMinutes: candidates.reduce((sum, row) => sum + row.candidateMinutes, 0),
        approvedMinutes: candidates.filter(row => row.status === "approved").reduce((sum, row) => sum + row.candidateMinutes, 0),
        approvedAmount: paidPayment ? paidExtraWorkAmount(snapshot ?? null) : employee.amounts.partTimeExtraWorkAmount,
        reviewRequiredCount: candidates.filter(row => row.status === "review_required" || row.status === "stale").length,
      },
      candidates,
    };});
    return payrollJson({ ok: true, month, employees });
  } catch {
    return payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_READ_FAILED" }, 500);
  }
}

export async function POST(request: Request) {
  const startedAt = Date.now();
  const auth = await requirePayrollActor();
  if (auth.response || !auth.actor) return auth.response;
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const month = validPayrollMonth(typeof body?.month === "string" ? body.month : null);
  const attendanceRecordId = validId(body?.attendanceRecordId);
  const decision = body?.decision === "approved" || body?.decision === "rejected" ? body.decision : null;
  const sourceHash = typeof body?.sourceHash === "string" && /^[a-f0-9]{64}$/.test(body.sourceHash) ? body.sourceHash : null;
  const decisionReason = typeof body?.decisionReason === "string" ? body.decisionReason.trim() || null : null;
  if (!month || !attendanceRecordId || !decision || !sourceHash) return payrollJson({ ok: false, code: "INVALID_EXTRA_WORK_DECISION" }, 400);
  if (body && "expected" in body) {
    const expected = body.expected as { decisionId?: unknown } | null;
    if (!expected || typeof expected !== "object" || !("decisionId" in expected)
      || (expected.decisionId !== null && (typeof expected.decisionId !== "number" || !validId(expected.decisionId)))) {
      return payrollJson({ ok: false, code: "INVALID_EXTRA_WORK_DECISION" }, 400);
    }
    return decideFromCard({ month, attendanceRecordId, decision, sourceHash, reason: decisionReason,
      expectedDecisionId: expected.decisionId as number | null, actorId: auth.actor.id, more: body.more === true, startedAt });
  }
  try {
    const overview = await loadPayrollOverview(month);
    const candidate = overview.employees.flatMap(employee => employee.partTimeExtraWork).find(row => row.attendanceRecordId === attendanceRecordId);
    if (!candidate) return payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_NOT_FOUND" }, 404);
    if (candidate.sourceHash !== sourceHash) return payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_STALE", current: candidate }, 409);
    const { data, error } = await supabaseServer.rpc("payroll_admin_set_part_time_extra_work_decision_v1",
      decisionArgs(month, candidate, decision, decisionReason, auth.actor.id));
    if (error) {
      if (error.message.includes("STALE_SOURCE")) return payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_STALE" }, 409);
      if (error.message.includes("PAID")) return payrollJson({ ok: false, code: "PAYROLL_EMPLOYEE_ALREADY_PAID" }, 409);
      if (error.message.includes("FORBIDDEN")) return payrollJson({ ok: false, code: "FORBIDDEN" }, 403);
      throw error;
    }
    scheduleWorkNotificationSweep({ group: "extraWork" });
    return payrollJson({ ok: true, decision: data });
  } catch {
    return payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_DECISION_FAILED" }, 500);
  }
}

export async function DELETE(request: Request) {
  const auth = await requirePayrollActor();
  if (auth.response || !auth.actor) return auth.response;
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const attendanceRecordId = validId(body?.attendanceRecordId);
  const cancellationReason = typeof body?.cancellationReason === "string" ? body.cancellationReason.trim() : "";
  if (!attendanceRecordId || !cancellationReason) return payrollJson({ ok: false, code: "INVALID_EXTRA_WORK_CANCELLATION" }, 400);
  const { data, error } = await supabaseServer.rpc("payroll_admin_cancel_part_time_extra_work_decision_v1", {
      p_attendance_record_id: attendanceRecordId,
      p_reason: cancellationReason,
    p_actor_user_id: auth.actor.id,
  });
  if (error) {
    if (error.message.includes("PAID")) return payrollJson({ ok: false, code: "PAYROLL_EMPLOYEE_ALREADY_PAID" }, 409);
    if (error.message.includes("FORBIDDEN")) return payrollJson({ ok: false, code: "FORBIDDEN" }, 403);
    return payrollJson({ ok: false, code: "PAYROLL_EXTRA_WORK_CANCELLATION_FAILED" }, 500);
  }
  scheduleWorkNotificationSweep({ group: "extraWork" });
  return payrollJson({ ok: true, decision: data });
}
