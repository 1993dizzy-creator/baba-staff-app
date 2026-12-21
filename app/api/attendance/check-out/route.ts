import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import { getAttendanceWorkDate, getMinutesDiff } from "@/lib/attendance/time";
import { ATTENDANCE_STATUS } from "@/lib/attendance/status";
import { validateAttendanceActorTarget } from "@/lib/attendance/api-policy";
import {
  attendanceAuthFailure,
  attendanceJson,
  requireAttendanceActor,
} from "@/lib/attendance/server-api";
import { resolveAttendanceRecordPolicy } from "@/lib/attendance/policy-resolution-adapter";
import { scheduleWorkNotificationSweep } from "@/lib/notifications/work";

const MUTATION_RECORD_FIELDS =
  "id,user_id,work_date,status,check_in_at,check_out_at,late_minutes,early_leave_minutes,work_minutes,approval_status";

const messages = {
  ko: {
    missingUser: "사용자 정보가 없습니다.",
    invalidLocation: "매장 위치에서만 퇴근할 수 있습니다.",
    userError: "사용자 조회 중 오류가 발생했습니다.",
    inactiveUser: "활성화된 사용자가 아닙니다.",
    existingError: "출근 기록 확인 중 오류가 발생했습니다.",
    noCheckIn: "출근 기록이 없습니다.",
    alreadyCheckedOut: "이미 퇴근 처리되었습니다.",
    saveError: "퇴근 저장 중 오류가 발생했습니다.",
    success: "퇴근 처리되었습니다.",
    exception: "퇴근 처리 중 오류가 발생했습니다.",
  },
  vi: {
    missingUser: "Không có thông tin người dùng.",
    invalidLocation: "Chỉ có thể chấm công ra khi ở tại cửa hàng.",
    userError: "Đã xảy ra lỗi khi kiểm tra người dùng.",
    inactiveUser: "Tài khoản này không hoạt động.",
    existingError: "Đã xảy ra lỗi khi kiểm tra lịch sử chấm công.",
    noCheckIn: "Không có lịch sử chấm công vào.",
    alreadyCheckedOut: "Bạn đã chấm công ra rồi.",
    saveError: "Đã xảy ra lỗi khi lưu chấm công ra.",
    success: "Đã chấm công ra thành công.",
    exception: "Đã xảy ra lỗi khi xử lý chấm công ra.",
  },
} as const;

type Lang = keyof typeof messages;
type MessageKey = keyof typeof messages.ko;

function getMessage(lang: Lang, key: MessageKey) {
  return messages[lang][key];
}

function getLang(value: unknown): Lang {
  return value === "vi" ? "vi" : "ko";
}


// 09-EXPANSION-FIX: work notifications only after a successful check-out (never on a refused or failed
// write), for the attendance work types only.
export async function POST(req: Request) {
  const startedAt = Date.now();
  const response = await handlePost(req);
  if (response?.ok) scheduleWorkNotificationSweep({ group: "attendance", startedAt });
  return response;
}

async function handlePost(req: Request) {
  let lang: Lang = "ko";

  try {
    const auth = await requireAttendanceActor();
    if (!auth.ok) return attendanceAuthFailure(auth);

    const body = await req.json();
    lang = getLang(body.language);

    const {
      user_id,
      latitude,
      longitude,
      distance_m,
      is_location_valid,
    } = body;

    const target = validateAttendanceActorTarget(auth.actor.id, user_id);
    if (!target.ok) return attendanceJson({ ok: false, code: target.code }, target.status);
    const userId = target.userId;

    if (is_location_valid === false) {
      return NextResponse.json(
        { ok: false, message: getMessage(lang, "invalidLocation") },
        { status: 403 }
      );
    }

    const workDate = getAttendanceWorkDate();
    const nowIso = new Date().toISOString();

    const { data: user, error: userError } = await supabaseServer
      .from("users")
      .select("id, work_start_time, work_end_time, is_system_account")
      .eq("id", userId)
      .eq("is_system_account", false)
      .maybeSingle();

    if (userError) {
      console.error("check-out user error:", userError);
      return NextResponse.json(
        { ok: false, message: getMessage(lang, "userError") },
        { status: 500 }
      );
    }

    if (!user) {
      return attendanceJson(
        {
          ok: false,
          code: "RELOGIN_REQUIRED",
          message: getMessage(lang, "inactiveUser"),
        },
        401
      );
    }

    const { data: existing, error: existingError } = await supabaseServer
      .from("attendance_records")
      .select("id,work_date,check_in_at,check_out_at,late_minutes")
      .eq("user_id", userId)
      .not("check_in_at", "is", null)
      .is("check_out_at", null)
      .order("check_in_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingError) {
      console.error("check-out existing error:", existingError);
      return NextResponse.json(
        { ok: false, message: getMessage(lang, "existingError") },
        { status: 500 }
      );
    }

    if (!existing?.check_in_at) {
      return NextResponse.json(
        { ok: false, message: getMessage(lang, "noCheckIn") },
        { status: 409 }
      );
    }

    if (existing.check_out_at) {
      return NextResponse.json(
        { ok: false, message: getMessage(lang, "alreadyCheckedOut") },
        { status: 409 }
      );
    }

    const workMinutes = getMinutesDiff(existing.check_in_at, nowIso);

    let policyResult;
    try {
      policyResult = await resolveAttendanceRecordPolicy({
        userId,
        workDate: existing.work_date,
        fallbackScheduledStartTime: user.work_start_time,
        fallbackScheduledEndTime: user.work_end_time,
        checkInAt: existing.check_in_at,
        checkOutAt: nowIso,
      });
    } catch (policyError) {
      console.error("check-out policy error:", policyError);
      return NextResponse.json(
        { ok: false, message: getMessage(lang, "saveError") },
        { status: 500 }
      );
    }

    // 출근시각은 퇴근 처리로 바뀌지 않으므로 late_minutes는 출근 시점에 저장된 값을
    // 그대로 유지하고, 조퇴 여부만 공통 정책 엔진(유예 공제 방식)으로 다시 판정한다.
    const earlyLeaveMinutes = policyResult.earlyLeaveMinutes;
    const status =
      earlyLeaveMinutes > 0
        ? ATTENDANCE_STATUS.EARLY_LEAVE
        : Number(existing.late_minutes || 0) > 0
          ? ATTENDANCE_STATUS.LATE
          : ATTENDANCE_STATUS.DONE;

    const { data, error } = await supabaseServer
      .from("attendance_records")
      .update({
        check_out_at: nowIso,
        status,
        work_minutes: workMinutes,
        early_leave_minutes: earlyLeaveMinutes,
        updated_at: nowIso,
      })
      .eq("id", existing.id)
      .select(MUTATION_RECORD_FIELDS)
      .single();

    if (error) {
      console.error("check-out save error:", error);
      return NextResponse.json(
        { ok: false, message: getMessage(lang, "saveError") },
        { status: 500 }
      );
    }

    await supabaseServer.from("attendance_check_logs").insert({
      user_id: String(userId),
      user_name: auth.actor.name,
      username: auth.actor.username,
      work_date: workDate,
      action: "check_out",
      checked_at: nowIso,
      latitude: latitude ?? null,
      longitude: longitude ?? null,
      distance_m: distance_m ?? null,
      is_location_valid: is_location_valid ?? null,
      success: true,
    });

    return NextResponse.json({
      ok: true,
      message: getMessage(lang, "success"),
      record: data,
    });
  } catch (err) {
    console.error("check-out exception:", err);

    return NextResponse.json(
      { ok: false, message: getMessage(lang, "exception") },
      { status: 500 }
    );
  }
}
