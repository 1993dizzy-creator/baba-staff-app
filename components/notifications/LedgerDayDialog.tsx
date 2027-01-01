"use client";

import type { CSSProperties } from "react";
import { DetailDialog } from "@/components/notifications/DetailDialog";
import { detailStyles as styles } from "@/components/notifications/detail-styles";
import { localMinute, longDate, signedWon, won, type CardLang } from "@/lib/notifications/card";
import { ledgerItemRows, ledgerSections, processingUnknown, type LedgerSection } from "@/lib/notifications/ledger-day";
import type { NotificationItem } from "@/lib/notifications/types";
import { ledgerDayText, notificationDetailText, notificationText } from "@/lib/text/notifications";

/**
 * BABA-NOTIFICATION-UI-REFINE-01-A: the ledger reviews of one audited day by account, folded at first. Read only; each one
 * is confirmed in its own window, never the day or an account as a whole.
 * FIX-01: the page reads the day when it is opened and hands over what it has; a part is always called a part.
 */
export function LedgerDayDialog({ title, day, counts, lang, unfolded, notice, onToggle, onOpen, onMore, onReload, onClose }: {
  title: string; counts: string; lang: CardLang; notice: string;
  /** total: of the whole day, null = not known. */
  day: { date: string | null; items: NotificationItem[]; partial: boolean; total: number | null; reading: boolean; failed: boolean; stale: "changed" | "unverified" | null; more: boolean };
  /** Kept by the page, so that the window comes back as it was left for a single notification. */
  unfolded: ReadonlySet<string>; onToggle: (key: string) => void;
  onOpen: (item: NotificationItem) => void; onMore: () => void; onReload: () => void; onClose: () => void;
}) {
  const t = ledgerDayText[lang], rowText = notificationDetailText[lang].rows;
  const nameOf = (section: LedgerSection) => section.name ?? (section.kind === "check" ? t.check : t.accountUnknown);

  const balance = ({ balance: found, kind }: LedgerSection) => {
    if (kind !== "account") return null;
    if (!found) return <p data-balance="none" style={styles.note}>{t.noBalance}</p>;
    const figures: [string, string, boolean?][] = [[rowText.sheet, won(found.sheet)], [rowText.app, won(found.app)], [t.total, signedWon(found.total)],
      [t.explained, found.explained === null ? t.unproven : signedWon(found.explained)], [t.residual, found.residual === null ? t.unproven : signedWon(found.residual), true]];
    return <div data-balance>
      <dl style={own.figures}>{figures.map(([label, value, red]) => <div key={label} style={own.figure}>
        <dt style={own.figureLabel}>{label}</dt><dd style={{ ...own.figureValue, ...(red && found.residual !== 0 ? styles.red : null) }}>{value}</dd>
      </div>)}</dl>
      <p style={styles.note}>{t.comparedAt(localMinute(found.at, lang), found.through && found.through !== day.date ? longDate(found.through, lang) : null)}</p>
      {found.reason ? <p style={styles.note}>{t.balanceHeld[found.reason as keyof typeof t.balanceHeld] ?? found.reason}</p> : null}
    </div>;
  };

  return <DetailDialog title={title} closeLabel={notificationDetailText[lang].close} busy={false} onClose={onClose}>
    <p data-ledger-day style={styles.subject}>{counts}</p>
    {notice ? <p role="status" style={{ ...styles.note, color: "#15803d", fontWeight: 700 }}>{notice}</p> : null}
    {day.failed ? <p role="alert" style={{ ...styles.note, color: "#b91c1c", fontWeight: 700 }}>{t.failed}</p>
      : day.stale ? <p data-ledger-stale={day.stale} role="status" style={{ ...styles.note, color: "#b45309", fontWeight: 700 }}>{day.stale === "changed" ? t.stale : t.unverified}</p> : null}
    {(day.failed || day.stale) && !day.reading ? <button type="button" style={{ ...styles.button, flex: "none" }} onClick={onReload}>{t.retry}</button> : null}
    {day.items.length ? <p style={styles.note}>{t.then}</p> : !day.reading && !day.failed ? <p style={styles.note}>{t.none}</p> : null}
    {day.items.length && day.partial ? <p data-ledger-partial style={styles.note}>{t.partialNote(day.items.length, day.total)}</p> : null}
    {ledgerSections(day.items, lang).map((section) => {
      const isOpen = unfolded.has(section.key), open = section.items.filter((item) => item.status === "open").length, name = nameOf(section);
      return <section key={section.key} data-ledger-account={section.key} style={own.section}>
        <button type="button" aria-expanded={isOpen} style={own.toggle} onClick={() => onToggle(section.key)}>
          <span style={own.name}>{name}</span>
          <span style={{ ...own.count, color: open ? "#b45309" : day.partial ? "#64748b" : "#15803d" }}>{day.partial ? t.partial(open, section.items.length) : t.count(open, section.items.length)}</span>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" style={{ flex: "none" }}>
            <path d={isOpen ? "m6 15 6-6 6 6" : "m6 9 6 6 6-6"} /></svg>
        </button>
        {balance(section)}
        {isOpen ? <ul style={{ ...styles.items, display: "grid", gap: 8 }}>{section.items.map((item) => {
          const { rows, text } = ledgerItemRows(item, lang);
          const state = item.check ? notificationDetailText[lang].cardChecked : notificationText[lang].cardStatus[item.status];
          return <li key={item.id} data-ledger-item={item.id} data-status={item.status} style={own.item}>
            <div style={own.itemHead}>
              <strong style={{ fontSize: 13, color: item.status === "open" ? "#b45309" : "#15803d" }}>{state}</strong>
              <button type="button" style={own.detail} aria-haspopup="dialog" aria-label={`${notificationDetailText[lang].open}: ${name} · ${rows.find((row) => row.key === "issue")?.value ?? ""}`}
                onClick={() => onOpen(item)}>{notificationDetailText[lang].open}</button>
            </div>
            {rows.length ? <dl style={styles.rows}>{rows.map((row) => <div key={row.key} style={styles.row}>
              <dt style={styles.label}>{rowText[row.key]}</dt>
              <dd data-detail-row={row.key} style={{ ...styles.value, fontSize: 13.5, whiteSpace: "pre-line", ...(row.red ? styles.red : null) }}>{row.value}</dd>
            </div>)}</dl> : null}
            {text ? <p style={{ ...styles.note, whiteSpace: "pre-line" }}>{text}</p> : null}
            {processingUnknown(item) ? <p data-processing="none" style={styles.note}>{t.noProcessing}</p> : null}
          </li>;
        })}</ul> : null}
      </section>;
    })}
    {day.reading ? <p role="status" data-ledger-reading style={styles.note}>{t.loading}</p>
      : day.more && !day.failed ? <button type="button" data-ledger-more style={{ ...styles.button, flex: "none" }} onClick={onMore}>{t.more}</button> : null}
  </DetailDialog>;
}

const own = {
  section: { minWidth: 0, display: "grid", gap: 6, padding: "4px 10px 10px", border: "1px solid #e2e8f0", borderRadius: 12 },
  toggle: { width: "100%", minWidth: 0, minHeight: 44, display: "flex", alignItems: "center", gap: 8, border: 0, padding: 0, background: "transparent", color: "#111827", textAlign: "left", cursor: "pointer" },
  name: { flex: 1, minWidth: 0, fontSize: 14.5, fontWeight: 750, lineHeight: 1.35, wordBreak: "keep-all", overflowWrap: "anywhere" },
  count: { flex: "none", maxWidth: "50%", fontSize: 12.5, fontWeight: 750, textAlign: "right" },
  figures: { margin: "0 0 4px", display: "grid", gap: 2 },
  figure: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, minWidth: 0 },
  figureLabel: { minWidth: 0, margin: 0, fontSize: 12.5, color: "#64748b", lineHeight: 1.4 },
  figureValue: { flex: "none", margin: 0, fontSize: 13.5, fontWeight: 700, lineHeight: 1.4, fontVariantNumeric: "tabular-nums" },
  item: { minWidth: 0, padding: "4px 10px 8px", borderRadius: 10, background: "#f8fafc" },
  itemHead: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 },
  detail: { flex: "none", minHeight: 44, border: 0, padding: "0 2px", background: "transparent", color: "#1d4ed8", fontSize: 13, fontWeight: 750, cursor: "pointer" },
} satisfies Record<string, CSSProperties>;
