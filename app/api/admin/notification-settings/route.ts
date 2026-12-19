import { notificationJson, notificationRpc, requireNotificationActor, rpcResponse } from "@/lib/notifications/server";
import { isValidRules, recipientRulesKey } from "@/lib/notifications/rules";
import { isInAppOnlyNotification, isNotificationTypeCode } from "@/lib/notifications/types";
import type { NotificationTypePolicy } from "@/lib/notifications/types";

export const dynamic = "force-dynamic";

type ScopeOutcome = Awaited<ReturnType<typeof notificationRpc.pushScopeList>>;
function pushScopesPayload(outcome: ScopeOutcome) {
  if (outcome.kind === "missing") return { available: false, reason: "not_installed" };
  if (outcome.kind !== "ok" || outcome.data.status !== "ok" || !Array.isArray(outcome.data.scopes)
    || !Array.isArray(outcome.data.typeAreas)) return { available: false, reason: "failed" };
  return { available: true, scopes: outcome.data.scopes, typeAreas: outcome.data.typeAreas, audit: outcome.data.audit ?? [] };
}

// Owner/master only (checked here and again inside the RPC from users.role).
export async function GET() {
  try {
    const auth = await requireNotificationActor({ policyAdmin: true });
    if (auth.response) return auth.response;
    // 04A upper push switches are read in parallel (one extra RPC per settings load, owner/master only).
    // Until the 04A migration is applied they are reported as not installed and never shown as applied.
    const [policies, scopes] = await Promise.all([
      notificationRpc.policyList(auth.actor.id), notificationRpc.pushScopeList(auth.actor.id),
    ]);
    return rpcResponse(policies, (data) => ({ types: data.types, staff: data.staff, audit: data.audit, pushScopes: pushScopesPayload(scopes) }));
  } catch (error) {
    console.error("[NOTIFICATION_SETTINGS_GET_FAILED]", (error as Error)?.name);
    return notificationJson({ ok: false, code: "NOTIFICATIONS_UNAVAILABLE" }, 503);
  }
}

// PUT { typeCode, expectedRevision, enabled, inAppEnabled, rules, pushEnabled? }
// pushEnabled (01-B) is optional: omitted = the stored value is kept (older clients keep working).
export async function PUT(request: Request) {
  try {
    if (Number(request.headers.get("content-length")) > 16384) return notificationJson({ ok: false, code: "INVALID_INPUT" }, 400);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const allowed = new Set(["typeCode", "expectedRevision", "enabled", "inAppEnabled", "rules", "pushEnabled"]);
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !allowed.has(key))
      || !isNotificationTypeCode(body.typeCode) || !Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 1
      || typeof body.enabled !== "boolean" || typeof body.inAppEnabled !== "boolean" || !isValidRules(body.rules)
      || (body.pushEnabled !== undefined && typeof body.pushEnabled !== "boolean")) {
      return notificationJson({ ok: false, code: "INVALID_INPUT" }, 400);
    }
    const auth = await requireNotificationActor({ policyAdmin: true });
    if (auth.response) return auth.response;
    if (isInAppOnlyNotification(body.typeCode) && body.pushEnabled === true) {
      return notificationJson({ ok: false, code: "INVALID_INPUT" }, 400);
    }
    const policies = await notificationRpc.policyList(auth.actor.id);
    if (policies.kind === "missing") return notificationJson({ ok: false, code: "NOTIFICATIONS_DB_PENDING" }, 503);
    if (policies.kind === "ok" && policies.data.status === "forbidden") return rpcResponse(policies, () => ({}));
    if (policies.kind !== "ok" || policies.data.status !== "ok" || !Array.isArray(policies.data.types)) {
      return notificationJson({ ok: false, code: "NOTIFICATION_SETTINGS_PRECHECK_FAILED" }, 503);
    }
    const current = (policies.data.types as NotificationTypePolicy[]).find((type) => type.code === body.typeCode);
    if (!current) return notificationJson({ ok: false, code: "NOT_FOUND" }, 404);
    if (body.expectedRevision !== current.revision) {
      return notificationJson({ ok: false, code: "VERSION_CONFLICT", latestRevision: current.revision }, 409);
    }
    if (current.enabled === body.enabled && current.inAppEnabled === body.inAppEnabled
      && (body.pushEnabled === undefined || body.pushEnabled === current.pushEnabled)
      && recipientRulesKey(current.rules) === recipientRulesKey(body.rules)) {
      return notificationJson({ ok: true, available: true, revision: current.revision, rules: current.rules, changed: false });
    }
    const outcome = await notificationRpc.policyUpdate(auth.actor.id, body.typeCode, body.expectedRevision as number,
      { enabled: body.enabled, inAppEnabled: body.inAppEnabled, rules: body.rules,
        ...(typeof body.pushEnabled === "boolean" ? { pushEnabled: body.pushEnabled } : {}) });
    if (outcome.kind === "missing") return notificationJson({ ok: false, code: "NOTIFICATIONS_DB_PENDING" }, 503);
    return rpcResponse(outcome, (data) => ({ revision: data.revision, rules: data.rules }));
  } catch (error) {
    console.error("[NOTIFICATION_SETTINGS_PUT_FAILED]", (error as Error)?.name);
    return notificationJson({ ok: false, code: "NOTIFICATIONS_UNAVAILABLE" }, 503);
  }
}
