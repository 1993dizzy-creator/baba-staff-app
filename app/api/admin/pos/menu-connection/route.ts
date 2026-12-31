import { NextResponse } from "next/server";
import { requireRole } from "@/lib/auth/server-auth";
import { isInventoryRpcMissing } from "@/lib/inventory/rpc-availability";
import { getSupabaseErrorCode, POS_MAPPING_ADMIN_ROLES } from "@/lib/pos/mapping-admin";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SAVE = "pos_save_existing_connection_v1";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const text = (s: unknown, limit = 256) => typeof s === "string" && s.length <= limit && s.trim().length > 0;
const record = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const fail = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status });

async function save(req: Request) {
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(8000)]);
  const auth = await requireRole(POS_MAPPING_ADMIN_ROLES, signal);
  if (!auth.ok) return fail(auth.code, auth.status);
  const body: unknown = await req.json().catch(() => null);
  if (!record(body) || JSON.stringify(body).length > 8000 || typeof body.requestId !== "string"
    || !uuid.test(body.requestId) || body.confirmed !== true || !id(body.productId)
    || (body.kind !== "direct" && body.kind !== "keg")
    || (body.kind === "keg" && (!id(body.kegId) || !text(body.kegRevision, 48)))) {
    return fail("POS_CONNECTION_INVALID", 400);
  }
  if (body.action !== "disable" && (body.action !== "edit" || !text(body.posItemId) || !text(body.code)
    || !id(body.mappingId) || !id(body.version) || !record(body.basis) || !record(body.oldItem)
    || !record(body.newItem) || !id(body.oldItem.id) || !id(body.newItem.id)
    || typeof body.quantity !== "string" || body.quantity.length > 48 || !/^[0-9]+(\.[0-9]+)?$/.test(body.quantity)
    || !text(body.unit, 48))) return fail("POS_CONNECTION_INVALID", 400);
  if (body.action === "disable" && (body.kind !== "keg"
    || !((body.mappingId === null && body.version === null) || (id(body.mappingId) && id(body.version))))) {
    return fail("POS_CONNECTION_INVALID", 400);
  }

  const { requestId, ...change } = body;
  const { data, error } = await supabaseServer.rpc(SAVE, {
    p_actor_id: auth.actor.id, p_request_id: requestId, p_change: change,
  }).abortSignal(signal);
  if (!error && data && typeof data.changed === "boolean") {
    return NextResponse.json({ ok: true, result: data }, { headers: { "Cache-Control": "no-store" } });
  }
  if (isInventoryRpcMissing(error, SAVE)) return fail("POS_CONNECTION_UNAVAILABLE", 503);
  const sql = getSupabaseErrorCode(error);
  if (sql === "42501") return fail("POS_DEDUCTION_FORBIDDEN", 403);
  if (["55P03", "40001", "40P01", "23505"].includes(sql)) return fail(
    error?.message === "POS_DEDUCTION_REQUEST_CONFLICT" ? error.message : "POS_DEDUCTION_CONFLICT", 409);
  if (error?.message === "POS_CONNECTION_QUANTITY") return fail(error.message, 422);
  if (["22023", "22P02", "22003", "22007", "22008"].includes(sql)) return fail("POS_CONNECTION_INVALID", 400);
  return fail("POS_CONNECTION_RETRY", 502);
}

export async function POST(req: Request) {
  try {
    return await save(req);
  } catch {
    return fail("POS_CONNECTION_RETRY", 500);
  }
}
