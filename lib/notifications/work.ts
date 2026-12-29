import "server-only";
import { after } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import { dispatchPushDeliveries, PUSH_LIMITS } from "./push/server.ts";
import { EXTRA_WORK_NOTIFICATION_TYPE, RESERVATION_WORK_TYPES, isWorkNotification, type HOLIDAY_NOTIFICATION_TYPE, type KEEPING_NOTIFICATION_TYPE } from "./types.ts";

// BABA-NOTIFICATION-09-EXPANSION(-FIX/-FINAL/-REFINE): bounded synchronization of the DB-decided work types
// (20261221150929, 20261222083500, 20261223110500). Only existing paths run it, after their own response: the existing POS / reserve
// crons (all types) and business write routes after a successful write (their own type group, plus the
// subjects the write just resolved). No new cron, polling or business call; a DB without the migration
// answers "unavailable" and is not asked again for a while.
//
// Time: one absolute deadline per run, counted from the request start (when the route schedules it), so
// the route's own work, the first pass, a further pass and push sending all fit in it together. A run
// that is cut short (deadline or platform limit) loses nothing: every decision is a DB transaction, and
// undecided work, transitions and unsent deliveries stay for the next run or the common push recovery.

export const WORK_SYNC_LIMITS = {
  /**
   * Whole invocation from the request start: route work + sync passes + push. Writes: the same 30 s as
   * the common push dispatch already runs after a response, so route work (~1-2 s) and one 3 s pass
   * still leave one worst-case push round (PUSH_LIMITS.roundWorstMs, 22 s); otherwise deliveries wait
   * for the common recovery (run from the notification summary refresh of an open app).
   */
  cronTotalMs: 50_000,
  writeTotalMs: 30_000,
  /** One synchronization pass. */
  cronSyncMs: 6_000,
  writeSyncMs: 3_000,
  /** A pass (or the targets call) starts only with at least this much left. */
  minPassMs: 1_000,
  batch: 20,
  maxRounds: 3,
  candidatesTimeoutMs: 1_500,
  syncTimeoutMs: 1_000,
  targetsTimeoutMs: 2_000,
  /** Push events started per run, each only while a full worst-case round still fits the deadline. */
  pushEvents: 5,
  /** Further passes when writes of the group arrived during the run (this or another instance). */
  maxExtraPasses: 1,
  /** A run whose after() never finished does not hold its group on this instance longer than this. */
  staleRunMs: 60_000,
  /** After a "function missing" answer (migration not applied). */
  missingBackoffMs: 10 * 60_000,
};

export const WORK_GROUPS = {
  // 10E: a corrected record can start, change or end extra work.
  attendance: ["attendance.early_leave_review", "attendance.missing_checkout", EXTRA_WORK_NOTIFICATION_TYPE],
  extraWork: [EXTRA_WORK_NOTIFICATION_TYPE],
  // Supplier payments too: receiving is when an earlier purchase of the day before reaches its 24 hours,
  // also outside the cron hours.
  inventory: ["inventory.low_stock", "ledger.inventory_purchase_review", "partner.supplier_payment_unconfirmed"],
  purchase: ["ledger.inventory_purchase_review", "partner.supplier_payment_unconfirmed"],
  payable: ["partner.supplier_payment_unconfirmed"],
  reservations: RESERVATION_WORK_TYPES,
} as const;
export type WorkGroup = keyof typeof WORK_GROUPS;
/** Subjects a successful write resolved, by the identifiers it already has (see notification_work_sync_targets_v1). */
export type WorkTargets = { kind: "purchase_log" | "ledger_candidate" | "payable_party"; ids: number[] };

export type WorkSweep =
  | { status: "unavailable" | "throttled"; elapsedMs: number }
  | { status: "ok"; rounds: number; checked: number; created: number; resolved: number; busy: number; retry: number;
      complete: boolean; elapsedMs: number; createdIds: number[]; lease: string | null;
      /** The types really asked for (the lease belongs to exactly these). */ types: readonly string[] | null };

const isId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const MISSING = new Set(["PGRST202", "42883", "3F000", "42P01"]);
let missingUntil = 0;
/** A DB before 20261224065000 refuses a request naming the extra-work type: it is left out, the others run as before. */
let extraWorkMissingUntil = 0;
let reservationMissingUntil = 0;
const supportedTypes = (types: readonly string[] | null, at: number) =>
  types && at < extraWorkMissingUntil ? types.filter((type) => type !== EXTRA_WORK_NOTIFICATION_TYPE) : types;
type RunState = { startedAt: number; again: boolean };
const running = new Map<string, RunState>();

type Candidate = { type: string; subject: number };
function readCandidates(value: unknown): Candidate[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const found = (item as { type?: unknown })?.type;
    // A DB before 20261223110500 names a purchase root by the retired pending type: the same subject.
    const type = found === "ledger.inventory_purchase_pending" ? "ledger.inventory_purchase_review" : found;
    const subject = Number((item as { subject?: unknown })?.subject);
    return typeof type === "string" && isWorkNotification(type) && isId(subject) ? [{ type, subject }] : [];
  });
}

type Tally = { checked: number; created: number; resolved: number; busy: number; retry: number; createdIds: number[] };
function count(tally: Tally, result: unknown, seen?: Set<string>, subject?: number) {
  const body = result as { status?: unknown; results?: unknown } | null;
  if (body?.status === "busy") { tally.busy += 1; return; }
  for (const entry of Array.isArray(body?.results) ? body.results as Array<Record<string, unknown>> : []) {
    // An older DB answers a purchase root for both purchase types: mark every answered type as seen.
    if (seen && typeof entry.type === "string") seen.add(`${entry.type}:${subject}`);
    // An occurrence ended and a new one started between two runs: both are counted.
    if ((entry.previous as { status?: unknown } | undefined)?.status === "resolved") tally.resolved += 1;
    if (entry.status === "created" && isId(entry.id)) { tally.created += 1; tally.createdIds.push(entry.id); }
    else if (entry.status === "resolved") tally.resolved += 1;
    else if (entry.status === "retry" || entry.status === "unknown") tally.retry += 1;
  }
}

/**
 * Up to 3 rounds of at most 20 candidates (the DB caps the list); every RPC is aborted at the deadline.
 * Typed, unforced calls take the group lease; later rounds of the same run present its owner token
 * (refused once that lease is no longer theirs). Crons pass force.
 */
export async function sweepWorkNotifications({ deadlineMs, force, types: requested = null, now = Date.now }: {
  deadlineMs: number; force: boolean; types?: readonly string[] | null; now?: () => number;
}): Promise<WorkSweep> {
  const started = now();
  if (started < missingUntil) return { status: "unavailable", elapsedMs: 0 };
  let types = supportedTypes(requested, started);
  if (types && types.length === 0) return { status: "unavailable", elapsedMs: 0 };
  const deadline = started + deadlineMs;
  const remaining = () => deadline - now();
  const summary = { status: "ok" as const, rounds: 0, checked: 0, created: 0, resolved: 0, busy: 0, retry: 0,
    complete: false, elapsedMs: 0, createdIds: [] as number[], lease: null as string | null, types };
  const seen = new Set<string>();
  while (summary.rounds < WORK_SYNC_LIMITS.maxRounds && remaining() >= 250) {
    summary.rounds += 1;
    const { data, error } = await supabaseServer.rpc("notification_work_candidates_v1", {
      p_limit: WORK_SYNC_LIMITS.batch, p_types: types ? [...types] : null,
      ...(types && !force
        ? { p_force: false, p_lease: summary.lease }
        : { p_force: force || summary.rounds > 1, p_lease: null }),
    }).abortSignal(AbortSignal.timeout(Math.max(1, Math.min(remaining(), WORK_SYNC_LIMITS.candidatesTimeoutMs))));
    if (!error && data?.status === "invalid_input" && summary.rounds === 1 && types?.includes(EXTRA_WORK_NOTIFICATION_TYPE)) {
      extraWorkMissingUntil = now() + WORK_SYNC_LIMITS.missingBackoffMs;
      types = supportedTypes(types, now());
      if (!types?.length) return { status: "unavailable", elapsedMs: now() - started };
      summary.types = types;
      summary.rounds = 0;
      continue;
    }
    if (!error && data?.status === "invalid_input" && types === RESERVATION_WORK_TYPES) {
      reservationMissingUntil = now() + WORK_SYNC_LIMITS.missingBackoffMs;
    }
    if (error || data?.status !== "ok") {
      if (error && MISSING.has(error.code ?? "")) missingUntil = now() + WORK_SYNC_LIMITS.missingBackoffMs;
      else if (error) console.warn("[WORK_NOTIFICATION_CANDIDATES]", { code: error.code });
      if (summary.rounds === 1) {
        return { status: data?.status === "throttled" ? "throttled" : "unavailable", elapsedMs: now() - started };
      }
      break;
    }
    if (summary.rounds === 1 && typeof data.lease === "string") summary.lease = data.lease;
    const items = readCandidates(data.items).filter(({ type, subject }) => !seen.has(`${type}:${subject}`));
    if (items.length === 0) { summary.complete = true; break; }
    for (const { type, subject } of items) {
      if (remaining() < 250) break;
      if (seen.has(`${type}:${subject}`)) continue;
      seen.add(`${type}:${subject}`);
      try {
        const { data: result, error: syncError } = await supabaseServer.rpc("notification_work_sync_v1", {
          p_type: type, p_subject: subject,
        }).abortSignal(AbortSignal.timeout(Math.max(1, Math.min(remaining(), WORK_SYNC_LIMITS.syncTimeoutMs))));
        summary.checked += 1;
        if (syncError) { summary.retry += 1; console.warn("[WORK_NOTIFICATION_SYNC]", { code: syncError.code }); continue; }
        count(summary, result, seen, subject);
      } catch (caught) {
        summary.retry += 1;
        console.warn("[WORK_NOTIFICATION_SYNC]", { name: (caught as Error)?.name });
      }
    }
  }
  summary.elapsedMs = now() - started;
  return summary;
}

/** The subjects one write resolved, decided on their own (not queued behind a group run). */
export async function syncTargets(targets: WorkTargets[], tally: Tally, remaining: () => number) {
  for (const { kind, ids } of targets) {
    const valid = [...new Set(ids)].filter(isId).slice(0, 20);
    if (!valid.length || remaining() < WORK_SYNC_LIMITS.minPassMs) continue;
    try {
      const { data, error } = await supabaseServer.rpc("notification_work_sync_targets_v1", { p_kind: kind, p_ids: valid })
        .abortSignal(AbortSignal.timeout(Math.max(1, Math.min(remaining(), WORK_SYNC_LIMITS.targetsTimeoutMs))));
      if (error) {
        if (MISSING.has(error.code ?? "")) missingUntil = Date.now() + WORK_SYNC_LIMITS.missingBackoffMs;
        else console.warn("[WORK_NOTIFICATION_TARGETS]", { code: error.code });
        continue;
      }
      for (const item of Array.isArray(data?.results) ? data.results as Array<{ sync?: unknown }> : []) {
        tally.checked += 1;
        count(tally, item.sync);
      }
    } catch (caught) {
      console.warn("[WORK_NOTIFICATION_TARGETS]", { name: (caught as Error)?.name });
    }
  }
}

/**
 * 10D: the one subject an administrator just handled from the notification center, decided before the answer
 * so the card and the badge are current at the next read. Best effort: on busy, timeout or a missing DB the
 * group sweep of the same write (after the response) decides it. Never fails the saved attendance change.
 */
export async function syncWorkSubject(type: (typeof WORK_GROUPS)["attendance" | "extraWork"][number], subject: number): Promise<boolean> {
  if (!isId(subject) || Date.now() < missingUntil) return false;
  try {
    const { data, error } = await supabaseServer.rpc("notification_work_sync_v1", { p_type: type, p_subject: subject })
      .abortSignal(AbortSignal.timeout(WORK_SYNC_LIMITS.syncTimeoutMs));
    if (error) { console.warn("[WORK_NOTIFICATION_SUBJECT]", { code: error.code }); return false; }
    return data?.status === "ok" && Array.isArray(data.results)
      && data.results.every((entry: { status?: unknown }) => entry.status !== "retry" && entry.status !== "unknown");
  } catch (caught) {
    console.warn("[WORK_NOTIFICATION_SUBJECT]", { name: (caught as Error)?.name });
    return false;
  }
}

/** A DB before 20261228134928 does not know the daily types and is not asked again for a while. */
let dailyMissingUntil = 0;
/**
 * The one keeping or holiday year a successful write just changed, decided after the response (one RPC, no sweep).
 * Between two daily scans this is what closes or opens the event at once; if it fails, the mark the write left in its
 * own transaction is decided by the next cron. Never delays or fails the write.
 */
export function scheduleWorkSubject(type: typeof KEEPING_NOTIFICATION_TYPE | typeof HOLIDAY_NOTIFICATION_TYPE, subject: number) {
  const startedAt = Date.now();
  if (!isId(subject) || startedAt < missingUntil || startedAt < dailyMissingUntil) return;
  const remaining = () => startedAt + WORK_SYNC_LIMITS.writeTotalMs - Date.now();
  try {
    after(async () => {
      try {
        const { data, error } = await supabaseServer.rpc("notification_work_sync_v1", { p_type: type, p_subject: subject })
          .abortSignal(AbortSignal.timeout(WORK_SYNC_LIMITS.syncTimeoutMs));
        if (data?.status === "invalid_input" || MISSING.has(error?.code ?? "")) dailyMissingUntil = Date.now() + WORK_SYNC_LIMITS.missingBackoffMs;
        if (error) { console.warn("[WORK_NOTIFICATION_SUBJECT]", { code: error.code }); return; }
        const tally: Tally = { checked: 0, created: 0, resolved: 0, busy: 0, retry: 0, createdIds: [] };
        count(tally, data);
        for (const notificationId of tally.createdIds) {
          if (remaining() >= PUSH_LIMITS.roundWorstMs) await dispatchPushDeliveries({ notificationId, singleRound: true });
        }
      } catch (caught) {
        console.warn("[WORK_NOTIFICATION_SUBJECT]", { name: (caught as Error)?.name });
      }
    });
  } catch { /* outside a request scope: the mark of the write stays for the next cron */ }
}

async function releaseGroup(types: readonly string[], lease: string, remaining: () => number): Promise<boolean> {
  try {
    // Only this run's lease: after expiry another run may hold the group, and its lease stays.
    const { data, error } = await supabaseServer.rpc("notification_work_release_v1", { p_types: [...types], p_lease: lease })
      .abortSignal(AbortSignal.timeout(Math.max(1, Math.min(remaining(), WORK_SYNC_LIMITS.syncTimeoutMs))));
    return !error && data?.again === true;
  } catch {
    return false; // the lease expires by itself after 30 seconds
  }
}

export type WorkRun = Tally & { passes: number; throttled: boolean; pushed: number; pushDeferred: number; totalMs: number };

/**
 * One run against an absolute deadline: candidate passes (a further pass
 * when writes of the group arrived meanwhile, on any instance), then push for the new occurrences while
 * a worst-case round still fits. Deliveries not started stay queued for the common recovery path (and
 * expire with the push window, never sent late).
 */
export async function runWorkNotifications({ force, types = null, deadlineAt, state, now = Date.now }: {
  force: boolean; types?: readonly string[] | null; deadlineAt: number;
  state?: { again: boolean }; now?: () => number;
}): Promise<WorkRun> {
  const started = now();
  const remaining = () => deadlineAt - now();
  const tally: WorkRun = { checked: 0, created: 0, resolved: 0, busy: 0, retry: 0, createdIds: [], passes: 0,
    throttled: false, pushed: 0, pushDeferred: 0, totalMs: 0 };
  const syncMs = force ? WORK_SYNC_LIMITS.cronSyncMs : WORK_SYNC_LIMITS.writeSyncMs;
  for (let pass = 0; pass <= WORK_SYNC_LIMITS.maxExtraPasses && remaining() >= WORK_SYNC_LIMITS.minPassMs; pass += 1) {
    if (state) state.again = false;
    const sweep = await sweepWorkNotifications({ deadlineMs: Math.min(syncMs, remaining()), force, types, now });
    tally.passes += 1;
    if (sweep.status === "ok") {
      for (const key of ["checked", "created", "resolved", "busy", "retry"] as const) tally[key] += sweep[key];
      tally.createdIds.push(...sweep.createdIds);
    } else if (sweep.status === "throttled") {
      // Another instance runs this group now and was asked for one more pass: nothing is dropped.
      tally.throttled = true;
    }
    let again = Boolean(state?.again);
    if (!force && types && sweep.status === "ok" && sweep.lease) again = (await releaseGroup(sweep.types ?? types, sweep.lease, remaining)) || again;
    if (!again || sweep.status !== "ok") break;
  }
  const ids = tally.createdIds.slice(0, WORK_SYNC_LIMITS.pushEvents);
  for (const notificationId of ids) {
    if (remaining() < PUSH_LIMITS.roundWorstMs) break;
    await dispatchPushDeliveries({ notificationId, singleRound: true, now });
    tally.pushed += 1;
  }
  tally.pushDeferred = tally.createdIds.length - tally.pushed;
  // 10E: the existing crons also give waiting retries their turn (one round of the common recovery, with its
  // own 60 s DB gate; an empty queue is two index probes). Until now a retry needed someone with the app open.
  if (force && remaining() >= PUSH_LIMITS.roundWorstMs) await dispatchPushDeliveries({ notificationId: null, now });
  tally.totalMs = now() - started;
  return tally;
}

/**
 * Call at the start of an existing path (crons) or right after its successful write; the run happens in
 * after() and never delays or fails the response. Crons pass force (all types, their own schedule is the
 * rate). Write routes pass their group and, when the write resolved known subjects, their targets: those
 * are decided in their own after() run, never queued behind (or dropped with) a group run, so a write
 * arriving during another run's last pass or push still has its subjects decided. If that fails too, the
 * DB keeps a transition for any later sweep (notification_work_sync_targets_v1).
 */
export function scheduleWorkNotificationSweep({ force = false, group, targets, startedAt }: {
  force?: boolean; group?: WorkGroup; targets?: WorkTargets; /** Request start (Date.now()), if earlier. */ startedAt?: number;
} = {}) {
  const requestStartedAt = Math.min(Date.now(), Number.isFinite(startedAt) ? startedAt! : Infinity);
  if (requestStartedAt < missingUntil || (group === "reservations" && requestStartedAt < reservationMissingUntil)) return;
  const types = force || !group ? null : WORK_GROUPS[group] ?? null;
  if (!force && !types) return;
  const deadlineAt = requestStartedAt + (force ? WORK_SYNC_LIMITS.cronTotalMs : WORK_SYNC_LIMITS.writeTotalMs);
  if (targets && !force) {
    try {
      after(async () => {
        try {
          const remaining = () => deadlineAt - Date.now();
          const tally: Tally = { checked: 0, created: 0, resolved: 0, busy: 0, retry: 0, createdIds: [] };
          await syncTargets([targets], tally, remaining);
          for (const notificationId of tally.createdIds.slice(0, WORK_SYNC_LIMITS.pushEvents)) {
            if (remaining() < PUSH_LIMITS.roundWorstMs) break;
            await dispatchPushDeliveries({ notificationId, singleRound: true });
          }
        } catch (caught) {
          console.warn("[WORK_NOTIFICATION_TARGETS_AFTER]", { name: (caught as Error)?.name });
        }
      });
    } catch { /* outside a request scope: current work is re-checked by the next sweep */ }
  }
  const key = force ? "cron" : group!;
  const current = running.get(key);
  if (current && requestStartedAt - current.startedAt < WORK_SYNC_LIMITS.staleRunMs) {
    current.again = true;
    return;
  }
  const state: RunState = { startedAt: requestStartedAt, again: false };
  running.set(key, state);
  try {
    after(async () => {
      try {
        await runWorkNotifications({ force, types, deadlineAt, state });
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
