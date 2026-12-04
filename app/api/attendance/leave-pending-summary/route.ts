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

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const auth = await requireAttendanceActor();
    if (!auth.ok) return attendanceAuthFailure(auth);

    if (!isAttendanceAdminRole(auth.actor.role)) {
      return attendanceJson({ ok: false, code: "FORBIDDEN" }, 403);
    }

    const { data, count, error } = await supabaseServer
      .from("attendance_records")
      .select("id,work_date", { count: "exact" })
      .eq("status", ATTENDANCE_STATUS.LEAVE)
      .or(LEAVE_PENDING_FILTER)
      .order("work_date", { ascending: true })
      .order("id", { ascending: true })
      .limit(1);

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
    scheduleLeaveNotificationRecovery();
    return attendanceJson({
      ok: true,
      pendingCount,
      hasPending: pendingCount > 0,
      oldestWorkDate: data?.[0]?.work_date ?? null,
      oldestRecordId: data?.[0]?.id ?? null,
    });
  } catch (error) {
    console.error("pending leave summary exception:", error);
    return attendanceJson(
      { ok: false, code: "PENDING_LEAVE_SUMMARY_FAILED" },
      500
    );
  }
}
