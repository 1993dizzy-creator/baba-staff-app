import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { supabaseServer } from "@/lib/supabase/server";
import { differenceSettlementRpcArgs } from "@/lib/ledger/purchase-difference-settlement";
import { scheduleWorkNotificationSweep } from "@/lib/notifications/work";

// F-9-B: settles a prepaid purchase whose recorded payment is short by under 10,000 VND.
export async function POST(request: Request) {
  const startedAt = Date.now();
  const auth = await requireLedgerActor();
  if (auth.response || !auth.actor) return auth.response;
  const args = differenceSettlementRpcArgs(await request.json().catch(() => null), auth.actor.id);
  if (typeof args === "string") return ledgerJson({ ok: false, code: args }, 400);
  const { data, error } = await supabaseServer.rpc("ledger_settle_purchase_difference_v1", args);
  if (error) {
    // Exactly our own guard: the sheet entry is already an advance and everything was rolled back. Any other
    // unique_violation is still a failure.
    if (error.code === "23505" && error.message === "LEDGER_SHEET_SOURCE_USED") return ledgerJson({ ok: false, refused: true, code: "SHEET_SOURCE_USED" }, 409);
    console.error("[LEDGER_DIFFERENCE_SETTLEMENT_FAILED]", { code: error.code });
    // The function is not in this database yet: nothing can have been recorded.
    if (error.code === "PGRST202") return ledgerJson({ ok: false, code: "SETTLEMENT_NOT_AVAILABLE" }, 503);
    return ledgerJson({ ok: false, code: "SETTLEMENT_FAILED" }, 500);
  }
  const result = data as { status?: string; replayed?: boolean } | null, status = result?.status;
  if (!status) return ledgerJson({ ok: false, code: "SETTLEMENT_FAILED" }, 500);
  if (status !== "settled") return ledgerJson({ ok: false, refused: true, code: status.toUpperCase() }, status === "forbidden" ? 403 : 409);
  // A repeated request recorded nothing new, so there is nothing new to notify.
  if (!result.replayed) scheduleWorkNotificationSweep({ group: "payable", targets: { kind: "payable_party", ids: [args.p_party_id] }, startedAt });
  return ledgerJson({ ok: true, result: data }, 201);
}
