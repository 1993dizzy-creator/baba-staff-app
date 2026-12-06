import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { scheduleInventoryProjectionNotifications } from "@/lib/notifications/inventory-projection";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await requireLedgerActor();
  if (auth.response) return auth.response;
  const month = new URL(request.url).searchParams.get("month") ?? "";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month.startsWith("0000")) {
    return ledgerJson({ ok: false, code: "INVALID_MONTH" }, 400);
  }
  try {
    const { data, error } = await supabaseServer.rpc("ledger_inventory_work_summary_v1", {
      p_month: month + "-01",
    }).abortSignal(AbortSignal.timeout(2500));
    if (error || data?.complete !== true || !Number.isSafeInteger(data.total)) {
      return ledgerJson({ ok: false, code: "INVENTORY_WORK_UNAVAILABLE" }, 503);
    }
    scheduleInventoryProjectionNotifications();
    return ledgerJson({ ok: true, month, summary: data });
  } catch {
    return ledgerJson({ ok: false, code: "INVENTORY_WORK_UNAVAILABLE" }, 503);
  }
}
