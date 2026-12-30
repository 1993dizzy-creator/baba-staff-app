"use client";

import Link from "next/link";
import { useState, type CSSProperties } from "react";
import { keepingExpiryLabel } from "@/lib/bar/keeping";
import { keepingLiquorName, type KeepingExpiryItem } from "@/lib/bar/keeping-types";
import { keepingExpiryText } from "@/lib/text/bar-keeping";

const FIRST_ROWS = 10;

/** One line per keeping to check: the row opens the keeping, its button only confirms the notification. */
export function KeepingExpiryRows({ items, lang, busyId, hrefOf, onConfirm }: {
  items: readonly KeepingExpiryItem[];
  lang: "ko" | "vi";
  busyId: number | null;
  hrefOf: (id: number) => string;
  onConfirm: (item: KeepingExpiryItem) => void;
}) {
  const t = keepingExpiryText[lang];
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, FIRST_ROWS);
  return <>
    <ul style={styles.list}>
      {shown.map((item) => {
        const liquor = keepingLiquorName(item, lang);
        const expiry = keepingExpiryLabel(item.expiresAt, lang);
        const line = `${item.customerName} · ${liquor} · ${expiry}`;
        return <li key={item.id} data-expiry-row={item.id} style={styles.row}>
          <Link href={hrefOf(item.id)} style={styles.link} title={line} aria-label={line}>
            <span data-expiry-customer style={{ ...styles.clip, ...styles.customer }}>{item.customerName}</span>
            <span aria-hidden="true">·</span>
            <span data-expiry-liquor style={styles.clip}>{liquor}</span>
            <span aria-hidden="true">·</span>
            <span style={styles.expiry}>{keepingExpiryLabel(item.expiresAt, lang, { short: true })}</span>
          </Link>
          {item.confirm ? <button type="button" disabled={busyId !== null} aria-label={`${t.confirm}: ${line}`}
            style={{ ...styles.button, opacity: busyId === null ? 1 : 0.55 }} onClick={() => onConfirm(item)}>
            {busyId === item.id ? t.confirming : t.confirm}
          </button> : null}
        </li>;
      })}
    </ul>
    {shown.length < items.length ? <button type="button" style={{ ...styles.button, width: "100%" }} onClick={() => setAll(true)}>
      {t.moreRows(items.length - shown.length)}
    </button> : null}
  </>;
}

const styles = {
  list: { listStyle: "none", margin: 0, padding: 0, display: "grid", minWidth: 0 },
  row: { display: "flex", alignItems: "center", gap: 8, minWidth: 0, borderBottom: "1px solid #f1f5f9" },
  link: {
    flex: 1, minWidth: 0, minHeight: 44, display: "flex", alignItems: "center", gap: 4, color: "#374151", textDecoration: "none",
    whiteSpace: "nowrap", overflow: "hidden",
  },
  clip: { minWidth: 24, flex: "0 1 auto", overflow: "hidden", textOverflow: "ellipsis" },
  customer: { fontWeight: 750, color: "#111827" },
  expiry: { flex: "none", fontVariantNumeric: "tabular-nums" },
  button: {
    flex: "none", minWidth: 52, minHeight: 44, border: "1px solid #d1d5db", borderRadius: 8, padding: "4px 8px", background: "#fff",
    color: "#111827", font: "inherit", fontWeight: 700, whiteSpace: "nowrap", cursor: "pointer",
  },
} satisfies Record<string, CSSProperties>;
