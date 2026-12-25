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

/**
 * 11-B2-PERF-FIX: decisions whose answer was lost. The server may still save one after a read that shows the record as
 * undecided, so that read proves nothing. Such a record takes no further decision until a read shows another state, or
 * one that began this long after the decision was sent still shows the same: the server starts no save later than 10 s
 * after the request, and a database statement ends after 8 s. Nothing is read or sent for it by itself.
 */
const UNCONFIRMED_MS = 60_000;
const unconfirmed = new Map<number, { sourceHash: string; decisionId: number | null; sentAt: number }>();

/** The answer about this record, with these values, was lost and no read has settled it yet. */
export function isUnconfirmed(review: ExtraWorkReview): boolean {
  const sent = unconfirmed.get(review.attendanceRecordId);
  return sent !== undefined && sent.sourceHash === review.sourceHash && sent.decisionId === review.decisionId;
}

function settleUnconfirmed(asked: readonly number[], reviews: ReadonlyMap<number, ExtraWorkReview>, readAt: number) {
  for (const id of asked) {
    const sent = unconfirmed.get(id);
    if (!sent) continue;
    const review = reviews.get(id);
    if (!review || !isUnconfirmed(review) || readAt - sent.sentAt >= UNCONFIRMED_MS) unconfirmed.delete(id);
  }
}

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
  const readAt = Date.now();
  try {
    const response = await attendanceFetch(`${API}?attendanceIds=${ids.join(",")}`,
      { cache: "no-store", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const json = await response.json();
    if (!response.ok || json?.ok !== true || !Array.isArray(json.reviews)) return null;
    const reviews = new Map((json.reviews as ExtraWorkReview[]).map((review) => [review.attendanceRecordId, review]));
    settleUnconfirmed(ids, reviews, readAt);
    return { asked: new Set(ids), reviews };
  } catch {
    return null;
  }
}

/**
 * The hash and the active decision shown on the card go along: the server refuses when either has changed.
 * `more`: the next decision of the same series follows at once (the server then sweeps other notifications once, at the end).
 */
export async function decideExtraWork(review: ExtraWorkReview, decision: "approved" | "rejected", lang: "ko" | "vi",
  request?: ExtraWorkRequest, more = false): Promise<ExtraWorkOutcome> {
  const sentAt = Date.now();
  const outcome = await sendDecision(review, decision, lang, request, more);
  if (outcome.kind === "unknown") unconfirmed.set(review.attendanceRecordId, { sourceHash: review.sourceHash, decisionId: review.decisionId, sentAt });
  return outcome;
}

async function sendDecision(review: ExtraWorkReview, decision: "approved" | "rejected", lang: "ko" | "vi",
  request: ExtraWorkRequest = attendanceFetch, more: boolean): Promise<ExtraWorkOutcome> {
  const t = extraWorkReviewText[lang];
  try {
    const response = await request(API, {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      body: JSON.stringify({ month: review.month, attendanceRecordId: review.attendanceRecordId, decision,
        sourceHash: review.sourceHash, expected: { decisionId: review.decisionId }, ...(more ? { more } : null) }),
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
