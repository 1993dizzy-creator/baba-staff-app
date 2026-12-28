"use client";

import type { CSSProperties } from "react";
import { reviewChevron, reviewRowStyles } from "@/components/payroll/PayrollReviewList";
import { extraWorkDialogText } from "@/lib/text/extra-work-review";

export type ExtraWorkEmployeeRow = { key: string; name: string; pending: number; stale: number };

/** Employees with extra work to decide, as in PayrollReviewList: one full-width row each, the name over its counts. */
export function ExtraWorkEmployeeList({ rows, lang, disabled = false, onOpen }: {
  rows: readonly ExtraWorkEmployeeRow[]; lang: "ko" | "vi"; disabled?: boolean; onOpen: (key: string) => void;
}) {
  const t = extraWorkDialogText[lang];
  return <ul data-extra-work-employees style={styles.list}>{rows.map((row, index) => {
    const counts = [row.pending > 0 && `${t.pending} ${row.pending}`, row.stale > 0 && `${t.stale} ${row.stale}`].filter(Boolean).join(" · ");
    return <li key={row.key} style={index > 0 ? styles.next : styles.item}>
      <button type="button" style={reviewRowStyles.move} disabled={disabled} aria-haspopup="dialog" aria-label={`${row.name} · ${counts}`} onClick={() => onOpen(row.key)}>
        <span style={reviewRowStyles.copy}><strong style={reviewRowStyles.name}>{row.name}</strong><span style={reviewRowStyles.reason}>{counts}</span></span>
        {reviewChevron}
      </button>
    </li>;
  })}</ul>;
}

// Also used outside a banner, so the list brings its own separator (in the banner's colour where there is one).
const item = { minWidth: 0, padding: "3px 0" } satisfies CSSProperties;
const styles = {
  list: { listStyle: "none", margin: 0, padding: 0, minWidth: 0, fontSize: 13 },
  item, next: { ...item, borderTop: "1px solid var(--banner-border, #e2e8f0)" },
} satisfies Record<string, CSSProperties>;
