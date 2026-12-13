import "server-only";

import { supabaseServer } from "@/lib/supabase/server";
import {
  DEFAULT_STORE_ATTENDANCE_POLICY,
  type StoreAttendancePolicy,
  type StoreBusinessDayOverride,
} from "@/lib/store-settings/types";

type PolicyRow = {
  late_grace_minutes: number | null;
  early_leave_grace_minutes: number | null;
  missing_checkout_grace_minutes: number | null;
};

type OverrideRow = {
  id: number;
  business_date: string;
  actual_close_time: string;
  reason: string | null;
  state: "active" | "cancelled";
  created_by: number;
  created_at: string;
  updated_by: number | null;
  updated_at: string | null;
  cancelled_by: number | null;
  cancelled_at: string | null;
};

function normalizeTime(value: string | null | undefined, fallback: string) {
  return value ? String(value).slice(0, 5) : fallback;
}

export async function getStoreAttendancePolicy(
  settingVersionId: number
): Promise<StoreAttendancePolicy> {
  if (!Number.isSafeInteger(settingVersionId) || settingVersionId < 1) {
    return { ...DEFAULT_STORE_ATTENDANCE_POLICY };
  }

  const { data, error } = await supabaseServer
    .from("store_attendance_policies")
    .select(
      "late_grace_minutes,early_leave_grace_minutes,missing_checkout_grace_minutes"
    )
    .eq("setting_version_id", settingVersionId)
    .maybeSingle<PolicyRow>();

  if (error) {
    console.warn("[ATTENDANCE_POLICY_FALLBACK]", {
      settingVersionId,
      code: error.code,
    });
    return { ...DEFAULT_STORE_ATTENDANCE_POLICY };
  }

  return {
    lateGraceMinutes: Number(
      data?.late_grace_minutes ??
        DEFAULT_STORE_ATTENDANCE_POLICY.lateGraceMinutes
    ),
    earlyLeaveGraceMinutes: Number(
      data?.early_leave_grace_minutes ??
        DEFAULT_STORE_ATTENDANCE_POLICY.earlyLeaveGraceMinutes
    ),
    missingCheckoutGraceMinutes: Number(
      data?.missing_checkout_grace_minutes ??
        DEFAULT_STORE_ATTENDANCE_POLICY.missingCheckoutGraceMinutes
    ),
  };
}

export type StoreBusinessDayOverrideRead =
  | { ok: true; override: StoreBusinessDayOverride | null }
  | { ok: false };

export async function getStoreBusinessDayOverride(
  businessDate: string
): Promise<StoreBusinessDayOverride | null> {
  const result = await readStoreBusinessDayOverride(businessDate);
  return result.ok ? result.override : null;
}

// "예외 없음"(ok, override=null)과 "조회 실패"(ok=false)를 구분해서 돌려준다.
// 조회 결과를 여러 소비자가 공유하는 경로는 실패를 "예외 없음"으로 퍼뜨리면 안 된다.
export async function readStoreBusinessDayOverride(
  businessDate: string
): Promise<StoreBusinessDayOverrideRead> {
  const { data, error } = await supabaseServer
    .from("store_business_day_overrides")
    .select(
      "id,business_date,actual_close_time,reason,state,created_by,created_at,updated_by,updated_at,cancelled_by,cancelled_at"
    )
    .eq("business_date", businessDate)
    .eq("state", "active")
    .maybeSingle<OverrideRow>();

  if (error) {
    console.warn("[BUSINESS_DAY_OVERRIDE_UNAVAILABLE]", {
      businessDate,
      code: error.code,
    });
    return { ok: false };
  }
  if (!data) return { ok: true, override: null };

  return {
    ok: true,
    override: {
      id: Number(data.id),
      businessDate: data.business_date,
      actualCloseTime: normalizeTime(data.actual_close_time, "00:00"),
      reason: data.reason,
      state: data.state,
      createdBy: Number(data.created_by),
      createdAt: data.created_at,
      updatedBy: data.updated_by === null ? null : Number(data.updated_by),
      updatedAt: data.updated_at,
      cancelledBy:
        data.cancelled_by === null ? null : Number(data.cancelled_by),
      cancelledAt: data.cancelled_at,
    },
  };
}
