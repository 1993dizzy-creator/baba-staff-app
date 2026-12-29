"use client";

import Link from "next/link";
import EmployeeName from "@/components/employee/EmployeeName";
import type { CSSProperties, ReactNode } from "react";

export type PayrollReviewRow = { userId: number; name: string; /** See EmployeeName. */ nameMarked?: boolean; lines: { key: string; label: string; href: string | null; onOpen?: () => void; dialog?: boolean; disabled?: boolean;
  /** Lines shown instead of the label, and what stands beside the row as a target of its own. */ shown?: readonly string[]; aside?: ReactNode }[] };
type Line = PayrollReviewRow["lines"][number];

/** The arrow and the row are shared with the extra-work list: a full-width target of at least 44px, the name over its reason. */
export const reviewChevron = <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
  aria-hidden="true" style={{ flex: "none", color: "#94a3b8" }}><path d="m9 6 6 6-6 6" /></svg>;

function Move({ line, name, children }: { line: Line; name: string; children: ReactNode }) {
  const content = <><span style={styles.copy}>{children}</span>{reviewChevron}</>;
  const label = `${name} · ${line.label}`;
  const move = line.href ? <Link href={line.href} prefetch={false} style={styles.move} aria-label={label}>{content}</Link>
    : <button type="button" style={styles.move} disabled={line.disabled} aria-label={label} aria-haspopup={line.dialog ? "dialog" : undefined} onClick={line.onOpen}>{content}</button>;
  return line.aside ? <div style={styles.beside}>{move}{line.aside}</div> : move;
}
const Reason = ({ line }: { line: Line }) => (line.shown ?? [line.label]).map(text => <span key={text} data-review-line style={styles.reason}>{text}</span>);

/** BABA-NOTIFICATION-11-B3-C-UI: one row per employee. A single reason makes the whole row the way to settle it; several get a way each. */
export function PayrollReviewList({ rows, children }: { rows: readonly PayrollReviewRow[]; children?: ReactNode }) {
  return <ul data-work-detail="list" style={styles.list}>
    {children}
    {rows.map(({ userId, name, nameMarked, lines }) => <li key={userId} data-work-detail="item" data-review-user={userId} style={styles.row}>
      {lines.length === 1
        ? <Move line={lines[0]} name={name}><strong style={styles.name}><EmployeeName name={name} marked={nameMarked} /></strong><Reason line={lines[0]} /></Move>
        : <><strong style={styles.name}><EmployeeName name={name} marked={nameMarked} /></strong>
          <ul style={styles.reasons}>{lines.map(line => <li key={line.key}><Move line={line} name={name}><Reason line={line} /></Move></li>)}</ul></>}
    </li>)}
  </ul>;
}

export const reviewRowStyles = {
  move: {
    display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, width: "100%", minWidth: 0, minHeight: 44, boxSizing: "border-box",
    padding: 0, border: 0, background: "none", color: "inherit", font: "inherit", textAlign: "start", textDecoration: "none", cursor: "pointer",
  },
  beside: { display: "flex", alignItems: "center", gap: 8, minWidth: 0 },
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
