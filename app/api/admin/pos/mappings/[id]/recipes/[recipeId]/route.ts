import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import {
  getMappingAdminActor,
  getPositiveInteger,
  getPositiveNumber,
  getRecipeMapping,
  isMappingWriteConflict,
  matchesLegacyMappingExpectation,
  mappingRecipeConflict,
  mutateMappingRecipe,
} from "@/lib/pos/mapping-admin";
import { isMissingMappingSchemaError } from "@/lib/pos/mapping-catalog";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RECIPE_SELECT =
  "id, mapping_id, inventory_item_id, quantity_per_pos_unit, source_quantity, source_unit, source_package_content_quantity, source_package_content_unit, is_active, is_required, version, updated_at, updated_by";

type JsonObject = Record<string, unknown>;

async function getAuthorizedRecipe(params: {
  mappingIdValue: string;
  recipeIdValue: string;
}, auth: Awaited<ReturnType<typeof getMappingAdminActor>>) {
  if (!auth.ok) {
    return {
      response: NextResponse.json(
        { ok: false, error: auth.code, code: auth.code },
        { status: auth.status }
      ),
    };
  }
  const actor = auth.actor;

  const mappingId = getPositiveInteger(params.mappingIdValue);
  const recipeId = getPositiveInteger(params.recipeIdValue);

  if (!mappingId || !recipeId) {
    return {
      response: NextResponse.json(
        { ok: false, error: "Invalid mapping or recipe id." },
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

  const { data: recipe, error } = await supabaseServer
    .from("pos_item_mapping_recipes")
    .select(RECIPE_SELECT)
    .eq("id", recipeId)
    .eq("mapping_id", mappingId)
    .maybeSingle();

  if (error) throw error;
  if (!recipe) {
    return {
      response: NextResponse.json(
        { ok: false, error: "Recipe row was not found." },
        { status: 404 }
      ),
    };
  }

  return { actor, mappingId, recipe, mapping };
}

async function prepareRecipeWrite(id: string, recipeId: string, action: "edit" | "disable" | "delete", body: JsonObject) {
  const auth = await getMappingAdminActor();
  if (!auth.ok) return { response: NextResponse.json({ ok: false, error: auth.code, code: auth.code }, { status: auth.status }) };
  const parent = getPositiveInteger(id), child = getPositiveInteger(recipeId);
  if (!parent || !child) {
    return { response: NextResponse.json({ ok: false, error: "Invalid mapping or recipe id." }, { status: 400 }) };
  }
  const guarded = await mutateMappingRecipe(auth.actor.id, parent, child, action, body);
  if (guarded?.response) return { response: guarded.response };
  if (guarded?.result) return { response: NextResponse.json({ ok: true, ...guarded.result }) };
  const legacy = await getAuthorizedRecipe({ mappingIdValue: id, recipeIdValue: recipeId }, auth);
  if ("response" in legacy) return legacy;
  if (!matchesLegacyMappingExpectation(body.expectedMapping, legacy.mapping)) return { response: mappingRecipeConflict() };
  return legacy;
}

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
  sourceQuantity: number | string | null;
  sourceUnit: string | null;
  sourcePackageContentQuantity: number | string | null;
  sourcePackageContentUnit: string | null;
}) {
  const sourceQuantity =
    params.sourceQuantity === null ? null : Number(params.sourceQuantity);
  const sourcePackageContentQuantity =
    params.sourcePackageContentQuantity === null
      ? null
      : Number(params.sourcePackageContentQuantity);
  const values = [
    sourceQuantity,
    params.sourceUnit,
    sourcePackageContentQuantity,
    params.sourcePackageContentUnit,
  ];
  if (values.every((value) => value === null)) return true;
  if (values.some((value) => value === null)) return false;
  return (
    Number.isFinite(sourceQuantity) &&
    Number(sourceQuantity) > 0 &&
    Number.isFinite(sourcePackageContentQuantity) &&
    Number(sourcePackageContentQuantity) > 0 &&
    params.sourceUnit === params.sourcePackageContentUnit &&
    (params.sourceUnit === "ml" || params.sourceUnit === "g")
  );
}

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string; recipeId: string }> }
) {
  try {
    const { id, recipeId } = await context.params;
    const body = (await req.json().catch(() => ({}))) as JsonObject;
    const authorization = await prepareRecipeWrite(id, recipeId, "edit", body);
    if ("response" in authorization) return authorization.response;
    if (body.expectedVersion !== Number(authorization.recipe.version ?? 1)) {
      return NextResponse.json({ ok: false, error: "Recipe changed. Reload and retry." }, { status: 409 });
    }

    const quantityPerPosUnit = hasOwn(body, "quantityPerPosUnit")
      ? getPositiveNumber(body.quantityPerPosUnit)
      : getPositiveNumber(authorization.recipe.quantity_per_pos_unit);
    const isRequired = hasOwn(body, "isRequired")
      ? body.isRequired === true
      : authorization.recipe.is_required !== false;
    const isActive = hasOwn(body, "isActive")
      ? body.isActive === true
      : authorization.recipe.is_active === true;
    const sourceQuantity = hasOwn(body, "sourceQuantity")
      ? getOptionalPositiveNumber(body.sourceQuantity)
      : authorization.recipe.source_quantity ?? null;
    const sourceUnit = hasOwn(body, "sourceUnit")
      ? getOptionalText(body.sourceUnit)
      : authorization.recipe.source_unit ?? null;
    const sourcePackageContentQuantity = hasOwn(
      body,
      "sourcePackageContentQuantity"
    )
      ? getOptionalPositiveNumber(body.sourcePackageContentQuantity)
      : authorization.recipe.source_package_content_quantity ?? null;
    const sourcePackageContentUnit = hasOwn(
      body,
      "sourcePackageContentUnit"
    )
      ? getOptionalText(body.sourcePackageContentUnit)
      : authorization.recipe.source_package_content_unit ?? null;

    if (!quantityPerPosUnit) {
      return NextResponse.json(
        {
          ok: false,
          error: "quantityPerPosUnit must be greater than zero.",
        },
        { status: 400 }
      );
    }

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

    const currentVersion = Number(authorization.recipe.version ?? 1);
    const { data, error } = await supabaseServer
      .from("pos_item_mapping_recipes")
      .update({
        quantity_per_pos_unit: quantityPerPosUnit,
        source_quantity: sourceQuantity,
        source_unit: sourceUnit,
        source_package_content_quantity: sourcePackageContentQuantity,
        source_package_content_unit: sourcePackageContentUnit,
        is_required: isRequired,
        is_active: isActive,
        version: currentVersion + 1,
        updated_at: new Date().toISOString(),
        updated_by: authorization.actor.username,
      })
      .eq("id", authorization.recipe.id)
      .eq("mapping_id", authorization.mappingId)
      .eq("version", currentVersion)
      .select(RECIPE_SELECT)
      .maybeSingle();

    if (error) throw error;
    if (!data) {
      return NextResponse.json(
        {
          ok: false,
          error: "Recipe row changed while it was being edited. Reload and retry.",
        },
        { status: 409 }
      );
    }

    return NextResponse.json({ ok: true, recipe: data });
  } catch (error) {
    if (isMappingWriteConflict(error)) return NextResponse.json({ ok: false, error: "Recipe changed. Reload and retry." }, { status: 409 });
    if (isMissingMappingSchemaError(error)) {
      return NextResponse.json(
        {
          ok: false,
          error: "POS mapping catalog migration has not been applied.",
        },
        { status: 503 }
      );
    }

    console.error("[ADMIN_POS_MAPPING_RECIPE_PATCH_ERROR]", error);
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error ? error.message : "Failed to update recipe.",
      },
      { status: 500 }
    );
  }
}

export async function DELETE(
  req: Request,
  context: { params: Promise<{ id: string; recipeId: string }> }
) {
  try {
    const { id, recipeId } = await context.params;
    const body = (await req.json().catch(() => ({}))) as JsonObject;
    const authorization = await prepareRecipeWrite(id, recipeId, body.hardDelete === true ? "delete" : "disable", body);
    if ("response" in authorization) return authorization.response;
    const currentVersion = Number(authorization.recipe.version ?? 1);
    if (body.expectedVersion !== currentVersion) {
      return NextResponse.json({ ok: false, error: "Recipe changed. Reload and retry." }, { status: 409 });
    }

    if (body.hardDelete === true) {
      if (authorization.recipe.is_active === true) {
        return NextResponse.json(
          { ok: false, error: "Active recipe rows cannot be deleted." },
          { status: 409 }
        );
      }

      const { data, error } = await supabaseServer
        .from("pos_item_mapping_recipes")
        .delete()
        .eq("id", authorization.recipe.id)
        .eq("mapping_id", authorization.mappingId)
        .eq("is_active", false)
        .eq("version", currentVersion)
        .select("id")
        .maybeSingle();

      if (error) throw error;
      if (!data) {
        return NextResponse.json(
          {
            ok: false,
            error:
              "Recipe row changed while it was being deleted. Reload and retry.",
          },
          { status: 409 }
        );
      }

      return NextResponse.json({
        ok: true,
        deletedRecipeId: authorization.recipe.id,
      });
    }

    if (authorization.recipe.is_active !== true) {
      return NextResponse.json({ ok: true, recipe: authorization.recipe });
    }

    const { data, error } = await supabaseServer
      .from("pos_item_mapping_recipes")
      .update({
        is_active: false,
        version: currentVersion + 1,
        updated_at: new Date().toISOString(),
        updated_by: authorization.actor.username,
      })
      .eq("id", authorization.recipe.id)
      .eq("mapping_id", authorization.mappingId)
      .eq("version", currentVersion)
      .select(RECIPE_SELECT)
      .maybeSingle();

    if (error) throw error;
    if (!data) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Recipe row changed while it was being disabled. Reload and retry.",
        },
        { status: 409 }
      );
    }

    return NextResponse.json({ ok: true, recipe: data, softDeleted: true });
  } catch (error) {
    if (isMappingWriteConflict(error)) return NextResponse.json({ ok: false, error: "Recipe changed. Reload and retry." }, { status: 409 });
    if (isMissingMappingSchemaError(error)) {
      return NextResponse.json(
        {
          ok: false,
          error: "POS mapping catalog migration has not been applied.",
        },
        { status: 503 }
      );
    }

    console.error("[ADMIN_POS_MAPPING_RECIPE_DELETE_ERROR]", error);
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error ? error.message : "Failed to disable recipe.",
      },
      { status: 500 }
    );
  }
}
