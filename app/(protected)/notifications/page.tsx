"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties } from "react";
import { useRouter } from "next/navigation";
import Container from "@/components/Container";
import LoadingState from "@/components/LoadingState";
import PushDeviceSettings from "@/components/notifications/PushDeviceSettings";
import { NotificationDetailDialog } from "@/components/notifications/NotificationDetailDialog";
import { ExtraWorkReviewPanel, useExtraWorkReviews, type ExtraWorkGroup } from "@/components/notifications/ExtraWorkReviewPanel";
import { LedgerDayDialog } from "@/components/notifications/LedgerDayDialog";
import ExtraWorkReviewDialog, { type ExtraWorkDialogResult } from "@/components/payroll/ExtraWorkReviewDialog";
import PushWorkIcon, { NotificationWorkIcon } from "@/components/notifications/PushWorkIcon";
import { NotificationRefreshButton } from "@/components/notifications/NotificationRefreshButton";
import { useLanguage } from "@/lib/language-context";
import { ledgerDayText, notificationDetailText, notificationText } from "@/lib/text/notifications";
import { extraWorkDialogText } from "@/lib/text/extra-work-review";
import { dayMonth, notificationCardText } from "@/lib/notifications/card";
import { confirmedInDay, dayFreshness, dayState, ledgerDayKey, loadedDayCounts, mergeDayPage, ofLedgerDay, sameDaySummary, type LedgerDayCounts } from "@/lib/notifications/ledger-day";
import { reviewSubject } from "@/lib/notifications/attendance-review";
import { ExtraWorkApprovalResult, slimButtonStyles, useExtraWorkApproval } from "@/components/payroll/ExtraWorkApproval";
import { extraWorkSubject } from "@/lib/notifications/extra-work-review";
import {
  isCheckWindowType,
  isSafeInternalHref,
  ledgerDayFilter,
  KEEPING_NOTIFICATION_TYPE,
  NOTIFICATION_WORK_FILTERS,
  notificationHref,
  notificationWork,
  supplierCandidateId,
  supplierPaymentParty,
  type NotificationFilter,
  type LedgerDaySummary,
  type NotificationItem,
  type NotificationWorkFilter,
} from "@/lib/notifications/types";
import {
  announceNotificationsChanged,
  confirmNotification,
  getNotificationSummary,
  getServerNotificationSummary,
  readCachedUserKey,
  refreshNotificationSummary,
  subscribeNotificationSummary,
} from "@/lib/notifications/client";

type LoadState = "loading" | "ready" | "error" | "unavailable" | "denied";
type PageResult =
  | { kind: "ok"; items: NotificationItem[]; nextBeforeId: number | null; days: LedgerDaySummary[] | null }
  | { kind: "unavailable" | "denied" | "error" };

// A periodic refresh re-reads at most this many loaded pages; anything older is dropped and can be
// loaded again with "more". Keeps one refresh bounded while preserving the visible list and scroll.
const MAX_REFRESH_PAGES = 5;
const PAGE_SIZE = 30;
const NONE: ReadonlySet<string> = new Set();
/** UI-REFINE-01-A-FIX-01: the exact numbers of the audited days on the loaded pages. null = a DB that does not give them. */
type DaySummaries = ReadonlyMap<string, LedgerDaySummary> | null;
/** The later answer about a day wins. */
const addDays = (known: DaySummaries, days: LedgerDaySummary[] | null): DaySummaries => (days === null ? known : new Map([...(known ?? []), ...days.map((day) => [day.date, day] as const)]));
/**
 * The open window of one audited day. read = the notifications come from the day itself (asked when it was opened, one
 * page at a time), otherwise only the loaded ones are known. known: the numbers that belong to what is shown.
 * last: its numbers when it was opened or read last. absent: the day was read and has nothing for this user. unsure: the list could not be read again since.
 */
type OpenLedgerDay = { key: string; date: string | null; title: string; read: boolean; items: NotificationItem[]; next: number | null; known: LedgerDaySummary | null; last: LedgerDaySummary | null; absent: boolean; unsure: boolean;
  reading: boolean; failed: boolean; unfolded: ReadonlySet<string> };
const LEDGER_DAY_PAGE = 50;

async function fetchPage(filter: string, before: number | null, signal: AbortSignal): Promise<PageResult> {
  // days: this page shows days, and asks for the detail of one when it is opened.
  const query = new URLSearchParams({ days: "1", filter });
  if (before) query.set("before", String(before));
  const response = await fetch(`/api/notifications?${query}`, { cache: "no-store", signal });
  const json = await response.json().catch(() => null);
  if (response.status === 401 || response.status === 403) return { kind: "denied" };
  if (response.ok && json?.ok === true && json.available === false) return { kind: "unavailable" };
  if (!response.ok || json?.ok !== true || json.available !== true || !Array.isArray(json.items)) return { kind: "error" };
  return { kind: "ok", items: json.items as NotificationItem[], nextBeforeId: (json.nextBeforeId as number | null) ?? null,
    days: Array.isArray(json.ledgerDays) ? json.ledgerDays as LedgerDaySummary[] : null };
}

// 09-STATUS tabs: All (every visible notification, open and resolved), Unresolved (default) and Resolved,
// each one server filter. The work filter below them has no counterpart in the list RPC: it only hides cards of the
// loaded list, and a work without a card on the loaded pages reads further pages of that same list (see findWork).
// The API/RPC keep all four filters (all, unread, open, resolved); the unread tab is no longer shown.
const HISTORY_TABS = ["all", "open", "resolved"] as const satisfies readonly NotificationFilter[];

// 09-B-1: importance is the icon tile's colour (no separate severity row); resolved items are muted.
const severityTone = {
  urgent: { color: "#b91c1c", background: "#fef2f2" },
  warning: { color: "#b45309", background: "#fffbeb" },
  normal: { color: "#475569", background: "#f1f5f9" },
} as const;
/** 10E-UI: cards read (and decided) in the detail window; every other type keeps its card and its link. */
const opensDetail = (item: NotificationItem) => isCheckWindowType(item.typeCode) || reviewSubject(item) !== null || (item.status === "open" && supplierCandidateId(item) !== null);
const resolvedTone = { color: "#94a3b8", background: "#f1f5f9" } as const;
/** A day of which nobody knows whether something is left: neither resolved nor open. */
const unknownTone = { color: "#64748b", background: "#f8fafc" } as const;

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

/** One center for every address of this page: the earlier "?view=work" shows the same list. */
/** The payroll month a notification leads to. */
const payrollMonthOf = (href: string | null) => /[?&]month=(\d{4}-\d{2})(?:&|$)/.exec(href ?? "")?.[1];

export default function NotificationsPage() {
  return <Container><NotificationCenter /></Container>;
}

function NotificationCenter() {
  const { lang } = useLanguage();
  const t = notificationText[lang];
  const router = useRouter();
  const [filter, setFilter] = useState<NotificationFilter>("open");
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [daySummaries, setDaySummaries] = useState<DaySummaries>(null);
  const [state, setState] = useState<LoadState>("loading");
  const [nextBeforeId, setNextBeforeId] = useState<number | null>(null);
  const [work, setWork] = useState<NotificationWorkFilter>("all");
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
  /** The last read of the list is complete: false from the moment another one begins, and after one that failed. */
  const listReadRef = useRef(false);
  const summary = useSyncExternalStore(subscribeNotificationSummary, getNotificationSummary, getServerNotificationSummary);

  const [selected, setSelected] = useState<{ userKey: string | null; item: NotificationItem } | null>(null);
  const [extraWorkGroup, setExtraWorkGroup] = useState<ExtraWorkGroup | null>(null);
  /** UI-QA-FIX-02: the extra-work cards (their payroll link) that are unfolded; none at first and for another account. */
  const [expanded, setExpanded] = useState(NONE);
  const [ledgerDay, setLedgerDay] = useState<OpenLedgerDay | null>(null);
  const dayControllerRef = useRef<AbortController | null>(null);
  const [notice, setNotice] = useState("");
  const [checkError, setCheckError] = useState("");
  const [checkingId, setCheckingId] = useState<number | null>(null);
  const checkingRef = useRef(false);
  const extraWork = useExtraWorkReviews(items, summary.tick, lang);
  const approval = useExtraWorkApproval({ lang });
  const clearApproval = approval.clear;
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
    listReadRef.current = false;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const generation = ++generationRef.current;
    const userKey = readCachedUserKey();
    userKeyRef.current = userKey;
    const current = () => generation === generationRef.current && !controller.signal.aborted && readCachedUserKey() === userKey;
    return { signal: controller.signal, current };
  }, []);

  /** Closes the window of a day; an answer still on its way is discarded. */
  const closeDay = useCallback(() => { dayControllerRef.current?.abort(); setLedgerDay(null); }, []);

  /** Denied (logged out / permission changed): never keep showing earlier notifications. */
  const deny = useCallback(() => {
    clearApproval();
    setSelected(null);
    setExtraWorkGroup(null);
    setExpanded(NONE);
    closeDay();
    setItems([]);
    setDaySummaries(null);
    setNextBeforeId(null);
    setRefreshing(false);
    setActionError("");
    setState("denied");
  }, [clearApproval, closeDay]);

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
    listReadRef.current = true;
    setItems(result.items);
    setDaySummaries(addDays(null, result.days));
    setNextBeforeId(result.nextBeforeId);
    setState("ready");
  }, [begin, deny]);

  /** Re-reads the pages already on screen (new events, read/resolve changes, permission changes). */
  const reloadLoaded = useCallback(async (nextFilter: NotificationFilter) => {
    const pages = Math.min(MAX_REFRESH_PAGES, Math.max(1, Math.ceil(itemsRef.current.length / PAGE_SIZE)));
    const { signal, current } = begin();
    setRefreshing(true);
    const collected: NotificationItem[] = [];
    let beside: DaySummaries = null;
    let cursor: number | null = null;
    let outcome: PageResult = { kind: "error" };
    try {
      for (let page = 0; page < pages; page++) {
        const result: PageResult = await fetchPage(nextFilter, cursor, signal);
        outcome = result;
        if (result.kind !== "ok") break;
        collected.push(...result.items);
        beside = addDays(beside, result.days);
        cursor = result.nextBeforeId;
        if (!cursor) break;
      }
    } catch { outcome = { kind: "error" }; }
    if (!current()) return;
    setRefreshing(false);
    if (outcome.kind === "denied") return deny();
    setLedgerDay((day) => day && { ...day, unsure: outcome.kind !== "ok" });
    if (outcome.kind === "unavailable") { setItems([]); setState("unavailable"); return; }
    if (outcome.kind === "error") { setActionError(t.refreshFailed); return; }
    listReadRef.current = true;
    setItems(collected);
    setDaySummaries(beside);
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
    if (summary.userKey !== userKeyRef.current) { clearApproval(); setSelected(null); setExtraWorkGroup(null); setExpanded(NONE); closeDay(); setItems([]); setDaySummaries(null); void loadFirst(filter); return; }
    void reloadLoaded(filter);
  }, [summary.tick, summary.userKey, filter, loadFirst, reloadLoaded, clearApproval, closeDay]);

  useEffect(() => {
    // Another user on this device: never show the previous user's list.
    const onUser = () => {
      if (readCachedUserKey() !== userKeyRef.current) { clearApproval(); setSelected(null); setExtraWorkGroup(null); setExpanded(NONE); closeDay(); setItems([]); setDaySummaries(null); void loadFirst(filter); }
    };
    window.addEventListener("baba_user_updated", onUser);
    window.addEventListener("storage", onUser);
    return () => {
      window.removeEventListener("baba_user_updated", onUser);
      window.removeEventListener("storage", onUser);
      controllerRef.current?.abort();
    };
  }, [filter, loadFirst, clearApproval, closeDay]);

  /** One more page, or up to MAX_REFRESH_PAGES until one brings a new card (of the chosen work). */
  async function loadMore(wanted: NotificationWorkFilter = work) {
    if (!nextBeforeId || loadingMore) return;
    setLoadingMore(true);
    const complete = listReadRef.current;
    const { signal, current } = begin();
    const found: NotificationItem[] = [];
    let beside: DaySummaries = null;
    let cursor: number | null = nextBeforeId;
    let failed: "denied" | "error" | null = null;
    const shownDays = new Set(items.map(ledgerDayKey));
    for (let page = 0; cursor && page < MAX_REFRESH_PAGES; page++) {
      let result: PageResult;
      try { result = await fetchPage(filter, cursor, signal); } catch { result = { kind: "error" }; }
      if (!current()) { setLoadingMore(false); return; }
      if (result.kind !== "ok") { failed = result.kind === "denied" ? "denied" : "error"; break; }
      found.push(...result.items);
      beside = addDays(beside, result.days);
      cursor = result.nextBeforeId;
      // More of a day that already has its card adds nothing to the list.
      if (result.items.some((item) => (wanted === "all" || notificationWork(item) === wanted) && !shownDays.has(ledgerDayKey(item) ?? ""))) break;
    }
    setLoadingMore(false);
    if (failed === "denied") return deny();
    // One more page says nothing about the pages before it: a refresh of those that failed stays failed.
    listReadRef.current = complete;
    if (failed) setActionError(t.error);
    else if (complete) setActionError("");
    setItems((existing) => {
      const seen = new Set(existing.map((item) => item.id));
      return [...existing, ...found.filter((item) => !seen.has(item.id))];
    });
    setDaySummaries((existing) => (beside ? addDays(existing, [...beside.values()]) : existing));
    setNextBeforeId(cursor);
  }

  /** Choosing a work: nothing is read while the loaded list has a card of it. */
  function chooseWork(next: NotificationWorkFilter) {
    setWork(next);
    // While the list is refreshed nothing is added to it: "more" is offered then.
    if (state === "ready" && !refreshing && next !== "all" && !items.some((item) => notificationWork(item) === next)) void loadMore(next);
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
    const href = notificationHref(item);
    if (!isSafeInternalHref(href) || busyId !== null) return;
    const userKey = readCachedUserKey();
    setBusyId(item.id);
    try {
      await recordOpened(item);
    } finally {
      if (mounted.current) setBusyId(null);
    }
    if (mounted.current && readCachedUserKey() === userKey) router.push(href);
  }

  /** Opens a day at a click. Its notifications are read now; without the DB's numbers only the loaded ones are known. */
  function openDay(key: string, title: string) {
    setNotice("");
    dayControllerRef.current?.abort();
    const date = key.startsWith("id:") ? null : key, read = date !== null && daySummaries !== null;
    setLedgerDay({ key, date, title, read, items: read ? [] : ofLedgerDay(items, key), next: null, known: null, last: (date !== null && daySummaries?.get(date)) || null, absent: false, unsure: false, reading: read, failed: false, unfolded: NONE });
    if (read) void readDay(date, null, true);
  }

  /** One page of the open day, for a user's own action only. fresh: everything shown before is dropped. */
  async function readDay(date: string, before: number | null, fresh: boolean) {
    const userKey = readCachedUserKey();
    if (userKey !== userKeyRef.current) return;
    dayControllerRef.current?.abort();
    const controller = new AbortController();
    dayControllerRef.current = controller;
    const change = (next: (day: OpenLedgerDay) => OpenLedgerDay) => setLedgerDay((day) => (day?.date === date ? next(day) : day));
    change((day) => ({ ...day, reading: true, failed: false }));
    let result: PageResult;
    try { result = await fetchPage(ledgerDayFilter(date), before, controller.signal); } catch { result = { kind: "error" }; }
    if (!mounted.current || controller.signal.aborted || readCachedUserKey() !== userKey) return;
    if (result.kind === "denied") return deny();
    if (result.kind !== "ok" || result.days === null) return change((day) => ({ ...day, reading: false, failed: true }));
    const { nextBeforeId: next } = result, page = result.items;
    const summary = result.days.find((day) => day.date === date);
    if (!summary) {
      // Nothing of this day for this user (moved, or no longer allowed): neither a number nor a resolution.
      setDaySummaries((known) => known && new Map([...known].filter(([other]) => other !== date)));
      return change((day) => ({ ...day, reading: false, items: [], next: null, known: null, last: null, absent: true, unsure: false }));
    }
    setDaySummaries((known) => addDays(known, [summary]));
    change((day) => {
      const first = day.known === null || fresh || (before === null && next === null);
      const loaded = fresh ? [] : day.items, lowest = loaded.at(-1)?.id ?? Infinity;
      return { ...day, reading: false, items: mergeDayPage(loaded, { items: page, next }, before), known: first ? summary : day.known, last: summary, absent: false, unsure: false,
        // A page read again above the last one leaves the end where it was.
        next: next !== null && next > lowest ? day.next : next };
    });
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
  /** Asked at the click, before anything is sent: same account, the same open notification, and a list that is neither being read nor broken off. */
  const canApprove = (eventId: number, attendanceRecordId: number) => listReadRef.current && !extraWorkGroup && readCachedUserKey() === userKeyRef.current
    && itemsRef.current.some((item) => item.id === eventId && extraWorkSubject(item) === attendanceRecordId);
  /** Its own notification is still open on the list as last read: otherwise it ended or cannot be confirmed. */
  const extraWorkOpen = (id: number) => state === "ready" && items.some((item) => item.id === extraWorkGroup?.events.get(id) && extraWorkSubject(item) === id);

  /** KEEPING-01: a keeping is confirmed on its own card; the card itself still opens the keeping. */
  async function confirmKeeping(item: NotificationItem) {
    const userKey = readCachedUserKey();
    if (checkingRef.current || !item.checkVersion || userKey !== userKeyRef.current) return;
    checkingRef.current = true;
    setCheckingId(item.id);
    setNotice("");
    setCheckError("");
    const outcome = await confirmNotification({ id: item.id, typeCode: item.typeCode, version: item.checkVersion });
    checkingRef.current = false;
    if (!mounted.current) return;
    setCheckingId(null);
    if (readCachedUserKey() !== userKey) return;
    if (outcome.kind === "saved") { onConfirmed(item.id, outcome.check, notificationDetailText[lang].keeping.saved); return; }
    setCheckError(notificationDetailText[lang][outcome.kind]);
    void refreshNotificationSummary("manual");
  }

  /** The server recorded the confirmation: this card is handled now; the list and the badge are then read again. */
  function onConfirmed(id: number, check: NotificationItem["check"], saved: string = notificationDetailText[lang].saved) {
    setSelected(null);
    setNotice(saved);
    const handled = (item: NotificationItem) => (item.id === id ? { ...item, status: "resolved" as const, check, checkVersion: null } : item);
    // Its day keeps it, with one unresolved less; the refresh below brings the numbers of the DB.
    const own = ledgerDay?.items.find((item) => item.id === id);
    if (ledgerDay && own?.status === "open") {
      const { date, known } = ledgerDay;
      setLedgerDay((day) => day && { ...day, items: day.items.map(handled), known: day.known && confirmedInDay(day.known, check?.at), last: day.last && confirmedInDay(day.last, check?.at) });
      setDaySummaries((current) => {
        const latest = date === null ? undefined : current?.get(date);
        return latest && known && sameDaySummary(latest, known) ? addDays(current, [confirmedInDay(latest, check?.at)]) : current;
      });
    }
    setItems((current) => (filter === "open" ? current.filter((item) => item.id !== id) : current.map(handled)));
    void refreshNotificationSummary("manual");
  }

  /** The supplier was registered or cleared in the window. Whether its notification ended is the server's: the list is read again. */
  function onHandled(id: number, message: string) {
    setSelected(null);
    setNotice(message);
    if (filter === "open") setItems((current) => current.filter((item) => item.id !== id));
    void refreshNotificationSummary("manual");
  }

  const countsOf = (key: string, loaded: NotificationItem[]): LedgerDayCounts => {
    const summary = daySummaries?.get(key);
    return summary ? { open: summary.open, total: summary.total, atLeast: false } : loadedDayCounts(key, loaded, { filter, more: nextBeforeId !== null || daySummaries !== null });
  };
  const dayText = (key: string, loaded: NotificationItem[], counts = countsOf(key, loaded), earlier = false) => {
    const words = ledgerDayText[lang], state = dayState(counts), date = key.startsWith("id:") ? words.dayUnknown : dayMonth(key, lang);
    const numbers = state === "open" ? words.open(counts.open, counts.total, counts.atLeast) : state === "unknown" ? words.unknown(loaded.length) : words.resolved(counts.total ?? loaded.length, counts.total !== null);
    return `${date} · ${earlier ? words.previous(numbers) : numbers}`;
  };
  // Without the day itself (older DB) the loaded list is the newest there is; those it no longer has keep only a proven end.
  const dayItems = !ledgerDay ? [] : ledgerDay.read ? ledgerDay.items
    : [...ofLedgerDay(items, ledgerDay.key), ...ledgerDay.items.filter((item) => item.status !== "open" && !items.some((loaded) => loaded.id === item.id))].sort((a, b) => b.id - a.id);
  const dayLatest = ledgerDay?.date ? daySummaries?.get(ledgerDay.date) : undefined;
  // The unresolved list holds every unresolved one from its last id on.
  const noneOpen = filter === "open" && (nextBeforeId === null || (ledgerDay?.next === null && dayItems.every((item) => item.id >= nextBeforeId)));
  const freshness = ledgerDay?.read ? dayFreshness(ledgerDay, dayLatest, noneOpen) : "current";
  // The numbers of the list, or those of the earlier read, which are called so.
  const dayNumbers = ledgerDay?.read ? dayLatest ?? ledgerDay.last : null;
  const dayCounts: LedgerDayCounts | null = !ledgerDay ? null : dayNumbers ? { open: dayNumbers.open, total: dayNumbers.total, atLeast: false } : countsOf(ledgerDay.key, dayItems);
  const dayHead = !ledgerDay || !dayCounts ? "" : ledgerDay.absent && !dayLatest ? `${dayMonth(ledgerDay.key, lang)} · ${ledgerDayText[lang].absent}` : dayText(ledgerDay.key, dayItems, dayCounts, freshness === "unverified");
  const shown = work === "all" ? items : items.filter((item) => notificationWork(item) === work);

  return (
    <>
      <h1 style={styles.hiddenTitle}>{t.title}</h1>
      <PushDeviceSettings />

      <div style={styles.tabRow}>
      <nav style={styles.filters} aria-label={t.title}>
        {HISTORY_TABS.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            onClick={() => { setNotice(""); setCheckError(""); approval.clear(); setFilter(value); }}
            style={{ ...styles.filter, ...(filter === value ? styles.filterActive : null) }}
          >
            {t.tabs[value]}
          </button>
        ))}
      </nav>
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

      <div role="group" aria-label={t.workFilter} data-notification-works style={styles.works}>
        {NOTIFICATION_WORK_FILTERS.map((value) => (
          <button key={value} type="button" aria-label={value === "all" ? t.allWorks : undefined} aria-pressed={work === value} disabled={loadingMore} style={{ ...styles.work, ...(work === value ? styles.workActive : null) }}
            onClick={(event) => { event.currentTarget.scrollIntoView({ block: "nearest", inline: "center" }); chooseWork(value); }}>
            <NotificationWorkIcon work={value} color={work === value ? "#1d4ed8" : "#64748b"} />
            <span>{t.works[value]}</span>
          </button>
        ))}
      </div>

      {notice ? <p role="status" style={styles.notice}>{notice}</p> : null}
      {checkError && state !== "denied" ? <p role="alert" style={styles.error}>{checkError}</p> : null}
      {actionError ? <p role="alert" style={styles.error}>{actionError}</p> : null}

      {approval.result && ![...extraWorkGroups].some(([href, [first]]) => payrollMonthOf(href) === approval.result?.month && expanded.has(href) && shown.includes(first)) ? <ExtraWorkApprovalResult result={approval.result} /> : null}

      {state === "loading" ? <LoadingState label={t.loading} variant="page" /> : null}
      {state === "unavailable" ? <p style={styles.status}>{t.notInstalled}</p> : null}
      {state === "denied" ? <p role="alert" style={styles.status}>{t.denied}</p> : null}
      {state === "error" ? (
        <div style={styles.errorBox} role="alert">
          <span>{t.error}</span>
          <button type="button" style={styles.secondaryButton} onClick={() => void loadFirst(filter)}>{t.retry}</button>
        </div>
      ) : null}
      {state === "ready" && shown.length === 0 && !loadingMore ? <p style={styles.status}>{!nextBeforeId ? t.empty : t.emptyLoaded}</p> : null}

      {state === "ready" && shown.length > 0 ? (
        <ul style={styles.list}>
          {shown.map((first) => {
            // One card for a day, at its newest loaded notification, with the state of the most serious unresolved one.
            const day = ledgerDayKey(first);
            if (day !== null && shown.find((other) => ledgerDayKey(other) === day) !== first) return null;
            const ofDay = day === null ? null : ofLedgerDay(items, day), summary = day === null ? undefined : daySummaries?.get(day);
            const dayIs = day === null || !ofDay ? null : dayState(countsOf(day, ofDay));
            const rank = (entry: NotificationItem) => (entry.status === "open" ? ["normal", "warning", "urgent"].indexOf(entry.severity) + 2 : 0);
            const item: NotificationItem = ofDay ? { ...first, severity: summary?.severity ?? ofDay.reduce((a, b) => (rank(b) > rank(a) ? b : a)).severity, status: dayIs === "resolved" ? "resolved" : "open",
              check: null, firstObservedAt: summary?.latestAt ?? first.firstObservedAt } : first;
            const title = lang === "vi" ? item.titleVi : item.titleKo;
            const plain = notificationCardText(item, lang);
            const card = day !== null && ofDay ? { ...plain, detail: dayText(day, ofDay), emphasis: undefined } : plain;
            const detail = day !== null || opensDetail(item);
            // The low stock card is only read: it leads nowhere.
            const readOnly = item.typeCode === "inventory.low_stock";
            const canOpen = detail || (!readOnly && isSafeInternalHref(item.href));
            const resolved = item.status === "resolved";
            const extraWorkItems = extraWorkSubject(item) !== null ? extraWorkGroups.get(item.href ?? "") : undefined;
            if (extraWorkItems && extraWorkItems[0].id !== item.id) return null;
            // The whole card is the button's target. The extra-work card unfolds its own rows, which are not part of that target.
            const unfolded = extraWorkItems !== undefined && expanded.has(item.href ?? "");
            const toggle = () => setExpanded((current) => { const next = new Set(current); if (!next.delete(item.href ?? "")) next.add(item.href ?? ""); return next; });
            const openCard = extraWorkItems ? toggle : !canOpen ? undefined : day !== null ? () => openDay(day, card.label) : detail ? () => openDetail(item) : () => void openItem(item);
            const month = extraWorkItems ? payrollMonthOf(item.href) : undefined;
            const summaryLine = extraWorkItems ? [month, extraWorkDialogText[lang].reason(extraWorkItems.length)].filter(Boolean).join(" · ") : card.detail;
            const tone = dayIs === "unknown" ? unknownTone : resolved ? resolvedTone : severityTone[item.severity] ?? severityTone.normal;
            const severity = t.severity[item.severity] ?? item.severity;
            const keeping = item.typeCode === KEEPING_NOTIFICATION_TYPE ? notificationDetailText[lang].keeping : null;
            return (
              <li key={day !== null ? `ledger-day:${day}` : extraWorkItems ? `extra-work:${item.href}` : item.id} data-notification-id={item.id} data-ledger-day-card={day ?? undefined} data-status={dayIs ?? item.status} data-read={item.readAt ? "read" : "unread"}
                data-summarized={card.summarized ? "1" : "0"} style={{ ...styles.card, ...(resolved ? styles.cardResolved : null), ...(extraWorkItems ? styles.cardDirect : null), ...(openCard ? styles.cardOpens : null) }}
                onClick={openCard && ((event) => { if (!(event.target as Element).closest("button, [data-extra-work-review]")) openCard(); })}>
                <div style={styles.side}>
                  <span style={{ ...styles.icon, color: tone.color, background: tone.background }} role="img" aria-label={severity} title={severity}>
                    <PushWorkIcon code={item.typeCode} color={tone.color} />
                  </span>
                  <span data-notification-status style={{ ...styles.cardStatus, color: resolved ? "#15803d" : tone.color }}>{dayIs === "unknown" ? ledgerDayText[lang].unknownState : item.check ? keeping?.checked ?? notificationDetailText[lang].cardChecked : t.cardStatus[item.status]}</span>
                </div>
                <div style={readOnly ? styles.contentOnly : styles.content}>
                  <div style={styles.topRow}>
                    <div data-notification-title title={item.customerName} style={{ ...styles.itemTitle, ...(item.customerName ? styles.customer : null), color: resolved ? "#475569" : "#111827" }}>
                      {card.label}
                    </div>
                    <time style={styles.time} dateTime={item.firstObservedAt} title={t.occurredAt}>{formatTime(item.firstObservedAt, lang)}</time>
                  </div>
                  <div style={keeping ? styles.keepingRow : undefined}>
                  {summaryLine ? <div data-notification-detail style={styles.detail}>{card.emphasis && card.detail
                    ? <>{card.detail.slice(0, card.emphasis[0])}<strong data-emphasis style={styles.emphasis}>{card.detail.slice(...card.emphasis)}</strong>{card.detail.slice(card.emphasis[1])}</>
                    : summaryLine}</div> : null}
                  {keeping && !resolved && !item.check && item.checkVersion ? (
                    <button type="button" style={{ ...slimButtonStyles.target, opacity: checkingId === null ? 1 : 0.55 }} aria-label={`${keeping.confirm}: ${card.label}`}
                      disabled={checkingId !== null} onClick={() => void confirmKeeping(item)}><span style={slimButtonStyles.face}>{checkingId === item.id ? keeping.working : keeping.confirm}</span></button>
                  ) : null}
                  </div>
                  {card.basis ? <div data-notification-basis style={styles.basis}>{card.basis}</div> : null}
                  {keeping && item.check ? <div data-notification-check style={styles.checked}>{notificationDetailText[lang].checked(item.check.by, formatTime(item.check.at, lang))}</div> : null}
                </div>
                {extraWorkItems ? (
                  <button type="button" data-extra-work-toggle style={styles.toggleButton} aria-expanded={unfolded}
                    aria-label={`${extraWorkDialogText[lang][unfolded ? "collapse" : "expand"]}: ${[card.label, summaryLine].filter(Boolean).join(" · ")}`} onClick={toggle}>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d={unfolded ? "m6 15 6-6 6 6" : "m6 9 6 6 6-6"} /></svg>
                  </button>
                ) : canOpen ? (
                  <button type="button" style={styles.openButton} aria-label={`${detail ? notificationDetailText[lang].open : t.open}: ${detail || keeping || supplierPaymentParty(item) !== null ? card.label : title}`}
                    title={detail ? notificationDetailText[lang].open : t.open} aria-haspopup={detail ? "dialog" : undefined}
                    disabled={busyId !== null} onClick={openCard}>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="m9 6 6 6-6 6" /></svg>
                  </button>
                ) : null}
                {extraWorkItems && unfolded ? <ExtraWorkReviewPanel items={extraWorkItems} month={month} lang={lang} more={nextBeforeId !== null}
                  failed={actionError !== ""} reading={refreshing || loadingMore} state={extraWork} approval={approval} isReady={canApprove} onOpen={setExtraWorkGroup} /> : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {state === "ready" && nextBeforeId ? (
        <button type="button" style={styles.moreButton} disabled={loadingMore || refreshing} onClick={() => void loadMore()}>
          {loadingMore ? t.loading : t.loadMore}
        </button>
      ) : null}

      {extraWorkGroup ? <ExtraWorkReviewDialog key={extraWorkGroup.key} lang={lang} name={extraWorkGroup.name} userId={extraWorkGroup.userId} month={extraWorkGroup.month} isOpenEvent={extraWorkOpen}
        ids={extraWorkGroup.reviews.map((review) => review.attendanceRecordId)} initial={extraWorkGroup.reviews} onClose={closeExtraWork} /> : null}
      {ledgerDay && dayCounts && !selected ? <LedgerDayDialog title={ledgerDay.title} counts={dayHead} lang={lang} unfolded={ledgerDay.unfolded} notice={notice}
        day={{ date: ledgerDay.date, items: dayItems, total: dayCounts.total, reading: ledgerDay.reading, failed: ledgerDay.failed, more: ledgerDay.next !== null,
          stale: freshness === "current" ? null : freshness,
          partial: ledgerDay.read ? ledgerDay.next !== null || ledgerDay.failed || dayItems.length < (ledgerDay.known?.total ?? 0) : dayCounts.atLeast || dayCounts.total === null }}
        onToggle={(key) => setLedgerDay((current) => { if (!current) return current; const next = new Set(current.unfolded); if (!next.delete(key)) next.add(key); return { ...current, unfolded: next }; })}
        onMore={() => { if (ledgerDay.date && ledgerDay.next) void readDay(ledgerDay.date, ledgerDay.next, false); }}
        onReload={() => { if (ledgerDay.date) void readDay(ledgerDay.date, null, true); }} onOpen={openDetail} onClose={closeDay} /> : null}
      {selected ? <NotificationDetailDialog key={selected.item.id} lang={lang} tick={summary.tick} userKey={selected.userKey}
        item={reviewSubject(selected.item) !== null ? selected.item : (ledgerDay ? dayItems : items).find((item) => item.id === selected.item.id) ?? selected.item}
        onClose={() => setSelected(null)} onConfirmed={onConfirmed} onHandled={onHandled}
        // The list has the newest state of the others; the one of a day is read again from its day.
        onRefused={(id) => { if (ledgerDay?.read && ledgerDay.date) void readDay(ledgerDay.date, ledgerDay.items.length <= LEDGER_DAY_PAGE ? null : id + 1, false); }}
        onOpenFull={() => { const { item } = selected; setSelected(null); void openItem(item); }} /> : null}
    </>
  );
}

const styles = {
  hiddenTitle: { position: "absolute", width: 1, height: 1, margin: -1, padding: 0, overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" },
  tabRow: { display: "flex", alignItems: "center", gap: 8, borderBottom: "1px solid #e5e7eb", marginBottom: 6 },
  filters: { flex: 1, minWidth: 0, display: "flex", marginBottom: -1 },
  // One row at every width; it scrolls sideways by itself where the nine works do not fit.
  works: { display: "flex", gap: 4, overflowX: "auto", overscrollBehaviorX: "contain", scrollbarWidth: "none", margin: "0 0 10px", paddingBottom: 2 },
  work: {
    flex: "1 0 auto", minWidth: 50, minHeight: 46, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 2,
    border: "1px solid transparent", borderRadius: 10, padding: "4px 6px", background: "transparent", color: "#64748b", fontSize: 11.5, fontWeight: 650,
    lineHeight: 1.2, whiteSpace: "nowrap", cursor: "pointer",
  },
  workActive: { border: "1px solid #bfdbfe", background: "#eff6ff", color: "#1d4ed8", fontWeight: 800 },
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
  cardOpens: { minHeight: 44, cursor: "pointer" },
  emphasis: { color: "#dc2626", fontWeight: 750 },
  side: { flex: "none", width: 44, display: "flex", flexDirection: "column", alignItems: "center", gap: 2 },
  icon: {
    flex: "none", display: "inline-flex", alignItems: "center", justifyContent: "center",
    width: 30, height: 30, borderRadius: 9,
  },
  cardStatus: { maxWidth: "100%", fontSize: 10.5, fontWeight: 800, lineHeight: 1.2, textAlign: "center", wordBreak: "keep-all", overflowWrap: "anywhere" },
  content: { flex: 1, minWidth: 0, paddingTop: 2 },
  // The room of the arrow stays, so the times of all cards are in one line.
  contentOnly: { flex: 1, minWidth: 0, padding: "2px 36px 0 0" },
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
  // 44 px to touch; it reaches over the end of the title area, which does the same.
  toggleButton: {
    flex: "none", alignSelf: "center", display: "inline-flex", alignItems: "center", justifyContent: "flex-end",
    width: 44, height: 44, marginLeft: -16, border: 0, borderRadius: 8, padding: "0 5px 0 0", background: "transparent", color: "#94a3b8", cursor: "pointer",
  },
  basis: { marginTop: 1, fontSize: 11, lineHeight: "15px", color: "#64748b" },
  customer: { display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden" },
  keepingRow: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0 },
  checked: { marginTop: 2, fontSize: 12, color: "#64748b", lineHeight: 1.4, overflowWrap: "anywhere" },
  secondaryButton: {
    border: "1px solid #d1d5db", borderRadius: 10, padding: "8px 12px", background: "#fff", color: "#111827",
    fontSize: 13, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap",
  },
  moreButton: {
    width: "100%", marginTop: 12, border: "1px solid #d1d5db", borderRadius: 12, padding: "12px 0", background: "#fff",
    color: "#111827", fontSize: 14, fontWeight: 700, cursor: "pointer",
  },
} satisfies Record<string, CSSProperties>;
