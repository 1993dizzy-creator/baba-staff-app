import "server-only";

import { requireRole } from "@/lib/auth/server-auth";
import { supabaseServer } from "@/lib/supabase/server";
import { isInventoryRpcMissing } from "@/lib/inventory/rpc-availability";
import { NextResponse } from "next/server";

export const POS_MAPPING_ADMIN_ROLES = ["owner", "master", "manager", "leader"] as const;

// The actor is the signed-in session user, never a request-supplied username.
export function getMappingAdminActor(
  allowedRoles: readonly string[] = POS_MAPPING_ADMIN_ROLES
) {
  return requireRole(allowedRoles);
}

export function getPositiveInteger(value: unknown) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function getPositiveNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function getSupabaseErrorCode(error: unknown) {
  if (!error || typeof error !== "object") return "";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : "";
}

export function isMappingWriteConflict(error: unknown) {
  return ["55P03", "40001", "40P01"].includes(getSupabaseErrorCode(error));
}

// Installed databases return the snapshot in the existing row read.
// Retry only the specific missing-column error on pre-migration databases.
type MappingRecipeRead<T> = { data: T[] | null; error: { code: string; message: string } | null };

export async function readMappingRecipeRows<T>(
  read: (withSnapshot: boolean) => PromiseLike<MappingRecipeRead<T>>,
  withSnapshot = true,
): Promise<{ result: MappingRecipeRead<T>; withSnapshot: boolean }> {
  const result = await read(withSnapshot);
  if (withSnapshot && result.error && ["42703", "PGRST204"].includes(result.error.code)
    && /\bmanaged_unit_snapshot\b/i.test(result.error.message)) {
    return { result: await read(false), withSnapshot: false };
  }
  return { result, withSnapshot };
}

export const mappingRecipeConflict = () => NextResponse.json(
  { ok: false, code: "POS_DEDUCTION_CONFLICT", error: "Recipe changed. Reload and retry." }, { status: 409 },
);

export const mappingRecipeQuantityRange = () => NextResponse.json(
  { ok: false, code: "POS_RECIPE_QUANTITY_RANGE" }, { status: 422 },
);

export async function mutateMappingRecipe(
  actorId: number, mappingId: number, recipeId: number | null,
  action: "add" | "edit" | "disable" | "delete", change: Record<string, unknown>,
) {
  const name = "pos_admin_mutate_mapping_recipe_v1";
  const { data, error } = await supabaseServer.rpc(name, {
    p_actor_id: actorId, p_mapping_id: mappingId, p_recipe_id: recipeId, p_action: action, p_change: change,
  }).abortSignal(AbortSignal.timeout(8000));
  if (!error) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Missing guarded recipe mutation result");
    return { result: data };
  }
  // The installed trigger rejects direct REST writes, including an old
  // request that gets this missing-RPC answer just as the migration commits.
  if (isInventoryRpcMissing(error, name)) return null;
  if (isMappingWriteConflict(error) || getSupabaseErrorCode(error) === "23505") return { response: mappingRecipeConflict() };
  if (getSupabaseErrorCode(error) === "42501") {
    return { response: NextResponse.json({ ok: false, error: "FORBIDDEN" }, { status: 403 }) };
  }
  if (error.message === "POS_RECIPE_QUANTITY_RANGE") {
    return { response: mappingRecipeQuantityRange() };
  }
  if (["22023", "22P02", "22003"].includes(getSupabaseErrorCode(error))) {
    return { response: NextResponse.json({ ok: false, error: "Invalid recipe input." }, { status: 400 }) };
  }
  throw error;
}

export async function getRecipeMapping(mappingId: number) {
  const { data, error } = await supabaseServer
    .from("pos_item_mappings")
    .select("id, mapping_type, is_active, target_type, pos_product_id, pos_option_id, mapping_version")
    .eq("id", mappingId)
    .is("archived_at", null)
    .maybeSingle();

  if (error) throw error;
  return data;
}

export function matchesLegacyMappingExpectation(
  expected: unknown, mapping: NonNullable<Awaited<ReturnType<typeof getRecipeMapping>>>,
) {
  // Older clients without this DTO retain their pre-migration contract.
  if (expected === undefined) return true;
  if (!expected || typeof expected !== "object") return false;
  const key = expected as Record<string, unknown>;
  return key.id === Number(mapping.id) && key.version === Number(mapping.mapping_version ?? 1)
    && key.productId === (mapping.pos_product_id === null ? null : Number(mapping.pos_product_id))
    && key.targetType === mapping.target_type && key.optionId === mapping.pos_option_id;
}

export async function inventoryItemExists(inventoryItemId: number) {
  const { data, error } = await supabaseServer
    .from("inventory")
    .select("id")
    .eq("id", inventoryItemId)
    .maybeSingle();

  if (error) throw error;
  return Boolean(data);
}
