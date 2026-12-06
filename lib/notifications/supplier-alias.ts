import "server-only";
import { after } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";

let nextSweepAt = 0;
let afterAlias = 0;
let afterEvent = 0;

export function scheduleSupplierAliasNotifications(alias?: number) {
  if (alias !== undefined && (!Number.isSafeInteger(alias) || alias < 1)) return;
  if (alias === undefined && Date.now() < nextSweepAt) return;
  try {
    after(async () => {
      const start = Date.now();
      if (alias === undefined && start < nextSweepAt) return;
      if (alias === undefined) nextSweepAt = start + 5000;
      try {
        const discovery = await supabaseServer.rpc("supplier_alias_notification_candidates_v1", {
          p_after_alias: alias === undefined ? afterAlias : 0,
          p_after_event: alias === undefined ? afterEvent : 0,
          p_alias: alias ?? null,
        }).abortSignal(AbortSignal.timeout(650));
        if (discovery.error || !Array.isArray(discovery.data?.items)) return;
        if (alias === undefined) {
          afterAlias = Number.isSafeInteger(discovery.data.afterAlias) ? discovery.data.afterAlias : 0;
          afterEvent = Number.isSafeInteger(discovery.data.afterEvent) ? discovery.data.afterEvent : 0;
        }
        for (const item of discovery.data.items.slice(0, 4)) {
          const remaining = start + 2800 - Date.now();
          if (remaining < 200) break;
          if (!Number.isSafeInteger(item.alias_id) || !Number.isSafeInteger(item.generation)) continue;
          try {
            await supabaseServer.rpc("supplier_alias_notification_sync_v1", {
              p_alias: item.alias_id, p_generation: item.generation, p_event: item.event_id,
            }).abortSignal(AbortSignal.timeout(Math.min(remaining, 500)));
          } catch { /* later eligible work stays available for bounded recovery */ }
        }
      } catch { /* no change to the existing business response */ }
    });
  } catch { /* outside a request, the partners page can recover committed work */ }
}
