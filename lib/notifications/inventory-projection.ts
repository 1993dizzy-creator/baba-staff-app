import "server-only";
import { after } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import { dispatchPushDeliveries } from "./push/server.ts";

let nextRecoveryAt = 0;
let afterRoot = 0;
let afterEvent = 0;

export function scheduleCommittedProjectionResult(source: unknown, result: { status?: string; code?: string } | null | undefined) {
  if (typeof source === "number" && result?.status === "failed" && /^[0-9A-Z]{5}$/.test(result.code ?? "")) {
    scheduleInventoryProjectionNotifications(source);
  }
}

export function scheduleInventoryProjectionNotifications(source?: number) {
  if (source === undefined && Date.now() < nextRecoveryAt) return;
  if (source !== undefined && (!Number.isSafeInteger(source) || source <= 0)) return;
  try {
    after(async () => {
      const started = Date.now();
      if (source === undefined && started < nextRecoveryAt) return;
      if (source === undefined) nextRecoveryAt = started + 5000;
      try {
        const { data, error } = await supabaseServer.rpc("ledger_inventory_work_candidates_v1", {
          p_after_root: source === undefined ? afterRoot : 0,
          p_after_event: source === undefined ? afterEvent : 0,
          p_source: source ?? null,
        }).abortSignal(AbortSignal.timeout(650));
        if (error || !Array.isArray(data?.items)) return;
        if (source === undefined) {
          afterRoot = Number.isSafeInteger(data.afterRoot) ? data.afterRoot : 0;
          afterEvent = Number.isSafeInteger(data.afterEvent) ? data.afterEvent : 0;
        }
        const notifications = new Set<number>();
        for (const item of data.items.slice(0, 4)) {
          const remaining = started + 2800 - Date.now();
          if (remaining < 200) break;
          if (!Number.isSafeInteger(item.source_id) || item.source_id < 1 || typeof item.generation !== "string") continue;
          try {
            const result = await supabaseServer.rpc("ledger_inventory_work_sync_v1", {
              p_root: item.source_id, p_generation: item.generation, p_notification: item.event_id,
            }).abortSignal(AbortSignal.timeout(Math.min(remaining, 500)));
            if (!result.error && result.data?.status === "created" && Number.isSafeInteger(result.data.id)) {
              notifications.add(result.data.id);
            }
          } catch { /* a later authorized read can try this generation again */ }
        }
        // Recovery produces at most two new events. Give each a dedicated first
        // round within the existing per-dispatch deadline; normal recovery drains the rest.
        await Promise.allSettled([...notifications].map(notificationId =>
          dispatchPushDeliveries({ notificationId, singleRound: notifications.size > 1 })));
      } catch { /* business response already finished */ }
    });
  } catch { /* request context unavailable; keep the persisted generation for recovery */ }
}
