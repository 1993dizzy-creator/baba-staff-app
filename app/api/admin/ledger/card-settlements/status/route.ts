import { payablePaymentOccurredAt } from "@/lib/common/business-time";
import { CARD_DEPOSIT_DETAIL_SELECT } from "@/lib/ledger/card-deposit-verification";
import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await requireLedgerActor();
  if (auth.response) return auth.response;
  const query = new URL(request.url).searchParams;
  const depositAt = query.get("depositAt") ?? "", amount = Number(query.get("amount"));
  if (depositAt !== payablePaymentOccurredAt(depositAt.slice(0, 10), depositAt.slice(11, 19))
    || !Number.isSafeInteger(amount) || amount <= 0)
    return ledgerJson({ ok: false, code: "INVALID_DEPOSIT_KEY" }, 400);
  try {
    const account = await supabaseServer.from("ledger_fund_accounts").select("id")
      .eq("code", "baba_corporate_bank").maybeSingle();
    if (account.error) throw account.error;
    if (!account.data) return ledgerJson({ ok: false, code: "CORPORATE_BANK_ACCOUNT_MISSING" }, 409);
    const { data, error } = await supabaseServer.from("ledger_card_reconciliations").select(CARD_DEPOSIT_DETAIL_SELECT)
      .eq("destination_fund_account_id", account.data.id).eq("deposit_amount", amount)
      .eq("deposit.occurred_at", depositAt).limit(2);
    if (error) throw error;
    if (data.length !== 1) return ledgerJson({ ok: true, status: data.length === 0 ? "absent" : "ambiguous" });
    const reconciliation = data[0];
    const audit = await supabaseServer.from("ledger_audit_logs").select("id,actor_user_id,created_at")
      .eq("entity_type", "card_reconciliation").eq("entity_id", reconciliation.id)
      .eq("action", "card_deposit_auto_allocated").maybeSingle();
    if (audit.error) throw audit.error;
    return ledgerJson({ ok: true, status: "found", reconciliation: { ...reconciliation, audit: audit.data } });
  } catch (error) {
    console.error("[LEDGER_CARD_DEPOSIT_STATUS_FAILED]", error);
    return ledgerJson({ ok: false, code: "CARD_DEPOSIT_STATUS_UNAVAILABLE" }, 500);
  }
}
