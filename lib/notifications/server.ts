import "server-only";
import { NextResponse } from "next/server";
import { getAuthenticatedActor, type AuthenticatedActor } from "@/lib/auth/server-auth";
import { supabaseServer } from "@/lib/supabase/server";
import {
  NOTIFICATION_PAGE_SIZE,
  NOTIFICATION_SEVERITIES,
  isRetiredNotification,
  isNotificationDedupeKey,
  isNotificationId,
  isNotificationTypeCode,
  isSafeInternalHref,
  KEEPING_NOTIFICATION_TYPE,
  type NotificationSeverity,
} from "./types.ts";
import { schedulePushDispatch } from "./push/server.ts";

// Per-user data: never cached by shared caches.
const NO_STORE = { "Cache-Control": "private, no-store, max-age=0", Vary: "Cookie" };
const RPC_TIMEOUT_MS = 5000;
/** The most one call of notification_list_v1 gives. */
const LEDGER_DAY_PAGE_SIZE = 50;

export const notificationJson = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: NO_STORE });

type RpcError = { code?: string; message?: string } | null;
type RpcOutcome = { kind: "ok"; data: Record<string, unknown> } | { kind: "missing" } | { kind: "failed"; code: string };

/** The notification RPC or its schema is not available. */
export function isNotificationDbMissing(error: RpcError) {
  return ["PGRST202", "42883", "3F000", "42P01"].includes(error?.code ?? "");
}

async function callRpc(fn: string, args: Record<string, unknown>, timeoutMs = RPC_TIMEOUT_MS): Promise<RpcOutcome> {
  try {
    const ms = Math.max(1, Math.min(RPC_TIMEOUT_MS, Math.floor(timeoutMs)));
    const { data, error } = await supabaseServer.rpc(fn, args).abortSignal(AbortSignal.timeout(ms));
    if (error) {
      if (isNotificationDbMissing(error)) return { kind: "missing" };
      console.error("[NOTIFICATION_RPC_ERROR]", { fn, code: error.code });
      return { kind: "failed", code: "NOTIFICATIONS_UNAVAILABLE" };
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return { kind: "failed", code: "NOTIFICATIONS_UNAVAILABLE" };
    return { kind: "ok", data: data as Record<string, unknown> };
  } catch (error) {
    console.error("[NOTIFICATION_RPC_EXCEPTION]", { fn, name: (error as Error)?.name });
    return { kind: "failed", code: "NOTIFICATIONS_UNAVAILABLE" };
  }
}

type ActorResult = { actor: AuthenticatedActor; response?: undefined } | { actor?: undefined; response: Response };

/** Reuses the common server session; client-supplied ids/roles are never trusted. */
export async function requireNotificationActor(options: { policyAdmin?: boolean } = {}): Promise<ActorResult> {
  let auth;
  try { auth = await getAuthenticatedActor(); }
  catch (error) {
    console.error("[NOTIFICATION_AUTH_ERROR]", (error as Error)?.message);
    return { response: notificationJson({ ok: false, code: "NOTIFICATIONS_UNAVAILABLE" }, 503) };
  }
  if (!auth.ok) return { response: notificationJson({ ok: false, code: auth.code }, auth.status) };
  if (options.policyAdmin && !["owner", "master"].includes(auth.actor.role)) {
    return { response: notificationJson({ ok: false, code: "FORBIDDEN" }, 403) };
  }
  return { actor: auth.actor };
}

/** Maps an actor RPC outcome to the HTTP contract shared by every notification route. */
export function rpcResponse(outcome: RpcOutcome, map: (data: Record<string, unknown>) => unknown) {
  if (outcome.kind === "missing") return notificationJson({ ok: true, available: false });
  if (outcome.kind === "failed") return notificationJson({ ok: false, code: outcome.code }, 503);
  const status = outcome.data.status;
  if (status === "ok") return notificationJson({ ok: true, available: true, ...(map(outcome.data) as object) });
  const errors: Record<string, [string, number]> = {
    forbidden: ["FORBIDDEN", 403], invalid_input: ["INVALID_INPUT", 400], not_found: ["NOT_FOUND", 404],
    version_conflict: ["VERSION_CONFLICT", 409], already_resolved: ["ALREADY_RESOLVED", 409], unsupported_type: ["UNSUPPORTED_TYPE", 400],
  };
  const [code, http] = errors[String(status)] ?? ["NOTIFICATIONS_UNAVAILABLE", 503];
  return notificationJson({ ok: false, code, latestRevision: outcome.data.latestRevision }, http);
}

export const notificationRpc = {
  unreadCount: (actorId: number) => callRpc("notification_unread_count_v1", { p_actor_user_id: actorId }),
  list: (actorId: number, filter: string, beforeId: number | null) => callRpc("notification_list_v1", {
    p_actor_user_id: actorId, p_filter: filter, p_before_id: beforeId, p_limit: filter.startsWith("ledger_day:") ? LEDGER_DAY_PAGE_SIZE : NOTIFICATION_PAGE_SIZE,
  }),
  markRead: (actorId: number, id: number) => callRpc("notification_mark_read_v1", { p_actor_user_id: actorId, p_notification_id: id }),
  markAllRead: (actorId: number, upToId: number) => callRpc("notification_mark_all_read_v1", { p_actor_user_id: actorId, p_up_to_id: upToId }),
  /** 10E-UI: records that an owner/master confirmed this notification; never a source resolution. */
  manualCheck: (actorId: number, id: number, typeCode: string, version: string) => callRpc("notification_manual_check_v1", {
    p_actor_user_id: actorId, p_notification_id: id, p_type_code: typeCode, p_version: version,
  }),
  policyList: (actorId: number) => callRpc("notification_policy_list_v1", { p_actor_user_id: actorId }),
  policyUpdate: (actorId: number, typeCode: string, expectedRevision: number, policy: unknown) => callRpc("notification_policy_update_v1", {
    p_actor_user_id: actorId, p_type_code: typeCode, p_expected_revision: expectedRevision, p_policy: policy,
  }),
  // 04A store-wide / per-area business push switches (missing until the 04A migration is applied).
  pushScopeList: (actorId: number) => callRpc("notification_push_scope_list_v1", { p_actor_user_id: actorId }),
  pushScopeUpdate: (actorId: number, scopeCode: string, expectedRevision: number, pushEnabled: boolean) =>
    callRpc("notification_push_scope_update_v1", {
      p_actor_user_id: actorId, p_scope_code: scopeCode, p_expected_revision: expectedRevision, p_push_enabled: pushEnabled,
    }),
};

export type KeepingNotification = { id: number; expiresAt: string | null; checked: boolean; version: string | null };

/**
 * KEEPING-01: every keeping notification of this user whose work goes on, by keeping id (the DB decides which the user may
 * see). Read to the end: an incomplete answer is "failed" and says nothing, so that nothing counts as confirmed.
 */
export async function readKeepingNotifications(actorId: number): Promise<
  { status: "ok"; items: Map<number, KeepingNotification> } | { status: "unsupported" | "failed"; items?: undefined }
> {
  const items = new Map<number, KeepingNotification>();
  const deadline = Date.now() + 2500;
  let before: number | null = null;
  for (let page = 0; page < 20; page++) {
    const outcome = await callRpc("notification_list_v1", {
      p_actor_user_id: actorId, p_filter: "keeping_open", p_before_id: before, p_limit: 50,
    }, deadline - Date.now());
    // invalid_input: the DB does not know the filter yet (before 20261230110000).
    if (outcome.kind === "missing" || (outcome.kind === "ok" && outcome.data.status === "invalid_input")) return { status: "unsupported" };
    if (outcome.kind === "failed" || outcome.data.status !== "ok" || !Array.isArray(outcome.data.items)) return { status: "failed" };
    for (const item of outcome.data.items as Array<Record<string, unknown>>) {
      const detail = item.detail as { source?: unknown; expiresAt?: unknown } | null;
      if (item.typeCode !== KEEPING_NOTIFICATION_TYPE || !isNotificationId(item.id)) return { status: "failed" };
      items.set(Number(item.subjectId), {
        id: item.id, checked: Boolean(item.check), version: typeof item.checkVersion === "string" ? item.checkVersion : null,
        expiresAt: detail?.source === "keeping" && typeof detail.expiresAt === "string" ? detail.expiresAt : null,
      });
    }
    if (outcome.data.hasMore !== true) return { status: "ok", items };
    before = Number(outcome.data.nextBeforeId);
    if (!isNotificationId(before)) return { status: "failed" };
  }
  return { status: "failed" };
}

/**
 * KEEPING-01: adds the customer to the keeping notifications of one page that are not over, in one read. The caller has
 * checked the user. Without an answer, or when the keeping is gone, the card keeps the name of its type.
 */
export async function withKeepingCustomers(items: unknown): Promise<unknown> {
  if (!Array.isArray(items)) return items;
  const keepingId = (item: Record<string, unknown>) => (item?.typeCode === KEEPING_NOTIFICATION_TYPE && item.subjectType === "bar_keeping"
    && !item.resolvedAt && /^[1-9]\d{0,15}$/.test(String(item.subjectId)) ? Number(item.subjectId) : null);
  const ids = [...new Set(items.map(keepingId).filter((id) => id !== null))];
  if (!ids.length) return items;
  try {
    const { data, error } = await supabaseServer.from("bar_keepings").select("id,customer_name").eq("status", "active").in("id", ids)
      .abortSignal(AbortSignal.timeout(2000));
    if (error || !data) throw new Error("KEEPING_CUSTOMERS");
    const names = new Map(data.map((row) => [Number(row.id), typeof row.customer_name === "string" ? row.customer_name.trim() : ""]));
    return items.map((item) => {
      const customerName = names.get(keepingId(item) ?? 0);
      return customerName ? { ...item, customerName } : item;
    });
  } catch {
    console.warn("[NOTIFICATION_KEEPING_CUSTOMERS_UNAVAILABLE]");
    return items;
  }
}

// ---------------------------------------------------------------------------------------------
// Server-internal writer contract. No route handler exposes these to the browser; business
// modules (follow-up stages) call them after their own checks.
// ---------------------------------------------------------------------------------------------

export type NotificationWriteInput = {
  typeCode: string;
  /** Stable identity of the business event (e.g. "receipt:12345"). Same key + open = same event. */
  dedupeKey: string;
  severity?: NotificationSeverity;
  titleKo: string;
  titleVi: string;
  bodyKo?: string | null;
  bodyVi?: string | null;
  subjectType?: string | null;
  subjectId?: string | null;
  /** Internal app path only (validated here and by the DB). */
  href?: string | null;
  /** Target parts from the POS shortage preview, rechecked by the DB at creation; 10E-UI display values beside them. */
  inventoryTargets?: ({ id: number; part: string | null; name?: string; unit?: string | null; shortage?: number | null; required?: number | null; stock?: number | null }
    | { table: string | null; itemCount: number; first?: boolean })[];
  /**
   * 04A-FINAL: when the business fact happened, from the writer's PERSISTED source evidence (e.g. 02-A
   * pos_sales_receipts.inventory_deduction_shortage_detected_at), for events created later than the
   * fact (recovery / deferred create). The DB then queues no push if the store-wide or area push
   * switch changed since then. Omit for events created when the fact is observed.
   */
  occurredAt?: string | null;
};
export type NotificationWriteResult =
  | { status: "created"; id: number; recipientCount: number }
  | { status: "observed"; id: number }
  | { status: "disabled" | "unknown_type" | "invalid_input" | "not_installed" | "failed" };

/**
 * push (01-B): "after" (default) sends the new event's Web Push deliveries with Next.js after(),
 * once the business response is done; "none" leaves them to the recovery entry point. The
 * deliveries themselves were already enqueued atomically by the DB with the event. A push problem
 * never changes this result.
 */
export async function upsertNotification(
  input: NotificationWriteInput, options: { push?: "after" | "none"; timeoutMs?: number } = {},
): Promise<NotificationWriteResult> {
  if (!isNotificationTypeCode(input.typeCode) || !isNotificationDedupeKey(input.dedupeKey)
    || (input.severity !== undefined && !NOTIFICATION_SEVERITIES.includes(input.severity))
    || (input.href != null && !isSafeInternalHref(input.href))) return { status: "invalid_input" };
  if (isRetiredNotification(input.typeCode)) return { status: "disabled" };
  const payload: Record<string, unknown> = { titleKo: input.titleKo, titleVi: input.titleVi };
  for (const key of ["severity", "bodyKo", "bodyVi", "subjectType", "subjectId", "href", "inventoryTargets"] as const) {
    if (input[key] !== undefined) payload[key] = input[key];
  }
  const occurredAt = input.occurredAt ?? null;
  if (occurredAt !== null && (typeof occurredAt !== "string" || !Number.isFinite(Date.parse(occurredAt)))) return { status: "invalid_input" };
  const outcome = await callRpc("notification_upsert_v2", {
    p_type_code: input.typeCode, p_dedupe_key: input.dedupeKey, p_payload: payload, p_occurred_at: occurredAt,
  }, options.timeoutMs);
  if (outcome.kind === "missing") return { status: "not_installed" };
  if (outcome.kind === "failed") return { status: "failed" };
  const result = outcome.data as NotificationWriteResult;
  if (result.status === "created" && options.push !== "none") {
    try { schedulePushDispatch(result.id); } catch { /* push is best effort; recovery re-claims */ }
  }
  return result;
}

/**
 * 11-A-FIX: rewrites the text and facts of ONE open occurrence whose business facts changed. Unlike upsert it can
 * never create an event (or a push): an occurrence resolved meanwhile stays resolved. `observationCount` is the one
 * getNotificationOccurrenceState returned; an occurrence observed again since is left alone (superseded).
 */
export async function observeOpenNotification(
  notificationId: number, observationCount: number, input: Pick<NotificationWriteInput, "typeCode" | "dedupeKey" | "bodyKo" | "bodyVi" | "inventoryTargets">,
  options: { timeoutMs?: number } = {},
) {
  if (!isNotificationId(notificationId) || !isNotificationTypeCode(input.typeCode) || !isNotificationDedupeKey(input.dedupeKey)) {
    return { status: "invalid_input" as const };
  }
  const outcome = await callRpc("notification_observe_open_v1", {
    p_notification_id: notificationId, p_type_code: input.typeCode, p_dedupe_key: input.dedupeKey, p_observation_count: observationCount,
    p_payload: { bodyKo: input.bodyKo, bodyVi: input.bodyVi, inventoryTargets: input.inventoryTargets },
  }, options.timeoutMs);
  if (outcome.kind === "missing") return { status: "not_installed" as const };
  if (outcome.kind === "failed") return { status: "failed" as const };
  return outcome.data as { status: "observed"; id: number } | { status: "not_open" | "superseded" | "invalid_input" };
}

/**
 * Resolves ONE occurrence: pass the id returned by upsertNotification for the event whose source
 * business state the caller has just re-checked. A late or duplicate call for an earlier
 * occurrence returns already_resolved and never resolves a recurrence with the same key.
 */
export async function resolveNotification(input: {
  notificationId: number; typeCode: string; dedupeKey: string; reason: string; evidence?: Record<string, unknown> | null;
}, options: { timeoutMs?: number } = {}) {
  if (!isNotificationId(input.notificationId) || !isNotificationTypeCode(input.typeCode)
    || !isNotificationDedupeKey(input.dedupeKey) || !/^[a-z][a-z0-9_]{0,59}$/.test(input.reason)) {
    return { status: "invalid_input" as const };
  }
  const outcome = await callRpc("notification_resolve_v1", {
    p_notification_id: input.notificationId, p_type_code: input.typeCode, p_dedupe_key: input.dedupeKey, p_reason: input.reason, p_evidence: input.evidence ?? null,
  }, options.timeoutMs);
  if (outcome.kind === "missing") return { status: "not_installed" as const };
  if (outcome.kind === "failed") return { status: "failed" as const };
  return outcome.data as
    | { status: "resolved"; id: number }
    | { status: "already_resolved"; id: number; resolvedAt: string }
    | { status: "not_found" | "invalid_input" };
}

export type NotificationOccurrenceItem = {
  key: string;
  openId: number | null;
  openFirstObservedAt: string | null;
  /** What the open occurrence says now; undefined = not reported (another type, before migration 20261224150641, or no facts). */
  open?: {
    facts: { itemCount?: number | null; items?: unknown }; bodyKo: string | null; observationCount: number;
    /** Its confirmed hold ended and came back while the occurrence was still open. */
    recurred: boolean;
  };
  /** Policy enabled from the detection (`since`) up to now (audit history); null when no `since`. */
  enabledSinceDetection: boolean | null;
};

/**
 * Read-only (02-A-FINAL-2, notification_occurrence_state_v2), one call per business writer run: per
 * key the open occurrence and whether the type's policy stayed enabled from `since` up to now; plus
 * a bounded random sample of open occurrences outside `excludeKeys`. Index-only per key (no history
 * scan). not_installed = the migration is not applied yet.
 */
export async function getNotificationOccurrenceState(
  typeCode: string,
  items: Array<{ key: string; since: string | null }>,
  excludeKeys: string[],
  sweepLimit: number,
  options: { timeoutMs?: number } = {},
): Promise<
  | { status: "ok"; items: NotificationOccurrenceItem[]; sweep: Array<{ id: number; key: string; firstObservedAt: string }> }
  | { status: "not_installed" | "failed" | "invalid_input" }
> {
  if (!isNotificationTypeCode(typeCode) || items.length > 200 || excludeKeys.length > 400
    || !items.every((item) => isNotificationDedupeKey(item.key)) || !excludeKeys.every(isNotificationDedupeKey)
    || !Number.isInteger(sweepLimit) || sweepLimit < 0 || sweepLimit > 100) {
    return { status: "invalid_input" };
  }
  const outcome = await callRpc("notification_occurrence_state_v2", {
    p_type_code: typeCode, p_items: items, p_exclude_keys: excludeKeys, p_sweep_limit: sweepLimit,
  }, options.timeoutMs);
  if (outcome.kind === "missing") return { status: "not_installed" };
  if (outcome.kind === "failed") return { status: "failed" };
  const data = outcome.data;
  if (data.status !== "ok" || !Array.isArray(data.items) || !Array.isArray(data.sweep)) {
    return { status: data.status === "invalid_input" ? "invalid_input" : "failed" };
  }
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const id = (value: unknown) => { const n = Number(value); return value != null && isNotificationId(n) ? n : null; };
  return {
    status: "ok",
    items: (data.items as Array<Record<string, unknown>>).flatMap((item) => typeof item.key === "string" ? [{
      key: item.key,
      openId: id(item.openId),
      openFirstObservedAt: text(item.openFirstObservedAt),
      ...(item.openFacts && typeof item.openFacts === "object" && typeof item.openObservationCount === "number" ? { open: {
        facts: item.openFacts, bodyKo: text(item.openBodyKo), observationCount: item.openObservationCount, recurred: item.openRecurred === true,
      } } : {}),
      enabledSinceDetection: typeof item.enabledSinceDetection === "boolean" ? item.enabledSinceDetection : null,
    }] : []),
    sweep: (data.sweep as Array<Record<string, unknown>>).flatMap((item) => {
      const sweepId = id(item.id);
      return sweepId && typeof item.key === "string" && typeof item.firstObservedAt === "string"
        ? [{ id: sweepId, key: item.key, firstObservedAt: item.firstObservedAt }] : [];
    }),
  };
}
