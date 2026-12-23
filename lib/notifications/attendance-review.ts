// BABA-NOTIFICATION-10D: attendance decisions made from the notification center. Reads and writes go through
// the existing attendance admin API only (/api/attendance/admin), the same one the attendance screen uses:
// one read for all cards on screen, never one per card, and no timer of its own.
import { attendanceFetch } from "@/lib/auth/client-session";
import type { EarlyLeaveSelection } from "@/lib/attendance/early-leave-review";
import type { NotificationItem } from "./types";

export const EARLY_LEAVE_TYPE = "attendance.early_leave_review";
export const MISSING_CHECKOUT_TYPE = "attendance.missing_checkout";
/** A periodic list refresh re-reads the values only when they are older than this (or failed). */
export const REVIEW_STALE_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;

export type EarlyLeaveReview = {
  id: number; user_id: number; work_date: string;
  rawEarlyLeaveMinutes: number; effectiveEarlyLeaveMinutes: number;
  actualCheckOutAt: string | null;
  storeAverageCheckOutAt: string | null; storeCheckOutCount: number; storeOpenCount: number;
  sourceVersion: string | null;
};
export type MissingCheckout = {
  id: number; user_id: number; work_date: string; check_in_at: string; auto_close_at: string | null;
  updated_at: string | null;
  user: unknown | null;
};
export type AttendanceReviews = { early: Map<number, EarlyLeaveReview>; missing: Map<number, MissingCheckout> };

/** The attendance record of an unresolved card, or null when the card has no direct action. */
export function reviewSubject(item: Pick<NotificationItem, "typeCode" | "status" | "subjectType" | "subjectId">): number | null {
  if (item.status !== "open" || (item.typeCode !== EARLY_LEAVE_TYPE && item.typeCode !== MISSING_CHECKOUT_TYPE)
    || item.subjectType !== "attendance_record" || !/^[1-9]\d{0,15}$/.test(item.subjectId ?? "")) return null;
  const id = Number(item.subjectId);
  return Number.isSafeInteger(id) ? id : null;
}

export async function readAttendanceReviews(lang: "ko" | "vi"): Promise<AttendanceReviews | null> {
  try {
    const response = await attendanceFetch(`/api/attendance/admin?lang=${lang}`,
      { cache: "no-store", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const json = await response.json();
    if (!response.ok || json?.ok !== true || !Array.isArray(json.earlyLeaveReviewRecords) || !Array.isArray(json.unresolvedOpenRecords)) return null;
    return {
      early: new Map((json.earlyLeaveReviewRecords as EarlyLeaveReview[]).map((record) => [Number(record.id), record])),
      missing: new Map((json.unresolvedOpenRecords as MissingCheckout[]).map((record) => [Number(record.id), record])),
    };
  } catch {
    return null;
  }
}

/** refused: the server answered and saved nothing. unknown: no usable answer, the change may have been saved. */
export type ReviewOutcome = { kind: "saved" } | { kind: "refused"; message: string | null } | { kind: "unknown" };

async function post(body: Record<string, unknown>): Promise<ReviewOutcome> {
  try {
    const response = await attendanceFetch("/api/attendance/admin", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const json = await response.json();
    if (response.ok && json?.ok === true) return { kind: "saved" };
    if (json?.ok === false && json.code === "REVIEW_UNAVAILABLE") return { kind: "refused", message: json.message ?? null };
    if (response.status >= 500 || json?.ok !== false) return { kind: "unknown" };
    return { kind: "refused", message: typeof json.message === "string" ? json.message : null };
  } catch {
    return { kind: "unknown" };
  }
}

/** `expected` = the values on the card: the server refuses the decision when any of them has changed. */
export const decideEarlyLeave = (record: EarlyLeaveReview, selection: EarlyLeaveSelection, lang: "ko" | "vi") => post({
  action: "resolve_early_leave", attendance_id: record.id, selection, lang,
  expected: { version: record.sourceVersion, userId: record.user_id, workDate: record.work_date, checkOutAt: record.actualCheckOutAt,
    rawMinutes: record.rawEarlyLeaveMinutes, effectiveMinutes: record.effectiveEarlyLeaveMinutes,
    storeAverageCheckOutAt: record.storeAverageCheckOutAt, storeCheckOutCount: record.storeCheckOutCount, storeOpenCount: record.storeOpenCount },
});

export const correctMissingCheckout = (record: MissingCheckout, lang: "ko" | "vi") => post({
  action: "auto_close_missing_checkout", attendance_id: record.id, user_id: record.user_id, work_date: record.work_date, lang,
  expected: { version: record.updated_at, userId: record.user_id, workDate: record.work_date, checkInAt: record.check_in_at, checkOutAt: record.auto_close_at },
});
