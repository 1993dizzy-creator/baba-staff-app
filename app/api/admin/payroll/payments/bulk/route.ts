import { supabaseServer } from "@/lib/supabase/server";
import { loadPayrollAccounting, loadPayrollSourceStates, resolvePayrollAccounting, withPayrollSourceState } from "@/lib/payroll/accounting-server";
import { confirmedPayrollAccounting } from "@/lib/payroll/accounting";
import { parseBulkPaymentRequest, validBulkPaymentId } from "@/lib/payroll/bulk-payment";
import { loadPayrollOverview } from "@/lib/payroll/overview-server";
import { isClosedPayrollMonth } from "@/lib/payroll/payment-period";
import { assessPaymentTarget, validPaymentTargetIds } from "@/lib/payroll/payment-preflight";
import { buildEmployeePaymentSnapshot, payrollPaymentSnapshotHash } from "@/lib/payroll/payment-snapshot";
import { payrollJson, requirePayrollActor } from "@/lib/payroll/server";

export const dynamic = "force-dynamic";

const receipts = "payroll_bulk_payment_requests";
function missingReceipts(error: { code?: string; message: string }) {
  return ["42P01", "PGRST205"].includes(error.code ?? "") && error.message.includes(receipts);
}
function failed(code: string, status = 409) {
  return payrollJson({ ok: false, code }, status);
}

export async function GET(request: Request) {
  const auth = await requirePayrollActor();
  if (auth.response || !auth.actor) return auth.response;
  const id = new URL(request.url).searchParams.get("requestId");
  if (id !== null && !validBulkPaymentId(id)) return failed("INVALID_PAYMENT", 400);
  const { data, error } = id === null
    ? await supabaseServer.from(receipts).select("request_id").limit(1)
    : await supabaseServer.from(receipts).select("result").eq("request_id", id).eq("actor_id", auth.actor.id).maybeSingle();
  if (error) {
    if (missingReceipts(error) && id === null) return payrollJson({ ok: true, available: false });
    return failed(missingReceipts(error) ? "PAYROLL_BULK_UNAVAILABLE" : "PAYROLL_BULK_READ_FAILED", missingReceipts(error) ? 409 : 500);
  }
  if (id === null) return payrollJson({ ok: true, available: true });
  const receipt = data as { result: unknown } | null;
  return receipt ? payrollJson({ ok: true, result: receipt.result }) : failed("PAYROLL_BULK_RESULT_NOT_FOUND", 404);
}

export async function POST(request: Request) {
  const auth = await requirePayrollActor();
  if (auth.response || !auth.actor) return auth.response;
  const input = parseBulkPaymentRequest(await request.json().catch(() => null));
  if (!input) return failed("INVALID_PAYMENT", 400);
  const requestHash = payrollPaymentSnapshotHash(input);
  const month = `${input.month}-01`;
  try {
    const prior = await supabaseServer.from(receipts).select("actor_id,request_hash,result").eq("request_id", input.requestId).maybeSingle();
    if (prior.error) {
      if (missingReceipts(prior.error)) return failed("PAYROLL_BULK_UNAVAILABLE");
      throw prior.error;
    }
    if (prior.data) {
      return prior.data.request_hash === requestHash && Number(prior.data.actor_id) === auth.actor.id
        ? payrollJson({ ok: true, result: prior.data.result })
        : failed("PAYROLL_BULK_REQUEST_CONFLICT");
    }
    if (!isClosedPayrollMonth(input.month)) return failed("PAYROLL_MONTH_NOT_CLOSED");
    if (input.month === "2026-10") return failed("PAYROLL_SPECIAL_SETTLEMENT_COMPLETED");

    const batch = await supabaseServer.from("payroll_payment_batches").select("id,status").eq("payroll_month", month).maybeSingle();
    if (batch.error) throw batch.error;
    const members = batch.data
      ? await supabaseServer.from("payroll_employee_payments").select("user_id,payment_status,employee_name,part_snapshot,position_snapshot").eq("payroll_batch_id", batch.data.id)
      : { data: null, error: null };
    if (members.error) throw members.error;
    // A simultaneous duplicate can commit after the first receipt lookup.
    // Check the receipt again before treating its own paid rows as a conflict.
    if (batch.data?.status === "completed" || members.data?.some(row =>
      row.payment_status === "paid" && input.payments.some(payment => payment.userId === Number(row.user_id)))) {
      const replay = await supabaseServer.from(receipts).select("actor_id,request_hash,result").eq("request_id", input.requestId).maybeSingle();
      if (replay.error) throw replay.error;
      if (replay.data) return replay.data.request_hash === requestHash && Number(replay.data.actor_id) === auth.actor.id
        ? payrollJson({ ok: true, result: replay.data.result }) : failed("PAYROLL_BULK_REQUEST_CONFLICT");
      return failed(batch.data?.status === "completed" ? "PAYROLL_BATCH_COMPLETED" : "PAYROLL_EMPLOYEE_ALREADY_PAID");
    }

    // Read before the calculation: the payment function compares it again under its locks.
    const sourceStates = await loadPayrollSourceStates(input.month, input.payments.map(payment => payment.userId));
    const [overview, accounting] = await Promise.all([loadPayrollOverview(input.month), loadPayrollAccounting(input.month)]);
    const accountingOf = new Map(overview.employees.map(employee =>
      [employee.userId, resolvePayrollAccounting(employee, overview.rawByUser.get(employee.userId), accounting)]));
    const employees = new Map(overview.employees.map(employee => [employee.userId, employee]));
    const assessed = overview.employees.map(employee => assessPaymentTarget(employee, overview, accountingOf.get(employee.userId)));
    const byId = new Map(assessed.map(target => [target.userId, target]));
    const targets = members.data ? members.data.map(member => byId.get(Number(member.user_id)) ?? {
      userId: Number(member.user_id), employeeName: member.employee_name, part: member.part_snapshot,
      position: member.position_snapshot, isPayable: false, failureCodes: ["MISSING_SNAPSHOT"],
    }) : assessed;
    const targetIds = targets.map(target => target.userId);
    if (!validPaymentTargetIds(targetIds, input.payments[0].userId) || input.payments.some(payment => !targetIds.includes(payment.userId))) {
      return failed("PAYROLL_EMPLOYEE_NOT_IN_BATCH");
    }
    const unavailable = input.payments.flatMap(payment => {
      const target = byId.get(payment.userId);
      return target?.isPayable ? [] : [{ userId: payment.userId, employeeName: target?.employeeName,
        reasonCodes: target?.failureCodes ?? ["MISSING_SNAPSHOT"] }];
    });
    if (unavailable.length) return payrollJson({ ok: false, code: "PAYROLL_BATCH_PREFLIGHT_FAILED", employees: unavailable }, 409);

    const prepared = [];
    let directorInsuranceAmount = overview.directorInsuranceAmount;
    for (const payment of input.payments) {
      const employee = employees.get(payment.userId)!;
      const raw = overview.rawByUser.get(payment.userId)!;
      const confirmation = confirmedPayrollAccounting(accountingOf.get(payment.userId));
      const calculatedNetAmount = confirmation?.netAmount ?? employee.amounts.netPayoutAmount;
      // One month has one director amount; the DB guard rejects a payment that disagrees.
      if (confirmation) directorInsuranceAmount = confirmation.directorInsuranceAmount;
      const calculationSnapshot = buildEmployeePaymentSnapshot(employee, raw, overview.snapshot.sourceSnapshot as Record<string, unknown>, confirmation);
      if (payrollPaymentSnapshotHash(calculationSnapshot) !== payment.calculationHash) {
        return payrollJson({ ok: false, code: "PAYROLL_CALCULATION_STALE", userId: payment.userId }, 409);
      }
      if (calculatedNetAmount !== payment.actualPaidAmount && !payment.differenceReason) {
        return payrollJson({ ok: false, code: "PAYROLL_PAYMENT_REASON_REQUIRED", userId: payment.userId }, 400);
      }
      prepared.push({ ...payment, calculationSnapshot: withPayrollSourceState(calculationSnapshot, sourceStates?.[payment.userId]), calculatedNetAmount });
    }
    const { data, error } = await supabaseServer.rpc("payroll_pay_bulk_v1", {
      p_month: month, p_targets: targets, p_payments: prepared, p_residuals: input.residuals,
      p_actor_user_id: auth.actor.id, p_engine_version: overview.snapshot.sourceSnapshot.engineVersion,
      p_common_settings_snapshot: overview.snapshot.sourceSnapshot, p_director_insurance_amount: directorInsuranceAmount,
      p_request_id: input.requestId, p_request_hash: requestHash,
    });
    if (!error) return payrollJson({ ok: true, result: data });
    if (error.code === "PGRST202" && error.message.includes("payroll_pay_bulk_v1")) return failed("PAYROLL_BULK_UNAVAILABLE");
    const code = error.message.split(":")[0];
    if (code.startsWith("PAYROLL_ACCOUNTING_")) return failed("PAYROLL_ACCOUNTING_STALE");
    if (error.message === "PAYROLL_INVALID_PAYMENT_REQUEST") return failed("INVALID_PAYMENT", 400);
    if (["PAYROLL_FUND_ACCOUNT_INVALID", "PAYROLL_PAYMENT_REASON_REQUIRED"].includes(code)) return failed(code, 400);
    if (["PAYROLL_BULK_REQUEST_CONFLICT", "PAYROLL_EMPLOYEE_ALREADY_PAID", "PAYROLL_BATCH_COMPLETED",
      "PAYROLL_EMPLOYEE_NOT_IN_BATCH", "PAYROLL_BATCH_TARGET_MISMATCH", "PAYROLL_BATCH_PREFLIGHT_FAILED",
      "FIRST_MONTH_POLICY_REVIEW_REQUIRED", "PAYROLL_BULK_RESIDUAL_EXISTS", "PAYROLL_MONTH_NOT_CLOSED",
      "PAYROLL_SPECIAL_SETTLEMENT_COMPLETED"].includes(code)) return failed(code);
    if (error.message === "PAYROLL_LEDGER_PROJECTION_FAILED:month_closed") return failed("PAYROLL_LEDGER_MONTH_CLOSED");
    throw error;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    console.error("[PAYROLL_BULK_WRITE_FAILED]", code);
    return failed("PAYROLL_BULK_PAYMENT_FAILED", 500);
  }
}
