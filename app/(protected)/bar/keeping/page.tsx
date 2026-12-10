"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { KeepingListCard, KeepingSkeleton } from "@/components/bar/keeping/KeepingBasics";
import { primaryButtonStyle, secondaryButtonStyle } from "@/components/bar/keeping/KeepingUi";
import { WorkBannerGroup, type WorkBannerItem } from "@/components/work-banner/WorkBannerGroup";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import type { BarKeepingListItem } from "@/lib/bar/keeping-types";
import { fetchBarApi, handleBarApiUnauthorized } from "@/lib/bar/client-auth";
import { useLanguage } from "@/lib/language-context";
import { keepingExpiryText, keepingText } from "@/lib/text/bar-keeping";
import { keepingNewText } from "@/lib/text/bar-keeping-new";
import { ui } from "@/lib/styles/ui";

type Result = { items: BarKeepingListItem[]; hasMore: boolean; nextCursor: string | null; capabilities: { manage: boolean } };
type ExpiryWork = { expired: number; soon: number; unknown: number };
type ExpiryFilter = "expired" | "soon";

export default function BarKeepingPage() {
  const scope = useWorkBannerScope();
  return <KeepingList key={scope ?? "unsigned"} scope={scope} />;
}

function KeepingList({ scope }: { scope: string | null }) {
  const { lang } = useLanguage();
  const t = keepingText[lang];
  const nt = keepingNewText[lang];
  const et = keepingExpiryText[lang];
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const queryKey = params.toString();
  const [items, setItems] = useState<BarKeepingListItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [initialized, setInitialized] = useState(false);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");
  const [failedCursor, setFailedCursor] = useState<string | undefined>(undefined);
  const [manage, setManage] = useState(false);
  const [counts, setCounts] = useState({ active: 0, closed: 0 });
  const [expiryWork, setExpiryWork] = useState<ExpiryWork | "unavailable" | null | false>();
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
    activeRequestRef.current = null;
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
      setMore(false);
      setNext(null);
      setManage(false);
    }
    setError("");
    setFailedCursor(undefined);
    try {
      const requestParams = new URLSearchParams(queryKey);
      requestParams.set("sort", sort);
      requestParams.delete("cursor");
      if (expiry) requestParams.set("status", "active");
      else requestParams.delete("expiry");
      if (cursor) requestParams.set("cursor", cursor);
      const response = await fetchBarApi(`/api/bar/keepings?${requestParams}`, { cache: "no-store", signal: controller.signal });
      if (!isCurrent()) return;
      if (await handleBarApiUnauthorized(response)) return;
      if (!response.ok) throw new Error(t.error);
      const result = await response.json() as Result;
      if (!isCurrent()) return;
      setItems((current) => cursor ? [...current, ...result.items] : result.items);
      setNext(result.hasMore ? result.nextCursor : null);
      setManage(result.capabilities.manage);
    } catch (caught) {
      if (isCurrent() && !(caught instanceof DOMException && caught.name === "AbortError")) {
        setError(caught instanceof Error ? caught.message : t.error);
        setFailedCursor(cursor);
      }
    } finally {
      if (isCurrent()) {
        activeRequestRef.current = null;
        setLoading(false);
        setMore(false);
        setInitialized(true);
      }
    }
  }, [expiry, queryKey, scope, sort, t.error]);

  useEffect(() => {
    void load(undefined);
    return () => {
      activeRequestRef.current?.abort();
      activeRequestRef.current = null;
    };
  }, [load]);

  const loadCounts = useCallback(async () => {
    if (readWorkBannerScope() !== scope) return;
    countsRequestRef.current?.abort();
    const controller = new AbortController();
    countsRequestRef.current = controller;
    const isCurrent = () => countsRequestRef.current === controller && !controller.signal.aborted && readWorkBannerScope() === scope;
    setExpiryWork(undefined);
    try {
      const response = await fetchBarApi("/api/bar/keepings/counts", { cache: "no-store", signal: controller.signal });
      if (!isCurrent() || await handleBarApiUnauthorized(response)) return;
      if (!isCurrent()) return;
      if (response.status === 401 || response.status === 403) {
        setExpiryWork(false);
        return;
      }
      if (!response.ok) throw new Error("KEEPING_COUNTS_READ_FAILED");
      const result = await response.json();
      if (!isCurrent()) return;
      if (!result?.ok || !result.counts) throw new Error("KEEPING_COUNTS_INCOMPLETE");
      setCounts({ active: Number(result.counts.active) || 0, closed: Number(result.counts.closed) || 0 });
      const work = result.expiryWork;
      if (!scope || work === undefined) setExpiryWork(false);
      else if (work && [work.expired, work.soon, work.unknown].every(count => Number.isSafeInteger(count) && count >= 0)) setExpiryWork(work);
      else setExpiryWork("unavailable");
    } catch {
      if (isCurrent()) setExpiryWork(null);
    }
  }, [scope]);

  useEffect(() => {
    void loadCounts();
    return () => countsRequestRef.current?.abort();
  }, [loadCounts]);

  function openExpiry(filter: ExpiryFilter) {
    setSearch("");
    replace({ status: "active", sort: "expiry_soon", expiry: filter, q: null, zone: null, closeReason: null }, true);
  }

  const workItems: WorkBannerItem[] = [];
  if (expiryWork && expiryWork !== "unavailable") {
    for (const filter of ["expired", "soon"] as const) {
      if (expiryWork[filter] === 0) continue;
      workItems.push({
        id: filter, kind: "pending", title: et[filter], count: expiryWork[filter],
        description: filter === "expired" ? et.expiredHelp : et.soonHelp,
        sideAction: <button type="button" aria-label={`${et[filter]} · ${et.open}`} onClick={() => openExpiry(filter)} style={secondaryButtonStyle}>{et.open}</button>,
      });
    }
    if (expiryWork.unknown > 0) workItems.push({ id: "unknown", kind: "follow-up", title: et.unknownDate, description: et.unknownHelp(expiryWork.unknown) });
  } else if (scope && (expiryWork === "unavailable" || (manage && expiryWork !== false))) {
    workItems.push(expiryWork === null || expiryWork === "unavailable"
      ? { id: "failure", kind: "failure", title: et.unavailable, announce: "alert", sideAction: <button type="button" onClick={() => void loadCounts()} style={secondaryButtonStyle}>{t.retry}</button> }
      : { id: "loading", kind: "info", title: et.loading, announce: "status" });
  }

  const initialLoading = !initialized && loading;
  const empty = initialized && !loading && !error && items.length === 0;
  const detailSuffix = useMemo(() => queryKey ? `?from=${encodeURIComponent(`/bar/keeping?${queryKey}`)}` : "", [queryKey]);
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
          <button type="button" role="tab" aria-selected={status === "active"} aria-label={lang === "vi" ? `${counts.active} chai đang được lưu giữ` : `보관 중 키핑 ${counts.active}건`} onClick={() => replace({ status: "active", closeReason: null })} style={statusButton(status === "active")}><span>{t.active}</span><CountBadge count={counts.active} active={status === "active"} /></button>
          <button type="button" role="tab" aria-selected={status === "closed"} aria-label={lang === "vi" ? `${counts.closed} chai đã kết thúc lưu giữ` : `종료 키핑 ${counts.closed}건`} onClick={() => replace({ status: "closed", expiry: null })} style={statusButton(status === "closed")}><span>{t.closed}</span><CountBadge count={counts.closed} active={status === "closed"} /></button>
        </div>
        <select aria-label={lang === "vi" ? "Sắp xếp" : "정렬"} value={sort} onChange={(event) => replace({ sort: event.target.value })} style={{ width: "100%", minWidth: 0, minHeight: 44, padding: "0 7px", border: "1px solid #d1d5db", borderRadius: 10, background: "#fff", color: "#4b5563", fontSize: 12, fontWeight: 700 }}>
          <option value="recent_activity">{nt.recentSort}</option>
          <option value="old_activity">{nt.oldSort}</option>
          <option value="expiry_soon">{t.expirySort}</option>
        </select>
      </div>

      {zone ? <div style={{ minHeight: 34, marginBottom: 8, padding: "6px 9px", borderRadius: 8, background: "#f3f4f6", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, color: "#374151", fontSize: 12, fontWeight: 700 }}><span>{zone} {lang === "vi" ? "· khu vực" : "구역 키핑"}</span><button type="button" onClick={() => replace({ zone: null })} style={{ minHeight: 28, padding: "3px 8px", border: "1px solid #d1d5db", borderRadius: 7, background: "#fff", color: "#4b5563", fontSize: 11 }}>{lang === "vi" ? "Bỏ" : "해제"}</button></div> : null}

      {manage ? <Link href="/bar/keeping/new" style={{ ...primaryButtonStyle, display: "block", textAlign: "center", textDecoration: "none", marginBottom: 10, fontSize: 14, fontWeight: 700, letterSpacing: "-0.2px" }}>{t.newKeeping}</Link> : null}
      <div className="bar-keeping-scroll">
      {workItems.length > 0 && <div style={{ marginBottom: 8 }}><WorkBannerGroup items={workItems} lang={lang} /></div>}
      {expiry && <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 8, fontSize: 13 }}>
        <strong>{t.expiryFilter} · {et[expiry]}</strong>
        <button type="button" onClick={() => replace({ expiry: null }, true)} style={secondaryButtonStyle}>{et.clear}</button>
      </div>}
      {error ? <State message={failedCursor ? (lang === "vi" ? "Không thể tải thêm danh sách giữ rượu. Danh sách hiện tại được giữ nguyên." : "추가 키핑을 불러오지 못했습니다. 기존 목록은 유지됩니다.") : error} action={<button disabled={loading || more} onClick={() => void load(failedCursor)} style={secondaryButtonStyle}>{t.retry}</button>} /> : null}
        <div aria-busy={loading} style={{ display: "grid", gap: 8 }}>
          {initialLoading ? [0, 1, 2, 3].map((index) => <KeepingSkeleton key={index} />) : initialized && loading ? <div role="status" aria-live="polite" style={{ minHeight: 150, display: "grid", placeItems: "center", color: "#6b7280", fontSize: 12, fontWeight: 700 }}><span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><span aria-hidden="true" style={{ width: 16, height: 16, border: "2px solid #d1d5db", borderTopColor: "#374151", borderRadius: "50%", animation: "bar-keeping-spin .8s linear infinite" }} />{t.loading}</span><style>{`@keyframes bar-keeping-spin{to{transform:rotate(360deg)}}`}</style></div> : items.map((item) => <KeepingListCard key={item.id} item={item} lang={lang} href={`/bar/keeping/${item.id}${detailSuffix}`} />)}
        </div>
      {empty ? <State message={hasFilter ? t.noResults : status === "active" ? t.noActive : t.noClosed} action={hasFilter ? <button onClick={() => { setSearch(""); replace({ q: null, zone: null, expiry: null }); }} style={secondaryButtonStyle}>{t.reset}</button> : undefined} /> : null}
      {next && !error ? <button disabled={more} onClick={() => void load(next)} style={{ ...secondaryButtonStyle, width: "100%", marginTop: 10 }}>{more ? t.loading : t.loadMore}</button> : null}
      </div>
    </div>
  );
}

function State({ message, action }: { message: string; action?: React.ReactNode }) {
  return <section style={{ padding: 20, border: "1px solid #e5e7eb", borderRadius: 16, textAlign: "center", color: "#6b7280", fontSize: 13 }}><p style={{ margin: action ? "0 0 10px" : 0 }}>{message}</p>{action}</section>;
}

function statusButton(active: boolean): React.CSSProperties {
  return { minWidth: 0, border: active ? "1px solid #93c5fd" : "1px solid transparent", borderRadius: 8, background: active ? "#eff6ff" : "transparent", color: active ? "#1d4ed8" : "#6b7280", padding: "8px 6px", display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, fontSize: 13, fontWeight: 900, cursor: "pointer", boxShadow: active ? "0 1px 2px rgba(15, 23, 42, 0.08)" : "none", whiteSpace: "nowrap", overflow: "hidden" };
}

function CountBadge({ count, active }: { count: number; active: boolean }) {
  return <span aria-hidden="true" style={{ minWidth: 22, maxWidth: 48, height: 20, padding: "0 6px", borderRadius: 999, background: active ? "#dbeafe" : "#e5e7eb", color: active ? "#1d4ed8" : "#4b5563", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, fontSize: 10, fontWeight: 900, lineHeight: 1 }}>{count}</span>;
}
