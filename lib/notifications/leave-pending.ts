import "server-only";
import { after } from "next/server";
import { isLeaveVersion } from "@/lib/attendance/leave-state";
import { supabaseServer } from "@/lib/supabase/server";
import { dispatchPushDeliveries } from "./push/server.ts";

export const LEAVE_NOTIFICATION_TYPE = "attendance.leave_request_pending";

type Occurrence = { id: number; version: string };

async function syncOccurrence({ id, version }: Occurrence, timeoutMs: number) {
  const { data, error } = await supabaseServer.rpc("attendance_sync_leave_notification_v1", {
    p_record_id: id, p_version: version,
  }).abortSignal(AbortSignal.timeout(timeoutMs));
  if (error) {
    console.warn("[LEAVE_NOTIFICATION_SYNC]", { code: error.code });
    return null;
  }
  return data?.status === "created" && Number.isSafeInteger(data.id) ? data.id as number : null;
}

export function scheduleLeaveNotification(id: unknown, version: unknown) {
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || !isLeaveVersion(version)) return;
  try {
    after(async () => {
      try {
        const notificationId = await syncOccurrence({ id, version }, 2500);
        if (notificationId !== null) await dispatchPushDeliveries({ notificationId });
      } catch (error) {
        console.warn("[LEAVE_NOTIFICATION_AFTER]", { name: (error as Error)?.name });
      }
    });
  } catch { /* bounded recovery on a subsequent authorized summary view */ }
}

export function scheduleLeaveNotificationRecovery() {
  try {
    after(async () => {
      const deadline = Date.now() + 3000;
      try {
        const { data, error } = await supabaseServer.rpc("attendance_leave_notification_candidates_v1")
          .abortSignal(AbortSignal.timeout(900));
        if (error || !Array.isArray(data?.items)) return;
        const events: number[] = [];
        for (const { id, version } of data.items.slice(0, 4)) {
          const remaining = deadline - Date.now();
          if (remaining < 250) break;
          if (!Number.isSafeInteger(id) || id < 1 || !isLeaveVersion(version)) continue;
          const event = await syncOccurrence({ id, version }, Math.min(remaining, 700));
          if (event !== null) events.push(event);
        }
        // The ordinary recovery path handles any remaining deliveries. Never nest after().
        if (events.length > 0) await dispatchPushDeliveries({ notificationId: events[0] });
      } catch (error) {
        console.warn("[LEAVE_NOTIFICATION_RECOVERY]", { name: (error as Error)?.name });
      }
    });
  } catch { /* another authorized view can retry */ }
}
