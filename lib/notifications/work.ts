import "server-only";
import { after } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import { dispatchPushDeliveries } from "./push/server.ts";
import { isWorkNotification } from "./types.ts";

// BABA-NOTIFICATION-09-EXPANSION: bounded synchronization of the seven DB-decided work types
// (notification_work_candidates_v1 / notification_work_sync_v1, 20261221150929). Only existing paths
// run it, after their own response: the existing POS / reserve crons and the business write routes
// whose change can start or end such work. No new cron, polling or business call; a DB without the
// migration answers "unavailable" and is not asked again for a while.

export const WORK_SYNC_LIMITS = {
  /** Synchronization budget only; push sending has the common dispatch budget, after it. */
  cronDeadlineMs: 6_000,
  writeDeadlineMs: 3_000,
  batch: 20,
  maxRounds: 3,
  candidatesTimeoutMs: 1_500,
  syncTimeoutMs: 1_000,
  /** Push events started per sweep; any other pending delivery is sent by the common recovery path. */
  pushEvents: 5,
  /** Per server instance; the DB adds a shared 15-second gate for write paths. */
  writeThrottleMs: 10_000,
  /** After a "function missing" answer (migration not applied). */
  missingBackoffMs: 10 * 60_000,
};

export type WorkSweep =
  | { status: "unavailable" | "throttled"; elapsedMs: number }
  | { status: "ok"; rounds: number; checked: number; created: number; resolved: number; busy: number; retry: number;
      complete: boolean; elapsedMs: number; createdIds: number[] };

const isId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const MISSING = new Set(["PGRST202", "42883", "3F000", "42P01"]);
let missingUntil = 0;
let lastWriteSweep = 0;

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
 * Up to 3 rounds of 20 candidates; every RPC is aborted at the remaining budget. Anything left, busy
 * or retryable is found again by a later sweep: a decision is only recorded once it is made.
 */
export async function sweepWorkNotifications({ deadlineMs, force }: { deadlineMs: number; force: boolean }): Promise<WorkSweep> {
  const started = Date.now();
  if (started < missingUntil) return { status: "unavailable", elapsedMs: 0 };
  const deadline = started + deadlineMs;
  const remaining = () => deadline - Date.now();
  const summary = { status: "ok" as const, rounds: 0, checked: 0, created: 0, resolved: 0, busy: 0, retry: 0,
    complete: false, elapsedMs: 0, createdIds: [] as number[] };
  const seen = new Set<string>();
  while (summary.rounds < WORK_SYNC_LIMITS.maxRounds && remaining() >= 250) {
    summary.rounds += 1;
    const { data, error } = await supabaseServer.rpc("notification_work_candidates_v1", {
      p_limit: WORK_SYNC_LIMITS.batch, p_force: force || summary.rounds > 1,
    }).abortSignal(AbortSignal.timeout(Math.min(remaining(), WORK_SYNC_LIMITS.candidatesTimeoutMs)));
    if (error || data?.status !== "ok") {
      if (error && MISSING.has(error.code ?? "")) missingUntil = Date.now() + WORK_SYNC_LIMITS.missingBackoffMs;
      else if (error) console.warn("[WORK_NOTIFICATION_CANDIDATES]", { code: error.code });
      if (summary.rounds === 1) {
        return { status: data?.status === "throttled" ? "throttled" : "unavailable", elapsedMs: Date.now() - started };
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
        }).abortSignal(AbortSignal.timeout(Math.min(remaining(), WORK_SYNC_LIMITS.syncTimeoutMs)));
        summary.checked += 1;
        if (syncError) { summary.retry += 1; console.warn("[WORK_NOTIFICATION_SYNC]", { code: syncError.code }); continue; }
        if (result?.status === "busy") { summary.busy += 1; continue; }
        for (const entry of Array.isArray(result?.results) ? result.results as Array<Record<string, unknown>> : []) {
          // A purchase root answers for both purchase types: mark both as seen.
          if (typeof entry.type === "string") seen.add(`${entry.type}:${subject}`);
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
  summary.elapsedMs = Date.now() - started;
  return summary;
}

async function sweepAndSend(deadlineMs: number, force: boolean) {
  const summary = await sweepWorkNotifications({ deadlineMs, force });
  if (summary.status !== "ok") return summary;
  for (const notificationId of summary.createdIds.slice(0, WORK_SYNC_LIMITS.pushEvents)) {
    await dispatchPushDeliveries({ notificationId, singleRound: true });
  }
  return summary;
}

/**
 * After the response of an existing path; never delays or fails it. Crons pass force (their own
 * schedule is the rate); write routes share the per-instance and DB gates.
 */
export function scheduleWorkNotificationSweep({ force = false }: { force?: boolean } = {}) {
  const now = Date.now();
  if (now < missingUntil) return;
  if (!force) {
    if (now - lastWriteSweep < WORK_SYNC_LIMITS.writeThrottleMs) return;
    lastWriteSweep = now;
  }
  try {
    after(async () => {
      try {
        await sweepAndSend(force ? WORK_SYNC_LIMITS.cronDeadlineMs : WORK_SYNC_LIMITS.writeDeadlineMs, force);
      } catch (caught) {
        console.warn("[WORK_NOTIFICATION_AFTER]", { name: (caught as Error)?.name });
      }
    });
  } catch { /* the next cron or write sweep picks it up */ }
}
