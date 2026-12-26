"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { visitParts } from "@/lib/reservations/policy";
import type { Reservation, ReservationDetail as Detail, ReservationPermissions, ReservationTable, ReservationTableReview } from "@/lib/reservations/types";
import type { ReservationCopy } from "@/lib/text/reservations";
import ReservationDialog from "./ReservationDialog";
import ReservationSourceIcon from "./ReservationSourceIcon";
import { reservationRequest, ReservationRequestError, errorText, stamp, tableLabel, tableReview } from "./client";
import styles from "./reservations.module.css";

type DetailPanel = "pos" | "end";
type EndStatus = "cancelled" | "no_show";

function DetailActionIcon({ panel }: { panel: DetailPanel }) {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {panel === "pos"
      ? <path d="M6.5 9.5l3-3M5 10l-1 1a2 2 0 0 0 2.8 2.8l2.4-2.4a2 2 0 0 0 0-2.8M11 6l1-1a2 2 0 0 0-2.8-2.8L6.8 4.6a2 2 0 0 0 0 2.8" />
      : <><circle cx="8" cy="8" r="6" /><path d="M5.5 8h5" /></>}
  </svg>;
}

function DetailSummary({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return <summary>
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icon}</svg>
    <span>{children}</span>
    <svg className={styles.detailChevron} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 4 4 4-4 4" />
    </svg>
  </summary>;
}

export default function ReservationDetail({ id, t, lang, permissions: p, tables, partial, initialReview, onClose, onEdit, onChanged, onUnauthorized }: {
  id: number; t: ReservationCopy; lang: "ko" | "vi"; permissions: ReservationPermissions; tables: ReservationTable[]; partial: boolean;
  initialReview?: ReservationTableReview;
  onClose: () => void; onEdit: (r: Reservation) => void; onChanged: () => void; onUnauthorized: () => void;
}) {
  const [data, setData] = useState<Detail | null>(null), [error, setError] = useState("");
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false);
  const [showPartial, setShowPartial] = useState(partial);
  const [assignmentOpen, setAssignmentOpen] = useState(!!initialReview);
  const [reason, setReason] = useState(""), [table, setTable] = useState(initialReview?.tableId ?? "");
  const [review, setReview] = useState(initialReview ?? null);
  const [replacement, setReplacement] = useState<{ from: string; to: string }[] | null>(null);
  const [replacementParty, setReplacementParty] = useState<number | "">("");
  const [orderId, setOrderId] = useState("");
  const [panel, setPanel] = useState<DetailPanel | null>(null);
  const [endStatus, setEndStatus] = useState<EndStatus | null>(null);
  const [endReason, setEndReason] = useState("");
  const detailBody = useRef<HTMLDivElement>(null);
  const panelOrigin = useRef<{ button: HTMLButtonElement; scrollTop: number } | null>(null);
  const lock = useRef(false), request = useRef<AbortController | null>(null);
  const reload = useCallback(async (reveal = false) => {
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    setLoading(true);
    try {
      const result = await reservationRequest<Detail>(`/${id}${reveal ? "?reveal=1" : ""}`, { signal: controller.signal });
      if (!controller.signal.aborted) { setData(result); if (result.reservation.tables.length) setShowPartial(false); }
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ReservationRequestError && e.status === 401) onUnauthorized();
      else { setData(null); setError(errorText(e, t)); }
    } finally { if (!controller.signal.aborted) setLoading(false); }
  }, [id, onUnauthorized, t]);
  useEffect(() => { void reload(); return () => request.current?.abort(); }, [reload]);
  async function mutate(path: string, body: Record<string, unknown>, method = "POST") {
    if (!data || lock.current) return;
    lock.current = true; setBusy(true); setError("");
    setReview(null);
    try {
      await reservationRequest(`/${id}${path}`, { method, body: JSON.stringify({ expectedVersion: data.reservation.version, ...body }) });
      setReason(""); setTable(""); setOrderId(""); setReplacement(null); onChanged(); await reload();
      return true;
    } catch (e) {
      if (e instanceof ReservationRequestError && e.status === 401) onUnauthorized();
      else {
        const nextReview = typeof body.tableId === "string" ? tableReview(e, body.tableId) : null;
        if (nextReview) setReview(nextReview);
        else {
          setError(body.replaceTableIds && e instanceof ReservationRequestError && e.code === "pos_order_conflict"
            ? t.posTableChange : errorText(e, t));
          if (e instanceof ReservationRequestError && e.status === 409) { setReplacement(null); onChanged(); await reload(); }
        }
      }
    } finally { lock.current = false; setBusy(false); }
  }
  const r = data?.reservation;
  const tableName = (tableId: string) => tables.find(v => v.id === tableId)?.name ?? "—";
  const actor = (n: number | null | undefined) => n ? `${t.staff} #${n}` : "—";
  const created = data?.events.find(e => e.type === "reservation_created" || e.type === "reservation_auto_created");
  const editable = p.manage && r && ["pending", "confirmed"].includes(r.status) && !r.piiPurged;
  const canLinkPos = p.manage && data?.posLink !== undefined && (data.posLink || r?.status === "confirmed" || r?.status === "arrived");
  const canMarkNoShow = p.manage && r?.status === "confirmed";
  const activePanel = (panel === "pos" && canLinkPos) || (panel === "end" && (editable || canMarkNoShow)) ? panel : null;
  const endOptions = ([
    { value: "cancelled", label: t.cancelReservation, description: t.cancelDescription, allowed: editable },
    { value: "no_show", label: t.noShow, description: t.noShowDescription, allowed: canMarkNoShow },
  ] as const).filter(option => option.allowed);
  const selectedEnd = endOptions.find(option => option.value === endStatus);
  useLayoutEffect(() => {
    const origin = panelOrigin.current;
    const dialog = detailBody.current?.closest("dialog");
    if (!origin || !dialog) return;
    const heading = dialog.querySelector("h2");
    if (activePanel) {
      dialog.scrollTop = 0;
      heading?.focus({ preventScroll: true });
    } else {
      panelOrigin.current = null;
      dialog.scrollTop = origin.scrollTop;
      if (origin.button.isConnected && !origin.button.disabled) origin.button.focus({ preventScroll: true });
      else heading?.focus({ preventScroll: true });
    }
  }, [activePanel]);
  function openPanel(next: DetailPanel, button: HTMLButtonElement) {
    panelOrigin.current = { button, scrollTop: button.closest("dialog")?.scrollTop ?? 0 };
    if (next === "end") { setEndStatus(null); setEndReason(""); }
    setPanel(next);
  }
  const canChangeTables = p.manage && r && !r.piiPurged && ["pending", "confirmed"].includes(r.status) && !data?.posLink;
  const tableOptions = tables.filter(v => v.name !== "3");
  const multiBar = r && r.partySize > 1 && r.tables.length > 1 && r.tables.some(l => tableName(l.tableId).startsWith("BAR"));
  const replacementIds = replacement?.map(row => row.to) ?? [];
  const barSeats = replacementIds.filter(tableId => tableName(tableId).startsWith("BAR")).length;
  const barPlan = barSeats > 0 || !!r?.tables.some(l => tableName(l.tableId).startsWith("BAR"));
  const replacementValid = replacementIds.length > 0 && replacementIds.every(Boolean) && new Set(replacementIds).size === replacementIds.length
    && (!barPlan || (typeof replacementParty === "number" && Number.isInteger(replacementParty) && replacementParty >= 1 && replacementParty <= 200
      && (!barSeats || (barSeats === replacementIds.length && barSeats === replacementParty))));
  const visit = r ? visitParts(r.reservedAt) : null;
  const [, month, day] = visit ? visit.date.split("-").map(Number) : [];
  const crossesBusinessDay = visit !== null && visit.date !== r?.businessDate;
  const visitDate = crossesBusinessDay ? visit.date : lang === "ko" ? `${month}.${day}` : `${day}/${month}`;
  const partialBar = r && r.tables.length > 0 && r.tables.length < r.partySize
    && r.tables.every(l => tables.find(v => v.id === l.tableId)?.area === "bar");
  const canAdd = canChangeTables && !replacement && !barPlan;
  const canRelease = canChangeTables && !multiBar && !replacement && r.tables.length > 0;
  function startReplacement(reservation: Reservation) {
    setReview(null);
    setReplacementParty(reservation.partySize);
    setReplacement(reservation.tables.length ? reservation.tables.map(l => ({ from: l.tableId, to: tableName(l.tableId) === "3" ? "" : l.tableId })) : [{ from: "", to: "" }]);
  }
  const assignment = canAdd ? <div className={styles.assignRow}>
    <label>{t.table}<select aria-label={t.table} value={table} onChange={e => { setTable(e.target.value); setReview(null); }} disabled={busy || loading}>
      <option value="">{t.noTable}</option>{tableOptions.filter(v => !r.tables.some(l => l.tableId === v.id)
        && (v.area !== "bar" || (r.partySize === 1 && !r.tables.length))).map(v => <option key={v.id} value={v.id}>{v.area === "bar" ? t.bar : v.area === "floor1" ? t.floor1 : t.floor2} · {v.name}</option>)}</select></label>
    <button disabled={!table || busy || loading || !!review} onClick={() => void mutate("/tables", { tableId: table })}>{t.assign}</button>
  </div> : null;
  return <ReservationDialog title={activePanel === "pos" ? t.posManagement : activePanel === "end" ? t.endReservation : t.detail}
    closeLabel={t.close} onClose={activePanel ? () => setPanel(null) : onClose} busy={busy} detailHeader={activePanel ? {
      backLabel: t.backToDetail,
    } : {
    icon: <ReservationSourceIcon source={r?.source} />,
    refresh: <button className={styles.detailRefresh} type="button" aria-label={t.refresh} title={t.refresh}
      disabled={loading || busy} onClick={() => { setError(""); void reload(); }}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M20 7v5h-5M4 17v-5h5M6.1 6.1a8 8 0 0 1 13.9 3.4M17.9 17.9A8 8 0 0 1 4 14.5" />
      </svg>
    </button>,
  }}>
    {showPartial || partialBar ? <p role="alert" className={styles.error}>{t.partial}</p> : null}
    {error ? <p role="alert" className={styles.error}>{error}</p> : null}
    {loading ? <p role="status">{t.loading}</p> : null}
    <div ref={detailBody} hidden={!!activePanel}>
    {r && visit ? <>
      <div className={styles.detailOverview}>
      <div className={styles.detailHeading}><strong>{r.customerName || `#${r.id}`}</strong>
        <span className={styles.badge} data-state={r.status}>{t.states[r.status]}</span></div>
      <dl className={styles.keyFacts}>
        <div>
          <dt className={styles.srOnly}>{crossesBusinessDay ? t.visitDay : t.time}</dt><dd>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" aria-hidden="true">
              <rect x="1.5" y="3" width="13" height="11" rx="2" /><path d="M5 1.5v3m6-3v3M2 6h12" />
            </svg>
            <time dateTime={r.reservedAt} title={stamp(r.reservedAt, lang)}>{visitDate} · {visit.time}</time>
          </dd>
        </div>
        <div>
          <dt className={styles.srOnly}>{t.party}</dt><dd>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" aria-hidden="true">
              <circle cx="6" cy="5" r="2.25" /><path d="M1.5 13v-1a3 3 0 0 1 3-3h3a3 3 0 0 1 3 3v1m.5-10a2 2 0 0 1 0 4m1 2a2.5 2.5 0 0 1 2.5 2.5V13" />
            </svg>
            {t.guestCount.replace("{count}", String(r.partySize))}
          </dd>
        </div>
        {crossesBusinessDay ? <div className={styles.keyBusinessDate}><dt>{t.businessDay}</dt><dd><time dateTime={r.businessDate}>{r.businessDate}</time></dd></div> : null}
      </dl></div>
      <section className={styles.tableSpot} aria-label={t.table}>
        <div className={styles.tableSpotHeading}>
          <div className={styles.assignedTables}>
            <strong>{r.tables.map(l => tableLabel(tableName(l.tableId), t)).join(", ") || t.noTable}</strong>
            {r.tables.some(l => l.automatic) ? <span className={styles.badge}>{t.autoAssigned}</span> : null}
          </div>
          {r.tables.length > 0 && canChangeTables && r.registrationMode && !replacement
            ? <button disabled={busy || loading} onClick={() => startReplacement(r)}>{t.changeTables}</button> : null}
          {!r.tables.length && canAdd
            ? <button disabled={busy || loading} aria-expanded={assignmentOpen} onClick={() => setAssignmentOpen(open => !open)}>{assignmentOpen ? t.cancel : t.assign}</button> : null}
        </div>
        {p.manage && data.posLink ? <p className={styles.muted}>{t.posTableChange}</p> : null}
        {canChangeTables && replacement ? <div className={styles.replacement}>
          {barPlan ? <label>{t.party}<input type="number" min={1} max={200} value={replacementParty} disabled={busy || loading}
            onChange={e => setReplacementParty(e.target.value === "" ? "" : Number(e.target.value))} /></label> : null}
          {replacement.map((row, i) => <div className={styles.replacementRow} key={row.from + "-" + i}>
            <span>{t.currentTable} · {row.from ? tableName(row.from) : t.noTable}</span>
            <label>{t.targetTable}<select value={row.to} disabled={busy || loading}
              onChange={e => setReplacement(replacement.map((item, index) => index === i ? { ...item, to: e.target.value } : item))}>
              <option value="">{t.noTable}</option>
              {tableOptions.filter(v => row.to === v.id || !replacementIds.includes(v.id)).map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select></label>
            <button type="button" disabled={busy || loading || replacement.length === 1} onClick={() => setReplacement(replacement.filter((_, index) => index !== i))}>{t.removeSeat}</button>
          </div>)}
          <div className={styles.actions}>
            <button type="button" disabled={busy || loading || replacement.length >= tableOptions.length}
              onClick={() => setReplacement([...replacement, { from: "", to: "" }])}>{t.addSeat}</button>
            <button type="button" disabled={busy || loading} onClick={() => setReplacement(null)}>{t.cancel}</button>
            <button className={styles.primary} type="button" disabled={busy || loading || !replacementValid}
              onClick={() => void mutate("/tables", { replaceTableIds: replacementIds,
                ...(barPlan && replacementParty !== r.partySize ? { replacePartySize: replacementParty } : {}) })}>{t.save}</button>
          </div>
        </div> : null}
        {!r.tables.length && canAdd && assignmentOpen ? <div>
          {assignment}
          {r.registrationMode ? <button className={styles.assignMore} disabled={busy || loading} onClick={() => startReplacement(r)}>{t.addSeat}</button> : null}
        </div> : null}
        {r.tables.length > 0 && (canAdd || canRelease) ? <details className={styles.tableManagement}>
          <summary>{t.assignmentManagement}</summary>
          {assignment}
          {canRelease ? <>
            <label>{t.release} · {t.reason}<textarea maxLength={500} rows={2} value={reason} onChange={e => setReason(e.target.value)} disabled={busy || loading} /></label>
            <div className={styles.chips}>{r.tables.map(l => <span key={l.linkId} className={styles.chip}>{tableName(l.tableId)}
              <button disabled={busy || loading} aria-label={t.release + " " + tableName(l.tableId)}
                onClick={() => void mutate("/tables", { linkId: l.linkId, reason }, "DELETE")}>{t.release}</button>
            </span>)}</div>
          </> : null}
        </details> : null}
        {canChangeTables && !replacement && review && review.tableId === table
          ? <div className={styles.notice}>
            <strong>{t.overlapNotice} · {tableName(review.tableId)}</strong>
            <ul>{review.conflicts.map(conflict => <li key={conflict.reservationId}>
              #{conflict.reservationId} · {stamp(conflict.from, lang)} → {stamp(conflict.to, lang)} · {t.states[conflict.status]}
            </li>)}</ul>
            <div className={styles.actions}>
              <button type="button" disabled={busy || loading} onClick={() => { setReview(null); setTable(""); }}>{t.cancel}</button>
              <button type="button" disabled={busy || loading} onClick={() => void mutate("/tables", { tableId: table, reviewToken: review.token })}>
                {t.overlapConfirm}
              </button>
            </div>
          </div> : null}
      </section>
      <div className={styles.detailActions}>
        {editable ? <button disabled={busy || loading} onClick={() => onEdit(r)}>{t.edit}</button> : null}
        {r.status === "pending" && p.confirm ? <button className={styles.primary} disabled={busy || loading} onClick={() => void mutate("/confirm", {})}>{busy ? t.saving : t.confirm}</button> : null}
        {p.manage && r.status === "confirmed" ? <button className={styles.primary} disabled={busy || loading} onClick={() => void mutate("/transition", { toStatus: "arrived", reason })}>{t.arrival}</button> : null}
        {p.manage && r.status === "arrived" ? <button className={styles.primary} disabled={busy || loading} onClick={() => void mutate("/transition", { toStatus: "completed", reason })}>{t.complete}</button> : null}
      </div>
      <div className={`${styles.detailActions} ${styles.detailSecondaryActions}`}>
        {canLinkPos ? <button type="button" disabled={busy || loading} onClick={event => openPanel("pos", event.currentTarget)}>
          <DetailActionIcon panel="pos" />{t.posManagement}
        </button> : null}
        {endOptions.length ? <button type="button" disabled={busy || loading} onClick={event => openPanel("end", event.currentTarget)}>
          <DetailActionIcon panel="end" />{t.endReservation}
        </button> : null}
      </div>
      {p.manage && (r.customerContact || r.note) ? <section className={styles.section}>
        {r.customerContact ? <><h3>{t.contact}</h3><p>{r.customerContact}</p>
          {p.reveal && r.contactMasked && !r.piiPurged ? <button disabled={busy || loading} onClick={() => void reload(true)}>{t.reveal}</button> : null}</> : null}
        {r.note ? <><h3>{t.note}</h3><p className={styles.pre}>{r.note}</p></> : null}
      </section> : null}
      {r.piiPurged ? <p className={styles.notice}>{t.purged}</p> : null}
      <div className={styles.detailSections}>
        <details className={styles.detailSection}>
          <DetailSummary icon={<><circle cx="8" cy="8" r="6" /><path d="M8 7.5v3m0-5h.01" /></>}>{t.additionalInfo}</DetailSummary>
          <dl className={styles.facts}>
            <div><dt>{t.reservationId}</dt><dd>#{id}</dd></div>
            <div><dt>{t.businessDay}</dt><dd>{r.businessDate}</dd></div>
            <div><dt>{t.visitDay}</dt><dd>{stamp(r.reservedAt, lang)}</dd></div>
            <div><dt>{t.duration}</dt><dd>{t.minutes.replace("{count}", String(r.durationMinutes))}</dd></div>
            <div><dt>{t.createdBy}</dt><dd>{r.registrationMode === "automatic" ? t.autoRegistered : actor(created?.actorUserId)}</dd></div>
            <div><dt>{t.confirmedBy}</dt><dd>{r.registrationMode === "automatic" && r.confirmedAt && !r.confirmedBy ? t.autoRegistered : actor(r.confirmedBy)}</dd></div>
            <div><dt>{t.confirmedAt}</dt><dd>{stamp(r.confirmedAt, lang)}</dd></div>
            {r.tables.some(l => l.automatic) ? <div><dt>{t.autoAssigned}</dt><dd>{r.tables.filter(l => l.automatic).map(l => tableName(l.tableId)).join(", ")}</dd></div> : null}
          </dl>
          <p className={styles.muted}>{t.planHint}</p>
          {!p.manage ? <p className={styles.muted}>{t.privateHint}</p> : null}
          {p.manage && r.cancelReason ? <><h3>{t.reason}</h3><p className={styles.pre}>{r.cancelReason}</p></> : null}
          {p.manage && (r.status === "confirmed" || r.status === "arrived") ? <label>{t.optionalReason}
            <textarea maxLength={500} rows={2} value={reason} onChange={e => setReason(e.target.value)} disabled={busy || loading} />
          </label> : null}
        </details>
        <details className={styles.detailSection}>
          <DetailSummary icon={<path d="M2 7a6 6 0 1 1 1.4 5M2 3v4h4m2-2v3l2 1.5" />}>{t.fullHistory}</DetailSummary>
          <h3>{t.history}</h3><ol className={styles.history}>
          {data.events.map(e => <li key={e.id}><strong>{t.events[e.type as keyof typeof t.events] ?? t.history}</strong>
            {e.toStatus && e.toStatus in t.states ? <span> · {t.states[e.toStatus as keyof typeof t.states]}</span> : null}
            <p>{e.changes.systemActor === "reservation_pos" ? t.posAutomatic : e.changes.systemActor === "reservation_auto" ? t.autoRegistered : actor(e.actorUserId)} · {stamp(e.createdAt, lang)}</p>
            {e.type === "tables_replaced" && Array.isArray(e.changes.previousTableIds) && Array.isArray(e.changes.tableIds) ? <p>
              {e.changes.previousTableIds.map(tableName).join(", ") || t.noTable} → {e.changes.tableIds.map(tableName).join(", ")}
            </p> : null}</li>)}
        </ol>{!data.events.length ? <p>{t.noHistory}</p> : null}
        {data.tableHistory.length ? <section className={styles.section}><h3>{t.tableHistory}</h3>{data.tableHistory.map(l => <p key={l.linkId}>
          {tableName(l.tableId)} · {stamp(l.plannedFrom, lang)} → {stamp(l.plannedTo, lang)} {l.releasedAt ? `· ${t.released}` : ""}</p>)}</section> : null}
        </details>
      </div>
    </> : null}
    </div>
    {activePanel === "pos" && data ? (data.posLink ? <>
      <p className={styles.muted}>{t.posTableChange}</p>
      <div className={styles.chips}>
        <span>{data.posLink.orderId} · {stamp(data.posLink.linkedAt, lang)}{data.posLink.automatic ? ` · ${t.posAutomatic}` : ""}</span>
        <button type="button" disabled={busy || loading} onClick={() => void mutate("/tables", { posAction: "unlink" })}>{t.posUnlink}</button>
      </div>
    </> : <div className={styles.assignRow}>
      <label>{t.posOrderId}<input value={orderId} onChange={e => setOrderId(e.target.value)} maxLength={64} autoComplete="off" /></label>
      <button type="button" disabled={busy || loading || !/^[a-z0-9_-]{1,64}$/i.test(orderId.trim())}
        onClick={() => void mutate("/tables", { posAction: "link", orderId })}>{t.posLink}</button>
    </div>) : null}
    {activePanel === "end" ? <>
      <fieldset className={styles.endOptions} disabled={busy || loading}>
        <legend className={styles.srOnly}>{t.endReservation}</legend>
        {endOptions.map(option => <label className={styles.endOption} key={option.value}>
          <input type="radio" name="reservation-end" checked={endStatus === option.value} onChange={() => {
            setEndStatus(option.value); setEndReason(""); setError("");
          }} />
          <span><strong>{option.label}</strong><small>{option.description}</small></span>
        </label>)}
      </fieldset>
      {selectedEnd ? <label>{selectedEnd.value === "cancelled" ? t.reason : t.optionalReason}
        <textarea rows={2} maxLength={500} required={selectedEnd.value === "cancelled"}
          value={endReason} onChange={e => setEndReason(e.target.value)} disabled={busy || loading} />
      </label> : null}
      <div className={styles.detailActions}>
        <button type="button" className={styles.danger} disabled={!selectedEnd || busy || loading} onClick={async () => {
          if (!selectedEnd) return;
          if (selectedEnd.value === "cancelled" && !endReason.trim()) { setError(t.reasonRequired); return; }
          if (await mutate("/transition", { toStatus: selectedEnd.value, reason: endReason })) setPanel(null);
        }}>{selectedEnd?.label ?? t.endReservation}</button>
      </div>
    </> : null}
  </ReservationDialog>;
}
