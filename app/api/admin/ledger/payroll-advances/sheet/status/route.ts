import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { sheetAdvanceRecord, sheetPayrollAdvanceRpcArgs } from "@/lib/ledger/sheet-payroll-advance";
import { supabaseServer } from "@/lib/supabase/server";

// Read-only outcome of one sheet advance request, after an unknown answer.
export async function POST(request: Request) {
  const auth = await requireLedgerActor();
  if (auth.response || !auth.actor) return auth.response;
  const args = sheetPayrollAdvanceRpcArgs(await request.json().catch(() => null), auth.actor.id);
  if (typeof args === "string") return ledgerJson({ ok: false, code: args }, 400);
  const { data, error } = await supabaseServer.rpc("ledger_sheet_payroll_advance_status_v1", args);
  const result = data as { status?: string; resendable?: boolean; transactionId?: number; payrollAdjustmentId?: number } | null;
  if (error || !result?.status || (["completed", "cancelled"].includes(result.status) && !sheetAdvanceRecord(result))) {
    console.error("[LEDGER_SHEET_PAYROLL_ADVANCE_STATUS_FAILED]", { code: error?.code });
    return ledgerJson({ ok: false, code: "SHEET_ADVANCE_STATUS_UNAVAILABLE" }, 503);
  }
  if (result.status === "forbidden") return ledgerJson({ ok: false, code: "FORBIDDEN" }, 403);
  if (result.status === "completed" || result.status === "cancelled")
    return ledgerJson({ ok: true, status: result.status, transactionId: result.transactionId, payrollAdjustmentId: result.payrollAdjustmentId });
  return ledgerJson({ ok: true, status: "unconfirmed", resendable: result.resendable === true });
}
