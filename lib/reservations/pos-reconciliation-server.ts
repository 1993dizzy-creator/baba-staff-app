import "server-only";
import { after } from "next/server";
import { openOrdersScope } from "@/lib/pos/cukcuk/open-orders-scope";
import { normalizeSyncResponse, type JsonObject } from "@/lib/pos/cukcuk/sales-sync-cron-shared";
import { supabaseServer } from "@/lib/supabase/server";

export function reservationPosEnabled() {
  return process.env.RESERVATION_POS_AUTO_ENABLED?.trim() === "true";
}

function schedule(orderRun: string | null, salesRun: number | null) {
  try {
    const scope = openOrdersScope();
    after(async () => {
      try {
        const { error } = await supabaseServer.rpc("reservation_pos_reconcile_v1", {
          p_scope: scope, p_order_run: orderRun, p_sales_run: salesRun,
        }).abortSignal(AbortSignal.timeout(6000));
        if (error) console.error("[RESERVATION_POS_RECONCILE_FAILED]");
      } catch {
        console.error("[RESERVATION_POS_RECONCILE_FAILED]");
      }
    });
  } catch {
    console.error("[RESERVATION_POS_RECONCILE_SCHEDULE_FAILED]");
  }
}

export function scheduleReservationArrival(runId: string) {
  if (reservationPosEnabled()) schedule(runId, null);
}

export function scheduleReservationReceipts(response: Response, json: JsonObject | null, elapsedMs: number) {
  if (!reservationPosEnabled() || !response.ok) return;
  const sync = normalizeSyncResponse(json, elapsedMs);
  if (!sync.ok) return;
  const runId = sync.skipped ? (sync.reason === "recent_success" ? sync.lastSyncRunId : null) : sync.syncRunId;
  if (runId && Number.isSafeInteger(runId) && runId > 0) schedule(null, runId);
}
