"use client";

import type { ReactNode } from "react";
import { reviewStyles as styles, useDirectReviews, type ReviewSource } from "@/components/notifications/AttendanceReviewPanel";
import { formatVietnamTime } from "@/lib/common/business-time";
import { readCachedUserKey } from "@/lib/notifications/client";
import { decideExtraWork, extraWorkSubject, readExtraWorkReviews, type ExtraWorkReviews } from "@/lib/notifications/extra-work-review";
import type { NotificationItem } from "@/lib/notifications/types";
import { formatVnd } from "@/lib/payroll/payroll-page-money";
import { extraWorkReviewText } from "@/lib/text/notifications";

type Lang = "ko" | "vi";
const EXTRA_WORK: ReviewSource<ExtraWorkReviews> = {
  subject: extraWorkSubject, read: (_lang, subjects) => readExtraWorkReviews(subjects), text: extraWorkReviewText,
};
export const useExtraWorkReviews = (items: NotificationItem[], tick: number, lang: Lang) => useDirectReviews(EXTRA_WORK, items, tick, lang);

/** BABA-NOTIFICATION-10E: the payroll calculation's current values and its two existing decisions, on the card. */
export function ExtraWorkReviewPanel({ item, lang, state }: {
  item: NotificationItem; lang: Lang; state: ReturnType<typeof useExtraWorkReviews>;
}) {
  const t = extraWorkReviewText[lang];
  const subject = extraWorkSubject(item);
  if (subject === null) return null;
  const message = state.message?.id === item.id
    ? <p role={state.message.tone === "error" ? "alert" : "status"}
        style={{ ...styles.note, color: state.message.tone === "error" ? "#b91c1c" : "#15803d" }}>{state.message.text}</p> : null;
  const wrap = (content: ReactNode) => <div data-extra-work-review style={styles.panel} aria-busy={state.busyId === item.id}>{content}{message}</div>;
  if (state.savedIds.has(item.id)) return message ? wrap(null) : null;
  if (!state.loaded) return wrap(<p role="status" style={styles.note}>{t.loading}</p>);
  const loaded = state.loaded.userKey === readCachedUserKey() ? state.loaded.reviews : null;
  // Not read (failed, or a card that arrived after the read): never shown as "nothing to do".
  if (!loaded || !loaded.asked.has(subject)) {
    return wrap(<div style={styles.failed}>
      <span style={styles.note}>{state.loading ? t.loading : t.loadFailed}</span>
      <button type="button" style={styles.retry} disabled={state.loading || state.busyId !== null} onClick={state.reload}>{t.retry}</button>
    </div>);
  }
  const review = loaded.reviews.get(subject);
  if (!review || (review.status !== "review_required" && review.status !== "stale")) {
    return wrap(message ? null : <p style={styles.note}>{state.loading ? t.loading : t.nothing}</p>);
  }
  const disabled = state.busyId !== null || state.loading;
  const button = { ...styles.button, opacity: disabled ? 0.6 : 1, cursor: disabled ? "not-allowed" : "pointer" };
  const decide = (decision: "approved" | "rejected") =>
    void state.run(item, review.businessDate, () => decideExtraWork(review, decision, lang));
  const fact = (label: string, value: string, sub: string | null, color = "#111827") => <div style={styles.fact}>
    <dt style={styles.label}>{label}</dt>
    <dd style={{ ...styles.value, color }}>{value}{sub ? <span style={{ ...styles.pending, color: "#64748b" }}>{sub}</span> : null}</dd>
  </div>;
  return wrap(<>
    <dl style={{ ...styles.facts, gridTemplateColumns: "repeat(2, minmax(0, 1fr))" }}>
      {fact(t.actual, `${formatVietnamTime(review.checkInAt)}–${formatVietnamTime(review.checkOutAt)}`, review.actualMinutes === null ? null : t.duration(review.actualMinutes))}
      {fact(t.contract, `${review.scheduleStartTime}–${review.scheduleEndTime}`, review.scheduledMinutes === null ? null : t.duration(review.scheduledMinutes))}
      {fact(t.candidate, t.duration(review.candidateMinutes), null, "#b45309")}
      {fact(t.amount, formatVnd(review.candidateAmount), null, "#b45309")}
    </dl>
    {review.status === "stale" && review.previousDecision ? <p style={{ ...styles.note, textAlign: "center" }}>{t.previous[review.previousDecision]}</p> : null}
    {review.paid ? <p style={styles.note}>{t.paid}</p> : <div style={{ ...styles.columns, gridTemplateRows: "auto" }}>
      <button type="button" style={{ ...button, borderColor: "#86efac", background: "#f0fdf4", color: "#166534" }} disabled={disabled} onClick={() => decide("approved")}>{state.busyId === item.id ? t.working : t.approve}</button>
      <button type="button" style={{ ...button, borderColor: "#fecaca", background: "#fef2f2", color: "#b91c1c" }} disabled={disabled} onClick={() => decide("rejected")}>{state.busyId === item.id ? t.working : t.reject}</button>
    </div>}
  </>);
}
