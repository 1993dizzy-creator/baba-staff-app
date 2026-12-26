import { BUSINESS_TIME_ZONE } from "@/lib/common/business-time";
import type { Reservation, ReservationTable } from "@/lib/reservations/types";
import type { ReservationCopy } from "@/lib/text/reservations";
import ReservationSourceIcon from "./ReservationSourceIcon";
import { clock, tableLabel } from "./client";
import styles from "./reservations.module.css";

const visitDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: BUSINESS_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
});

export default function ReservationRows({ items, tables, t, schedule, busy, canConfirm, onSelect, onConfirm }: {
  items: Reservation[]; tables: ReservationTable[]; t: ReservationCopy; schedule: boolean; busy: boolean; canConfirm: boolean;
  onSelect: (id: number) => void; onConfirm: (r: Reservation) => void;
}) {
  return <div className={styles.cards}>{items.map(r => {
    const visit = visitDate.format(new Date(r.reservedAt));
    const crossesBusinessDay = visit !== r.businessDate;
    const assigned = r.tables.map(link => tableLabel(tables.find(v => v.id === link.tableId)?.name ?? "—", t));
    return <article key={r.id} className={styles.card}>
      <button type="button" className={styles.cardMain} disabled={busy} onClick={() => onSelect(r.id)} aria-label={`${t.detail} #${r.id}`}>
        <div className={styles.cardTitle}>
          <span className={styles.cardTime}><time dateTime={r.reservedAt}>{clock(r.reservedAt)}</time><ReservationSourceIcon source={r.source} /></span>
          <strong>{r.customerName || `#${r.id}`}</strong>
          <span className={styles.badge} data-state={r.status}>{t.states[r.status]}</span>
        </div>
        <div className={styles.cardMeta}>
          <span>{t.guestCount.replace("{count}", String(r.partySize))}</span>
          <span>{assigned.join(", ") || t.noTable}</span>
          {schedule || crossesBusinessDay ? <span>{t.businessDay} {r.businessDate}</span> : null}
          {crossesBusinessDay ? <span>{t.visitDay} {visit}</span> : null}
        </div>
      </button>
      {r.status === "pending" && canConfirm ? <button type="button" className={styles.confirmButton} disabled={busy} onClick={() => onConfirm(r)}>{t.confirm}</button> : null}
    </article>;
  })}</div>;
}
