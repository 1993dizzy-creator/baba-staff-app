import { NextResponse } from "next/server";
import { getMappingAdminActor, getPositiveInteger, getSupabaseErrorCode } from "@/lib/pos/mapping-admin";
import { evaluateLines, type CostRecipe } from "@/lib/pos/menu-cost";
import { COST_VERIFY_ROLES, isOptionVerificationGuardReady, loadCostItems, loadCostRecipeTarget, loadRecipeVersions } from "@/lib/pos/menu-cost-server";
import { getOptionPreparationPolicy } from "@/lib/pos/option-preparation";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const fail = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status });
type Context = { params: Promise<{ recipeId: string }> };

// Change history of one recipe.
export async function GET(_req: Request, context: Context) {
  const auth = await getMappingAdminActor();
  if (!auth.ok) return fail(auth.code, auth.status);
  try {
    const recipeId = getPositiveInteger((await context.params).recipeId);
    const versions = recipeId ? await loadRecipeVersions(recipeId) : [];
    return versions.length ? NextResponse.json({ ok: true, versions }) : fail("COST_RECIPE_NOT_FOUND", 404);
  } catch (error) {
    console.error("[POS_COST_RECIPE_HISTORY_ERROR]", error);
    return fail("COST_LOAD_FAILED", 500);
  }
}

// "I compared this with the real standard recipe." The cost is calculated again and must rest on
// the prices the person was looking at; the database then checks the same prices once more.
export async function POST(req: Request, context: Context) {
  const auth = await getMappingAdminActor(COST_VERIFY_ROLES);
  if (!auth.ok) return fail(auth.code, auth.status);
  try {
    const recipeId = getPositiveInteger((await context.params).recipeId);
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const version = getPositiveInteger(body?.expectedVersion);
    const shownCost = body?.shownCost, shownPrices = body?.shownPrices;
    if (!recipeId || !version || body?.confirmed !== true || typeof shownCost !== "number" || !Array.isArray(shownPrices)) return fail("COST_RECIPE_INVALID", 400);
    const [recipe] = await loadRecipeVersions(recipeId, 1);
    if (!recipe) return fail("COST_RECIPE_NOT_FOUND", 404);
    if (recipe.version !== version) return fail("COST_RECIPE_CONFLICT", 409);
    // Someone (or this request before its answer was lost) verified it already: that record stands.
    if (recipe.verifiedAt) return NextResponse.json({ ok: true, status: "already_verified", recipe });
    const [items, target] = await Promise.all([
      loadCostItems(recipe.lines.map((line) => line.inventoryItemId)),
      loadCostRecipeTarget(recipe.productId),
    ]);
    if (target?.isSet) return fail("COST_RECIPE_SET", 409);
    if (recipe.optionId && getOptionPreparationPolicy(recipe.productId, target?.posItemId ?? null)
      && !(await isOptionVerificationGuardReady())) return fail("POS_OPTION_UNAVAILABLE", 503);
    const { total, lines } = evaluateLines(recipe.lines, new Map(items.map((item) => [item.id, item])));
    if (total === null) return fail("COST_RECIPE_INCOMPLETE", 409);
    const shown = new Map(shownPrices.map((row) => (Array.isArray(row) ? [row[0], row[1]] : [null, null])));
    if (Math.abs(total - shownCost) > 0.5 || lines.some((line) => shown.get(line.inventoryItemId) !== line.item?.price)) {
      return fail("COST_CHANGED", 409);
    }
    const { data, error } = await supabaseServer.rpc("pos_verify_cost_recipe_v1", {
      p_recipe_id: recipeId, p_expected_version: version, p_actor_user_id: auth.actor.id,
      p_lines: lines.map((line) => ({ inventoryItemId: line.inventoryItemId, unitPrice: line.item?.price, managedQuantity: line.managedQuantity })),
    });
    if (error) {
      const code = getSupabaseErrorCode(error);
      if (code === "42501") return fail("FORBIDDEN", 403);
      if (code === "P0001" && error.message === "COST_RECIPE_SET") return fail("COST_RECIPE_SET", 409);
      if (code === "P0001" && error.message === "POS_OPTION_MEASUREMENT_REQUIRED") return fail(error.message, 409);
      if (code === "55P03") return fail("COST_RECIPE_CONFLICT", 409);
      throw error;
    }
    const result = data as { status: string; recipe: CostRecipe };
    if (result.status === "conflict") return fail("COST_RECIPE_CONFLICT", 409);
    if (result.status === "changed") return fail("COST_CHANGED", 409);
    if (result.status === "incomplete") return fail("COST_RECIPE_INCOMPLETE", 409);
    if (result.status !== "verified" && result.status !== "already_verified") return fail("COST_RECIPE_NOT_FOUND", 404);
    return NextResponse.json({ ok: true, status: result.status, recipe: result.recipe });
  } catch (error) {
    console.error("[POS_COST_RECIPE_VERIFY_ERROR]", error);
    return fail("COST_VERIFY_FAILED", 500);
  }
}
