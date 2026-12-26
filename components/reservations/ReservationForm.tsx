"use client";
import { useRef, useState } from "react";
import type { Reservation, ReservationDetail, ReservationTable, ReservationTableReview } from "@/lib/reservations/types";
import { defaultReservationDurationMinutes, localVisit, visitParts } from "@/lib/reservations/policy";
import type { ReservationCandidate } from "@/lib/reservations/candidate";
import type { ReservationCopy } from "@/lib/text/reservations";
import { reservationRequest, errorText, ReservationRequestError, tableReview } from "./client";
import ReservationDialog from "./ReservationDialog";
import styles from "./reservations.module.css";

type EditorProps = {
  t: ReservationCopy; tables: ReservationTable[];
  onSaved: (id: number, partial: boolean, review?: ReservationTableReview) => void; onUnauthorized: () => void;
} & ({ today: string; existing?: Reservation; onClose: () => void; inbox?: never }
  | { inbox: { id: number; fields: ReservationCandidate }; today?: never; existing?: never; onClose?: never });

export default function ReservationForm(props: Extract<EditorProps, { today: string }>) {
  const [busy, setBusy] = useState(false);
  const { existing, t, onSaved, onUnauthorized } = props;
  const [undoVersion, setUndoVersion] = useState(existing?.status === "confirmed" ? existing.version : null);
  const [undoReason, setUndoReason] = useState("");
  const [undoError, setUndoError] = useState("");
  const undoLock = useRef(false);
  async function returnToPending() {
    if (!existing || undoVersion === null || busy || undoLock.current) return;
    undoLock.current = true;
    setBusy(true);
    setUndoError("");
    try {
      await reservationRequest(`/${existing.id}/transition`, {
        method: "POST", body: JSON.stringify({ expectedVersion: undoVersion, toStatus: "pending", reason: undoReason }),
      });
      onSaved(existing.id, false);
    } catch (e) {
      if (e instanceof ReservationRequestError && e.status === 401) onUnauthorized();
      else {
        setUndoError(errorText(e, t));
        if (e instanceof ReservationRequestError && e.status === 409) {
          setUndoVersion(null);
          try {
            const { reservation } = await reservationRequest<ReservationDetail>(`/${existing.id}`);
            if (reservation.status === "confirmed" && !reservation.piiPurged) setUndoVersion(reservation.version);
          } catch (refreshError) {
            if (refreshError instanceof ReservationRequestError && refreshError.status === 401) onUnauthorized();
            else setUndoError(errorText(refreshError, t));
          }
        }
      }
    } finally { undoLock.current = false; setBusy(false); }
  }
  return <ReservationDialog title={props.existing ? props.t.edit : props.t.create}
    closeLabel={props.t.close} onClose={props.onClose} busy={busy}>
    <ReservationEditor {...props} busy={busy} setBusy={setBusy} />
    {existing?.status === "confirmed" && !existing.piiPurged ? <details className={styles.editTransition}>
      <summary>{t.undo}</summary>
      <p className={styles.muted}>{t.undoHint}</p>
      <label>{t.optionalReason}<textarea value={undoReason} onChange={e => setUndoReason(e.target.value)} maxLength={500} rows={2} disabled={busy || undoVersion === null} /></label>
      {undoError ? <p role="alert" className={styles.error}>{undoError}</p> : null}
      <button type="button" disabled={busy || undoVersion === null} onClick={() => void returnToPending()}>{t.undo}</button>
    </details> : null}
  </ReservationDialog>;
}

export function ReservationEditor({ t, tables, today, existing, inbox, onClose, onSaved, onUnauthorized, busy, setBusy }: EditorProps & {
  busy: boolean; setBusy: (busy: boolean) => void;
}) {
  const initial = inbox ? { date: inbox.fields.visitDate ?? "", time: inbox.fields.visitTime ?? "" }
    : existing ? visitParts(existing.reservedAt) : { date: today, time: "19:00" };
  const [date, setDate] = useState(initial.date), [time, setTime] = useState(initial.time);
  const [name, setName] = useState(inbox?.fields.customerName ?? existing?.customerName ?? ""), [contact, setContact] = useState("");
  const [clearContact, setClearContact] = useState(false);
  const [party, setParty] = useState<number | "">(inbox ? inbox.fields.partySize ?? "" : existing?.partySize ?? 2);
  const [duration, setDuration] = useState(existing?.durationMinutes ?? defaultReservationDurationMinutes), [note, setNote] = useState(existing?.note ?? "");
  const [area, setArea] = useState(""), [table, setTable] = useState("");
  const [error, setError] = useState("");
  const lock = useRef(false), requestKey = useRef<string | null>(null);
  const contactField = <label>{t.contact}<input value={contact} onChange={e => setContact(e.target.value)} maxLength={120} disabled={clearContact} autoComplete="off" />
    {existing ? <small>{t.contactUnchanged}</small> : null}</label>;
  const durationField = <label>{t.duration}<input type="number" min={15} max={720} value={duration}
    onChange={e => setDuration(Number(e.target.value))} required /></label>;
  const tableFields = !existing ? <div className={styles.formRow}>
    <label>{t.area}<select aria-label={t.area} value={area} onChange={e => { setArea(e.target.value); setTable(""); }}>
      <option value="">{t.allAreas}</option><option value="bar">{t.bar}</option><option value="floor1">{t.floor1}</option><option value="floor2">{t.floor2}</option></select></label>
    <label>{t.table}<select aria-label={t.table} value={table} onChange={e => setTable(e.target.value)}><option value="">{t.noTable}</option>
      {tables.filter(v => v.name !== "3" && (!area || v.area === area)).map(v => <option key={v.id} value={v.id}>{v.name}</option>)}</select></label>
  </div> : null;
  const noteField = <label>{t.note}<textarea value={note} onChange={e => setNote(e.target.value)} maxLength={1000} rows={3} /></label>;
  return <form className={styles.form} onSubmit={async event => {
      event.preventDefault(); if (busy || lock.current) return;
      const reservedAt = localVisit(date, time);
      if (!reservedAt || party === "" || !name.trim()) { setError(t.invalid); return; }
      lock.current = true; setBusy(true); setError("");
      try {
        requestKey.current ??= crypto.randomUUID();
        const payload = { customerName: name, reservedAt, partySize: party, durationMinutes: duration, note,
          ...(!existing || contact || clearContact ? { customerContact: clearContact ? "" : contact } : {}),
          ...(existing ? { expectedVersion: existing.version } : { requestKey: requestKey.current, sourceInboxId: inbox?.id }) };
        const result = await reservationRequest<{ reservation: Reservation }>(existing ? `/${existing.id}` : "", {
          method: existing ? "PATCH" : "POST", body: JSON.stringify(payload),
        });
        let partial = false;
        let review: ReservationTableReview | undefined;
        if (!existing && table) {
          try { await reservationRequest(`/${result.reservation.id}/tables`, { method: "POST",
            body: JSON.stringify({ expectedVersion: result.reservation.version, tableId: table }) }); }
          catch (e) { if (e instanceof ReservationRequestError && e.status === 401) onUnauthorized(); partial = true; review = tableReview(e, table) ?? undefined; }
        }
        onSaved(result.reservation.id, partial, review);
      } catch (e) {
        if (e instanceof ReservationRequestError && e.status === 401) onUnauthorized();
        else setError(errorText(e, t));
      } finally { lock.current = false; setBusy(false); }
    }}>
      <fieldset disabled={busy} className={styles.fields}>
        <label>{t.name}<input value={name} onChange={e => setName(e.target.value)} required maxLength={120} autoComplete="off" /></label>
        {!inbox ? contactField : null}
        {existing ? <label className={styles.inline}><input type="checkbox" checked={clearContact} onChange={e => setClearContact(e.target.checked)} />{t.clearContact}</label> : null}
        <div className={styles.formRow}><label>{t.visitDay}<input type="date" value={date} onChange={e => setDate(e.target.value)} required /></label>
          <label>{t.time}<input type="time" value={time} onChange={e => setTime(e.target.value)} required /></label></div>
        <p className={styles.muted}>{t.zoneHint}</p>
        <div className={styles.formRow}><label>{t.party}<input type="number" min={1} max={200} value={party}
          onChange={e => setParty(inbox && e.target.value === "" ? "" : Number(e.target.value))} required /></label>
          {!inbox ? durationField : null}</div>
        {inbox ? <details className={styles.inboxOptions} onInvalid={event => { event.currentTarget.open = true; }}>
          <summary>{t.inboxOptions}</summary>
          <div className={styles.fields}>{contactField}{durationField}{tableFields}{noteField}</div>
        </details> : <>{tableFields}{noteField}</>}
      </fieldset>
      {error ? <p role="alert" className={styles.error}>{error}</p> : null}
      <footer className={styles.actions}>
        {onClose ? <button type="button" onClick={onClose} disabled={busy}>{t.cancel}</button> : null}
        <button className={styles.primary} disabled={busy}>{busy ? t.saving : inbox ? t.create : t.save}</button>
      </footer>
    </form>;
}
