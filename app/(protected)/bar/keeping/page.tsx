"use client";

import Link from "next/link";
import LoadingState from "@/components/LoadingState";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { KeepingListCard } from "@/components/bar/keeping/KeepingBasics";
import { KeepingExpiryRows } from "@/components/bar/keeping/KeepingExpiryRows";
import { primaryButtonStyle, secondaryButtonStyle } from "@/components/bar/keeping/KeepingUi";
import { WorkBannerGroup, type WorkBannerItem } from "@/components/work-banner/WorkBannerGroup";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { keepingExpiryState } from "@/lib/bar/keeping";
import type { BarKeepingListItem, KeepingExpiryCheck, KeepingExpiryItem } from "@/lib/bar/keeping-types";
import { fetchBarApi, handleBarApiUnauthorized } from "@/lib/bar/client-auth";
import { useLanguage } from "@/lib/language-context";
import { confirmNotification, refreshNotificationSummary } from "@/lib/notifications/client";
import { KEEPING_NOTIFICATION_TYPE } from "@/lib/notifications/types";
import { keepingExpiryText, keepingReadText, keepingText } from "@/lib/text/bar-keeping";
import { keepingNewText } from "@/lib/text/bar-keeping-new";
import { notificationDetailText } from "@/lib/text/notifications";
import { ui } from "@/lib/styles/ui";

type Result = { items: BarKeepingListItem[]; hasMore: boolean; nextCursor: string | null; capabilities: { manage: boolean } };
/** items: the due keepings still to be checked, without the confirmed ones. due: how many are really due, confirmed or not. */
type ExpiryWork = { due: { expired: number; soon: number }; items: KeepingExpiryItem[]; check: KeepingExpiryCheck };
type Counts = { active: number; closed: number };
type CountsRead = { status: "loading" | "failed" | "forbidden" | "signed-out" }
  | { status: "ready"; counts: Counts; expiryWork?: ExpiryWork | null };
type ListFailure = { kind: "failed"; cursor?: string } | { kind: "forbidden" };

export default function BarKeepingPage() {
  const scope = useWorkBannerScope();
  return <KeepingList key={scope ?? "unsigned"} scope={scope} />;
}

function KeepingList({ scope }: { scope: string | null }) {
  const { lang } = useLanguage();
  const t = keepingText[lang];
  const nt = keepingNewText[lang];
  const et = keepingExpiryText[lang];
  const rt = keepingReadText[lang];
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const queryKey = params.toString();
  const [items, setItems] = useState<BarKeepingListItem[]>([]);
  const [listQuery, setListQuery] = useState<string | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [initialized, setInitialized] = useState(false);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [listFailure, setListFailure] = useState<ListFailure | null>(null);
  const [manage, setManage] = useState(false);
  const [countsRead, setCountsRead] = useState<CountsRead>({ status: "loading" });
  const [confirmingId, setConfirmingId] = useState<number | null>(null);
  const confirmingRef = useRef(false);
  const [confirmResult, setConfirmResult] = useState<{ role: "status" | "alert"; text: string } | null>(null);
  const urlSearch = params.get("q") ?? "";
  const [searchSource, setSearchSource] = useState(urlSearch);
  const [search, setSearch] = useState(urlSearch);
  if (searchSource !== urlSearch) {
    setSearchSource(urlSearch);
    setSearch(urlSearch);
  }
  const status = params.get("status") === "closed" ? "closed" : "active";
  const urlSort = params.get("sort");
  const sort = urlSort === "old_activity" || urlSort === "expiry_soon" ? urlSort : "recent_activity";
  const urlExpiry = params.get("expiry");
  const expiry = status === "active" && (urlExpiry === "soon" || urlExpiry === "expired") ? urlExpiry : null;
  const zone = params.get("zone");
  const activeRequestRef = useRef<AbortController | null>(null);
  const countsRequestRef = useRef<AbortController | null>(null);
  const searchTimerRef = useRef<number | null>(null);

  const replace = useCallback((changes: Record<string, string | null>, history = false) => {
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    const nextParams = new URLSearchParams(queryKey);
    Object.entries(changes).forEach(([key, value]) => value ? nextParams.set(key, value) : nextParams.delete(key));
    nextParams.delete("cursor");
    const query = nextParams.toString();
    if (query === queryKey) return;
    activeRequestRef.current?.abort();
    setNext(null);
    setLoading(true);
    const href = query ? `${pathname}?${query}` : pathname;
    if (history) router.push(href, { scroll: false });
    else router.replace(href, { scroll: false });
  }, [queryKey, pathname, router]);

  useEffect(() => {
    if (search.trim() === urlSearch) return;
    const timer = window.setTimeout(() => replace({ q: search.trim() || null }), 300);
    searchTimerRef.current = timer;
    return () => window.clearTimeout(timer);
  }, [urlSearch, replace, search]);

  const load = useCallback(async (cursor: string | undefined) => {
    if (readWorkBannerScope() !== scope) return;
    // A ref also blocks clicks queued before React disables the button.
    if (cursor && activeRequestRef.current) return;
    activeRequestRef.current?.abort();
    const controller = new AbortController();
    activeRequestRef.current = controller;
    const isCurrent = () => activeRequestRef.current === controller && !controller.signal.aborted && readWorkBannerScope() === scope;
    if (cursor) setMore(true); else setLoading(true);
    if (!cursor) {
      setListQuery(queryKey);
      setItems([]);
      setMore(false);
      setNext(null);
      setManage(false);
    }
    setListFailure(null);
    try {
      const requestParams = new URLSearchParams(queryKey);
      requestParams.set("sort", sort);
      requestParams.delete("cursor");
      if (expiry) requestParams.set("status", "active");
      else requestParams.delete("expiry");
      if (cursor) requestParams.set("cursor", cursor);
      const response = await fetchBarApi(`/api/bar/keepings?${requestParams}`, { cache: "no-store", signal: controller.signal });
      if (!isCurrent() || await handleBarApiUnauthorized(response)) return;
      if (!isCurrent() || response.status === 401) return;
      if (response.status === 403) {
        setItems([]);
        setNext(null);
        setManage(false);
        setListFailure({ kind: "forbidden" });
        return;
      }
      if (!response.ok) throw new Error("KEEPING_LIST_READ_FAILED");
      const result = await response.json() as Result;
      if (!isCurrent()) return;
      if (!Array.isArray(result?.items) || typeof result.capabilities?.manage !== "boolean") {
        throw new Error("KEEPING_LIST_INCOMPLETE");
      }
      setItems((current) => cursor ? [...current, ...result.items] : result.items);
      setNext(result.hasMore ? result.nextCursor : null);
      setManage(result.capabilities.manage);
    } catch (caught) {
      if (isCurrent() && !(caught instanceof DOMException && caught.name === "AbortError")) {
        setListFailure({ kind: "failed", cursor });
      }
    } finally {
      if (isCurrent()) {
        activeRequestRef.current = null;
        setLoading(false);
        setMore(false);
        setInitialized(true);
      }
    }
  }, [expiry, queryKey, scope, sort]);

  useEffect(() => {
    void load(undefined);
    return () => {
      activeRequestRef.current?.abort();
      activeRequestRef.current = null;
    };
  }, [load]);

  /** quiet: after a confirmation, the banners stay (and stay open) while they are read again. */
  const loadCounts = useCallback(async (quiet = false) => {
    if (readWorkBannerScope() !== scope) return;
    countsRequestRef.current?.abort();
    const controller = new AbortController();
    countsRequestRef.current = controller;
    const isCurrent = () => countsRequestRef.current === controller && !controller.signal.aborted && readWorkBannerScope() === scope;
    if (!quiet) setCountsRead({ status: "loading" });
    try {
      const response = await fetchBarApi("/api/bar/keepings/counts", { cache: "no-store", signal: controller.signal });
      if (!isCurrent() || await handleBarApiUnauthorized(response)) return;
      if (!isCurrent()) return;
      if (response.status === 401 || response.status === 403) {
        setCountsRead({ status: response.status === 403 ? "forbidden" : "signed-out" });
        return;
      }
      if (!response.ok) throw new Error("KEEPING_COUNTS_READ_FAILED");
      const result = await response.json();
      if (!isCurrent()) return;
      const counts = result?.counts;
      if (!result?.ok || !counts || ![counts.active, counts.closed].every(count => Number.isSafeInteger(count) && count >= 0)) {
        throw new Error("KEEPING_COUNTS_INCOMPLETE");
      }
      const work = result.expiryWork;
      const expiryWork = !scope || work === undefined ? undefined
        : work && Array.isArray(result.expiryItems) ? { due: work, items: result.expiryItems, check: result.expiryCheck } : null;
      setCountsRead({ status: "ready", counts, expiryWork });
    } catch {
      if (isCurrent()) setCountsRead({ status: "failed" });
    }
  }, [scope]);

  useEffect(() => {
    void loadCounts();
    return () => countsRequestRef.current?.abort();
  }, [loadCounts]);

  /** The same confirmation as on the notification card: a record of the check, never a change of the keeping. */
  async function confirmExpiry(item: KeepingExpiryItem) {
    if (confirmingRef.current || !item.confirm || readWorkBannerScope() !== scope) return;
    confirmingRef.current = true;
    setConfirmingId(item.id);
    setConfirmResult(null);
    const outcome = await confirmNotification({ id: item.confirm.id, typeCode: KEEPING_NOTIFICATION_TYPE, version: item.confirm.version });
    confirmingRef.current = false;
    setConfirmingId(null);
    if (readWorkBannerScope() !== scope) return;
    if (outcome.kind === "saved") {
      setConfirmResult({ role: "status", text: et.confirmed });
      setCountsRead((current) => current.status === "ready" && current.expiryWork
        ? { ...current, expiryWork: { ...current.expiryWork, items: current.expiryWork.items.filter((entry) => entry.id !== item.id) } } : current);
    } else setConfirmResult({ role: "alert", text: notificationDetailText[lang][outcome.kind] });
    void refreshNotificationSummary("manual");
    void loadCounts(true);
  }

  const detailSuffix = useMemo(() => queryKey ? `?from=${encodeURIComponent(`/bar/keeping?${queryKey}`)}` : "", [queryKey]);
  const workItems: WorkBannerItem[] = [];
  const counts = countsRead.status === "ready" ? countsRead.counts : null;
  const currentList = listQuery === queryKey;
  const waiting = loading || !currentList;
  const failure = currentList && !waiting ? listFailure : null;
  const expiryWork = countsRead.status === "ready" && failure?.kind !== "forbidden" ? countsRead.expiryWork : undefined;
  if (expiryWork) {
    const groups: Record<"expired" | "soon" | "unknown", KeepingExpiryItem[]> = { expired: [], soon: [], unknown: [] };
    for (const item of expiryWork.items) {
      const state = keepingExpiryState(item.expiresAt);
      groups[state.remainingDays === null ? "unknown" : state.isExpired ? "expired" : "soon"].push(item);
    }
    for (const group of ["expired", "soon", "unknown"] as const) {
      if (!groups[group].length) continue;
      workItems.push({
        id: group, kind: group === "unknown" ? "follow-up" : "pending", title: group === "unknown" ? et.unknownDate : et[group], count: groups[group].length,
        details: <KeepingExpiryRows items={groups[group]} lang={lang} busyId={confirmingId} hrefOf={(id) => `/bar/keeping/${id}${detailSuffix}`} onConfirm={(item) => void confirmExpiry(item)} />,
      });
    }
    // Whether some of these were confirmed already is not known: all of them stay.
    if (expiryWork.check === "failed" && expiryWork.items.length) {
      workItems.push({ id: "check-failure", kind: "failure", title: et.checkFailed, announce: "alert", sideAction: <button type="button" onClick={() => void loadCounts(true)} style={secondaryButtonStyle}>{t.retry}</button> });
    }
  } else if (expiryWork === null) {
    workItems.push({ id: "expiry-failure", kind: "failure", title: et.unavailable, announce: "alert", sideAction: <button type="button" onClick={() => void loadCounts()} style={secondaryButtonStyle}>{t.retry}</button> });
  } else if (countsRead.status === "failed") {
    workItems.push({ id: "counts-failure", kind: "failure", title: rt.countsFailed, announce: "alert", sideAction: <button type="button" onClick={() => void loadCounts()} style={secondaryButtonStyle}>{rt.retryCounts}</button> });
  } else if (countsRead.status === "forbidden" && failure?.kind !== "forbidden") {
    workItems.push({ id: "counts-forbidden", kind: "info", title: rt.countsForbidden, announce: "status" });
  } else if (scope && currentList && manage && countsRead.status === "loading") {
    workItems.push({ id: "loading", kind: "info", title: et.loading, announce: "status" });
  }

  const empty = initialized && !waiting && !failure && items.length === 0;
  const hasFilter = Boolean(urlSearch || zone || expiry);

  return (
    <div className="bar-keeping-page" style={{ minWidth: 0, display: "flex", flexDirection: "column" }}>
      <style>{`@media (max-width:800px){.bar-keeping-page{height:calc(100vh - 160px - env(safe-area-inset-top));height:calc(100dvh - 160px - env(safe-area-inset-top));overflow:hidden}.bar-keeping-scroll{min-height:0;flex:1;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;padding-bottom:calc(8px + env(safe-area-inset-bottom))}}`}</style>
      <div style={{ position: "relative", marginBottom: 8 }}>
        <span aria-hidden="true" style={{ position: "absolute", left: 12, top: "50%", transform: "translateY(-50%)", fontSize: 16, color: "#9ca3af", pointerEvents: "none" }}>🔍</span>
        <input type="text" value={search} onChange={(event) => setSearch(event.target.value)} aria-label={nt.searchPlaceholder} placeholder={nt.searchPlaceholder} style={{ ...ui.input, paddingLeft: 40, paddingRight: search ? 40 : 14, marginBottom: 0 }} />
        {search ? <button type="button" aria-label={t.reset} onClick={() => setSearch("")} style={{ position: "absolute", right: 1, top: 1, width: 42, height: 42, border: 0, background: "transparent", color: "#6b7280", fontSize: 18 }}>×</button> : null}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 104px", alignItems: "stretch", gap: 8, marginBottom: 8 }}>
        <div role="tablist" aria-label={lang === "vi" ? "Trạng thái" : "보관 상태"} style={{ ...ui.card, padding: 4, marginBottom: 0, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4 }}>
          <button type="button" role="tab" aria-selected={status === "active"} aria-label={counts ? (lang === "vi" ? `${counts.active} chai đang được lưu giữ` : `보관 중 키핑 ${counts.active}건`) : t.active} onClick={() => replace({ status: "active", closeReason: null })} style={statusButton(status === "active")}><span>{t.active}</span>{counts && <CountBadge count={counts.active} active={status === "active"} />}</button>
          <button type="button" role="tab" aria-selected={status === "closed"} aria-label={counts ? (lang === "vi" ? `${counts.closed} chai đã kết thúc lưu giữ` : `종료 키핑 ${counts.closed}건`) : t.closed} onClick={() => replace({ status: "closed", expiry: null })} style={statusButton(status === "closed")}><span>{t.closed}</span>{counts && <CountBadge count={counts.closed} active={status === "closed"} />}</button>
        </div>
        <select aria-label={lang === "vi" ? "Sắp xếp" : "정렬"} value={sort} onChange={(event) => replace({ sort: event.target.value })} style={{ width: "100%", minWidth: 0, minHeight: 44, padding: "0 7px", border: "1px solid #d1d5db", borderRadius: 10, background: "#fff", color: "#4b5563", fontSize: 12, fontWeight: 700 }}>
          <option value="recent_activity">{nt.recentSort}</option>
          <option value="old_activity">{nt.oldSort}</option>
          <option value="expiry_soon">{t.expirySort}</option>
        </select>
      </div>

      {status === "active" && <div role="group" aria-label={t.expiryFilter} style={{ display: "grid", gridTemplateColumns: "2fr 3fr 4fr", gap: 6, marginBottom: 8 }}>
        {(["all", "expired", "soon"] as const).map((value) => {
          const selected = (expiry ?? "all") === value;
          const due = value === "all" ? undefined : expiryWork?.due[value];
          return <button key={value} type="button" aria-pressed={selected} onClick={() => replace({ status: "active", expiry: value === "all" ? null : value }, true)} style={filterButton(selected)}><span>{et.filters[value]}</span>{due !== undefined && <span>{due}</span>}</button>;
        })}
      </div>}

      {zone ? <div style={{ minHeight: 34, marginBottom: 8, padding: "6px 9px", borderRadius: 8, background: "#f3f4f6", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, color: "#374151", fontSize: 12, fontWeight: 700 }}><span>{zone} {lang === "vi" ? "· khu vực" : "구역 키핑"}</span><button type="button" onClick={() => replace({ zone: null })} style={{ minHeight: 28, padding: "3px 8px", border: "1px solid #d1d5db", borderRadius: 7, background: "#fff", color: "#4b5563", fontSize: 11 }}>{lang === "vi" ? "Bỏ" : "해제"}</button></div> : null}

      {currentList && !waiting && manage ? <Link href="/bar/keeping/new" style={{ ...primaryButtonStyle, display: "block", textAlign: "center", textDecoration: "none", marginBottom: 10, fontSize: 14, fontWeight: 700, letterSpacing: "-0.2px" }}>{t.newKeeping}</Link> : null}
      <div className="bar-keeping-scroll">
      {workItems.length > 0 && <div style={{ marginBottom: 8 }}><WorkBannerGroup items={workItems} lang={lang} /></div>}
      {confirmResult && <p role={confirmResult.role} style={{ margin: "0 0 8px", fontSize: 13, fontWeight: 700, color: confirmResult.role === "alert" ? "#b91c1c" : "#15803d" }}>{confirmResult.text}</p>}
      {failure?.kind === "forbidden" && <State role="alert" message={rt.listForbidden} />}
      {failure?.kind === "failed" && <State role="alert" message={failure.cursor ? (lang === "vi" ? "Không thể tải thêm danh sách giữ rượu. Danh sách hiện tại được giữ nguyên." : "추가 키핑을 불러오지 못했습니다. 기존 목록은 유지됩니다.") : rt.listFailed} action={<button disabled={more} onClick={() => void load(failure.cursor)} style={secondaryButtonStyle}>{t.retry}</button>} />}
        <div aria-busy={waiting} style={{ display: "grid", gap: 8 }}>
          {waiting ? <LoadingState label={t.loading} variant="page" /> : items.map((item) => <KeepingListCard key={item.id} item={item} lang={lang} href={`/bar/keeping/${item.id}${detailSuffix}`} />)}
        </div>
      {empty ? <State message={hasFilter ? t.noResults : status === "active" ? t.noActive : t.noClosed} action={hasFilter ? <button onClick={() => { setSearch(""); replace({ q: null, zone: null, expiry: null }); }} style={secondaryButtonStyle}>{t.reset}</button> : undefined} /> : null}
      {next && !waiting && !failure ? <button disabled={more} onClick={() => void load(next)} style={{ ...secondaryButtonStyle, width: "100%", marginTop: 10 }}>{more ? t.loading : t.loadMore}</button> : null}
      </div>
    </div>
  );
}

function State({ message, action, role }: { message: string; action?: React.ReactNode; role?: "alert" }) {
  return <section role={role} style={{ padding: 20, border: "1px solid #e5e7eb", borderRadius: 16, textAlign: "center", color: "#6b7280", fontSize: 13 }}><p style={{ margin: action ? "0 0 10px" : 0 }}>{message}</p>{action}</section>;
}

function statusButton(active: boolean): React.CSSProperties {
  return { minWidth: 0, border: active ? "1px solid #93c5fd" : "1px solid transparent", borderRadius: 8, background: active ? "#eff6ff" : "transparent", color: active ? "#1d4ed8" : "#6b7280", padding: "8px 6px", display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, fontSize: 13, fontWeight: 900, cursor: "pointer", boxShadow: active ? "0 1px 2px rgba(15, 23, 42, 0.08)" : "none", whiteSpace: "nowrap", overflow: "hidden" };
}

function filterButton(active: boolean): React.CSSProperties {
  return { minWidth: 0, minHeight: 44, padding: "0 6px", display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5, border: `1px solid ${active ? "#93c5fd" : "#d1d5db"}`, borderRadius: 10, background: active ? "#eff6ff" : "#fff", color: active ? "#1d4ed8" : "#4b5563", fontSize: 13, fontWeight: 700, whiteSpace: "nowrap", cursor: "pointer" };
}

function CountBadge({ count, active }: { count: number; active: boolean }) {
  return <span aria-hidden="true" style={{ minWidth: 22, maxWidth: 48, height: 20, padding: "0 6px", borderRadius: 999, background: active ? "#dbeafe" : "#e5e7eb", color: active ? "#1d4ed8" : "#4b5563", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, fontSize: 10, fontWeight: 900, lineHeight: 1 }}>{count}</span>;
}
