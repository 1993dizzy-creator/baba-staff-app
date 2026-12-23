import "server-only";
import { after } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import { dispatchPushDeliveries, PUSH_LIMITS, schedulePushDispatch } from "./push/server.ts";

export const RESERVE_NOTIFICATION_TYPE = "ledger.reserve_allocation_pending";

/** Synchronization only (DB RPCs). Push sending is never inside this budget. */
export const RESERVE_SYNC_LIMITS = {
  cronDeadlineMs: 8_000,
  afterGenerateDeadlineMs: 4_000,
  /** Midnight run: synchronization (4 s at most) and push together, counted from the start of its after(). */
  midnightTotalMs: 30_000,
  /** Candidates per round (DB returns at most this many new + this many stale). */
  batch: 20,
  maxRounds: 3,
  candidatesTimeoutMs: 1_500,
  syncTimeoutMs: 1_000,
  /** Push events started per sweep; any other pending delivery is sent by the common recovery path. */
  pushEvents: 5,
};

export type ReserveWorkSweep =
  | { status: "unavailable"; elapsedMs: number }
  | { status: "ok"; rounds: number; checked: number; created: number; resolved: number; busy: number; retry: number;
      complete: boolean; elapsedMs: number; createdIds: number[] };

const isId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * Bounded synchronization on the existing paths (03:17 cron, manual generation, day-15 midnight). Every RPC
 * is aborted at the remaining budget, so the run never exceeds deadlineMs. Up to 3 rounds of 20;
 * anything left (or busy / retryable) is found again by the next run: occurrences are only
 * recorded once decided. A DB without the 08-C migration answers "unavailable".
 */
export async function sweepReserveWork({ deadlineMs }: { deadlineMs: number }): Promise<ReserveWorkSweep> {
  const started = Date.now();
  const deadline = started + deadlineMs;
  const remaining = () => deadline - Date.now();
  const summary = { status: "ok" as const, rounds: 0, checked: 0, created: 0, resolved: 0, busy: 0, retry: 0,
    complete: false, elapsedMs: 0, createdIds: [] as number[] };
  const seen = new Set<number>();
  while (summary.rounds < RESERVE_SYNC_LIMITS.maxRounds && remaining() >= 250) {
    summary.rounds += 1;
    const { data, error } = await supabaseServer.rpc("ledger_reserve_work_candidates_v1", { p_limit: RESERVE_SYNC_LIMITS.batch })
      .abortSignal(AbortSignal.timeout(Math.min(remaining(), RESERVE_SYNC_LIMITS.candidatesTimeoutMs)));
    if (error || !Array.isArray(data?.items)) {
      if (error) console.warn("[RESERVE_NOTIFICATION_CANDIDATES]", { code: error.code });
      if (summary.rounds === 1) return { status: "unavailable", elapsedMs: Date.now() - started };
      break;
    }
    // Items already tried in this run (busy / retry) wait for the next run.
    const items = (data.items as unknown[]).filter(isId).filter((id) => !seen.has(id)).slice(0, RESERVE_SYNC_LIMITS.batch * 2);
    if (items.length === 0) { summary.complete = true; break; }
    for (const id of items) {
      if (remaining() < 250) break;
      seen.add(id);
      try {
        const { data: result, error: syncError } = await supabaseServer.rpc("ledger_reserve_work_sync_v1", {
          p_allocation_id: id,
        }).abortSignal(AbortSignal.timeout(Math.min(remaining(), RESERVE_SYNC_LIMITS.syncTimeoutMs)));
        summary.checked += 1;
        if (syncError) { summary.retry += 1; console.warn("[RESERVE_NOTIFICATION_SYNC]", { code: syncError.code }); continue; }
        if (result?.status === "created" && isId(result.id)) { summary.created += 1; summary.createdIds.push(result.id); }
        else if (result?.status === "resolved") summary.resolved += 1;
        else if (result?.status === "busy") summary.busy += 1;
        else if (result?.retry === true) summary.retry += 1;
      } catch (caught) {
        summary.retry += 1;
        console.warn("[RESERVE_NOTIFICATION_SYNC]", { name: (caught as Error)?.name });
      }
    }
  }
  summary.elapsedMs = Date.now() - started;
  return summary;
}

/** 03:17 cron: synchronize within the cron, then send through the common after() dispatch. */
export async function syncReserveWorkForCron(): Promise<ReserveWorkSweep> {
  const summary = await sweepReserveWork({ deadlineMs: RESERVE_SYNC_LIMITS.cronDeadlineMs });
  if (summary.status === "ok") {
    for (const id of summary.createdIds.slice(0, RESERVE_SYNC_LIMITS.pushEvents)) schedulePushDispatch(id);
  }
  return summary;
}

/** After a manual generation: never delays or fails the ledger response. totalMs also bounds the push part. */
export function scheduleReserveWorkSweep({ totalMs }: { totalMs?: number } = {}) {
  try {
    after(async () => {
      const deadlineAt = totalMs === undefined ? Infinity : Date.now() + totalMs;
      try {
        const summary = await sweepReserveWork({ deadlineMs: RESERVE_SYNC_LIMITS.afterGenerateDeadlineMs });
        if (summary.status !== "ok") return;
        // Push has the common dispatch budget, after (and separate from) the synchronization budget.
        for (const notificationId of summary.createdIds.slice(0, RESERVE_SYNC_LIMITS.pushEvents)) {
          // Not started: stays queued for the common recovery path.
          if (deadlineAt - Date.now() < PUSH_LIMITS.roundWorstMs) break;
          await dispatchPushDeliveries({ notificationId, singleRound: true });
        }
      } catch (caught) {
        console.warn("[RESERVE_NOTIFICATION_AFTER]", { name: (caught as Error)?.name });
      }
    });
  } catch { /* the next 03:17 cron sweep picks it up */ }
}

/**
 * 10C: pending allocations become work on day 15, 00:00 Vietnam calendar time. True only in the first
 * 10 minutes of that day: the 00:00 run of the existing 5-minute POS cron, and its 00:05 run as the one
 * retry (a failed, locked or cut-short pass), both inside the 1-hour push window.
 */
export function isReserveDueMidnight(now: number): boolean {
  const local = new Date(now + 7 * 3_600_000); // Vietnam: UTC+7, no daylight saving
  return local.getUTCDate() === 15 && local.getUTCHours() === 0 && local.getUTCMinutes() < 10;
}

/** For the existing midnight cron: outside that window it does nothing at all (no query, no after()). */
export function scheduleReserveMidnightSweep(now = Date.now()) {
  if (isReserveDueMidnight(now)) scheduleReserveWorkSweep({ totalMs: RESERVE_SYNC_LIMITS.midnightTotalMs });
}
