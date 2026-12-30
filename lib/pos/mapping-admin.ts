import "server-only";

import { requireRole } from "@/lib/auth/server-auth";
import { supabaseServer } from "@/lib/supabase/server";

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

export async function getRecipeMapping(mappingId: number) {
  const { data, error } = await supabaseServer
    .from("pos_item_mappings")
    .select("id, mapping_type, is_active, target_type")
    .eq("id", mappingId)
    .is("archived_at", null)
    .maybeSingle();

  if (error) throw error;
  return data;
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
