"use client";

import { Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, MouseEvent } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Container from "@/components/Container";
import PushDeviceSettings from "@/components/notifications/PushDeviceSettings";
import { AdminWork, notificationWorkHref, useAdminWorkScope } from "@/components/work-banner/AdminWork";
import { useLanguage } from "@/lib/language-context";
import { notificationHubText, notificationText } from "@/lib/text/notifications";
import {
  NOTIFICATION_FILTERS,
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

const severityColor = {
  urgent: "#b91c1c",
  warning: "#92400e",
  normal: "#475569",
};

function formatTime(value: string, lang: "ko" | "vi") {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return new Intl.DateTimeFormat(lang === "vi" ? "vi-VN" : "ko-KR", {
    timeZone: "Asia/Ho_Chi_Minh", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date);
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
  const [filter, setFilter] = useState<NotificationFilter>("all");
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [state, setState] = useState<LoadState>("loading");
  const [nextBeforeId, setNextBeforeId] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyId, setBusyId] = useState<number | "all" | null>(null);
  const [actionError, setActionError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const generationRef = useRef(0);
  const userKeyRef = useRef<string | null>(null);
  const itemsRef = useRef<NotificationItem[]>([]);
  useEffect(() => { itemsRef.current = items; }, [items]);
  const summary = useSyncExternalStore(subscribeNotificationSummary, getNotificationSummary, getServerNotificationSummary);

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
    if (summary.userKey !== userKeyRef.current) { setItems([]); void loadFirst(filter); return; }
    void reloadLoaded(filter);
  }, [summary.tick, summary.userKey, filter, loadFirst, reloadLoaded]);

  useEffect(() => {
    // Another user on this device: never show the previous user's list.
    const onUser = () => {
      if (readCachedUserKey() !== userKeyRef.current) { setItems([]); void loadFirst(filter); }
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

  async function markRead(item: NotificationItem) {
    if (item.readAt || busyId) return true;
    setBusyId(item.id);
    setActionError("");
    try {
      const json = await postRead({ id: item.id });
      if (!json) { setActionError(t.actionFailed); return false; }
      const readAt = (json.item as NotificationItem | undefined)?.readAt ?? new Date().toISOString();
      setItems((current) => filter === "unread"
        ? current.filter((entry) => entry.id !== item.id)
        : current.map((entry) => (entry.id === item.id ? { ...entry, readAt } : entry)));
      announceNotificationsChanged();
      return true;
    } catch {
      setActionError(t.actionFailed);
      return false;
    } finally {
      setBusyId(null);
    }
  }

  async function markAll() {
    const upToId = items.reduce((max, item) => Math.max(max, item.id), 0);
    if (!upToId || busyId) return;
    setBusyId("all");
    setActionError("");
    try {
      const json = await postRead({ all: true, upToId });
      if (!json) { setActionError(t.actionFailed); return; }
      announceNotificationsChanged();
      if (mounted.current) await reloadLoaded(filter);
    } catch {
      setActionError(t.actionFailed);
    } finally {
      setBusyId(null);
    }
  }

  async function openItem(item: NotificationItem) {
    if (!isSafeInternalHref(item.href)) return;
    const userKey = readCachedUserKey();
    await markRead(item);
    if (mounted.current && readCachedUserKey() === userKey) router.push(item.href);
  }

  const hasUnread = items.some((item) => !item.readAt);

  return (
    <>
      <div style={styles.headerRow}>
        <h1 style={styles.title}>{t.title}</h1>
        <div style={styles.headerActions}>
          {state === "ready" || state === "error" ? (
            <button
              type="button"
              style={styles.refreshButton}
              aria-label={t.refresh}
              aria-busy={refreshing}
              title={refreshing ? t.loading : t.refresh}
              disabled={refreshing || busyId !== null}
              onClick={() => void refreshNotificationSummary("manual")}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
                strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                <path d="M20 11a8 8 0 1 0-2 6.3M20 5v6h-6" />
              </svg>
            </button>
          ) : null}
          {state === "ready" && hasUnread ? (
            <button type="button" style={styles.secondaryButton} disabled={busyId !== null} onClick={markAll}>
              {t.markAllRead}
            </button>
          ) : null}
        </div>
      </div>

      <PushDeviceSettings />

      <nav style={styles.filters} aria-label={t.title}>
        {NOTIFICATION_FILTERS.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
            style={{ ...styles.filter, ...(filter === value ? styles.filterActive : null) }}
          >
            {t.filters[value]}
          </button>
        ))}
      </nav>

      {actionError ? <p role="alert" style={styles.error}>{actionError}</p> : null}

      {state === "loading" ? <p style={styles.status}>{t.loading}</p> : null}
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
            const unread = !item.readAt;
            const title = lang === "vi" ? item.titleVi : item.titleKo;
            const body = lang === "vi" ? item.bodyVi : item.bodyKo;
            const canOpen = isSafeInternalHref(item.href);
            return (
              <li key={item.id} style={styles.card}>
                <div style={styles.labels}>
                  <span style={{ color: severityColor[item.severity] ?? severityColor.normal }}>
                    {t.severity[item.severity] ?? item.severity}
                  </span>
                  {unread ? <span>{t.unread}</span> : null}
                </div>
                <div style={{ ...styles.itemTitle, fontWeight: unread ? 800 : 600 }}>{title}</div>
                {body ? <div style={styles.body}>{body}</div> : null}
                <div style={styles.metadata}>
                  <span>{t.domains[item.domain] ?? item.domain} · {t.status[item.status]}</span>
                  <span>{t.occurredAt} <time dateTime={item.firstObservedAt}>{formatTime(item.firstObservedAt, lang)}</time></span>
                </div>
                <div style={styles.actions}>
                  {unread ? (
                    <button type="button" style={styles.itemButton} disabled={busyId !== null} onClick={() => void markRead(item)}>
                      {t.markRead}
                    </button>
                  ) : null}
                  {canOpen ? (
                    <button type="button" style={{ ...styles.itemButton, textDecoration: "underline", textUnderlineOffset: 3 }}
                      disabled={busyId !== null} onClick={() => void openItem(item)}>
                      {t.open}
                    </button>
                  ) : null}
                </div>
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
  refreshButton: {
    display: "grid", placeItems: "center", width: 36, height: 36, padding: 0,
    border: "1px solid #d1d5db", borderRadius: 8, background: "#fff", color: "#374151", cursor: "pointer",
  },
  title: { margin: 0, fontSize: 20, fontWeight: 800, color: "#111827" },
  filters: { display: "flex", borderBottom: "1px solid #e5e7eb", marginBottom: 12 },
  filter: {
    flex: 1, minWidth: 0, padding: "12px 0 10px", fontSize: 14, fontWeight: 600, color: "#9ca3af",
    background: "transparent", border: 0, borderBottom: "3px solid transparent", whiteSpace: "nowrap", cursor: "pointer",
  },
  filterActive: { fontWeight: 800, color: "#111827", borderBottom: "3px solid #111827" },
  status: { padding: "28px 0", textAlign: "center", color: "#6b7280", fontSize: 14 },
  error: { color: "#b91c1c", fontSize: 13, fontWeight: 700, margin: "0 0 10px" },
  errorBox: {
    display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: 14, borderRadius: 14,
    background: "#fef2f2", color: "#b91c1c", fontSize: 14, fontWeight: 700, border: "1px solid #fecaca",
  },
  list: { listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 10 },
  card: {
    background: "#fff", border: "1px solid #e2e8f0", borderRadius: 12, padding: "12px 14px", minWidth: 0,
    overflowWrap: "anywhere",
  },
  labels: { display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "2px 10px", marginBottom: 4, fontSize: 12, fontWeight: 700, color: "#475569" },
  itemTitle: { fontSize: 15, lineHeight: 1.4, color: "#111827" },
  body: { marginTop: 4, fontSize: 13, color: "#374151", lineHeight: 1.5 },
  metadata: { display: "flex", flexWrap: "wrap", gap: "2px 12px", marginTop: 8, fontSize: 12, color: "#475569" },
  actions: { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 4 },
  itemButton: {
    border: 0, borderRadius: 8, padding: "4px 8px", minHeight: 36,
    background: "transparent", color: "#1e293b", fontSize: 13, fontWeight: 700, cursor: "pointer",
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
