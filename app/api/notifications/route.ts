import { canReactivateBarKeeping } from "@/lib/bar/permissions";
import { notificationJson, notificationRpc, requireNotificationActor, rpcResponse, withKeepingCustomers } from "@/lib/notifications/server";
import { readCurrentValues, readPaidTimes } from "@/lib/notifications/current-values";
import { isNotificationFilter } from "@/lib/notifications/types";

export const dynamic = "force-dynamic";

// GET /api/notifications?filter=all|unread|open|resolved&before=<id>  (30 per page, newest first)
// related: the other ledger reviews of the business days on the page (UI-REFINE-01-A); absent before 20270101162014.
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const filter = url.searchParams.get("filter") ?? "all";
    const beforeRaw = url.searchParams.get("before");
    if (!isNotificationFilter(filter) || (beforeRaw !== null && !/^[1-9]\d{0,15}$/.test(beforeRaw))) {
      return notificationJson({ ok: false, code: "INVALID_INPUT" }, 400);
    }
    const auth = await requireNotificationActor();
    if (auth.response) return auth.response;
    const outcome = await notificationRpc.list(auth.actor.id, filter, beforeRaw === null ? null : Number(beforeRaw));
    if (outcome.kind === "ok" && outcome.data.status === "ok") {
      const [items, current, paid] = await Promise.all([
        canReactivateBarKeeping({ ...auth.actor, is_active: true }) ? withKeepingCustomers(outcome.data.items) : outcome.data.items,
        readCurrentValues(outcome.data.items),
        readPaidTimes(outcome.data.items),
      ]);
      outcome.data.items = current.size || paid.size ? (items as { id: number }[]).map((item) => ({ ...item,
        ...(current.has(item.id) ? { current: current.get(item.id) } : null), ...(paid.has(item.id) ? { paidAt: paid.get(item.id) } : null) })) : items;
    }
    return rpcResponse(outcome, (data) => ({ items: data.items, hasMore: data.hasMore === true, nextBeforeId: data.nextBeforeId ?? null,
      ...(Array.isArray(data.related) ? { related: data.related, relatedComplete: data.relatedComplete === true } : null) }));
  } catch (error) {
    console.error("[NOTIFICATION_LIST_FAILED]", (error as Error)?.name);
    return notificationJson({ ok: false, code: "NOTIFICATIONS_UNAVAILABLE" }, 503);
  }
}
