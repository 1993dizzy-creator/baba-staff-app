import { ledgerJson, requireLedgerActor } from "@/lib/ledger/server";
import { supabaseServer } from "@/lib/supabase/server";

type Context = { params: Promise<{ id: string }> };

const DETAIL_RPC = "ledger_revenue_reclass_detail_v1";
const APPLY_RPC = "ledger_revenue_reclass_apply_v1";
const REVERSE_RPC = "ledger_revenue_reclass_reverse_v1";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const CONFLICTS = new Set([
  "month_closed", "stale", "request_conflict", "already_reversed", "already_active",
  "unsupported_transaction", "invalid_movements", "allocation_exceeds_gross",
  "linked_switch_exceeds_allocation", "duplicate_evidence", "known_pos_reference",
]);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function money(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function hasOnly(body: Record<string, unknown>, allowed: readonly string[]) {
  return Object.keys(body).every((key) => allowed.includes(key));
}

function parseRequest(input: unknown, transactionId: number) {
  const body = record(input);
  if (!body || typeof body.requestId !== "string" || !UUID.test(body.requestId)) return null;
  const reason = text(body.reason, 500);
  if (!reason) return null;

  if (body.action === "reverse") {
    if (!hasOnly(body, ["action", "requestId", "reclassificationId", "reason"]) || !positiveId(body.reclassificationId)) return null;
    return { action: "reverse" as const, requestId: body.requestId, reclassificationId: body.reclassificationId, reason };
  }

  if (body.action !== "apply" || !hasOnly(body, ["action", "requestId", "transactionId", "expectedVersion",
    "businessDate", "salesAmount", "paymentSwitchAmount", "evidence", "reason", "linked"]) ||
    body.transactionId !== transactionId || !validDate(body.businessDate) || !money(body.salesAmount) ||
    body.salesAmount <= 0 || !money(body.paymentSwitchAmount)) return null;

  const expectedVersion = text(body.expectedVersion, 128);
  const evidence = text(body.evidence, 1000);
  const rawLinks = body.linked === undefined ? [] : body.linked;
  if (!expectedVersion || !evidence || !Array.isArray(rawLinks) || rawLinks.length > 8) return null;

  const linked: { transactionId: number; expectedVersion: string; salesAmount?: number; salesEvidence?: string }[] = [];
  const ids = new Set([transactionId]);
  let linkedSales = 0;
  for (const raw of rawLinks) {
    const link = record(raw);
    if (!link || !hasOnly(link, ["transactionId", "expectedVersion", "salesAmount", "salesEvidence"]) || !positiveId(link.transactionId) || ids.has(link.transactionId)) return null;
    const version = text(link.expectedVersion, 128);
    const salesAmount = link.salesAmount ?? 0;
    const salesEvidence = text(link.salesEvidence, 1000);
    if (!version || !money(salesAmount) || (salesAmount > 0 && !salesEvidence) ||
        (salesAmount === 0 && link.salesEvidence !== undefined)) return null;
    linkedSales += salesAmount;
    if (linkedSales > body.salesAmount) return null;
    ids.add(link.transactionId);
    linked.push({ transactionId: link.transactionId, expectedVersion: version,
      ...(salesAmount > 0 && salesEvidence ? { salesAmount, salesEvidence } : {}) });
  }
  if ((body.paymentSwitchAmount > 0) !== (linked.length > 0) ||
      !Number.isSafeInteger(body.salesAmount - linkedSales + body.paymentSwitchAmount)) return null;
  linked.sort((a, b) => a.transactionId - b.transactionId);

  return {
    action: "apply" as const, requestId: body.requestId,
    payload: { transactionId, expectedVersion, businessDate: body.businessDate, salesAmount: body.salesAmount,
      paymentSwitchAmount: body.paymentSwitchAmount, evidence, reason, linked },
  };
}

function missingRpc(error: { code?: string; message?: string }, name: string) {
  return error.code === "PGRST202" || (error.code === "42883" && error.message?.includes(name));
}

function resultError(status: unknown) {
  const code = typeof status === "string" ? status : "invalid_result";
  return ledgerJson({ ok: false, code: code.toUpperCase() },
    code === "forbidden" ? 403 : code === "not_found" ? 404 : CONFLICTS.has(code) ? 409 : 400);
}

export async function GET(_request: Request, context: Context) {
  const auth = await requireLedgerActor();
  if (auth.response) return auth.response;
  const transactionId = Number((await context.params).id);
  if (!positiveId(transactionId)) return ledgerJson({ ok: false, code: "INVALID_ID" }, 400);

  try {
    const { data, error } = await supabaseServer.rpc(DETAIL_RPC, {
      p_actor_user_id: auth.actor.id, p_transaction_id: transactionId,
    });
    if (error && missingRpc(error, DETAIL_RPC)) return ledgerJson({ ok: true, available: false });
    if (error) throw error;
    const detail = record(data);
    if (detail?.status !== "ok") return resultError(detail?.status);
    return ledgerJson({ ok: true, available: true, detail });
  } catch (error) {
    console.error("[LEDGER_REVENUE_RECLASS_DETAIL_FAILED]", error);
    return ledgerJson({ ok: false, code: "RECLASSIFICATION_FAILED" }, 500);
  }
}

export async function POST(request: Request, context: Context) {
  const auth = await requireLedgerActor();
  if (auth.response) return auth.response;
  const transactionId = Number((await context.params).id);
  if (!positiveId(transactionId)) return ledgerJson({ ok: false, code: "INVALID_ID" }, 400);
  const parsed = parseRequest(await request.json().catch(() => null), transactionId);
  if (!parsed) return ledgerJson({ ok: false, code: "INVALID_BODY" }, 400);

  const rpc = parsed.action === "apply" ? APPLY_RPC : REVERSE_RPC;
  const actor = { p_actor_user_id: auth.actor.id, p_request_id: parsed.requestId };
  const args = parsed.action === "apply" ? { ...actor, p_payload: parsed.payload } : {
    ...actor, p_transaction_id: transactionId, p_reclassification_id: parsed.reclassificationId, p_reason: parsed.reason,
  };
  try {
    const { data, error } = await supabaseServer.rpc(rpc, args);
    if (error && missingRpc(error, rpc)) return ledgerJson({ ok: false, code: "RECLASSIFICATION_MIGRATION_REQUIRED" }, 503);
    if (error) throw error;
    const result = record(data);
    if (result?.status !== (parsed.action === "apply" ? "applied" : "reversed")) return resultError(result?.status);
    return ledgerJson({ ok: true, result });
  } catch (error) {
    console.error("[LEDGER_REVENUE_RECLASS_WRITE_FAILED]", error);
    return ledgerJson({ ok: false, code: "RECLASSIFICATION_FAILED" }, 500);
  }
}
