"use client";
import Image from "next/image";
import { useCallback, useEffect, useRef, useState } from "react";
import type { InboxItem, InboxDetail, ReservationTable, ReservationTableReview } from "@/lib/reservations/types";
import { inboxStatuses } from "@/lib/reservations/types";
import { visibleZaloMessage, zaloInboxCandidate } from "@/lib/reservations/zalo-candidate";
import type { ReservationCopy } from "@/lib/text/reservations";
import ReservationDialog from "./ReservationDialog";
import { ReservationEditor } from "./ReservationForm";
import { errorText, reservationRequest, ReservationRequestError, stamp } from "./client";
import styles from "./reservations.module.css";

// The existing inbox DTO contains Zalo records only. Select a different adapter when another source ships.
const inboxSources = { zalo: { label: "Zalo", icon: "/icons/zalo.svg", candidate: zaloInboxCandidate, displayText: visibleZaloMessage } };
const source = inboxSources.zalo;

export default function ReservationInbox({ t, lang, today, allowed, canRegister, tables, refreshKey, onSaved, onReservation, onUnauthorized }: {
  t: ReservationCopy; lang: "ko" | "vi"; today: string; allowed: boolean; canRegister: boolean;
  tables: ReservationTable[]; onSaved: (id: number, partial: boolean, review?: ReservationTableReview) => void;
  refreshKey: number; onReservation: (id: number) => void; onUnauthorized: () => void;
}) {
  const [from, setFrom] = useState(today), [to, setTo] = useState(today), [status, setStatus] = useState("received");
  const [items, setItems] = useState<InboxItem[]>([]), [detail, setDetail] = useState<InboxDetail | null>(null);
  const [loading, setLoading] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [note, setNote] = useState(""), [dismissing, setDismissing] = useState(false), [truncated, setTruncated] = useState(false);
  const request = useRef<AbortController | null>(null), detailRequest = useRef<AbortController | null>(null), lock = useRef(false);
  const messageButton = useRef<HTMLButtonElement | null>(null);
  const load = useCallback(async () => {
    if (!allowed) return;
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    setLoading(true); setError(""); setItems([]);
    try {
      const result = await reservationRequest<{ items: InboxItem[]; truncated: boolean }>(`/inbox?from=${from}&to=${to}&status=${status}`, { signal: controller.signal });
      if (!controller.signal.aborted) { setItems(result.items); setTruncated(result.truncated); }
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ReservationRequestError && e.status === 401) onUnauthorized(); else setError(errorText(e, t));
    } finally { if (!controller.signal.aborted) setLoading(false); }
  }, [allowed, from, to, status, t, onUnauthorized]);
  useEffect(() => { void load(); return () => request.current?.abort(); }, [load, refreshKey]);
  useEffect(() => () => detailRequest.current?.abort(), []);
  async function open(id: number) {
    detailRequest.current?.abort(); const controller = new AbortController(); detailRequest.current = controller;
    setBusy(true); setError("");
    try {
      const result = await reservationRequest<InboxDetail>(`/inbox/${id}`, { signal: controller.signal });
      if (!controller.signal.aborted) { setDetail(result); setNote(""); setDismissing(false); }
    } catch (e) { if (!controller.signal.aborted) {
      if (e instanceof ReservationRequestError && e.status === 401) onUnauthorized(); else setError(errorText(e, t));
    } } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  async function act(action: "dismiss" | "reprocess") {
    if (!detail || lock.current) return; lock.current = true; setBusy(true); setError("");
    try {
      await reservationRequest(`/inbox/${detail.item.id}/${action}`, { method: "POST", body: JSON.stringify({ note }) });
      await load(); await open(detail.item.id);
    } catch (e) {
      if (e instanceof ReservationRequestError && e.status === 401) onUnauthorized(); else setError(errorText(e, t));
    } finally { lock.current = false; setBusy(false); }
  }
  if (!allowed) return <p className={styles.notice} role="status">{t.denied}</p>;
  const item = detail?.item;
  const candidate = item && canRegister ? source.candidate(item) : null;
  const original = item?.piiPurged ? t.purged : source.displayText(item?.originalText ?? "");
  const canReview = item && !item.piiPurged && ["received", "quarantined"].includes(item.status);
  const sourceIcon = <Image className={styles.inboxSource} src={source.icon} alt={source.label} width={39} height={14} unoptimized />;
  function closeDetail() { setDetail(null); setError(""); }
  return <section>
    <div className={styles.inboxFilters}>
      <div className={styles.inboxDates} role="group" aria-label={t.inboxDateRange}>
        <label>{t.inboxFrom}<input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label>{t.inboxTo}<input type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
      </div>
      <div className={styles.inboxFilterActions}>
        <label>{t.status}
          <select aria-label={t.status} value={status} onChange={e => setStatus(e.target.value)}>
            <option value="">{t.allStatuses}</option>
            {inboxStatuses.map(s => <option key={s} value={s}>{t.inboxStates[s]}</option>)}
          </select>
        </label>
        <button className={styles.inboxRefresh} type="button" aria-label={t.refresh} title={t.refresh}
          disabled={loading || busy} onClick={() => void load()}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M20 7v5h-5M4 17v-5h5" /><path d="M6.1 6.1a8 8 0 0 1 13.9 3.4M17.9 17.9a8 8 0 0 1-13.9-3.4" />
          </svg>
        </button>
      </div>
    </div>
    {error && !detail ? <p role="alert" className={styles.error}>{error}</p> : null}
    {loading ? <p role="status">{t.loading}</p> : null}
    {truncated ? <p role="status">{t.limited}</p> : null}
    {!loading && !items.length && !error ? <p className={styles.empty}>{t.inboxEmpty}</p> : null}
    <div className={styles.cards}>{items.map(i => <button className={styles.inboxCard} key={i.id} disabled={busy}
      onClick={event => { messageButton.current = event.currentTarget; void open(i.id); }}>
      <span className={styles.inboxCardTitle}>{sourceIcon}<strong>{t.inboxId} #{i.id}</strong></span>
      <span className={styles.inboxCardMeta}><span>{stamp(i.receivedAt, lang)}</span>
        <span className={styles.badge} data-state={i.status}>{t.inboxStates[i.status]}</span></span>
      {i.deliveryCount > 1 ? <small>{t.duplicate} × {i.deliveryCount}</small> : null}{i.payloadMismatchCount > 0 ? <small>{t.mismatch}</small> : null}</button>)}</div>
    {item && detail ? <ReservationDialog title={t.inboxId} closeLabel={t.close} busy={busy} onClose={closeDetail} returnFocus={messageButton}
      inboxHeader={{ icon: sourceIcon, status: <span className={styles.badge} data-state={item.status}>{t.inboxStates[item.status]}</span> }}>
      {error ? <p role="alert" className={styles.error}>{error}</p> : null}
      <p className={styles.inboxMetadata}>{t.received} {stamp(item.receivedAt, lang)}
        {item.senderName ? <> · {t.sender} {item.senderName}</> : null}</p>
      {item.quarantineReason ? <p>{t.quarantine}: {t.quarantineReasons[item.quarantineReason as keyof typeof t.quarantineReasons] ?? item.quarantineReason}</p> : null}
      <h3>{t.original}</h3><pre className={styles.message}>{original.trim() ? original : "—"}</pre>
      {item.deliveryCount > 1 || item.payloadMismatchCount > 0 || (item.status === "quarantined" && item.reprocessCount > 0)
        ? <p className={styles.inboxMetadata}>{[
          item.deliveryCount > 1 ? `${t.duplicate} × ${item.deliveryCount}` : null,
          item.payloadMismatchCount > 0 ? `${t.mismatch} × ${item.payloadMismatchCount}` : null,
          item.status === "quarantined" && item.reprocessCount > 0 ? `${t.reprocessCount} ${item.reprocessCount}` : null,
        ].filter(Boolean).join(" · ")}</p> : null}
      {item.reviewNote ? <p className={styles.pre}>{t.reviewNote}: {item.reviewNote}</p> : null}
      {detail.linkedReservations.map(link => <section key={link.reservation.id} className={styles.section}>
        <button onClick={() => { closeDetail(); onReservation(link.reservation.id); }}>{t.linked} #{link.reservation.id}</button>
        <ol className={styles.history}>{link.events.map(e => <li key={e.id}>{t.events[e.type as keyof typeof t.events] ?? t.history} · {t.staff} #{e.actorUserId ?? "—"} · {stamp(e.createdAt, lang)}</li>)}</ol>
      </section>)}
      {candidate && "fields" in candidate ? <section className={styles.section} hidden={dismissing}>
        <h3>{t.inboxCandidate}</h3>
        <p className={styles.inboxMetadata}>{Object.values(candidate.fields).some(value => value === null)
          ? t.inboxCandidateMissing : t.inboxCandidateVerify}</p>
        <ReservationEditor key={item.id} t={t} tables={tables} inbox={{ id: item.id, fields: candidate.fields }}
          busy={busy} setBusy={setBusy} onUnauthorized={onUnauthorized}
          onSaved={(id, partial, review) => { closeDetail(); onSaved(id, partial, review); }} />
      </section> : null}
      {candidate && "review" in candidate && item.status === "received" && !item.piiPurged && !item.reservationIds.length
        ? <p className={styles.notice}>{t.inboxReviews[candidate.review]}</p> : null}
      {canReview && (dismissing ? <div className={styles.section}>
        <label>{t.reviewNote}<textarea autoFocus value={note} onChange={e => setNote(e.target.value)} maxLength={500} rows={2} disabled={busy} /></label>
        <div className={styles.actions}>
          <button type="button" disabled={busy} onClick={() => { setDismissing(false); setError(""); }}>{t.cancel}</button>
          <button type="button" disabled={busy} onClick={() => void act("dismiss")}>{t.dismiss}</button>
        </div>
      </div> : <div className={styles.actions}>
        {item.status === "quarantined" ? <button type="button" disabled={busy} onClick={() => void act("reprocess")}>{t.reprocess}</button> : null}
        <button type="button" disabled={busy} onClick={() => { setDismissing(true); setError(""); }}>{t.dismiss}</button>
      </div>)}
    </ReservationDialog> : null}
  </section>;
}
