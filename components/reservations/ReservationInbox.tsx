"use client";
import Image from "next/image";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { getBusinessDate } from "@/lib/common/business-time";
import { isDateKey, visitParts } from "@/lib/reservations/policy";
import type { InboxItem, InboxDetail, ReservationTable, ReservationTableReview } from "@/lib/reservations/types";
import { analyzeZaloReservation, visibleZaloMessage } from "@/lib/reservations/zalo-candidate";
import { addStoreDays } from "@/lib/store-settings/business-time-core";
import type { ReservationCopy } from "@/lib/text/reservations";
import ReservationDialog from "./ReservationDialog";
import { ReservationEditor } from "./ReservationForm";
import { errorText, reservationRequest, ReservationRequestError, stamp, tableLabel } from "./client";
import styles from "./reservations.module.css";
import tableStyles from "@/app/(protected)/tables/tables.module.css";

// The existing inbox DTO contains Zalo records only. Select a different adapter when another source ships.
const inboxSources = { zalo: { label: "Zalo", icon: "/icons/zalo.svg", analyze: analyzeZaloReservation, displayText: visibleZaloMessage } };
const source = inboxSources.zalo;
const inboxFilters = ["", "received", "linked", "quarantined", "dismissed"] as const satisfies readonly (InboxItem["status"] | "")[];
const activeInboxStatuses = ["received", "linked", "quarantined"] as const satisfies readonly InboxItem["status"][];
const inboxFilterPaths = {
  "": "M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01",
  received: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 7v5l3 2",
  linked: "M8 3v4M16 3v4M3 10h18M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM9 15l2 2 4-4",
  quarantined: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 7v6m0 4h.01",
  dismissed: "M4 4h16a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm1 5v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9m-9 4h4",
};
const inboxPeriods = [1, 7, 30] as const;
const summaryPaths = {
  visit: "M8 3v4m8-4v4M3 10h18M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z",
  guests: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-4M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm7-8a4 4 0 0 1 0 8",
  tables: "M3 10h18M5 10v9m14-9v9M5 6h14l2 4H3l2-4Z",
};

function inboxDateLabels(from: string, to: string, today: string, lang: "ko" | "vi") {
  const showYear = [from, to].some(date => date.slice(0, 4) !== today.slice(0, 4));
  const format = new Intl.DateTimeFormat(lang === "ko" ? "ko-KR" : "vi-VN", {
    timeZone: "UTC", month: "2-digit", day: "2-digit", ...(showYear ? { year: "numeric" } : {}),
  });
  const label = (date: string) => {
    const day = new Date(`${date}T00:00:00Z`);
    return Number.isNaN(day.getTime()) ? date : format.format(day).replace(/\s/g, "").replace(/\.$/, "");
  };
  return { start: label(from), end: from === to ? null : label(to) };
}

function inboxVisit(date: string | null, time: string | null, today: string, lang: "ko" | "vi") {
  return [date && inboxDateLabels(date, date, today, lang).start, time].filter(Boolean).join(" · ");
}

function InboxFacts({ visit, partySize, tableNames, tableText, requested, t }: {
  visit: string; partySize?: number | null; tableNames: string[]; tableText: string;
  requested?: boolean; t: ReservationCopy;
}) {
  const facts = {
    visit,
    guests: partySize ? t.guestCount.replace("{count}", String(partySize)) : "",
    tables: tableText,
  };
  return <span className={styles.inboxFacts}>
    {(["visit", "guests", "tables"] as const).map(key => (facts[key] || (key === "tables" && tableNames.length > 0)) ? (
      <span key={key} className={styles.inboxFact}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={summaryPaths[key]} />
        </svg>
        {key === "tables" && tableNames.length ? <span className={styles.inboxTableNames}>
          {requested ? <span>{t.inboxRequestedTables}</span> : null}
          {tableNames.map(name => <span key={name}>{tableLabel(name, t)}</span>)}
          {requested ? <span>· {facts.tables}</span> : null}
        </span> : <span>{facts[key]}</span>}
      </span>
    ) : null)}
  </span>;
}

export default function ReservationInbox({ t, lang, today, allowed, canRegister, tables, refreshKey, parentLoading, onSaved, onReservation, onUnauthorized,
  detailLinkId, onDetailLinkOpened }: {
  t: ReservationCopy; lang: "ko" | "vi"; today: string; allowed: boolean; canRegister: boolean; parentLoading: boolean;
  tables: ReservationTable[]; onSaved: (id: number, partial: boolean, review?: ReservationTableReview) => void;
  refreshKey: number; onReservation: (id: number) => void; onUnauthorized: () => void;
  detailLinkId?: number; onDetailLinkOpened: () => void;
}) {
  const [{ from, to }, setRange] = useState({ from: today, to: today });
  const [draftRange, setDraftRange] = useState<{ from: string; to: string } | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [status, setStatus] = useState<InboxItem["status"] | "">("");
  const [items, setItems] = useState<InboxItem[]>([]), [detail, setDetail] = useState<InboxDetail | null>(null);
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [note, setNote] = useState(""), [dismissing, setDismissing] = useState(false), [truncated, setTruncated] = useState(false);
  const request = useRef<AbortController | null>(null), detailRequest = useRef<AbortController | null>(null), lock = useRef(false);
  const messageButton = useRef<HTMLButtonElement | null>(null);
  const dateButton = useRef<HTMLButtonElement>(null);
  const filterButton = useRef<HTMLButtonElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const datePanelOpen = draftRange !== null;
  const panelOpen = datePanelOpen || filterOpen;
  const requestKey = `${from}:${to}:${status}:${refreshKey}`;
  const loading = settledKey !== requestKey;
  const inboxLoading = parentLoading || loading;
  useEffect(() => {
    if (!panelOpen) return;
    function dismissOnOutsidePointer(event: PointerEvent) {
      if (event.target instanceof Node && !controls.current?.contains(event.target)) {
        setDraftRange(null);
        setFilterOpen(false);
      }
    }
    document.addEventListener("pointerdown", dismissOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", dismissOnOutsidePointer);
  }, [panelOpen]);
  const load = useCallback(async () => {
    if (!allowed) return;
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    setSettledKey(null); setError(""); setItems([]);
    try {
      const queryStatus = status || activeInboxStatuses.join(",");
      const result = await reservationRequest<{ items: InboxItem[]; truncated: boolean }>(`/inbox?from=${from}&to=${to}&status=${queryStatus}`, { signal: controller.signal });
      if (!controller.signal.aborted) { setItems(result.items); setTruncated(result.truncated); }
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ReservationRequestError && e.status === 401) onUnauthorized(); else setError(errorText(e, t));
    } finally { if (!controller.signal.aborted) setSettledKey(requestKey); }
  }, [allowed, from, to, status, requestKey, t, onUnauthorized]);
  useEffect(() => { void load(); return () => request.current?.abort(); }, [load]);
  useEffect(() => () => detailRequest.current?.abort(), []);
  const open = useCallback(async (id: number) => {
    detailRequest.current?.abort(); const controller = new AbortController(); detailRequest.current = controller;
    setBusy(true); setError("");
    try {
      const result = await reservationRequest<InboxDetail>(`/inbox/${id}`, { signal: controller.signal });
      if (!controller.signal.aborted) { setDetail(result); setNote(""); setDismissing(false); }
    } catch (e) { if (!controller.signal.aborted) {
      if (e instanceof ReservationRequestError && e.status === 401) onUnauthorized(); else setError(errorText(e, t));
    } } finally { if (!controller.signal.aborted) setBusy(false); }
  }, [onUnauthorized, t]);
  useEffect(() => {
    if (!allowed || detailLinkId === undefined) return;
    void open(detailLinkId);
    onDetailLinkOpened();
  }, [allowed, detailLinkId, onDetailLinkOpened, open]);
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
  const linked = detail?.linkedReservations[0];
  const reservation = linked?.reservation;
  const purged = item?.piiPurged || reservation?.piiPurged || (item?.reservationSummary && "piiPurged" in item.reservationSummary);
  const analysis = item && !purged && item.status === "received" ? source.analyze(item) : null;
  const candidate = analysis?.candidate;
  const original = source.displayText(item?.originalText ?? "");
  const canReview = item && !purged && ["received", "quarantined"].includes(item.status);
  const sourceIcon = <Image className={styles.inboxSource} src={source.icon} alt={source.label} width={24} height={24} unoptimized />;
  const statusLabel = t.inboxStates[status];
  const businessDay = getBusinessDate();
  const tableNameById = new Map(tables.map(table => [table.id, table.name]));
  const visitLabel = (at: string) => {
    if (!Number.isFinite(Date.parse(at))) return "—";
    const { date, time } = visitParts(at);
    return inboxVisit(date, time, businessDay, lang);
  };
  const differentBusinessDay = (at: string, date: string) =>
    isDateKey(date) && Number.isFinite(Date.parse(at)) && visitParts(at).date !== date
      ? `${t.businessDay} ${inboxDateLabels(date, date, businessDay, lang).start}` : null;
  const assignedTables = (tableIds: string[]) => tableIds.flatMap(id => {
    const name = tableNameById.get(id);
    return name ? [name] : [];
  }).sort((a, b) => a.localeCompare(b, lang, { numeric: true }));
  const inboxBadge = (row: InboxItem, isPurged: boolean, needsReview: boolean) => <span className={styles.badge}
    data-state={isPurged ? "purged" : needsReview ? "quarantined" : row.status}>
    {isPurged ? t.inboxPurged : needsReview ? t.inboxNeedsReview : t.inboxStates[row.status]}
  </span>;
  const detailBusinessDay = reservation ? differentBusinessDay(reservation.reservedAt, reservation.businessDate) : null;
  const detailTableNames = reservation ? assignedTables(reservation.tables.map(table => table.tableId)) : [];
  const detailTablesUnknown = detail?.linkedTablesIncomplete || detailTableNames.length !== reservation?.tables.length;
  const reviewReason = (row: InboxItem) => row.quarantineReason
    ? t.quarantineReasons[row.quarantineReason as keyof typeof t.quarantineReasons] ?? row.quarantineReason : null;
  const dates = inboxDateLabels(from, to, businessDay, lang);
  const dateLabel = dates.end ? `${dates.start} – ${dates.end}` : dates.start;
  function applyRange(next: { from: string; to: string }) {
    setRange(current => current.from === next.from && current.to === next.to ? current : next);
  }
  function closePanels() { setDraftRange(null); setFilterOpen(false); }
  function closeDatePanel() { setDraftRange(null); dateButton.current?.focus(); }
  function closeDetail() { setDetail(null); setError(""); }
  return <section>
    <div className={styles.inboxFilters} ref={controls}
      onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) closePanels(); }}
      onKeyDown={event => {
        if (!panelOpen || event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        (filterOpen ? filterButton : dateButton).current?.focus();
        closePanels();
      }}>
      <button ref={filterButton} className={styles.inboxControl} type="button" aria-label={`${t.filter}: ${statusLabel}`}
        title={`${t.filter}: ${statusLabel}`} aria-expanded={filterOpen} aria-controls={filterOpen ? `${panelId}-status` : undefined}
        onClick={() => { setDraftRange(null); setFilterOpen(!filterOpen); }}>
        <span className={styles.inboxControlFace}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 6h16l-6 7v5l-4 2v-7z" />
          </svg>
        </span>
      </button>
      {filterOpen ? <div id={`${panelId}-status`} className={styles.inboxStatusPanel} role="group" aria-label={t.filter}>
        {inboxFilters.map(value => <div className={value === "dismissed" ? styles.inboxExcludedFilter : undefined} key={value}>
          <button type="button" aria-pressed={status === value} aria-label={t.inboxStates[value]}
            aria-describedby={`${panelId}-${value || "all"}`}
            onClick={() => { setStatus(value); setFilterOpen(false); filterButton.current?.focus(); }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={inboxFilterPaths[value]} />
            </svg>
            <span><strong>{t.inboxStates[value]}</strong>
              <small id={`${panelId}-${value || "all"}`}>{t.inboxStateDescriptions[value]}</small></span>
          </button>
        </div>)}
      </div> : null}
      <button className={styles.inboxControl} type="button" aria-label={t.refresh} title={t.refresh}
        disabled={loading || busy} onClick={() => { closePanels(); void load(); }}>
        <span className={styles.inboxControlFace}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M20 7v5h-5M4 17v-5h5" /><path d="M6.1 6.1a8 8 0 0 1 13.9 3.4M17.9 17.9a8 8 0 0 1-13.9-3.4" />
          </svg>
        </span>
      </button>
      <button ref={dateButton} className={styles.inboxControl} type="button"
        aria-label={`${t.inboxDateRange}: ${from === to ? from : `${from} – ${to}`}`}
        title={`${t.inboxDateRange}: ${dateLabel}`}
        aria-expanded={datePanelOpen} aria-controls={datePanelOpen ? `${panelId}-dates` : undefined}
        onClick={() => { setFilterOpen(false); setDraftRange(draftRange ? null : { from, to }); }}>
        <span className={styles.inboxControlFace}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 10h18" />
          </svg>
          <span className={styles.inboxRangeLabel}>
            <span>{dates.start}</span>{dates.end ? <><wbr /><span>–{dates.end}</span></> : null}
          </span>
        </span>
      </button>
      {draftRange ? <form id={`${panelId}-dates`} className={styles.inboxDatePanel} aria-label={t.inboxDateRange}
        onSubmit={event => { event.preventDefault(); applyRange(draftRange); closeDatePanel(); }}>
        <label>{t.inboxFrom}<input type="date" required value={draftRange.from}
          onChange={event => setDraftRange({ ...draftRange, from: event.target.value })} /></label>
        <label>{t.inboxTo}<input type="date" required min={draftRange.from} value={draftRange.to}
          onChange={event => setDraftRange({ ...draftRange, to: event.target.value })} /></label>
        <button className={styles.primary} type="submit">{t.inboxApplyRange}</button>
      </form> : null}
      <div className={styles.inboxPeriods} role="group" aria-label={t.inboxDateRange}>
        {inboxPeriods.map(days => <button key={days} className={styles.inboxControl} type="button"
          aria-pressed={to === businessDay && from === addStoreDays(businessDay, 1 - days)}
          onClick={() => {
            const end = getBusinessDate();
            closePanels();
            applyRange({ from: addStoreDays(end, 1 - days), to: end });
          }}><span className={styles.inboxControlFace}>{days}D</span></button>)}
      </div>
    </div>
    {error && !detail ? <p role="alert" className={styles.error}>{error}</p> : null}
    {inboxLoading ? <div role="status" className={tableStyles.loadingCard}>
      <span className={tableStyles.spinner} aria-hidden="true" /><span>{t.loading}</span>
    </div> : <>
      {truncated ? <p role="status">{t.limited}</p> : null}
      {!items.length && !error ? <p className={styles.empty}>{t.inboxEmpty}{status ? ` · ${statusLabel}` : ""}</p> : null}
      <div className={styles.cards}>{items.map(i => {
        const summary = i.reservationSummary;
        const isPurged = i.piiPurged || (summary !== undefined && "piiPurged" in summary);
        const pending = i.candidateSummary;
        const summaryTables = summary && !("piiPurged" in summary) ? assignedTables(summary.tableIds) : [];
        const current = summary && !("piiPurged" in summary) && i.reservationIds.length === 1
          && summaryTables.length === summary.tableIds.length ? summary : null;
        const reservationBusinessDay = current ? differentBusinessDay(current.reservedAt, current.businessDate) : null;
        const reservationStatus = current && current.status !== "confirmed" ? t.states[current.status] : null;
        return <button className={styles.inboxCard} type="button" key={i.id} disabled={busy}
          onClick={event => { messageButton.current = event.currentTarget; void open(i.id); }}>
          <span className={styles.inboxCardHeader}>
            {sourceIcon}<strong>{isPurged ? t.inboxId : current?.customerName || pending?.customerName || `${t.inboxId} #${i.id}`}</strong>
            {inboxBadge(i, isPurged, i.status === "received" && !pending)}
          </span>
          {!isPurged && current ? <>
            <InboxFacts visit={visitLabel(current.reservedAt)} partySize={current.partySize}
              tableNames={summaryTables} tableText={t.noTable} t={t} />
            {reservationStatus || reservationBusinessDay ? <span className={styles.inboxCardState}>
              {[reservationStatus, reservationBusinessDay].filter(Boolean).join(" · ")}
            </span> : null}
          </> : null}
          {!isPurged && i.status === "linked" && !current ? <small>{t.inboxNeedsCheck}</small> : null}
          {!isPurged && pending ? <InboxFacts
            visit={inboxVisit(pending.visitDate, pending.visitTime, businessDay, lang)}
            partySize={pending.partySize} tableNames={pending.requestedTables}
            tableText={t.inboxBeforeAssignment} requested t={t} /> : null}
          {!isPurged && reviewReason(i) ? <small>{reviewReason(i)}</small> : null}
          {i.deliveryCount > 1 ? <small>{t.duplicate} × {i.deliveryCount}</small> : null}
          {i.payloadMismatchCount > 0 ? <small>{t.mismatch}</small> : null}
        </button>;
      })}</div>
    </>}
    {item && detail ? <ReservationDialog title={t.inboxId} closeLabel={t.close} busy={busy} onClose={closeDetail} returnFocus={messageButton}
      inboxHeader={{ icon: sourceIcon, status: inboxBadge(item, !!purged, item.status === "received" && analysis?.intent !== "new") }}>
      {error ? <p role="alert" className={styles.error}>{error}</p> : null}
      {reservation && !purged ? <section className={styles.inboxRegistered}>
        <div className={styles.inboxRegisteredHeader}>
          <h3>{t.inboxRegistered}</h3>
          <span className={styles.badge} data-state={reservation.status}>{t.states[reservation.status]}</span>
        </div>
        <strong>{reservation.customerName}</strong>
        <InboxFacts visit={visitLabel(reservation.reservedAt)} partySize={reservation.partySize}
          tableNames={detailTablesUnknown ? [] : detailTableNames}
          tableText={detailTablesUnknown ? t.inboxNeedsCheck : t.noTable} t={t} />
        {detailBusinessDay ? <span className={styles.inboxCardState}>{detailBusinessDay}</span> : null}
        <button type="button" onClick={() => { closeDetail(); onReservation(reservation.id); }}>{t.inboxReservationDetails}</button>
      </section> : null}
      {!purged && item.status === "linked" && !reservation ? <p className={styles.notice}>{t.inboxNeedsCheck}</p> : null}
      <p className={styles.inboxMetadata}>{t.inboxId} #{item.id} · {t.received} {visitLabel(item.receivedAt)}
        {!purged && item.senderName ? <> / {item.senderName}</> : null}</p>
      {!purged && reviewReason(item) ? <p>{t.quarantine}: {reviewReason(item)}</p> : null}
      {purged ? <p className={styles.notice}>{t.purged}</p> : <details key={`${item.id}:${item.status}`}
        className={styles.inboxDisclosure} open>
        <summary>{t.original}</summary><pre className={styles.message}>{original.trim() ? original : "—"}</pre>
      </details>}
      {item.deliveryCount > 1 || item.payloadMismatchCount > 0 || (item.status === "quarantined" && item.reprocessCount > 0)
        ? <p className={styles.inboxMetadata}>{[
          item.deliveryCount > 1 ? `${t.duplicate} × ${item.deliveryCount}` : null,
          item.payloadMismatchCount > 0 ? `${t.mismatch} × ${item.payloadMismatchCount}` : null,
          item.status === "quarantined" && item.reprocessCount > 0 ? `${t.reprocessCount} ${item.reprocessCount}` : null,
        ].filter(Boolean).join(" · ")}</p> : null}
      {!purged && item.reviewNote ? <p className={styles.pre}>{t.reviewNote}: {item.reviewNote}</p> : null}
      {!purged && linked ? <details key={item.id} className={styles.inboxDisclosure}>
        <summary>{t.inboxHistory}</summary>
        {linked.events.length ? <ol className={styles.history}>{linked.events.map(e => {
          let actor = e.actorUserId == null ? null : `${t.staff} #${e.actorUserId}`;
          if (e.changes.systemActor === "reservation_auto") actor = t.autoRegistered;
          if (e.changes.systemActor === "reservation_pos") actor = t.posAutomatic;
          return <li key={e.id}>{t.events[e.type as keyof typeof t.events] ?? t.history}
            {actor ? <> · {actor}</> : null} · {stamp(e.createdAt, lang)}</li>;
        })}</ol> : <p className={styles.inboxMetadata}>{t.noHistory}</p>}
      </details> : null}
      {canRegister && candidate && "fields" in candidate ? <section className={styles.section} hidden={dismissing}>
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
