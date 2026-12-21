import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { scheduleInventoryProjectionNotifications } from "@/lib/notifications/inventory-projection";
import { supabaseServer } from "@/lib/supabase/server";
import { scheduleWorkNotificationSweep } from "@/lib/notifications/work";

export const dynamic = "force-dynamic";

const diagnosticRpcCodes = new Set(["42501", "57014", "PGRST003", "PGRST202"]);

export async function GET(request: Request) {
  const auth = await requireLedgerActor();
  if (auth.response) return auth.response;
  const month = new URL(request.url).searchParams.get("month") ?? "";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month.startsWith("0000")) {
    return ledgerJson({ ok: false, code: "INVALID_MONTH" }, 400);
  }
  const startedAt = performance.now();
  let timeout: AbortSignal | undefined;
  let rpcMs: number | undefined;
  function unavailable(reason: "timeout" | "rpc_error" | "incomplete_response" | "exception", rpcCode?: string) {
    console.error("[LEDGER_INVENTORY_WORK_READ_FAILED]", JSON.stringify({
      reason,
      rpcMs: rpcMs ?? Math.round(performance.now() - startedAt),
      ...(rpcCode && diagnosticRpcCodes.has(rpcCode) ? { rpcCode } : {}),
    }));
    return ledgerJson({ ok: false, code: "INVENTORY_WORK_UNAVAILABLE" }, 503);
  }

  try {
    timeout = AbortSignal.timeout(2500);
    const { data, error } = await supabaseServer.rpc("ledger_inventory_work_summary_v1", {
      p_month: month + "-01",
    }).abortSignal(timeout);
    rpcMs = Math.round(performance.now() - startedAt);
    if (error) return unavailable(timeout.aborted ? "timeout" : "rpc_error", error.code);
    if (data?.complete !== true || !Number.isSafeInteger(data.total)) return unavailable("incomplete_response");
    scheduleInventoryProjectionNotifications();
    // 09-EXPANSION: same view-time recovery for the purchase / payment work notifications.
    scheduleWorkNotificationSweep();
    return ledgerJson({ ok: true, month, summary: data });
  } catch {
    return unavailable(rpcMs === undefined && timeout?.aborted ? "timeout" : "exception");
  }
}
