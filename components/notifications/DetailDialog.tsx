"use client";

import { useEffect, useId, useRef } from "react";
import type { ReactNode } from "react";
import { detailStyles as styles } from "./detail-styles";

/** The window of the notification center: focus and scroll come back, Escape and the backdrop close it unless it is busy. */
export function DetailDialog({ title, closeLabel, busy, onClose, footer, children }: {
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
