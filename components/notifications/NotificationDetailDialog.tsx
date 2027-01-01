"use client";

import { useMemo, useRef, useState } from "react";
import { DetailDialog } from "@/components/notifications/DetailDialog";
import { detailStyles as styles } from "@/components/notifications/detail-styles";
import { PosReceiptSection } from "@/components/notifications/PosReceiptSection";
import { SupplierCandidateDetail } from "@/components/notifications/SupplierCandidateDetail";
import { AttendanceReviewPanel, useAttendanceReviews } from "@/components/notifications/AttendanceReviewPanel";
import { formatVietnamTime } from "@/lib/common/business-time";
import { reviewSubject } from "@/lib/notifications/attendance-review";
import { notificationCardText, notificationDetailView } from "@/lib/notifications/card";
import { confirmNotification, readCachedUserKey, refreshNotificationSummary } from "@/lib/notifications/client";
import { supplierCandidateId, type NotificationItem } from "@/lib/notifications/types";
import { notificationDetailText } from "@/lib/text/notifications";

type Lang = "ko" | "vi";
type Props = {
  item: NotificationItem; lang: Lang; tick: number;
  /** The user who opened the window; nothing is sent for anyone else. */
  userKey: string | null;
  onClose: () => void;
  onConfirmed: (id: number, check: NotificationItem["check"]) => void;
  /** The confirmation was refused or its answer was lost: what is shown may be old. */
  onRefused?: (id: number) => void;
  /** The full screen of this notification. */
  onOpenFull: () => void;
  /** Its work was done through the window; the notification itself is resolved by the server. */
  onHandled: (id: number, message: string) => void;
};

/**
 * BABA-NOTIFICATION-10E-UI: one notification in the center. Attendance: the existing decision or correction, which
 * alone resolves it. Ledger review and POS shortage: read only, with an explicit administrator confirmation.
 * Supplier waiting for registration (FINAL-QA-FIX-01): its own window. Opening, closing, Escape and "keep" never send anything.
 */
export function NotificationDetailDialog(props: Props) {
  const aliasId = supplierCandidateId(props.item);
  if (aliasId !== null) return <SupplierCandidateDetail item={props.item} aliasId={aliasId} lang={props.lang} userKey={props.userKey} onClose={props.onClose} onOpenFull={props.onOpenFull} onHandled={props.onHandled} />;
  return reviewSubject(props.item) !== null ? <AttendanceDetail {...props} /> : <ReadOnlyDetail {...props} />;
}

function AttendanceDetail({ item, lang, tick, onClose }: Props) {
  const items = useMemo(() => [item], [item]);
  const state = useAttendanceReviews(items, tick, lang);
  const card = notificationCardText(item, lang);
  return <DetailDialog title={card.label} closeLabel={notificationDetailText[lang].close} busy={state.busyId !== null} onClose={onClose}>
    <p style={styles.subject}>{card.detail}</p>
    <AttendanceReviewPanel item={item} lang={lang} state={state} />
  </DetailDialog>;
}

function ReadOnlyDetail({ item, lang, userKey, onClose, onConfirmed, onRefused }: Props) {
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
    onRefused?.(item.id);
  }

  const time = (value: string) => dateTime(value, lang);
  const first = view.first === "unknown" ? null : view.first;
  // A part leader has the event without its receipt: nothing is read then.
  const receiptId = item.subjectType === "pos_receipt" && /^[1-9]\d{0,14}$/.test(item.subjectId ?? "") ? item.subjectId : null;
  const shortList = (key: "first" | "latest", title: string, items: typeof view.items, more: number) => <section data-shortage={key}>
    <h3 style={styles.heading}>{title}</h3>
    <ul style={styles.items}>{items.map((entry, index) => {
      const [before, quantity, after] = t.shortage(entry.quantity);
      return <li key={index} data-short-item style={styles.row}><span style={styles.name}>{entry.name}{entry.need && entry.stock
        ? <span style={{ display: "block", fontSize: 12.5, color: "#64748b" }}>{t.needed(entry.need, entry.stock)}</span> : null}</span>
        <span style={styles.value}>{before}<strong style={styles.red}>{quantity}</strong>{after}</span></li>;
    })}</ul>
    {more ? <p style={styles.note}>{t.moreItems(more)}</p> : null}
  </section>;
  return <DetailDialog title={notificationCardText(item, lang).label} closeLabel={t.close} busy={busy} onClose={onClose} footer={open
    ? <div style={styles.actions}>
      <button type="button" style={styles.button} disabled={busy} onClick={onClose}>{version || item.detail === undefined ? t.keep : t.close}</button>
      {version ? <button type="button" style={{ ...styles.button, ...styles.primary, opacity: busy ? 0.6 : 1 }} disabled={busy} onClick={() => void complete()}>{busy ? t.working : t.complete}</button> : null}
    </div> : null}>
    {view.rows.length ? <dl style={styles.rows}>{view.rows.map((row) => <div key={row.key} style={styles.row}>
      <dt style={styles.label}>{t.rows[row.key]}</dt>
      <dd data-detail-row={row.key} style={{ ...styles.value, whiteSpace: "pre-line", ...(row.red ? styles.red : null) }}>{row.value}</dd>
    </div>)}</dl> : null}
    {view.first === "unknown" ? <p data-first-unknown style={styles.note}>{t.firstUnknown}</p> : null}
    {first ? shortList("first", t.firstShort(time(first.at)), first.items, first.more) : null}
    {view.items.length && !first?.same ? shortList("latest", view.first ? t.latestShort : t.shortItems, view.items, view.first ? view.more : 0) : null}
    {view.more && !view.first ? <p style={styles.note}>{t.more(view.more)}</p> : null}
    {view.text ? <p style={{ ...styles.note, whiteSpace: "pre-line" }}>{view.text}</p> : null}
    {receiptId ? <PosReceiptSection receiptId={receiptId} table={item.detail?.source === "pos" ? item.detail.table : null} lang={lang} /> : null}
    {item.check ? <p style={styles.note}>{t.checked(item.check.by, time(item.check.at))}</p> : null}
    {item.resolvedAt ? <p style={styles.note}>{t.resolvedAt(time(item.resolvedAt))}</p> : null}
    {version ? <p style={styles.note}>{t.note[item.typeCode]}</p> : open && item.detail === undefined ? <p style={styles.note}>{t.notReady}</p> : null}
    {error ? <p role="alert" style={{ ...styles.note, color: "#b91c1c", fontWeight: 700 }}>{error}</p> : null}
  </DetailDialog>;
}

function dateTime(value: string, lang: Lang) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "-";
  const day = new Intl.DateTimeFormat(lang === "vi" ? "en-GB" : "sv-SE", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  return `${day} ${formatVietnamTime(value)}`;
}
