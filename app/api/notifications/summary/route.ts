import { notificationJson, notificationRpc, requireNotificationActor, rpcResponse } from "@/lib/notifications/server";
import { schedulePushRecovery } from "@/lib/notifications/push/server";

export const dynamic = "force-dynamic";

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// Bell badge. unreadCount keeps its meaning (read state, capped at 100); 09-STATUS adds openCount = the
// actor's visible UNRESOLVED notifications (same RPC call, capped at 100) only when the DB returns it.
// Without the 09-STATUS migration there is no openCount and the app shows no number (never unreadCount).
// available=false while the DB is not installed.
export async function GET() {
  try {
    const auth = await requireNotificationActor();
    if (auth.response) return auth.response;
    const outcome = await notificationRpc.unreadCount(auth.actor.id);
    // 01-B limited push recovery (throttled, after the response; no-op while push is off).
    try { schedulePushRecovery(); } catch { /* never affects the count */ }
    return rpcResponse(outcome, (data) => ({
      unreadCount: data.unreadCount, capped: data.capped === true,
      ...(isCount(data.openCount) ? { openCount: data.openCount, openCapped: data.openCapped === true } : {}),
    }));
  } catch (error) {
    console.error("[NOTIFICATION_SUMMARY_FAILED]", (error as Error)?.name);
    return notificationJson({ ok: false, code: "NOTIFICATIONS_UNAVAILABLE" }, 503);
  }
}
