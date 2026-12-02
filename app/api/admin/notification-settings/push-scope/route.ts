import { notificationJson, notificationRpc, requireNotificationActor, rpcResponse } from "@/lib/notifications/server";
import { isNotificationPushScopeCode } from "@/lib/notifications/types";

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
    const outcome = await notificationRpc.pushScopeUpdate(auth.actor.id, body.scope, body.expectedRevision as number, body.pushEnabled);
    if (outcome.kind === "missing") return notificationJson({ ok: false, code: "NOTIFICATIONS_DB_PENDING" }, 503);
    return rpcResponse(outcome, (data) => ({ revision: data.revision, changed: data.changed, pushEnabled: data.pushEnabled }));
  } catch (error) {
    console.error("[NOTIFICATION_PUSH_SCOPE_PUT_FAILED]", (error as Error)?.name);
    return notificationJson({ ok: false, code: "NOTIFICATIONS_UNAVAILABLE" }, 503);
  }
}
