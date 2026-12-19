import "server-only";
import { after } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import { dispatchPushDeliveries } from "./push/server.ts";

export const RESERVE_NOTIFICATION_TYPE = "ledger.reserve_allocation_pending";

export type ReserveWorkSweep =
  | { status: "unavailable" }
  | { status: "ok"; checked: number; created: number; resolved: number; busy: number; pushed: number };

const isId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * One bounded pass: at most 20 allocations (new work + stale open notifications), one RPC each,
 * sequential, inside the deadline. Runs only on the existing reserve paths (03:17 cron, manual
 * generation). A DB without the 08-C migration answers "unavailable" and nothing else happens.
 */
export async function sweepReserveWork({ deadlineMs }: { deadlineMs: number }): Promise<ReserveWorkSweep> {
  const deadline = Date.now() + deadlineMs;
  const { data, error } = await supabaseServer.rpc("ledger_reserve_work_candidates_v1", { p_limit: 20 })
    .abortSignal(AbortSignal.timeout(Math.min(deadlineMs, 1500)));
  if (error || !Array.isArray(data?.items)) {
    if (error) console.warn("[RESERVE_NOTIFICATION_CANDIDATES]", { code: error.code });
    return { status: "unavailable" };
  }
  const summary = { status: "ok" as const, checked: 0, created: 0, resolved: 0, busy: 0, pushed: 0 };
  const created: number[] = [];
  for (const id of (data.items as unknown[]).filter(isId).slice(0, 20)) {
    const remaining = deadline - Date.now();
    if (remaining < 250) break;
    try {
      const { data: result, error: syncError } = await supabaseServer.rpc("ledger_reserve_work_sync_v1", {
        p_allocation_id: id,
      }).abortSignal(AbortSignal.timeout(Math.min(remaining, 1000)));
      summary.checked += 1;
      if (syncError) { console.warn("[RESERVE_NOTIFICATION_SYNC]", { code: syncError.code }); continue; }
      if (result?.status === "created" && isId(result.id)) { summary.created += 1; created.push(result.id); }
      else if (result?.status === "resolved") summary.resolved += 1;
      else if (result?.status === "busy") summary.busy += 1;
    } catch (caught) {
      console.warn("[RESERVE_NOTIFICATION_SYNC]", { name: (caught as Error)?.name });
    }
  }
  // Push only for occurrences created in this pass; the common recovery path retries the rest.
  for (const notificationId of created) {
    if (deadline - Date.now() < 1500) break;
    try {
      await dispatchPushDeliveries({ notificationId, singleRound: true });
      summary.pushed += 1;
    } catch (caught) {
      console.warn("[RESERVE_NOTIFICATION_PUSH]", { name: (caught as Error)?.name });
    }
  }
  return summary;
}

/** After a manual generation: never delays or fails the ledger response. */
export function scheduleReserveWorkSweep() {
  try {
    after(async () => {
      try { await sweepReserveWork({ deadlineMs: 4000 }); } catch (caught) {
        console.warn("[RESERVE_NOTIFICATION_AFTER]", { name: (caught as Error)?.name });
      }
    });
  } catch { /* the next 03:17 cron sweep picks it up */ }
}
