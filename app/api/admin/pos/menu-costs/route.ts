import { NextResponse } from "next/server";
import { isInventoryRpcMissing } from "@/lib/inventory/rpc-availability";
import { getMappingAdminActor, getPositiveInteger, getSupabaseErrorCode } from "@/lib/pos/mapping-admin";
import { evaluateLines, isUnitChoice, type CostRecipe } from "@/lib/pos/menu-cost";
import { canReplayCostSetRequest, COST_VERIFY_ROLES, loadCostItems, loadMenuCostData, loadCostRecipeTarget } from "@/lib/pos/menu-cost-server";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status });

export async function GET() {
  const auth = await getMappingAdminActor();
  if (!auth.ok) return fail(auth.code, auth.status);
  try {
    return NextResponse.json({ ok: true, data: { ...(await loadMenuCostData()), canVerify: COST_VERIFY_ROLES.includes(auth.actor.role) } }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[POS_MENU_COSTS_GET_ERROR]", error);
    return fail("COST_LOAD_FAILED", 500);
  }
}

type Line = { inventoryItemId: number; quantity: number; unit: string };
function readLines(value: unknown): Line[] | null {
  if (!Array.isArray(value) || value.length > 100) return null;
  const lines: Line[] = [];
  for (const row of value as Array<Record<string, unknown> | null>) {
    const inventoryItemId = getPositiveInteger(row?.inventoryItemId);
    const quantity = row?.quantity, unit = typeof row?.unit === "string" ? row.unit.trim() : "";
    // Four decimals are stored; anything finer would silently become another amount.
    if (!inventoryItemId || typeof quantity !== "number" || !(quantity > 0 && quantity < 1e9)
      || Number(quantity.toFixed(4)) !== quantity || !unit || unit.length > 40) return null;
    lines.push({ inventoryItemId, quantity, unit });
  }
  return new Set(lines.map((line) => line.inventoryItemId)).size === lines.length ? lines : null;
}

// Saves a cost recipe version. It never touches pos_item_mappings or pos_item_mapping_recipes.
export async function POST(req: Request) {
  const auth = await getMappingAdminActor();
  if (!auth.ok) return fail(auth.code, auth.status);
  try {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const productId = getPositiveInteger(body?.productId), lines = readLines(body?.lines);
    const optionId = body?.optionId === null || body?.optionId === undefined ? null : body.optionId;
    const note = body?.note ?? "", version = body?.expectedVersion, requestId = body?.requestId;
    if (!productId || !lines || (optionId !== null && (typeof optionId !== "string" || !optionId || optionId.length > 200))
      || typeof note !== "string" || note.trim().length > 500 || !Number.isInteger(version) || Number(version) < 0
      || typeof requestId !== "string" || !UUID.test(requestId)) return fail("COST_RECIPE_INVALID", 400);
    const [items, target] = await Promise.all([
      loadCostItems(lines.map((line) => line.inventoryItemId)),
      loadCostRecipeTarget(productId),
    ]);
    if (optionId !== null && !target?.isSet && !target?.options.includes(optionId)) return fail("COST_RECIPE_TARGET_NOT_FOUND", 404);
    if (!target) return fail("COST_RECIPE_INVALID", 400);
    if (target.isSet && !(await canReplayCostSetRequest())) return fail("COST_RECIPE_SET", 409);
    const itemById = new Map(items.map((item) => [item.id, item]));
    if (lines.some((line) => !itemById.has(line.inventoryItemId))) return fail("COST_RECIPE_ITEM_NOT_FOUND", 400);
    // An unfinished recipe may be saved, a unit that this item cannot have may not.
    if (evaluateLines(lines, itemById).lines.some((line) => line.issue === "unit_mismatch" && !isUnitChoice(line.item!, line.unit))) {
      return fail("COST_RECIPE_UNIT_INVALID", 400);
    }
    const name = "pos_save_cost_recipe_v1";
    const { data, error } = await supabaseServer.rpc(name, {
      p_target_type: optionId === null ? "product" : "option", p_pos_product_id: productId, p_pos_option_id: optionId ?? "",
      p_expected_version: version, p_request_id: requestId, p_lines: lines, p_note: note, p_actor_user_id: auth.actor.id,
    });
    if (error) {
      if (isInventoryRpcMissing(error, name)) return fail("COST_STORAGE_MISSING", 503);
      const code = getSupabaseErrorCode(error);
      if (code === "P0001" && error.message === "COST_RECIPE_SET") return fail("COST_RECIPE_SET", 409);
      if (code === "55P03") return fail("COST_RECIPE_CONFLICT", 409);
      if (code === "42501") return fail("FORBIDDEN", 403);
      if (code.startsWith("22") || code.startsWith("23")) return fail("COST_RECIPE_INVALID", 400);
      throw error;
    }
    const result = data as { status: string; recipe: CostRecipe; currentVersion: number };
    if (result.status === "conflict") return fail("COST_RECIPE_CONFLICT", 409);
    if (result.status === "combo_target") return fail("COST_RECIPE_SET", 409);
    // The version this request saved, as the database returned it in the same transaction. Reading "the
    // latest" here could hand out someone else's version as the result of this save.
    return NextResponse.json({ ok: true, status: result.status, recipe: result.recipe, currentVersion: result.currentVersion });
  } catch (error) {
    console.error("[POS_COST_RECIPE_SAVE_ERROR]", error);
    return fail("COST_SAVE_FAILED", 500);
  }
}
