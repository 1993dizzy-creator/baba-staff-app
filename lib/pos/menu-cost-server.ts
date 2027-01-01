import "server-only";

import { isInventoryRpcMissing } from "@/lib/inventory/rpc-availability";
import { isMenuDisplaySnapshotList, reviewInvalidMenuDisplayIdentity } from "@/lib/pos/menu-display-classification";
import type { CostRecipe, DeductionMapping, MenuCostCoreData, MenuCostData, SaleRow } from "@/lib/pos/menu-cost";
import {
  extractProductChildren,
  extractProductOptions,
  findProductForChild,
  getCatalogCode,
  readCostSetChildren,
  type PosProductRow,
} from "@/lib/pos/mapping-catalog";
import { addStoreDays, calculateStoreBusinessDate } from "@/lib/store-settings/business-time-core";
import { supabaseServer } from "@/lib/supabase/server";

// Read-only on every existing table. The only writes of this feature are the pos_save_cost_recipe_v1,
// pos_verify_cost_recipe_v1 and pos_confirm_no_ingredient_cost_v1 functions, which touch the pos_cost_* tables alone.
// Verifying and confirming "no ingredient cost" is for these roles; the database checks the account again.
export const COST_VERIFY_ROLES: readonly string[] = ["owner", "master"];
export const SALES_DAYS = 30;
export async function isOptionVerificationGuardReady() {
  const name = "pos_option_preparation_ready_v1";
  const { data, error } = await supabaseServer.rpc(name, {}).abortSignal(AbortSignal.timeout(8000));
  if (isInventoryRpcMissing(error, name)) return false;
  if (error) throw error;
  return data === true;
}
const PAGE_SIZE = 1000;
const nullableNumber = (value: unknown) => (value === null || value === undefined ? null : Number(value));

type Page = PromiseLike<{ data: unknown[] | null; error: unknown }> & { abortSignal(signal: AbortSignal): Page };
async function readAll<T>(page: (from: number, to: number) => Page, signal?: AbortSignal): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const query = page(from, from + PAGE_SIZE - 1);
    const { data, error } = await (signal ? query.abortSignal(signal) : query);
    if (error) throw error;
    if (!Array.isArray(data)) throw new Error("Missing POS menu cost page");
    rows.push(...(data as T[]));
    if (data.length < PAGE_SIZE) return rows;
  }
}

type CoreContext = {
  priceDates: Array<[number, string | null]>;
  recipes: CostRecipe[];
  optionPreparations?: MenuCostCoreData["optionPreparations"];
  displayClassifications?: MenuCostCoreData["displayClassifications"];
};
type Context = CoreContext & {
  sales: Array<Omit<SaleRow, "quantity" | "amount"> & { quantity: number | string; amount: number | string }>;
};
async function readContext(from: string, through: string): Promise<Context | null> {
  const name = "pos_menu_cost_context_v1";
  const { data, error } = await supabaseServer.rpc(name, { p_from: from, p_through: through });
  if (!error) return data as Context;
  if (isInventoryRpcMissing(error, name)) return null;
  throw error;
}

async function readCoreContext(signal: AbortSignal): Promise<CoreContext | null> {
  const name = "pos_menu_cost_core_v1";
  const { data, error } = await supabaseServer.rpc(name, {}).abortSignal(signal);
  if (isInventoryRpcMissing(error, name)) return null;
  if (error) throw error;
  if (!data || !Array.isArray(data.priceDates) || !Array.isArray(data.recipes)) {
    throw new Error("Missing POS menu cost core context");
  }
  return data as CoreContext;
}

type InventoryRow = {
  id: number; item_name: string | null; item_name_vi: string | null; code: string | null; part: string | null;
  unit: string | null; purchase_price: number | string | null; package_content_quantity: number | string | null;
  package_content_unit: string | null; is_active: boolean; category?: string | null; category_vi?: string | null;
};
type MappingRow = {
  id: number; pos_product_id: number | null; target_type: string; pos_option_id: string | null; mapping_type: string;
  inventory_item_id: number | null; quantity_multiplier: number | string; source_quantity: number | string | null;
  source_unit: string | null;
  source_package_content_quantity: number | string | null; source_package_content_unit: string | null;
  is_active: boolean; archived_at: string | null; mapping_version: number | null;
  pos_item_code: string | null; pos_product_code_snapshot: string | null;
  connection_managed_unit?: string | null;
};
type RecipeRow = {
  id: number;
  managed_unit_snapshot?: string | null;
  mapping_id: number; inventory_item_id: number; quantity_per_pos_unit: number | string;
  source_quantity: number | string | null; source_unit: string | null;
  source_package_content_quantity: number | string | null; source_package_content_unit: string | null;
  is_active: boolean; is_required: boolean | null; version: number | null;
};

export async function loadMenuCostData(now = new Date()): Promise<MenuCostData> {
  const salesThrough = calculateStoreBusinessDate(now);
  const salesFrom = addStoreDays(salesThrough, 1 - SALES_DAYS);
  const { core, context } = await readMenuCostData(readContext(salesFrom, salesThrough));
  return {
    ...core, salesFrom, salesThrough,
    sales: context ? context.sales.map((sale) => ({ ...sale, quantity: Number(sale.quantity), amount: Number(sale.amount) })) : null,
  };
}

export async function loadMenuCostCoreData(signal: AbortSignal): Promise<MenuCostCoreData | null> {
  const { core, context } = await readMenuCostData(readCoreContext(signal), { signal, strictSets: true });
  return context ? core : null;
}

// Both consumers use the same DTO assembly and paginated catalog reads.
async function readMenuCostData<T extends CoreContext>(read: Promise<T | null>, { signal, strictSets }: { signal?: AbortSignal; strictSets?: boolean } = {}) {
  const [products, inventory, mappings, recipeRows, kegs, context] = await Promise.all([
    readAll<PosProductRow & { unit_price: number | string; branch_id?: string | null }>((from, to) => supabaseServer.from("pos_products")
      .select("id, pos_item_id, item_code, item_name, item_name_vi, category_name, unit_price, is_active, raw_json" + (strictSets ? ", branch_id" : ""))
      .eq("source", "cukcuk").eq("is_active", true).order("id").range(from, to), signal),
    readAll<InventoryRow>((from, to) => supabaseServer.from("inventory")
      .select("id, item_name, item_name_vi, code, part, unit, purchase_price, package_content_quantity, package_content_unit, is_active, category, category_vi")
      .order("id").range(from, to), signal),
    readAll<MappingRow>((from, to) => supabaseServer.from("pos_item_mappings")
      .select("*")
      .order("id").range(from, to), signal),
    readAll<RecipeRow>((from, to) => supabaseServer.from("pos_item_mapping_recipes")
      // Read the optional snapshot on either schema without a second request.
      // Only the DTO fields below leave the server.
      .select("*")
      .order("id").range(from, to), signal),
    readAll<{ id: number; updated_at?: string; connection_package_quantity?: number | string | null; pos_product_id: number; inventory_item_id: number; quantity_per_pos_unit: number | string; unit: string | null }>(
      (from, to) => supabaseServer.from("inventory_keg_tracking_mappings")
        .select("*")
        .eq("target_type", "product").eq("is_active", true).order("id").range(from, to), signal),
    read,
  ]);

  const rowsByMapping = new Map<number, DeductionMapping["rows"]>();
  for (const row of recipeRows) {
    const rows = rowsByMapping.get(Number(row.mapping_id)) ?? [];
    rows.push({
      id: Number(row.id),
      managedUnitSnapshot: row.managed_unit_snapshot ?? null,
      inventoryItemId: Number(row.inventory_item_id), quantity: Number(row.quantity_per_pos_unit),
      sourceQuantity: nullableNumber(row.source_quantity), sourceUnit: row.source_unit,
      sourcePackageQuantity: nullableNumber(row.source_package_content_quantity), sourcePackageUnit: row.source_package_content_unit,
      active: row.is_active === true, required: row.is_required, version: nullableNumber(row.version),
    });
    rowsByMapping.set(Number(row.mapping_id), rows);
  }
  const priceDates = new Map((context?.priceDates ?? []).map(([id, date]) => [Number(id), date]));
  const productIds = new Set(products.map((product) => Number(product.id)));
  const displayClassifications = context?.displayClassifications;
  if (displayClassifications !== undefined && !isMenuDisplaySnapshotList(displayClassifications)) {
    throw new Error("Invalid POS menu display classifications");
  }

  const core: MenuCostCoreData = {
    storage: context ? "ready" : "missing",
    ...(mappings.some((mapping) => Object.hasOwn(mapping, "connection_managed_unit")) ? { connectionWrites: true } : {}),
    menus: products.map((product) => {
      const strictChildren = strictSets ? readCostSetChildren(product, products) : null;
      return {
        id: Number(product.id), posItemId: product.pos_item_id, code: product.item_code, name: product.item_name,
        nameVi: product.item_name_vi, category: product.category_name, price: Number(product.unit_price ?? 0),
        ...(displayClassifications ? { displayBranchId: product.branch_id ?? null } : {}),
        options: extractProductOptions(product).filter((option) => option.optionType === "addition" && option.isActive)
          .map((option) => ({
            id: option.id, name: option.name, group: option.groupName, price: option.unitPrice,
            ...(option.optionType === "addition" && !option.hasProviderId ? { identified: false as const } : {}),
          })),
        ...(strictChildren?.length ? { strictSet: true } : {}),
        children: strictChildren ?? extractProductChildren(product).filter((child) => child.isActive).map((child) => {
          const matches = findProductForChild(child, products);
          return { productId: matches.length === 1 ? Number(matches[0].id) : null, name: child.name, quantity: child.quantity };
        }),
      };
    }),
    inventory: inventory.map((item) => ({
      id: Number(item.id), name: item.item_name?.trim() || null, nameVi: item.item_name_vi?.trim() || null, code: item.code?.trim() || null,
      part: item.part, category: item.category ?? null, categoryVi: item.category_vi ?? null, unit: item.unit ?? "", price: nullableNumber(item.purchase_price),
      contentQuantity: nullableNumber(item.package_content_quantity), contentUnit: item.package_content_unit,
      isActive: item.is_active === true, priceDate: priceDates.get(Number(item.id)) ?? null,
    })),
    deductionLegacyCodes: [...new Set(mappings
      .filter((mapping) => !mapping.archived_at && !productIds.has(Number(mapping.pos_product_id)))
      .map((mapping) => getCatalogCode(mapping.pos_item_code)).filter(Boolean))],
    mappings: mappings.filter((mapping) => productIds.has(Number(mapping.pos_product_id))).map((mapping) => ({
      id: Number(mapping.id),
      targetType: mapping.target_type,
      productId: Number(mapping.pos_product_id), optionId: mapping.target_type === "option" ? mapping.pos_option_id : null,
      type: mapping.mapping_type, inventoryItemId: nullableNumber(mapping.inventory_item_id), multiplier: Number(mapping.quantity_multiplier),
      sourceQuantity: nullableNumber(mapping.source_quantity), sourceUnit: mapping.source_unit,
      sourcePackageQuantity: nullableNumber(mapping.source_package_content_quantity), sourcePackageUnit: mapping.source_package_content_unit,
      active: mapping.is_active === true, archived: mapping.archived_at != null, version: nullableNumber(mapping.mapping_version),
      codeSnapshot: mapping.pos_product_code_snapshot,
      ...(mapping.connection_managed_unit != null ? { connectionManagedUnit: mapping.connection_managed_unit } : {}),
      rows: rowsByMapping.get(Number(mapping.id)) ?? [],
    })),
    kegs: kegs.map((keg) => ({
      id: Number(keg.id), updatedAt: keg.updated_at,
      ...(keg.connection_package_quantity != null ? { savedPack: Number(keg.connection_package_quantity) } : {}),
      productId: Number(keg.pos_product_id), inventoryItemId: Number(keg.inventory_item_id),
      quantity: Number(keg.quantity_per_pos_unit), unit: keg.unit || "ml",
    })),
    recipes: context?.recipes ?? [],
    ...(Array.isArray(context?.optionPreparations) ? { optionPreparations: context.optionPreparations } : {}),
    ...(displayClassifications ? { displayClassifications: displayClassifications.map(reviewInvalidMenuDisplayIdentity) } : {}),
  };
  return { core, context };
}

const VERSION_COLUMNS = `version, kind, note, savedAt:saved_at, savedBy:saved_by_name, verifiedAt:verified_at, verifiedBy:verified_by_name,
  verifiedUnitCost:verified_unit_cost, lines:pos_cost_recipe_lines(position, inventoryItemId:inventory_item_id, quantity, unit,
  itemName:item_name, itemUnit:item_unit, itemContentQuantity:item_content_quantity, itemContentUnit:item_content_unit, verifiedUnitPrice:verified_unit_price,
  verifiedManagedQuantity:verified_managed_quantity, verifiedCost:verified_cost)`;
type VersionRow = Omit<CostRecipe, "id" | "targetType" | "productId" | "optionId" | "lines"> & {
  lines: Array<CostRecipe["lines"][number] & { position: number }>;
};

// The newest versions first; the first one is the current version.
export async function loadRecipeVersions(recipeId: number, limit = 20): Promise<CostRecipe[]> {
  const [recipe, versions] = await Promise.all([
    supabaseServer.from("pos_cost_recipes").select("id, target_type, pos_product_id, pos_option_id").eq("id", recipeId).maybeSingle(),
    supabaseServer.from("pos_cost_recipe_versions").select(VERSION_COLUMNS).eq("recipe_id", recipeId)
      .order("version", { ascending: false }).limit(limit),
  ]);
  if (recipe.error) throw recipe.error;
  if (versions.error) throw versions.error;
  if (!recipe.data) return [];
  const { id, target_type, pos_product_id, pos_option_id } = recipe.data;
  return (versions.data as unknown as VersionRow[]).map((row) => ({
    ...row, id: Number(id), targetType: target_type as CostRecipe["targetType"], productId: Number(pos_product_id), optionId: pos_option_id || null,
    verifiedUnitCost: nullableNumber(row.verifiedUnitCost),
    lines: row.lines.toSorted((a, b) => a.position - b.position).map((line) => ({
      ...line, inventoryItemId: Number(line.inventoryItemId), quantity: Number(line.quantity), itemContentQuantity: nullableNumber(line.itemContentQuantity),
      verifiedUnitPrice: nullableNumber(line.verifiedUnitPrice), verifiedManagedQuantity: nullableNumber(line.verifiedManagedQuantity),
      verifiedCost: nullableNumber(line.verifiedCost),
    })),
  }));
}

export async function loadCostItems(ids: number[]): Promise<MenuCostData["inventory"]> {
  if (!ids.length) return [];
  const { data, error } = await supabaseServer.from("inventory")
    .select("id, item_name, item_name_vi, code, part, unit, purchase_price, package_content_quantity, package_content_unit, is_active").in("id", ids);
  if (error) throw error;
  return ((data ?? []) as InventoryRow[]).map((item) => ({
    id: Number(item.id), name: item.item_name, nameVi: item.item_name_vi, code: item.code, part: item.part, unit: item.unit ?? "",
    price: nullableNumber(item.purchase_price), contentQuantity: nullableNumber(item.package_content_quantity),
    contentUnit: item.package_content_unit, isActive: item.is_active === true, priceDate: null,
  }));
}

export async function loadCostRecipeTarget(productId: number) {
  const { data, error } = await supabaseServer.from("pos_products")
    .select("id, pos_item_id, item_code, item_name, is_active, raw_json")
    .eq("id", productId).eq("source", "cukcuk").eq("is_active", true).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const product = data as unknown as PosProductRow;
  const ids = extractProductOptions(product).filter((option) =>
    option.optionType === "addition" && option.isActive && option.hasProviderId).map((option) => option.id);
  return {
    isSet: readCostSetChildren(product, []).length > 0,
    posItemId: product.pos_item_id,
    options: ids.filter((id, index) => ids.indexOf(id) === index && ids.lastIndexOf(id) === index),
  };
}

export async function canReplayCostSetRequest() {
  const name = "pos_cost_set_guard_ready_v1";
  const { data, error } = await supabaseServer.rpc(name, {});
  if (isInventoryRpcMissing(error, name)) return false;
  if (error) throw error;
  return data === true;
}
