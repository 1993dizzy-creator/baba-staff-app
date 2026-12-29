"use client";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useLanguage } from "@/lib/language-context";
import { getBusinessDate } from "@/lib/common/business-time";
import { isId, monthWindow } from "@/lib/reservations/policy";
import { reservationStatuses, type Reservation, type ReservationList, type ReservationTableReview } from "@/lib/reservations/types";
import { reservationText } from "@/lib/text/reservations";
import { tablesHomeText } from "@/lib/text/tables-home";
import ReservationRows from "@/components/reservations/ReservationRows";
import ReservationForm from "@/components/reservations/ReservationForm";
import ReservationDetail from "@/components/reservations/ReservationDetail";
import ReservationInbox from "@/components/reservations/ReservationInbox";
import { reservationRequest, ReservationRequestError, errorText } from "@/components/reservations/client";
import styles from "@/components/reservations/reservations.module.css";
import { useTablesReadContext } from "../TablesReadProvider";
import tableStyles from "../tables.module.css";

type Modal = { kind: "detail"; id: number; partial?: boolean; review?: ReservationTableReview } | { kind: "form"; existing?: Reservation };
type DetailLink = { kind: "reservation" | "inbox"; id: number };

function ReservationDetailLink({ onOpen }: { onOpen: (link: DetailLink) => void }) {
  const query = useSearchParams();
  const reservation = query.get("reservationId"), inbox = query.get("inboxId");
  useEffect(() => {
    const value = reservation ?? inbox;
    if (value && !(reservation && inbox) && /^[1-9]\d*$/.test(value) && isId(Number(value))) {
      onOpen({ kind: reservation ? "reservation" : "inbox", id: Number(value) });
    }
  }, [reservation, inbox, onOpen]);
  return null;
}
export default function ReservationsPage() {
  const { scope } = useTablesReadContext();
  return scope === null ? null : <ReservationsContent key={scope} />;
}

function ReservationsContent() {
  const { lang } = useLanguage(); const t = reservationText[lang]; const router = useRouter();
  const { scope, readReservations, invalidateReservations, reservationRead } = useTablesReadContext();
  const [tab, setTab] = useState<"today" | "inbox" | "schedule">("today");
  const [today, setToday] = useState(() => getBusinessDate());
  const [month, setMonth] = useState(() => getBusinessDate().slice(0, 7));
  const [view, setView] = useState<"calendar" | "list">("calendar"), [day, setDay] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [data, setData] = useState<ReservationList | null>(null);
  const [modal, setModal] = useState<Modal | null>(null);
  const [inboxDetailId, setInboxDetailId] = useState<number | undefined>();
  const openDetailLink = useCallback(({ kind, id }: DetailLink) => {
    if (kind === "inbox") {
      setTab("inbox"); setModal(null); setInboxDetailId(id);
    } else {
      setTab("today"); setInboxDetailId(undefined); setModal({ kind: "detail", id });
    }
  }, []);
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const request = useRef<AbortController | null>(null), lock = useRef(false);
  const calendarWindow = monthWindow(month);
  const requestKey = `${tab}:${month}:${status}`;
  const loading = settledKey !== requestKey;
  const unauthorized = useCallback(() => { setData(null); setModal(null); router.replace("/login"); }, [router]);
  const load = useCallback(async (force = true) => {
    if (scope === null) return;
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    setSettledKey(null); setError("");
    try {
      const range = tab === "schedule" ? monthWindow(month) : null;
      const query = range ? `?from=${range.from}&to=${range.to}&status=${status}` : "";
      const result = range ? await reservationRequest<ReservationList>(query, { signal: controller.signal }) : await readReservations(force);
      if (result.today !== getBusinessDate()) throw Error("reservation_day_changed");
      if (!controller.signal.aborted) { setData(result); setToday(result.today); }
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ReservationRequestError && e.status === 401) unauthorized();
      else { setData(null); setModal(null); setError(errorText(e, t)); }
    } finally { if (!controller.signal.aborted) setSettledKey(requestKey); }
  }, [tab, month, status, requestKey, t, unauthorized, readReservations, scope]);
  useEffect(() => {
    void load(false); const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, 60000);
    return () => { request.current?.abort(); clearInterval(timer); };
  }, [load]);
  const refreshAfterChange = () => {
    invalidateReservations();
    return load();
  };
  const select = (id: number) => setModal({ kind: "detail", id });
  const saved = (id: number, partial: boolean, review?: ReservationTableReview) => {
    setModal({ kind: "detail", id, partial, review }); setRefreshKey(v => v + 1); void refreshAfterChange();
  };
  async function confirm(r: Reservation) {
    if (lock.current) return; lock.current = true; setBusy(true); setError("");
    try {
      await reservationRequest(`/${r.id}/confirm`, { method: "POST", body: JSON.stringify({ expectedVersion: r.version }) });
      await refreshAfterChange();
    } catch (e) {
      if (e instanceof ReservationRequestError && e.status === 401) unauthorized();
      else { if (e instanceof ReservationRequestError && e.status === 409) await refreshAfterChange(); setError(errorText(e, t)); }
    } finally { lock.current = false; setBusy(false); }
  }
  const expiredToday = tab === "today" && data !== null && (reservationRead?.state !== "ready" || reservationRead.data !== data);
  const currentData = loading || expiredToday ? null : data;
  const allItems = currentData?.items ?? [];
  const shown = allItems.filter(r => tab !== "schedule" || (day ? r.businessDate === day : r.businessDate.startsWith(month)));
  return <main className={styles.page} lang={lang}>
    <h1 className={styles.srOnly}>{t.title}</h1>
    <div className={styles.tabRow}>
      <nav className={styles.tabs} aria-label={t.title}>{(["today", "inbox", "schedule"] as const).map(key => <button key={key} aria-current={tab === key ? "page" : undefined}
        disabled={busy} onClick={() => { setTab(key); setDay(null); }}><span>{t[key]}</span></button>)}</nav>
      <button className={styles.createButton} type="button" aria-label={t.create}
        disabled={!data?.permissions.manage || loading || busy} onClick={() => setModal({ kind: "form" })}>
        <span className={styles.createFace}>
          <span className={styles.createIcon} aria-hidden="true">+</span>
          <span className={styles.createLabel}>{t.create}</span>
        </span>
      </button>
    </div>
    {tab === "today" ? <>
      <div className={styles.overviewBar}>
        <dl className={styles.summary}>{(["total", "pending", "guests"] as const).map(key => <div key={key}>
          <dt>{key === "total" ? t.summaryTotal : t[key]}</dt>
          <dd aria-describedby={key === "guests" ? "reservation-guest-count" : undefined}>
            {currentData ? `${currentData.summary[key]}${t.summaryUnits[key]}` : "—"}
          </dd>
        </div>)}</dl>
        <button className={styles.refresh} type="button" aria-label={t.refresh} title={t.refresh} disabled={loading || busy} onClick={() => void load()}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M20 7v5h-5M4 17v-5h5" /><path d="M6.1 6.1a8 8 0 0 1 13.9 3.4M17.9 17.9A8 8 0 0 1 4 14.5" />
          </svg>
        </button>
      </div>
      <p id="reservation-guest-count" className={styles.srOnly}>{t.activeGuests}</p>
    </> : null}
    {error ? <p role="alert" className={styles.error}>{error} <button disabled={loading} onClick={() => void load()}>{t.retry}</button></p> : null}
    {loading && (tab !== "inbox" || !data) ? <div role="status" className={tableStyles.loadingCard}>
      <span className={tableStyles.spinner} aria-hidden="true" /><span>{t.loading}</span>
    </div> : null}
    {expiredToday && !loading && !error ? <p role="status">{tablesHomeText[lang].reservationsStale}</p> : null}
    {currentData?.truncated ? <p className={styles.notice}>{t.limited}</p> : null}
    <Suspense fallback={null}><ReservationDetailLink onOpen={openDetailLink} /></Suspense>
    {tab === "inbox" && data ? <ReservationInbox key={lang} t={t} lang={lang} today={today} allowed={data.permissions.inbox} refreshKey={refreshKey} parentLoading={loading}
      detailLinkId={inboxDetailId} onDetailLinkOpened={() => setInboxDetailId(undefined)}
      canRegister={data.permissions.manage} tables={data.tables} onSaved={saved} onReservation={select} onUnauthorized={unauthorized} /> : <>
      {tab === "schedule" ? <section className={styles.schedule}>
        <div className={styles.filters}><label>{t.date}<input type="month" value={month} onChange={e => { if (/^\d{4}-\d{2}$/.test(e.target.value)) { setMonth(e.target.value); setDay(null); } }} /></label>
          <label>{t.status}<select value={status} onChange={e => setStatus(e.target.value)}><option value="">{t.allStatuses}</option>
            {reservationStatuses.map(s => <option key={s} value={s}>{t.states[s]}</option>)}</select></label>
          <div className={styles.segment}><button aria-pressed={view === "calendar"} onClick={() => setView("calendar")}>{t.calendar}</button>
            <button aria-pressed={view === "list"} onClick={() => setView("list")}>{t.list}</button></div></div>
        {view === "calendar" ? <><p className={styles.muted}>{t.selectDay} · {t.bookingDayCutoff}</p><div className={styles.calendar}>
          {t.weekdays.map(s => <span key={s} className={styles.weekday}>{s}</span>)}
          {calendarWindow.days.map(date => {
            const items = allItems.filter(r => r.businessDate === date);
            return <button key={date} className={styles.day} data-outside={!date.startsWith(month)} aria-pressed={day === date}
              aria-label={currentData ? `${date} · ${items.length} ${t.total}` : date} onClick={() => setDay(date)}><span>{Number(date.slice(8))}</span>
              {items.length ? <strong>{items.length}</strong> : null}</button>;
          })}</div>{day ? <div className={styles.daySelection}><strong>{day} · {t.businessDay}</strong><button onClick={() => setDay(null)}>{t.clearDay}</button></div> : null}</> : null}
      </section> : null}
      {currentData && !shown.length && !error ? <p className={tab === "today" ? styles.todayEmpty : styles.empty}>
        {tab === "today" ? t.todayEmpty : t.empty}
      </p> : null}
      {currentData ? <ReservationRows items={shown} tables={currentData.tables} t={t} schedule={tab === "schedule"} busy={busy} canConfirm={currentData.permissions.confirm} onSelect={select} onConfirm={r => void confirm(r)} /> : null}
    </>}
    {modal?.kind === "form" && data?.permissions.manage ? <ReservationForm key={modal.existing?.id ?? "manual"} t={t} tables={data.tables} today={today}
      existing={modal.existing} onClose={() => { setModal(null); void load(); }} onUnauthorized={unauthorized} onSaved={saved} /> : null}
    {modal?.kind === "detail" && data ? <ReservationDetail key={modal.id} id={modal.id} t={t} lang={lang} tables={data.tables} permissions={data.permissions}
      partial={modal.partial === true} initialReview={modal.review} onClose={() => setModal(null)} onEdit={existing => setModal({ kind: "form", existing })}
      onChanged={() => void refreshAfterChange()} onUnauthorized={unauthorized} /> : null}
  </main>;
}
