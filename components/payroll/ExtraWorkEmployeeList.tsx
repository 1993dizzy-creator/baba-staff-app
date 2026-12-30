"use client";

import type { CSSProperties, ReactNode } from "react";
import { reviewChevron, reviewRowStyles } from "@/components/payroll/PayrollReviewList";
import { extraWorkDialogText } from "@/lib/text/extra-work-review";

export type ExtraWorkEmployeeRow = { key: string; name: string; pending: number; stale: number;
  /** The only extra work of this employee: its own values instead of the count. `decide`: its buttons, when it is decided here; the window is then not offered. */
  single?: { time: string; lines: readonly string[]; decide: ReactNode } | null };

/** Employees with extra work to decide, as in PayrollReviewList: one full-width row each, the name over its counts. */
export function ExtraWorkEmployeeList({ rows, lang, disabled = false, onOpen }: {
  rows: readonly ExtraWorkEmployeeRow[]; lang: "ko" | "vi"; disabled?: boolean; onOpen: (key: string) => void;
}) {
  const t = extraWorkDialogText[lang];
  return <ul data-extra-work-employees style={styles.list}>{rows.map((row, index) => {
    const lines = row.single?.lines ?? [[row.pending > 0 && `${t.pending} ${row.pending}`, row.stale > 0 && `${t.stale} ${row.stale}`].filter(Boolean).join(" · ")];
    const copy = <span style={reviewRowStyles.copy}><strong style={reviewRowStyles.name}>{row.name}{row.single ? <span style={styles.time}> · {row.single.time}</span> : null}</strong>
      {lines.map(line => <span key={line} style={reviewRowStyles.reason}>{line}</span>)}</span>;
    if (row.single?.decide) return <li key={row.key} style={index > 0 ? styles.next : styles.item}><div data-extra-work-direct style={styles.direct}>{copy}{row.single.decide}</div></li>;
    return <li key={row.key} style={index > 0 ? styles.next : styles.item}><div style={reviewRowStyles.beside}>
      <button type="button" style={reviewRowStyles.move} disabled={disabled} aria-haspopup="dialog" aria-label={[row.name, row.single?.time, ...lines].filter(Boolean).join(" · ")} onClick={() => onOpen(row.key)}>
        {copy}
        {reviewChevron}
      </button>
    </div></li>;
  })}</ul>;
}

// Also used outside a banner, so the list brings its own separator (in the banner's colour where there is one).
const item = { minWidth: 0, padding: "3px 0" } satisfies CSSProperties;
const styles = {
  list: { listStyle: "none", margin: 0, padding: 0, minWidth: 0, fontSize: 13 },
  time: { whiteSpace: "nowrap" },
  direct: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0, minHeight: 44 },
  item, next: { ...item, borderTop: "1px solid var(--banner-border, #e2e8f0)" },
} satisfies Record<string, CSSProperties>;
