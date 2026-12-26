import { visitParts } from "@/lib/reservations/policy";
import type { Reservation, ReservationTable } from "@/lib/reservations/types";
import type { ReservationCopy } from "@/lib/text/reservations";
import ReservationSourceIcon from "./ReservationSourceIcon";
import { clock, tableLabel } from "./client";
import styles from "./reservations.module.css";

export default function ReservationRows({ items, tables, t, schedule, busy, canConfirm, onSelect, onConfirm }: {
  items: Reservation[]; tables: ReservationTable[]; t: ReservationCopy; schedule: boolean; busy: boolean; canConfirm: boolean;
  onSelect: (id: number) => void; onConfirm: (r: Reservation) => void;
}) {
  return <div className={styles.cards}>{items.map(r => {
    const { date: visit } = visitParts(r.reservedAt);
    const crossesBusinessDay = visit !== r.businessDate;
    const assigned = r.tables.map(link => tableLabel(tables.find(v => v.id === link.tableId)?.name ?? "—", t));
    return <article key={r.id} className={styles.card}>
      <button type="button" className={styles.cardMain} disabled={busy} onClick={() => onSelect(r.id)} aria-label={`${t.detail} #${r.id}`}>
        <div className={styles.cardTitle}>
          <span className={styles.cardTime}><time dateTime={r.reservedAt}>{clock(r.reservedAt)}</time><ReservationSourceIcon source={r.source} /></span>
          <strong title={r.customerName || undefined}>{r.customerName || `#${r.id}`}</strong>
          <span className={styles.badge} data-state={r.status}>{t.states[r.status]}</span>
        </div>
        <div className={styles.cardMeta}>
          <span className={styles.cardMetaItem}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" aria-hidden="true">
              <circle cx="6" cy="5" r="2.25" /><path d="M1.5 13v-1a3 3 0 0 1 3-3h3a3 3 0 0 1 3 3v1m.5-10a2 2 0 0 1 0 4m1 2a2.5 2.5 0 0 1 2.5 2.5V13" />
            </svg>
            {t.guestCount.replace("{count}", String(r.partySize))}
          </span>
          <span className={styles.cardMetaItem}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" aria-hidden="true">
              <rect x="1.5" y="4" width="13" height="4" rx="1" /><path d="M4 8v5m8-5v5" />
            </svg>
            <span>{assigned.join(", ") || t.noTable}</span>
          </span>
          {schedule || crossesBusinessDay ? <span>{t.businessDay} {r.businessDate}</span> : null}
          {crossesBusinessDay ? <span>{t.visitDay} {visit}</span> : null}
        </div>
      </button>
      {r.status === "pending" && canConfirm ? <button type="button" className={styles.confirmButton} disabled={busy} onClick={() => onConfirm(r)}>{t.confirm}</button> : null}
    </article>;
  })}</div>;
}
