import { isAttendanceAdminRole, resolveAttendanceRecordsPolicy } from "@/lib/attendance/api-policy";
import {
  attendanceAuthFailure,
  attendanceJson,
  requireAttendanceActor,
} from "@/lib/attendance/server-api";
import { supabaseServer } from "@/lib/supabase/server";
import { resolveAttendanceRecordPolicy } from "@/lib/attendance/policy-resolution-adapter";
import { isAdminMissingCheckoutReviewAvailable } from "@/lib/attendance/policy-engine";
import { loadEarlyLeaveReviewContexts } from "@/lib/attendance/early-leave-review-server";
import { loadEarlyLeaveDisplayContexts } from "@/lib/attendance/early-leave-display-context-server";
import { createHash } from "node:crypto";

export async function GET(req: Request) {
  try {
    const auth = await requireAttendanceActor();
    if (!auth.ok) return attendanceAuthFailure(auth);

    const policy = resolveAttendanceRecordsPolicy({
      searchParams: new URL(req.url).searchParams,
      actorId: auth.actor.id,
      actorRole: auth.actor.role,
    });
    if (!policy.ok) {
      return attendanceJson({ ok: false, code: policy.code }, policy.status);
    }

    let adminTarget: { id: number; work_start_time: string | null; work_end_time: string | null } | null = null;
    if (policy.scope === "admin_user_month") {
      const { data: target, error: targetError } = await supabaseServer
        .from("users")
        .select("id,work_start_time,work_end_time")
        .eq("id", policy.userId!)
        .maybeSingle();
      if (targetError) {
        console.error("attendance target user error:", targetError);
        return attendanceJson(
          { ok: false, message: "직원 확인 중 오류가 발생했습니다." },
          500
        );
      }
      if (!target) {
        return attendanceJson(
          { ok: false, code: "INVALID_TARGET_USER" },
          400
        );
      }
      adminTarget = target;
    }

    const projection = policy.scope === "leave_month" || policy.scope === "admin_user_month" ||
      (policy.scope === "staff_today" && isAttendanceAdminRole(auth.actor.role))
      ? policy.projection + ",leave_state_version" : policy.projection;
    let query = supabaseServer
      .from("attendance_records")
      .select(projection);

    if (policy.userId !== undefined) query = query.eq("user_id", policy.userId);
    if (policy.workDate) query = query.eq("work_date", policy.workDate);
    if (policy.startDate) query = query.gte("work_date", policy.startDate);
    if (policy.endDate) query = query.lte("work_date", policy.endDate);
    if (policy.status) query = query.eq("status", policy.status);

    const { data, error } = await query.order("work_date", { ascending: true });
    if (error) {
      console.error("attendance records error:", error);
      return attendanceJson(
        {
          ok: false,
          message: "근태 기록 조회 중 오류가 발생했습니다.",
        },
        500
      );
    }

    let records = (data ?? []) as unknown as Array<Record<string, unknown>>;
    if (policy.scope === "leave_month" && !isAttendanceAdminRole(auth.actor.role)) {
      records = records.map(({ leave_state_version, ...record }) =>
        Number(record.user_id) === auth.actor.id ? { ...record, leave_state_version } : record);
    }
    if (policy.scope === "admin_user_month") {
      const targetUser = adminTarget!;
      const earlyLeaveContexts = await loadEarlyLeaveReviewContexts(policy.startDate!, policy.endDate!, targetUser.id);
      records = records.map(record => ({...record, early_leave_review: earlyLeaveContexts.get(Number(record.id)) ?? null}));
      const displayTargets = records.filter((record) => {
        const review = earlyLeaveContexts.get(Number(record.id));
        return review?.earlyLeaveReviewRequired || review?.earlyLeaveSelection;
      }).map((record) => ({ id: Number(record.id), user_id: Number(record.user_id), work_date: String(record.work_date) }));
      const displayContexts = await loadEarlyLeaveDisplayContexts(displayTargets);
      records = records.map((record) => ({ ...record, early_leave_display_context: displayContexts.get(Number(record.id)) ?? null }));
      const now = new Date();
      records = await Promise.all(records.map(async (record) => {
        if (!record.check_in_at || record.check_out_at) return record;
        const resolved = await resolveAttendanceRecordPolicy({
          userId: targetUser.id,
          workDate: String(record.work_date),
          fallbackScheduledStartTime: targetUser.work_start_time,
          fallbackScheduledEndTime: targetUser.work_end_time,
          checkInAt: String(record.check_in_at),
          checkOutAt: null,
          now: now.toISOString(),
        });
        return {
          ...record,
          admin_unresolved: isAdminMissingCheckoutReviewAvailable({
            checkInAt: String(record.check_in_at),
            checkOutAt: null,
            effectiveStoreCloseAt: resolved.effectiveStoreCloseAt,
            now,
          }),
          auto_close_at: resolved.normalCheckoutThresholdAt,
        };
      }));
      const unauthorizedIds = records
        .filter((record) => record.status === "unauthorized_absence")
        .map((record) => Number(record.id));
      if (unauthorizedIds.length > 0) {
        const { data: logs, error: logError } = await supabaseServer
          .from("attendance_record_audit_logs")
          .select("attendance_record_id,actor_user_id,reason,created_at")
          .eq("action", "set_unauthorized_absence")
          .in("attendance_record_id", unauthorizedIds)
          .order("created_at", { ascending: false });
        if (logError) throw new Error(`UNAUTHORIZED_ABSENCE_AUDIT_READ_FAILED:${logError.code}`);
        const actorIds = [...new Set((logs ?? []).map((log) => Number(log.actor_user_id)).filter(Number.isSafeInteger))];
        const { data: actors, error: actorError } = actorIds.length
          ? await supabaseServer.from("users").select("id,name,username").in("id", actorIds)
          : { data: [], error: null };
        if (actorError) throw new Error(`UNAUTHORIZED_ABSENCE_ACTOR_READ_FAILED:${actorError.code}`);
        const actorsById = new Map((actors ?? []).map((actor) => [Number(actor.id), actor.name || actor.username]));
        const latestByRecord = new Map<number, { actorUserId: number; actorName: string | null; reason: string | null; createdAt: string }>();
        for (const log of logs ?? []) {
          const recordId = Number(log.attendance_record_id);
          if (!latestByRecord.has(recordId)) latestByRecord.set(recordId, {
            actorUserId: Number(log.actor_user_id),
            actorName: actorsById.get(Number(log.actor_user_id)) ?? null,
            reason: log.reason,
            createdAt: log.created_at,
          });
        }
        records = records.map((record) => ({
          ...record,
          unauthorized_absence_audit: latestByRecord.get(Number(record.id)) ?? null,
        }));
      }
    }

    if (policy.scope === "staff_today") {
      // Read revision inputs only; avoid recomputing monthly facts on unchanged polls.
      const { data: monthlyRecords, error: revisionError } = await supabaseServer
        .from("attendance_records")
        .select("id,updated_at")
        .gte("work_date", `${policy.workDate!.slice(0, 7)}-01`)
        .lte("work_date", policy.workDate!)
        .order("id");
      if (revisionError) throw new Error("MONTHLY_ATTENDANCE_REVISION_READ_FAILED");
      const monthlyIds = (monthlyRecords ?? []).map((record) => Number(record.id));
      const overrides = monthlyIds.length
        ? await supabaseServer.from("attendance_record_manual_overrides")
          .select("id,attendance_record_id,revoked_at")
          .in("attendance_record_id", monthlyIds).order("id")
        : { data: [], error: null };
      if (overrides.error) throw new Error("MONTHLY_ATTENDANCE_REVISION_READ_FAILED");
      const summaryRevision = createHash("sha256")
        .update(JSON.stringify([monthlyRecords ?? [], overrides.data ?? []])).digest("hex");
      return attendanceJson({ ok: true, records, summaryRevision });
    }
    return attendanceJson({ ok: true, records });
  } catch (err) {
    console.error("attendance records exception:", err);
    return attendanceJson(
      {
        ok: false,
        message: "근태 기록 처리 중 오류가 발생했습니다.",
      },
      500
    );
  }
}
