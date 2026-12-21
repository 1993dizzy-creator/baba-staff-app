import "server-only";
import { after } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import { dispatchPushDeliveries, PUSH_LIMITS } from "./push/server.ts";
import { isWorkNotification } from "./types.ts";

// BABA-NOTIFICATION-09-EXPANSION(-FIX): bounded synchronization of the seven DB-decided work types
// (notification_work_candidates_v1 / notification_work_sync_v1, 20261221150929). Only existing paths
// run it, after their own response: the existing POS / reserve crons (all types) and the business write
// routes after a successful write (their own types only). No new cron, polling or business call; a DB
// without the migration answers "unavailable" and is not asked again for a while.

export const WORK_SYNC_LIMITS = {
  /** Synchronization part of the budget. */
  cronDeadlineMs: 6_000,
  writeDeadlineMs: 3_000,
  /** Whole run after the response: synchronization + push sending. */
  cronTotalMs: 30_000,
  writeTotalMs: 25_000,
  batch: 20,
  maxRounds: 3,
  candidatesTimeoutMs: 1_500,
  syncTimeoutMs: 1_000,
  /** Push events started per run, each only while a full worst-case round still fits the total budget. */
  pushEvents: 5,
  /** A write arriving while its group runs asks for one more pass (coalesced), never a parallel run. */
  writeRerunMax: 1,
  /** A run whose after() never finished does not hold its group longer than this. */
  staleRunMs: 60_000,
  /** After a "function missing" answer (migration not applied). */
  missingBackoffMs: 10 * 60_000,
};

export const WORK_GROUPS = {
  attendance: ["attendance.early_leave_review", "attendance.missing_checkout"],
  inventory: ["inventory.low_stock", "ledger.inventory_purchase_pending", "ledger.inventory_purchase_review"],
  purchase: ["ledger.inventory_purchase_pending", "ledger.inventory_purchase_review", "partner.supplier_payment_unconfirmed"],
  payable: ["partner.supplier_payment_unconfirmed"],
  pos: ["sales.pos_unpaid_long"],
} as const;
export type WorkGroup = keyof typeof WORK_GROUPS;

export type WorkSweep =
  | { status: "unavailable" | "throttled"; elapsedMs: number }
  | { status: "ok"; rounds: number; checked: number; created: number; resolved: number; busy: number; retry: number;
      complete: boolean; elapsedMs: number; createdIds: number[] };

const isId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const MISSING = new Set(["PGRST202", "42883", "3F000", "42P01"]);
let missingUntil = 0;
const running = new Map<string, { startedAt: number; again: boolean }>();

type Candidate = { type: string; subject: number };
function readCandidates(value: unknown): Candidate[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const type = (item as { type?: unknown })?.type;
    const subject = Number((item as { subject?: unknown })?.subject);
    return typeof type === "string" && isWorkNotification(type) && isId(subject) ? [{ type, subject }] : [];
  });
}

/**
 * Up to 3 rounds of at most 20 candidates (the DB caps the list); every RPC is aborted at the remaining
 * budget. Anything left, busy or retryable is found again by a later run: a decision and its evidence
 * are only consumed once it is recorded.
 */
export async function sweepWorkNotifications({ deadlineMs, force, types = null, now = Date.now }: {
  deadlineMs: number; force: boolean; types?: readonly string[] | null; now?: () => number;
}): Promise<WorkSweep> {
  const started = now();
  if (started < missingUntil) return { status: "unavailable", elapsedMs: 0 };
  const deadline = started + deadlineMs;
  const remaining = () => deadline - now();
  const summary = { status: "ok" as const, rounds: 0, checked: 0, created: 0, resolved: 0, busy: 0, retry: 0,
    complete: false, elapsedMs: 0, createdIds: [] as number[] };
  const seen = new Set<string>();
  while (summary.rounds < WORK_SYNC_LIMITS.maxRounds && remaining() >= 250) {
    summary.rounds += 1;
    const { data, error } = await supabaseServer.rpc("notification_work_candidates_v1", {
      p_limit: WORK_SYNC_LIMITS.batch, p_force: force || summary.rounds > 1, p_types: types ? [...types] : null,
    }).abortSignal(AbortSignal.timeout(Math.max(1, Math.min(remaining(), WORK_SYNC_LIMITS.candidatesTimeoutMs))));
    if (error || data?.status !== "ok") {
      if (error && MISSING.has(error.code ?? "")) missingUntil = now() + WORK_SYNC_LIMITS.missingBackoffMs;
      else if (error) console.warn("[WORK_NOTIFICATION_CANDIDATES]", { code: error.code });
      if (summary.rounds === 1) {
        return { status: data?.status === "throttled" ? "throttled" : "unavailable", elapsedMs: now() - started };
      }
      break;
    }
    const items = readCandidates(data.items).filter(({ type, subject }) => !seen.has(`${type}:${subject}`));
    if (items.length === 0) { summary.complete = true; break; }
    for (const { type, subject } of items) {
      if (remaining() < 250) break;
      seen.add(`${type}:${subject}`);
      try {
        const { data: result, error: syncError } = await supabaseServer.rpc("notification_work_sync_v1", {
          p_type: type, p_subject: subject,
        }).abortSignal(AbortSignal.timeout(Math.max(1, Math.min(remaining(), WORK_SYNC_LIMITS.syncTimeoutMs))));
        summary.checked += 1;
        if (syncError) { summary.retry += 1; console.warn("[WORK_NOTIFICATION_SYNC]", { code: syncError.code }); continue; }
        if (result?.status === "busy") { summary.busy += 1; continue; }
        for (const entry of Array.isArray(result?.results) ? result.results as Array<Record<string, unknown>> : []) {
          // A purchase root answers for both purchase types: mark both as seen.
          if (typeof entry.type === "string") seen.add(`${entry.type}:${subject}`);
          // An occurrence ended and a new one started between two runs: both are counted.
          if ((entry.previous as { status?: unknown } | undefined)?.status === "resolved") summary.resolved += 1;
          if (entry.status === "created" && isId(entry.id)) { summary.created += 1; summary.createdIds.push(entry.id); }
          else if (entry.status === "resolved") summary.resolved += 1;
          else if (entry.status === "retry") summary.retry += 1;
        }
      } catch (caught) {
        summary.retry += 1;
        console.warn("[WORK_NOTIFICATION_SYNC]", { name: (caught as Error)?.name });
      }
    }
  }
  summary.elapsedMs = now() - started;
  return summary;
}

export type WorkRun = WorkSweep & { pushed: number; pushDeferred: number; totalMs: number };

/**
 * Synchronization, then push for the new occurrences, inside one total budget: a push event is started
 * only while a worst-case round (PUSH_LIMITS.roundWorstMs) still fits. Deliveries not started here
 * stay queued for the common recovery path (and expire with the push window, never sent late).
 */
export async function runWorkNotifications({ force, types = null, now = Date.now }: {
  force: boolean; types?: readonly string[] | null; now?: () => number;
}): Promise<WorkRun> {
  const started = now();
  const totalMs = force ? WORK_SYNC_LIMITS.cronTotalMs : WORK_SYNC_LIMITS.writeTotalMs;
  const summary = await sweepWorkNotifications({
    deadlineMs: force ? WORK_SYNC_LIMITS.cronDeadlineMs : WORK_SYNC_LIMITS.writeDeadlineMs, force, types, now,
  });
  let pushed = 0;
  const ids = summary.status === "ok" ? summary.createdIds.slice(0, WORK_SYNC_LIMITS.pushEvents) : [];
  for (const notificationId of ids) {
    if (totalMs - (now() - started) < PUSH_LIMITS.roundWorstMs) break;
    await dispatchPushDeliveries({ notificationId, singleRound: true, now });
    pushed += 1;
  }
  const created = summary.status === "ok" ? summary.createdIds.length : 0;
  return { ...summary, pushed, pushDeferred: created - pushed, totalMs: now() - started };
}

/**
 * After the response of an existing path; never delays or fails it. Crons pass force (all types, their
 * own schedule is the rate). Write routes call it only after a successful write and pass their group:
 * only those types are asked for, and writes arriving while that group runs on this instance are
 * coalesced into one more pass instead of parallel runs.
 */
export function scheduleWorkNotificationSweep({ force = false, group }: { force?: boolean; group?: WorkGroup } = {}) {
  const startedAt = Date.now();
  if (startedAt < missingUntil) return;
  const types = force || !group ? null : WORK_GROUPS[group] ?? null;
  if (!force && !types) return;
  const key = force ? "cron" : group!;
  const current = running.get(key);
  if (current && startedAt - current.startedAt < WORK_SYNC_LIMITS.staleRunMs) {
    current.again = true;
    return;
  }
  const state = { startedAt, again: false };
  running.set(key, state);
  try {
    after(async () => {
      try {
        let passes = 0;
        do {
          state.again = false;
          await runWorkNotifications({ force, types });
          passes += 1;
        } while (!force && state.again && passes <= WORK_SYNC_LIMITS.writeRerunMax);
      } catch (caught) {
        console.warn("[WORK_NOTIFICATION_AFTER]", { name: (caught as Error)?.name });
      } finally {
        if (running.get(key) === state) running.delete(key);
      }
    });
  } catch {
    // Outside a request scope: the next cron or write picks it up.
    if (running.get(key) === state) running.delete(key);
  }
}
