import "server-only";

import { supabaseServer } from "@/lib/supabase/server";
import { fallbackStoreSetting } from "@/lib/store-settings/fallback";
import {
  getStoreAttendancePolicy,
  getStoreBusinessDayOverride,
  readStoreBusinessDayOverride,
  type StoreBusinessDayOverrideRead,
} from "@/lib/store-settings/attendance-server";
import type { StoreBusinessDayOverride, StoreSetting, StoreSettingsOverview } from "@/lib/store-settings/types";
import {
  buildAdminAttendancePolicyInput,
  selectActiveScheduleVersion,
  type EmployeeScheduleVersionRow,
} from "@/lib/attendance/policy-resolution-core";
import { evaluateAttendancePolicy, type AttendancePolicyResult } from "@/lib/attendance/policy-engine";
import type { EarlyLeaveSelection } from "./early-leave-review";

type ScheduleVersionRow = {
  start_time: string;
  end_time: string;
  effective_from: string;
  effective_to: string | null;
};

export type AttendanceRecordPolicyRequest = {
  userId: number;
  workDate: string;
  /** users.work_start_time/work_end_time — 해당 날짜의 employee_work_schedule_versions가
   * 없을 때만 사용하는 fallback이다. */
  fallbackScheduledStartTime: string | null;
  fallbackScheduledEndTime: string | null;
  checkInAt: string | null;
  checkOutAt: string | null;
  now?: string;
  earlyLeaveSelection?: EarlyLeaveSelection | null;
};

function readSettingsOverview(workDate: string) {
  return supabaseServer.rpc("store_get_settings_overview_v1", {
    p_business_date: workDate,
  });
}

export type AttendancePolicyDateReads = {
  settingsOverview(workDate: string): Promise<Awaited<ReturnType<typeof readSettingsOverview>>>;
  businessDayOverride(workDate: string): Promise<StoreBusinessDayOverride | null>;
};

// 여러 직원을 한 번에 판정하는 읽기 전용 목록에서, 직원과 무관하고 workDate에만 의존하는
// 두 조회(매장 설정 overview, 마감 예외)를 날짜별 1회로 줄인다. 반드시 요청 처리 함수
// 안에서 생성해 그 요청에서만 쓴다 — 모듈 전역에 두거나 저장(POST) 경로에 넘기지 않는다.
export function createAttendancePolicyDateReads(): AttendancePolicyDateReads {
  const overviews = new Map<string, ReturnType<AttendancePolicyDateReads["settingsOverview"]>>();
  const overrides = new Map<string, Promise<StoreBusinessDayOverrideRead>>();
  return {
    // 설정 조회 오류는 한 건이라도 요청 전체를 실패시키는 기존 계약이므로 결과를 그대로 공유한다.
    settingsOverview(workDate) {
      let read = overviews.get(workDate);
      if (!read) {
        read = Promise.resolve(readSettingsOverview(workDate));
        overviews.set(workDate, read);
      }
      return read;
    },
    // 마감 예외 조회 오류는 해당 직원에게만 "예외 없음"으로 fallback하는 기존 계약이다.
    // 공유 조회가 실패하면 처음 조회한 직원만 그 실패를 받고, 나머지는 원래 하던 자기
    // 몫의 개별 조회를 1회 수행한다(직원당 최대 1회 — 재시도가 아니다).
    async businessDayOverride(workDate) {
      const shared = overrides.get(workDate);
      if (shared) {
        const result = await shared;
        return result.ok ? result.override : getStoreBusinessDayOverride(workDate);
      }
      const own = readStoreBusinessDayOverride(workDate);
      overrides.set(workDate, own);
      const result = await own;
      return result.ok ? result.override : null;
    },
  };
}

// work_date 기준으로 유효한 store_setting_versions, store_attendance_policies,
// store_business_hours, store_business_day_overrides, employee_work_schedule_versions를
// 조회해 evaluateAttendancePolicy를 실행한다. 관리자 근태 보정·강제 퇴근·미퇴근 자동보정·
// 직원 본인 퇴근 등 attendance_records의 status/late_minutes/early_leave_minutes를
// 다시 계산하는 모든 mutation 경로가 이 함수 하나로 통일된 계산 결과를 받는다.
// dateReads는 읽기 전용 목록만 넘긴다. 생략하면 매번 직접 조회한다(모든 저장 경로).
export async function resolveAttendanceRecordPolicy(
  request: AttendanceRecordPolicyRequest,
  dateReads?: AttendancePolicyDateReads
): Promise<AttendancePolicyResult> {
  const [overviewResult, scheduleResult, override] = await Promise.all([
    dateReads
      ? dateReads.settingsOverview(request.workDate)
      : readSettingsOverview(request.workDate),
    supabaseServer
      .from("employee_work_schedule_versions")
      .select("start_time,end_time,effective_from,effective_to")
      .eq("user_id", request.userId)
      .lte("effective_from", request.workDate)
      .or(`effective_to.is.null,effective_to.gt.${request.workDate}`),
    dateReads
      ? dateReads.businessDayOverride(request.workDate)
      : getStoreBusinessDayOverride(request.workDate),
  ]);

  if (overviewResult.error) {
    throw new Error(
      `Failed to load store settings for ${request.workDate}: ${overviewResult.error.message}`
    );
  }
  if (scheduleResult.error) {
    throw new Error(
      `Failed to load work schedule for user ${request.userId}: ${scheduleResult.error.message}`
    );
  }

  const overview = overviewResult.data as
    | Omit<StoreSettingsOverview, "fallbackUsed">
    | null;
  const current = (overview?.current ?? null) as StoreSetting | null;
  const setting = current ?? fallbackStoreSetting(request.workDate);
  const settingsRevision = current ? current.revision : null;
  const policy = current
    ? current.attendancePolicy ?? (await getStoreAttendancePolicy(current.id))
    : setting.attendancePolicy;

  const scheduleRows: EmployeeScheduleVersionRow[] = (
    (scheduleResult.data ?? []) as ScheduleVersionRow[]
  ).map((row) => ({
    startTime: row.start_time,
    endTime: row.end_time,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
  }));
  const scheduleVersion = selectActiveScheduleVersion(
    scheduleRows,
    request.workDate
  );

  const policyInput = buildAdminAttendancePolicyInput({
    workDate: request.workDate,
    setting,
    settingsRevision,
    scheduleVersion,
    fallbackScheduledStartTime: request.fallbackScheduledStartTime,
    fallbackScheduledEndTime: request.fallbackScheduledEndTime,
    lateGraceMinutes: policy.lateGraceMinutes,
    earlyLeaveGraceMinutes: policy.earlyLeaveGraceMinutes,
    missingCheckoutGraceMinutes: policy.missingCheckoutGraceMinutes,
    overrideCloseTime: override?.actualCloseTime ?? null,
    checkInAt: request.checkInAt,
    checkOutAt: request.checkOutAt,
    now: request.now,
  });

  return evaluateAttendancePolicy({...policyInput, earlyLeaveSelection: request.earlyLeaveSelection});
}
