import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import {
  APPROVAL_STATUS,
  LEAVE_ACTION,
  isPendingLeaveApproval,
} from "@/lib/attendance/status";
import { isAttendanceAdminRole } from "@/lib/attendance/api-policy";
import { getAdminLeaveCancellationDecision } from "@/lib/attendance/mutation-policy";
import { leaveStateChangedMessage, readObservedLeaveState } from "@/lib/attendance/leave-state";
import { scheduleLeaveNotification } from "@/lib/notifications/leave-pending";
import {
  attendanceAuthFailure,
  attendanceJson,
  requireAttendanceActor,
} from "@/lib/attendance/server-api";

const messages = {
  ko: {
    missingAction: "요청 구분이 없습니다.",
    missingRecord: "휴무 신청 정보가 없습니다.",
    noPermission: "권한이 없습니다.",
    updateError: "휴무 승인 처리 중 오류가 발생했습니다.",
    noTarget: "처리된 휴무 신청이 없습니다.",
    successApprove: "휴무 승인되었습니다.",
    successCancelApproval: "휴무 승인이 취소되었습니다.",
    successCancelRequest: "휴무 신청을 취소했습니다.",
    cancelApprovalFirst: "승인을 먼저 취소한 후 신청을 취소해 주세요.",
    cancelNotFound: "이미 취소되었거나 존재하지 않는 신청입니다.",
    invalidCancelState: "현재 상태에서는 휴무 신청을 취소할 수 없습니다.",
    exception: "휴무 승인 처리 중 오류가 발생했습니다.",
  },
  vi: {
    missingAction: "Không có loại yêu cầu.",
    missingRecord: "Không có thông tin yêu cầu nghỉ.",
    noPermission: "Không có quyền.",
    updateError: "Đã xảy ra lỗi khi xử lý duyệt nghỉ.",
    noTarget: "Không có yêu cầu nghỉ nào được xử lý.",
    successApprove: "Đã duyệt ngày nghỉ.",
    successCancelApproval: "Đã hủy duyệt ngày nghỉ.",
    successCancelRequest: "Đã hủy đơn đăng ký nghỉ.",
    cancelApprovalFirst: "Vui lòng hủy phê duyệt trước, sau đó hủy đơn đăng ký.",
    cancelNotFound: "Đơn đăng ký đã bị hủy hoặc không còn tồn tại.",
    invalidCancelState: "Không thể hủy đơn nghỉ ở trạng thái hiện tại.",
    exception: "Đã xảy ra lỗi khi xử lý duyệt nghỉ.",
  },
} as const;

type Lang = keyof typeof messages;

function getLang(value: unknown): Lang {
  return value === "vi" ? "vi" : "ko";
}

export async function POST(req: Request) {
  let lang: Lang = "ko";

  try {
    const auth = await requireAttendanceActor();
    if (!auth.ok) return attendanceAuthFailure(auth);
    if (!isAttendanceAdminRole(auth.actor.role)) {
      return attendanceJson({ ok: false, code: "FORBIDDEN", message: messages[lang].noPermission }, 403);
    }

    const body = await req.json();
    lang = getLang(body.language);

    const { action, record_id } = body;

    if (!action) {
      return NextResponse.json(
        { ok: false, message: messages[lang].missingAction },
        { status: 400 }
      );
    }

    if (!Number.isSafeInteger(record_id) || record_id <= 0) {
      return NextResponse.json(
        { ok: false, message: messages[lang].missingRecord },
        { status: 400 }
      );
    }

    const observed = readObservedLeaveState(body);
    const conflict = () => attendanceJson({ ok: false, code: "LEAVE_REQUEST_STATE_CHANGED",
      message: leaveStateChangedMessage[lang] }, 409);
    if (action === LEAVE_ACTION.APPROVE || action === LEAVE_ACTION.CANCEL_APPROVAL) {
      const approve = action === LEAVE_ACTION.APPROVE;
      if (!observed || !(approve ? isPendingLeaveApproval(observed.approval) : observed.approval === APPROVAL_STATUS.APPROVED)) {
        return conflict();
      }
      const { data: result, error } = await supabaseServer.rpc("attendance_change_leave_v1", {
        p_record_id: record_id, p_version: observed.version, p_approval: observed.approval,
        p_actor_user_id: auth.actor.id, p_action: action,
      });

      if (error) {
        console.error("leave approval state error:", error);
        return NextResponse.json(
          { ok: false, message: messages[lang].updateError },
          { status: 500 }
        );
      }

      if (result?.status === "forbidden") return attendanceJson({ ok: false, code: "FORBIDDEN" }, 403);
      if (result?.status !== "ok" || !result.record) return conflict();
      const data = result.record;

      scheduleLeaveNotification(data.id, approve ? observed.version : data.leave_state_version);
      return NextResponse.json({
        ok: true,
        message: approve ? messages[lang].successApprove : messages[lang].successCancelApproval,
        record: data,
      });
    }

    if (action === LEAVE_ACTION.CANCEL_REQUEST) {
      const attendanceId =
        typeof record_id === "number" ? record_id : Number.NaN;
      if (!Number.isSafeInteger(attendanceId) || attendanceId <= 0) {
        return attendanceJson(
          { ok: false, code: "INVALID_LEAVE_REQUEST", message: messages[lang].missingRecord },
          400
        );
      }

      const { data: targetRecord, error: targetError } = await supabaseServer
        .from("attendance_records")
        .select("id,status,approval_status,leave_state_version")
        .eq("id", attendanceId)
        .maybeSingle();

      if (targetError) {
        console.error("leave admin cancel target error:", targetError);
        return attendanceJson(
          { ok: false, code: "LEAVE_REQUEST_CANCEL_FAILED", message: messages[lang].updateError },
          500
        );
      }

      const decision = getAdminLeaveCancellationDecision(targetRecord);
      if (!decision.ok) {
        const message =
          decision.code === "APPROVAL_MUST_BE_CANCELLED_FIRST"
            ? messages[lang].cancelApprovalFirst
            : decision.code === "LEAVE_REQUEST_NOT_FOUND"
              ? messages[lang].cancelNotFound
              : messages[lang].invalidCancelState;
        return attendanceJson({ ok: false, code: decision.code, message }, decision.status);
      }

      if (!observed || targetRecord?.approval_status !== observed.approval ||
          targetRecord?.leave_state_version !== observed.version) return conflict();

      const { data: result, error } = await supabaseServer.rpc("attendance_change_leave_v1", {
        p_record_id: attendanceId, p_version: observed.version, p_approval: observed.approval,
        p_actor_user_id: auth.actor.id, p_action: action,
      });

      if (error) {
        console.error("leave admin cancel request error:", error);
        return attendanceJson(
          { ok: false, code: "LEAVE_REQUEST_CANCEL_FAILED", message: messages[lang].updateError },
          500
        );
      }

      if (result?.status === "forbidden") return attendanceJson({ ok: false, code: "FORBIDDEN" }, 403);
      if (result?.status !== "ok" || !result.record) {
        const { data: currentRecord, error: currentError } = await supabaseServer
          .from("attendance_records")
          .select("status,approval_status")
          .eq("id", attendanceId)
          .maybeSingle();

        if (currentError) {
          console.error("leave admin cancel conflict check error:", currentError);
          return attendanceJson(
            { ok: false, code: "LEAVE_REQUEST_CANCEL_FAILED", message: messages[lang].updateError },
            500
          );
        }

        const currentDecision = getAdminLeaveCancellationDecision(currentRecord);
        const code = currentDecision.ok
          ? "LEAVE_REQUEST_STATE_CHANGED"
          : currentDecision.code;
        const status = currentDecision.ok ? 409 : currentDecision.status;
        const message =
          code === "LEAVE_REQUEST_NOT_FOUND"
            ? messages[lang].cancelNotFound
            : code === "APPROVAL_MUST_BE_CANCELLED_FIRST"
              ? messages[lang].cancelApprovalFirst
              : messages[lang].invalidCancelState;
        return attendanceJson({ ok: false, code, message }, status);
      }

      const data = result.record;
      scheduleLeaveNotification(data.id, observed.version);
      return attendanceJson({
        ok: true,
        message: messages[lang].successCancelRequest,
        record: data,
      });
    }

    return NextResponse.json(
      { ok: false, message: messages[lang].missingAction },
      { status: 400 }
    );
  } catch (err) {
    console.error("leave admin exception:", err);

    return NextResponse.json(
      { ok: false, message: messages[lang].exception },
      { status: 500 }
    );
  }
}
