import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import {
  getAttendanceWorkDate,
  getMinutesDiff,
  makeCheckInIso,
  makeCheckOutIso,
  makeIsoFromLocalDateTime,
} from "@/lib/attendance/time";
import {
  ATTENDANCE_STATUS,
  APPROVAL_STATUS,
} from "@/lib/attendance/status";
import { isAttendanceAdminRole } from "@/lib/attendance/api-policy";
import { isLeaveVersion, leaveStateChangedMessage } from "@/lib/attendance/leave-state";
import { scheduleLeaveNotification } from "@/lib/notifications/leave-pending";
import {
  attendanceAuthFailure,
  requireAttendanceActor,
} from "@/lib/attendance/server-api";
import {
  createAttendancePolicyDateReads,
  resolveAttendanceRecordPolicy,
} from "@/lib/attendance/policy-resolution-adapter";
import {
  getAdminMissingCheckoutReviewAt,
  isAdminMissingCheckoutReviewAvailable,
} from "@/lib/attendance/policy-engine";
import { recordAttendanceAuditLog } from "@/lib/attendance/audit-log";
import { EARLY_LEAVE_REVIEW_START_DATE, isEarlyLeaveSelection } from "@/lib/attendance/early-leave-review";
import { loadEarlyLeaveReviewContexts } from "@/lib/attendance/early-leave-review-server";
import { loadEarlyLeaveDisplayContexts, loadStoreCheckoutEvidence } from "@/lib/attendance/early-leave-display-context-server";
import {
  ATTENDANCE_TRACKING_DISABLED_CODE,
  getAttendanceTrackingDisabledMessage,
  isAttendanceTrackingUser,
} from "@/lib/attendance/tracking-policy";
import { scheduleWorkNotificationSweep, syncWorkSubject } from "@/lib/notifications/work";
import { matchesExpectedEvidence, matchesExpectedReview } from "@/lib/attendance/expected-review";

type Action =
  | "force_check_in"
  | "force_check_out"
  | "set_leave"
  | "update_record"
  | "normalize_late"
  | "resolve_early_leave"
  | "auto_close_missing_checkout"
  | "delete_orphan_record"
  | "cancel_check_in"
  | "cancel_check_out"
  | "cancel_leave"
  | "set_unauthorized_absence"
  | "cancel_unauthorized_absence";

const MUTATION_RECORD_FIELDS =
  "id,user_id,work_date,status,check_in_at,check_out_at,late_minutes,early_leave_minutes,work_minutes,note,approval_status,approved_by,approved_at,is_staff_direct_leave,created_at,updated_at";

type ObservedAttendance = {
  id: number;
  user_id: number;
  work_date: string;
  status: string;
  approval_status: string | null;
  leave_state_version: string | null;
};

function mutateObservedAttendance(record: ObservedAttendance, payload: Record<string, unknown> | null) {
  const records = supabaseServer.from("attendance_records");
  const mutation = (payload === null ? records.delete() : records.update(payload))
    .eq("id", record.id).eq("user_id", record.user_id).eq("work_date", record.work_date)
    .eq("status", record.status);
  if (record.approval_status === null) mutation.is("approval_status", null);
  else mutation.eq("approval_status", record.approval_status);
  return record.leave_state_version === null
    ? mutation.is("leave_state_version", null)
    : mutation.eq("leave_state_version", record.leave_state_version);
}

function leaveStateConflict(lang: "ko" | "vi") {
  return NextResponse.json({
    ok: false, code: "LEAVE_REQUEST_STATE_CHANGED", message: leaveStateChangedMessage[lang === "vi" ? "vi" : "ko"],
  }, { status: 409 });
}

/** The database refuses a new record after the last employed day, and one without a check-out once the employment has ended. */
function afterTerminationResponse(error: { message?: string }, lang: "ko" | "vi") {
  if (error.message?.includes("ATTENDANCE_OPEN_AFTER_TERMINATION")) {
    return NextResponse.json({ ok: false, code: "ATTENDANCE_OPEN_AFTER_TERMINATION", message: lang === "vi" ? "Nhân viên đã nghỉ việc. Vui lòng nhập cả giờ ra." : "퇴사 처리된 직원입니다. 퇴근시간까지 함께 입력해주세요." }, { status: 409 });
  }
  return error.message?.includes("ATTENDANCE_AFTER_TERMINATION")
    ? NextResponse.json({ ok: false, code: "ATTENDANCE_AFTER_TERMINATION", message: lang === "vi" ? "Ngày này sau ngày nghỉ việc." : "퇴사일 이후 날짜입니다." }, { status: 409 })
    : null;
}

/** 10D: what the administrator saw is no longer the current record or policy. Nothing is saved. */
function reviewChanged(lang: "ko" | "vi") {
  return NextResponse.json({ ok: false, code: "REVIEW_CHANGED", message: lang === "vi"
    ? "Dữ liệu chấm công đã thay đổi. Vui lòng kiểm tra lại giá trị mới nhất."
    : "근태 기록이나 기준이 변경되었습니다. 최신 값을 다시 확인해주세요." }, { status: 409 });
}

/** 10D-FIX: the current reference could not be read, so the decision is not made. Nothing is saved. */
function reviewUnavailable(lang: "ko" | "vi") {
  return NextResponse.json({ ok: false, code: "REVIEW_UNAVAILABLE", message: lang === "vi"
    ? "Chưa lưu vì không kiểm tra được dữ liệu chấm công mới nhất. Vui lòng thử lại."
    : "최신 근태 정보를 확인하지 못해 저장하지 않았습니다. 다시 시도해주세요." }, { status: 503 });
}

function resolveReplacedPendingLeave(record: ObservedAttendance | null) {
  if (record?.status !== ATTENDANCE_STATUS.LEAVE ||
      (record.approval_status !== null && record.approval_status !== APPROVAL_STATUS.PENDING)) return false;
  scheduleLeaveNotification(record.id, record.leave_state_version);
  return true;
}

// 선택한 월과 무관하게, 이전 영업일부터 남아있는 미퇴근 기록을 관리자 화면에서 바로 확인할 수 있도록
// 별도 조회 엔드포인트로 제공한다. 직원 수만큼 반복 조회하지 않도록 단일 쿼리로 처리한다.
export async function GET(req: Request) {
  try {
    const auth = await requireAttendanceActor();
    if (!auth.ok) return attendanceAuthFailure(auth);
    const { searchParams } = new URL(req.url);
    const lang: "ko" | "vi" = searchParams.get("lang") === "vi" ? "vi" : "ko";
    if (!isAttendanceAdminRole(auth.actor.role)) {
      return NextResponse.json(
        {
          ok: false,
          message: lang === "vi" ? "Không có quyền." : "권한이 없습니다.",
        },
        { status: 403 }
      );
    }

    const businessDate = getAttendanceWorkDate();

    // 이전 영업일 기록뿐 아니라 현재 영업일에서 실제 매장 마감 + 30분이 지난 기록도
    // 후보에 포함해야 하므로 DB에서는 work_date <= 현재 영업일까지 넓게 가져온 뒤,
    // 각 영업일의 실제 매장 마감 + 관리자 확인 유예 30분을 서버에서 최종 판정한다.
    // 특정 시점에 열려 있는 미퇴근 기록 수는 매장 재직 인원 규모로 자연히 제한되므로
    // 이 범위 확장이 조회량을 과도하게 늘리지 않는다.
    const { data: candidates, error } = await supabaseServer
      .from("attendance_records")
      .select("id, user_id, work_date, check_in_at, updated_at")
      .not("check_in_at", "is", null)
      .is("check_out_at", null)
      .lte("work_date", businessDate)
      .order("work_date", { ascending: true });

    if (error) {
      return NextResponse.json(
        {
          ok: false,
          message:
            lang === "vi"
              ? "Lỗi khi truy vấn ca làm việc chưa ghi nhận giờ tan ca."
              : "미퇴근 기록 조회 중 오류가 발생했습니다.",
        },
        { status: 500 }
      );
    }

    // 활성 직원만 반환하는 /api/attendance/users에 의존하지 않고, 미퇴근 기록에 등장하는
    // user_id만 모아 한 번에 조회한다(N+1 방지). 비활성 사용자와, users row 자체가 없는
    // orphan 기록(연결된 직원 정보 없음)을 명확히 구분해 카드 표시 정보로 함께 내려준다.
    const earlyLeaveContexts = await loadEarlyLeaveReviewContexts(EARLY_LEAVE_REVIEW_START_DATE, businessDate);
    const earlyLeaveReviews = [...earlyLeaveContexts.values()].filter(context => context.earlyLeaveReviewRequired);
    const userIds = Array.from(new Set([
      ...(candidates ?? []).map((record) => record.user_id),
      ...earlyLeaveReviews.map(record => record.user_id),
    ]));

    const usersById = new Map<
      number,
      { id: number; username: string | null; name: string | null; is_active: boolean | null; work_start_time: string | null; work_end_time: string | null }
    >();

    if (userIds.length > 0) {
      const { data: userRows, error: userRowsError } = await supabaseServer
        .from("users")
        .select("id, username, name, is_active, work_start_time, work_end_time")
        .in("id", userIds);

      if (userRowsError) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi truy vấn thông tin nhân viên."
                : "직원 정보 조회 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      (userRows ?? []).forEach((row) => usersById.set(row.id, row));
    }

    const now = new Date();
    // 이 GET 요청 안에서만 같은 work_date의 매장 설정 조회를 공유한다.
    const dateReads = createAttendancePolicyDateReads();
    const evaluatedCandidates = await Promise.all((candidates ?? []).map(async (record) => {
      const user = usersById.get(record.user_id) ?? null;
      const policy = await resolveAttendanceRecordPolicy({
        userId: record.user_id,
        workDate: record.work_date,
        fallbackScheduledStartTime: user?.work_start_time ?? null,
        fallbackScheduledEndTime: user?.work_end_time ?? null,
        checkInAt: record.check_in_at,
        checkOutAt: null,
        now: now.toISOString(),
      }, dateReads);
      return { record, user, policy };
    }));
    const enrichedRecords = evaluatedCandidates
      .filter(({ record, policy }) => isAdminMissingCheckoutReviewAvailable({
        checkInAt: record.check_in_at,
        checkOutAt: null,
        effectiveStoreCloseAt: policy.effectiveStoreCloseAt,
        now,
      }))
      .map(({ record, user, policy }) => ({
        ...record,
        user,
        auto_close_at: policy.normalCheckoutThresholdAt,
        admin_review_at: getAdminMissingCheckoutReviewAt(policy.effectiveStoreCloseAt),
      }));

    const earlyLeaveDisplayContexts = await loadEarlyLeaveDisplayContexts(earlyLeaveReviews, candidates ?? []);
    return NextResponse.json({
      ok: true,
      unresolvedOpenRecords: enrichedRecords,
      earlyLeaveReviewRecords: earlyLeaveReviews.map(record => ({...record, ...earlyLeaveDisplayContexts.get(record.id), user: usersById.get(record.user_id) ?? null})),
    });
  } catch {
    return NextResponse.json(
      {
        ok: false,
        message:
          "Lỗi hệ thống xử lý chấm công / 관리자 근태 처리 중 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}

// 09-EXPANSION-FIX: work notifications only after a successful attendance correction (never on a refused or failed
// write), for the attendance work types only.
export async function POST(req: Request) {
  const startedAt = Date.now();
  const response = await handlePost(req);
  if (response?.ok) scheduleWorkNotificationSweep({ group: "attendance", startedAt });
  return response;
}

async function handlePost(req: Request) {
  try {
    const auth = await requireAttendanceActor();
    if (!auth.ok) return attendanceAuthFailure(auth);
    const body = await req.json();

    const {
      action,
      user_id,
      work_date,
      time,
      note,
      mark_normal,
      lang = "ko", // 🔥 핵심
      check_in_datetime,
      check_out_datetime,
      clear_check_out,
      attendance_id,
      is_new,
      selection,
      expected,
    }: {
      action?: Action;
      user_id?: string | number;
      work_date?: string;
      time?: string;
      note?: string;
      mark_normal?: boolean;
      lang?: "ko" | "vi";
      check_in_datetime?: string;
      check_out_datetime?: string;
      clear_check_out?: boolean;
      attendance_id?: string | number;
      is_new?: boolean;
      selection?: unknown;
      /** 10D: the values shown to the administrator. When sent, a difference refuses the change. */
      expected?: unknown;
    } = body;

    const isNormalizeLateAction =
      action === "normalize_late" ||
      (action === "update_record" && mark_normal === true);

    if (!action || (!isNormalizeLateAction && action !== "resolve_early_leave" && (!user_id || !work_date))) {
      return NextResponse.json(
        {
          ok: false,
          message:
            lang === "vi"
              ? "Thiếu thông tin bắt buộc."
              : "필수 정보가 없습니다.",
        },
        { status: 400 }
      );
    }

    if (!isAttendanceAdminRole(auth.actor.role)) {
      return NextResponse.json(
        {
          ok: false,
          message:
            lang === "vi"
              ? "Không có quyền."
              : "권한이 없습니다.",
        },
        { status: 403 }
      );
    }

    if (action === "resolve_early_leave" &&
        (!Number.isSafeInteger(Number(attendance_id)) || Number(attendance_id) < 1 || !isEarlyLeaveSelection(selection))) {
      return NextResponse.json({ok: false, code: "INVALID_SELECTION", message: lang === "vi" ? "Lựa chọn không hợp lệ." : "적용 기준을 선택해주세요."}, {status: 400});
    }

    // Use the persisted record's owner/date for the paid lock, including ID-only actions.
    const {data: mutationTarget, error: mutationTargetError} = attendance_id
      ? await supabaseServer.from("attendance_records").select("user_id,work_date").eq("id", attendance_id).maybeSingle()
      : {data: null, error: null};
    if (mutationTargetError) throw mutationTargetError;
    const paidTargets = [mutationTarget, user_id && work_date ? {user_id: Number(user_id), work_date} : null];
    for (const target of paidTargets) {
      if (!target || target.work_date < EARLY_LEAVE_REVIEW_START_DATE) continue;
      const {data: paid, error: paidError} = await supabaseServer.from("payroll_employee_payments")
        .select("id,payroll_payment_batches!inner(payroll_month)")
        .eq("user_id", target.user_id).eq("payment_status", "paid")
        .eq("payroll_payment_batches.payroll_month", `${target.work_date.slice(0, 7)}-01`).limit(1);
      if (paidError) throw paidError;
      if (paid?.length) return NextResponse.json({ok: false, code: "PAYROLL_PAID_LOCKED",
        message: lang === "vi" ? "Không thể sửa chấm công đã thanh toán lương." : "급여 지급이 완료된 근태는 변경할 수 없습니다."}, {status: 409});
    }

    if (action === "resolve_early_leave") {
      const {data: target, error: targetError} = await supabaseServer.from("attendance_records").select("*").eq("id", Number(attendance_id)).maybeSingle();
      if (targetError) throw targetError;
      if (!target) return NextResponse.json({ok: false, code: "RECORD_NOT_FOUND"}, {status: 404});
      const {data: targetUser, error: userError} = await supabaseServer.from("users").select("work_start_time,work_end_time").eq("id", target.user_id).single();
      if (userError) throw userError;
      // Never consume client-supplied minutes. Resolve the date's schedule/store policy again.
      const resolved = await resolveAttendanceRecordPolicy({userId: target.user_id, workDate: target.work_date,
        fallbackScheduledStartTime: targetUser.work_start_time, fallbackScheduledEndTime: targetUser.work_end_time,
        checkInAt: target.check_in_at, checkOutAt: target.check_out_at});
      if (expected !== undefined && !matchesExpectedReview(expected, {
        version: target.updated_at, userId: Number(target.user_id), workDate: target.work_date, checkOutAt: target.check_out_at,
        rawMinutes: resolved.rawEarlyLeaveMinutes, effectiveMinutes: resolved.effectiveEarlyLeaveMinutes,
      })) return reviewChanged(lang);
      if (expected !== undefined) {
        // Read last, right before the decision: another employee's check-out changes the reference that was shown.
        let evidence;
        try {
          evidence = await loadStoreCheckoutEvidence({ id: Number(target.id), user_id: Number(target.user_id), work_date: target.work_date });
        } catch { return reviewUnavailable(lang); }
        if (!matchesExpectedEvidence(expected, evidence)) return reviewChanged(lang);
      }
      const {data: result, error: resolveError} = await supabaseServer.rpc("attendance_admin_resolve_early_leave_v1", {
        p_attendance_record_id: target.id, p_actor_user_id: auth.actor.id, p_selection: selection,
        p_expected_updated_at: target.updated_at, p_expected_check_in_at: target.check_in_at,
        p_expected_check_out_at: target.check_out_at, p_expected_threshold_at: resolved.normalCheckoutThresholdAt,
        p_expected_grace_minutes: resolved.earlyLeaveGraceMinutes,
      });
      if (resolveError) throw resolveError;
      if (result?.status !== "ok") return NextResponse.json({ok: false, code: String(result?.status).toUpperCase(),
        message: result?.status === "payroll_paid_locked"
          ? (lang === "vi" ? "Không thể sửa chấm công đã thanh toán lương." : "급여 지급이 완료된 근태는 변경할 수 없습니다.")
          : (lang === "vi" ? "Dữ liệu đã thay đổi. Vui lòng tải lại." : "기록이나 정책이 변경되었습니다. 새로고침해주세요.")}, {status: result?.status === "forbidden" ? 403 : 409});
      if (expected !== undefined) await syncWorkSubject("attendance.early_leave_review", Number(target.id));
      return NextResponse.json({ok: true, record: result.record});
    }

    if (action === "set_unauthorized_absence" || action === "cancel_unauthorized_absence") {
      const reason = typeof note === "string" ? note.trim() || null : null;

      const { data, error } = await supabaseServer.rpc(
        "attendance_admin_unauthorized_absence_v1",
        {
          p_action: action,
          p_target_user_id: Number(user_id),
          p_work_date: work_date,
          p_actor_user_id: auth.actor.id,
          p_reason: reason,
        }
      );
      if (error) {
        console.error("[attendance-admin] unauthorized absence RPC failed", { code: error.code, message: error.message });
        return NextResponse.json({
          ok: false,
          message: lang === "vi" ? "Lỗi khi xử lý vắng không phép." : "무단결근 처리 중 오류가 발생했습니다.",
        }, { status: 500 });
      }

      const result = data as { status?: string; record?: Record<string, unknown>; deletedId?: number } | null;
      const status = result?.status ?? "unknown";
      if (status === "ok") {
        return NextResponse.json({ ok: true, record: result?.record ?? null, deleted_id: result?.deletedId ?? null });
      }
      const messages: Record<string, { ko: string; vi: string; http: number }> = {
        forbidden: { ko: "권한이 없습니다.", vi: "Không có quyền.", http: 403 },
        invalid_work_date: { ko: "날짜를 다시 확인해주세요.", vi: "Vui lòng kiểm tra lại ngày.", http: 400 },
        user_not_found: { ko: "직원 정보를 찾을 수 없습니다.", vi: "Không tìm thấy nhân viên.", http: 404 },
        attendance_tracking_disabled: { ko: "근태를 사용하지 않는 직원입니다.", vi: "Nhân viên này không sử dụng chấm công.", http: 409 },
        before_hire_date: { ko: "입사일 이전 날짜입니다.", vi: "Ngày này trước ngày vào làm.", http: 409 },
        after_termination_date: { ko: "퇴사일 이후 날짜입니다.", vi: "Ngày này sau ngày nghỉ việc.", http: 409 },
        future_date: { ko: "미래 날짜는 무단결근으로 지정할 수 없습니다.", vi: "Không thể xác nhận vắng không phép cho ngày trong tương lai.", http: 409 },
        business_day_not_completed: { ko: "아직 완료되지 않은 영업일입니다.", vi: "Ngày kinh doanh này chưa kết thúc.", http: 409 },
        work_schedule_not_found: { ko: "해당 날짜의 유효한 근무 스케줄이 없습니다.", vi: "Không có lịch làm việc hợp lệ cho ngày này.", http: 409 },
        store_settings_not_found: { ko: "해당 날짜의 매장 설정을 확인할 수 없습니다.", vi: "Không thể xác định cài đặt cửa hàng cho ngày này.", http: 409 },
        store_closed: { ko: "매장 휴무일에는 무단결근을 지정할 수 없습니다.", vi: "Không thể xác nhận vắng không phép vào ngày cửa hàng nghỉ.", http: 409 },
        payroll_paid_locked: { ko: "이미 급여 지급이 완료된 직원의 근태는 변경할 수 없습니다.", vi: "Không thể sửa chấm công của nhân viên đã được thanh toán lương.", http: 409 },
        already_unauthorized_absence: { ko: "이미 무단결근으로 지정된 날짜입니다.", vi: "Ngày này đã được xác nhận vắng không phép.", http: 409 },
        leave_conflict: { ko: "휴무 기록이 있어 무단결근으로 지정할 수 없습니다.", vi: "Ngày này có dữ liệu nghỉ nên không thể xác nhận vắng không phép.", http: 409 },
        attendance_conflict: { ko: "출퇴근 또는 근무 기록이 있어 무단결근으로 지정할 수 없습니다.", vi: "Ngày này đã có dữ liệu chấm công nên không thể xác nhận vắng không phép.", http: 409 },
        record_changed: { ko: "근태 기록이 변경되었습니다. 새로고침 후 다시 시도해주세요.", vi: "Dữ liệu chấm công đã thay đổi. Vui lòng tải lại và thử lại.", http: 409 },
        unauthorized_absence_cannot_be_cancelled: { ko: "현재 기록은 무단결근 취소 대상이 아닙니다.", vi: "Bản ghi hiện tại không thể hủy vắng không phép.", http: 409 },
      };
      const failure = messages[status] ?? { ko: "무단결근 처리에 실패했습니다.", vi: "Không thể xử lý vắng không phép.", http: 400 };
      return NextResponse.json({ ok: false, code: status.toUpperCase(), message: failure[lang] }, { status: failure.http });
    }

    // 지각 정상처리는 일반 보정 폼과 분리한다. 이전 화면 버전이 update_record와
    // mark_normal을 함께 보내더라도 출퇴근/조퇴/메모 필드를 절대 덮어쓰지 않는다.
    if (isNormalizeLateAction) {
      if (!attendance_id) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Thiếu mã bản ghi chấm công."
                : "근태 기록 ID가 없습니다.",
          },
          { status: 400 }
        );
      }

      const { data: targetRecord, error: targetError } = await supabaseServer
        .from("attendance_records")
        .select("*")
        .eq("id", attendance_id)
        .maybeSingle();

      if (targetError) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi truy vấn bản ghi chấm công."
                : "근태 기록 조회 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      if (!targetRecord) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Không tìm thấy bản ghi chấm công."
                : "근태 기록을 찾을 수 없습니다.",
          },
          { status: 404 }
        );
      }

      if (targetRecord.status === ATTENDANCE_STATUS.LEAVE) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Không thể xử lý đi muộn cho ngày nghỉ."
                : "휴무 기록은 지각 정상처리할 수 없습니다.",
          },
          { status: 409 }
        );
      }

      if (Number(targetRecord.late_minutes || 0) <= 0) {
        return NextResponse.json({ ok: true, record: targetRecord, no_op: true });
      }

      if (!targetRecord.check_in_at) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Không có dữ liệu giờ vào."
                : "출근 기록이 없습니다.",
          },
          { status: 409 }
        );
      }

      const { data: normalization, error } = await supabaseServer.rpc(
        "attendance_admin_normalize_late_v1",
        {
          p_attendance_record_id: targetRecord.id,
          p_actor_user_id: auth.actor.id,
          p_reason: note?.trim() || null,
        }
      );

      if (error) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi xử lý đi muộn."
                : "지각 정상처리 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      if (normalization?.status === "record_changed") {
        const { data: latest, error: latestError } = await supabaseServer
          .from("attendance_records")
          .select("*")
          .eq("id", targetRecord.id)
          .maybeSingle();

        if (latestError || !latest) {
          return NextResponse.json(
            {
              ok: false,
              message:
                lang === "vi"
                  ? "Lỗi khi xử lý đi muộn."
                  : "지각 정상처리 중 오류가 발생했습니다.",
            },
            { status: 500 }
          );
        }

        return NextResponse.json({ ok: true, record: latest, no_op: true });
      }

      if (
        normalization?.status !== "ok" &&
        normalization?.status !== "no_op"
      ) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Không thể xử lý đi muộn ở trạng thái hiện tại."
                : "현재 상태에서는 지각 정상처리를 할 수 없습니다.",
          },
          { status: 409 }
        );
      }

      return NextResponse.json({
        ok: true,
        record: normalization.record,
        no_op: normalization.status === "no_op",
      });
    }

    // normalize_late 이외의 기존 action은 아래 공통 처리에서 사용자와 근무일을 사용한다.
    // 상단 검증과 동일한 조건을 명시해 타입을 좁히고 기존 필수값 정책을 유지한다.
    if (!user_id || !work_date) {
      return NextResponse.json(
        {
          ok: false,
          message:
            lang === "vi"
              ? "Thiếu thông tin bắt buộc."
              : "필수 정보가 없습니다.",
        },
        { status: 400 }
      );
    }

    // 🔥 고아 근태 기록 삭제: 연결된 users row가 실제로 존재하지 않는 기록만 대상으로 한다.
    // orphan 기록은 정의상 유효한 user_id가 없으므로, 아래의 "필수 유저 조회"보다 먼저 처리해야 한다.
    if (action === "delete_orphan_record") {
      if (!attendance_id) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Thiếu mã bản ghi chấm công."
                : "근태 기록 ID가 없습니다.",
          },
          { status: 400 }
        );
      }

      const { data: targetRecord, error: targetError } = await supabaseServer
        .from("attendance_records")
        .select("id,user_id,work_date,status,approval_status,leave_state_version")
        .eq("id", attendance_id)
        .maybeSingle();

      if (targetError) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi truy vấn bản ghi chấm công."
                : "근태 기록 조회 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      if (!targetRecord) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Không tìm thấy bản ghi chấm công."
                : "근태 기록을 찾을 수 없습니다.",
          },
          { status: 404 }
        );
      }

      const { data: linkedUser, error: linkedUserError } = await supabaseServer
        .from("users")
        .select("id")
        .eq("id", targetRecord.user_id)
        .maybeSingle();

      if (linkedUserError) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi kiểm tra nhân viên liên kết."
                : "연결된 직원 확인 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      // users row가 실제로 존재하면(비활성 포함) orphan이 아니므로 삭제를 차단한다.
      if (linkedUser) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Bản ghi này vẫn còn liên kết với nhân viên nên không thể xóa."
                : "연결된 직원 정보가 있는 기록은 삭제할 수 없습니다.",
          },
          { status: 409 }
        );
      }

      const { data: deleted, error: deleteError } = await mutateObservedAttendance(targetRecord, null)
        .select("id")
        .maybeSingle();

      if (deleteError) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi xóa bản ghi chấm công."
                : "근태 기록 삭제 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      if (!deleted) return leaveStateConflict(lang);
      const leaveWorkChanged = resolveReplacedPendingLeave(targetRecord);
      return NextResponse.json({ ok: true, deleted_id: attendance_id, leaveWorkChanged });
    }

    // 🔥 유저 조회
    // 비활성 직원의 과거 근태도 관리자가 보정할 수 있어야 하므로 is_active로 걸러내지 않는다.
    // (완전히 삭제되어 users row 자체가 없는 orphan 기록은 delete_orphan_record에서 별도 처리한다.)
    const { data: user, error: userError } = await supabaseServer
      .from("users")
      .select("*")
      .eq("id", user_id)
      .maybeSingle();

    if (userError) {
      return NextResponse.json(
        {
          ok: false,
          message:
            lang === "vi"
              ? "Lỗi khi truy vấn nhân viên."
              : "직원 조회 중 오류가 발생했습니다.",
        },
        { status: 500 }
      );
    }

    if (!user) {
      return NextResponse.json(
        {
          ok: false,
          message:
            lang === "vi"
              ? "Không tìm thấy nhân viên."
              : "직원 정보를 찾을 수 없습니다.",
        },
        { status: 404 }
      );
    }

    if (action === "auto_close_missing_checkout" && !attendance_id) {
      return NextResponse.json({
        ok: false,
        message: lang === "vi"
          ? "Thiếu mã bản ghi chấm công."
          : "근태 기록 ID가 없습니다.",
      }, { status: 400 });
    }

    // 🔥 기존 기록 조회 (user_id + work_date 기준, force_check_in/force_check_out/set_leave용 upsert 대상)
    const { data: existingByDate, error: existingError } = await supabaseServer
      .from("attendance_records")
      .select("*")
      .eq("user_id", user_id)
      .eq("work_date", work_date)
      .maybeSingle();

    if (existingError) {
      return NextResponse.json(
        {
          ok: false,
          message:
            lang === "vi"
              ? "Lỗi khi truy vấn chấm công."
              : "근태 기록 조회 중 오류가 발생했습니다.",
        },
        { status: 500 }
      );
    }

    let existing = existingByDate;

    // update_record / auto_close_missing_checkout은 클라이언트가 전달한 user_id + work_date를 신뢰하지 않고
    // 화면에서 선택한 정확한 attendance_id로 다시 조회한다. 같은 직원·같은 날짜에 레거시 중복
    // 기록이 있어도 엉뚱한 행을 건드리지 않기 위함이다. work_date 등 이후 계산에 쓰이는 값도
    // 이 조회 결과(=DB의 실제 값)를 기준으로 삼는다.
    if (
      attendance_id &&
      (action === "update_record" || action === "auto_close_missing_checkout")
    ) {
      const { data: recordById, error: recordByIdError } = await supabaseServer
        .from("attendance_records")
        .select("*")
        .eq("id", attendance_id)
        .maybeSingle();

      if (recordByIdError) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi truy vấn chấm công."
                : "근태 기록 조회 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      if (!recordById || Number(recordById.user_id) !== Number(user_id)) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Không tìm thấy bản ghi chấm công."
                : "근태 기록을 찾을 수 없습니다.",
          },
          { status: 404 }
        );
      }

      existing = recordById;
    }

    if (existing?.status === ATTENDANCE_STATUS.UNAUTHORIZED_ABSENCE) {
      return NextResponse.json({
        ok: false,
        code: "UNAUTHORIZED_ABSENCE_MUST_BE_CANCELLED_FIRST",
        message: lang === "vi"
          ? "Vui lòng hủy vắng không phép trước khi chỉnh sửa chấm công."
          : "무단결근을 먼저 취소한 후 근태를 수정해주세요.",
      }, { status: 409 });
    }

    const nowIso = new Date().toISOString();

    if (
      action === "cancel_check_in" ||
      action === "cancel_check_out" ||
      action === "cancel_leave"
    ) {
      const targetUserId = Number(user_id);
      const isValidWorkDate =
        typeof work_date === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(work_date) &&
        !Number.isNaN(Date.parse(`${work_date}T00:00:00Z`));

      if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0 || !isValidWorkDate) {
        return NextResponse.json(
          {
            ok: false,
            code: "INVALID_ATTENDANCE_CANCEL_TARGET",
            message:
              lang === "vi"
                ? "Thông tin nhân viên hoặc ngày làm việc không hợp lệ."
                : "직원 또는 영업일 정보가 올바르지 않습니다.",
          },
          { status: 400 }
        );
      }

      const reason = note?.trim() || null;
      const version = body.expected_version;
      if (action === "cancel_leave" &&
          (!Number.isSafeInteger(attendance_id) || Number(attendance_id) <= 0 ||
            (version !== null && !isLeaveVersion(version)))) {
        return NextResponse.json({
          ok: false, code: "LEAVE_REQUEST_STATE_CHANGED",
          message: leaveStateChangedMessage[lang === "vi" ? "vi" : "ko"],
        }, { status: 409 });
      }
      const args = {
          p_target_user_id: targetUserId,
          p_work_date: work_date,
          p_actor_user_id: auth.actor.id,
          p_reason: reason,
      };
      const { data: cancellation, error: cancellationError } = action === "cancel_leave"
        ? await supabaseServer.rpc("attendance_admin_cancel_leave_v2", {
          ...args, p_record_id: attendance_id, p_version: version,
        })
        : await supabaseServer.rpc("attendance_admin_cancel_record_v1", { ...args, p_action: action });

      if (cancellationError) {
        const afterTermination = afterTerminationResponse(cancellationError, lang);
        if (afterTermination) return afterTermination;
        console.error("[attendance-admin] cancel RPC failed", {
          action,
          targetUserId,
          workDate: work_date,
          actorUserId: auth.actor.id,
          code: cancellationError.code,
          message: cancellationError.message,
          details: cancellationError.details,
          hint: cancellationError.hint,
        });
        return NextResponse.json(
          {
            ok: false,
            code: "ATTENDANCE_CANCEL_RUNTIME_ERROR",
            message:
              lang === "vi"
                ? action === "cancel_check_out"
                  ? "Máy chủ không thể xử lý việc hủy giờ ra."
                  : "Máy chủ không thể xử lý việc hủy bản ghi chấm công."
                : action === "cancel_check_out"
                  ? "서버에서 퇴근취소를 처리하지 못했습니다."
                  : "서버에서 근태 기록 취소를 처리하지 못했습니다.",
          },
          { status: 500 }
        );
      }

      if (cancellation?.status !== "ok") {
        const failures: Record<string, { code: string; ko: string; vi: string; http?: number }> = {
          forbidden: {
            code: "ATTENDANCE_CANCEL_FORBIDDEN",
            ko: "권한이 없습니다.",
            vi: "Không có quyền.",
            http: 403,
          },
          payroll_paid_locked: {
            code: "PAYROLL_PAID_LOCKED",
            ko: "이미 지급 완료된 급여 기간은 휴무를 변경할 수 없습니다.",
            vi: "Không thể thay đổi ngày nghỉ trong kỳ lương đã thanh toán.",
          },
          check_out_must_be_cancelled_first: {
            code: "CHECK_OUT_MUST_BE_CANCELLED_FIRST",
            ko: "퇴근 기록이 있습니다. 퇴근취소 후 출근취소해주세요.",
            vi: "Đã có giờ ra. Vui lòng hủy giờ ra trước rồi hủy giờ vào.",
          },
          check_in_cannot_be_cancelled: {
            code: "CHECK_IN_CANNOT_BE_CANCELLED",
            ko: "현재 상태에서는 출근취소를 할 수 없습니다.",
            vi: "Không thể hủy giờ vào ở trạng thái hiện tại.",
          },
          check_out_cannot_be_cancelled: {
            code: "CHECK_OUT_CANNOT_BE_CANCELLED",
            ko: "현재 상태에서는 퇴근취소를 할 수 없습니다.",
            vi: "Không thể hủy giờ ra ở trạng thái hiện tại.",
          },
          leave_cannot_be_cancelled: {
            code: "LEAVE_CANNOT_BE_CANCELLED",
            ko: "현재 상태에서는 휴무를 취소할 수 없습니다.",
            vi: "Không thể hủy ngày nghỉ ở trạng thái hiện tại.",
          },
          record_changed: {
            code: "ATTENDANCE_RECORD_CHANGED",
            ko: "근태 기록이 변경되었습니다. 목록을 새로고침해주세요.",
            vi: "Bản ghi đã thay đổi. Vui lòng tải lại danh sách.",
          },
        };
        const failure =
          failures[cancellation?.status] ?? failures.record_changed;
        return NextResponse.json(
          {
            ok: false,
            code: failure.code,
            message: lang === "vi" ? failure.vi : failure.ko,
          },
          { status: failure.http ?? 409 }
        );
      }

      return NextResponse.json({
        ok: true,
        record: cancellation.record ?? null,
        deleted_id: cancellation.deletedId ?? null,
      });
    }

    // 🔥 휴무 처리
    if (action === "set_leave") {
      // 공란 날짜용 "휴무 처리" 신규 생성 요청인데 그 사이 다른 요청으로 이미 근태 기록(근무든
      // 휴무든)이 생겼다면 화면을 새로고침하도록 명확히 차단한다(중복 생성 방지).
      if (is_new === true && existing) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Ngày này đã có dữ liệu chấm công. Vui lòng tải lại và kiểm tra."
                : "이미 해당 날짜에 근태 기록이 있습니다. 새로고침 후 다시 확인해주세요.",
          },
          { status: 409 }
        );
      }

      // 이미 출근/근무 기록이 있는 날짜를 휴무로 덮어써서 근무 데이터가 사라지지 않도록 차단한다.
      // (leave/route.ts의 직원 휴무 신청 차단 로직과 동일한 기준)
      const workInProgressStatuses: string[] = [
        ATTENDANCE_STATUS.WORKING,
        ATTENDANCE_STATUS.DONE,
        ATTENDANCE_STATUS.LATE,
        ATTENDANCE_STATUS.EARLY_LEAVE,
      ];

      if (
        existing &&
        (Boolean(existing.check_in_at) ||
          workInProgressStatuses.includes(existing.status))
      ) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Ngày này đã có dữ liệu chấm công nên không thể xử lý nghỉ. Vui lòng kiểm tra lại giờ vào/ra."
                : "이미 근무 기록이 있는 날짜에는 휴무로 처리할 수 없습니다. 출퇴근 기록을 먼저 확인해주세요.",
          },
          { status: 409 }
        );
      }

      // 신규 휴무 기록 생성(existing 없음)만 근태 미사용 직원에서 차단한다. 기존 휴무
      // 기록을 고치는 것은 근태 사용 여부와 무관하게 계속 허용한다.
      if (!existing && !isAttendanceTrackingUser(user)) {
        return NextResponse.json(
          {
            ok: false,
            code: ATTENDANCE_TRACKING_DISABLED_CODE,
            message: getAttendanceTrackingDisabledMessage(lang),
          },
          { status: 409 }
        );
      }

      const payload = {
        user_id,
        work_date,
        status: ATTENDANCE_STATUS.LEAVE,
        check_in_at: null,
        check_out_at: null,
        late_minutes: 0,
        early_leave_minutes: 0,
        work_minutes: 0,
        note: note ?? existing?.note ?? null,
        is_staff_direct_leave: true,
        approval_status: APPROVAL_STATUS.APPROVED,
        approved_by: auth.actor.name || auth.actor.username,
        approved_at: nowIso,
        updated_at: nowIso,
      };

      const { data, error } = existing
        ? await mutateObservedAttendance(existing, payload)
          .is("check_in_at", null)
          .select(MUTATION_RECORD_FIELDS + ",leave_state_version")
          .maybeSingle()
        : await supabaseServer
          .from("attendance_records")
          .insert(payload)
          .select(MUTATION_RECORD_FIELDS + ",leave_state_version")
          .single();

      if (error) {
        const afterTermination = afterTerminationResponse(error, lang);
        if (afterTermination) return afterTermination;
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi xử lý nghỉ phép."
                : "휴무 처리 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      if (!data) return leaveStateConflict(lang);
      const leaveWorkChanged = resolveReplacedPendingLeave(existing);
      return NextResponse.json({ ok: true, record: data, leaveWorkChanged });
    }

    if (action === "update_record") {
      // A memo edit must never re-evaluate persisted attendance decisions.
      // Paid-month authorization above and the existing DB guards still apply.
      if (existing && is_new !== true && !check_in_datetime && !check_out_datetime && clear_check_out !== true) {
        const { data, error } = await supabaseServer
          .from("attendance_records")
          .update({ note: note ?? existing.note ?? null, updated_at: nowIso })
          .eq("id", existing.id)
          .select(MUTATION_RECORD_FIELDS)
          .single();
        if (error) throw error;
        await recordAttendanceAuditLog({
          attendanceRecordId: data.id, sourceAttendanceRecordId: existing.id,
          targetUserId: Number(existing.user_id), workDate: existing.work_date,
          action: "manual_update", actorUserId: auth.actor.id,
          beforeSnapshot: existing, afterSnapshot: data, reason: note?.trim() || null,
        });
        return NextResponse.json({ ok: true, record: data });
      }
      // 이미 휴무로 처리된 날짜에는 이 액션으로 출퇴근 데이터를 추가/수정할 수 없다
      // (근무/휴무 충돌 방지). 메모만 바꾸는 것은 허용한다.
      if (existing && existing.status === ATTENDANCE_STATUS.LEAVE) {
        if (check_in_datetime || check_out_datetime) {
          return NextResponse.json(
            {
              ok: false,
              message:
                lang === "vi"
                  ? "Ngày này đã được xử lý nghỉ nên không thể thêm giờ làm việc. Vui lòng hủy nghỉ trước."
                  : "휴무로 처리된 날짜에는 근무 기록을 추가할 수 없습니다. 먼저 휴무 처리를 취소해주세요.",
            },
            { status: 409 }
          );
        }

        const { data, error } = await supabaseServer
          .from("attendance_records")
          .update({ note: note ?? existing.note ?? null, updated_at: nowIso })
          .eq("id", existing.id)
          .select(MUTATION_RECORD_FIELDS)
          .single();

        if (error) {
          return NextResponse.json(
            {
              ok: false,
              message:
                lang === "vi"
                  ? "Lỗi khi chỉnh sửa chấm công."
                  : "근태 기록 보정 중 오류가 발생했습니다.",
            },
            { status: 500 }
          );
        }

        return NextResponse.json({ ok: true, record: data });
      }

      // existing이 없으면 해당 날짜(work_date)에 근태 기록이 아예 없는 "공란" 상태이므로
      // 새 근무 기록을 생성한다. 이 경우 출근 일시는 반드시 있어야 한다.
      const isCreating = !existing;

      // 공란 날짜용 "근무 기록 추가" 신규 생성 요청인데 그 사이 다른 요청으로 이미 근태 기록이
      // 생겼다면(경합) 조용히 그 기록을 수정하는 대신 명확히 차단한다(중복 생성 방지).
      if (is_new === true && !isCreating) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Ngày này đã có dữ liệu chấm công. Vui lòng tải lại và kiểm tra."
                : "이미 해당 날짜에 근태 기록이 있습니다. 새로고침 후 다시 확인해주세요.",
          },
          { status: 409 }
        );
      }

      if (isCreating && !check_in_datetime) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi" ? "Vui lòng nhập giờ vào." : "출근 일시를 입력해주세요.",
          },
          { status: 400 }
        );
      }

      // 공란 날짜에 새 근무 기록을 만드는 것만 근태 미사용 직원에서 차단한다. 기존
      // 기록의 시간 보정은 근태 사용 여부와 무관하게 계속 허용한다.
      if (isCreating && !isAttendanceTrackingUser(user)) {
        return NextResponse.json(
          {
            ok: false,
            code: ATTENDANCE_TRACKING_DISABLED_CODE,
            message: getAttendanceTrackingDisabledMessage(lang),
          },
          { status: 409 }
        );
      }

      // 관리자 보정은 실제 출근/퇴근 날짜와 시각을 명확한 datetime 값으로 직접 받아서
      // 자정 이후 퇴근이나 과거 날짜 보정에서 "다음 날로 자동 해석"되는 모호함을 없앤다.
      let finalCheckInIso: string | null = existing?.check_in_at ?? null;
      let finalCheckOutIso: string | null = existing?.check_out_at ?? null;

      if (check_in_datetime) {
        try {
          finalCheckInIso = makeIsoFromLocalDateTime(check_in_datetime);
        } catch {
          return NextResponse.json(
            {
              ok: false,
              message:
                lang === "vi"
                  ? "Vui lòng kiểm tra lại ngày giờ vào."
                  : "출근 일시를 다시 확인해주세요.",
            },
            { status: 400 }
          );
        }
      }

      if (clear_check_out === true) {
        finalCheckOutIso = null;
      } else if (check_out_datetime) {
        try {
          finalCheckOutIso = makeIsoFromLocalDateTime(check_out_datetime);
        } catch {
          return NextResponse.json(
            {
              ok: false,
              message:
                lang === "vi"
                  ? "Vui lòng kiểm tra lại ngày giờ ra."
                  : "퇴근 일시를 다시 확인해주세요.",
            },
            { status: 400 }
          );
        }
      }

      if (!finalCheckInIso) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Không có dữ liệu giờ vào."
                : "출근 기록이 없습니다.",
          },
          { status: 409 }
        );
      }

      if (
        finalCheckOutIso &&
        new Date(finalCheckOutIso).getTime() <= new Date(finalCheckInIso).getTime()
      ) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Giờ vào không được muộn hơn giờ ra. Vui lòng kiểm tra lại giờ chấm công."
                : "출근 시간은 퇴근 시간보다 늦을 수 없습니다. 출퇴근 시간을 다시 확인해주세요.",
          },
          { status: 400 }
        );
      }

      // work_date는 관리자가 별도로 지정하는 값이 아니라, 실제 출근일시를 베트남 영업일
      // 기준으로 변환해 자동으로 정한다. 출근일시를 바꾸지 않았다면 DB에 저장된 기존 work_date를
      // 유지한다(클라이언트가 보낸 work_date가 아니라 attendance_id로 조회한 실제 값 기준).
      // 신규 생성 시에는 work_date(=상단에서 이미 이 날짜에 기록이 없음을 확인한 값)가 기준이 된다.
      const referenceWorkDate = existing ? existing.work_date : work_date;
      const targetWorkDate = check_in_datetime
        ? getAttendanceWorkDate(new Date(finalCheckInIso))
        : referenceWorkDate;

      if (targetWorkDate !== referenceWorkDate) {
        let conflictQuery = supabaseServer
          .from("attendance_records")
          .select("id")
          .eq("user_id", user_id)
          .eq("work_date", targetWorkDate);

        if (existing) {
          conflictQuery = conflictQuery.neq("id", existing.id);
        }

        const { data: conflict, error: conflictError } = await conflictQuery.maybeSingle();

        if (conflictError) {
          return NextResponse.json(
            {
              ok: false,
              message:
                lang === "vi"
                  ? "Lỗi khi kiểm tra dữ liệu chấm công."
                  : "근태 기록 확인 중 오류가 발생했습니다.",
            },
            { status: 500 }
          );
        }

        if (conflict) {
          return NextResponse.json(
            {
              ok: false,
              message:
                lang === "vi"
                  ? "Ngày này đã có dữ liệu chấm công."
                  : "해당 날짜에 이미 근태 기록이 있습니다.",
            },
            { status: 409 }
          );
        }
      }

      // work_date별로 유효한 store_setting_versions/store_attendance_policies/
      // store_business_hours/store_business_day_overrides와 employee_work_schedule_versions를
      // 조회해 공통 정책 엔진(evaluateAttendancePolicy)으로 late/early-leave/status를 계산한다.
      // 레거시 23:30 하드코딩이나 별도의 조퇴 threshold 공식은 여기서 다시 만들지 않는다.
      let policyResult;
      try {
        policyResult = await resolveAttendanceRecordPolicy({
          userId: Number(user_id),
          workDate: targetWorkDate,
          fallbackScheduledStartTime: user.work_start_time,
          fallbackScheduledEndTime: user.work_end_time,
          checkInAt: finalCheckInIso,
          checkOutAt: finalCheckOutIso,
        });
      } catch (policyError) {
        console.error("[attendance-admin] policy evaluation failed", policyError);
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi tính toán chính sách chấm công."
                : "근태 정책 계산 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      const nextWorkMinutes = finalCheckOutIso
        ? getMinutesDiff(finalCheckInIso, finalCheckOutIso)
        : 0;

      const recordPayload = {
        user_id,
        work_date: targetWorkDate,
        status: policyResult.status,
        check_in_at: finalCheckInIso,
        check_out_at: finalCheckOutIso,
        late_minutes: policyResult.lateMinutes,
        early_leave_minutes: policyResult.earlyLeaveMinutes,
        work_minutes: nextWorkMinutes,
        is_staff_direct_leave: false,
        approval_status: APPROVAL_STATUS.APPROVED,
        note: note ?? existing?.note ?? null,
        updated_at: nowIso,
      };

      const { data, error } = isCreating
        ? await supabaseServer
          .from("attendance_records")
          .insert(recordPayload)
          .select(MUTATION_RECORD_FIELDS)
          .single()
        : await supabaseServer
          .from("attendance_records")
          .update(recordPayload)
          .eq("id", existing.id)
          .neq("status", ATTENDANCE_STATUS.LEAVE)
          .select(MUTATION_RECORD_FIELDS)
          .maybeSingle();

      if (error) {
        const afterTermination = afterTerminationResponse(error, lang);
        if (afterTermination) return afterTermination;
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi chỉnh sửa chấm công."
                : "근태 기록 보정 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      if (!data) return leaveStateConflict(lang);
      await recordAttendanceAuditLog({
        attendanceRecordId: data.id,
        sourceAttendanceRecordId: existing?.id ?? data.id,
        targetUserId: Number(user_id),
        workDate: targetWorkDate,
        action: "manual_update",
        actorUserId: auth.actor.id,
        beforeSnapshot: existing ?? null,
        afterSnapshot: data,
        reason: note?.trim() || null,
      });

      return NextResponse.json({ ok: true, record: data });
    }

    // 미퇴근 기록 자동보정: 당시 예정 퇴근과 실제 매장 마감 중 이른 시각으로 확정한다.
    if (action === "auto_close_missing_checkout") {
      if (!existing || !existing.check_in_at || existing.check_out_at) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Bản ghi chấm công đã được xử lý hoặc không tồn tại."
                : "이미 처리되었거나 존재하지 않는 근태 기록입니다.",
          },
          { status: 409 }
        );
      }

      // 자동보정 시각은 당시 직원 스케줄과 실제 매장 마감을 반영한 공통 정책 결과를 사용한다.
      let openPolicy;
      try {
        openPolicy = await resolveAttendanceRecordPolicy({
          userId: Number(existing.user_id),
          workDate: existing.work_date,
          fallbackScheduledStartTime: user.work_start_time,
          fallbackScheduledEndTime: user.work_end_time,
          checkInAt: existing.check_in_at,
          checkOutAt: null,
          now: nowIso,
        });
      } catch (policyError) {
        console.error("[attendance-admin] auto-close eligibility evaluation failed", policyError);
        return NextResponse.json({
          ok: false,
          message: lang === "vi"
            ? "Lỗi khi tính toán chính sách chấm công."
            : "근태 정책 계산 중 오류가 발생했습니다.",
        }, { status: 500 });
      }

      if (!isAdminMissingCheckoutReviewAvailable({
        checkInAt: existing.check_in_at,
        checkOutAt: existing.check_out_at,
        effectiveStoreCloseAt: openPolicy.effectiveStoreCloseAt,
        now: nowIso,
      })) {
        return NextResponse.json({
          ok: false,
          code: "BUSINESS_CLOSE_NOT_REACHED",
          message: lang === "vi"
            ? "Chưa đến thời gian kiểm tra chung các ca chưa ghi nhận giờ tan ca."
            : "아직 미퇴근 일괄 확인 시간이 되지 않았습니다.",
        }, { status: 409 });
      }

      const autoCheckOutIso = openPolicy.normalCheckoutThresholdAt;
      if (!autoCheckOutIso) {
        return NextResponse.json({
          ok: false,
          code: "AUTO_CLOSE_TIME_NOT_RESOLVED",
          message: lang === "vi"
            ? "Không thể xác định giờ tan ca tự động. Vui lòng chỉnh sửa thủ công."
            : "자동보정 퇴근시간을 확인할 수 없습니다. 수동으로 보정해주세요.",
        }, { status: 409 });
      }

      if (expected !== undefined && !matchesExpectedReview(expected, {
        version: existing.updated_at, userId: Number(existing.user_id), workDate: existing.work_date,
        checkInAt: existing.check_in_at, checkOutAt: autoCheckOutIso,
      })) return reviewChanged(lang);

      if (
        new Date(autoCheckOutIso).getTime() <= new Date(existing.check_in_at).getTime()
      ) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Giờ vào không hợp lệ. Vui lòng chỉnh sửa thủ công."
                : "출근시각이 비정상적입니다. 수동으로 보정해주세요.",
          },
          { status: 409 }
        );
      }

      let policyResult;
      try {
        policyResult = await resolveAttendanceRecordPolicy({
          userId: Number(existing.user_id),
          workDate: existing.work_date,
          fallbackScheduledStartTime: user.work_start_time,
          fallbackScheduledEndTime: user.work_end_time,
          checkInAt: existing.check_in_at,
          checkOutAt: autoCheckOutIso,
        });
      } catch (policyError) {
        console.error("[attendance-admin] auto-close policy evaluation failed", policyError);
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi tính toán chính sách chấm công."
                : "근태 정책 계산 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      // 출근시각은 자동보정으로 바뀌지 않으므로 late_minutes는 기존 저장값을 유지하고,
      // 조퇴 여부만 공통 정책 엔진(유예 공제 방식)으로 다시 판정한다.
      const lateMinutes = Number(existing.late_minutes || 0);
      const earlyLeaveMinutes = policyResult.earlyLeaveMinutes;
      const status =
        earlyLeaveMinutes > 0
          ? ATTENDANCE_STATUS.EARLY_LEAVE
          : lateMinutes > 0
            ? ATTENDANCE_STATUS.LATE
            : ATTENDANCE_STATUS.DONE;
      const workMinutes = getMinutesDiff(existing.check_in_at, autoCheckOutIso);

      // 다른 요청이 그 사이 이미 퇴근 처리를 완료했다면 check_out_at이 더 이상 null이 아니므로
      // 이 조건부 업데이트는 0건에 매치되어 중복 보정을 막는다.
      const closing = supabaseServer
        .from("attendance_records")
        .update({
          check_out_at: autoCheckOutIso,
          status,
          late_minutes: lateMinutes,
          early_leave_minutes: earlyLeaveMinutes,
          work_minutes: workMinutes,
          is_staff_direct_leave: false,
          approval_status: APPROVAL_STATUS.APPROVED,
          updated_at: nowIso,
        })
        .eq("id", existing.id)
        .is("check_out_at", null)
        .neq("status", ATTENDANCE_STATUS.LEAVE);
      // 10D: also refuse if another administrator corrected this open record after it was read above.
      if (expected !== undefined) {
        closing.eq("check_in_at", existing.check_in_at);
        if (existing.updated_at === null) closing.is("updated_at", null);
        else closing.eq("updated_at", existing.updated_at);
      }
      const { data, error } = await closing.select(MUTATION_RECORD_FIELDS).maybeSingle();

      if (error) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi tự động điều chỉnh."
                : "자동보정 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      if (!data) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Bản ghi chấm công đã được xử lý hoặc không tồn tại."
                : "이미 처리되었거나 존재하지 않는 근태 기록입니다.",
          },
          { status: 409 }
        );
      }

      await recordAttendanceAuditLog({
        attendanceRecordId: data.id,
        sourceAttendanceRecordId: existing.id,
        targetUserId: Number(existing.user_id),
        workDate: existing.work_date,
        action: "auto_close",
        actorUserId: auth.actor.id,
        beforeSnapshot: existing,
        afterSnapshot: data,
        reason: null,
      });
      if (expected !== undefined) await syncWorkSubject("attendance.missing_checkout", Number(data.id));

      return NextResponse.json({ ok: true, record: data });
    }

    if (!time) {
      return NextResponse.json(
        {
          ok: false,
          message:
            lang === "vi"
              ? "Thiếu thông tin thời gian."
              : "시간 정보가 없습니다.",
        },
        { status: 400 }
      );
    }

    // 🔥 출근 수정
    if (action === "force_check_in") {
      // 새 출근 기록을 만드는 것만 근태 미사용 직원에서 차단한다. 기존 기록의 출근시각
      // 보정은 근태 사용 여부와 무관하게 계속 허용한다.
      if (!existing && !isAttendanceTrackingUser(user)) {
        return NextResponse.json(
          {
            ok: false,
            code: ATTENDANCE_TRACKING_DISABLED_CODE,
            message: getAttendanceTrackingDisabledMessage(lang),
          },
          { status: 409 }
        );
      }

      const checkInIso = makeCheckInIso(work_date, time);
      const checkOutIso = existing?.check_out_at ?? null;

      if (
        checkOutIso &&
        new Date(checkInIso).getTime() >= new Date(checkOutIso).getTime()
      ) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Giờ vào không được muộn hơn giờ ra. Vui lòng kiểm tra lại giờ chấm công."
                : "출근 시간은 퇴근 시간보다 늦을 수 없습니다. 출퇴근 시간을 다시 확인해주세요.",
          },
          { status: 400 }
        );
      }

      let policyResult;
      try {
        policyResult = await resolveAttendanceRecordPolicy({
          userId: Number(user_id),
          workDate: work_date,
          fallbackScheduledStartTime: user.work_start_time,
          fallbackScheduledEndTime: user.work_end_time,
          checkInAt: checkInIso,
          checkOutAt: checkOutIso,
        });
      } catch (policyError) {
        console.error("[attendance-admin] force-check-in policy evaluation failed", policyError);
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi tính toán chính sách chấm công."
                : "근태 정책 계산 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      const workMinutes = checkOutIso
        ? getMinutesDiff(checkInIso, checkOutIso)
        : existing?.work_minutes ?? 0;

      const payload = {
        user_id,
        work_date,
        status: policyResult.status,
        check_in_at: checkInIso,
        late_minutes: policyResult.lateMinutes,
        early_leave_minutes: policyResult.earlyLeaveMinutes,
        work_minutes: workMinutes,
        is_staff_direct_leave: false,
        approval_status: APPROVAL_STATUS.APPROVED,
        note: note || existing?.note || null,
        updated_at: nowIso,
      };

      const { data, error } = existing
        ? await mutateObservedAttendance(existing, payload)
          .select(MUTATION_RECORD_FIELDS)
          .maybeSingle()
        : await supabaseServer
          .from("attendance_records")
          .insert(payload)
          .select(MUTATION_RECORD_FIELDS)
          .single();

      if (error) {
        const afterTermination = afterTerminationResponse(error, lang);
        if (afterTermination) return afterTermination;
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi chỉnh sửa giờ vào."
                : "출근 수정 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      if (!data) return leaveStateConflict(lang);
      const leaveWorkChanged = resolveReplacedPendingLeave(existing);
      await recordAttendanceAuditLog({
        attendanceRecordId: data.id,
        sourceAttendanceRecordId: existing?.id ?? data.id,
        targetUserId: Number(user_id),
        workDate: work_date,
        action: "manual_update",
        actorUserId: auth.actor.id,
        beforeSnapshot: existing ?? null,
        afterSnapshot: data,
        reason: note?.trim() || null,
      });

      return NextResponse.json({ ok: true, record: data, leaveWorkChanged });
    }

    // 🔥 퇴근 수정 (핵심)
    if (action === "force_check_out") {
      const checkInIso = existing?.check_in_at;

      if (!existing || !checkInIso) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Không có dữ liệu giờ vào."
                : "출근 기록이 없습니다.",
          },
          { status: 409 }
        );
      }

      const checkOutIso = makeCheckOutIso(work_date, time, checkInIso);

      if (new Date(checkOutIso).getTime() <= new Date(checkInIso).getTime()) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Giờ vào không được muộn hơn giờ ra. Vui lòng kiểm tra lại giờ chấm công."
                : "출근 시간은 퇴근 시간보다 늦을 수 없습니다. 출퇴근 시간을 다시 확인해주세요.",
          },
          { status: 400 }
        );
      }

      let policyResult;
      try {
        policyResult = await resolveAttendanceRecordPolicy({
          userId: Number(user_id),
          workDate: existing.work_date,
          fallbackScheduledStartTime: user.work_start_time,
          fallbackScheduledEndTime: user.work_end_time,
          checkInAt: checkInIso,
          checkOutAt: checkOutIso,
        });
      } catch (policyError) {
        console.error("[attendance-admin] force-check-out policy evaluation failed", policyError);
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi tính toán chính sách chấm công."
                : "근태 정책 계산 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      // 출근시각은 이 액션으로 바뀌지 않으므로 late_minutes는 기존 저장값을 유지하고,
      // 조퇴 여부만 공통 정책 엔진(유예 공제 방식)으로 다시 판정한다.
      const lateMinutes = Number(existing.late_minutes || 0);
      const earlyLeaveMinutes = policyResult.earlyLeaveMinutes;
      const status =
        earlyLeaveMinutes > 0
          ? ATTENDANCE_STATUS.EARLY_LEAVE
          : lateMinutes > 0
            ? ATTENDANCE_STATUS.LATE
            : ATTENDANCE_STATUS.DONE;

      const workMinutes = getMinutesDiff(checkInIso, checkOutIso);

      const { data, error } = await supabaseServer
        .from("attendance_records")
        .update({
          status,
          check_out_at: checkOutIso,
          work_minutes: workMinutes,
          early_leave_minutes: earlyLeaveMinutes,
          is_staff_direct_leave: false,
          approval_status: APPROVAL_STATUS.APPROVED,
          note: note || existing.note || null,
          updated_at: nowIso,
        })
        .eq("id", existing.id)
        .neq("status", ATTENDANCE_STATUS.LEAVE)
        .select(MUTATION_RECORD_FIELDS)
        .maybeSingle();

      if (error) {
        return NextResponse.json(
          {
            ok: false,
            message:
              lang === "vi"
                ? "Lỗi khi chỉnh sửa giờ ra."
                : "퇴근 수정 중 오류가 발생했습니다.",
          },
          { status: 500 }
        );
      }

      if (!data) return leaveStateConflict(lang);
      await recordAttendanceAuditLog({
        attendanceRecordId: data.id,
        sourceAttendanceRecordId: existing.id,
        targetUserId: Number(user_id),
        workDate: existing.work_date,
        action: "manual_update",
        actorUserId: auth.actor.id,
        beforeSnapshot: existing,
        afterSnapshot: data,
        reason: note?.trim() || null,
      });

      return NextResponse.json({ ok: true, record: data });
    }

    return NextResponse.json(
      {
        ok: false,
        message:
          lang === "vi"
            ? "Hành động không được hỗ trợ."
            : "지원하지 않는 작업입니다.",
      },
      { status: 400 }
    );
  } catch {
    return NextResponse.json(
      {
        ok: false,
        message:
          "Lỗi hệ thống xử lý chấm công / 관리자 근태 처리 중 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}
