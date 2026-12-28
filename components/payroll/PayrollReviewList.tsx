"use client";

import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";

export type PayrollReviewRow = { userId: number; name: string; lines: { key: string; label: string; href: string | null; onOpen?: () => void; dialog?: boolean }[] };
type Line = PayrollReviewRow["lines"][number];

/** The arrow and the row are shared with the extra-work list: a full-width target of at least 44px, the name over its reason. */
export const reviewChevron = <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
  aria-hidden="true" style={{ flex: "none", color: "#94a3b8" }}><path d="m9 6 6 6-6 6" /></svg>;

function Move({ line, name, children }: { line: Line; name: string; children: ReactNode }) {
  const content = <><span style={styles.copy}>{children}</span>{reviewChevron}</>;
  const label = `${name} · ${line.label}`;
  return line.href ? <Link href={line.href} prefetch={false} style={styles.move} aria-label={label}>{content}</Link>
    : <button type="button" style={styles.move} aria-label={label} aria-haspopup={line.dialog ? "dialog" : undefined} onClick={line.onOpen}>{content}</button>;
}

/** BABA-NOTIFICATION-11-B3-C-UI: one row per employee. A single reason makes the whole row the way to settle it; several get a way each. */
export function PayrollReviewList({ rows, children }: { rows: readonly PayrollReviewRow[]; children?: ReactNode }) {
  return <ul data-work-detail="list" style={styles.list}>
    {children}
    {rows.map(({ userId, name, lines }) => <li key={userId} data-work-detail="item" data-review-user={userId} style={styles.row}>
      {lines.length === 1
        ? <Move line={lines[0]} name={name}><strong style={styles.name}>{name}</strong><span data-review-line style={styles.reason}>{lines[0].label}</span></Move>
        : <><strong style={styles.name}>{name}</strong>
          <ul style={styles.reasons}>{lines.map(line => <li key={line.key}><Move line={line} name={name}><span data-review-line style={styles.reason}>{line.label}</span></Move></li>)}</ul></>}
    </li>)}
  </ul>;
}

export const reviewRowStyles = {
  move: {
    display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, width: "100%", minWidth: 0, minHeight: 44, boxSizing: "border-box",
    padding: 0, border: 0, background: "none", color: "inherit", font: "inherit", textAlign: "start", textDecoration: "none", cursor: "pointer",
  },
  copy: { display: "grid", minWidth: 0, lineHeight: 1.45 },
  name: { minWidth: 0, fontWeight: 700, color: "#111827", overflowWrap: "anywhere" },
  reason: { minWidth: 0, color: "#b45309", fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" },
} satisfies Record<string, CSSProperties>;

const styles = {
  ...reviewRowStyles,
  list: { gap: 6 },
  row: { gap: 0, paddingTop: 6 },
  reasons: { listStyle: "none", margin: 0, padding: 0, display: "grid" },
} satisfies Record<string, CSSProperties>;
