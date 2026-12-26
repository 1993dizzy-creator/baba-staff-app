"use client";
import { useEffect, useId, useRef, type RefObject } from "react";
import styles from "./reservations.module.css";

export default function ReservationDialog({ title, closeLabel, onClose, busy = false, children, inboxHeader, detailHeader, returnFocus }: {
  title: string; closeLabel: string; onClose: () => void; busy?: boolean; children: React.ReactNode;
  inboxHeader?: { icon: React.ReactNode; status: React.ReactNode };
  detailHeader?: { icon: React.ReactNode; refresh: React.ReactNode };
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const el = ref.current; const previous = returnFocus?.current ?? document.activeElement as HTMLElement | null;
    el?.showModal(); const overflow = document.body.style.overflow; document.body.style.overflow = "hidden";
    return () => { el?.close(); document.body.style.overflow = overflow; previous?.focus(); };
  }, [returnFocus]);
  return <dialog ref={ref} className={inboxHeader ? `${styles.dialog} ${styles.inboxDialog}` : styles.dialog} aria-labelledby={titleId} onCancel={event => {
    event.preventDefault(); if (!busy) onClose();
  }}>{inboxHeader ? <header className={styles.inboxDialogHeader}>
    {inboxHeader.icon}<h2 id={titleId}>{title}</h2>{inboxHeader.status}
    <button type="button" aria-label={closeLabel} disabled={busy} onClick={onClose}>×</button>
  </header> : <header className={detailHeader ? `${styles.dialogHeader} ${styles.detailDialogHeader}` : styles.dialogHeader}>
    {detailHeader?.icon}<h2 id={titleId}>{title}</h2>{detailHeader?.refresh}
    <button className={detailHeader ? styles.detailClose : undefined} type="button" aria-label={detailHeader ? closeLabel : undefined}
      disabled={busy} onClick={onClose}>{detailHeader ? "×" : closeLabel}</button>
  </header>}{children}</dialog>;
}
