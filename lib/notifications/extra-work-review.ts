// BABA-NOTIFICATION-10E: extra-work decisions made from the notification center, through the existing payroll
// API only (/api/admin/payroll/part-time-extra-work): one read for all cards on screen, never one per card.
import { attendanceFetch } from "@/lib/auth/client-session";
import type { ExtraWorkReview } from "@/lib/payroll/extra-work-review-server";
import { extraWorkReviewText } from "@/lib/text/notifications";
import type { ReviewOutcome } from "./attendance-review";
import { readCachedUserKey } from "./client";
import { EXTRA_WORK_NOTIFICATION_TYPE, type NotificationItem } from "./types";

const API = "/api/admin/payroll/part-time-extra-work";
const REQUEST_TIMEOUT_MS = 20_000;
/** The server's limit per read; the list never shows this many cards of one type in practice. */
const MAX_RECORDS = 100;

export type { ExtraWorkReview };
/** The values a decision is sent with, and those that tell what became of it. */
export type SentExtraWork = Pick<ExtraWorkReview, "attendanceRecordId" | "userId" | "month" | "sourceHash" | "decisionId">;
export type DecidedExtraWork = SentExtraWork & Pick<ExtraWorkReview, "status" | "decidedByMe">;
export type ExtraWorkRequest = (url: string, init: RequestInit) => Promise<Response>;
/** `changed`: the server proved that the record or its decision is another one now; any other refusal is a reason to stop. */
export type ExtraWorkOutcome = Exclude<ReviewOutcome, { kind: "refused" }> | { kind: "refused"; message: string | null; changed: boolean };
/** `asked`: a card outside it was not read (unknown); a card inside it without a review has nothing left to decide. */
export type ExtraWorkReviews = { asked: ReadonlySet<number>; reviews: Map<number, ExtraWorkReview> };

/**
 * 11-B2-PERF-FIX: decisions whose answer was lost. No read can prove that such a decision was NOT saved: it may still
 * be saved after that read, or was saved and cancelled before it. So the record stays "unconfirmed" for as long as it
 * is read with the values that were sent. It is locked at first; a read that began this long after the decision was
 * sent lets the administrator choose again. That is only safe because the checked writer compares the active decision
 * and the source under its locks: of two such decisions the second is refused. Nothing is read or sent by itself.
 */
const LOCK_MS = 60_000;
export type LostDecision = {
  readonly userKey: string | null; readonly userId: number; readonly month: string; readonly decision: "approved" | "rejected";
  readonly sourceHash: string; readonly decisionId: number | null; readonly sentAt: number;
  /** Places in the one order of all requests and reads: when it was sent, and when its answer was lost. */
  readonly sentOrder: number; readonly lostOrder: number;
  /** May be chosen again. */ free: boolean;
  /** A read showed another decision than the one seen when it was sent. */ over: boolean;
};
/** All of these belong to one account and one record: an answer never touches the state of another account. */
const recordKey = (userKey: string | null, attendanceRecordId: number) => `${userKey}:${attendanceRecordId}`;
const lost = new Map<string, LostDecision>();
/** The last decision known to be saved (its sentOrder), and the last read in use (its place). */
const saved = new Map<string, number>();
const applied = new Map<string, number>();
let order = 0;
/** Not the wall clock: a corrected device time must not shorten the lock. */
const now = () => performance.now();

/** The last decision of this account about the record that got no answer. */
export function lostDecision(attendanceRecordId: number): LostDecision | null {
  return lost.get(recordKey(readCachedUserKey(), attendanceRecordId)) ?? null;
}

/**
 * What a read says about a decision without an answer. `open`: the values it was sent with, no proof either way.
 * `recorded`: a new decision of this same account, equal to it, on the same source. Even that may be one made in another
 * window (a decision carries no mark of its request), so it is never counted as the success of the request.
 * `other`: another decision, another administrator, a cancelled one or another source.
 */
export function lostVerdict(sent: LostDecision, review: DecidedExtraWork): "open" | "recorded" | "other" {
  if (review.userId !== sent.userId || review.month !== sent.month || review.sourceHash !== sent.sourceHash) return "other";
  if (review.decisionId === sent.decisionId) return "open";
  return review.status === sent.decision && review.decidedByMe === true ? "recorded" : "other";
}

/** `locked`: no decision about it for now. `free`: may be chosen again, still without knowing about the first one. */
export function unconfirmedState(review: DecidedExtraWork): "locked" | "free" | null {
  const sent = lostDecision(review.attendanceRecordId);
  if (!sent || sent.over || lostVerdict(sent, review) !== "open") return null;
  return sent.free ? "free" : "locked";
}

/** False: the answer to a later read of one of these records is already in use, so this whole one is old and changes nothing. */
function applyRead(userKey: string | null, asked: readonly number[], reviews: ReadonlyMap<number, ExtraWorkReview>, readOrder: number, readAt: number): boolean {
  const keys = asked.map((id) => recordKey(userKey, id));
  if (keys.some((key) => (applied.get(key) ?? 0) > readOrder)) return false;
  for (const [index, key] of keys.entries()) {
    applied.set(key, readOrder);
    const sent = lost.get(key);
    const review = reviews.get(asked[index]);
    // A read that began before the answer was lost says nothing about it.
    if (!sent || !review || readOrder < sent.lostOrder) continue;
    if (review.decisionId !== sent.decisionId) sent.over = true;
    else if (lostVerdict(sent, review) === "open" && readAt - sent.sentAt >= LOCK_MS) sent.free = true;
  }
  return true;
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
  const readAt = now();
  const readOrder = ++order;
  const userKey = readCachedUserKey();
  try {
    const response = await attendanceFetch(`${API}?attendanceIds=${ids.join(",")}`,
      { cache: "no-store", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const json = await response.json();
    if (!response.ok || json?.ok !== true || !Array.isArray(json.reviews)) return null;
    const reviews = new Map((json.reviews as ExtraWorkReview[]).map((review) => [review.attendanceRecordId, review]));
    // Answers of another account, or older than what is already known, are not shown and settle nothing.
    if (readCachedUserKey() !== userKey || !applyRead(userKey, ids, reviews, readOrder, readAt)) return null;
    return { asked: new Set(ids), reviews };
  } catch {
    return null;
  }
}

/** The hash and the active decision shown on the card go along: the server refuses when either has changed. */
export async function decideExtraWork(review: SentExtraWork, decision: "approved" | "rejected", lang: "ko" | "vi",
  request?: ExtraWorkRequest): Promise<ExtraWorkOutcome> {
  const { attendanceRecordId, userId, month, sourceHash, decisionId } = review;
  const userKey = readCachedUserKey();
  const key = recordKey(userKey, attendanceRecordId);
  const sentAt = now();
  const sentOrder = ++order;
  const outcome = await sendDecision(review, decision, lang, request);
  // The answer of an earlier request, arriving late, leaves what a later one of this account recorded as it is.
  const later = (lost.get(key)?.sentOrder ?? 0) > sentOrder;
  if (outcome.kind === "unknown" && !later && (saved.get(key) ?? 0) < sentOrder) {
    lost.set(key, { userKey, userId, month, decision, sourceHash, decisionId, sentAt, sentOrder, lostOrder: ++order, free: false, over: false });
  } else if (outcome.kind === "saved") {
    saved.set(key, Math.max(saved.get(key) ?? 0, sentOrder));
    if (!later) lost.delete(key);
  }
  return outcome;
}

async function sendDecision(review: SentExtraWork, decision: "approved" | "rejected", lang: "ko" | "vi",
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
