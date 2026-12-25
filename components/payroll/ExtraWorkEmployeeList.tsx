"use client";

import type { CSSProperties } from "react";
import { extraWorkDialogText } from "@/lib/text/extra-work-review";

export type ExtraWorkEmployeeRow = { key: string; name: string; pending: number; stale: number };

/** BABA-NOTIFICATION-11-B2: employees with extra work to decide, two per line. Names and counts wrap, never clipped. */
export function ExtraWorkEmployeeList({ rows, lang, disabled = false, onOpen }: {
  rows: readonly ExtraWorkEmployeeRow[]; lang: "ko" | "vi"; disabled?: boolean; onOpen: (key: string) => void;
}) {
  const t = extraWorkDialogText[lang];
  return <ul data-extra-work-employees style={styles.list}>{rows.map((row) => {
    const counts = [row.pending > 0 && `${t.pending} ${row.pending}`, row.stale > 0 && `${t.stale} ${row.stale}`].filter(Boolean).join(" · ");
    return <li key={row.key} style={styles.item}>
      <button type="button" style={styles.button} disabled={disabled} aria-haspopup="dialog" aria-label={`${row.name} · ${counts}`} onClick={() => onOpen(row.key)}>
        <strong style={styles.name}>{row.name}</strong>
        <span style={styles.counts}>{counts}</span>
      </button>
    </li>;
  })}</ul>;
}

const styles = {
  list: { listStyle: "none", margin: 0, padding: 0, minWidth: 0, display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 6 },
  item: { minWidth: 0, display: "grid" },
  button: {
    minWidth: 0, minHeight: 40, boxSizing: "border-box", display: "flex", flexWrap: "wrap", alignItems: "center", alignContent: "center", gap: "0 6px",
    padding: "4px 8px", border: "1px solid #e2e8f0", borderRadius: 8, background: "#fff", color: "#111827", font: "inherit", fontSize: 13,
    lineHeight: 1.35, textAlign: "start", cursor: "pointer", overflowWrap: "anywhere",
  },
  name: { minWidth: 0, fontWeight: 700, overflowWrap: "anywhere" },
  counts: { minWidth: 0, fontSize: 12, fontWeight: 650, color: "#b45309", fontVariantNumeric: "tabular-nums", wordBreak: "keep-all" },
} satisfies Record<string, CSSProperties>;
