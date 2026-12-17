import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { supabaseServer } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const auth = await requireLedgerActor();
  if (auth.response || !auth.actor) return auth.response;
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || Object.keys(body).some(key => !["depositAt", "amount", "memo", "reason", "previewToken"].includes(key))
      || typeof body.depositAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+07:00$/.test(body.depositAt)
      || !Number.isFinite(Date.parse(body.depositAt)) || typeof body.amount !== "number"
      || !Number.isSafeInteger(Math.round(body.amount * 1000)) || body.amount <= 0
      || Math.round(body.amount * 1000) / 1000 !== body.amount
      || typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 500
      || (body.memo !== undefined && typeof body.memo !== "string")
      || (body.previewToken !== undefined && (typeof body.previewToken !== "string" || !/^[0-9a-f]{64}$/.test(body.previewToken)))) {
    return ledgerJson({ ok: false, code: "INVALID_BODY" }, 400);
  }
  const { data, error } = await supabaseServer.rpc("ledger_replay_card_deposit_fifo_v1", {
    p_deposit_at: body.depositAt, p_amount: body.amount, p_memo: body.memo || null,
    p_reason: body.reason, p_preview_token: body.previewToken ?? null, p_actor_user_id: auth.actor.id,
  });
  if (error) {
    if (error.code === "PGRST202" && error.message.includes("ledger_replay_card_deposit_fifo_v1")) {
      return ledgerJson({ ok: false, code: "CARD_FEATURE_UNAVAILABLE" }, 409);
    }
    console.error("[LEDGER_CARD_FIFO_REPLAY_FAILED]", error);
    return ledgerJson({ ok: false, code: "CARD_FIFO_REPLAY_FAILED" }, 500);
  }
  const status = data?.status;
  if (status === "preview" || status === "created" || status === "already_applied") {
    return ledgerJson({ ok: true, result: data }, status === "created" ? 201 : 200);
  }
  return ledgerJson({ ok: false, code: String(status ?? "CARD_FIFO_REPLAY_FAILED").toUpperCase(), result: data }, status === "forbidden" ? 403 : 409);
}
