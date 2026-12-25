import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { supabaseServer } from "@/lib/supabase/server";
import { differenceSettlementRpcArgs } from "@/lib/ledger/purchase-difference-settlement";

// Read-only: what happened to one fixed request after an unknown outcome.
export async function POST(request: Request) {
  const auth = await requireLedgerActor();
  if (auth.response || !auth.actor) return auth.response;
  const args = differenceSettlementRpcArgs(await request.json().catch(() => null), auth.actor.id);
  if (typeof args === "string") return ledgerJson({ ok: false, code: args }, 400);
  const { data, error } = await supabaseServer.rpc("ledger_purchase_difference_settlement_status_v1", args);
  const result = data as { status?: string; reason?: string; resendable?: boolean } | null;
  if (error || !result) return ledgerJson({ ok: false, code: "PAYMENT_STATUS_UNAVAILABLE" }, 503);
  if (result.status === "forbidden") return ledgerJson({ ok: false, code: "FORBIDDEN" }, 403);
  if (result.status === "completed") return ledgerJson({ ok: true, status: "completed" });
  if (result.status === "rejected") return ledgerJson({ ok: true, status: "rejected", reason: String(result.reason ?? "").toUpperCase() });
  return ledgerJson({ ok: true, status: "unconfirmed", resendable: result.resendable === true });
}
