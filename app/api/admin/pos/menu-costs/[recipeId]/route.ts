import { NextResponse } from "next/server";
import { getMappingAdminActor, getPositiveInteger, getSupabaseErrorCode } from "@/lib/pos/mapping-admin";
import { evaluateLines } from "@/lib/pos/menu-cost";
import { loadCostItems, loadRecipeVersions } from "@/lib/pos/menu-cost-server";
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

// "I compared this with the real standard recipe." The cost is calculated again from the
// prices of this moment and must be the one the person was looking at.
export async function POST(req: Request, context: Context) {
  const auth = await getMappingAdminActor();
  if (!auth.ok) return fail(auth.code, auth.status);
  try {
    const recipeId = getPositiveInteger((await context.params).recipeId);
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const version = getPositiveInteger(body?.expectedVersion), shownCost = body?.shownCost;
    if (!recipeId || !version || body?.confirmed !== true || typeof shownCost !== "number") return fail("COST_RECIPE_INVALID", 400);
    const [recipe] = await loadRecipeVersions(recipeId, 1);
    if (!recipe) return fail("COST_RECIPE_NOT_FOUND", 404);
    if (recipe.version !== version) return fail("COST_RECIPE_CONFLICT", 409);
    if (!recipe.verifiedAt) {
      const items = await loadCostItems(recipe.lines.map((line) => line.inventoryItemId));
      const { total } = evaluateLines(recipe.lines, new Map(items.map((item) => [item.id, item])));
      if (total === null) return fail("COST_RECIPE_INCOMPLETE", 409);
      if (Math.abs(total - shownCost) > 0.5) return fail("COST_CHANGED", 409);
      const { data, error } = await supabaseServer.rpc("pos_verify_cost_recipe_v1", {
        p_recipe_id: recipeId, p_expected_version: version, p_unit_cost: Number(total.toFixed(4)), p_actor_user_id: auth.actor.id,
      });
      if (error) {
        if (getSupabaseErrorCode(error) === "42501") return fail("FORBIDDEN", 403);
        throw error;
      }
      const { status } = data as { status: string };
      if (status === "conflict") return fail("COST_RECIPE_CONFLICT", 409);
      if (status === "incomplete") return fail("COST_RECIPE_INCOMPLETE", 409);
      if (status !== "verified") return fail("COST_RECIPE_NOT_FOUND", 404);
    }
    const [updated] = await loadRecipeVersions(recipeId, 1);
    return NextResponse.json({ ok: true, recipe: updated });
  } catch (error) {
    console.error("[POS_COST_RECIPE_VERIFY_ERROR]", error);
    return fail("COST_VERIFY_FAILED", 500);
  }
}
