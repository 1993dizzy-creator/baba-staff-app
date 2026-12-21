import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { supabaseServer } from "@/lib/supabase/server";

const fields = new Set(["requestId", "partyId", "fundAccountId", "occurredAt", "amount", "allocations", "memo"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A separate read-only endpoint keeps the original payment body out of URLs.
export async function POST(request: Request) {
  try {
    const auth = await requireLedgerActor();
    if (auth.response || !auth.actor) return auth.response;
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Object.keys(body).some(key => !fields.has(key))
      || typeof body.requestId !== "string" || !uuid.test(body.requestId)
      || !Number.isSafeInteger(body.partyId) || !Number.isSafeInteger(body.fundAccountId)
      || typeof body.occurredAt !== "string" || typeof body.amount !== "number" || !Number.isFinite(body.amount)
      || !Array.isArray(body.allocations) || (body.memo !== null && typeof body.memo !== "string")) {
      return ledgerJson({ ok: false, code: "INVALID_BODY" }, 400);
    }
    const { data, error } = await supabaseServer.rpc("ledger_payable_payment_request_status_v1", {
      p_request_id: body.requestId,
      p_party_id: body.partyId,
      p_fund_account_id: body.fundAccountId,
      p_occurred_at: body.occurredAt,
      p_amount: body.amount,
      p_allocations: body.allocations,
      p_memo: body.memo,
      p_actor_user_id: auth.actor.id,
    });
    if (error) return ledgerJson({ ok: false, code: "PAYMENT_STATUS_UNAVAILABLE" }, 503);
    if (data?.status === "forbidden") return ledgerJson({ ok: false, code: "FORBIDDEN" }, 403);
    if (data?.status === "completed" && typeof data.paymentTransactionId === "string"
      && /^[1-9]\d*$/.test(data.paymentTransactionId)) {
      return ledgerJson({ ok: true, status: "completed", paymentTransactionId: data.paymentTransactionId });
    }
    return ledgerJson({ ok: true, status: data?.status === "rejected" ? "rejected" : "unconfirmed" });
  } catch {
    return ledgerJson({ ok: false, code: "PAYMENT_STATUS_UNAVAILABLE" }, 503);
  }
}
