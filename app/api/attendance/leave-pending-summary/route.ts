import { isAttendanceAdminRole } from "@/lib/attendance/api-policy";
import {
  attendanceAuthFailure,
  attendanceJson,
  requireAttendanceActor,
} from "@/lib/attendance/server-api";
import {
  ATTENDANCE_STATUS,
  LEAVE_PENDING_FILTER,
} from "@/lib/attendance/status";
import { supabaseServer } from "@/lib/supabase/server";
import { scheduleLeaveNotificationRecovery } from "@/lib/notifications/leave-pending";
import { WORK_DETAIL_LIMIT, type LeaveWorkDetail } from "@/lib/auth/work-summary-details";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const auth = await requireAttendanceActor();
    if (!auth.ok) return attendanceAuthFailure(auth);

    if (!isAttendanceAdminRole(auth.actor.role)) {
      return attendanceJson({ ok: false, code: "FORBIDDEN" }, 403);
    }

    const includeDetails = new URL(request.url).searchParams.get("details") === "1";
    const records = supabaseServer.from("attendance_records");
    const query = includeDetails ? records.select("id,work_date,user_id", { count: "exact" })
      : records.select("id,work_date", { count: "exact" });
    const { data, count, error } = await query
      .eq("status", ATTENDANCE_STATUS.LEAVE)
      .or(LEAVE_PENDING_FILTER)
      .order("work_date", { ascending: true })
      .order("id", { ascending: true })
      .limit(includeDetails ? WORK_DETAIL_LIMIT : 1);

    if (error || count === null) {
      console.error("pending leave summary error:", {
        code: error?.code ?? "PENDING_COUNT_UNAVAILABLE",
        message: error?.message,
      });
      return attendanceJson(
        { ok: false, code: "PENDING_LEAVE_SUMMARY_FAILED" },
        500
      );
    }

    const pendingCount = count;
    let items: LeaveWorkDetail[] | undefined;
    if (includeDetails && data?.length === Math.min(count, WORK_DETAIL_LIMIT)) {
      const rows: { id: number; work_date: string; user_id?: number }[] = data;
      const ids = [...new Set(rows.flatMap(row => typeof row.user_id === "number" ? [row.user_id] : []))];
      if (!rows.length) items = [];
      else if (rows.every(row => typeof row.user_id === "number")) {
        const { data: users, error: nameError } = await supabaseServer.from("users")
          .select("id,name").in("id", ids).abortSignal(request.signal);
        const names = new Map(users?.map(user => [Number(user.id), user.name]));
        if (!nameError) items = rows.map(row => ({
          id: Number(row.id), userId: Number(row.user_id), name: names.get(Number(row.user_id)) ?? null, date: row.work_date,
        }));
      }
    }
    scheduleLeaveNotificationRecovery();
    return attendanceJson({
      ok: true,
      pendingCount,
      hasPending: pendingCount > 0,
      oldestWorkDate: data?.[0]?.work_date ?? null,
      oldestRecordId: data?.[0]?.id ?? null,
      ...(items && { items }),
    });
  } catch (error) {
    console.error("pending leave summary exception:", error);
    return attendanceJson(
      { ok: false, code: "PENDING_LEAVE_SUMMARY_FAILED" },
      500
    );
  }
}
