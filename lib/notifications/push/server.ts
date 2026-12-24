import "server-only";
import { after } from "next/server";
import webpush from "web-push";
import { supabaseServer } from "@/lib/supabase/server";
import { getPushConfig } from "./config.ts";
import { isAllowedPushEndpoint } from "./endpoint.ts";
import { buildPushPayload, buildTestPushPayload, PUSH_TEST_TOPIC, pushTopic } from "./messages.ts";
import { pushDeviceArgs, pushDeviceHash, type PushDevice } from "./device.ts";
import { isRetiredNotification, isSalesWorkNotification, isWorkNotification, SUPPLIER_ALIAS_NOTIFICATION_TYPE } from "../types.ts";

// Web Push sender + device storage access (01-B).
//
// Delivery architecture (no cron, no queue service, no in-memory queue):
//   1. notification_upsert_v2 creates the event; a DB trigger enqueues one push_deliveries row per
//      (recipient x active device) in the SAME transaction when the type is enabled + push_enabled.
//   2. The writer schedules dispatchPushDeliveries(id) with Next.js after() (runs after the business
//      response, inside the same invocation). A dispatch failure never turns the business API into a
//      failure.
//   3. Just-in-time rounds: each round claims only what is sent at once (5 rows, FOR UPDATE SKIP
//      LOCKED + claim token; the claim RPC re-checks the full send gate and returns immediately, so
//      no DB transaction or lock is open while the push service is contacted). Right before each
//      send the claim age and the remaining TTL are re-checked; every send is bounded (12 s) and so is
//      its report (5 s), far below the 90 s lease, so a live claim is never re-claimed (no
//      preventable duplicate). A round is reported before the next one is claimed. Claim age and TTL
//      are measured from the moment the claim REQUEST was sent (conservative: includes the claim
//      round trip). One dispatch has a hard total bound of 30 s: a new round starts only if even its
//      worst case (claim 5 s + send 12 s + report 5 s = 22 s) still ends inside the bound; at most 10
//      rounds. Anything left waits for recovery.
//   4. Recovery: rows left pending (retry backoff) or sending (process died before reporting) are
//      re-claimed by the same claim RPC with no event filter: one round, scheduled via after() from
//      the bell's unread-count request (instance throttle 60 s) and passed through a DB-wide gate
//      (one scan per 60 s for all instances; an empty queue costs two index probes and no write).
//      10E: the existing work crons (lib/notifications/work.ts) run the same single round after their own
//      work. Outside those hours retries still progress only while someone has the app open; otherwise
//      rows expire with their 1 hour TTL. No cron of its own.
//
// Inherent duplicate (documented, not preventable): the push service accepted but the report was
// lost (process died / report RPC failed) or a send passed its 12 s bound and was still accepted.
// The row is sent again after the lease or retry; the same Topic/tag replaces it on the device.
//
// Never logged: endpoint, keys, VAPID values, payload text. Logs carry codes and counts only.

const RPC_TIMEOUT_MS = 5000;
export const PUSH_LIMITS = {
  /** Rows claimed per round = rows sent in parallel right after the claim. */
  batch: 5,
  /** Claim lease; must stay far above sendDeadlineMs + report timeout (12 s + 5 s). */
  leaseSeconds: 90,
  /** Socket inactivity timeout given to web-push. */
  sendTimeoutMs: 10_000,
  /** Hard bound on one send, whatever the socket does. */
  sendDeadlineMs: 12_000,
  /** A claim older than this is released without sending (defense in depth). */
  maxClaimAgeMs: 20_000,
  /**
   * The check right before a send (one RPC). 600 ms until 10E: production answers took 156 ms on average but up
   * to 1.1 s, so a slow moment turned a deliverable push into a waiting retry. Asked at most twice; nothing
   * has been sent at that point, so a second question cannot cause a duplicate.
   */
  checkTimeoutMs: 1_500,
  checkAttempts: 2,
  /** Never send with less TTL left than this. */
  minTtlMs: 5_000,
  /** One event dispatch: hard upper bound on its total run time (see roundWorstMs) and rounds. */
  dispatchBudgetMs: 30_000,
  /** Worst case of one round: claim RPC timeout + send bound + report RPC timeout. */
  roundWorstMs: 5_000 + 12_000 + 5_000,
  dispatchMaxRounds: 10,
  recoveryIntervalMs: 60_000,
} as const;

type RpcOutcome = { kind: "ok"; data: Record<string, unknown> } | { kind: "missing" } | { kind: "failed" };

const DB_MISSING = new Set(["PGRST202", "42883", "3F000", "42P01", "42703"]);

export async function callPushRpc(fn: string, args: Record<string, unknown>, timeoutMs = RPC_TIMEOUT_MS): Promise<RpcOutcome> {
  try {
    const { data, error } = await supabaseServer.rpc(fn, args).abortSignal(AbortSignal.timeout(timeoutMs));
    if (error) {
      if (DB_MISSING.has(error.code ?? "")) return { kind: "missing" };
      console.error("[PUSH_RPC_ERROR]", { fn, code: error.code });
      return { kind: "failed" };
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return { kind: "failed" };
    return { kind: "ok", data: data as Record<string, unknown> };
  } catch (error) {
    console.error("[PUSH_RPC_EXCEPTION]", { fn, name: (error as Error)?.name });
    return { kind: "failed" };
  }
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

export const pushRpc = {
  status: (actorId: number) => callPushRpc("notification_push_status_v1", { p_actor_user_id: actorId }),
  subscribe: (actorId: number, session: { iat: number; exp: number }, sub: { endpoint: string; p256dh: string; auth: string },
    lang: "ko" | "vi" | null, oldEndpoint: string | null, device: PushDevice) => callPushRpc("notification_push_subscribe_v1", {
    p_actor_user_id: actorId, p_session_iat: session.iat, p_session_expires_at: iso(session.exp),
    p_endpoint: sub.endpoint, p_p256dh: sub.p256dh, p_auth: sub.auth, p_lang: lang, p_old_endpoint: oldEndpoint,
    ...pushDeviceArgs(device), p_device_generation_ms: device.s,
  }),
  unsubscribe: (actorId: number, session: { iat: number }, endpoint: string, device: PushDevice) =>
    callPushRpc("notification_push_unsubscribe_v1", {
      p_actor_user_id: actorId, p_session_iat: session.iat, p_endpoint: endpoint, ...pushDeviceArgs(device),
    }),
  sync: (actorId: number, session: { iat: number; exp: number }, endpoint: string, lang: "ko" | "vi" | null, device: PushDevice) =>
    callPushRpc("notification_push_sync_v1", {
      p_actor_user_id: actorId, p_session_iat: session.iat, p_session_expires_at: iso(session.exp), p_endpoint: endpoint,
      p_lang: lang, ...pushDeviceArgs(device), p_device_generation_ms: device.s,
    }),
  preferences: (actorId: number, session: { iat: number; exp: number }, device: PushDevice,
    typeCode: string | null, enabled: boolean | null) => callPushRpc("notification_push_device_preferences_v1", {
    p_actor_user_id: actorId, p_session_iat: session.iat, p_session_expires_at: iso(session.exp),
    ...pushDeviceArgs(device), p_device_generation_ms: device.s, p_type_code: typeCode, p_enabled: enabled,
  }),
  open: (actorId: number, notificationId: number) => callPushRpc("notification_push_open_v1", {
    p_actor_user_id: actorId, p_notification_id: notificationId,
  }),
};

// ---------------------------------------------------------------------------------------------
// Session lifecycle (logout / refresh). Never throws; never changes the session outcome.
// ---------------------------------------------------------------------------------------------

type SessionLike = { v: number; uid: string; iat?: number; exp: number };

/**
 * Logout: awaited with a short timeout so the device stops receiving before the reply. With the
 * browser's NEXT (logout) generation, the DB raises this browser's floor so every request issued
 * before the logout is refused when it arrives; without a push device cookie the whole session is
 * revoked.
 */
export async function revokePushSession(session: SessionLike | null | undefined, logoutDevice: PushDevice | null = null) {
  if (!session || session.v !== 2 || !session.iat) return { status: "skipped" as const };
  const device = logoutDevice
    ? pushDeviceArgs(logoutDevice)
    : { p_device_hash: null, p_device_generation: null, p_device_nonce: null, p_device_issued_ms: null };
  const outcome = await callPushRpc("notification_push_session_revoke_v1", {
    // App-server time of this logout: a cookie-less logout blocks generations issued up to it.
    p_user_id: Number(session.uid), p_session_iat: session.iat, ...device, p_logout_ms: Date.now(),
  }, 2000);
  return { status: outcome.kind };
}

/** Normal session refresh: this browser generation's rows (device + generation + session) follow the new expiry. */
export function schedulePushSessionTouch(session: { uid: string; iat: number; exp: number }, device: PushDevice) {
  const run = () => callPushRpc("notification_push_session_touch_v1", {
    p_user_id: Number(session.uid), p_session_iat: session.iat, p_session_expires_at: iso(session.exp),
    p_device_hash: pushDeviceHash(device), p_device_generation: device.g,
  }).then(() => undefined);
  try { after(run); } catch { /* outside a request scope: the next refresh retries */ }
}

// ---------------------------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------------------------

type ClaimedDelivery = {
  deliveryId: number; claimToken: string; notificationId: number; typeCode: string; severity: string;
  lang: string; attempt: number; ttlSeconds: number; unreadCount: number;
  /** 09-STATUS: visible unresolved count for the icon badge; absent until that migration is applied. */
  openCount?: number;
  endpoint: string; p256dh: string; auth: string; checkDevicePreference?: boolean;
};
/** Local clock taken just before the claim request: claim age and remaining TTL are measured from it. */
type Claimed = ClaimedDelivery & { claimedAtMs: number };

export type PushReport = {
  outcome: "accepted" | "retry" | "gone" | "failed" | "expired";
  httpStatus: number | null; retryAfterSeconds: number | null; errorCode: string | null;
};

function retryAfterSeconds(headers: unknown): number | null {
  const raw = headers && typeof headers === "object" ? (headers as Record<string, unknown>)["retry-after"] : undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || !value.trim()) return null;
  if (/^\d{1,6}$/.test(value.trim())) return Number(value.trim());
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : null;
}

/** Maps a push service answer (or a transport error) to the delivery state machine. */
export function classifyPushResult(result: { statusCode?: number; headers?: unknown } | null, error?: unknown): PushReport {
  const status = result?.statusCode ?? (error as { statusCode?: number } | undefined)?.statusCode;
  const headers = result?.headers ?? (error as { headers?: unknown } | undefined)?.headers;
  if (typeof status !== "number") return { outcome: "retry", httpStatus: null, retryAfterSeconds: null, errorCode: "network_error" };
  if (status >= 200 && status < 300) return { outcome: "accepted", httpStatus: status, retryAfterSeconds: null, errorCode: null };
  if (status === 404 || status === 410) return { outcome: "gone", httpStatus: status, retryAfterSeconds: null, errorCode: "subscription_gone" };
  if (status === 429) return { outcome: "retry", httpStatus: status, retryAfterSeconds: retryAfterSeconds(headers), errorCode: "rate_limited" };
  if (status >= 500) return { outcome: "retry", httpStatus: status, retryAfterSeconds: retryAfterSeconds(headers), errorCode: "push_service_error" };
  if (status === 401 || status === 403) return { outcome: "failed", httpStatus: status, retryAfterSeconds: null, errorCode: "vapid_rejected" };
  if (status === 413) return { outcome: "failed", httpStatus: status, retryAfterSeconds: null, errorCode: "payload_too_large" };
  return { outcome: "failed", httpStatus: status, retryAfterSeconds: null, errorCode: "request_rejected" };
}

async function report(item: Claimed, result: PushReport) {
  return callPushRpc("notification_push_report_v1", {
    p_delivery_id: item.deliveryId, p_claim_token: item.claimToken, p_outcome: result.outcome,
    p_http_status: result.httpStatus, p_retry_after_seconds: result.retryAfterSeconds, p_error_code: result.errorCode,
  });
}

const SEND_DEADLINE = Symbol("send_deadline");

/** Read-only check; asked once more only when no answer arrived (timeout, connection), never after an answer. */
async function checkBeforeSend(rpc: string, item: Claimed): Promise<RpcOutcome> {
  let outcome: RpcOutcome = { kind: "failed" };
  for (let attempt = 0; attempt < PUSH_LIMITS.checkAttempts && outcome.kind === "failed"; attempt += 1) {
    outcome = await callPushRpc(rpc, { p_delivery_id: item.deliveryId, p_claim_token: item.claimToken }, PUSH_LIMITS.checkTimeoutMs);
  }
  return outcome;
}

async function sendOne(item: Claimed, config: Extract<ReturnType<typeof getPushConfig>, { ok: true }>, now: () => number): Promise<PushReport> {
  if (isRetiredNotification(item.typeCode)) {
    return { outcome: "failed", httpStatus: null, retryAfterSeconds: null, errorCode: "type_retired" };
  }
  if (!isAllowedPushEndpoint(item.endpoint)) {
    return { outcome: "failed", httpStatus: null, retryAfterSeconds: null, errorCode: "endpoint_rejected" };
  }
  const checkStarted = now();
  const isLeave = item.typeCode === "attendance.leave_request_pending";
  const isInventoryProjection = item.typeCode === "ledger.inventory_projection_failed";
  const isSalesWork = isSalesWorkNotification(item.typeCode);
  const isReserveWork = item.typeCode === "ledger.reserve_allocation_pending";
  const isWork = isWorkNotification(item.typeCode) || item.typeCode === SUPPLIER_ALIAS_NOTIFICATION_TYPE;
  const readiness = isLeave ? { rpc: "notification_leave_push_ready_v1", error: "leave_send_unverified" }
    : isInventoryProjection ? { rpc: "notification_inventory_projection_push_ready_v1", error: "inventory_projection_send_unverified" }
    : isSalesWork ? { rpc: "notification_sales_push_ready_v1", error: "sales_send_unverified" }
    : isReserveWork ? { rpc: "notification_reserve_push_ready_v1", error: "reserve_send_unverified" }
    : isWork ? { rpc: "notification_work_push_ready_v1", error: "work_send_unverified" } : null;
  if (readiness && !item.checkDevicePreference) {
    const check = await checkBeforeSend(readiness.rpc, item);
    if (check.kind !== "ok" || check.data.send !== true) {
      return {
        outcome: check.kind === "failed" ? "retry" : "failed",
        httpStatus: null, retryAfterSeconds: null, errorCode: readiness.error,
      };
    }
  }
  if (item.checkDevicePreference) {
    const check = await checkBeforeSend("notification_push_device_preference_ready_v1", item);
    if (check.kind !== "ok" || check.data.send !== true) {
      return {
        outcome: check.kind === "ok" ? "failed" : "retry",
        httpStatus: null, retryAfterSeconds: null,
        errorCode: check.kind === "ok" ? "device_preference_blocked" : "device_preference_unverified",
      };
    }
  }
  // Right before the network call: a stale claim is released unsent; an exhausted TTL is never sent.
  const age = now() - item.claimedAtMs;
  if (age > PUSH_LIMITS.maxClaimAgeMs) {
    return { outcome: "retry", httpStatus: null, retryAfterSeconds: null, errorCode: "claim_too_old" };
  }
  const remainingMs = item.ttlSeconds * 1000 - age;
  if (remainingMs < PUSH_LIMITS.minTtlMs) {
    return { outcome: "expired", httpStatus: null, retryAfterSeconds: null, errorCode: "ttl_expired" };
  }
  const payload = buildPushPayload({ notificationId: item.notificationId, typeCode: item.typeCode, lang: item.lang, openCount: item.openCount });
  return sendBounded(item, payload, {
    ttlSeconds: Math.floor(remainingMs / 1000), topic: pushTopic(item.notificationId), urgency: item.severity === "urgent" ? "high" : "normal",
    // The check and the send share the one 12 s bound: a slow check shortens the send, never the round.
    deadlineMs: Math.max(1_000, PUSH_LIMITS.sendDeadlineMs - Math.max(0, now() - checkStarted) - 50),
  }, config);
}

/** One bounded Web Push request (VAPID, TTL, Topic, socket timeout + hard deadline) mapped to a report. */
async function sendBounded(target: { endpoint: string; p256dh: string; auth: string }, payload: unknown,
  options: { ttlSeconds: number; topic: string; urgency: "high" | "normal"; deadlineMs?: number },
  config: Extract<ReturnType<typeof getPushConfig>, { ok: true }>): Promise<PushReport> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      webpush.sendNotification(
        { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
        JSON.stringify(payload),
        {
          vapidDetails: { subject: config.subject, publicKey: config.publicKey, privateKey: config.privateKey },
          TTL: Math.max(1, Math.min(3600, options.ttlSeconds)),
          topic: options.topic,
          urgency: options.urgency,
          timeout: PUSH_LIMITS.sendTimeoutMs,
        },
      ),
      new Promise<typeof SEND_DEADLINE>((resolve) => { timer = setTimeout(() => resolve(SEND_DEADLINE), options.deadlineMs ?? PUSH_LIMITS.sendDeadlineMs); }),
    ]);
    // The push service may still accept after the bound: inherent duplicate risk (same Topic/tag).
    if (response === SEND_DEADLINE) return { outcome: "retry", httpStatus: null, retryAfterSeconds: null, errorCode: "send_timeout" };
    return classifyPushResult(response);
  } catch (error) {
    return classifyPushResult(null, error);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------
// Owner/master test push (01B-TEST): one fixed test message to the caller's OWN current device.
// The route proves the endpoint is this user's active row for this session and browser (sync RPC)
// before calling this. No notification event, delivery row or business data is created or changed.
// ---------------------------------------------------------------------------------------------

export const PUSH_TEST_LIMITS = {
  /** One test per user per instance within this window (in-memory, best effort across instances). */
  cooldownMs: 30_000,
  /** A test message is useless later: short TTL so a late delivery never surprises anyone. */
  ttlSeconds: 120,
} as const;

const testLastAt = new Map<number, number>();
/** Reserves this user's test slot; returns the seconds to wait when still cooling down. */
export function reservePushTestSlot(userId: number, now = Date.now()): { ok: true } | { ok: false; retryAfterSeconds: number } {
  const last = testLastAt.get(userId);
  if (last !== undefined && now - last < PUSH_TEST_LIMITS.cooldownMs) {
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((PUSH_TEST_LIMITS.cooldownMs - (now - last)) / 1000)) };
  }
  if (testLastAt.size > 1000) testLastAt.clear();
  testLastAt.set(userId, now);
  return { ok: true };
}

export async function sendTestPush(target: { endpoint: string; p256dh: string; auth: string }, lang: "ko" | "vi", testId: string): Promise<PushReport> {
  const config = getPushConfig();
  if (!config.ok) return { outcome: "failed", httpStatus: null, retryAfterSeconds: null, errorCode: config.reason };
  if (!isAllowedPushEndpoint(target.endpoint)) {
    return { outcome: "failed", httpStatus: null, retryAfterSeconds: null, errorCode: "endpoint_rejected" };
  }
  const result = await sendBounded(target, buildTestPushPayload(lang, testId),
    { ttlSeconds: PUSH_TEST_LIMITS.ttlSeconds, topic: PUSH_TEST_TOPIC, urgency: "normal" }, config);
  console.info("[PUSH_TEST]", { outcome: result.outcome, httpStatus: result.httpStatus, errorCode: result.errorCode });
  return result;
}

export type DispatchSummary =
  | { status: "disabled"; reason: string }
  | { status: "not_installed" | "failed" }
  | { status: "ok"; rounds: number; claimed: number; skipped: number; accepted: number; retry: number; gone: number;
      failed: number; expired: number; unreported: number; throttled: boolean;
      /** Failure codes of this dispatch and how often (codes only). */ errors: Record<string, number> };

/**
 * Claims and sends due deliveries in just-in-time rounds: one event (after creation, within the
 * dispatch budget) or any event (recovery, null: a single round).
 */
export async function dispatchPushDeliveries(options: { notificationId: number | null; now?: () => number; singleRound?: boolean }): Promise<DispatchSummary> {
  const config = getPushConfig();
  if (!config.ok) return { status: "disabled", reason: config.reason };
  const now = options.now ?? Date.now;
  const started = now();
  const summary = { status: "ok" as const, rounds: 0, claimed: 0, skipped: 0, accepted: 0, retry: 0, gone: 0, failed: 0,
    expired: 0, unreported: 0, throttled: false, errors: {} as Record<string, number> };
  const maxRounds = options.notificationId === null || options.singleRound ? 1 : PUSH_LIMITS.dispatchMaxRounds;
  // A round starts only if its worst case still ends inside the budget: the budget is a hard bound.
  while (summary.rounds < maxRounds && now() - started + PUSH_LIMITS.roundWorstMs <= PUSH_LIMITS.dispatchBudgetMs) {
    summary.rounds += 1;
    // Measured BEFORE the claim request: the DB claimed_at is never earlier than this.
    const claimedAtMs = now();
    const claim = await callPushRpc("notification_push_claim_v1", {
      p_notification_id: options.notificationId, p_limit: PUSH_LIMITS.batch, p_lease_seconds: PUSH_LIMITS.leaseSeconds,
    });
    if (claim.kind === "missing") return { status: "not_installed" };
    if (claim.kind === "failed" || claim.data.status !== "ok" || !Array.isArray(claim.data.items)) {
      return summary.claimed || summary.skipped ? summary : { status: "failed" };
    }
    const items: Claimed[] = (claim.data.items as ClaimedDelivery[]).map((item) => ({ ...item, claimedAtMs }));
    const skipped = Number(claim.data.skipped) || 0;
    summary.claimed += items.length;
    summary.skipped += skipped;
    summary.throttled ||= claim.data.throttled === true;
    await Promise.all(items.map(async (item) => {
      const result = await sendOne(item, config, now);
      summary[result.outcome] += 1;
      if (result.errorCode) summary.errors[result.errorCode] = (summary.errors[result.errorCode] ?? 0) + 1;
      const recorded = await report(item, result);
      if (recorded.kind !== "ok" || recorded.data.status !== "ok") summary.unreported += 1;
    }));
    if (items.length + skipped < PUSH_LIMITS.batch) break;
  }
  if (summary.claimed || summary.skipped) {
    console.info("[PUSH_DISPATCH]", { scope: options.notificationId === null ? "recovery" : "event", ...summary });
  }
  return summary;
}

/** After an event is created: send in after() so the business response is never delayed or failed. */
export function schedulePushDispatch(notificationId: number) {
  if (!getPushConfig().ok) return false;
  try {
    after(() => dispatchPushDeliveries({ notificationId }).then(() => undefined));
    return true;
  } catch {
    // Outside a request scope (e.g. a script): the recovery entry point picks the rows up.
    return false;
  }
}

let lastRecoveryAt = 0;
/**
 * Limited recovery piggybacking on the bell's count request (after the response): nothing while push
 * is off or not configured, at most once a minute per instance, and the claim RPC adds a DB-wide
 * gate across instances (an empty queue: two index probes, no write).
 */
export function schedulePushRecovery(now = Date.now()) {
  if (!getPushConfig().ok || now - lastRecoveryAt < PUSH_LIMITS.recoveryIntervalMs) return false;
  lastRecoveryAt = now;
  try {
    after(() => dispatchPushDeliveries({ notificationId: null }).then(() => undefined));
    return true;
  } catch {
    return false;
  }
}

/**
 * Login (or a session check that re-issued the push cookie) in a browser that ALREADY had a push
 * identity: moves that browser's DB floor to the new generation BEFORE the login response is sent
 * (bounded: 1.5 s), so from the moment the next account is signed in, the previous account's rows
 * stop at the send gate (device_moved) — no window until a later sync. No push network call is
 * involved. A browser without an identity: no RPC. The DB writes only when the browser is known to
 * push and the generation is new. Never fails the login: a missing push DB, a timeout or an error
 * returns false and the previous rows then wait for the first sync / page load (documented limit).
 */
export async function advancePushDeviceOnLogin(previous: PushDevice | null, next: PushDevice): Promise<boolean> {
  if (!previous || next.u === null || next.i === null) return false;
  try {
    const outcome = await callPushRpc("notification_push_device_login_v1", {
      p_device_hash: pushDeviceHash(next), p_device_generation: next.g, p_device_nonce: next.n,
      p_user_id: next.u, p_session_iat: next.i,
    }, 1500);
    return outcome.kind === "ok" && outcome.data.status === "ok";
  } catch {
    return false;
  }
}
