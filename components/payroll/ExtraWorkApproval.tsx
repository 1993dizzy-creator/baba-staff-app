"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { invalidateMonthlyAttendanceSummary } from "@/components/attendance/useMonthlyAttendanceSummary";
import { readCachedUserKey, refreshNotificationSummary } from "@/lib/notifications/client";
import { decideExtraWork, unconfirmedState, type ExtraWorkOutcome, type ExtraWorkRequest } from "@/lib/notifications/extra-work-review";
import { singleExtraWork, singleExtraWorkText, type SingleExtraWork } from "@/lib/payroll/extra-work-single";
import { extraWorkDialogText } from "@/lib/text/extra-work-review";

type Lang = "ko" | "vi";
type Result = { id: number; month: string; tone: "done" | "error"; text: string };
type Decision = "approved" | "rejected";
/** Decisions on their way in this tab, by account and record, also after the screen that sent them was left. */
const sending = new Set<string>();

/** The one extra work that may be approved from its row; one whose last answer was lost goes through the window. */
export function directExtraWork(rows: Parameters<typeof singleExtraWork>[0], month: string): SingleExtraWork | null {
  const work = singleExtraWork(rows, month);
  return work && unconfirmedState({ ...work, status: "review_required", decidedByMe: null }) === null ? work : null;
}

/**
 * BABA-NOTIFICATION-11-B3-C-PAYROLL-UX: approves one extra work from its row, through the same checked writer as the window
 * (source hash and active decision). One request at a time, never sent again by itself. Only a confirmed answer is
 * shown as saved. `ready`: asked again at the click itself, on what the caller knows by then (month, notification, a
 * list read without a gap): otherwise nothing is sent. `after`: the caller reads its own list again; the row stays busy
 * until then. Every list on a screen shares one of these, so only one approval runs at a time. `decision`: UI-QA, the
 * notification center also refuses the undecided request there; an approval that was given is never undone by it.
 */
export function useExtraWorkApproval({ lang, request, isCurrent }: {
  lang: Lang; request?: ExtraWorkRequest; /** False once the caller shows another month or account. */ isCurrent?: () => boolean;
}) {
  const [busyId, setBusyId] = useState<number | null>(null);
  const [busyDecision, setBusyDecision] = useState<Decision>("approved");
  const [result, setResult] = useState<Result | null>(null);
  const busy = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  async function approve(name: string, work: SingleExtraWork, { userKey, ready, after, decision = "approved" }: {
    /** The account that the values were read for. */ userKey: string | null; ready: () => boolean;
    after: (outcome: ExtraWorkOutcome) => Promise<unknown> | void; decision?: Decision;
  }) {
    if (busy.current || readCachedUserKey() !== userKey || isCurrent?.() === false) return;
    const id = work.attendanceRecordId;
    const { month } = work;
    const key = `${userKey}:${id}`;
    const { when, amount } = singleExtraWorkText(work, lang);
    const t = extraWorkDialogText[lang];
    if (sending.has(key) || !ready() || !directExtraWork([work], month)) {
      setResult({ id, month, tone: "error", text: `${name} · ${when} · ${amount} · ${t.readAgain}` });
      return;
    }
    busy.current = true;
    sending.add(key);
    setBusyId(id);
    setBusyDecision(decision);
    setResult(null);
    try {
      const outcome = await decideExtraWork(work, decision, lang, request);
      sending.delete(key);
      invalidateMonthlyAttendanceSummary(work.month);
      // The server resolves the notification itself; the badge and the list only read that.
      if (readCachedUserKey() !== userKey) return;
      void refreshNotificationSummary("manual");
      if (!alive.current || isCurrent?.() === false) return;
      const text = outcome.kind === "saved" ? t[decision] : outcome.kind === "unknown" ? t.unknown : outcome.message ?? t.refused;
      setResult({ id, month, tone: outcome.kind === "saved" ? "done" : "error", text: `${name} · ${when} · ${amount} · ${text}` });
      await after(outcome);
    } finally {
      busy.current = false;
      sending.delete(key);
      if (alive.current) setBusyId(null);
    }
  }
  const clear = useCallback(() => setResult(null), []);
  return { busyId, busyDecision, result, approve, clear };
}

/** Beside the row that opens the window, never inside it: a target of its own. */
export function ExtraWorkApproveButton({ name, work, lang, busy, disabled, onApprove }: {
  name: string; work: SingleExtraWork; lang: Lang; busy: boolean; disabled: boolean; onApprove: () => void;
}) {
  const t = extraWorkDialogText[lang];
  const { when, amount } = singleExtraWorkText(work, lang);
  return <button type="button" data-extra-work-approve={work.attendanceRecordId} style={{ ...styles.approve, ...(disabled ? styles.off : null) }} disabled={disabled} aria-busy={busy}
    aria-label={`${busy ? t.working : t.approve} · ${name} · ${when} · ${amount}`} onClick={onApprove}>{busy ? t.working : t.approve}</button>;
}

/** UI-QA: approve and refuse of one row in the notification center: slim to look at, 44 px to touch. */
export function ExtraWorkDecisionButtons({ name, work, lang, busy, disabled, onDecide }: {
  name: string; work: SingleExtraWork; lang: Lang; /** The decision on its way. */ busy: Decision | null; disabled: boolean; onDecide: (decision: Decision) => void;
}) {
  const t = extraWorkDialogText[lang];
  const { when, amount } = singleExtraWorkText(work, lang);
  return <span style={styles.pair}>{(["approved", "rejected"] as const).map((decision) => {
    const text = busy === decision ? t.working : decision === "approved" ? t.approve : t.reject;
    return <button key={decision} type="button" {...{ [decision === "approved" ? "data-extra-work-approve" : "data-extra-work-reject"]: work.attendanceRecordId }} disabled={disabled} aria-busy={busy === decision} aria-label={`${text} · ${name} · ${when} · ${amount}`}
      style={{ ...slimButtonStyles.target, ...(disabled ? styles.off : null) }} onClick={() => onDecide(decision)}>
      <span style={{ ...slimButtonStyles.face, ...(decision === "approved" ? styles.primary : styles.refuse) }}>{text}</span></button>;
  })}</span>;
}

export function ExtraWorkApprovalResult({ result }: { result: Result | null }) {
  return result ? <p role={result.tone === "error" ? "alert" : "status"} data-extra-work-approval={result.tone}
    style={{ ...styles.result, color: result.tone === "error" ? "#b91c1c" : "#15803d" }}>{result.text}</p> : null;
}

/** A button of 30 px in a touch target of 44 px, which does not make its row higher. */
export const slimButtonStyles = {
  target: { flex: "none", minWidth: 44, minHeight: 44, margin: "-7px 0", display: "inline-flex", alignItems: "center", justifyContent: "center", border: 0, padding: 0, background: "transparent", cursor: "pointer" },
  face: { minWidth: 44, minHeight: 30, boxSizing: "border-box", display: "inline-flex", alignItems: "center", justifyContent: "center", border: "1px solid #d1d5db", borderRadius: 8, padding: "2px 8px",
    background: "#fff", color: "#111827", fontSize: 12.5, fontWeight: 700, whiteSpace: "nowrap" },
} satisfies Record<string, CSSProperties>;
const styles = {
  pair: { flex: "none", display: "inline-flex", gap: 6 },
  primary: { border: "1px solid #15803d", background: "#15803d", color: "#fff" },
  refuse: { border: "1px solid #dc2626", background: "#dc2626", color: "#fff" },
  approve: { flex: "none", minWidth: 60, minHeight: 44, border: "1px solid #15803d", borderRadius: 10, padding: "6px 12px", background: "#15803d", color: "#fff", fontSize: 13, fontWeight: 700, cursor: "pointer" },
  off: { opacity: 0.55, cursor: "default" },
  result: { margin: 0, fontSize: 12.5, fontWeight: 700, lineHeight: 1.45, overflowWrap: "anywhere" },
} satisfies Record<string, CSSProperties>;
