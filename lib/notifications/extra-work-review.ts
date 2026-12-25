// BABA-NOTIFICATION-10E: extra-work decisions made from the notification center, through the existing payroll
// API only (/api/admin/payroll/part-time-extra-work): one read for all cards on screen, never one per card.
import { attendanceFetch } from "@/lib/auth/client-session";
import type { ExtraWorkReview } from "@/lib/payroll/extra-work-review-server";
import { extraWorkReviewText } from "@/lib/text/notifications";
import type { ReviewOutcome } from "./attendance-review";
import { EXTRA_WORK_NOTIFICATION_TYPE, type NotificationItem } from "./types";

const API = "/api/admin/payroll/part-time-extra-work";
const REQUEST_TIMEOUT_MS = 20_000;
/** The server's limit per read; the list never shows this many cards of one type in practice. */
const MAX_RECORDS = 100;

export type { ExtraWorkReview };
export type ExtraWorkRequest = (url: string, init: RequestInit) => Promise<Response>;
/** `changed`: the server proved that the record or its decision is another one now; any other refusal is a reason to stop. */
export type ExtraWorkOutcome = Exclude<ReviewOutcome, { kind: "refused" }> | { kind: "refused"; message: string | null; changed: boolean };
/** `asked`: a card outside it was not read (unknown); a card inside it without a review has nothing left to decide. */
export type ExtraWorkReviews = { asked: ReadonlySet<number>; reviews: Map<number, ExtraWorkReview> };

/** The attendance record of an unresolved extra-work card, or null when the card has no direct action. */
export function extraWorkSubject(item: Pick<NotificationItem, "typeCode" | "status" | "subjectType" | "subjectId">): number | null {
  if (item.status !== "open" || item.typeCode !== EXTRA_WORK_NOTIFICATION_TYPE
    || item.subjectType !== "attendance_record" || !/^[1-9]\d{0,15}$/.test(item.subjectId ?? "")) return null;
  const id = Number(item.subjectId);
  return Number.isSafeInteger(id) ? id : null;
}

export async function readExtraWorkReviews(subjects: number[]): Promise<ExtraWorkReviews | null> {
  const ids = [...new Set(subjects)].slice(0, MAX_RECORDS);
  if (!ids.length) return { asked: new Set(), reviews: new Map() };
  try {
    const response = await attendanceFetch(`${API}?attendanceIds=${ids.join(",")}`,
      { cache: "no-store", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const json = await response.json();
    if (!response.ok || json?.ok !== true || !Array.isArray(json.reviews)) return null;
    return { asked: new Set(ids), reviews: new Map((json.reviews as ExtraWorkReview[]).map((review) => [review.attendanceRecordId, review])) };
  } catch {
    return null;
  }
}

/** The hash and the active decision shown on the card go along: the server refuses when either has changed. */
export async function decideExtraWork(review: ExtraWorkReview, decision: "approved" | "rejected", lang: "ko" | "vi",
  request: ExtraWorkRequest = attendanceFetch): Promise<ExtraWorkOutcome> {
  const t = extraWorkReviewText[lang];
  try {
    const response = await request(API, {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      body: JSON.stringify({ month: review.month, attendanceRecordId: review.attendanceRecordId, decision,
        sourceHash: review.sourceHash, expected: { decisionId: review.decisionId } }),
    });
    const json = await response.json();
    if (response.ok && json?.ok === true) return { kind: "saved" };
    // These answers prove that nothing was saved; any other failure may have saved it.
    switch (json?.ok === false ? json.code : null) {
      case "PAYROLL_EXTRA_WORK_STALE": return json.changed === true
        ? { kind: "refused", message: t.changed, changed: true } : { kind: "refused", message: t.unavailable, changed: false };
      case "PAYROLL_EXTRA_WORK_UNAVAILABLE": return { kind: "refused", message: t.unavailable, changed: false };
      case "PAYROLL_EMPLOYEE_ALREADY_PAID": return { kind: "refused", message: t.paid, changed: false };
      case "FORBIDDEN": return { kind: "refused", message: t.forbidden, changed: false };
    }
    return response.status >= 400 && response.status < 500 && json?.ok === false ? { kind: "refused", message: null, changed: false } : { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}
