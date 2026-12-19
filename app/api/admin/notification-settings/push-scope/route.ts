import { notificationJson, notificationRpc, requireNotificationActor, rpcResponse } from "@/lib/notifications/server";
import { configuredPushCounts, isNotificationPushScopeCode } from "@/lib/notifications/types";
import type { NotificationPushScopes, NotificationTypePolicy } from "@/lib/notifications/types";

export const dynamic = "force-dynamic";

// 04A: PUT { scope: "ALL" | area, expectedRevision, pushEnabled } sets one upper business push switch.
// Owner/master only (checked here and again inside the RPC from users.role). Never changes a type's
// own policy or the delivery queue; the claim closes deliveries queued before an OFF.
export async function PUT(request: Request) {
  try {
    if (Number(request.headers.get("content-length")) > 1024) return notificationJson({ ok: false, code: "INVALID_INPUT" }, 400);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const allowed = new Set(["scope", "expectedRevision", "pushEnabled"]);
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !allowed.has(key))
      || !isNotificationPushScopeCode(body.scope) || !Number.isSafeInteger(body.expectedRevision)
      || (body.expectedRevision as number) < 1 || typeof body.pushEnabled !== "boolean") {
      return notificationJson({ ok: false, code: "INVALID_INPUT" }, 400);
    }
    const auth = await requireNotificationActor({ policyAdmin: true });
    if (auth.response) return auth.response;
    const [policies, scopes] = await Promise.all([
      notificationRpc.policyList(auth.actor.id), notificationRpc.pushScopeList(auth.actor.id),
    ]);
    if (policies.kind === "missing" || scopes.kind === "missing") {
      return notificationJson({ ok: false, code: "NOTIFICATIONS_DB_PENDING" }, 503);
    }
    if (policies.kind === "ok" && policies.data.status === "forbidden") return rpcResponse(policies, () => ({}));
    if (scopes.kind === "ok" && scopes.data.status === "forbidden") return rpcResponse(scopes, () => ({}));
    if (policies.kind !== "ok" || scopes.kind !== "ok" || policies.data.status !== "ok" || scopes.data.status !== "ok"
      || !Array.isArray(policies.data.types) || !Array.isArray(scopes.data.typeAreas)) {
      return notificationJson({ ok: false, code: "NOTIFICATION_SETTINGS_PRECHECK_FAILED" }, 503);
    }
    if (!configuredPushCounts(policies.data.types as NotificationTypePolicy[],
      scopes.data.typeAreas as Extract<NotificationPushScopes, { available: true }>["typeAreas"]).has(body.scope)) {
      return notificationJson({ ok: false, code: "PUSH_SCOPE_NO_CONFIGURED_TYPES" }, 409);
    }
    const outcome = await notificationRpc.pushScopeUpdate(auth.actor.id, body.scope, body.expectedRevision as number, body.pushEnabled);
    if (outcome.kind === "missing") return notificationJson({ ok: false, code: "NOTIFICATIONS_DB_PENDING" }, 503);
    return rpcResponse(outcome, (data) => ({ revision: data.revision, changed: data.changed, pushEnabled: data.pushEnabled }));
  } catch (error) {
    console.error("[NOTIFICATION_PUSH_SCOPE_PUT_FAILED]", (error as Error)?.name);
    return notificationJson({ ok: false, code: "NOTIFICATIONS_UNAVAILABLE" }, 503);
  }
}
