import type { MouseEventHandler } from "react";
import { compactLedgerMoney } from "@/lib/ledger/dashboard-money";
import styles from "./ledger-dashboard.module.css";

type Row = { label: string; amount: number | null; total?: boolean; onClick?: MouseEventHandler<HTMLButtonElement> };

export function Waterfall({ title, rows }: { title: string; rows: Row[] }) {
  let running: number | null = 0;
  const bars: Array<Row & { start: number | null; end: number | null }> = [];
  for (const row of rows) {
    const start: number | null = row.total ? 0 : running;
    const end: number | null = row.amount === null || start === null ? null : start + row.amount;
    bars.push({ ...row, start, end });
    running = end;
  }
  const bounds = bars.flatMap(({ start, end }) => end === null || start === null ? [] : [start, end]);
  const low = Math.min(0, ...bounds);
  const high = Math.max(0, ...bounds);
  const percent = (value: number) => (value - low) / (high - low || 1) * 100;
  return <section className={styles.reportCard}>
    <h2 className={styles.sectionTitle}>{title}</h2>
    <ol className={styles.chartList} style={{ "--zero": `${percent(0)}%` } as React.CSSProperties}>
      {bars.map(({ label, amount, total, start, end }) => <li key={label}>
        <div className={styles.chartLabel}><span>{label}</span><strong>{!total && amount !== null && amount > 0 ? "+" : ""}{compactLedgerMoney(amount)}</strong></div>
        <div className={styles.chartTrack} aria-hidden="true">
          {start !== null && end !== null && <span data-tone={total ? "total" : end < start ? "down" : "up"}
            style={{ insetInlineStart: `${percent(Math.min(start, end))}%`, width: `${Math.abs(percent(end) - percent(start))}%` }} />}
        </div>
      </li>)}
    </ol>
  </section>;
}

export function Composition({ title, rows, empty }: { title: string; rows: Row[]; empty: string }) {
  const max = Math.max(1, ...rows.map(row => Math.abs(row.amount ?? 0)));
  return <section className={styles.reportCard}>
    <h2 className={styles.sectionTitle}>{title}</h2>
    {rows.length ? <ul className={styles.chartList}>{rows.map(({ label, amount, onClick }, index) => {
      const bar = <>
        <span className={styles.chartLabel}><span>{label}</span><strong>{compactLedgerMoney(amount)}</strong></span>
        <span className={styles.chartTrack} aria-hidden="true"><span data-tone={amount !== null && amount < 0 ? "down" : "total"}
          style={{ width: `${Math.abs(amount ?? 0) / max * 100}%` }} /></span>
      </>;
      return <li key={index}>{onClick ? <button className={styles.chartButton} type="button" aria-haspopup="dialog" onClick={onClick}>{bar}</button> : bar}</li>;
    })}</ul> : <p className={styles.empty}>{empty}</p>}
  </section>;
}
