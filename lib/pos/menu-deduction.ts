import { toManagedQuantity, type CostInventoryItem, type CostLineInput, type CostMenu, type DeductionLine, type DeductionMapping, type MenuCostData } from "./menu-cost.ts";

export const DEDUCTION_STATUSES = ["unlinked", "recipe", "direct", "keg", "combo", "option", "ignored", "manual", "review", "unknown"] as const;
export type DeductionStatus = typeof DEDUCTION_STATUSES[number];
const keyOf = (productId: number, optionId: string | null) => JSON.stringify([productId, optionId]);
const positive = (value: number | null): value is number => value !== null && Number.isFinite(value) && value > 0;
const sameQuantity = (a: number, b: number) => Math.abs(a - b) <= 0.0000005;

function matchesUnits(line: DeductionLine, item: CostInventoryItem | undefined) {
  if (!item?.isActive || !item.unit || !positive(line.quantity)) return false;
  if (line.sourcePackageQuantity != null || line.sourcePackageUnit != null) {
    if (line.sourcePackageQuantity !== item.contentQuantity
      || line.sourcePackageUnit?.trim().toLowerCase() !== item.contentUnit?.trim().toLowerCase()) return false;
  }
  if (line.sourceQuantity == null && !line.sourceUnit) return true;
  if (!positive(line.sourceQuantity) || !line.sourceUnit) return false;
  const quantity = toManagedQuantity(line.sourceQuantity, line.sourceUnit, item);
  return quantity !== null && sameQuantity(quantity, line.quantity);
}

function directLine(mapping?: DeductionMapping): DeductionLine[] {
  return mapping?.inventoryItemId != null
    ? [{ ...mapping, inventoryItemId: mapping.inventoryItemId, quantity: mapping.multiplier }]
    : [];
}

export function createMenuDeduction(data: MenuCostData) {
  const mappings = new Map<string, DeductionMapping[]>();
  const kegs = Map.groupBy(data.kegs, (keg) => keg.productId);
  const items = new Map(data.inventory.map((item) => [item.id, item]));
  const menus = new Map(data.menus.map((menu) => [menu.id, menu]));
  const recipes = new Map(data.recipes.map((recipe) => [keyOf(recipe.productId, recipe.optionId), recipe]));
  const staleOptions = new Set<number>();
  const codes = new Set(data.deductionLegacyCodes);
  for (const mapping of data.mappings) {
    const key = keyOf(mapping.productId, mapping.optionId);
    const rows = mappings.get(key) ?? [];
    rows.push(mapping);
    mappings.set(key, rows);
    if (!mapping.archived && mapping.optionId !== null
      && !menus.get(mapping.productId)?.options.some((option) => option.id === mapping.optionId)) staleOptions.add(mapping.productId);
  }

  function target(menu: CostMenu, optionId: string | null) {
    const records = mappings.get(keyOf(menu.id, optionId)) ?? [];
    const current = records.filter((mapping) => !mapping.archived);
    const mapping = current.length === 1 ? current[0] : undefined;
    const kegLinks = optionId === null ? kegs.get(menu.id) ?? [] : [];
    const lines = mapping?.type === "direct" ? directLine(mapping) : mapping?.rows ?? [];
    const active = lines.filter((line) => line.active !== false);
    const ids = active.map((line) => line.inventoryItemId);
    let status: DeductionStatus = "unknown";

    if (data.deductionLegacyCodes !== undefined) {
      if (current.length > 1 || mapping?.active === false
        || (mapping?.codeSnapshot?.trim() && mapping.codeSnapshot.trim() !== (menu.code?.trim() ?? ""))
        || (!mapping && (records.length || (optionId === null && codes.has(menu.code?.trim() ?? ""))))) {
        status = "review";
      } else if (kegLinks.length) {
        const keg = kegLinks[0], item = items.get(keg.inventoryItemId);
        status = kegLinks.length === 1 && mapping?.type === "manual" && item?.isActive
          && item.unit.trim().toLowerCase() === "keg" && item.contentUnit?.trim().toLowerCase() === "ml"
          && positive(item.contentQuantity) && keg.unit.trim().toLowerCase() === "ml"
          && toManagedQuantity(keg.quantity, keg.unit, item) !== null ? "keg" : "review";
      } else if (!mapping) {
        status = optionId === null && menu.children.length ? "review" : "unlinked";
      } else if (mapping.type === "direct" || mapping.type === "recipe") {
        status = active.length && new Set(ids).size === ids.length
          && active.every((line) => matchesUnits(line, items.get(line.inventoryItemId))) ? mapping.type : "review";
        const recipe = recipes.get(keyOf(menu.id, optionId));
        if (status === "recipe" && recipe?.kind === "recipe" && active.some((line) =>
          compareDeductionLine(line, recipe.lines.find((ingredient) => ingredient.inventoryItemId === line.inventoryItemId),
            items.get(line.inventoryItemId)) !== "unchanged")) status = "review";
      } else if (mapping.type === "combo") {
        status = optionId === null && menu.children.length ? "combo" : "review";
      } else {
        status = mapping.type === "ignore" ? "ignored" : mapping.type === "manual" ? "manual" : "review";
      }
    }
    return { records, mapping, lines, active, kegLinks, status };
  }

  function statusFor(menu: CostMenu, optionId: string | null = null): DeductionStatus {
    const base = target(menu, optionId);
    if (optionId !== null || base.status === "unknown") return base.status;
    if (staleOptions.has(menu.id)) return "review";
    const options = menu.options.map((option) => target(menu, option.id));
    if (base.status === "combo") {
      const children = menu.children.map((child) => child.productId);
      // Nested or option-dependent children require the existing catalog validation.
      if (new Set(children).size !== children.length || children.some((id, index) => {
        const child = id === null ? undefined : menus.get(id);
        return !child || child.id === menu.id || !positive(menu.children[index].quantity) || child.options.length > 0
          || !["direct", "recipe", "ignored"].includes(target(child, null).status);
      })) return "review";
    }
    if (!options.length) return base.status;
    if (base.status === "unlinked" && options.every((option) => option.status === "unlinked")) return "unlinked";
    if (base.status === "ignored" && options.every((option) => option.status === "ignored")) return "ignored";
    if (!["ignored", "direct", "recipe"].includes(base.status)
      || options.some((option) => !["ignored", "direct", "recipe"].includes(option.status))) return "review";
    const baseItems = new Set(base.active.map((line) => line.inventoryItemId));
    return options.some((option) => option.active.some((line) => baseItems.has(line.inventoryItemId))) ? "review" : "option";
  }

  return { target, statusFor };
}

export type MenuDeduction = ReturnType<typeof createMenuDeduction>;

export function compareDeductionLine(
  before: DeductionLine | undefined, after: CostLineInput | undefined, item: CostInventoryItem | undefined,
): "existingOnly" | "unchanged" | "invalid" | "newLine" | "changed" {
  if (!after) return before?.active !== false && before ? "existingOnly" : "unchanged";
  if (!item?.isActive) return "invalid";
  const quantity = toManagedQuantity(after.quantity, after.unit, item);
  if (quantity === null || (before && before.active !== false && !matchesUnits(before, item))) return "invalid";
  if (!before || before.active === false) return "newLine";
  return sameQuantity(before.quantity, quantity) ? "unchanged" : "changed";
}
