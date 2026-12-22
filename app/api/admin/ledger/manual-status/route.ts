import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await requireLedgerActor();
  if (auth.response) return auth.response;
  const sourceKey = new URL(request.url).searchParams.get("sourceKey");
  if (!sourceKey || sourceKey.length > 240 || sourceKey !== sourceKey.trim())
    return ledgerJson({ ok: false, code: "INVALID_SOURCE_KEY" }, 400);

  try {
    // Include cancelled vouchers. Their key cannot be treated as unused.
    const { data: transaction, error } = await supabaseServer.from("ledger_transactions")
      .select("id,type,source_key,occurred_at,business_date,recognition_month,category_id,party_id,amount,status,memo,correction_of_id,economic_effect_sign,movements:ledger_movements(id,fund_account_id,amount)")
      .eq("source_type", "manual").eq("source_key", sourceKey).maybeSingle();
    if (error) throw error;
    if (!transaction) return ledgerJson({ ok: true, transaction: null });
    const months = [...new Set([transaction.business_date.slice(0, 7) + "-01", transaction.recognition_month].filter(Boolean))];
    const [audit, closures, corrections] = await Promise.all([
      supabaseServer.from("ledger_audit_logs").select("id,reason,actor_user_id,created_at")
        .eq("entity_type", "transaction").eq("entity_id", transaction.id).eq("action", "created").maybeSingle(),
      supabaseServer.from("ledger_month_closures").select("month").eq("status", "closed").in("month", months),
      supabaseServer.from("ledger_transactions").select("id").eq("correction_of_id", transaction.id).eq("status", "confirmed").limit(1),
    ]);
    if (audit.error || closures.error || corrections.error) throw audit.error ?? closures.error ?? corrections.error;
    return ledgerJson({ ok: true, transaction, audit: audit.data, closedMonths: closures.data.map(row => row.month),
      hasCorrection: corrections.data.length > 0 });
  } catch (error) {
    console.error("[LEDGER_MANUAL_STATUS_FAILED]", error);
    return ledgerJson({ ok: false, code: "MANUAL_STATUS_UNAVAILABLE" }, 500);
  }
}
