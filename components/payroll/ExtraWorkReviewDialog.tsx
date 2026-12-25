"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import LoadingState from "@/components/LoadingState";
import PayrollModal from "@/components/payroll/PayrollModal";
import { invalidateMonthlyAttendanceSummary } from "@/components/attendance/useMonthlyAttendanceSummary";
import { formatVietnamTime } from "@/lib/common/business-time";
import { readCachedUserKey, refreshNotificationSummary } from "@/lib/notifications/client";
import { decideExtraWork, readExtraWorkReviews, type ExtraWorkRequest, type ExtraWorkReview } from "@/lib/notifications/extra-work-review";
import { formatVnd } from "@/lib/payroll/payroll-page-money";
import { extraWorkDialogText } from "@/lib/text/extra-work-review";

type Decision = "approved" | "rejected";
type OutcomeKind = "saved" | "review" | "failed" | "unknown" | "skipped";
type Outcome = { kind: OutcomeKind; text: string | null };
/** `gone`: the last read no longer has it (corrected attendance or contract). `decided`: the decision in force. */
type Row = { review: ExtraWorkReview; gone: boolean; decided: Decision | null };
export type ExtraWorkDialogResult = { savedIds: number[]; /** A decision was refused or not confirmed, or a record no longer needs one: the caller's list is old. */ unsettled: boolean };

const OUTCOMES: readonly OutcomeKind[] = ["saved", "review", "failed", "unknown", "skipped"];
const undecided = (row: Row) => !row.gone && row.decided === null && !row.review.paid;
const toRow = (review: ExtraWorkReview, gone = false): Row => ({ review, gone,
  decided: review.status === "approved" || review.status === "rejected" ? review.status : null });
const byDate = (a: Row, b: Row) => a.review.businessDate.localeCompare(b.review.businessDate) || a.review.checkInAt.localeCompare(b.review.checkInAt)
  || a.review.attendanceRecordId - b.review.attendanceRecordId;

/**
 * BABA-NOTIFICATION-11-B2: one employee's extra work of one payroll month, decided one by one or for a selection.
 * Every decision goes through the existing checked writer with the values shown here (source hash and active
 * decision), one request at a time. Only "saved" and "changed" let the next one start: after a paid lock, a
 * refusal, a server failure or a lost answer nothing more is sent, and nothing is ever sent again by itself.
 * The payroll month and the notification list are read again by the caller once, when the window closes.
 */
export default function ExtraWorkReviewDialog({ lang, name, month, ids, initial = null, request, isCurrent, onClose }: {
  lang: "ko" | "vi"; name: string; month: string; ids: readonly number[];
  /** Values already read by the caller; otherwise one read when the window opens. */
  initial?: readonly ExtraWorkReview[] | null;
  /** Sends one decision (the payroll page counts its month's writes here). */
  request?: ExtraWorkRequest;
  /** False once the caller shows another month or account: nothing more is sent. */
  isCurrent?: () => boolean;
  onClose: (result: ExtraWorkDialogResult) => void;
}) {
  const t = extraWorkDialogText[lang];
  const [asked] = useState(() => [...ids]);
  const [userKey] = useState(readCachedUserKey);
  const [rows, setRows] = useState<Row[] | null>(() => initial ? initial.map((review) => toRow(review)).sort(byDate) : null);
  const [reading, setReading] = useState(initial === null);
  const [readFailed, setReadFailed] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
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
  const unsettled = useRef(false);
  const isCurrentRef = useRef(isCurrent);
  useEffect(() => { isCurrentRef.current = isCurrent; }, [isCurrent]);
  const current = useCallback(() => alive.current && readCachedUserKey() === userKey && isCurrentRef.current?.() !== false, [userKey]);

  const load = useCallback(() => {
    const seq = ++readSeq.current;
    return readExtraWorkReviews(asked).then((result) => {
      if (seq !== readSeq.current || !current()) return;
      setReading(false);
      if (!result) { setReadFailed(true); return; }
      setSelected(new Set());
      setConfirming(null);
      // The caller still counts a record that needs no decision any more: it reads again when the window closes.
      if (asked.some((id) => { const review = result.reviews.get(id); return !review || !undecided(toRow(review)); })) unsettled.current = true;
      // A row already on screen keeps its place and its last values when the server no longer returns it.
      setRows((previous) => {
        const known = new Map((previous ?? []).map((row) => [row.review.attendanceRecordId, row]));
        return asked.flatMap((id) => {
          const review = result.reviews.get(id);
          if (review && review.month === month) return [toRow(review)];
          const old = known.get(id);
          return old ? [{ ...old, gone: old.decided === null }] : [];
        }).sort(byDate);
      });
    });
  }, [asked, current, month]);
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
      if (ended || stop.current || !current()) { results.set(id, { kind: "skipped", text: null }); continue; }
      sent.current = true;
      const outcome = await decideExtraWork(review, decision, lang, request);
      if (outcome.kind === "saved") {
        savedIds.current.add(id);
        results.set(id, { kind: "saved", text: null });
      } else {
        unsettled.current = true;
        const changed = outcome.kind === "refused" && outcome.code === "PAYROLL_EXTRA_WORK_STALE";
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
  const open = useMemo(() => rows?.filter(undecided) ?? [], [rows]);
  const chosen = open.filter((row) => selected.has(row.review.attendanceRecordId));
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
  const toggle = (id: number) => setSelected((previous) => { const next = new Set(previous); if (!next.delete(id)) next.add(id); return next; });
  const retry = <button type="button" style={styles.plain} disabled={reading} onClick={() => void read()}>{t.retry}</button>;

  const footer = progress ? <div style={styles.bar}>
    <span role="status" style={styles.totals}>{stopping ? t.stopping : t.progress(progress.done, progress.total)}</span>
    {progress.total > 1 ? <button type="button" style={styles.plain} disabled={stopping} onClick={() => { stop.current = true; setStopping(true); }}>{t.stop}</button> : null}
  </div> : confirming ? <div data-extra-work-confirm style={styles.footer}>
    <div role="alert" style={styles.totals}><div>{t.confirm[confirming](chosen.length)}</div>
      <div style={styles.muted}>{name} · {month}</div><div>{totals}</div></div>
    <div style={styles.pair}>
      <button type="button" autoFocus style={{ ...styles.big, ...styles.plainTone }} onClick={() => setConfirming(null)}>{t.back}</button>
      <button type="button" style={{ ...styles.big, ...tone(confirming, false) }} onClick={() => void run(chosen, confirming)}>{t.confirmRun[confirming]}</button>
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
    <dl data-extra-work-summary style={styles.summary}>
      <div style={styles.fact}><dt style={styles.muted}>{t.month}</dt><dd style={styles.value}>{month}</dd></div>
      {schedules.size > 0 ? <div style={styles.fact}><dt style={styles.muted}>{t.contractTime}</dt><dd style={styles.value}>{schedules.size === 1 ? [...schedules][0] : t.contractVaries}</dd></div> : null}
      {rows ? <div style={styles.fact}><dt style={styles.muted}>{t.pending}</dt><dd style={styles.value}>{t.count(open.length - stale)}</dd></div> : null}
      {stale > 0 ? <div style={styles.fact}><dt style={styles.muted}>{t.stale}</dt><dd style={{ ...styles.value, color: "#b45309" }}>{t.count(stale)}</dd></div> : null}
    </dl>
    {counts.length > 0 && !progress ? <div role="status" data-extra-work-result style={styles.result}>
      <strong>{counts.map(({ kind, count }) => `${t.outcome[kind]} ${count}`).join(" · ")}</strong>
      {outcomes.size > 0 && counts.some(({ kind }) => kind === "skipped") ? <span>{t.skippedNote}</span> : null}
    </div> : null}
    {readFailed ? <div role="alert" style={{ ...styles.result, ...styles.failed }}><span>{rows ? t.readAgain : t.loadFailed}</span>{retry}</div> : null}
    {reading ? <LoadingState label={t.loading} variant={rows ? "more" : "panel"} /> : null}
    {rows && !reading && !readFailed && open.length === 0 && progress === null ? <p style={styles.note}>{rows.some((row) => row.review.paid) ? t.paid : t.allDone}</p> : null}
    {missing > 0 && !reading ? <p style={styles.note}>{t.unread(missing)}</p> : null}
    {rows && rows.length > 0 ? <ul style={styles.list}>{rows.map((row) => {
      const { review } = row;
      const id = review.attendanceRecordId;
      const outcome = outcomes.get(id);
      const can = undecided(row);
      const off = locked || confirming !== null;
      const date = day(review.businessDate);
      const early = review.candidateMinutes > review.afterScheduleMinutes;
      const excluded = review.excludedBeforeOpenMinutes + review.excludedAfterCloseMinutes;
      const basis = [
        review.beforeScheduleMinutes > 0 && `${early ? t.before : t.beforeExcluded} ${t.duration(review.beforeScheduleMinutes)}`,
        review.afterScheduleMinutes > 0 && `${t.after} ${t.duration(review.afterScheduleMinutes)}`,
        excluded > 0 && `${t.excluded} ${t.duration(excluded)}`,
      ].filter(Boolean).join(" · ");
      return <li key={id} data-extra-work-row={id} data-outcome={outcome?.kind} style={{ ...styles.row, ...(can ? null : styles.rowDone) }}>
        <div style={styles.top}>
          {can ? <label style={styles.check}><input type="checkbox" style={styles.checkbox} aria-label={t.select(date)} disabled={off} checked={selected.has(id)} onChange={() => toggle(id)} /></label> : null}
          <div style={styles.left}>
            <span><strong>{date}</strong>{review.status === "stale" && can ? <span style={styles.badge}>{t.stale}</span> : null}</span>
            <span style={styles.time}>{formatVietnamTime(review.checkInAt)}–{formatVietnamTime(review.checkOutAt)}</span>
            {review.actualMinutes === null ? null : <span style={styles.muted}>{t.actual} {t.duration(review.actualMinutes)}</span>}
          </div>
          <div style={styles.right}>
            <strong style={styles.extra}>+{t.duration(review.candidateMinutes)}</strong>
            <span style={styles.muted}>{t.expected}</span>
            <strong style={styles.time}>{formatVnd(review.candidateAmount)}</strong>
          </div>
        </div>
        <div style={styles.bottom}>
          <div style={styles.basis}>
            {schedules.size > 1 ? <span data-extra-work-contract>{t.contractRow} {schedule(review)}</span> : null}
            {basis ? <span>{basis}</span> : null}
            {review.status === "stale" && can && review.previousDecision ? <span>{t.previous[review.previousDecision]}</span> : null}
            {outcome && outcome.kind !== "saved" ? <span style={{ color: outcome.kind === "skipped" ? "#475569" : "#b91c1c", fontWeight: 700 }}>{t.outcome[outcome.kind]}{outcome.text ? ` · ${outcome.text}` : ""}</span> : null}
          </div>
          {can ? <div style={styles.actions}>{(["approved", "rejected"] as const).map((decision) => {
            const label = decision === "approved" ? t.approve : t.reject;
            return <button key={decision} type="button" aria-label={`${date} ${label}`} style={{ ...styles.small, ...tone(decision, off) }} disabled={off} onClick={() => void run([row], decision)}>{label}</button>;
          })}</div> : <strong style={{ ...styles.state, color: row.decided === "approved" ? "#166534" : row.decided === "rejected" ? "#991b1b" : "#64748b" }}>
            {row.decided ? t.decided[row.decided] : row.gone ? t.gone : t.paid}</strong>}
        </div>
      </li>;
    })}</ul> : null}
  </PayrollModal>;
}

const styles = {
  summary: { margin: 0, display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "6px 12px" },
  fact: { minWidth: 0 },
  muted: { fontSize: 12, fontWeight: 500, color: "#64748b", lineHeight: 1.35 },
  value: { margin: 0, fontSize: 14, fontWeight: 700, color: "#111827", lineHeight: 1.35, fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" },
  result: { display: "grid", gap: 4, padding: "8px 10px", border: "1px solid #cbd5e1", borderRadius: 10, background: "#f8fafc", color: "#111827", fontSize: 13, lineHeight: 1.4 },
  failed: { gridTemplateColumns: "minmax(0, 1fr) auto", alignItems: "center", borderColor: "#fecaca", background: "#fef2f2", color: "#b91c1c" },
  note: { margin: 0, fontSize: 13, color: "#64748b", lineHeight: 1.4 },
  list: { listStyle: "none", margin: 0, padding: 0, minWidth: 0, display: "grid", gap: 6 },
  row: { minWidth: 0, display: "grid", gap: 5, padding: "8px 10px", border: "1px solid #e2e8f0", borderRadius: 10, background: "#fff", overflowWrap: "anywhere" },
  rowDone: { background: "#f8fafc" },
  top: { display: "flex", alignItems: "flex-start", gap: 6, minWidth: 0 },
  check: { flex: "none", display: "grid", placeItems: "center", width: 32, height: 40, marginLeft: -6, cursor: "pointer" },
  checkbox: { width: 20, height: 20, margin: 0, accentColor: "#111827" },
  left: { flex: 1, minWidth: 0, display: "grid", gap: 1, fontSize: 14, lineHeight: 1.35 },
  right: { flex: "none", maxWidth: "48%", display: "grid", gap: 1, fontSize: 14, lineHeight: 1.35, textAlign: "right" },
  time: { fontVariantNumeric: "tabular-nums" },
  extra: { color: "#1d4ed8", fontVariantNumeric: "tabular-nums" },
  badge: { marginLeft: 6, padding: "1px 6px", border: "1px solid #fed7aa", borderRadius: 999, background: "#fff7ed", color: "#9a3412", fontSize: 11, fontWeight: 700, whiteSpace: "nowrap" },
  bottom: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: 8, minWidth: 0 },
  basis: { flex: "1 1 120px", minWidth: 0, display: "grid", gap: 1, fontSize: 12, color: "#64748b", lineHeight: 1.35 },
  actions: { flex: "none", display: "flex", gap: 6 },
  small: { minHeight: 36, padding: "4px 12px", borderRadius: 8, fontSize: 13, fontWeight: 750 },
  state: { flex: "0 1 auto", minWidth: 0, fontSize: 13, textAlign: "right" },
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
