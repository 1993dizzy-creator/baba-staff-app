"use client";

import type { CSSProperties } from "react";
import { useDirectReviews, type ReviewSource } from "@/components/notifications/AttendanceReviewPanel";
import { directExtraWork, ExtraWorkApprovalResult, ExtraWorkApproveButton, useExtraWorkApproval } from "@/components/payroll/ExtraWorkApproval";
import { ExtraWorkEmployeeList } from "@/components/payroll/ExtraWorkEmployeeList";
import { singleExtraWorkText } from "@/lib/payroll/extra-work-single";
import { notificationCardText } from "@/lib/notifications/card";
import { readCachedUserKey } from "@/lib/notifications/client";
import { extraWorkSubject, readExtraWorkReviews, type ExtraWorkReview, type ExtraWorkReviews } from "@/lib/notifications/extra-work-review";
import type { NotificationItem } from "@/lib/notifications/types";
import { extraWorkReviewText } from "@/lib/text/notifications";
import { extraWorkDialogText } from "@/lib/text/extra-work-review";

type Lang = "ko" | "vi";
const EXTRA_WORK: ReviewSource<ExtraWorkReviews> = {
  subject: extraWorkSubject, read: (_lang, subjects) => readExtraWorkReviews(subjects), text: extraWorkReviewText,
};
export const useExtraWorkReviews = (items: NotificationItem[], tick: number, lang: Lang) => useDirectReviews(EXTRA_WORK, items, tick, lang);

/** `events`: the notification of each record when the employee was opened. A later one about the same record is another event. */
export type ExtraWorkGroup = { key: string; userId: number; month: string; name: string; reviews: ExtraWorkReview[]; events: Map<number, number> };

/**
 * BABA-NOTIFICATION-11-B2: the open extra-work notifications of one payroll month on screen, by employee. Only
 * records of these notifications are offered, never the employee's other extra work. The page owns the window, so a
 * list refresh meanwhile cannot take it away.
 */
export function ExtraWorkReviewPanel({ items, lang, more, fresh, state, onOpen }: {
  items: readonly NotificationItem[]; lang: Lang; /** Older notifications are not loaded yet. */ more: boolean; /** The list itself was read without a failure. */ fresh: boolean;
  state: ReturnType<typeof useExtraWorkReviews>; onOpen: (group: ExtraWorkGroup) => void;
}) {
  const t = extraWorkDialogText[lang];
  const approval = useExtraWorkApproval({ lang, after: ({ attendanceRecordId }, { kind }) => {
    const event = [...groups.values()].flatMap((group) => group.events.get(attendanceRecordId) ?? []);
    state.settle(kind === "saved" ? event : [], kind !== "saved");
  } });
  const read = state.loaded?.userKey === readCachedUserKey() ? state.loaded : null;
  const loaded = read?.reviews ?? null;
  const groups = new Map<string, ExtraWorkGroup>();
  const nothing: NotificationItem[] = [];
  const unread: NotificationItem[] = [];
  const seen = new Set<number>();
  for (const item of items) {
    const subject = extraWorkSubject(item);
    if (subject === null || seen.has(subject) || state.savedIds.has(item.id)) continue;
    seen.add(subject);
    // Not read (failed, or a notification that arrived after the read, also about a record read before): never shown
    // with older values or as "nothing to do".
    if (!read || !loaded || !loaded.asked.has(subject) || !read.items.has(item.id)) { unread.push(item); continue; }
    const review = loaded.reviews.get(subject);
    if (!review || (review.status !== "review_required" && review.status !== "stale")) { nothing.push(item); continue; }
    const key = `${review.userId}:${review.month}`;
    const group: ExtraWorkGroup = groups.get(key) ?? { key, userId: review.userId, month: review.month, name: review.name, reviews: [], events: new Map() };
    group.reviews.push(review);
    group.events.set(subject, item.id);
    groups.set(key, group);
  }
  const locked = state.loading || !fresh || approval.busyId !== null;
  const rows = [...groups.values()].map(({ key, name, month, reviews }) => {
    const stale = reviews.filter((review) => review.status === "stale").length;
    // Older notifications of this month are not loaded yet: this employee may have more than the one shown.
    const work = more ? null : directExtraWork(reviews, month);
    const text = work && singleExtraWorkText(work, lang);
    return { key, name, stale, pending: reviews.length - stale, single: work && text && { lines: [text.when, text.amount],
      approve: <ExtraWorkApproveButton name={name} work={work} lang={lang} busy={approval.busyId === work.attendanceRecordId} disabled={locked}
        onApprove={() => void approval.approve(name, work)} /> } };
  }).sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  // The stored text of these notifications (employee and date) stays readable.
  const lines = (list: NotificationItem[]) => <ul style={styles.lines}>{list.map((item) =>
    <li key={item.id}>{notificationCardText(item, lang).detail}</li>)}</ul>;

  return <div data-extra-work-review style={styles.panel} aria-busy={state.loading}>
    {rows.length > 0 ? <ExtraWorkEmployeeList rows={rows} lang={lang} disabled={state.loading || approval.busyId !== null}
      onOpen={(key) => { const group = groups.get(key); if (group) onOpen(group); }} /> : null}
    <ExtraWorkApprovalResult result={approval.result} />
    {unread.length > 0 ? <>
      <div style={styles.failed}>
        <span role="status" style={styles.note}>{state.loading || !state.loaded ? t.loading : t.loadFailed}</span>
        {state.loaded && !state.loading ? <button type="button" style={styles.retry} onClick={state.reload}>{t.retry}</button> : null}
      </div>
      {lines(unread)}
    </> : null}
    {nothing.length > 0 && !state.loading ? <><p style={styles.note}>{t.nothing}</p>{lines(nothing)}</> : null}
    {more ? <p style={styles.note}>{t.listLoaded}</p> : null}
  </div>;
}

const styles = {
  panel: { flexBasis: "100%", minWidth: 0, display: "grid", gap: 6, padding: "6px 6px 4px 0", borderTop: "1px solid #f1f5f9" },
  note: { margin: 0, fontSize: 12.5, color: "#64748b", lineHeight: 1.4 },
  lines: { margin: 0, paddingLeft: 18, fontSize: 12.5, color: "#374151", lineHeight: 1.45, overflowWrap: "anywhere" },
  failed: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 },
  retry: { flex: "none", minHeight: 36, border: "1px solid #d1d5db", borderRadius: 10, padding: "6px 12px", background: "#fff", color: "#111827", fontSize: 13, fontWeight: 700, cursor: "pointer" },
} satisfies Record<string, CSSProperties>;
