import { supabaseServer } from "@/lib/supabase/server";
import {
  comparePayrollAccounting, fromOtherVersion, parseLegacyPayrollAccountingRequest, parsePayrollAccountingRequest, payrollAccountingBase, payrollAccountingBases,
  samePayrollAppExpected, validPayrollAccountingRequestId,
} from "@/lib/payroll/accounting";
import { loadPayrollAccounting, loadPayrollSourceStates, resolvePayrollAccounting } from "@/lib/payroll/accounting-server";
import { validPayrollMonth } from "@/lib/payroll/monthly-run";
import { loadPayrollOverview } from "@/lib/payroll/overview-server";
import { isClosedPayrollMonth } from "@/lib/payroll/payment-period";
import { payrollPaymentSnapshotHash } from "@/lib/payroll/payment-snapshot";
import { payrollJson, requirePayrollActor } from "@/lib/payroll/server";

export const dynamic = "force-dynamic";

const failed = (code: string, status = 409, extra: Record<string, unknown> = {}) => payrollJson({ ok: false, code, ...extra }, status);

function writeFailure(error: { code?: string; message: string }) {
  if (error.code === "PGRST202") return failed("PAYROLL_ACCOUNTING_UNAVAILABLE");
  const code = error.message.split(":")[0];
  if (code === "PAYROLL_ACCOUNTING_INVALID") return failed("INVALID_ACCOUNTING_CONFIRMATION", 400);
  if (code === "PAYROLL_ACCOUNTING_REASON_REQUIRED") return failed(code, 400);
  if (code.startsWith("PAYROLL_ACCOUNTING_") || ["PAYROLL_MONTH_NOT_CLOSED", "PAYROLL_SPECIAL_SETTLEMENT_COMPLETED",
    "PAYROLL_BATCH_COMPLETED", "PAYROLL_EMPLOYEE_ALREADY_PAID", "PAYROLL_EMPLOYEE_NOT_IN_BATCH"].includes(code)) return failed(code);
  console.error("[PAYROLL_ACCOUNTING_WRITE_FAILED]", error.code);
  return failed("PAYROLL_ACCOUNTING_WRITE_FAILED", 500);
}

const storedRequest = (requestId: string) =>
  supabaseServer.from("payroll_accounting_sources").select("request_hash,confirmed_by,result").eq("request_id", requestId).maybeSingle();
const missingSources = (error: { code?: string }) => ["42P01", "PGRST205"].includes(error.code ?? "");

/** Reads whether a sent request was stored. It never saves: "not found" may also mean "still being processed". */
async function checkStored(body: Record<string, unknown>, actorId: number) {
  const input = "employees" in body ? parsePayrollAccountingRequest(body) : null;
  if (!validPayrollAccountingRequestId(body.requestId) || ("employees" in body && !input)) return failed("INVALID_ACCOUNTING_CONFIRMATION", 400);
  const { data, error } = await storedRequest(body.requestId.toLowerCase());
  if (error) {
    if (missingSources(error)) return failed("PAYROLL_ACCOUNTING_UNAVAILABLE");
    console.error("[PAYROLL_ACCOUNTING_CHECK_FAILED]", error.code);
    return failed("PAYROLL_ACCOUNTING_CHECK_FAILED", 500);
  }
  if (!data) return failed("PAYROLL_ACCOUNTING_RESULT_NOT_FOUND", 404);
  return Number(data.confirmed_by) === actorId && (!input || data.request_hash === payrollPaymentSnapshotHash(input))
    ? payrollJson({ ok: true, result: data.result }) : failed("PAYROLL_ACCOUNTING_REQUEST_CONFLICT");
}

export async function POST(request: Request) {
  const auth = await requirePayrollActor();
  if (auth.response || !auth.actor) return auth.response;
  const body = await request.json().catch(() => null);
  if (body?.checkOnly !== undefined) return body.checkOnly === true ? checkStored(body, auth.actor.id) : failed("INVALID_ACCOUNTING_CONFIRMATION", 400);
  const input = parsePayrollAccountingRequest(body);
  // A page opened before comparedApp existed may still retry a stored request; it can only read that result back.
  const sent = input ?? parseLegacyPayrollAccountingRequest(body);
  if (!sent) return failed("INVALID_ACCOUNTING_CONFIRMATION", 400);
  if (!isClosedPayrollMonth(sent.month)) return failed("PAYROLL_MONTH_NOT_CLOSED");
  const requestHash = payrollPaymentSnapshotHash(sent);
  try {
    // A retry after a lost response returns the stored result, whatever changed since.
    const prior = await storedRequest(sent.requestId);
    if (prior.error) {
      if (missingSources(prior.error)) return failed("PAYROLL_ACCOUNTING_UNAVAILABLE");
      throw prior.error;
    }
    if (prior.data) return prior.data.request_hash === requestHash && Number(prior.data.confirmed_by) === auth.actor.id
      ? payrollJson({ ok: true, result: prior.data.result }) : failed("PAYROLL_ACCOUNTING_REQUEST_CONFLICT");
    if (!input) return failed("PAYROLL_ACCOUNTING_REFRESH_REQUIRED");

    // Read before the calculation: the database compares it again when it writes.
    const sourceStates = await loadPayrollSourceStates(input.month, input.employees.map(row => row.userId));
    if (!sourceStates) return failed("PAYROLL_ACCOUNTING_UNAVAILABLE");
    const overview = await loadPayrollOverview(input.month);
    // Read last, so a confirmation stored during the calculation is still seen.
    const accounting = await loadPayrollAccounting(input.month);
    if (accounting.state !== "available") return failed("PAYROLL_ACCOUNTING_UNAVAILABLE");
    const employees = new Map(overview.employees.map(employee => [employee.userId, employee]));
    const views = new Map(overview.employees.map(employee =>
      [employee.userId, resolvePayrollAccounting(employee, overview.rawByUser.get(employee.userId), accounting)]));
    const source = { id: input.sourceId, version: input.sourceVersion, fingerprint: input.sourceFingerprint };
    const bases = payrollAccountingBases(overview.employees.map(employee => ({ ...employee, accounting: views.get(employee.userId) })), source,
      new Map(input.employees.map(row => [row.userId, payrollAccountingBase(row.userId, views.get(row.userId))])));
    const rows = [];
    for (const { sourceHash, comparedApp, ...row } of input.employees) {
      const employee = employees.get(row.userId);
      const raw = overview.rawByUser.get(row.userId);
      // Attendance, contract, level and extra-work problems are settled before accounting.
      if (!employee || !raw || employee.calculationStatus !== "calculable" || employee.blockingCount > 0) {
        return failed("PAYROLL_ACCOUNTING_CALCULATION_REQUIRED", 409, { userId: row.userId });
      }
      const view = views.get(row.userId);
      if (!view?.app || view.sourceHash !== sourceHash) return failed("PAYROLL_ACCOUNTING_SOURCE_CHANGED", 409, { userId: row.userId });
      // The source hash leaves insurance and TNCN settings out, so the compared amounts are checked on their own.
      if (!samePayrollAppExpected(comparedApp, view.app)) return failed("PAYROLL_ACCOUNTING_COMPARISON_CHANGED", 409, { userId: row.userId });
      if (comparePayrollAccounting(view.app, row).requiresReason && !row.differenceReason) {
        return failed("PAYROLL_ACCOUNTING_REASON_REQUIRED", 400, { userId: row.userId });
      }
      // The APP side of the record always comes from this calculation, never from the client.
      rows.push({ ...row, appSourceHash: sourceHash, sourceState: sourceStates[row.userId], app: view.app });
    }
    // A request that arrives late must not replace, or send back, a confirmation its sender never saw.
    if (JSON.stringify(bases) !== JSON.stringify(input.confirmationBases)) return failed("PAYROLL_ACCOUNTING_CONFIRMATION_CHANGED");
    // Confirmed people who left this month's list cannot be shown to the sender, so their state is read here.
    const unlisted = [...accounting.byUser].filter(([id, confirmation]) => !views.has(id)
      && accounting.versions.get(id)?.endsWith(":active") && fromOtherVersion(confirmation, source)).map(([id]) => `${id}:${accounting.versions.get(id)}`);
    const { data, error } = await supabaseServer.rpc("payroll_confirm_accounting_v1", {
      p_request_id: input.requestId, p_request_hash: requestHash, p_month: `${input.month}-01`,
      p_source: { sourceId: input.sourceId, sourceVersion: input.sourceVersion, sourceFingerprint: input.sourceFingerprint,
        directorInsuranceAmount: input.directorInsuranceAmount },
      p_rows: rows, p_actor_user_id: auth.actor.id,
      // The database compares these again under the month lock. A database without that check has no such argument and refuses.
      p_confirmation_bases: [...bases, ...unlisted],
    });
    return error ? writeFailure(error) : payrollJson({ ok: true, result: data });
  } catch (error) {
    console.error("[PAYROLL_ACCOUNTING_CONFIRM_FAILED]", (error as { code?: string } | null)?.code);
    return failed("PAYROLL_ACCOUNTING_WRITE_FAILED", 500);
  }
}

export async function DELETE(request: Request) {
  const auth = await requirePayrollActor();
  if (auth.response || !auth.actor) return auth.response;
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  const month = validPayrollMonth(typeof body?.month === "string" ? body.month : null);
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  const id = body?.confirmationId;
  if (!month || typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || !reason || reason.length > 500) {
    return failed("INVALID_ACCOUNTING_CONFIRMATION", 400);
  }
  const { data, error } = await supabaseServer.rpc("payroll_revoke_accounting_v1", {
    p_month: `${month}-01`, p_confirmation_id: id, p_reason: reason, p_actor_user_id: auth.actor.id,
  });
  return error ? writeFailure(error) : payrollJson({ ok: true, result: data });
}
