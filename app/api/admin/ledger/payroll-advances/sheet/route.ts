import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { sheetAdvanceRecord, sheetPayrollAdvanceRpcArgs } from "@/lib/ledger/sheet-payroll-advance";
import { supabaseServer } from "@/lib/supabase/server";

// F-9-C: records an advance found in the ledger sheet, once per sheet entry.
export async function POST(request: Request) {
  const auth = await requireLedgerActor();
  if (auth.response || !auth.actor) return auth.response;
  const args = sheetPayrollAdvanceRpcArgs(await request.json().catch(() => null), auth.actor.id);
  if (typeof args === "string") return ledgerJson({ ok: false, code: args }, 400);
  const { data, error } = await supabaseServer.rpc("ledger_record_sheet_payroll_advance_v1", args);
  if (error) {
    console.error("[LEDGER_SHEET_PAYROLL_ADVANCE_FAILED]", { code: error.code });
    // The function is not in this database yet: nothing can have been recorded.
    if (error.code === "PGRST202") return ledgerJson({ ok: false, code: "SHEET_ADVANCE_NOT_AVAILABLE" }, 503);
    return ledgerJson({ ok: false, code: "SHEET_ADVANCE_FAILED" }, 500);
  }
  const result = data as { status?: string; candidates?: unknown } | null, status = result?.status;
  if (!status) return ledgerJson({ ok: false, code: "SHEET_ADVANCE_FAILED" }, 500);
  if ((status === "created" || status === "duplicate") && !sheetAdvanceRecord(result)) return ledgerJson({ ok: false, code: "SHEET_ADVANCE_INCOMPLETE" }, 500);
  if (status === "created") return ledgerJson({ ok: true, result }, 201);
  if (status === "duplicate") return ledgerJson({ ok: true, replayed: true, result });
  return ledgerJson({ ok: false, refused: true, code: status.toUpperCase(), candidates: result.candidates }, status === "forbidden" ? 403 : 409);
}
