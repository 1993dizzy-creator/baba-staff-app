"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLanguage } from "@/lib/language-context";
import { readWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { useTablesReadContext } from "./TablesReadProvider";
import { WorkBanner } from "@/components/work-banner/WorkBanner";
import { tablesText } from "@/lib/text/tables";
import { tablesHomeText } from "@/lib/text/tables-home";
import { tableHomeReservations } from "@/lib/sales/table-home-display";
import type { TableOrder, TableState, TableTile } from "@/lib/sales/table-overview";
import type { DetailReceipt } from "@/lib/sales/table-detail";
import { detailTableName, orderElapsedMinutes, paidOrderElapsedMinutes, receiptOrderTimeRange, tablePaymentHistory, verifiedOrderStart, verifiedPaidReferenceTime, verifiedReceiptOrderUsage } from "@/lib/sales/table-detail-display";
import { localizedTableMenuName } from "@/lib/sales/table-menu-display";
import { detailFailure, overviewReadFailed, selectTableDetail, tableDetailEvidenceKey, type DetailFailure, type TableDetailResult } from "@/lib/sales/table-detail-refresh";
import { cleaningResponseFailure, type CleaningFailure } from "@/lib/sales/table-cleaning-feedback";
import styles from "./tables.module.css";

// One class per state colors the whole tile, the legend swatch and the sheet badge alike.
// Idle (and any never-produced state) stays white: color is not a vacancy claim.
const stateClass: Partial<Record<TableState, string>> = {
  occupied: styles.occupied, paid: styles.paid, reserved: styles.reserved, unknown: styles.unknown,
};
const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ");
const money = (n: number) => new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND", maximumFractionDigits: 0 }).format(n);
const timestamp = (value: string | null | undefined, lang: string, full = false) => value && Number.isFinite(Date.parse(value))
  ? new Intl.DateTimeFormat(lang === "ko" ? "ko-KR" : "vi-VN", { timeZone: "Asia/Ho_Chi_Minh", ...(full ? { year: "numeric" as const } : {}), month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(value)) : "—";
const clock = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value))
  ? new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(value)) : "—";

export default function TablesPage() {
  const { lang } = useLanguage();
  const t = tablesText[lang];
  const home = tablesHomeText[lang];
  const router = useRouter();
  const { scope, data, loading, failed, delayed, denied, acceptOverview, load: loadOverview,
    readReservations, reservationRead } = useTablesReadContext();
  const overviewSettled = !!data || failed;
  const businessDate = data?.businessDate;
  useEffect(() => {
    if (overviewSettled && !denied) void readReservations(false, businessDate).catch(() => undefined);
  }, [readReservations, businessDate, overviewSettled, denied]);
  const reservations = data && reservationRead?.state === "ready"
    ? tableHomeReservations(reservationRead.data, data.businessDate, data.serverNow) : null;
  const reservationStatus = !reservationRead || reservationRead.state === "loading" ? home.reservationsLoading
    : reservationRead.state === "stale" ? home.reservationsStale
    : reservationRead.state === "failed" ? home.reservationsUnavailable
    : reservationRead.data.truncated ? home.reservationsLimited
    : !reservations ? home.reservationsUnavailable
    : reservationRead.data.items.length === 0 ? home.noRegisteredReservations : home.reservationsChecked;
  const [storedSelection, setSelected] = useState<{ kind: "table" | "order"; id: string; scope: string | null } | null>(null);
  const selected = !denied && scope !== null && storedSelection?.scope === scope ? storedSelection : null;
  const [detailResult, setDetailResult] = useState<TableDetailResult | null>(null);
  const [saveState, setSaveState] = useState<{ id: string; busy: boolean; error: CleaningFailure | null } | null>(null);
  const [detailRefresh, setDetailRefresh] = useState(0);
  const [stateScope, setStateScope] = useState(scope);
  if (stateScope !== scope) {
    setStateScope(scope);
    setSelected(null); setDetailResult(null); setSaveState(null); setDetailRefresh(0);
  }
  const saving = useRef(false);
  const cleaningRequests = useRef(new Map<string, string>());
  const dialog = useRef<HTMLDialogElement>(null);
  const backdropPress = useRef(false);
  const load = async (refreshDetail = false) => {
    if (refreshDetail) void readReservations(true, data?.businessDate).catch(() => undefined);
    if (await loadOverview() && refreshDetail) setDetailRefresh(value => value + 1);
  };
  useEffect(() => {
    const el = dialog.current;
    if (!selected || !el) return;
    el.showModal();
    el.scrollTop = 0;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { el.close(); document.body.style.overflow = previous; };
  }, [selected]);

  const detailId = selected?.kind === "table" ? selected.id : undefined;
  const detailDay = data?.businessDate;
  const detailKey = tableDetailEvidenceKey(data, detailId);
  useEffect(() => {
    if (!detailId || !detailDay || !detailKey || failed || scope === null || readWorkBannerScope() !== scope) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && readWorkBannerScope() === scope;
    const key = detailKey;
    setDetailResult(previous => ({ key: previous?.key ?? key,
      detail: previous?.detail?.table.id === detailId && previous.detail.businessDate === detailDay ? previous.detail : null,
      failed: false, pending: true }));
    void (async () => {
      let failure: DetailFailure | undefined;
      try {
        const response = await fetch(`/api/tables/${encodeURIComponent(detailId)}/detail`, {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
        });
        if (!current()) return;
        if (response.status === 401 || response.status === 403) { setSelected(null); router.replace("/login"); return; }
        const result = await response.json().catch(() => { failure = detailFailure("response", response.status); throw Error("detail_response"); });
        if (!response.ok || !result.ok) { failure = detailFailure(result.stage, response.status); throw Error("detail_unavailable"); }
        if (!result.detail || result.detail.table?.id !== detailId || result.detail.businessDate !== detailDay) {
          failure = detailFailure("response", response.status); throw Error("detail_response");
        }
        if (current()) setDetailResult(previous => {
          if (previous?.detail?.table.id === detailId && previous.detail.businessDate === detailDay
            && Date.parse(result.detail.snapshotAt ?? "") < Date.parse(previous.detail.snapshotAt ?? "")) return { ...previous, pending: false, failed: true, failure: detailFailure("stale") };
          return { key, detail: result.detail, failed: false, pending: false };
        });
        if (current() && result.detail.snapshotStatus === "ok") setSaveState(previous => previous?.id === detailId && previous.error?.kind === "saved_refresh" ? { ...previous, error: null } : previous);
      } catch (error) {
        if (current()) setDetailResult(previous => ({ key: previous?.key ?? key,
          detail: previous?.detail?.table.id === detailId && previous.detail.businessDate === detailDay ? previous.detail : null,
          failed: true, pending: false, failure: failure ?? detailFailure(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "detail") }));
      }
    })();
    return () => controller.abort();
  }, [detailId, detailDay, detailKey, detailRefresh, failed, router, scope]);

  const presentation = selectTableDetail(detailResult, data, selected?.kind === "table" ? selected.id : undefined);
  const detail = presentation.detail;
  const detailFailed = selected?.kind === "table" && !!detailResult?.failed;
  const detailFresh = presentation.fresh;
  const tile = presentation.tile;
  const nextReservation = tile ? reservations?.byTable.get(tile.id) : null;
  const unlinked = selected?.kind === "order" ? data?.unlinked.find(item => item.id === selected.id) : null;
  const detailOrders = tile?.orders ?? (unlinked ? [unlinked] : []);
  const currentOrders = detailOrders.filter(order => order.verifiedOpen);
  // Orders merged into another current order: shown apart, never as this table's own unverified order.
  const mergedSourceOrders = detailOrders.filter(order => !order.verifiedOpen && order.mergedInto && !order.quarantined);
  const retainedOrders = detailOrders.filter(order => !order.verifiedOpen && !mergedSourceOrders.includes(order));
  const quarantinedOrders = retainedOrders.filter(order => order.quarantined);
  const cleaningReason = failed ? t.cleaningDelayed : tile?.state === "occupied" || currentOrders.length ? t.cleaningReasons.active_orders
    : tile?.state === "unknown" ? t.cleaningReasons.snapshot_unhealthy
    : !detailFresh ? detailFailed ? t.detailUnavailable : t.historyLoading
    : detail ? t.cleaningReasons[detail.cleaning.reason] : t.historyLoading;
  const snapshotStatus = presentation.snapshotStatus;
  const snapshotAt = presentation.snapshotAt;
  const elapsed = tile && data ? tile.state === "paid" ? (snapshotStatus === "ok" && tile.lastPaidAt === detail?.table.lastPaidAt ? paidOrderElapsedMinutes(detail) : null)
    : orderElapsedMinutes(tile, snapshotAt, data.serverNow, snapshotStatus ?? "") : null;
  const usage = detail?.usage;
  const usageCurrent = !!usage && snapshotStatus === "ok" && usage.snapshotAt === detail?.snapshotAt;
  const usageCount = usageCurrent && usage?.status === "confirmed_order_basis" ? usage.count : null;
  const standaloneReceipt = tile?.state !== "occupied" && !presentation.paymentChanged ? detail?.latest ?? null : null;
  const paymentHistory = tablePaymentHistory(detail, standaloneReceipt?.id);
  const cleaningFailure = saveState && saveState.id === tile?.id ? saveState.error : null;
  const beforeOpening = !!data?.beforeOpening;
  const normalWaiting = !failed && !!data?.collection?.normalWaiting;
  const waitingPhase = data?.collection?.phase;
  const waitingMessage = beforeOpening ? t.beforeOpening : waitingPhase === "before_collection" ? t.beforeOrders
    : waitingPhase === "first_start" ? t.firstCollectionWaiting : t.firstCollectionRunning;
  const waitingLabel = beforeOpening ? t.beforeOpeningLabel : waitingPhase === "before_collection" ? t.beforeOrdersLabel : t.collectionWaitingLabel;
  const detailWaiting = (beforeOpening || normalWaiting && !detailFailed
    && (!detail?.collection || ["healthy", "waiting"].includes(detail.collection.health))) && !!tile && !tile.orders.length
    && tile.state !== "paid" && tile.state !== "occupied" && tile.state !== "reserved"
    && !tile.lastPaidAt && (!detail || !detail.table.orders.length && !detail.table.lastPaidAt);
  // Still unknown (no cleaning/paid/idle); only the label says which payment it waits for.
  const detailConfirming = !detailWaiting && snapshotStatus === "ok" && tile?.state === "unknown" && !!tile.paymentPending;
  // Merge relation label only: the tile keeps its own state color (occupied / paid / unknown).
  const mergeText = (item: TableTile, status: string | undefined) => !item.merge || status !== "ok" || item.merge.paid && item.state !== "paid" ? null
    : item.merge.paid ? t.mergedPaid
    : item.merge.role === "member" ? t.mergedInto.replace("{table}", item.merge.targetTable ?? item.merge.tables.join(", "))
    : t.mergedWith.replace("{tables}", item.merge.tables.join(", "));
  const health =data?.collection?.health, detailHealth = detail?.collection?.health;
  const collectionWarning = health && health !== "healthy" && health !== "waiting" ? t.collectionErrors[health] : null;
  const detailCollectionWarning = detailHealth && detailHealth !== "healthy" && detailHealth !== "waiting" ? t.collectionErrors[detailHealth] : null;
  const detailPaymentReview = !!detail && (detail.current.some(receipt => receipt.uncertain || !receipt.validPaid && !receipt.canceled)
    || detail.merges.some(merge => !merge.verified));
  const detailError = detailFailed ? detailFailure(detailResult?.failure?.stage, detailResult?.failure?.status) : null;
  const detailErrorText = detailError ? t.detailErrors[detailError.stage] : null;
  const hasPaymentHistory = !!detail && (!!detail.latest || detail.current.length > 0 || (detail.previous?.length ?? 0) > 0 || detail.merges.length > 0);
  // Unknown history after a failed GET is not evidence of zero history.
  const neutralDetailFailure = detailFailed && beforeOpening && normalWaiting && detailWaiting && !hasPaymentHistory && !detailPaymentReview
    && detailError?.stage !== "lines"; // The menu query runs only after related receipts were read.
  const compactWarning = cleaningFailure && cleaningFailure.kind !== "saved_refresh" ? t.cleaningErrors[cleaningFailure.kind]
    : detailFailed && !neutralDetailFailure ? detailErrorText
    : (detailCollectionWarning ?? collectionWarning) ? detailCollectionWarning ?? collectionWarning
    : detail && !["ok", "waiting"].includes(detail.snapshotStatus) ? t.collectionCheck
    : detailWaiting && detailPaymentReview ? t.reviewPayment
    : detailWaiting && normalWaiting && (!detail || ["waiting", "ok"].includes(detail.snapshotStatus)) ? null
    : snapshotStatus !== "ok" ? t.collectionCheck : detailConfirming ? null : tile?.state === "unknown" ? t.orderCheck : null;
  const cleanTable = async () => {
    if (saving.current || failed || !detailFresh || !tile || tile.state !== "paid" || !detail?.cleaning.enabled || !detail.cleaning.token) return;
    if (scope === null || readWorkBannerScope() !== scope) return;
    const id = tile.id, token = detail.cleaning.token, key = `${scope}:${token.businessDate}:${id}:${token.receiptId}:${token.evidenceKey}`;
    saving.current = true;
    setSaveState({ id, busy: true, error: null });
    let attempted = false;
    try {
      if (!cleaningRequests.current.has(key)) cleaningRequests.current.set(key, crypto.randomUUID());
      attempted = true;
      const response = await fetch(`/api/tables/${encodeURIComponent(id)}/clean`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...token, requestId: cleaningRequests.current.get(key) }), signal: AbortSignal.timeout(20_000) });
      if (readWorkBannerScope() !== scope) return;
      if (response.status === 401) { setSelected(null); router.replace("/login"); return; }
      const result = await response.json().catch(() => ({ ok: false, code: response.ok ? "INVALID_RESPONSE" : "CLEANING_UNAVAILABLE" }));
      if (readWorkBannerScope() !== scope) return;
      if (!response.ok || !result.ok) {
        setSaveState({ id, busy: false, error: cleaningResponseFailure(response.status, result) });
        setDetailResult(previous => previous?.detail?.table.id === id ? { ...previous, pending: true } : previous);
        await load(); return;
      }
      setDetailResult(previous => previous?.detail?.table.id === id ? { ...previous, pending: true } : previous);
      if (result.overview) {
        if (!overviewReadFailed(result.overview)) acceptOverview(result.overview, scope);
        setSaveState({ id, busy: false, error: null });
      } else if (result.saved === true && result.refreshRequired) {
        setSaveState({ id, busy: false, error: { kind: "saved_refresh", code: "CLEANING_SAVED_REFRESH_REQUIRED", stage: "reload" } });
        await load();
      } else throw Error("invalid_cleaning_response");
    } catch {
      if (readWorkBannerScope() !== scope) return;
      setSaveState({ id, busy: false, error: { kind: attempted ? "network" : "request", code: attempted ? "CLEANING_NETWORK" : "CLEANING_REQUEST_FAILED" } });
      setDetailResult(previous => previous?.detail?.table.id === id ? { ...previous, pending: true } : previous);
      await load();
    } finally {
      saving.current = false;
      if (readWorkBannerScope() === scope) setDetailRefresh(value => value + 1);
    }
  };
  const areaName = (key: string) => key === "bar" ? t.bar : key === "floor1" ? t.floor1 : key === "floor2" ? t.floor2 : key.replace(/^other:/, "");
  const areas = ["bar", "floor1", "floor2", ...new Set(data?.tables.filter(item => item.area.startsWith("other:")).map(item => item.area) ?? [])];
  const unknownTables = data?.tables.filter(item => item.state === "unknown") ?? [];
  // A successful collection can report evidence_conflict solely because these tiles await payment.
  const paymentPendingOnly = data?.snapshotStatus === "ok" && health === "evidence_conflict"
    && data.collection?.hasSuccess === true && data.collection.normalWaiting === false
    && data.summary.occupiedPartial === true && data.summary.paidCumulativeEvidence?.status === "ok"
    && data.unlinked?.length === 0 && data.unlinkedReceiptCount === 0
    && unknownTables.length > 0 && unknownTables.length === data.summary.unknown
    && unknownTables.every(item => item.paymentPending === true);
  const diagnostic = data ? data.catalogStatus !== "ok" ? t.unavailable
    : paymentPendingOnly ? null : collectionWarning ? collectionWarning
    : data.snapshotStatus === "waiting" ? normalWaiting ? waitingMessage : t.waiting
    : data.snapshotStatus !== "ok" ? t.unavailable
    : data.summary.unknown > 0 || data.unlinkedReceiptCount > 0 || data.summary.occupiedPartial ? t.partial : null : null;
  const boardNotice = delayed ? <WorkBanner lang={lang} kind="pending" title={t.refreshDelayedTitle}
    description={t.refreshDelayed.replace("{time}", clock(delayed.lastSuccessAt))} />
    : failed ? !loading && <WorkBanner lang={lang} kind="failure" title={t.failed} description={collectionWarning} />
    : diagnostic && <WorkBanner lang={lang}
      kind={normalWaiting && data?.snapshotStatus === "waiting" && diagnostic === waitingMessage ? "info" : "pending"}
      title={diagnostic} />;
  // The basis is the last successful order collection that decided the states, never the browser clock.
  const basisWarning = failed || !!data && (data.catalogStatus !== "ok" || !["ok", "waiting"].includes(data.snapshotStatus));
  const orderView = (order: TableOrder, index: number, current = false) => <article key={order.id} className={styles.order}>
    <h3>{current ? `🍽️ ${t.currentOrders} [${order.number?.trim() || t.orderNumberMissing}]` : `${t.order} ${order.number?.trim() || t.orderNumberMissing}`}
      {current && currentOrders.length > 1 ? <span className={styles.orderOrdinal}> · {index + 1}/{currentOrders.length}</span> : null}</h3>
    {order.detailsNeedReview ? <p className={styles.notice}>{t.detailsReview}</p> : null}
    <div className={styles.orderMenu}>
      {order.lines ? <ul className={styles.menuItems}>{order.lines.map(line => <li key={line.id} className={styles.menuItem}>
        <details className={styles.menuDisclosure}>
          <summary className={styles.menuRow} title={t.menuDetails}>
            <span className={styles.menuName}><span className={styles.menuLabel}>
              <strong>{localizedTableMenuName(line.name, lang) || "—"}</strong><span className={styles.menuToggle} aria-hidden="true">⌄</span>
            </span>{line.option || line.canceled ? <span className={styles.menuFlags}>
              {line.option ? <span className={styles.menuFlag}>{t.option}</span> : null}
              {line.canceled ? <span className={cx(styles.menuFlag, styles.canceledFlag)}>{t.canceled}</span> : null}
            </span> : null}</span>
            <span className={styles.menuQuantity}><span className={styles.srOnly}>{t.quantity} </span>×{line.quantity}</span>
            <strong className={styles.menuLineAmount}><span className={styles.srOnly}>{t.amount} </span>{money(line.amount)}</strong>
          </summary>
          <div className={styles.menuDetails}>
            {localizedTableMenuName(line.name, lang) !== line.name ? <p className={styles.originalMenuName}>{line.name}</p> : null}
            <dl className={styles.menuAmounts}>
              <div><dt>{t.quantity}</dt><dd>{line.quantity}</dd></div><div><dt>{t.price}</dt><dd>{money(line.price)}</dd></div>
              <div><dt>{t.amount}</dt><dd>{money(line.amount)}</dd></div>
            </dl>
          </div>
        </details>
      </li>)}</ul> : <p>{t.noLines}</p>}
      <p className={cx(styles.estimate, styles.orderEstimate)}>{t.estimate} <strong>{money(order.amount)}</strong></p>
    </div>
  </article>;
  // An order its bill is not proven to cover: what the bill covers next to what the order holds now. Never a payment claim.
  const billView = (order: TableOrder) => {
    const bill = order.bill;
    if (!bill || snapshotStatus !== "ok") return null;
    const issued = bill.itemAmount != null;
    return <div key={`bill-${order.id}`} className={styles.billCheck} data-bill={bill.reason ?? bill.relation}>
      <p>{detailOrders.length > 1 ? `[${order.number?.trim() || t.orderNumberMissing}] ` : ""}{t.billReasons[bill.reason ?? (bill.relation === "unbilled" ? "unbilled" : "same")]}</p>
      {issued ? <><dl className={styles.billAmounts}>
        <div><dt>{t.billOrder}</dt><dd>{money(order.amount)}</dd></div>
        <div><dt>{t.billIssued} {clock(bill.issuedAt)}</dt><dd>{money(bill.itemAmount!)}</dd></div>
        {bill.unbilledAmount !== undefined || bill.unbilledQuantity ? <div><dt>{t.billRemaining}</dt>
          <dd>{bill.unbilledAmount !== undefined ? money(bill.unbilledAmount) : t.billRemainingCount.replace("{count}", String(bill.unbilledQuantity))}</dd></div> : null}
      </dl>
      <small>{t.billBasis}{bill.finalAmount != null ? ` · ${t.billFinal} ${money(bill.finalAmount)}` : ""}</small></> : null}
      {bill.relation === "review" && snapshotAt ? <small data-bill-recheck>{t.billRecheck.replace("{time}", clock(snapshotAt))}</small> : null}
    </div>;
  };
  const receiptView = (receipt: DetailReceipt) => {
    const timing = verifiedReceiptOrderUsage(receipt, detail?.snapshotAt ?? null, snapshotStatus === "ok" ? detail?.snapshotStatus ?? "" : "unavailable", detail?.businessDate ?? "");
    return <article key={receipt.id} className={styles.receipt}>
    <div className={styles.receiptHeading}>
      <details className={styles.receiptInfo}><summary title={t.receiptInfo}>
        <strong>{t.receiptNumber} #{receipt.number ?? receipt.id}</strong><span aria-hidden="true">⌄</span>
      </summary><dl className={styles.receiptFacts}>
        <div><dt>{t.businessDate}</dt><dd>{receipt.businessDate}</dd></div>
        <div><dt>{t.receiptBasis} · Asia/Ho_Chi_Minh</dt><dd><time dateTime={receipt.referenceAt ?? undefined}>{timestamp(receipt.referenceAt, lang, true)}</time></dd></div>
      </dl></details>
      <div className={styles.receiptBadges}>
        <span className={cx(styles.receiptBadge, receipt.canceled ? styles.receiptCanceled : receipt.validPaid ? styles.receiptValid : styles.receiptReview)}>
          {receipt.canceled ? t.canceledPayment : receipt.validPaid ? t.validPayment : t.reviewPayment}</span>
        {(receipt.canceled || receipt.validPaid) && receipt.uncertain ? <span className={cx(styles.receiptBadge, styles.receiptReview)}>{t.reviewPayment}</span> : null}
        {receipt.reissued ? <span className={styles.receiptBadge}>{t.reissuedPayment}</span> : null}
        {receipt.link !== "direct" ? <span className={styles.receiptBadge}>{t.mergedPayment}</span> : null}
      </div>
    </div>
    <div className={styles.receiptTotal}>
      <strong><span className={styles.srOnly}>{t.finalPaid} </span>{receipt.amount === null ? "—" : money(receipt.amount)}</strong>
    </div>
    <p className={styles.receiptTiming} title={timing ? t.paidOrderElapsedHint : `${t.receiptBasis} · Asia/Ho_Chi_Minh`}>
      {timing ? receiptOrderTimeRange(timing, t.minuteShort) : <>{t.paymentTimeLabel} <time dateTime={receipt.referenceAt ?? undefined}>{timestamp(receipt.referenceAt, lang)}</time></>}
    </p>
    {receipt.businessDate !== (detail?.businessDate ?? data?.businessDate) ? <p className={styles.receiptBusinessDate}>{t.businessDate}: {receipt.businessDate}</p> : null}
    {receipt.lines.length ? <details className={styles.receiptMenu}><summary>{t.receiptMenu} ({receipt.lines.length})</summary>
      <table className={styles.lines}><thead><tr><th>{t.menu}</th><th>{t.quantity}</th><th>{t.amount}</th></tr></thead><tbody>
        {receipt.lines.map(line => <tr key={line.id}><td title={line.name}>{localizedTableMenuName(line.name, lang)}{line.canceled ? ` · ${t.canceled}` : ""}</td>
          <td>{line.quantity ?? "—"}</td><td>{line.amount === null ? "—" : money(line.amount)}</td></tr>)}
      </tbody></table></details> : <p className={styles.muted}>{t.noLines}</p>}
  </article>; };

  return <main className={styles.page}>
    <h1 className={styles.srOnly}>{t.title}</h1>
    <header className={styles.overviewBar}>
      <dl className={styles.summary} aria-label={t.title}>{(["total", "occupied", "paidCumulative"] as const).map(key =>
        <div key={key} title={key === "paidCumulative" ? t.paidCumulativeHelp : key === "occupied" && data?.summary.occupiedPartial ? t.confirmedOccupied : undefined}><dt>{t.summaryLabels[key]}</dt><dd>{key === "occupied" && data?.summary.occupied == null && data?.summary.occupiedConfirmed != null && data.summary.occupiedPartial ? `${data.summary.occupiedConfirmed}+` : data?.summary[key] ?? "—"}
          {key === "paidCumulative" && data?.summary.paidCumulative == null && !normalWaiting ? <span className={styles.srOnly}>{t.paidCumulativeReview}</span> : null}
          {key === "occupied" && data?.summary.occupiedPartial && data.summary.occupiedConfirmed != null ? <span className={styles.srOnly}>{t.confirmedOccupied}</span> : null}
        </dd></div>)}</dl>
      <p className={cx(styles.basis, basisWarning && styles.basisWarning)}>
        {basisWarning ? <span className={styles.warnMark} aria-hidden="true">!</span> : null}
        {t.basis} <time dateTime={data?.snapshotAt ?? undefined} title={timestamp(data?.snapshotAt, lang)}>{clock(data?.snapshotAt)}</time>
        {basisWarning ? <span className={styles.srOnly}>{t.basisWarning}</span> : null}
      </p>
      <button className={styles.refresh} onClick={() => void load(true)} disabled={loading} aria-label={t.refresh} title={t.refresh}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M20 7v5h-5M4 17v-5h5" /><path d="M6.1 6.1A8 8 0 0 1 20 12M4 12a8 8 0 0 0 13.9 5.9" />
        </svg>
      </button>
    </header>
    {loading && !data ? <div role="status" className={styles.loadingCard}>
      <span className={styles.spinner} aria-hidden="true" /><span>{t.loading}</span>
    </div> : null}
    {boardNotice ? <div className={styles.overviewNotice}>{boardNotice}</div> : null}
    {data && data.summary.paidCumulative == null && !normalWaiting ? <p className={styles.cumulativeReview}>{t.paidCumulativeReview}</p> : null}
    <div className={styles.legend}>{(["idle", "occupied", "paid", "unknown", "reserved"] as const).map(state => <span key={state}
      title={state === "paid" ? t.completionEvidence : state === "idle" ? t.noOrders : t[state]}>
      <i className={cx(styles.swatch, stateClass[state])} aria-hidden="true" />
      <span aria-hidden="true">{t.legendLabels[state]}</span>
      <span className={styles.srOnly}>{state === "idle" ? t.noOrders : state === "paid" ? t.completionEvidence : t[state]}</span>
    </span>)}</div>
    {data ? <div className={styles.areas}>{areas.map(area => {
      const areaTables = data?.tables.filter(item => item.area === area) ?? [];
      return <section key={area} className={styles.area}>
      <div className={styles.areaHeader}><h2>{areaName(area)}</h2><span>· {areaTables.length}{t.tableCountSuffix}</span></div>
      <div className={cx(styles.tiles, area === "bar" && styles.barTiles)}>{areaTables.map(item => {
        const start = data ? verifiedOrderStart(item, data.snapshotAt, data.serverNow, data.snapshotStatus, data.businessDate) : null;
        const paidAt = data ? verifiedPaidReferenceTime(item, data.snapshotAt, data.serverNow, data.snapshotStatus, data.businessDate) : null;
        const confirming = item.state === "unknown" && !!item.paymentPending && data?.snapshotStatus === "ok";
        const mergeLabel = mergeText(item, data?.snapshotStatus);
        const reservation = reservations?.byTable.get(item.id);
        const reservationTileSnapshot = data.snapshotStatus === "ok"
          || (data.snapshotStatus === "waiting" && beforeOpening && normalWaiting && !collectionWarning);
        const reservedIdle = reservation && item.state === "idle" && reservationTileSnapshot
          && data.catalogStatus === "ok" && !failed && !delayed && !item.paymentPending && !item.merge;
        return <button key={item.id}
        className={cx(styles.tile, reservedIdle ? styles.reserved : stateClass[item.state], selected?.kind === "table" && selected.id === item.id && styles.selected)}
        aria-label={`${item.name} · ${areaName(item.area)} · ${confirming ? t.paymentPending : t[item.state]}${mergeLabel ? ` · ${mergeLabel}` : ""}${start ? ` · ${t.started} ${clock(start)}` : ""}${paidAt ? ` · ${t.receiptBasis} ${clock(paidAt)}` : ""}${reservation ? ` · ${home.nextReservation} ${clock(reservation.reservedAt)}` : ""}`} aria-haspopup="dialog"
        onClick={() => { setDetailResult(null); setSelected({ kind: "table", id: item.id, scope }); }}>
        <strong>{item.name}</strong>
        {confirming ? <span className={cx(styles.tileStart, styles.tileNotice)}>{t.paymentPending}</span> : null}
        {mergeLabel ? <span className={cx(styles.tileStart, styles.tileNotice)}><span aria-hidden="true">🔗</span> {mergeLabel}</span> : null}
        {start ? <time className={styles.tileStart} dateTime={start} title={t.orderStartedHint}><span aria-hidden="true">🕒</span> {clock(start)}</time> : null}
        {paidAt ? <time className={cx(styles.tileStart, styles.tilePaidTime)} dateTime={paidAt} title={t.receiptBasis}><span aria-hidden="true">🕒</span> {clock(paidAt)}</time> : null}
        {reservation && (confirming || mergeLabel || start || paidAt
          ? <span className={styles.reservationDot} aria-hidden="true" />
          : <time className={styles.reservationTime} dateTime={reservation.reservedAt}>
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="1.5" y="3" width="13" height="11" rx="2" /><path d="M5 1.5v3m6-3v3M2 6h12m-8.5 4 1.5 1.5 3-3" />
            </svg>
            {clock(reservation.reservedAt)}
          </time>)}
      </button>; })}</div>
      {!areaTables.length ? <p className={styles.muted}>{t.noArea}</p> : null}
    </section>; })}</div> : null}
    {data && data.unlinked.length > 0 ? <details className={styles.unlinked}><summary>{t.unlinked} ({data.unlinked.length})</summary>
      {data.unlinked.map(order => <button key={order.id} onClick={() => setSelected({ kind: "order", id: order.id, scope })}>
        {order.tableName?.trim().toUpperCase() === "BAR" ? t.barUnlinked : order.tableName || t.unknown} · {t.order} {order.number ?? "—"}</button>)}
    </details> : null}
    <dialog ref={dialog} className={styles.sheet} aria-labelledby="table-detail-title" onCancel={() => setSelected(null)}
      onKeyDown={event => {
        if (event.key !== "Tab") return;
        const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]")]
          .filter(el => el.tabIndex >= 0 && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden");
        const first = focusable[0], last = focusable.at(-1);
        if (first && last && (event.shiftKey && document.activeElement === first || !event.shiftKey && document.activeElement === last || !focusable.includes(document.activeElement as HTMLElement))) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }}
      onPointerDown={event => {
        const r = event.currentTarget.getBoundingClientRect();
        backdropPress.current = event.target === event.currentTarget && (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom);
      }} onClick={event => {
        const r = event.currentTarget.getBoundingClientRect();
        if (backdropPress.current && event.target === event.currentTarget && (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom)) setSelected(null);
        backdropPress.current = false;
      }}>
      <header className={`${styles.header} ${styles.sheetHeader}`}><div className={styles.sheetTitle}><h2 id="table-detail-title">{tile ? detailTableName(tile, lang) : unlinked?.tableName ?? t.details}</h2>
        {tile ? <div className={styles.sheetMeta}><span className={styles.detailState} title={tile.state === "occupied" ? t.orderElapsedHint : tile.state === "paid" && elapsed !== null ? t.paidOrderElapsedHint : tile.state === "idle" && snapshotStatus === "ok" ? t.noOrders : undefined}>
          <span className={styles.stateDot} data-state={detailWaiting ? beforeOpening ? "idle" : "unknown" : snapshotStatus === "ok" ? tile.state : "unknown"} aria-hidden="true" />
          {detailWaiting ? waitingLabel : detailConfirming ? t.paymentPending : t.detailStates[snapshotStatus === "ok" ? tile.state : "unknown"]}{elapsed !== null ? ` · ${elapsed}${t.minuteShort}` : ""}
        </span>{snapshotStatus === "ok" && tile.state !== "unknown" && snapshotAt && Date.parse(snapshotAt) <= Date.parse(data?.serverNow ?? "")
          ? <time className={styles.detailClock} dateTime={snapshotAt} title={`${t.collectedLabel}: ${timestamp(snapshotAt, lang)}`}>🕒 {clock(snapshotAt)}</time> : null}</div> : null}
      </div><div className={styles.sheetActions}>
        {tile?.state === "paid" && snapshotStatus === "ok" ? <button disabled={failed || !detailFresh || !detail?.cleaning.enabled || saveState?.busy} className={styles.cleanButton}
          aria-label={t.cleanAction} title={!failed && detailFresh && detail?.cleaning.enabled ? t.cleanAction : cleaningReason} aria-describedby="table-cleaning-reason"
          aria-busy={saveState?.id === tile.id && saveState.busy} onClick={() => void cleanTable()}>🧹</button> : null}
        <button className={styles.closeButton} aria-label={t.close} title={t.close} onClick={() => setSelected(null)}>×</button>
      </div></header>
      {tile?.state === "paid" ? <span id="table-cleaning-reason" className={styles.srOnly}>{cleaningReason}</span> : null}
      {compactWarning ? <p role="alert" className={styles.compactWarning} data-code={cleaningFailure?.code ?? detailError?.code} data-stage={detailError?.stage} data-status={cleaningFailure?.status ?? detailError?.status}>{compactWarning}</p> : null}
      {neutralDetailFailure ? <span hidden data-code={detailError?.code} data-stage={detailError?.stage} data-status={detailError?.status} /> : null}
      {detail && !detailFresh && !detailWaiting ? <p role="status" className={detailFailed || presentation.paymentChanged ? styles.muted : styles.srOnly}>{detailFailed ? t.detailRefreshFailed : t.detailRefreshing}</p> : null}
      {cleaningFailure?.kind === "saved_refresh" ? <p role="status" className={styles.muted}>{t.cleanSavedRefresh}</p> : null}
      {tile?.paymentObservation?.expired && snapshotStatus === "ok" ? <p className={styles.paymentSafety}>{t.automaticallyRetired.replace("{minutes}",
        String((Date.parse(tile.paymentObservation.expiresAt) - Date.parse(tile.paymentObservation.firstVerifiedAt)) / 60_000))}</p> : null}
      {tile?.merge && snapshotStatus === "ok" ? <p className={styles.paymentSafety}>🔗 {mergeText(tile, snapshotStatus)} · {t.mergedTables}: {[tile.name, ...tile.merge.tables].join(", ")} · {t.mergeSafety}</p> : null}
      {tile ? <section className={styles.reservationStatus} aria-label={home.nextReservation}>
        {nextReservation ? <p><strong>{home.nextReservation}</strong> · <time dateTime={nextReservation.reservedAt}>{clock(nextReservation.reservedAt)}</time>
          {" · "}{home.party(nextReservation.partySize)}{nextReservation.count > 1 ? ` · ${home.more(nextReservation.count - 1)}` : ""}</p>
          : <p>{reservations ? home.noAssignedReservation : reservationStatus}</p>}
        <Link href="/tables/reservations" prefetch={false}>{home.reservationLink}</Link>
      </section> : null}
      {detailWaiting ? <p role="status" className={cx(styles.emptyOrder, styles.idleEmpty)}><span aria-hidden="true">🕒</span><span>{waitingMessage}</span></p>
        : tile?.state === "idle" && snapshotStatus === "ok" ? <p className={cx(styles.emptyOrder, styles.idleEmpty)} title={t.noOrders}>
        <span aria-hidden="true">🍽️</span><span>{t.noCurrentOrders}</span></p>
        : currentOrders.length ? <section className={styles.detailSection} aria-label={t.currentOrders}>{currentOrders.map(billView)}{retainedOrders.map(billView)}{currentOrders.map((order, index) => orderView(order, index, true))}
          {retainedOrders.some(order => order.bill) ? <details><summary>{t.retainedOrders}</summary>{retainedOrders.filter(order => order.bill).map((order, index) => orderView(order, index))}</details> : null}</section>
        : !tile || tile.state === "unknown" || snapshotStatus !== "ok" ? <>{!compactWarning ? <p className={styles.emptyOrder}>{detailConfirming ? t.paymentPending : t.orderCheck}</p> : null}
          {retainedOrders.map(billView)}
          {retainedOrders.length ? <details className={styles.detailSection}><summary>{retainedOrders.some(order => order.quarantined) ? t.quarantinedOrders : t.retainedOrders}</summary>{retainedOrders.map((order, index) => orderView(order, index))}</details> : null}</> : null}
      {mergedSourceOrders.length && snapshotStatus === "ok" ? <details className={styles.detailSection}><summary>{t.mergedSourceOrders}</summary>
        {mergedSourceOrders.map((order, index) => orderView(order, index))}</details> : null}
      {/* Superseded quarantine records: separate and collapsed, never current, paid or summed. */}
      {quarantinedOrders.length && !detailWaiting && snapshotStatus === "ok" && (currentOrders.length || tile?.state === "paid")
        ? <details className={styles.detailSection}><summary>{t.quarantinedHistory}</summary>{quarantinedOrders.map((order, index) => orderView(order, index))}</details> : null}
      {tile ? <>
        {tile.state === "paid" && !detail && !detailFailed ? <p role="status" className={styles.muted}>{t.historyLoading}</p> : null}
        {standaloneReceipt ? <section className={styles.detailSection}><h3>🧾 {t.latestPayment}
          {usageCount !== null && Number.isSafeInteger(usageCount) && usageCount >= 2
            ? <span className={styles.usageCount}> · {t.todayUsage.replace("{count}", String(usageCount))}</span> : null}</h3>
          {receiptView(standaloneReceipt)}
          {tile.state === "paid" && !detail?.merges.length ? <p className={styles.paymentSafety}>{t.completionEvidence}</p> : null}
        </section> : null}
        {detail?.merges.length ? <section className={styles.detailSection}><h3>🔗 {t.mergedPayment}</h3>
          {detail.merges.map(merge => <article key={merge.receiptId} className={styles.receipt}>
            <strong>{t.receiptNumber} #{detail.current.find(r => r.id === merge.receiptId)?.number ?? merge.receiptId}</strong>
            <p>{merge.verified ? t.mergeVerified : t.mergeReview}</p>
            <p>{t.sourceTables}: {merge.tables.join(" · ")}</p><p>{t.receiptTable}: {merge.receiptTable ?? "—"}</p>
          </article>)}<p className={styles.paymentSafety}>{t.mergeSafety}</p>
        </section> : null}
        {detail && paymentHistory.length > 0 ? <details className={`${styles.detailSection} ${styles.paymentHistory}`}>
          <summary>{t.paymentHistory} · {detail.businessDate} ({paymentHistory.length})</summary>{paymentHistory.map(receiptView)}</details> : null}
      </> : null}
    </dialog>
  </main>;
}
