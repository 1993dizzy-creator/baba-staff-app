"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { AttendanceReviewPanel, useAttendanceReviews } from "@/components/notifications/AttendanceReviewPanel";
import { formatVietnamTime } from "@/lib/common/business-time";
import { reviewSubject } from "@/lib/notifications/attendance-review";
import { notificationCardText, notificationDetailView } from "@/lib/notifications/card";
import { confirmNotification, readCachedUserKey, refreshNotificationSummary } from "@/lib/notifications/client";
import type { NotificationItem } from "@/lib/notifications/types";
import { notificationDetailText } from "@/lib/text/notifications";

type Lang = "ko" | "vi";
type Props = {
  item: NotificationItem; lang: Lang; tick: number;
  /** The user who opened the window; nothing is sent for anyone else. */
  userKey: string | null;
  onClose: () => void;
  onConfirmed: (id: number, check: NotificationItem["check"]) => void;
};

/**
 * BABA-NOTIFICATION-10E-UI: one notification in the center. Attendance: the existing decision or correction, which
 * alone resolves it. Ledger review and POS shortage: read only, with an explicit administrator confirmation.
 * Opening, closing, Escape and "keep" never send anything.
 */
export function NotificationDetailDialog(props: Props) {
  return reviewSubject(props.item) !== null ? <AttendanceDetail {...props} /> : <ReadOnlyDetail {...props} />;
}

function AttendanceDetail({ item, lang, tick, onClose }: Props) {
  const items = useMemo(() => [item], [item]);
  const state = useAttendanceReviews(items, tick, lang);
  const card = notificationCardText(item, lang);
  return <Dialog title={card.label} closeLabel={notificationDetailText[lang].close} busy={state.busyId !== null} onClose={onClose}>
    <p style={styles.subject}>{card.detail}</p>
    <AttendanceReviewPanel item={item} lang={lang} state={state} />
  </Dialog>;
}

function ReadOnlyDetail({ item, lang, userKey, onClose, onConfirmed }: Props) {
  const t = notificationDetailText[lang];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  const view = notificationDetailView(item, lang);
  const open = item.status === "open";
  const version = open ? item.checkVersion : null;

  async function complete() {
    if (busyRef.current || !version || readCachedUserKey() !== userKey) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    const outcome = await confirmNotification({ id: item.id, typeCode: item.typeCode, version });
    busyRef.current = false;
    if (readCachedUserKey() !== userKey) return;
    setBusy(false);
    if (outcome.kind === "saved") { onConfirmed(item.id, outcome.check); return; }
    setError(t[outcome.kind]);
    // Show what is true now: the changed text, another administrator's confirmation, or an answer that was lost.
    void refreshNotificationSummary("manual");
  }

  const time = (value: string) => dateTime(value, lang);
  return <Dialog title={notificationCardText(item, lang).label} closeLabel={t.close} busy={busy} onClose={onClose} footer={open
    ? <div style={styles.actions}>
      <button type="button" style={styles.button} disabled={busy} onClick={onClose}>{version || item.detail === undefined ? t.keep : t.close}</button>
      {version ? <button type="button" style={{ ...styles.button, ...styles.primary, opacity: busy ? 0.6 : 1 }} disabled={busy} onClick={() => void complete()}>{busy ? t.working : t.complete}</button> : null}
    </div> : null}>
    {view.rows.length ? <dl style={styles.rows}>{view.rows.map((row) => <div key={row.key} style={styles.row}>
      <dt style={styles.label}>{t.rows[row.key]}</dt>
      <dd data-detail-row={row.key} style={{ ...styles.value, ...(row.red ? styles.red : null) }}>{row.value}</dd>
    </div>)}</dl> : null}
    {view.items.length ? <section>
      <h3 style={styles.label}>{t.shortItems}</h3>
      <ul style={styles.items}>{view.items.map((entry, index) => {
        const [before, quantity, after] = t.shortage(entry.quantity);
        return <li key={index} data-short-item style={styles.row}><span style={styles.name}>{entry.name}</span>
          <span style={styles.value}>{before}<strong style={styles.red}>{quantity}</strong>{after}</span></li>;
      })}</ul>
    </section> : null}
    {view.more ? <p style={styles.note}>{t.more(view.more)}</p> : null}
    {view.text ? <p style={{ ...styles.note, whiteSpace: "pre-line" }}>{view.text}</p> : null}
    {item.check ? <p style={styles.note}>{t.checked(item.check.by, time(item.check.at))}</p> : null}
    {item.resolvedAt ? <p style={styles.note}>{t.resolvedAt(time(item.resolvedAt))}</p> : null}
    {version ? <p style={styles.note}>{t.note[item.typeCode]}</p> : open && item.detail === undefined ? <p style={styles.note}>{t.notReady}</p> : null}
    {error ? <p role="alert" style={{ ...styles.note, color: "#b91c1c", fontWeight: 700 }}>{error}</p> : null}
  </Dialog>;
}

function dateTime(value: string, lang: Lang) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "-";
  const day = new Intl.DateTimeFormat(lang === "vi" ? "en-GB" : "sv-SE", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  return `${day} ${formatVietnamTime(value)}`;
}

function Dialog({ title, closeLabel, busy, onClose, footer, children }: {
  title: string; closeLabel: string; busy: boolean; onClose: () => void; footer?: ReactNode; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = ref.current;
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    element?.showModal();
    document.body.style.overflow = "hidden";
    return () => { element?.close(); document.body.style.overflow = overflow; previous?.focus(); };
  }, []);
  const close = () => { if (!busy) onClose(); };
  return <dialog ref={ref} data-notification-detail-dialog aria-labelledby={titleId} style={styles.overlay}
    onCancel={(event) => { event.preventDefault(); close(); }}
    // A browser may close it itself on a repeated Escape; the state follows.
    onClose={(event) => { if (!event.currentTarget.open) onClose(); }}
    onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div style={styles.sheet}>
      <header style={styles.header}>
        <h2 id={titleId} style={styles.title}>{title}</h2>
        <button type="button" aria-label={closeLabel} disabled={busy} style={styles.close} onClick={close}>×</button>
      </header>
      <div style={styles.body}>{children}</div>
      {footer}
    </div>
  </dialog>;
}

const styles = {
  overlay: {
    position: "fixed", inset: 0, width: "100%", maxWidth: "none", height: "100dvh", maxHeight: "none", margin: 0, border: 0, boxSizing: "border-box",
    display: "flex", alignItems: "center", justifyContent: "center", padding: "max(12px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom))",
    background: "rgba(15, 23, 42, 0.5)", overscrollBehavior: "contain",
  },
  sheet: {
    width: "100%", maxWidth: 440, maxHeight: "100%", minWidth: 0, boxSizing: "border-box", display: "flex", flexDirection: "column",
    borderRadius: 16, background: "#fff", color: "#111827", overflow: "hidden", overflowWrap: "anywhere",
  },
  header: { flex: "none", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "8px 8px 8px 16px", borderBottom: "1px solid #e5e7eb" },
  title: { margin: 0, fontSize: 16, fontWeight: 800, lineHeight: 1.3 },
  close: { flex: "none", width: 44, height: 44, border: 0, borderRadius: 10, background: "transparent", color: "#64748b", fontSize: 24, cursor: "pointer" },
  body: { minHeight: 0, display: "grid", gap: 10, padding: "12px 16px 16px", overflowY: "auto", overscrollBehavior: "contain" },
  subject: { margin: 0, fontSize: 14.5, fontWeight: 700, lineHeight: 1.4 },
  rows: { margin: 0, display: "grid" },
  row: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, minWidth: 0, padding: "7px 0", borderBottom: "1px solid #f1f5f9" },
  label: { flex: "none", maxWidth: "45%", margin: 0, fontSize: 13, fontWeight: 600, color: "#64748b", lineHeight: 1.4, wordBreak: "keep-all" },
  value: { minWidth: 0, margin: 0, fontSize: 14.5, fontWeight: 700, lineHeight: 1.4, textAlign: "right", fontVariantNumeric: "tabular-nums", wordBreak: "keep-all", overflowWrap: "anywhere" },
  red: { color: "#dc2626" },
  items: { listStyle: "none", margin: 0, padding: 0 },
  name: { minWidth: 0, fontSize: 14, lineHeight: 1.4, overflowWrap: "anywhere" },
  note: { margin: 0, fontSize: 12.5, color: "#64748b", lineHeight: 1.45, wordBreak: "keep-all", overflowWrap: "anywhere" },
  actions: { flex: "none", display: "flex", gap: 8, padding: "12px 16px", borderTop: "1px solid #e5e7eb" },
  button: {
    flex: 1, minWidth: 0, minHeight: 46, border: "1px solid #cbd5e1", borderRadius: 10, padding: "6px 8px", background: "#fff", color: "#111827",
    fontSize: 14, fontWeight: 750, lineHeight: 1.3, wordBreak: "keep-all", cursor: "pointer",
  },
  primary: { borderColor: "#111827", background: "#111827", color: "#fff" },
} satisfies Record<string, CSSProperties>;
