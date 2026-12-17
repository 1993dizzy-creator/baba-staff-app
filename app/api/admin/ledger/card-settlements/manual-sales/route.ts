import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { supabaseServer } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const auth = await requireLedgerActor();
  if (auth.response || !auth.actor) return auth.response;
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || Object.keys(body).some(key => !["transactionId", "verified", "evidence", "reason"].includes(key))
      || typeof body.transactionId !== "number" || !Number.isSafeInteger(body.transactionId) || body.transactionId < 1
      || typeof body.verified !== "boolean" || typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 500
      || (body.verified && (typeof body.evidence !== "string" || body.evidence.trim().length < 3 || body.evidence.length > 200))) {
    return ledgerJson({ ok: false, code: "INVALID_BODY" }, 400);
  }
  const { data, error } = await supabaseServer.rpc("ledger_verify_manual_card_sale_v1", {
    p_transaction_id: body.transactionId, p_evidence: body.verified ? body.evidence : null,
    p_verified: body.verified, p_reason: body.reason, p_actor_user_id: auth.actor.id,
  });
  if (error) {
    if (error.code === "PGRST202" && error.message.includes("ledger_verify_manual_card_sale_v1")) {
      return ledgerJson({ ok: false, code: "CARD_FEATURE_UNAVAILABLE" }, 409);
    }
    console.error("[LEDGER_MANUAL_CARD_SALE_FAILED]", error.code);
    return ledgerJson({ ok: false, code: "MANUAL_CARD_SALE_FAILED" }, 500);
  }
  const status = data?.status;
  if (["verified", "already_verified", "withdrawn", "already_withdrawn"].includes(status)) return ledgerJson({ ok: true, result: data });
  return ledgerJson({ ok: false, code: String(status ?? "MANUAL_CARD_SALE_FAILED").toUpperCase() }, status === "forbidden" ? 403 : 409);
}
