import { NextResponse } from "next/server";
import { requireRole } from "@/lib/auth/server-auth";
import { isInventoryRpcMissing } from "@/lib/inventory/rpc-availability";
import { POS_MAPPING_ADMIN_ROLES, getSupabaseErrorCode } from "@/lib/pos/mapping-admin";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SNAPSHOT = "pos_menu_deduction_snapshot_v1";
const SAVE = "pos_save_menu_deduction_v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const positiveId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const option = (value: unknown) => value === null || (typeof value === "string" && value.length > 0 && value.length <= 256);
const codes: Record<string, number> = {
  POS_DEDUCTION_INVALID: 400, POS_DEDUCTION_SPECIAL: 422, POS_DEDUCTION_ITEM_CHANGED: 422,
  POS_DEDUCTION_FORBIDDEN: 403, POS_DEDUCTION_CONFLICT: 409, POS_DEDUCTION_REQUEST_CONFLICT: 409,
  POS_DEDUCTION_UNAVAILABLE: 503,
  POS_RECIPE_QUANTITY_RANGE: 422,
};
const fail = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status });
const respond = (data: object) => NextResponse.json({ ok: true, ...data }, { headers: { "Cache-Control": "no-store" } });

export async function GET(req: Request) {
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(8000)]);
  const auth = await requireRole(POS_MAPPING_ADMIN_ROLES, signal);
  if (!auth.ok) return fail(auth.code, auth.status);
  const params = new URL(req.url).searchParams;
  const productId = Number(params.get("productId"));
  const optionId = params.get("optionId");
  if (!positiveId(productId) || !option(optionId)) return fail("POS_DEDUCTION_INVALID", 400);
  const { data, error } = await supabaseServer.rpc(SNAPSHOT, { p_product_id: productId, p_option_id: optionId }).abortSignal(signal);
  if (isInventoryRpcMissing(error, SNAPSHOT)) return respond({ enabled: false });
  if (error || !Array.isArray(data)) return fail("POS_DEDUCTION_UNAVAILABLE", 503);
  return respond({ enabled: true, records: data });
}

export async function POST(req: Request) {
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(8000)]);
  const auth = await requireRole(POS_MAPPING_ADMIN_ROLES, signal);
  if (!auth.ok) return fail(auth.code, auth.status);
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || typeof body.requestId !== "string" || !UUID.test(body.requestId) || body.confirmed !== true
    || !positiveId(body.productId) || !positiveId(body.recipeId) || !positiveId(body.recipeVersion)
    || typeof body.posItemId !== "string" || body.posItemId.length > 256 || !body.posItemId.trim()
    || typeof body.productCode !== "string" || body.productCode.length > 256 || !body.productCode.trim()
    || !option(body.optionId) || !Array.isArray(body.before) || body.before.length > 1
    || body.before.some((row: unknown) => !row || typeof row !== "object" || JSON.stringify(row).length > 60000)
    || !Array.isArray(body.selected) || body.selected.length < 1 || body.selected.length > 100
    || !body.selected.every(positiveId) || new Set(body.selected).size !== body.selected.length
    || !Array.isArray(body.excludeRowIds) || body.excludeRowIds.length > 100
    || !body.excludeRowIds.every(positiveId) || new Set(body.excludeRowIds).size !== body.excludeRowIds.length) {
    return fail("POS_DEDUCTION_INVALID", 400);
  }
  const { productId, optionId, posItemId, productCode, recipeId, recipeVersion, selected, excludeRowIds, before } = body;
  const { data, error } = await supabaseServer.rpc(SAVE, {
    p_actor_id: auth.actor.id, p_request_id: body.requestId,
    p_change: { productId, optionId, posItemId, productCode, recipeId, recipeVersion, selected, excludeRowIds, before },
  }).abortSignal(signal);
  if (!error && data && typeof data.changed === "boolean" && Array.isArray(data.records)) return respond({ result: data });
  if (isInventoryRpcMissing(error, SAVE)) return fail("POS_DEDUCTION_UNAVAILABLE", 503);
  const message = error?.message ?? "";
  if (Object.hasOwn(codes, message)) return fail(message, codes[message]);
  if (["55P03", "40001", "40P01", "23505"].includes(getSupabaseErrorCode(error))) return fail("POS_DEDUCTION_CONFLICT", 409);
  return fail("POS_DEDUCTION_RETRY", 502);
}
