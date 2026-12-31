"use client";

import { useEffect, useState } from "react";
import { formatVietnamTime } from "@/lib/common/business-time";
import { posReceiptText } from "@/lib/text/notifications";
import { detailStyles as styles } from "./detail-styles";

type Lang = "ko" | "vi";
type Receipt = {
  receipt: { id: number; refNo: string | null; refDate: string | null; paymentStatus: number | null; isCanceled: boolean; isModified: boolean; tableName: string | null;
    totalAmount: number; discountAmount: number; vatAmount: number; finalAmount: number };
  taxSummary?: { totalTaxAmount?: number } | null;
  lines: { id: number; itemName: string | null; unitName: string | null; quantity: number; amount: number; finalAmount: number; isOption: boolean; parentRefDetailId: string | null }[];
};
type State = { key: string; kind: "ready"; data: Receipt } | { key: string; kind: "denied" | "gone" | "error" };

const won = (value: number) => `${value.toLocaleString("en-US", { maximumFractionDigits: 3 })}₫`;

/**
 * FINAL-QA-FIX-01: the receipt behind a POS shortage, read once when the window opens (existing receipt API) and dropped when
 * it closes. The stored amounts are shown as they are, never added up here. Its failure touches nothing else of the window.
 */
export function PosReceiptSection({ receiptId, table, lang }: { receiptId: string; table: string | null; lang: Lang }) {
  const t = posReceiptText[lang];
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<State | null>(null);
  const key = `${receiptId}:${attempt}`;
  useEffect(() => {
    const controller = new AbortController();
    const key = `${receiptId}:${attempt}`;
    void (async () => {
      let next: State;
      try {
        const response = await fetch(`/api/admin/sales/receipts/${receiptId}`, { cache: "no-store", signal: controller.signal });
        const json = await response.json().catch(() => null);
        next = response.status === 401 || response.status === 403 ? { key, kind: "denied" } : response.status === 404 ? { key, kind: "gone" }
          : response.ok && json?.ok === true && String(json.receipt?.id) === receiptId && Array.isArray(json.lines) ? { key, kind: "ready", data: json as Receipt } : { key, kind: "error" };
      } catch { next = { key, kind: "error" }; }
      if (!controller.signal.aborted) setLoaded(next);
    })();
    return () => controller.abort();
  }, [receiptId, attempt]);

  const state = loaded?.key === key ? loaded : null;
  return <section data-pos-receipt={state?.kind ?? "loading"} aria-busy={state === null}>
    <h3 style={styles.heading}>{t.title}</h3>
    {state === null ? <p role="status" style={styles.note}>{t.loading}</p>
      : state.kind !== "ready" ? <div style={{ ...styles.row, alignItems: "center" }}>
        <p role="alert" style={styles.note}>{t[state.kind]}</p>
        {state.kind === "error" ? <button type="button" style={{ ...styles.button, flex: "none" }} onClick={() => setAttempt((value) => value + 1)}>{t.retry}</button> : null}
      </div> : <Body data={state.data} table={table} lang={lang} />}
  </section>;
}

function Body({ data: { receipt, taxSummary, lines }, table, lang }: { data: Receipt; table: string | null; lang: Lang }) {
  const t = posReceiptText[lang];
  const paid = receipt.paymentStatus === 3 && !receipt.isCanceled && Number.isFinite(Date.parse(receipt.refDate ?? ""));
  const flags = [receipt.isCanceled ? t.canceled : null, receipt.isModified ? t.modified : null].filter(Boolean).join(" · ");
  const row = (name: string, label: string, value: string, strong = false) => <div key={name} style={styles.row}>
    <dt style={styles.label}>{label}</dt><dd data-receipt-row={name} style={{ ...styles.value, ...(strong ? { fontSize: 16, fontWeight: 800 } : null) }}>{value}</dd></div>;
  return <>
    <dl style={styles.rows}>
      {/* The table of the notification is already above; the receipt's own one only when it is another. */}
      {receipt.tableName?.trim() !== table ? row("table", t.table, receipt.tableName?.trim() || "-") : null}
      {row("paidAt", t.paidAt, paid ? `${localDay(receipt.refDate!, lang)} ${formatVietnamTime(receipt.refDate!)}` : t.unpaid)}
      {row("refNo", t.refNo, receipt.refNo || `#${receipt.id}`)}
    </dl>
    {flags ? <p data-receipt-flags style={{ ...styles.note, ...styles.red, fontWeight: 700 }}>{flags}</p> : null}
    <ul style={styles.items} aria-label={t.items}>{lines.map((line) => <li key={line.id} data-receipt-line style={{ ...styles.row, ...(line.isOption || line.parentRefDetailId ? { paddingLeft: 14 } : null) }}>
      <span style={styles.name}>{line.itemName || "-"}<span style={{ color: "#64748b" }}> × {line.quantity.toLocaleString("en-US", { maximumFractionDigits: 3 })}{line.unitName ? ` ${line.unitName}` : ""}</span></span>
      <span style={{ ...styles.value, flex: "none" }}>{won(line.finalAmount || line.amount)}</span>
    </li>)}</ul>
    {lines.length ? null : <p style={styles.note}>{t.noLines}</p>}
    <dl style={styles.rows}>
      {row("subtotal", t.subtotal, won(receipt.totalAmount))}
      {receipt.discountAmount ? row("discount", t.discount, `-${won(Math.abs(receipt.discountAmount))}`) : null}
      {row("vat", "VAT", won(taxSummary?.totalTaxAmount ?? receipt.vatAmount))}
      {row("total", t.total, won(receipt.finalAmount), true)}
    </dl>
  </>;
}

function localDay(value: string, lang: Lang) {
  return new Intl.DateTimeFormat(lang === "vi" ? "en-GB" : "sv-SE", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
}
