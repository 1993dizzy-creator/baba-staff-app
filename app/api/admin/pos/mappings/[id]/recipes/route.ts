import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import {
  getMappingAdminActor,
  getPositiveInteger,
  getRecipeMapping,
  getSupabaseErrorCode,
  inventoryItemExists,
  isMappingWriteConflict,
  matchesLegacyMappingExpectation,
  mappingRecipeConflict,
  mappingRecipeQuantityRange,
  mutateMappingRecipe,
  readMappingRecipeRows,
} from "@/lib/pos/mapping-admin";
import { isMissingMappingSchemaError, type PosItemMappingRecipeRow } from "@/lib/pos/mapping-catalog";
import { recipeQuantity } from "@/lib/pos/recipe-quantity";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RECIPE_SELECT =
  "id, mapping_id, inventory_item_id, quantity_per_pos_unit, source_quantity, source_unit, source_package_content_quantity, source_package_content_unit, is_active, is_required, version, updated_at, updated_by";

type JsonObject = Record<string, unknown>;
type RecipeWithAudit = PosItemMappingRecipeRow & { updated_at: string | null; updated_by: string | null };

function hasOwn(body: JsonObject, key: string) {
  return Object.prototype.hasOwnProperty.call(body, key);
}

function getOptionalPositiveNumber(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function getOptionalText(value: unknown) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || null;
}

function isValidSourceRecipeInput(params: {
  sourceQuantity: number | null;
  sourceUnit: string | null;
  sourcePackageContentQuantity: number | null;
  sourcePackageContentUnit: string | null;
}) {
  const values = [
    params.sourceQuantity,
    params.sourceUnit,
    params.sourcePackageContentQuantity,
    params.sourcePackageContentUnit,
  ];
  if (values.every((value) => value === null)) return true;
  if (values.some((value) => value === null)) return false;
  return (
    params.sourceUnit === params.sourcePackageContentUnit &&
    (params.sourceUnit === "ml" || params.sourceUnit === "g")
  );
}

async function getAuthorizedMapping(mappingIdValue: string, auth?: Awaited<ReturnType<typeof getMappingAdminActor>>) {
  auth ??= await getMappingAdminActor();
  if (!auth.ok) {
    return {
      response: NextResponse.json(
        { ok: false, error: auth.code, code: auth.code },
        { status: auth.status }
      ),
    };
  }
  const actor = auth.actor;

  const mappingId = getPositiveInteger(mappingIdValue);
  if (!mappingId) {
    return {
      response: NextResponse.json(
        { ok: false, error: "Invalid mapping id." },
        { status: 400 }
      ),
    };
  }

  const mapping = await getRecipeMapping(mappingId);
  if (!mapping) {
    return {
      response: NextResponse.json(
        { ok: false, error: "POS mapping was not found." },
        { status: 404 }
      ),
    };
  }

  if (mapping.mapping_type !== "recipe") {
    return {
      response: NextResponse.json(
        {
          ok: false,
          error: "Recipe rows can only be managed for recipe mappings.",
        },
        { status: 400 }
      ),
    };
  }

  return { mappingId, actor, mapping };
}

async function serializeRecipes(mappingId: number) {
  const { result: { data: recipes, error } } = await readMappingRecipeRows<RecipeWithAudit>((includeSnapshot) => supabaseServer
    .from("pos_item_mapping_recipes")
    .select<string, RecipeWithAudit>(
      includeSnapshot ? `${RECIPE_SELECT}, managed_unit_snapshot` : RECIPE_SELECT,
    )
    .eq("mapping_id", mappingId)
    .order("is_active", { ascending: false })
    .order("id", { ascending: true }));

  if (error) throw error;

  const inventoryIds = Array.from(
    new Set(
      (recipes || [])
        .map((recipe) => Number(recipe.inventory_item_id))
        .filter((id) => Number.isInteger(id) && id > 0)
    )
  );
  const inventoryById = new Map<
    number,
    {
      id: number;
      item_name: string | null;
      item_name_vi: string | null;
      code: string | null;
      unit: string | null;
      package_content_quantity: number | string | null;
      package_content_unit: string | null;
    }
  >();

  if (inventoryIds.length > 0) {
    const { data: inventoryItems, error: inventoryError } = await supabaseServer
      .from("inventory")
      .select("id, item_name, item_name_vi, code, unit, package_content_quantity, package_content_unit")
      .in("id", inventoryIds);

    if (inventoryError) throw inventoryError;
    for (const item of inventoryItems || []) {
      inventoryById.set(Number(item.id), item);
    }
  }

  return (recipes || []).map((recipe) => ({
    id: Number(recipe.id),
    mappingId: Number(recipe.mapping_id),
    inventoryItemId: Number(recipe.inventory_item_id),
    quantityPerPosUnit: Number(recipe.quantity_per_pos_unit),
    managedUnitSnapshot: recipe.managed_unit_snapshot ?? null,
    sourceQuantity:
      recipe.source_quantity === null || recipe.source_quantity === undefined
        ? null
        : Number(recipe.source_quantity),
    sourceUnit: recipe.source_unit ?? null,
    sourcePackageContentQuantity:
      recipe.source_package_content_quantity === null ||
      recipe.source_package_content_quantity === undefined
        ? null
        : Number(recipe.source_package_content_quantity),
    sourcePackageContentUnit: recipe.source_package_content_unit ?? null,
    isActive: recipe.is_active === true,
    isRequired: recipe.is_required !== false,
    version: Number(recipe.version ?? 1),
    updatedAt: recipe.updated_at,
    updatedBy: recipe.updated_by,
    inventoryItem: inventoryById.get(Number(recipe.inventory_item_id)) ?? null,
  }));
}

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const authorization = await getAuthorizedMapping(id);
    if ("response" in authorization) return authorization.response;

    const recipes = await serializeRecipes(authorization.mappingId);
    return NextResponse.json({ ok: true, recipes });
  } catch (error) {
    if (isMissingMappingSchemaError(error)) {
      return NextResponse.json(
        {
          ok: false,
          error: "POS mapping catalog migration has not been applied.",
        },
        { status: 503 }
      );
    }

    console.error("[ADMIN_POS_MAPPING_RECIPES_GET_ERROR]", error);
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error ? error.message : "Failed to load recipes.",
      },
      { status: 500 }
    );
  }
}

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = (await req.json().catch(() => ({}))) as JsonObject;
    const auth = await getMappingAdminActor();
    if (!auth.ok) return NextResponse.json({ ok: false, error: auth.code, code: auth.code }, { status: auth.status });
    const mappingId = getPositiveInteger(id);
    if (!mappingId) return NextResponse.json({ ok: false, error: "Invalid mapping id." }, { status: 400 });
    const guarded = await mutateMappingRecipe(auth.actor.id, mappingId, null, "add", body);
    if (guarded?.response) return guarded.response;
    if (guarded?.result) {
      const recipes = await serializeRecipes(mappingId);
      return NextResponse.json({ ok: true, ...guarded.result, recipes }, { status: guarded.result.reactivated ? 200 : 201 });
    }
    const authorization = await getAuthorizedMapping(id, auth);
    if ("response" in authorization) return authorization.response;
    if (!matchesLegacyMappingExpectation(body.expectedMapping, authorization.mapping)) return mappingRecipeConflict();

    const inventoryItemId = getPositiveInteger(body.inventoryItemId);
    const quantityPerPosUnit = recipeQuantity(body.quantityPerPosUnit);
    const sourceQuantity = getOptionalPositiveNumber(body.sourceQuantity);
    const sourceUnit = getOptionalText(body.sourceUnit);
    const sourcePackageContentQuantity = getOptionalPositiveNumber(
      body.sourcePackageContentQuantity
    );
    const sourcePackageContentUnit = getOptionalText(
      body.sourcePackageContentUnit
    );
    const isRequired = body.isRequired !== false;
    const isActive = body.isActive !== false;

    if (!inventoryItemId) {
      return NextResponse.json(
        {
          ok: false,
          error: "inventoryItemId is required.",
        },
        { status: 400 }
      );
    }
    if (quantityPerPosUnit === null) return mappingRecipeQuantityRange();

    if (
      sourceQuantity === undefined ||
      sourceUnit === undefined ||
      sourcePackageContentQuantity === undefined ||
      sourcePackageContentUnit === undefined ||
      !isValidSourceRecipeInput({
        sourceQuantity,
        sourceUnit,
        sourcePackageContentQuantity,
        sourcePackageContentUnit,
      })
    ) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "sourceQuantity and sourcePackageContentQuantity must be greater than zero when provided.",
        },
        { status: 400 }
      );
    }

    if (!(await inventoryItemExists(inventoryItemId))) {
      return NextResponse.json(
        { ok: false, error: "Inventory item was not found." },
        { status: 400 }
      );
    }

    const { data: existingRows, error: existingError } = await supabaseServer
      .from("pos_item_mapping_recipes")
      .select(RECIPE_SELECT)
      .eq("mapping_id", authorization.mappingId)
      .eq("inventory_item_id", inventoryItemId)
      .order("id", { ascending: true });

    if (existingError) throw existingError;
    if ((existingRows || []).length > 1) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Multiple recipe rows already use this inventory item. Review existing data first.",
        },
        { status: 409 }
      );
    }

    const existing = existingRows?.[0];
    if ((existing || hasOwn(body, "expectedVersion"))
      && body.expectedVersion !== (existing ? Number(existing.version ?? 1) : null)) {
      return NextResponse.json({ ok: false, error: "Recipe changed. Reload and retry." }, { status: 409 });
    }
    if (existing?.is_active === true) {
      return NextResponse.json(
        {
          ok: false,
          error: "This inventory item already exists in the active recipe.",
        },
        { status: 409 }
      );
    }

    const now = new Date().toISOString();
    if (existing) {
      const { data: updated, error } = await supabaseServer
        .from("pos_item_mapping_recipes")
        .update({
          quantity_per_pos_unit: quantityPerPosUnit,
          source_quantity: hasOwn(body, "sourceQuantity")
            ? sourceQuantity
            : existing.source_quantity ?? null,
          source_unit: hasOwn(body, "sourceUnit")
            ? sourceUnit
            : existing.source_unit ?? null,
          source_package_content_quantity: hasOwn(
            body,
            "sourcePackageContentQuantity"
          )
            ? sourcePackageContentQuantity
            : existing.source_package_content_quantity ?? null,
          source_package_content_unit: hasOwn(
            body,
            "sourcePackageContentUnit"
          )
            ? sourcePackageContentUnit
            : existing.source_package_content_unit ?? null,
          is_required: isRequired,
          is_active: isActive,
          version: Number(existing.version ?? 1) + 1,
          updated_at: now,
          updated_by: authorization.actor.username,
        })
        .eq("id", existing.id)
        .eq("version", Number(existing.version ?? 1))
        .eq("is_active", false)
        .select("id")
        .maybeSingle();

      if (error) throw error;
      if (!updated) return NextResponse.json({ ok: false, error: "Recipe changed. Reload and retry." }, { status: 409 });
    } else {
      const { error } = await supabaseServer
        .from("pos_item_mapping_recipes")
        .insert({
          mapping_id: authorization.mappingId,
          inventory_item_id: inventoryItemId,
          quantity_per_pos_unit: quantityPerPosUnit,
          source_quantity: sourceQuantity,
          source_unit: sourceUnit,
          source_package_content_quantity: sourcePackageContentQuantity,
          source_package_content_unit: sourcePackageContentUnit,
          is_required: isRequired,
          is_active: isActive,
          version: 1,
          updated_at: now,
          updated_by: authorization.actor.username,
        });

      if (error) {
        if (getSupabaseErrorCode(error) === "23505") {
          return NextResponse.json(
            {
              ok: false,
              error: "This inventory item already exists in the recipe.",
            },
            { status: 409 }
          );
        }
        throw error;
      }
    }

    const recipes = await serializeRecipes(authorization.mappingId);
    return NextResponse.json(
      { ok: true, recipes, reactivated: Boolean(existing) },
      { status: existing ? 200 : 201 }
    );
  } catch (error) {
    if (isMissingMappingSchemaError(error)) {
      return NextResponse.json(
        {
          ok: false,
          error: "POS mapping catalog migration has not been applied.",
        },
        { status: 503 }
      );
    }

    if (isMappingWriteConflict(error)) return NextResponse.json({ ok: false, error: "Recipe changed. Reload and retry." }, { status: 409 });
    console.error("[ADMIN_POS_MAPPING_RECIPES_POST_ERROR]", error);
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error ? error.message : "Failed to create recipe.",
      },
      { status: 500 }
    );
  }
}
