import { NextResponse } from "next/server";
import { isInventoryRpcMissing } from "@/lib/inventory/rpc-availability";
import { getMappingAdminActor, getPositiveInteger, getSupabaseErrorCode } from "@/lib/pos/mapping-admin";
import type { CostRecipe } from "@/lib/pos/menu-cost";
import { canReplayCostSetRequest, COST_VERIFY_ROLES, isOptionVerificationGuardReady, loadCostRecipeTarget } from "@/lib/pos/menu-cost-server";
import { getOptionPreparationPolicy } from "@/lib/pos/option-preparation";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status });

// An owner or master confirms that an option uses no additional ingredient, or (without an option) that a
// menu is made of its options only. Nothing else in the system may conclude that.
export async function POST(req: Request) {
  const auth = await getMappingAdminActor(COST_VERIFY_ROLES);
  if (!auth.ok) return fail(auth.code, auth.status);
  try {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const productId = getPositiveInteger(body?.productId), optionId = body?.optionId ?? null;
    const reason = body?.reason, version = body?.expectedVersion, requestId = body?.requestId;
    if (!productId || body?.confirmed !== true || (optionId !== null && (typeof optionId !== "string" || !optionId || optionId.length > 200))
      || typeof reason !== "string" || !reason.trim() || reason.trim().length > 500 || !Number.isInteger(version) || Number(version) < 0
      || typeof requestId !== "string" || !UUID.test(requestId)) return fail("COST_RECIPE_INVALID", 400);
    const target = await loadCostRecipeTarget(productId);
    if (!target) return fail("COST_RECIPE_TARGET_NOT_FOUND", 404);
    if (target.isSet) {
      if (!(await canReplayCostSetRequest())) return fail("COST_RECIPE_SET", 409);
    } else {
      if (optionId !== null && !target.options.includes(optionId)) return fail("COST_RECIPE_TARGET_NOT_FOUND", 404);
      if (optionId === null && !target.options.length) return fail("COST_RECIPE_NO_OPTIONS", 409);
    }
    if (optionId !== null && getOptionPreparationPolicy(productId, target.posItemId)
      && !(await isOptionVerificationGuardReady())) return fail("POS_OPTION_UNAVAILABLE", 503);
    const name = "pos_confirm_no_ingredient_cost_v1";
    const { data, error } = await supabaseServer.rpc(name, {
      p_target_type: optionId === null ? "product" : "option", p_pos_product_id: productId, p_pos_option_id: optionId ?? "",
      p_expected_version: version, p_request_id: requestId, p_reason: reason.trim(), p_actor_user_id: auth.actor.id,
    });
    if (error) {
      if (isInventoryRpcMissing(error, name)) return fail("COST_STORAGE_MISSING", 503);
      const code = getSupabaseErrorCode(error);
      if (code === "P0001" && error.message === "COST_RECIPE_SET") return fail("COST_RECIPE_SET", 409);
      if (code === "P0001" && error.message === "POS_OPTION_MEASUREMENT_REQUIRED") return fail(error.message, 409);
      if (code === "55P03") return fail("COST_RECIPE_CONFLICT", 409);
      if (code === "42501") return fail("FORBIDDEN", 403);
      if (code.startsWith("22") || code.startsWith("23")) return fail("COST_RECIPE_INVALID", 400);
      throw error;
    }
    const result = data as { status: string; recipe: CostRecipe; currentVersion: number };
    if (result.status === "conflict") return fail("COST_RECIPE_CONFLICT", 409);
    if (result.status === "combo_target") return fail("COST_RECIPE_SET", 409);
    if (result.status === "has_ingredients") return fail("COST_RECIPE_LINKED", 409);
    return NextResponse.json({ ok: true, status: result.status, recipe: result.recipe, currentVersion: result.currentVersion });
  } catch (error) {
    console.error("[POS_COST_NO_COST_ERROR]", error);
    return fail("COST_SAVE_FAILED", 500);
  }
}
