import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import {
  ATTENDANCE_STATUS,
  APPROVAL_STATUS,
  LEAVE_ACTION,
} from "@/lib/attendance/status";
import { isValidAttendanceDate, validateLeaveRequestTarget } from "@/lib/attendance/api-policy";
import { canCancelOwnLeave } from "@/lib/attendance/mutation-policy";
import { leaveStateChangedMessage, readObservedLeaveState } from "@/lib/attendance/leave-state";
import { scheduleLeaveNotification } from "@/lib/notifications/leave-pending";
import {
  attendanceAuthFailure,
  attendanceJson,
  requireAttendanceActor,
} from "@/lib/attendance/server-api";
import {
  ATTENDANCE_TRACKING_DISABLED_CODE,
  getAttendanceTrackingDisabledMessage,
  isAttendanceTrackingUser,
} from "@/lib/attendance/tracking-policy";

const messages = {
  ko: {
    missingAction: "요청 구분이 없습니다.",
    missingUser: "사용자 정보가 없습니다.",
    missingDate: "휴무 날짜가 없습니다.",
    existingError: "휴무 신청 확인 중 오류가 발생했습니다.",
    alreadyRequested: "이미 휴무 신청이 있습니다.",
    blockedByWork:
      "이미 출근 또는 근무 기록이 있는 날짜에는 휴무를 신청할 수 없습니다. 관리자에게 근태 보정을 요청해주세요.",
    createError: "휴무 신청 저장 중 오류가 발생했습니다.",
    cancelError: "휴무 신청 취소 중 오류가 발생했습니다.",
    noCancelTarget: "취소할 휴무 신청이 없습니다.",
    successRequest: "휴무 신청되었습니다.",
    successCancel: "휴무 신청이 취소되었습니다.",
    exception: "휴무 처리 중 오류가 발생했습니다.",
  },
  vi: {
    missingAction: "Không có loại yêu cầu.",
    missingUser: "Không có thông tin người dùng.",
    missingDate: "Không có ngày nghỉ.",
    existingError: "Đã xảy ra lỗi khi kiểm tra yêu cầu nghỉ.",
    alreadyRequested: "Đã có yêu cầu nghỉ cho ngày này.",
    blockedByWork:
      "Không thể đăng ký nghỉ vào ngày đã có dữ liệu chấm công hoặc đang làm việc. Vui lòng liên hệ quản lý để điều chỉnh chấm công.",
    createError: "Đã xảy ra lỗi khi lưu yêu cầu nghỉ.",
    cancelError: "Đã xảy ra lỗi khi hủy yêu cầu nghỉ.",
    noCancelTarget: "Không có yêu cầu nghỉ để hủy.",
    successRequest: "Đã đăng ký nghỉ.",
    successCancel: "Đã hủy yêu cầu nghỉ.",
    exception: "Đã xảy ra lỗi khi xử lý nghỉ.",
  },
} as const;

type Lang = keyof typeof messages;
const MUTATION_RECORD_FIELDS =
  "id,user_id,work_date,status,note,approval_status,approved_by,approved_at,created_at,updated_at,leave_state_version";

function getLang(value: unknown): Lang {
  return value === "vi" ? "vi" : "ko";
}

export async function POST(req: Request) {
  let lang: Lang = "ko";

  try {
    const auth = await requireAttendanceActor();
    if (!auth.ok) return attendanceAuthFailure(auth);

    const body = await req.json();
    lang = getLang(body.language);

    const { action, user_id, work_date, record_id, note } = body;

    if (!action) {
      return NextResponse.json(
        { ok: false, message: messages[lang].missingAction },
        { status: 400 }
      );
    }

    if (action === LEAVE_ACTION.REQUEST) {
      const target = validateLeaveRequestTarget(auth.actor.id, user_id);
      if (!target.ok) return attendanceJson({ ok: false, code: target.code }, target.status);
      const userId = target.userId;

      if (typeof work_date !== "string" || !isValidAttendanceDate(work_date)) {
        return NextResponse.json(
          { ok: false, message: messages[lang].missingDate },
          { status: 400 }
        );
      }

      const { data: trackingUser, error: trackingUserError } = await supabaseServer
        .from("users")
        .select("attendance_tracking_enabled, is_system_account")
        .eq("id", userId)
        .maybeSingle();

      if (trackingUserError) {
        console.error("leave tracking user error:", trackingUserError);
        return NextResponse.json(
          { ok: false, message: messages[lang].existingError },
          { status: 500 }
        );
      }

      if (!trackingUser || !isAttendanceTrackingUser(trackingUser)) {
        return NextResponse.json(
          {
            ok: false,
            code: ATTENDANCE_TRACKING_DISABLED_CODE,
            message: getAttendanceTrackingDisabledMessage(lang),
          },
          { status: 409 }
        );
      }

      const { data: existing, error: existingError } = await supabaseServer
        .from("attendance_records")
        .select("id, status, check_in_at")
        .eq("user_id", userId)
        .eq("work_date", work_date)
        .maybeSingle();

      if (existingError) {
        console.error("leave existing error:", existingError);
        return NextResponse.json(
          { ok: false, message: messages[lang].existingError },
          { status: 500 }
        );
      }

      if (existing?.status === ATTENDANCE_STATUS.LEAVE) {
        return NextResponse.json(
          { ok: false, message: messages[lang].alreadyRequested },
          { status: 409 }
        );
      }

      const workInProgressStatuses: string[] = [
        ATTENDANCE_STATUS.WORKING,
        ATTENDANCE_STATUS.DONE,
        ATTENDANCE_STATUS.LATE,
        ATTENDANCE_STATUS.EARLY_LEAVE,
        ATTENDANCE_STATUS.UNAUTHORIZED_ABSENCE,
      ];

      if (
        existing &&
        (Boolean(existing.check_in_at) ||
          workInProgressStatuses.includes(existing.status))
      ) {
        return NextResponse.json(
          { ok: false, message: messages[lang].blockedByWork },
          { status: 409 }
        );
      }

      const { data, error } = await supabaseServer
        .from("attendance_records")
        .insert({
          user_id: userId,
          work_date,
          status: ATTENDANCE_STATUS.LEAVE,
          note: note || "",
          approval_status: APPROVAL_STATUS.PENDING,
        })
        .select(MUTATION_RECORD_FIELDS)
        .single();

      if (error) {
        if (error.code === "23505") {
          return attendanceJson({ ok: false, message: messages[lang].alreadyRequested }, 409);
        }
        console.error("leave create error:", error);
        return NextResponse.json(
          { ok: false, message: messages[lang].createError },
          { status: 500 }
        );
      }

      scheduleLeaveNotification(data.id, data.leave_state_version);
      return NextResponse.json({
        ok: true,
        message: messages[lang].successRequest,
        record: data,
      });
    }

    if (action === LEAVE_ACTION.CANCEL) {
      if (!Number.isSafeInteger(record_id) || record_id <= 0) {
        return NextResponse.json(
          { ok: false, message: messages[lang].noCancelTarget },
          { status: 400 }
        );
      }

      const { data: targetRecord, error: targetError } = await supabaseServer
        .from("attendance_records")
        .select("id,user_id,status,approval_status,leave_state_version")
        .eq("id", record_id)
        .eq("status", ATTENDANCE_STATUS.LEAVE)
        .maybeSingle();

      if (targetError) {
        console.error("leave cancel target error:", targetError);
        return NextResponse.json(
          { ok: false, message: messages[lang].cancelError },
          { status: 500 }
        );
      }
      if (!targetRecord) {
        return NextResponse.json(
          { ok: false, message: messages[lang].noCancelTarget },
          { status: 404 }
        );
      }
      if (!canCancelOwnLeave({
        actorId: auth.actor.id,
        recordUserId: targetRecord.user_id,
      })) {
        return attendanceJson({ ok: false, code: "FORBIDDEN" }, 403);
      }

      const observed = readObservedLeaveState(body);
      const conflict = () => attendanceJson({ ok: false, code: "LEAVE_REQUEST_STATE_CHANGED",
        message: leaveStateChangedMessage[lang] }, 409);
      if (!observed || targetRecord.approval_status !== observed.approval ||
          targetRecord.leave_state_version !== observed.version) return conflict();

      const { data: result, error } = await supabaseServer.rpc("attendance_change_leave_v1", {
        p_record_id: record_id, p_version: observed.version, p_approval: observed.approval,
        p_actor_user_id: auth.actor.id, p_action: action,
      });

      if (error) {
        console.error("leave cancel error:", error);
        return NextResponse.json(
          { ok: false, message: messages[lang].cancelError },
          { status: 500 }
        );
      }

      if (result?.status === "forbidden") return attendanceJson({ ok: false, code: "FORBIDDEN" }, 403);
      if (result?.status !== "ok" || !result.record) return conflict();
      const data = result.record;

      scheduleLeaveNotification(data.id, data.leave_state_version);
      return NextResponse.json({
        ok: true,
        message: messages[lang].successCancel,
        record: data,
      });
    }

    return NextResponse.json(
      { ok: false, message: messages[lang].missingAction },
      { status: 400 }
    );
  } catch (err) {
    console.error("leave exception:", err);

    return NextResponse.json(
      { ok: false, message: messages[lang].exception },
      { status: 500 }
    );
  }
}
