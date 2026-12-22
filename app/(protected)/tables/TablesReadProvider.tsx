"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { getBusinessDate, getBusinessWindowByBusinessDate } from "@/lib/common/business-time";
import { reservationRequest } from "@/components/reservations/client";
import type { ReservationList } from "@/lib/reservations/types";
import type { TableOverview } from "@/lib/sales/table-overview";
import { preferLatestOverview } from "@/lib/sales/table-detail-display";
import { heldTableOverview, overviewReadFailed, type OverviewHold } from "@/lib/sales/table-detail-refresh";

type ReservationRead =
  | { state: "loading"; scope: string }
  | { state: "failed"; scope: string }
  | { state: "stale"; scope: string }
  | { state: "ready"; scope: string; data: ReservationList; receivedAt: number; expiresAt: number };

function useTablesRead(active: boolean) {
  const router = useRouter();
  const scope = useWorkBannerScope();
  // Last overview built from a successful server read, with the browser time it arrived.
  const [lastGood, setGood] = useState<(OverviewHold & { scope: string | null }) | null>(null);
  const good = scope !== null && lastGood?.scope === scope ? lastGood : null;
  const received = good?.overview ?? null;
  const [loading, setLoading] = useState(true);
  const [deniedScope, setDeniedScope] = useState<string | null>(null);
  // A failed refresh (transport, non-OK or a server "read_failed" overview). The last good board is
  // held unchanged while its snapshot is within the 10-minute collection validity, then unknown.
  const [lastFailure, setFailure] = useState<{ at: number; incoming: TableOverview | null; scope: string | null } | null>(null);
  const failure = scope !== null && lastFailure?.scope === scope ? lastFailure : null;
  const [holdNow, setHoldNow] = useState(0);
  const [boardActive, setBoardActive] = useState(active);
  if (boardActive !== active) {
    setBoardActive(active);
    setGood(null); setFailure(null); setHoldNow(0); setDeniedScope(null); setLoading(true);
  }
  const failed = failure !== null;
  const hold = useMemo(() => failure ? heldTableOverview(good, Math.max(failure.at, holdNow), failure.incoming) : null, [failure, good, holdNow]);
  const data = hold ? hold.overview : received;
  const delayed = hold?.delayed ?? null;
  useEffect(() => {
    if (!delayed) return;
    const timer = setTimeout(() => setHoldNow(Date.now()), Math.max(0, delayed.expiresInMs) + 50);
    return () => clearTimeout(timer);
  }, [delayed]);
  const acceptOverview = useCallback((incoming: TableOverview, requestScope: string | null) => {
    setFailure(null);
    setGood(previous => {
      const next = preferLatestOverview(previous?.scope === requestScope ? previous.overview : null, incoming);
      return next === incoming ? { overview: incoming, receivedAt: Date.now(), scope: requestScope } : previous;
    });
  }, []);
  const request = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    if (!active || scope === null || readWorkBannerScope() !== scope) return false;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const current = () => !controller.signal.aborted && readWorkBannerScope() === scope;
    setLoading(true);
    try {
      const response = await fetch("/api/tables", { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
      if (!current()) return false;
      if (response.status === 401 || response.status === 403) {
        setGood(null); setFailure(null); setDeniedScope(scope); router.replace("/login"); return false;
      }
      const result = await response.json();
      if (!response.ok || !result.ok || !result.overview || !Number.isFinite(Date.parse(result.overview.serverNow))) throw Error("unavailable");
      if (current()) {
        if (overviewReadFailed(result.overview)) { setFailure({ at: Date.now(), incoming: result.overview, scope }); return false; }
        acceptOverview(result.overview, scope); setDeniedScope(null); return true;
      }
    } catch {
      if (current()) setFailure({ at: Date.now(), incoming: null, scope });
    } finally {
      if (current()) setLoading(false);
    }
    return false;
  }, [active, router, acceptOverview, scope]);
  useEffect(() => {
    if (!active || scope === null) return;
    void load();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, 60_000);
    const visible = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", visible);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", visible); request.current?.abort(); };
  }, [active, load, scope]);

  const [reservationRead, setReservationRead] = useState<ReservationRead | null>(null);
  const reservationCache = useRef<Extract<ReservationRead, { state: "ready" }> | null>(null);
  const reservationFlight = useRef<{ scope: string; day: string; controller: AbortController; result: Promise<ReservationList> } | null>(null);
  const invalidateReservations = useCallback(() => {
    if (scope === null || readWorkBannerScope() !== scope) return;
    reservationFlight.current?.controller.abort();
    reservationFlight.current = null;
    reservationCache.current = null;
    setReservationRead({ state: "stale", scope });
  }, [scope]);
  const readReservations = useCallback((force = false, day = getBusinessDate()) => {
    if (scope === null || readWorkBannerScope() !== scope) return Promise.reject(Error("reservation_session_changed"));
    if (day !== getBusinessDate()) return Promise.reject(Error("reservation_day_changed"));
    const flight = reservationFlight.current;
    if (flight?.scope === scope && flight.day === day && !flight.controller.signal.aborted) return flight.result;
    flight?.controller.abort();
    const cached = reservationCache.current;
    if (!force && cached?.scope === scope && cached.data.today === day && Date.now() < cached.expiresAt)
      return Promise.resolve(cached.data);

    const controller = new AbortController();
    const current = () => !controller.signal.aborted && readWorkBannerScope() === scope;
    reservationCache.current = null;
    setReservationRead({ state: "loading", scope });
    const result = reservationRequest<ReservationList>("", { signal: controller.signal }).then(data => {
      if (!current()) throw Error("reservation_session_changed");
      if (!data.permissions?.view || !data.summary || !Array.isArray(data.items) || !Array.isArray(data.tables)
        || !data.items.every(item => item && Array.isArray(item.tables) && item.tables.every(link => typeof link?.tableId === "string"))
        || typeof data.today !== "string" || typeof data.truncated !== "boolean")
        throw Error("reservation_response_invalid");
      if (data.today !== day || getBusinessDate() !== day) throw Error("reservation_day_changed");
      const receivedAt = Date.now();
      const expiresAt = Math.min(receivedAt + 60_000, getBusinessWindowByBusinessDate(day).end.getTime());
      const received = { state: "ready", scope, data, receivedAt, expiresAt } as const;
      reservationCache.current = received;
      setReservationRead(received);
      return data;
    }).catch(error => {
      if (current()) setReservationRead({ state: "failed", scope });
      throw error;
    }).finally(() => {
      if (reservationFlight.current?.controller === controller) reservationFlight.current = null;
    });
    reservationFlight.current = { scope, day, controller, result };
    return result;
  }, [scope]);
  // Expire the display without triggering an additional request.
  useEffect(() => {
    if (reservationRead?.state !== "ready" || reservationRead.scope !== scope) return;
    const timer = setTimeout(() => {
      if (reservationCache.current === reservationRead) reservationCache.current = null;
      setReservationRead(previous => previous === reservationRead ? { state: "stale", scope } : previous);
    }, Math.max(0, reservationRead.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [reservationRead, scope]);
  useEffect(() => () => {
    const flight = reservationFlight.current;
    if (flight?.scope === scope) flight?.controller.abort();
  }, [scope]);

  return { scope, data, loading, failed, delayed, denied: deniedScope !== null && deniedScope === scope, acceptOverview, load,
    reservationRead: reservationRead?.scope === scope ? reservationRead : null, readReservations, invalidateReservations };
}

const TablesReadContext = createContext<ReturnType<typeof useTablesRead> | null>(null);

export function TablesReadProvider({ active, children }: { active: boolean; children: ReactNode }) {
  const reads = useTablesRead(active);
  return <TablesReadContext.Provider value={reads}>{children}</TablesReadContext.Provider>;
}

export function useTablesReadContext() {
  const reads = useContext(TablesReadContext);
  if (!reads) throw Error("tables_layout_required");
  return reads;
}
