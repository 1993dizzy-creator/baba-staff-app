"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import Link from "next/link";
import { invalidateMonthlyAttendanceSummary } from "@/components/attendance/useMonthlyAttendanceSummary";
import { formatVietnamTime } from "@/lib/common/business-time";
import { readCachedUserKey, refreshNotificationSummary } from "@/lib/notifications/client";
import {
  EARLY_LEAVE_TYPE, REVIEW_STALE_MS, correctMissingCheckout, decideEarlyLeave, readAttendanceReviews, reviewSubject,
  type AttendanceReviews, type ReviewOutcome,
} from "@/lib/notifications/attendance-review";
import { isSafeInternalHref, type NotificationItem } from "@/lib/notifications/types";
import { attendanceReviewText } from "@/lib/text/notifications";

type Lang = "ko" | "vi";
/** `items`: the notifications this read was for. A later one about the same record is not covered by it. */
type Loaded<T> = { userKey: string | null; at: number; reviews: T | null; items: ReadonlySet<number> };
/** 10E: what differs between the direct decisions; the reading and saving rules below are the same for all. */
export type ReviewSource<T> = {
  subject: (item: NotificationItem) => number | null;
  /** One read for all cards on screen; null when it failed. */
  read: (lang: Lang, subjects: number[]) => Promise<T | null>;
  text: Record<Lang, { saved: string; refused: string; unknown: string }>;
};
const ATTENDANCE: ReviewSource<AttendanceReviews> = { subject: reviewSubject, read: (lang) => readAttendanceReviews(lang), text: attendanceReviewText };
type Message = { id: number; text: string; tone: "error" | "done" };

/**
 * BABA-NOTIFICATION-10D: decisions for the given open attendance notifications (10E-UI: the one in the open detail
 * window, so nothing is read before a card is opened). One existing read covers all; it is repeated only for a card not covered yet, after an action, on manual refresh, or on a list refresh
 * when the values are old. The server re-checks everything at the decision, so older values can only be refused.
 */
export const useAttendanceReviews = (items: NotificationItem[], tick: number, lang: Lang) => useDirectReviews(ATTENDANCE, items, tick, lang);

/** `source` must be a module constant. */
export function useDirectReviews<T>(source: ReviewSource<T>, items: NotificationItem[], tick: number, lang: Lang) {
  const [loaded, setLoaded] = useState<Loaded<T> | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [savedIds, setSavedIds] = useState<ReadonlySet<number>>(new Set());
  const busyRef = useRef(false);
  const requestRef = useRef(0);
  const readingRef = useRef(false);
  const coveredRef = useRef<ReadonlySet<string>>(new Set());
  const loadedRef = useRef<Loaded<T> | null>(null);
  const pending = useMemo(() => items.filter((item) => source.subject(item) !== null && !savedIds.has(item.id)), [source, items, savedIds]);
  const key = pending.map((item) => String(item.id)).join(",");
  const keyRef = useRef(key);
  const pendingRef = useRef(pending);
  useEffect(() => { keyRef.current = key; pendingRef.current = pending; }, [key, pending]);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    const userKey = readCachedUserKey();
    const asked = pendingRef.current;
    coveredRef.current = new Set(keyRef.current.split(","));
    readingRef.current = true;
    setLoading(true);
    const reviews = await source.read(lang, asked.flatMap((item) => source.subject(item) ?? []));
    // A later read, another user or a closed screen owns the state now.
    if (request !== requestRef.current) return;
    readingRef.current = false;
    setLoading(false);
    const next = { userKey, at: Date.now(), reviews: readCachedUserKey() === userKey ? reviews : null, items: new Set(asked.map((item) => item.id)) };
    loadedRef.current = next;
    setLoaded(next);
  }, [source, lang]);

  // The answer of a read that is under way is dropped here, so its cards count as not read: React's StrictMode (dev)
  // runs this once and mounts again with the same refs, and without a new read the window would load forever.
  useEffect(() => () => { requestRef.current += 1; readingRef.current = false; coveredRef.current = new Set(); }, []);

  const lastTick = useRef(tick);
  useEffect(() => {
    const ticked = lastTick.current !== tick;
    lastTick.current = tick;
    if (!key || busyRef.current) return;
    const current = loadedRef.current;
    const uncovered = key.split(",").some((id) => !coveredRef.current.has(id));
    const otherUser = current !== null && current.userKey !== readCachedUserKey();
    const old = ticked && !readingRef.current && current !== null && (current.reviews === null || Date.now() - current.at > REVIEW_STALE_MS);
    if (uncovered || otherUser || old) void load();
  }, [key, tick, load]);

  const run = useCallback(async (item: NotificationItem, workDate: string, action: () => Promise<ReviewOutcome>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    requestRef.current += 1; // a read started before the change must not overwrite what follows
    readingRef.current = false;
    setLoading(false);
    setBusyId(item.id);
    setMessage(null);
    const userKey = readCachedUserKey();
    const t = source.text[lang];
    try {
      const outcome = await action();
      if (readCachedUserKey() !== userKey) return;
      if (outcome.kind === "saved") {
        setSavedIds((current) => new Set(current).add(item.id));
        setMessage({ id: item.id, text: t.saved, tone: "done" });
        invalidateMonthlyAttendanceSummary(workDate.slice(0, 7));
      } else {
        setMessage({ id: item.id, text: outcome.kind === "unknown" ? t.unknown : outcome.message ?? t.refused, tone: "error" });
      }
      // The other cards of the day (average, open count) or the current state after a refusal.
      const others = keyRef.current.split(",").some((id) => id !== "" && id !== String(item.id));
      if (outcome.kind !== "saved" || others) await load();
      // The list, the badge and the bell follow the server's own resolution of the notification.
      void refreshNotificationSummary("manual");
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  }, [source, lang, load]);

  const reload = useCallback(() => { if (keyRef.current && !busyRef.current) void load(); }, [load]);
  /** 11-B2: decisions saved in a window of their own. `reread`: some of them were refused or not confirmed. */
  const settle = useCallback((itemIds: readonly number[], reread: boolean) => {
    if (itemIds.length) setSavedIds((current) => new Set([...current, ...itemIds]));
    if (reread) reload();
  }, [reload]);
  return { loaded, loading, busyId, message, savedIds, run, reload, settle };
}

export function AttendanceReviewPanel({ item, lang, state }: {
  item: NotificationItem; lang: Lang; state: ReturnType<typeof useAttendanceReviews>;
}) {
  const styles = reviewStyles;
  const t = attendanceReviewText[lang];
  const subject = reviewSubject(item);
  if (subject === null) return null;
  const message = state.message?.id === item.id
    ? <p role={state.message.tone === "error" ? "alert" : "status"}
        style={{ ...styles.note, color: state.message.tone === "error" ? "#b91c1c" : "#15803d" }}>{state.message.text}</p> : null;
  const wrap = (content: React.ReactNode) => <div data-attendance-review={item.typeCode} style={styles.panel}
    aria-busy={state.busyId === item.id}>{content}{message}</div>;
  if (state.savedIds.has(item.id)) return message ? wrap(null) : null;
  if (!state.loaded) return wrap(<p role="status" style={styles.note}>{t.loading}</p>);
  const reviews = state.loaded.userKey === readCachedUserKey() ? state.loaded.reviews : null;
  if (!reviews) {
    return wrap(<div style={styles.failed}>
      <span style={styles.note}>{state.loading ? t.loading : t.loadFailed}</span>
      <button type="button" style={styles.retry} disabled={state.loading || state.busyId !== null} onClick={state.reload}>{t.retry}</button>
    </div>);
  }
  const disabled = state.busyId !== null || state.loading;
  const buttonStyle = { ...styles.button, opacity: disabled ? 0.6 : 1, cursor: disabled ? "not-allowed" : "pointer" };

  if (item.typeCode === EARLY_LEAVE_TYPE) {
    const record = reviews.early.get(subject);
    if (!record) return wrap(message ? null : <p style={styles.note}>{state.loading ? t.loading : t.nothing}</p>);
    const pending = record.storeOpenCount > 0;
    const decide = (selection: "use_raw" | "use_effective") =>
      void state.run(item, record.work_date, () => decideEarlyLeave(record, selection, lang));
    return wrap(<div style={styles.columns}>
      <div style={styles.column}>
        <span style={styles.label}>{t.staffCheckOut}</span>
        <strong style={styles.value}>{formatVietnamTime(record.actualCheckOutAt)}</strong>
        <button type="button" style={buttonStyle} disabled={disabled} onClick={() => decide("use_raw")}>
          <span>{t.useRaw}</span><span style={styles.minutes}>{t.deduct(record.rawEarlyLeaveMinutes)}</span>
        </button>
      </div>
      <div style={styles.column}>
        <span style={styles.label}>{t.averageCheckOut}</span>
        <strong style={styles.value}>{formatVietnamTime(record.storeAverageCheckOutAt)}
          {pending ? <span data-average-pending style={styles.pending}>{t.averagePending(record.storeOpenCount)}</span>
            : record.storeCheckOutCount === 1 ? <span style={styles.pending}>{t.averageSelf}</span> : null}
        </strong>
        <button type="button" style={buttonStyle} disabled={disabled} onClick={() => decide("use_effective")}>
          <span>{t.useEffective}</span><span style={styles.minutes}>{t.deduct(record.effectiveEarlyLeaveMinutes)}</span>
        </button>
      </div>
    </div>);
  }

  const record = reviews.missing.get(subject);
  if (!record) return wrap(message ? null : <p style={styles.note}>{state.loading ? t.loading : t.nothing}</p>);
  // A record without an employee or a planned time has no automatic correction on the attendance screen either.
  const correctable = record.user !== null && record.auto_close_at !== null;
  const time = formatVietnamTime(record.auto_close_at);
  return wrap(<>
    <dl style={styles.facts}>
      <div style={styles.fact}><dt style={styles.label}>{t.checkIn}</dt><dd style={styles.value}>{formatVietnamTime(record.check_in_at)}</dd></div>
      <div style={styles.fact}><dt style={styles.label}>{t.checkOutRecord}</dt><dd style={{ ...styles.value, color: "#b45309" }}>{t.notRecorded}</dd></div>
      <div style={styles.fact}><dt style={styles.label}>{t.plannedCheckOut}</dt><dd style={styles.value}>{time}</dd></div>
    </dl>
    {correctable ? <button type="button" style={buttonStyle} disabled={disabled} onClick={() => {
      if (window.confirm(t.confirmCheckOut(time))) void state.run(item, record.work_date, () => correctMissingCheckout(record, lang));
    }}>{state.busyId === item.id ? t.working : t.correctCheckOut}</button>
      : <p style={styles.note}>{t.manualOnly}{isSafeInternalHref(item.href)
        ? <> <Link href={item.href} style={{ color: "#1d4ed8", fontWeight: 700 }}>{t.openAttendance}</Link></> : null}</p>}
  </>);
}

export const reviewStyles = {
  panel: { flexBasis: "100%", minWidth: 0, display: "grid", gap: 6, padding: "6px 6px 4px 0", borderTop: "1px solid #f1f5f9" },
  columns: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 8 },
  // Rows line up across both columns also when one label wraps (long Vietnamese, 320px).
  column: { minWidth: 0, display: "grid", gridTemplateRows: "subgrid", gridRow: "span 3", rowGap: 3, justifyItems: "center", textAlign: "center" },
  label: { fontSize: 12, color: "#64748b", lineHeight: 1.3, wordBreak: "keep-all", overflowWrap: "anywhere" },
  value: { margin: 0, fontSize: 15, fontWeight: 750, color: "#111827", lineHeight: 1.3, fontVariantNumeric: "tabular-nums" },
  pending: { display: "block", fontSize: 11, fontWeight: 650, color: "#b45309", wordBreak: "keep-all" },
  button: {
    width: "100%", minHeight: 44, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
    border: "1px solid #cbd5e1", borderRadius: 10, padding: "5px 6px", background: "#f8fafc", color: "#111827",
    fontSize: 13.5, fontWeight: 750, lineHeight: 1.3, wordBreak: "keep-all", overflowWrap: "anywhere",
  },
  minutes: { fontSize: 12, fontWeight: 650, color: "#b91c1c" },
  facts: { margin: 0, display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 6 },
  fact: { minWidth: 0, display: "flex", flexDirection: "column", justifyContent: "space-between", textAlign: "center" },
  note: { margin: 0, fontSize: 12.5, color: "#64748b", lineHeight: 1.4 },
  failed: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 },
  retry: { flex: "none", minHeight: 36, border: "1px solid #d1d5db", borderRadius: 10, padding: "6px 12px", background: "#fff", color: "#111827", fontSize: 13, fontWeight: 700 },
} satisfies Record<string, CSSProperties>;
