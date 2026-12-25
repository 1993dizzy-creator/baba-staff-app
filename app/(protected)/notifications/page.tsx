"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, MouseEvent } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Container from "@/components/Container";
import LoadingState from "@/components/LoadingState";
import PushDeviceSettings from "@/components/notifications/PushDeviceSettings";
import { NotificationDetailDialog } from "@/components/notifications/NotificationDetailDialog";
import { ExtraWorkReviewPanel, useExtraWorkReviews, type ExtraWorkGroup } from "@/components/notifications/ExtraWorkReviewPanel";
import ExtraWorkReviewDialog, { type ExtraWorkDialogResult } from "@/components/payroll/ExtraWorkReviewDialog";
import PushWorkIcon from "@/components/notifications/PushWorkIcon";
import { NotificationRefreshButton } from "@/components/notifications/NotificationRefreshButton";
import { AdminWork, notificationWorkHref, useAdminWorkScope } from "@/components/work-banner/AdminWork";
import { useLanguage } from "@/lib/language-context";
import { notificationDetailText, notificationHubText, notificationText } from "@/lib/text/notifications";
import { extraWorkDialogText } from "@/lib/text/extra-work-review";
import { notificationCardText } from "@/lib/notifications/card";
import { reviewSubject } from "@/lib/notifications/attendance-review";
import { extraWorkSubject } from "@/lib/notifications/extra-work-review";
import {
  isManualCheckType,
  isSafeInternalHref,
  type NotificationFilter,
  type NotificationItem,
} from "@/lib/notifications/types";
import {
  announceNotificationsChanged,
  getNotificationSummary,
  getServerNotificationSummary,
  readCachedUserKey,
  refreshNotificationSummary,
  subscribeNotificationSummary,
} from "@/lib/notifications/client";

type LoadState = "loading" | "ready" | "error" | "unavailable" | "denied";
type PageResult =
  | { kind: "ok"; items: NotificationItem[]; nextBeforeId: number | null }
  | { kind: "unavailable" | "denied" | "error" };

// A periodic refresh re-reads at most this many loaded pages; anything older is dropped and can be
// loaded again with "more". Keeps one refresh bounded while preserving the visible list and scroll.
const MAX_REFRESH_PAGES = 5;
const PAGE_SIZE = 30;

async function fetchPage(filter: NotificationFilter, before: number | null, signal: AbortSignal): Promise<PageResult> {
  const query = new URLSearchParams({ filter });
  if (before) query.set("before", String(before));
  const response = await fetch(`/api/notifications?${query}`, { cache: "no-store", signal });
  const json = await response.json().catch(() => null);
  if (response.status === 401 || response.status === 403) return { kind: "denied" };
  if (response.ok && json?.ok === true && json.available === false) return { kind: "unavailable" };
  if (!response.ok || json?.ok !== true || json.available !== true || !Array.isArray(json.items)) return { kind: "error" };
  return { kind: "ok", items: json.items as NotificationItem[], nextBeforeId: (json.nextBeforeId as number | null) ?? null };
}

// 09-STATUS tabs: All (every visible notification, open and resolved), Unresolved (default) and Resolved,
// each one server filter, so paging and the list are exactly the server's (no client-side post-filtering).
// The API/RPC keep all four filters (all, unread, open, resolved); the unread tab is no longer shown.
const HISTORY_TABS = ["all", "open", "resolved"] as const satisfies readonly NotificationFilter[];

// 09-B-1: importance is the icon tile's colour (no separate severity row); resolved items are muted.
const severityTone = {
  urgent: { color: "#b91c1c", background: "#fef2f2" },
  warning: { color: "#b45309", background: "#fffbeb" },
  normal: { color: "#475569", background: "#f1f5f9" },
} as const;
/** 10E-UI: cards read (and decided) in the detail window; every other type keeps its card and its link. */
const opensDetail = (item: NotificationItem) => isManualCheckType(item.typeCode) || reviewSubject(item) !== null;
const resolvedTone = { color: "#94a3b8", background: "#f1f5f9" } as const;

function formatTime(value: string, lang: "ko" | "vi") {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  // Compact, same Asia/Ho_Chi_Minh time as before: KO "12.20 22:54", VI "20/12 22:54" (fits the card's top row).
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date).map((part) => [part.type, part.value]));
  const time = `${parts.hour}:${parts.minute}`;
  return lang === "vi" ? `${parts.day}/${parts.month} ${time}` : `${parts.month}.${parts.day} ${time}`;
}

export default function NotificationsPage() {
  return <Suspense fallback={null}><NotificationHub /></Suspense>;
}

const VIEW_COMMIT_TIMEOUT_MS = 2000;

function NotificationHub() {
  const { lang } = useLanguage();
  const params = useSearchParams();
  const workScope = useAdminWorkScope();
  const showWork = workScope !== null && params?.get("view") === "work";
  const t = notificationHubText[lang];
  const committedView = useRef(showWork);
  const pendingView = useRef<{ href: string; work: boolean; timeout: number } | null>(null);
  const cancelView = useCallback(() => {
    if (!pendingView.current) return;
    window.clearTimeout(pendingView.current.timeout);
    pendingView.current = null;
  }, []);

  useEffect(() => {
    committedView.current = showWork;
    if (workScope === null || pendingView.current?.work === showWork) cancelView();
  }, [cancelView, showWork, workScope]);

  useEffect(() => {
    window.addEventListener("popstate", cancelView);
    return () => {
      window.removeEventListener("popstate", cancelView);
      cancelView();
    };
  }, [cancelView]);

  function switchView(event: MouseEvent<HTMLAnchorElement>, work: boolean) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const href = event.currentTarget.href;
    const from = window.location.href;
    if (new URL(href).pathname !== window.location.pathname) return;
    event.preventDefault();
    if (pendingView.current?.href === href) return;
    const urlShowsWork = new URL(from).searchParams.get("view") === "work";
    if (showWork === work && urlShowsWork === work) return;
    cancelView();

    pendingView.current = { href, work, timeout: window.setTimeout(() => {
      pendingView.current = null;
      // Reuse the entry created by pushState. A later navigation owns any other URL.
      if (window.location.href === href) {
        if (committedView.current !== work) window.location.replace(href);
      }
      else if (window.location.href === from) window.location.assign(href);
    }, VIEW_COMMIT_TIMEOUT_MS) };
    // These two views use the same mounted route. Avoid a server component request from an older PWA shell.
    try {
      window.history.pushState(null, "", href);
    } catch {
      cancelView();
      window.location.assign(href);
    }
  }

  return <Container>
    {workScope !== null && <nav style={styles.views} aria-label={t.navigation}>
      <a href={notificationWorkHref} aria-current={showWork ? "page" : undefined} onClick={event => switchView(event, true)}
        style={{ ...styles.view, ...(showWork ? styles.viewActive : null) }}>{t.work}</a>
      <a href="/notifications" aria-current={showWork ? undefined : "page"} onClick={event => switchView(event, false)}
        style={{ ...styles.view, ...(!showWork ? styles.viewActive : null) }}>{t.history}</a>
    </nav>}
    {showWork ? <AdminWork lang={lang} hub /> : <NotificationHistory />}
  </Container>;
}

function NotificationHistory() {
  const { lang } = useLanguage();
  const t = notificationText[lang];
  const router = useRouter();
  const [filter, setFilter] = useState<NotificationFilter>("open");
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [state, setState] = useState<LoadState>("loading");
  const [nextBeforeId, setNextBeforeId] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [actionError, setActionError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const generationRef = useRef(0);
  const userKeyRef = useRef<string | null>(null);
  const itemsRef = useRef<NotificationItem[]>([]);
  useEffect(() => { itemsRef.current = items; }, [items]);
  const summary = useSyncExternalStore(subscribeNotificationSummary, getNotificationSummary, getServerNotificationSummary);

  const [selected, setSelected] = useState<{ userKey: string | null; item: NotificationItem } | null>(null);
  const [extraWorkGroup, setExtraWorkGroup] = useState<ExtraWorkGroup | null>(null);
  const [notice, setNotice] = useState("");
  const extraWork = useExtraWorkReviews(items, summary.tick, lang);
  // 11-B2: the open extra-work notifications of one payroll month (their link) share one card, at the newest one's place.
  const extraWorkGroups = useMemo(() => {
    const groups = new Map<string, NotificationItem[]>();
    for (const item of items) if (extraWorkSubject(item) !== null) groups.set(item.href ?? "", [...(groups.get(item.href ?? "") ?? []), item]);
    return groups;
  }, [items]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  /** Starts a new read; any older read (and its late answer) is discarded. */
  const begin = useCallback(() => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const generation = ++generationRef.current;
    const userKey = readCachedUserKey();
    userKeyRef.current = userKey;
    const current = () => generation === generationRef.current && !controller.signal.aborted && readCachedUserKey() === userKey;
    return { signal: controller.signal, current };
  }, []);

  /** Denied (logged out / permission changed): never keep showing earlier notifications. */
  const deny = useCallback(() => {
    setSelected(null);
    setExtraWorkGroup(null);
    setItems([]);
    setNextBeforeId(null);
    setRefreshing(false);
    setActionError("");
    setState("denied");
  }, []);

  const loadFirst = useCallback(async (nextFilter: NotificationFilter) => {
    const { signal, current } = begin();
    setState("loading");
    setActionError("");
    let result: PageResult;
    try { result = await fetchPage(nextFilter, null, signal); } catch { result = { kind: "error" }; }
    if (!current()) return;
    if (result.kind !== "ok") {
      if (result.kind === "denied") deny();
      else { setItems([]); setState(result.kind === "unavailable" ? "unavailable" : "error"); }
      return;
    }
    setItems(result.items);
    setNextBeforeId(result.nextBeforeId);
    setState("ready");
  }, [begin, deny]);

  /** Re-reads the pages already on screen (new events, read/resolve changes, permission changes). */
  const reloadLoaded = useCallback(async (nextFilter: NotificationFilter) => {
    const pages = Math.min(MAX_REFRESH_PAGES, Math.max(1, Math.ceil(itemsRef.current.length / PAGE_SIZE)));
    const { signal, current } = begin();
    setRefreshing(true);
    const collected: NotificationItem[] = [];
    let cursor: number | null = null;
    let outcome: PageResult = { kind: "error" };
    try {
      for (let page = 0; page < pages; page++) {
        const result: PageResult = await fetchPage(nextFilter, cursor, signal);
        outcome = result;
        if (result.kind !== "ok") break;
        collected.push(...result.items);
        cursor = result.nextBeforeId;
        if (!cursor) break;
      }
    } catch { outcome = { kind: "error" }; }
    if (!current()) return;
    setRefreshing(false);
    if (outcome.kind === "denied") return deny();
    if (outcome.kind === "unavailable") { setItems([]); setState("unavailable"); return; }
    if (outcome.kind === "error") { setActionError(t.refreshFailed); return; }
    setItems(collected);
    setNextBeforeId(cursor);
    setState("ready");
    setActionError("");
  }, [begin, deny, t.refreshFailed]);

  useEffect(() => {
    void loadFirst(filter);
    announceNotificationsChanged();
  }, [filter, loadFirst]);

  // Follow the bell: every poll (120 s, visible only), app re-entry and manual refresh re-reads the list.
  const lastTickRef = useRef(summary.tick);
  useEffect(() => {
    if (summary.tick === lastTickRef.current) return;
    lastTickRef.current = summary.tick;
    if (summary.userKey !== userKeyRef.current) { setSelected(null); setExtraWorkGroup(null); setItems([]); void loadFirst(filter); return; }
    void reloadLoaded(filter);
  }, [summary.tick, summary.userKey, filter, loadFirst, reloadLoaded]);

  useEffect(() => {
    // Another user on this device: never show the previous user's list.
    const onUser = () => {
      if (readCachedUserKey() !== userKeyRef.current) { setSelected(null); setExtraWorkGroup(null); setItems([]); void loadFirst(filter); }
    };
    window.addEventListener("baba_user_updated", onUser);
    window.addEventListener("storage", onUser);
    return () => {
      window.removeEventListener("baba_user_updated", onUser);
      window.removeEventListener("storage", onUser);
      controllerRef.current?.abort();
    };
  }, [filter, loadFirst]);

  async function loadMore() {
    if (!nextBeforeId || loadingMore) return;
    setLoadingMore(true);
    const { signal, current } = begin();
    let result: PageResult;
    try { result = await fetchPage(filter, nextBeforeId, signal); } catch { result = { kind: "error" }; }
    setLoadingMore(false);
    if (!current()) return;
    if (result.kind === "denied") return deny();
    if (result.kind !== "ok") { setActionError(t.error); return; }
    const loaded = result;
    setItems((existing) => {
      const seen = new Set(existing.map((item) => item.id));
      return [...existing, ...loaded.items.filter((item) => !seen.has(item.id))];
    });
    setNextBeforeId(loaded.nextBeforeId);
  }

  /** Success only when the RPC really ran (available: true); not-installed is not a success. */
  async function postRead(body: Record<string, unknown>) {
    const response = await fetch("/api/notifications/read", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store",
    });
    const json = await response.json().catch(() => null);
    if (response.status === 401 || response.status === 403) { deny(); return null; }
    return response.ok && json?.ok === true && json.available === true ? json : null;
  }

  /**
   * 09-STATUS: opening a work screen still records the existing per-account read (compatibility and
   * history), but read state is no longer shown and never changes the badge (which counts unresolved
   * notifications), so a failed read neither blocks the move nor shows an error.
   */
  async function recordOpened(item: NotificationItem) {
    if (item.readAt) return;
    try {
      const json = await postRead({ id: item.id });
      const readAt = (json?.item as NotificationItem | undefined)?.readAt;
      if (readAt) setItems((current) => current.map((entry) => (entry.id === item.id ? { ...entry, readAt } : entry)));
    } catch { /* history only */ }
  }

  async function openItem(item: NotificationItem) {
    if (!isSafeInternalHref(item.href) || busyId !== null) return;
    const userKey = readCachedUserKey();
    setBusyId(item.id);
    try {
      await recordOpened(item);
    } finally {
      if (mounted.current) setBusyId(null);
    }
    if (mounted.current && readCachedUserKey() === userKey) router.push(item.href);
  }

  function openDetail(item: NotificationItem) {
    setNotice("");
    setSelected({ userKey: readCachedUserKey(), item });
  }

  /**
   * The notifications that were open when the window opened leave at once, never a later one about the same record.
   * The window itself asks for the badge and the list (the server's own resolution).
   */
  function closeExtraWork({ savedIds, unsettled }: ExtraWorkDialogResult) {
    setExtraWorkGroup(null);
    extraWork.settle(savedIds.flatMap((id) => extraWorkGroup?.events.get(id) ?? []), unsettled);
  }
  /** Its own notification is still open on the list as last read: otherwise it ended or cannot be confirmed. */
  const extraWorkOpen = (id: number) => state === "ready" && items.some((item) => item.id === extraWorkGroup?.events.get(id) && extraWorkSubject(item) === id);

  /** The server recorded the confirmation: this card is handled now; the list and the badge are then read again. */
  function onConfirmed(id: number, check: NotificationItem["check"]) {
    setSelected(null);
    setNotice(notificationDetailText[lang].saved);
    setItems((current) => (filter === "open" ? current.filter((item) => item.id !== id)
      : current.map((item) => (item.id === id ? { ...item, status: "resolved" as const, check, checkVersion: null } : item))));
    void refreshNotificationSummary("manual");
  }

  return (
    <>
      <div style={styles.headerRow}>
        <h1 style={styles.title}>{t.title}</h1>
        <div style={styles.headerActions}>
          {state === "ready" || state === "error" ? (
            <NotificationRefreshButton
              aria-label={t.refresh}
              aria-busy={refreshing}
              title={refreshing ? t.loading : t.refresh}
              disabled={refreshing || busyId !== null}
              onClick={() => { extraWork.reload(); void refreshNotificationSummary("manual"); }}
            />
          ) : null}
        </div>
      </div>

      <PushDeviceSettings />

      <nav style={styles.filters} aria-label={t.title}>
        {HISTORY_TABS.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            onClick={() => { setNotice(""); setFilter(value); }}
            style={{ ...styles.filter, ...(filter === value ? styles.filterActive : null) }}
          >
            {t.tabs[value]}
          </button>
        ))}
      </nav>

      {notice ? <p role="status" style={styles.notice}>{notice}</p> : null}
      {actionError ? <p role="alert" style={styles.error}>{actionError}</p> : null}

      {state === "loading" ? <LoadingState label={t.loading} variant="page" /> : null}
      {state === "unavailable" ? <p style={styles.status}>{t.notInstalled}</p> : null}
      {state === "denied" ? <p role="alert" style={styles.status}>{t.denied}</p> : null}
      {state === "error" ? (
        <div style={styles.errorBox} role="alert">
          <span>{t.error}</span>
          <button type="button" style={styles.secondaryButton} onClick={() => void loadFirst(filter)}>{t.retry}</button>
        </div>
      ) : null}
      {state === "ready" && items.length === 0 ? <p style={styles.status}>{t.empty}</p> : null}

      {state === "ready" && items.length > 0 ? (
        <ul style={styles.list}>
          {items.map((item) => {
            const title = lang === "vi" ? item.titleVi : item.titleKo;
            const card = notificationCardText(item, lang);
            const detail = opensDetail(item);
            const canOpen = detail || isSafeInternalHref(item.href);
            const resolved = item.status === "resolved";
            const extraWorkItems = extraWorkSubject(item) !== null ? extraWorkGroups.get(item.href ?? "") : undefined;
            if (extraWorkItems && extraWorkItems[0].id !== item.id) return null;
            const month = extraWorkItems ? /[?&]month=(\d{4}-\d{2})(?:&|$)/.exec(item.href ?? "")?.[1] : undefined;
            const summaryLine = extraWorkItems ? [month, extraWorkDialogText[lang].count(extraWorkItems.length)].filter(Boolean).join(" · ") : card.detail;
            const tone = resolved ? resolvedTone : severityTone[item.severity] ?? severityTone.normal;
            const severity = t.severity[item.severity] ?? item.severity;
            return (
              <li key={extraWorkItems ? `extra-work:${item.href}` : item.id} data-notification-id={item.id} data-status={item.status} data-read={item.readAt ? "read" : "unread"}
                data-summarized={card.summarized ? "1" : "0"} style={{ ...styles.card, ...(resolved ? styles.cardResolved : null), ...(extraWorkItems ? styles.cardDirect : null), ...(detail ? styles.cardDetail : null) }}
                onClick={detail ? (event) => { if (!(event.target as Element).closest("button")) openDetail(item); } : undefined}>
                <div style={styles.side}>
                  <span style={{ ...styles.icon, color: tone.color, background: tone.background }} role="img" aria-label={severity} title={severity}>
                    <PushWorkIcon code={item.typeCode} color={tone.color} />
                  </span>
                  <span data-notification-status style={{ ...styles.cardStatus, color: resolved ? "#15803d" : tone.color }}>{item.check ? notificationDetailText[lang].cardChecked : t.cardStatus[item.status]}</span>
                </div>
                <div style={styles.content}>
                  <div style={styles.topRow}>
                    <div data-notification-title style={{ ...styles.itemTitle, color: resolved ? "#475569" : "#111827" }}>
                      {card.label}
                    </div>
                    <time style={styles.time} dateTime={item.firstObservedAt} title={t.occurredAt}>{formatTime(item.firstObservedAt, lang)}</time>
                  </div>
                  {summaryLine ? <div data-notification-detail style={styles.detail}>{card.emphasis && card.detail
                    ? <>{card.detail.slice(0, card.emphasis[0])}<strong data-emphasis style={styles.emphasis}>{card.detail.slice(...card.emphasis)}</strong>{card.detail.slice(card.emphasis[1])}</>
                    : summaryLine}</div> : null}
                </div>
                {canOpen ? (
                  <button type="button" style={styles.openButton} aria-label={`${detail ? notificationDetailText[lang].open : t.open}: ${detail ? card.label : title}`}
                    title={detail ? notificationDetailText[lang].open : t.open} aria-haspopup={detail ? "dialog" : undefined}
                    disabled={busyId !== null} onClick={() => (detail ? openDetail(item) : void openItem(item))}>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="m9 6 6 6-6 6" /></svg>
                  </button>
                ) : null}
                {extraWorkItems ? <ExtraWorkReviewPanel items={extraWorkItems} lang={lang} more={nextBeforeId !== null} state={extraWork} onOpen={setExtraWorkGroup} /> : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {state === "ready" && nextBeforeId ? (
        <button type="button" style={styles.moreButton} disabled={loadingMore} onClick={loadMore}>
          {loadingMore ? t.loading : t.loadMore}
        </button>
      ) : null}

      {extraWorkGroup ? <ExtraWorkReviewDialog key={extraWorkGroup.key} lang={lang} name={extraWorkGroup.name} userId={extraWorkGroup.userId} month={extraWorkGroup.month} isOpenEvent={extraWorkOpen}
        ids={extraWorkGroup.reviews.map((review) => review.attendanceRecordId)} initial={extraWorkGroup.reviews} onClose={closeExtraWork} /> : null}
      {selected ? <NotificationDetailDialog key={selected.item.id} lang={lang} tick={summary.tick} userKey={selected.userKey}
        item={reviewSubject(selected.item) !== null ? selected.item : items.find((item) => item.id === selected.item.id) ?? selected.item}
        onClose={() => setSelected(null)} onConfirmed={onConfirmed} /> : null}
    </>
  );
}

const styles = {
  views: { display: "flex", gap: 4, padding: 4, marginBottom: 12, border: "1px solid #e2e8f0", borderRadius: 12, background: "#f8fafc" },
  view: {
    flex: 1, minWidth: 0, padding: "8px 6px", borderRadius: 8, textAlign: "center",
    color: "#475569", fontSize: 14, fontWeight: 650, overflowWrap: "anywhere", textDecoration: "none",
  },
  viewActive: { color: "#111827", background: "#fff", boxShadow: "0 1px 3px rgba(15,23,42,0.12)", fontWeight: 800 },
  headerRow: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 12 },
  headerActions: { display: "flex", flexWrap: "wrap", gap: 8 },
  title: { margin: 0, fontSize: 20, fontWeight: 800, color: "#111827" },
  filters: { display: "flex", borderBottom: "1px solid #e5e7eb", marginBottom: 12 },
  filter: {
    flex: 1, minWidth: 0, padding: "12px 0 10px", fontSize: 14, fontWeight: 600, color: "#9ca3af",
    background: "transparent", border: 0, borderBottom: "3px solid transparent", whiteSpace: "nowrap", cursor: "pointer",
  },
  filterActive: { fontWeight: 800, color: "#111827", borderBottom: "3px solid #111827" },
  status: { padding: "28px 0", textAlign: "center", color: "#6b7280", fontSize: 14 },
  error: { color: "#b91c1c", fontSize: 13, fontWeight: 700, margin: "0 0 10px" },
  notice: { color: "#15803d", fontSize: 13, fontWeight: 700, margin: "0 0 10px" },
  errorBox: {
    display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: 14, borderRadius: 14,
    background: "#fef2f2", color: "#b91c1c", fontSize: 14, fontWeight: 700, border: "1px solid #fecaca",
  },
  list: { listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 },
  // 09-UI-FINAL: two rows (area - type / key fact) with the icon over the status; ~64px for a plain card.
  // Text wraps instead of being clipped, so long names and Vietnamese only make the card taller.
  card: {
    display: "flex", alignItems: "flex-start", gap: 8, minWidth: 0, padding: "7px 2px 7px 8px",
    background: "#fff", border: "1px solid #e2e8f0", borderRadius: 12, overflowWrap: "anywhere",
  },
  cardResolved: { background: "#f8fafc" },
  // 10E: the extra work decision sits under the same slim card row.
  cardDirect: { flexWrap: "wrap" },
  cardDetail: { cursor: "pointer" },
  emphasis: { color: "#dc2626", fontWeight: 750 },
  side: { flex: "none", width: 44, display: "flex", flexDirection: "column", alignItems: "center", gap: 2 },
  icon: {
    flex: "none", display: "inline-flex", alignItems: "center", justifyContent: "center",
    width: 30, height: 30, borderRadius: 9,
  },
  cardStatus: { maxWidth: "100%", fontSize: 10.5, fontWeight: 800, lineHeight: 1.2, textAlign: "center", wordBreak: "keep-all", overflowWrap: "anywhere" },
  content: { flex: 1, minWidth: 0, paddingTop: 2 },
  topRow: { display: "flex", alignItems: "baseline", gap: 8, minWidth: 0 },
  // keep-all: Korean breaks between words; overflowWrap still breaks any over-long token (no clipping).
  // 09-STATUS: one weight for every card (read state is not shown).
  itemTitle: { flex: 1, minWidth: 0, fontSize: 14.5, fontWeight: 750, lineHeight: 1.3, wordBreak: "keep-all", overflowWrap: "anywhere" },
  time: { flex: "none", fontSize: 12, color: "#64748b", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" },
  detail: {
    minWidth: 0, marginTop: 2, fontSize: 13, color: "#374151", lineHeight: 1.4,
    whiteSpace: "pre-line", wordBreak: "keep-all", overflowWrap: "anywhere",
  },
  openButton: {
    flex: "none", alignSelf: "center", display: "inline-flex", alignItems: "center", justifyContent: "center",
    width: 28, height: 44, border: 0, borderRadius: 8, padding: 0, background: "transparent", color: "#94a3b8", cursor: "pointer",
  },
  secondaryButton: {
    border: "1px solid #d1d5db", borderRadius: 10, padding: "8px 12px", background: "#fff", color: "#111827",
    fontSize: 13, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap",
  },
  moreButton: {
    width: "100%", marginTop: 12, border: "1px solid #d1d5db", borderRadius: 12, padding: "12px 0", background: "#fff",
    color: "#111827", fontSize: 14, fontWeight: 700, cursor: "pointer",
  },
} satisfies Record<string, CSSProperties>;
