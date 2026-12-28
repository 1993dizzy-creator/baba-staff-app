"use client";

import type { CSSProperties, ReactNode } from "react";
import { reviewChevron, reviewRowStyles } from "@/components/payroll/PayrollReviewList";
import { extraWorkDialogText } from "@/lib/text/extra-work-review";

export type ExtraWorkEmployeeRow = { key: string; name: string; pending: number; stale: number;
  /** The only extra work of this employee: its own values instead of the count, and its approval beside the row. */ single?: { lines: readonly string[]; approve: ReactNode } | null };

/** Employees with extra work to decide, as in PayrollReviewList: one full-width row each, the name over its counts. */
export function ExtraWorkEmployeeList({ rows, lang, disabled = false, onOpen }: {
  rows: readonly ExtraWorkEmployeeRow[]; lang: "ko" | "vi"; disabled?: boolean; onOpen: (key: string) => void;
}) {
  const t = extraWorkDialogText[lang];
  return <ul data-extra-work-employees style={styles.list}>{rows.map((row, index) => {
    const lines = row.single?.lines ?? [[row.pending > 0 && `${t.pending} ${row.pending}`, row.stale > 0 && `${t.stale} ${row.stale}`].filter(Boolean).join(" · ")];
    return <li key={row.key} style={index > 0 ? styles.next : styles.item}><div style={reviewRowStyles.beside}>
      <button type="button" style={reviewRowStyles.move} disabled={disabled} aria-haspopup="dialog" aria-label={`${row.name} · ${lines.join(" · ")}`} onClick={() => onOpen(row.key)}>
        <span style={reviewRowStyles.copy}><strong style={reviewRowStyles.name}>{row.name}</strong>{lines.map(line => <span key={line} style={reviewRowStyles.reason}>{line}</span>)}</span>
        {reviewChevron}
      </button>
      {row.single?.approve}
    </div></li>;
  })}</ul>;
}

// Also used outside a banner, so the list brings its own separator (in the banner's colour where there is one).
const item = { minWidth: 0, padding: "3px 0" } satisfies CSSProperties;
const styles = {
  list: { listStyle: "none", margin: 0, padding: 0, minWidth: 0, fontSize: 13 },
  item, next: { ...item, borderTop: "1px solid var(--banner-border, #e2e8f0)" },
} satisfies Record<string, CSSProperties>;
