"use client";

import { useLanguage } from "@/lib/language-context";
import { tableHomeOrders } from "@/lib/sales/table-home-display";
import { localizedTableMenuName } from "@/lib/sales/table-menu-display";
import { tablesHomeText } from "@/lib/text/tables-home";
import { tablesText } from "@/lib/text/tables";
import { stamp } from "@/components/reservations/client";
import { useTablesReadContext } from "./TablesReadProvider";
import styles from "./tables.module.css";

export default function CurrentStoreOrders() {
  const { lang } = useLanguage();
  const t = tablesHomeText[lang], tableText = tablesText[lang];
  const { data, failed, loading, load } = useTablesReadContext();
  const available = !failed && data?.snapshotStatus === "ok" && data.catalogStatus === "ok";
  const current = available ? tableHomeOrders(data) : null;
  return <main className={styles.page}>
    <header className={styles.header}>
      <div><h1>{t.ordersTitle}</h1><p className={styles.muted}>{t.orderSource}</p></div>
      <button type="button" disabled={loading} onClick={() => void load()}>{tableText.refresh}</button>
    </header>
    {data?.snapshotAt ? <p className={styles.muted}>{tableText.collectedLabel}{" "}
      <time dateTime={data.snapshotAt}>{stamp(data.snapshotAt, lang)}</time></p> : null}
    {loading && !data ? <p role="status">{tableText.loading}</p>
      : !current ? <p role="status">{t.snapshotUnavailable}</p> : <>
      {current.partial ? <p role="status" className={styles.notice}>{t.partialOrders}</p> : null}
      {!current.orders.length ? <p>{current.partial ? t.noConfirmedOrders : t.noOrders}</p> : <p className={styles.notice}>{t.stationUnknown}</p>}
      {current.orders.map(({ order, locations, lines, needsReview }) => <article key={order.id} className={styles.order} data-store-order={order.id}>
        <h3>{locations?.join(", ") ?? t.unlinked}
          {" · "}{tableText.order} {order.number?.trim() || tableText.orderNumberMissing}</h3>
        {order.collectedAt ? <p className={styles.muted}>{tableText.collectedLabel}{" "}
          <time dateTime={order.collectedAt}>{stamp(order.collectedAt, lang)}</time></p> : null}
        {needsReview ? <p className={styles.muted}>{t.orderCheck}</p> : null}
        {lines.length ? <ul className={styles.menuItems}>{lines.map(line => <li key={line.id} className={styles.menuItem}>
          <div className={styles.sharedOrderLine}><span>{localizedTableMenuName(line.name, lang) || "—"}
            {line.option ? <small>{t.optionUnknown}</small> : null}</span><strong>×{line.quantity}</strong></div>
        </li>)}</ul> : null}
      </article>)}
    </>}
  </main>;
}
