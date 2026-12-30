import { notificationJson, notificationRpc, requireNotificationActor, rpcResponse } from "@/lib/notifications/server";
import { canReactivateBarKeeping } from "@/lib/bar/permissions";
import { isManualCheckType, isNotificationId, KEEPING_NOTIFICATION_TYPE } from "@/lib/notifications/types";

export const dynamic = "force-dynamic";

// POST { id, typeCode, version } (10E-UI): an owner/master confirms one ledger review or POS shortage notification,
// and also the leader of BAR one keeping notification (KEEPING-01).
// The DB checks again, under the row lock, the type, the recipient, the current permission and that the event is still
// the one shown (version). It records a confirmation only: never a resolution, a ledger change or a stock deduction.
export async function POST(request: Request) {
  try {
    if (Number(request.headers.get("content-length")) > 1024) return notificationJson({ ok: false, code: "INVALID_INPUT" }, 400);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 3 || !isNotificationId(body.id)
      || typeof body.typeCode !== "string" || typeof body.version !== "string" || !/^[0-9a-f]{32}$/.test(body.version)) {
      return notificationJson({ ok: false, code: "INVALID_INPUT" }, 400);
    }
    const auth = await requireNotificationActor({ policyAdmin: body.typeCode !== KEEPING_NOTIFICATION_TYPE });
    if (auth.response) return auth.response;
    if (body.typeCode === KEEPING_NOTIFICATION_TYPE && !canReactivateBarKeeping({ ...auth.actor, is_active: true })) {
      return notificationJson({ ok: false, code: "FORBIDDEN" }, 403);
    }
    if (!isManualCheckType(body.typeCode)) return notificationJson({ ok: false, code: "UNSUPPORTED_TYPE" }, 400);
    return rpcResponse(await notificationRpc.manualCheck(auth.actor.id, body.id, body.typeCode, body.version),
      (data) => ({ already: data.already === true, check: data.check ?? null }));
  } catch (error) {
    console.error("[NOTIFICATION_CHECK_FAILED]", (error as Error)?.name);
    return notificationJson({ ok: false, code: "NOTIFICATIONS_UNAVAILABLE" }, 503);
  }
}
