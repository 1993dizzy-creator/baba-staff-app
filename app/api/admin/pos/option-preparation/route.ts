import { NextResponse } from "next/server";
import { isInventoryRpcMissing } from "@/lib/inventory/rpc-availability";
import { optionRelationshipIdsAgree } from "@/lib/pos/isolated-option-identity";
import { getMappingAdminActor, getSupabaseErrorCode, isMappingWriteConflict } from "@/lib/pos/mapping-admin";
import { OPTION_PREPARATION_ACTIONS, optionSource, type OptionPreparationAction, type OptionPreparationState } from "@/lib/pos/option-preparation";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status });

export async function POST(req: Request) {
  const auth = await getMappingAdminActor();
  if (!auth.ok) return fail(auth.code, auth.status);
  const input = await req.json().catch(() => null) as Record<string, unknown> | null;
  if (!input || Array.isArray(input)) return fail("POS_OPTION_INVALID", 400);
  const { action, requestId, ...change } = input;
  if (!OPTION_PREPARATION_ACTIONS.includes(action as OptionPreparationAction)
    || !Number.isSafeInteger(change.productId) || Number(change.productId) <= 0
    || typeof change.optionId !== "string" || !change.optionId || change.optionId.length > 100
    || (action !== "review" && (typeof requestId !== "string" || !UUID.test(requestId)
      || change.confirmed !== true || !change.expected || !optionSource(change.receiptSource, change.optionOrigin)
      || JSON.stringify(change).length > 64000))) {
    return fail("POS_OPTION_INVALID", 400);
  }
  if (((action === "approve" || action === "revoke") && auth.actor.role !== "owner")
    || (action === "verify" && !["owner", "master"].includes(auth.actor.role))) return fail("FORBIDDEN", 403);
  if (action === "approve") {
    const snapshot = change.expected as OptionPreparationState;
    const ids = snapshot?.catalogIds;
    if (snapshot?.optionActive !== true || typeof change.rawId !== "string" || !Array.isArray(ids)
      || !optionRelationshipIdsAgree(change.rawId, change.optionId, ids)) return fail("POS_OPTION_REVIEW", 409);
  }

  const name = "pos_option_preparation_v1";
  try {
    const { data, error } = await supabaseServer.rpc(name, {
      p_actor: auth.actor.id, p_request: action === "review" ? null : requestId, p_action: action, p_change: change,
    }).abortSignal(AbortSignal.any([req.signal, AbortSignal.timeout(8000)]));
    if (!error && data?.state) return NextResponse.json({ ok: true, ...data }, { headers: { "Cache-Control": "no-store" } });
    if (isInventoryRpcMissing(error, name)) return fail("POS_OPTION_UNAVAILABLE", 503);
    if (isMappingWriteConflict(error)) return fail("POS_OPTION_CONFLICT", 409);
    const code = getSupabaseErrorCode(error);
    if (code === "42501") return fail("FORBIDDEN", 403);
    if (code === "55000") return fail("POS_OPTION_UNAVAILABLE", 503);
    if (code === "23505") return fail("POS_OPTION_CONFLICT", 409);
    if (code === "P0001") return fail("POS_OPTION_REVIEW", 409);
    if (code.startsWith("22")) return fail("POS_OPTION_INVALID", 400);
    throw error;
  } catch (error) {
    console.error("[POS_OPTION_PREPARATION_ERROR]", error);
    return fail("POS_OPTION_FAILED", 500);
  }
}
