"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import LoadingState from "@/components/LoadingState";
import PayrollModal from "@/components/payroll/PayrollModal";
import { invalidateMonthlyAttendanceSummary } from "@/components/attendance/useMonthlyAttendanceSummary";
import { formatVietnamTime } from "@/lib/common/business-time";
import { readCachedUserKey, refreshNotificationSummary } from "@/lib/notifications/client";
import { decideExtraWork, lostDecision, lostVerdict, readExtraWorkReviews, unconfirmedState, type ExtraWorkRequest, type ExtraWorkReview } from "@/lib/notifications/extra-work-review";
import { formatVnd } from "@/lib/payroll/payroll-page-money";
import { extraWorkDialogText } from "@/lib/text/extra-work-review";

type Decision = "approved" | "rejected";
/** `recorded`: no answer, but a read showed the same decision of this account in force. Not a success of the request. */
type OutcomeKind = "saved" | "recorded" | "review" | "failed" | "unknown" | "skipped";
type Outcome = { kind: OutcomeKind; text: string | null };
/** `gone`: the last read no longer has it (corrected attendance or contract). `decided`: the decision in force. */
type Row = { review: ExtraWorkReview; gone: boolean; decided: Decision | null };
export type ExtraWorkDialogResult = { savedIds: number[]; /** A decision was refused or not confirmed, or a record no longer needs one: the caller's list is old. */ unsettled: boolean };

const OUTCOMES: readonly OutcomeKind[] = ["saved", "recorded", "review", "failed", "unknown", "skipped"];
const undecided = (row: Row) => !row.gone && row.decided === null && !row.review.paid;
const toRow = (review: ExtraWorkReview, gone = false): Row => ({ review, gone,
  decided: review.status === "approved" || review.status === "rejected" ? review.status : null });
const byDate = (a: Row, b: Row) => a.review.businessDate.localeCompare(b.review.businessDate) || a.review.checkInAt.localeCompare(b.review.checkInAt)
  || a.review.attendanceRecordId - b.review.attendanceRecordId;

/**
 * BABA-NOTIFICATION-11-B2: one employee's extra work of one payroll month, decided for the selected days (one or more).
 * Every decision goes through the existing checked writer with the values shown here (source hash and active
 * decision), one request at a time. Only "saved" and "changed" let the next one start: after a paid lock, a
 * refusal, a server failure or a lost answer nothing more is sent, and nothing is ever sent again by itself.
 * After a lost answer the record is locked, then only the administrator may choose it again (unconfirmedState).
 * Only a record of this employee and month, among the given ids and returned by the last completed read, is shown
 * and can be sent. The payroll month and the notification list are read again by the caller once, on closing.
 */
export default function ExtraWorkReviewDialog({ lang, name, userId, month, ids, initial = null, request, isCurrent, isOpenEvent, onClose }: {
  lang: "ko" | "vi"; name: string; userId: number; month: string; ids: readonly number[];
  /** Values already read by the caller; otherwise one read when the window opens. */
  initial?: readonly ExtraWorkReview[] | null;
  /** Sends one decision (the payroll page counts its month's writes here). */
  request?: ExtraWorkRequest;
  /** False once the caller shows another month or account: nothing more is sent. */
  isCurrent?: () => boolean;
  /**
   * Notification center: the notification this record was opened from is still open. One that ended (also by the
   * decision made here) takes no further decision in this window; a new one is opened from the list.
   */
  isOpenEvent?: (attendanceRecordId: number) => boolean;
  onClose: (result: ExtraWorkDialogResult) => void;
}) {
  const t = extraWorkDialogText[lang];
  const [asked] = useState(() => [...ids]);
  const mine = useCallback((review: ExtraWorkReview | undefined): review is ExtraWorkReview =>
    review !== undefined && review.userId === userId && review.month === month && asked.includes(review.attendanceRecordId), [asked, month, userId]);
  const [userKey] = useState(readCachedUserKey);
  const [rows, setRows] = useState<Row[] | null>(() => initial ? initial.filter(mine).map((review) => toRow(review)).sort(byDate) : null);
  const [reading, setReading] = useState(initial === null);
  const [readFailed, setReadFailed] = useState(false);
  /** Records decided here from a notification: that notification is done, whatever the record becomes later. */
  const [handled, setHandled] = useState<ReadonlySet<number>>(new Set());
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  /** Rows with their details open: display only, apart from the selection. */
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [confirming, setConfirming] = useState<Decision | null>(null);
  const [outcomes, setOutcomes] = useState<ReadonlyMap<number, Outcome>>(new Map());
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [stopping, setStopping] = useState(false);
  const alive = useRef(true);
  const busy = useRef(false);
  const stop = useRef(false);
  const readSeq = useRef(0);
  const savedIds = useRef(new Set<number>());
  const sent = useRef(false);
  /** Decisions whose answer was lost, until a read tells what became of them. */
  const lost = useRef(new Set<number>());
  const unsettled = useRef(false);
  /** The last read completed. */
  const confirmed = useRef(initial !== null);
  const isCurrentRef = useRef(isCurrent);
  const isOpenEventRef = useRef(isOpenEvent);
  const textRef = useRef(t);
  useEffect(() => { isCurrentRef.current = isCurrent; isOpenEventRef.current = isOpenEvent; textRef.current = t; }, [isCurrent, isOpenEvent, t]);
  const current = useCallback(() => alive.current && readCachedUserKey() === userKey && isCurrentRef.current?.() !== false, [userKey]);

  const load = useCallback(() => {
    const seq = ++readSeq.current;
    confirmed.current = false;
    return readExtraWorkReviews(asked).then((result) => {
      if (seq !== readSeq.current || !current()) return;
      setReading(false);
      if (!result) { setReadFailed(true); return; }
      confirmed.current = true;
      setSelected(new Set());
      setConfirming(null);
      // The caller still counts a record that needs no decision any more: it reads again when the window closes.
      if (asked.some((id) => { const review = result.reviews.get(id); return !mine(review) || !undecided(toRow(review)); })) unsettled.current = true;
      // What became of the decisions without an answer. One that still reads as before stays unknown, however late it is.
      const found = new Map<number, Outcome>();
      for (const id of lost.current) {
        const review = result.reviews.get(id);
        const sent = lostDecision(id);
        if (!sent || !mine(review)) continue;
        const verdict = lostVerdict(sent, review);
        if (verdict === "open") continue;
        lost.current.delete(id);
        found.set(id, verdict === "recorded" ? { kind: "recorded", text: textRef.current.recorded }
          : { kind: "review", text: toRow(review).decided && review.decidedByMe === false ? textRef.current.decidedByOther : textRef.current.lostChanged });
      }
      if (found.size > 0) {
        setOutcomes((previous) => new Map([...previous, ...found]));
        if (isOpenEventRef.current) setHandled((previous) => new Set([...previous, ...[...found].flatMap(([id, { kind }]) => (kind === "recorded" ? [id] : []))]));
      }
      // A row already on screen keeps its place and its last values when the record is no longer this employee's.
      setRows((previous) => {
        const known = new Map((previous ?? []).map((row) => [row.review.attendanceRecordId, row]));
        return asked.flatMap((id) => {
          const review = result.reviews.get(id);
          if (mine(review)) return [toRow(review)];
          const old = known.get(id);
          return old ? [{ ...old, gone: old.decided === null }] : [];
        }).sort(byDate);
      });
    });
  }, [asked, current, mine]);
  const read = async () => { setReading(true); setReadFailed(false); await load(); };

  const readAtOpen = useRef(initial === null);
  useEffect(() => {
    alive.current = true;
    if (readAtOpen.current) void load();
    return () => {
      alive.current = false;
      readSeq.current += 1;
      // The server resolved the notifications of the saved decisions: one read of the badge for the whole window.
      if (sent.current && !busy.current && readCachedUserKey() === userKey) void refreshNotificationSummary("manual");
    };
  }, [load, userKey]);

  async function run(targets: readonly Row[], decision: Decision) {
    if (busy.current || reading || readFailed || !targets.length || !current()) return;
    busy.current = true;
    stop.current = false;
    setStopping(false);
    setConfirming(null);
    setOutcomes(new Map());
    setProgress({ done: 0, total: targets.length });
    const results = new Map<number, Outcome>();
    let ended = false;
    for (const { review } of targets) {
      const id = review.attendanceRecordId;
      const allowed = confirmed.current && mine(review) && isOpenEventRef.current?.(id) !== false;
      if (ended || stop.current || !current() || !allowed) { results.set(id, { kind: "skipped", text: null }); continue; }
      sent.current = true;
      lost.current.delete(id);
      const outcome = await decideExtraWork(review, decision, lang, request);
      if (outcome.kind === "saved") {
        savedIds.current.add(id);
        if (isOpenEvent && alive.current) setHandled((previous) => new Set(previous).add(id));
        results.set(id, { kind: "saved", text: null });
      } else {
        unsettled.current = true;
        if (outcome.kind === "unknown") lost.current.add(id);
        const changed = outcome.kind === "refused" && outcome.changed;
        results.set(id, outcome.kind === "unknown" ? { kind: "unknown", text: t.unknown }
          : { kind: changed ? "review" : "failed", text: outcome.message ?? t.refused });
        ended = !changed;
      }
      if (!alive.current) continue;
      if (outcome.kind === "saved") {
        setRows((previous) => previous?.map((row) => (row.review.attendanceRecordId === id ? { ...row, decided: decision } : row)) ?? null);
        setSelected((previous) => { const next = new Set(previous); next.delete(id); return next; });
      }
      setOutcomes(new Map(results));
      setProgress({ done: results.size, total: targets.length });
    }
    busy.current = false;
    invalidateMonthlyAttendanceSummary(month);
    if (!alive.current) {
      if (readCachedUserKey() === userKey) void refreshNotificationSummary("manual");
      return;
    }
    setOutcomes(results);
    setProgress(null);
    setStopping(false);
    // Values that were refused or not confirmed must be read before anyone can decide again.
    if (current() && [...results.values()].some(({ kind }) => kind === "review" || kind === "failed" || kind === "unknown")) await read();
  }

  const close = () => { if (!busy.current) onClose({ savedIds: [...savedIds.current], unsettled: unsettled.current }); };
  const eventOver = (id: number) => isOpenEvent !== undefined && (handled.has(id) || !isOpenEvent(id));
  const waiting = (row: Row) => undecided(row) && unconfirmedState(row.review) === "locked";
  const again = (row: Row) => undecided(row) && unconfirmedState(row.review) === "free";
  const open = rows?.filter((row) => undecided(row) && !waiting(row) && !eventOver(row.review.attendanceRecordId)) ?? [];
  const unconfirmed = progress ? 0 : rows?.filter(waiting).length ?? 0;
  const reopened = progress ? 0 : open.filter(again).length;
  const chosen = open.filter((row) => selected.has(row.review.attendanceRecordId));
  // Nothing left of the selection (its notifications ended meanwhile): no question to answer.
  const asking = chosen.length > 0 ? confirming : null;
  const locked = progress !== null || reading || readFailed;
  const stale = open.filter((row) => row.review.status === "stale").length;
  const schedule = ({ scheduleStartTime, scheduleEndTime, scheduledMinutes }: ExtraWorkReview) =>
    `${scheduleStartTime}–${scheduleEndTime}${scheduledMinutes === null ? "" : ` (${t.duration(scheduledMinutes)})`}`;
  const schedules = new Set(rows?.map((row) => schedule(row.review)));
  const minutes = chosen.reduce((sum, row) => sum + row.review.candidateMinutes, 0);
  const amount = chosen.reduce((sum, row) => sum + row.review.candidateAmount, 0);
  const totals = `${t.selected(chosen.length)} · ${t.duration(minutes)} · ${formatVnd(amount)}`;
  const missing = rows && !readFailed ? asked.length - rows.length : 0;
  const day = (value: string) => { const [, m, d] = value.split("-"); return lang === "vi" ? `${d}/${m}` : `${m}.${d}`; };
  const tone = (decision: Decision, off: boolean): CSSProperties => ({ ...(decision === "approved" ? styles.approve : styles.reject), opacity: off ? 0.5 : 1, cursor: off ? "not-allowed" : "pointer" });
  const flip = (id: number) => (previous: ReadonlySet<number>) => { const next = new Set(previous); if (!next.delete(id)) next.add(id); return next; };
  const toggle = (id: number) => setSelected(flip(id));
  const expand = (id: number) => setExpanded(flip(id));
  const retry = <button type="button" style={styles.plain} disabled={reading} onClick={() => void read()}>{t.retry}</button>;

  const footer = progress ? <div style={styles.bar}>
    <span role="status" style={styles.totals}>{stopping ? t.stopping : t.progress(progress.done, progress.total)}</span>
    {progress.total > 1 ? <button type="button" style={styles.plain} disabled={stopping} onClick={() => { stop.current = true; setStopping(true); }}>{t.stop}</button> : null}
  </div> : asking ? <div data-extra-work-confirm style={styles.footer}>
    <div role="alert" style={styles.totals}><div>{t.confirm[asking](chosen.length)}</div>
      <div style={styles.muted}>{name} · {month}</div><div>{totals}</div></div>
    <div style={styles.pair}>
      <button type="button" autoFocus style={{ ...styles.big, ...styles.plainTone }} onClick={() => setConfirming(null)}>{t.back}</button>
      <button type="button" style={{ ...styles.big, ...tone(asking, false) }} onClick={() => void run(chosen, asking)}>{t.confirmRun[asking]}</button>
    </div>
  </div> : open.length > 0 ? <div style={styles.footer}>
    <div style={styles.bar}>
      <label style={styles.selectAll}><input type="checkbox" style={styles.checkbox} disabled={locked} checked={chosen.length === open.length}
        ref={(node) => { if (node) node.indeterminate = chosen.length > 0 && chosen.length < open.length; }}
        onChange={() => setSelected(chosen.length === open.length ? new Set() : new Set(open.map((row) => row.review.attendanceRecordId)))} />{t.selectAll}</label>
      <span data-extra-work-totals style={{ ...styles.totals, textAlign: "right" }}>{totals}</span>
    </div>
    <div style={styles.pair}>{(["approved", "rejected"] as const).map((decision) => {
      const off = locked || chosen.length === 0;
      return <button key={decision} type="button" style={{ ...styles.big, ...tone(decision, off) }} disabled={off} onClick={() => setConfirming(decision)}>
        {decision === "approved" ? t.approveSelected : t.rejectSelected}</button>;
    })}</div>
  </div> : <button type="button" style={{ ...styles.big, ...styles.plainTone, width: "100%" }} onClick={close}>{t.close}</button>;

  const counts = OUTCOMES.flatMap((kind) => {
    const count = [...outcomes.values()].filter((outcome) => outcome.kind === kind).length;
    return count ? [{ kind, count }] : [];
  });

  return <PayrollModal title={t.title(name)} closeLabel={t.close} onClose={close} footer={footer}>
    <div data-extra-work-summary style={styles.summary}>
      <div style={styles.facts}>
        <span>{t.month} <strong>{month}</strong></span>
        {rows ? <span>{t.pending} <strong>{t.count(open.length - stale)}</strong></span> : null}
        {stale > 0 ? <span style={{ color: "#b45309" }}>{t.stale} <strong>{t.count(stale)}</strong></span> : null}
      </div>
      {schedules.size > 0 ? <div>{t.contractTime} <strong>{schedules.size === 1 ? [...schedules][0] : t.contractVaries}</strong></div> : null}
    </div>
    {counts.length > 0 && !progress ? <div role="status" data-extra-work-result style={styles.result}>
      <strong>{counts.map(({ kind, count }) => `${t.outcome[kind]} ${count}`).join(" · ")}</strong>
      {outcomes.size > 0 && counts.some(({ kind }) => kind === "skipped") ? <span>{t.skippedNote}</span> : null}
    </div> : null}
    {readFailed ? <div role="alert" style={{ ...styles.result, ...styles.failed }}><span>{rows ? t.readAgain : t.loadFailed}</span>{retry}</div> : null}
    {unconfirmed > 0 && !reading && !readFailed ? <div role="alert" data-extra-work-unconfirmed style={{ ...styles.result, ...styles.failed }}><span>{t.unconfirmed(unconfirmed)}</span>{retry}</div> : null}
    {reopened > 0 && !reading && !readFailed ? <div role="alert" data-extra-work-reopened style={{ ...styles.result, ...styles.failed }}><span>{t.reopened(reopened)}</span></div> : null}
    {reading ? <LoadingState label={t.loading} variant={rows ? "more" : "panel"} /> : null}
    {rows && !reading && !readFailed && open.length === 0 && unconfirmed === 0 && progress === null ? <p style={styles.note}>{rows.some((row) => row.review.paid) ? t.paid : t.allDone}</p> : null}
    {missing > 0 && !reading ? <p style={styles.note}>{t.unread(missing)}</p> : null}
    {rows && rows.length > 0 ? <div style={styles.table}>
      <div aria-hidden="true" style={styles.legend}>{t.legend}</div>
      <ul style={styles.list}>{rows.map((row) => {
        const { review } = row;
        const id = review.attendanceRecordId;
        const outcome = outcomes.get(id);
        const over = undecided(row) && eventOver(id);
        const can = undecided(row) && !over && !waiting(row);
        const off = locked || asking !== null;
        const date = day(review.businessDate);
        const early = review.candidateMinutes > review.afterScheduleMinutes;
        const excluded = review.excludedBeforeOpenMinutes + review.excludedAfterCloseMinutes;
        // Only values of the read already made; opening them asks the server nothing.
        const details = [
          review.beforeScheduleMinutes > 0 && `${early ? t.before : t.beforeExcluded} ${t.duration(review.beforeScheduleMinutes)}`,
          review.afterScheduleMinutes > 0 && `${t.after} ${t.duration(review.afterScheduleMinutes)}`,
          excluded > 0 && `${t.excluded} ${t.duration(excluded)}`,
          schedules.size > 1 && `${t.contractRow} ${schedule(review)}`,
          review.status === "stale" && can && review.previousDecision && t.previous[review.previousDecision],
        ].filter((line): line is string => Boolean(line));
        const shown = expanded.has(id) && details.length > 0;
        // Why this row takes no decision, and what happened to it: always visible, never only in the details.
        const state = can ? (again(row) && !outcome ? t.unconfirmedRow : null) : row.decided ? null : waiting(row) ? (outcome ? null : t.unconfirmedRow) : over ? t.ended : row.gone ? t.gone : t.paid;
        const values = <>
          <span style={styles.left}>
            <span style={styles.line}><strong>{date}</strong><span>{formatVietnamTime(review.checkInAt)}–{formatVietnamTime(review.checkOutAt)}</span>
              {review.status === "stale" && can ? <span style={styles.badge}>{t.stale}</span> : null}
              {row.decided ? <strong style={{ fontSize: 13, color: row.decided === "approved" ? "#166534" : "#991b1b" }}>{t.decided[row.decided]}</strong> : null}</span>
            {review.actualMinutes === null ? null : <span style={styles.muted}>{t.actual} {t.duration(review.actualMinutes)}</span>}
          </span>
          <span style={styles.right}>
            <strong style={styles.extra}>+{t.duration(review.candidateMinutes)}</strong>
            <span><span style={styles.hidden}>{t.expected} </span>{formatVnd(review.candidateAmount)}</span>
          </span>
        </>;
        return <li key={id} data-extra-work-row={id} data-outcome={outcome?.kind} style={styles.row}>
          <div style={styles.top}>
            {can ? <label style={{ ...styles.main, cursor: off ? "default" : "pointer" }}>
              <input type="checkbox" style={styles.checkbox} aria-label={t.select(date)} disabled={off} checked={selected.has(id)} onChange={() => toggle(id)} />{values}</label>
              : <div style={{ ...styles.main, color: "#64748b" }}><span style={styles.checkbox} />{values}</div>}
            {details.length > 0 ? <button type="button" style={styles.more} aria-label={t.details(date)} aria-expanded={shown} aria-controls={`extra-work-detail-${id}`} onClick={() => expand(id)}>
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={shown ? { transform: "rotate(180deg)" } : undefined}><path d="M3.5 6 8 10.5 12.5 6" /></svg>
            </button> : <span style={styles.more} />}
          </div>
          {state ? <div style={styles.state}>{state}</div> : null}
          {outcome && outcome.kind !== "saved" ? <div style={{ ...styles.state, color: outcome.kind === "skipped" || outcome.kind === "recorded" ? "#475569" : "#b91c1c" }}>{t.outcome[outcome.kind]}{outcome.text ? ` · ${outcome.text}` : ""}</div> : null}
          {shown ? <div id={`extra-work-detail-${id}`} data-extra-work-detail style={styles.detail}>{details.map((line) => <span key={line}>{line}</span>)}</div> : null}
        </li>;
      })}</ul>
    </div> : null}
  </PayrollModal>;
}

const styles = {
  summary: { display: "grid", gap: 2, fontSize: 13, color: "#475569", lineHeight: 1.45, fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" },
  facts: { display: "flex", flexWrap: "wrap", columnGap: 12 },
  muted: { fontSize: 12, fontWeight: 500, color: "#64748b", lineHeight: 1.35 },
  result: { display: "grid", gap: 4, padding: "8px 10px", border: "1px solid #cbd5e1", borderRadius: 10, background: "#f8fafc", color: "#111827", fontSize: 13, lineHeight: 1.4 },
  failed: { gridTemplateColumns: "minmax(0, 1fr) auto", alignItems: "center", borderColor: "#fecaca", background: "#fef2f2", color: "#b91c1c" },
  note: { margin: 0, fontSize: 13, color: "#64748b", lineHeight: 1.4 },
  table: { minWidth: 0 },
  legend: { paddingRight: 36, paddingBottom: 4, fontSize: 11, color: "#64748b", lineHeight: 1.35, textAlign: "right" },
  list: { listStyle: "none", margin: 0, padding: 0, minWidth: 0, borderBottom: "1px solid #e5e7eb" },
  row: { minWidth: 0, padding: "4px 0", borderTop: "1px solid #e5e7eb", overflowWrap: "anywhere" },
  top: { display: "flex", alignItems: "center", minWidth: 0 },
  main: { flex: 1, minWidth: 0, minHeight: 44, display: "flex", alignItems: "center", gap: 10, fontVariantNumeric: "tabular-nums" },
  checkbox: { flex: "none", width: 20, height: 20, margin: 0, accentColor: "#111827" },
  left: { flex: 1, minWidth: 0, display: "grid", gap: 1, fontSize: 14, lineHeight: 1.35 },
  line: { display: "flex", flexWrap: "wrap", alignItems: "center", columnGap: 7 },
  right: { position: "relative", flex: "none", maxWidth: "45%", display: "grid", gap: 1, fontSize: 14, lineHeight: 1.35, textAlign: "right" },
  extra: { color: "#1d4ed8" },
  hidden: { position: "absolute", width: 1, height: 1, overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" },
  badge: { padding: "1px 6px", border: "1px solid #fed7aa", borderRadius: 999, background: "#fff7ed", color: "#9a3412", fontSize: 11, fontWeight: 700, whiteSpace: "nowrap" },
  more: { flex: "none", width: 36, height: 44, padding: 0, display: "grid", placeItems: "center", border: 0, background: "none", color: "#64748b", cursor: "pointer" },
  state: { padding: "0 0 4px 30px", fontSize: 12, fontWeight: 700, color: "#64748b", lineHeight: 1.4 },
  detail: { margin: "0 0 4px 30px", padding: "6px 10px", display: "grid", gap: 2, borderRadius: 8, background: "#f8fafc", fontSize: 12, color: "#475569", lineHeight: 1.4 },
  footer: { display: "grid", gap: 8 },
  bar: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 },
  selectAll: { flex: "none", minHeight: 32, display: "flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 700 },
  totals: { minWidth: 0, fontSize: 13, fontWeight: 700, lineHeight: 1.4, fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" },
  pair: { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 },
  big: { minWidth: 0, minHeight: 44, padding: "6px 8px", borderRadius: 10, fontSize: 14, fontWeight: 750, lineHeight: 1.3 },
  approve: { border: "1px solid #86efac", background: "#f0fdf4", color: "#166534" },
  reject: { border: "1px solid #fecaca", background: "#fef2f2", color: "#b91c1c" },
  plainTone: { border: "1px solid #d1d5db", background: "#fff", color: "#111827", cursor: "pointer" },
  plain: { flex: "none", minHeight: 36, padding: "6px 12px", border: "1px solid #d1d5db", borderRadius: 8, background: "#fff", color: "#111827", fontSize: 13, fontWeight: 700, cursor: "pointer" },
} satisfies Record<string, CSSProperties>;
