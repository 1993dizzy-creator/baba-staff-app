import type { CSSProperties, MouseEventHandler } from "react";
import { compactLedgerMoney } from "@/lib/ledger/dashboard-money";
import styles from "./ledger-dashboard.module.css";

type Tone = "base" | "up" | "down" | "estimate";

export type ChartRow = {
  label: string;
  amount: number | null;
  shortLabel?: string;
  total?: boolean;
  estimate?: boolean;
  tone?: Tone;
  onClick?: MouseEventHandler<HTMLButtonElement>;
};

const exact = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 3 });
const decimals = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 1 });
const costPalette = ["#a33f39", "#bf665b", "#8c3e66", "#cc8675", "#875463", "#a86a53"];
const palette = ["#24486e", "#246f6f", "#8b6136", "#686295", "#64788a", "#8e6b7e"];

function exactAmount(amount: number) {
  return `${exact.format(amount)} ₫`;
}

function shareLabel(amount: number, total: number) {
  if (total <= 0) return "—";
  const share = amount / total * 100;
  if (share > 0 && share < 0.05) return "<0,1%";
  if (share > 99.95 && share < 100) return ">99,9%";
  return `${decimals.format(share)}%`;
}

function ChangeAmount({ amount, signed = false }: { amount: number | null; signed?: boolean }) {
  return <strong title={amount === null ? undefined : exactAmount(amount)}>
    {signed && amount !== null && amount > 0 ? "+" : ""}{compactLedgerMoney(amount)}
  </strong>;
}

export function Waterfall({ title, rows, detail, estimateLabel }: {
  title: string;
  rows: ChartRow[];
  detail?: { label: string; onClick: MouseEventHandler<HTMLButtonElement> };
  estimateLabel?: string;
}) {
  let running: number | null = 0;
  const bars: Array<ChartRow & { start: number | null; end: number | null; tone: Tone }> = [];
  for (const row of rows) {
    const start: number | null = row.total ? 0 : running;
    const end: number | null = row.amount === null || start === null ? null : start + row.amount;
    const tone = row.tone ?? (row.estimate ? "estimate" : row.total && (row.amount ?? 0) >= 0 ? "base" : (row.amount ?? 0) < 0 ? "down" : "up");
    bars.push({ ...row, start, end, tone });
    running = end;
  }

  const amounts = bars.flatMap(({ start, end }) => start === null || end === null ? [] : [start, end]);
  const low = Math.min(0, ...amounts);
  const high = Math.max(0, ...amounts);
  const range = high - low;
  const markers = amounts.length === 0 ? [] : range === 0 ? [0] : low === 0 || high === 0 ? [high, (high + low) / 2, low]
    : [high, ...(high / range >= 0.12 && -low / range >= 0.12 ? [0] : []), low];
  const top = (amount: number) => range === 0 ? 50 : (high - amount) / range * 100;
  const chartStyle = { "--steps": rows.length } as CSSProperties;
  return <section className={styles.reportCard} data-waterfall>
    <div className={styles.sectionHeader}>
      <h2 className={styles.sectionTitle}>{title}</h2>
      {detail && <button type="button" className={styles.kpiDetailButton} aria-haspopup="dialog" onClick={detail.onClick}>{detail.label} ›</button>}
    </div>
    <div className={styles.waterfall} style={chartStyle}>
      <div className={styles.waterfallAxis} aria-hidden="true">
        {markers.map(value => <span key={value} style={{ top: `${top(value)}%` }}>{compactLedgerMoney(value)}</span>)}
      </div>
      <div className={styles.waterfallMain}>
        <div className={styles.waterfallPlot}>
          {markers.map(value => <span key={value} className={styles.waterfallGridline} aria-hidden="true" style={{ top: `${top(value)}%` }} />)}
          {amounts.length > 0 && <span className={styles.waterfallZero} aria-hidden="true" style={{ top: `${top(0)}%` }} />}
          {bars.map(({ label, start, end, tone }, index) => {
            const next = bars[index + 1];
            const connects = end !== null && next && next.end !== null && (next.total ? next.end : next.start) === end;
            return <div key={label} className={styles.waterfallColumn} data-start={start ?? ""} data-end={end ?? ""}>
              {start !== null && end !== null && <span className={styles.waterfallBar} data-tone={tone} aria-hidden="true"
                style={{ top: `${top(Math.max(start, end))}%`, height: `${Math.abs(top(start) - top(end))}%` }} />}
              {connects && <span className={styles.waterfallConnector} aria-hidden="true" style={{ top: `${top(end)}%` }} />}
            </div>;
          })}
        </div>
        <ol className={styles.waterfallLabels}>
          {bars.map(({ label, shortLabel, amount, total, estimate, tone }) => <li key={label} data-tone={tone}
            aria-label={`${label} ${amount === null ? "—" : exactAmount(amount)}${estimate && estimateLabel ? ` · ${estimateLabel}` : ""}`}>
            <span title={label}>{shortLabel ?? label}</span>
            <ChangeAmount amount={amount} signed={!total} />
            {estimate && estimateLabel ? <small>{estimateLabel}</small> : null}
          </li>)}
        </ol>
      </div>
    </div>
  </section>;
}

type DistributionRow = Omit<ChartRow, "amount"> & { amount: number };
type DistributionProps = {
  title: string;
  rows: DistributionRow[];
  empty: string;
  variant?: "donut" | "stack" | "bars";
  totalLabel?: string;
  otherLabel?: string;
  moreLabel?: string;
  signedNote?: string;
  zeroTotalNote?: string;
  tone?: "up" | "down";
};

export function Distribution({ title, rows, empty, variant = "bars", totalLabel, otherLabel, moreLabel, signedNote, zeroTotalNote, tone }: DistributionProps) {
  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  const signed = rows.some(row => row.amount < 0);
  const max = Math.max(0, ...rows.map(row => Math.abs(row.amount)));
  const showSegments = variant !== "bars" && !signed && total > 0;
  const groupLabel = otherLabel && moreLabel && rows.length > 5 && !signed ? otherLabel : null;
  const visible = groupLabel ? rows.slice(0, 4) : rows;
  const overflow = groupLabel ? rows.slice(4) : [];
  const remainder = overflow.reduce((sum, row) => sum + row.amount, 0);
  const segments = groupLabel ? [...visible, { label: groupLabel, amount: remainder }] : visible;
  const colors = variant === "donut" ? costPalette : palette;
  const colorOf = (row: DistributionRow, index: number) => row.estimate ? "var(--ledger-estimate)" : colors[index % colors.length];
  const stops: string[] = [];
  let cursor = 0;
  if (showSegments) for (const [index, row] of segments.entries()) {
    if (row.amount <= 0) continue;
    const stop = cursor + row.amount / total * 100;
    stops.push(`${colorOf(row, index)} ${cursor}% ${stop}%`);
    cursor = stop;
  }

  function item(row: DistributionRow, index: number, isExtra = false) {
    const barWidth = max > 0 ? Math.abs(row.amount) / max * (signed ? 50 : 100) : 0;
    const color = row.estimate ? "var(--ledger-estimate)" : tone ? `var(--ledger-${tone})` : colorOf(row, index);
    const content = <>
      <span className={styles.distributionLabel}>
        {showSegments && !isExtra && <span className={styles.legendDot} style={{ background: colorOf(row, index) }} aria-hidden="true" />}
        {row.label}
      </span>
      <span className={styles.distributionAmount}>
        <strong title={exactAmount(row.amount)}>{variant === "stack" ? exactAmount(row.amount) : compactLedgerMoney(row.amount)}</strong>
        {!signed && <small>{shareLabel(row.amount, total)}</small>}
      </span>
      {row.onClick && <span className={styles.detailArrow} aria-hidden="true">›</span>}
      {!showSegments && <span className={styles.distributionTrack} data-signed={signed} aria-hidden="true">
        <span style={{ width: `${barWidth}%`, insetInlineStart: signed ? `${50 - (row.amount < 0 ? barWidth : 0)}%` : 0,
          background: row.amount < 0 ? "var(--ledger-down)" : color }} />
      </span>}
    </>;
    return <li key={`${row.label}-${index}`}>{row.onClick
      ? <button className={styles.chartButton} type="button" aria-haspopup="dialog" onClick={row.onClick}>{content}</button>
      : <div className={styles.chartButton}>{content}</div>}</li>;
  }

  return <section className={styles.reportCard} data-distribution={showSegments ? variant : signed ? "signed" : "bars"}>
    <div className={styles.sectionHeader}><h2 className={styles.sectionTitle}>{title}</h2></div>
    {!rows.length ? <p className={styles.empty}>{empty}</p> : <>
      <div className={variant === "donut" && showSegments ? styles.donutLayout : undefined}>
        {showSegments && variant === "donut" && <div className={styles.donut} style={{ background: `conic-gradient(${stops.join(", ")})` }}>
          <div className={styles.donutCenter}><span>{totalLabel}</span><strong title={exactAmount(total)}>{compactLedgerMoney(total)}</strong></div>
        </div>}
        {showSegments && variant === "stack" && <div className={styles.balanceStack} aria-hidden="true">
          {rows.map(({ label, amount }, index) => amount > 0 && <span key={`${label}-${index}`}
            style={{ width: `${amount / total * 100}%`, background: palette[index % palette.length] }} />)}
        </div>}
        <ul className={styles.distributionList}>
          {visible.map((row, index) => item(row, index))}
          {groupLabel && item({ label: groupLabel, amount: remainder }, visible.length)}
        </ul>
      </div>
      {groupLabel && <details className={styles.accrualDisclosure}>
        <summary>{moreLabel} ({overflow.length})</summary>
        <ul className={styles.distributionList}>{overflow.map((row, index) => item(row, index + visible.length, true))}</ul>
      </details>}
      {signed && signedNote && <p className={styles.chartNote}>{signedNote}</p>}
      {!signed && total === 0 && zeroTotalNote && <p className={styles.chartNote}>{zeroTotalNote}</p>}
    </>}
  </section>;
}

export function MonthlyBalances({ title, rows, empty }: { title: string; rows: DistributionRow[]; empty: string }) {
  const maximum = Math.max(1, ...rows.map(({ amount }) => Math.abs(amount)));
  const bipolar = rows.some(({ amount }) => amount < 0);
  return <section className={styles.reportCard}>
    <h2 className={styles.sectionTitle}>{title}</h2>
    {rows.length ? <ul className={styles.monthTrend} style={{ "--steps": rows.length } as CSSProperties}>
      {rows.map(row => {
        const height = Math.abs(row.amount) / maximum * (bipolar ? 50 : 100);
        return <li key={row.label}>
          <div className={styles.monthTrendPlot} aria-hidden="true"><span className={styles.waterfallBar} data-tone={row.amount < 0 ? "down" : "base"}
            style={{ height: `${height}%`, bottom: bipolar ? `${row.amount < 0 ? 50 - height : 50}%` : 0 }} /></div>
          <ChangeAmount amount={row.amount} />
          <span>{row.label}</span>
        </li>;
      })}
    </ul> : <p className={styles.empty}>{empty}</p>}
  </section>;
}

export function CashComparison({ title, rows, difference, differenceLabel, note, detail }: {
  title: string; rows: [ChartRow, ChartRow]; difference: number | null; differenceLabel: string; note: string;
  detail?: { label: string; onClick: MouseEventHandler<HTMLButtonElement> };
}) {
  const max = Math.max(1, ...rows.map(row => Math.abs(row.amount ?? 0)));
  return <section className={styles.reportCard} data-cash-overview>
    <div className={styles.sectionHeader}>
      <h2 className={styles.sectionTitle}>{title}</h2>
      {detail && <button type="button" className={styles.kpiDetailButton} aria-haspopup="dialog" onClick={detail.onClick}>{detail.label} ›</button>}
    </div>
    <div className={styles.cashOverview}>
      {rows.map((row, index) => <div key={row.label} className={styles.cashMeasure} data-tone={index ? "down" : "up"}>
        <span>{row.label}</span><ChangeAmount amount={row.amount} />
        <span className={styles.cashMeasureTrack} aria-hidden="true"><span style={{ width: `${Math.abs(row.amount ?? 0) / max * 100}%` }} /></span>
      </div>)}
      <div className={styles.cashMeasure} data-tone={difference === null ? "base" : difference < 0 ? "down" : "up"}>
        <span>{differenceLabel}</span><ChangeAmount amount={difference} signed /><small>{note}</small>
      </div>
    </div>
  </section>;
}
