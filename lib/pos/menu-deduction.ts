import { metricOf, toManagedQuantity, type CostInventoryItem, type CostLineInput, type CostMenu, type DeductionLine, type DeductionMapping, type MenuCostCoreData } from "./menu-cost.ts";
import { recipeQuantity } from "./recipe-quantity.ts";
import { directConnectionQuantity } from "./menu-connection.ts";

export const DEDUCTION_STATUSES = ["unlinked", "recipe", "direct", "keg", "combo", "option", "ignored", "manual", "review", "unknown"] as const;
export type DeductionStatus = typeof DEDUCTION_STATUSES[number];
const keyOf = (productId: number, optionId: string | null) => JSON.stringify([productId, optionId]);
const positive = (value: number | null): value is number => value !== null && Number.isFinite(value) && value > 0;
const unitKey = (value: string) => value.normalize("NFC").trim().toLowerCase();
const metricUnit = (metric: NonNullable<ReturnType<typeof metricOf>>) => metric.kind === "mass" ? "g" : "ml";

export function deductionPackage(quantity: number | null, unit: string | null) {
  const metric = metricOf(unit);
  if (!positive(quantity) || !metric) return null;
  const [digits, exponent = "0"] = String(quantity).split("e");
  const normalized = Number(`${digits}e${Number(exponent) + (metric.base === 1000 ? 3 : 0)}`);
  return Number.isFinite(normalized) ? { quantity: normalized, unit: metricUnit(metric) } : null;
}

export function managedUnitKey(unit: string) {
  const metric = metricOf(unit);
  if (!metric) return unitKey(unit);
  if (metric.base === 1) return metricUnit(metric);
  return metric.kind === "mass" ? "kg" : "l";
}

export function deductionRecipeQuantity(quantity: number, unit: string, item: CostInventoryItem) {
  if (unitKey(unit) && unitKey(unit) === unitKey(item.unit)) return recipeQuantity(quantity);
  const used = metricOf(unit), managed = metricOf(item.unit);
  if (!used) return null;
  if (managed) return managed.kind === used.kind ? recipeQuantity(quantity, managed.base, used.base) : null;
  const pack = deductionPackage(item.contentQuantity, item.contentUnit);
  return pack?.unit === metricUnit(used) ? recipeQuantity(quantity, pack.quantity, used.base) : null;
}

function matchesUnits(line: DeductionLine, item: CostInventoryItem | undefined, requirePackage = true) {
  if (!item?.isActive || !item.unit || !positive(line.quantity)) return false;
  if (line.managedUnitSnapshot != null && line.managedUnitSnapshot !== managedUnitKey(item.unit)) return false;
  if (line.sourceQuantity == null && !line.sourceUnit && line.sourcePackageQuantity == null && !line.sourcePackageUnit) {
    return recipeQuantity(line.quantity) === line.quantity;
  }
  if (!positive(line.sourceQuantity) || !line.sourceUnit) return false;
  if (requirePackage) {
    const pack = deductionPackage(item.contentQuantity, item.contentUnit);
    if (!pack || line.sourcePackageQuantity !== pack.quantity
      || !line.sourcePackageUnit || unitKey(line.sourcePackageUnit) !== pack.unit
      || unitKey(line.sourceUnit) !== pack.unit) return false;
  } else {
    if (!positive(line.sourcePackageQuantity ?? null) || !line.sourcePackageUnit
      || line.sourcePackageQuantity !== item.contentQuantity
      || line.sourcePackageUnit?.trim().toLowerCase() !== item.contentUnit?.trim().toLowerCase()) return false;
  }
  if (requirePackage) return deductionRecipeQuantity(line.sourceQuantity, line.sourceUnit, item) === line.quantity;
  return directConnectionQuantity(line.sourceQuantity, line.sourceUnit, item.unit, item.contentQuantity, item.contentUnit) === line.quantity;
}

function directLine(mapping?: DeductionMapping): DeductionLine[] {
  return mapping?.inventoryItemId != null
    ? [{ ...mapping, inventoryItemId: mapping.inventoryItemId, quantity: mapping.multiplier,
      managedUnitSnapshot: mapping.connectionManagedUnit ? managedUnitKey(mapping.connectionManagedUnit) : null }]
    : [];
}

export function createMenuDeduction(data: MenuCostCoreData) {
  const mappings = new Map<string, DeductionMapping[]>();
  const kegs = Map.groupBy(data.kegs, (keg) => keg.productId);
  const items = new Map(data.inventory.map((item) => [item.id, item]));
  const menus = new Map(data.menus.map((menu) => [menu.id, menu]));
  const staleOptions = new Set<number>();
  const unmatchedOptionRecords = new Set<number>();
  const codes = new Set(data.deductionLegacyCodes);
  for (const mapping of data.mappings) {
    const key = keyOf(mapping.productId, mapping.optionId);
    const rows = mappings.get(key) ?? [];
    rows.push(mapping);
    mappings.set(key, rows);
    if (mapping.optionId !== null && !menus.get(mapping.productId)?.options.some((option) => option.id === mapping.optionId)) {
      unmatchedOptionRecords.add(mapping.productId);
      if (!mapping.archived) staleOptions.add(mapping.productId);
    }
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
          && (keg.savedPack === undefined || keg.savedPack === item.contentQuantity)
          && toManagedQuantity(keg.quantity, keg.unit, item) !== null ? "keg" : "review";
      } else if (!mapping) {
        status = optionId === null && menu.children.length ? "review" : "unlinked";
      } else if (mapping.type === "direct" || mapping.type === "recipe") {
        status = active.length && new Set(ids).size === ids.length
          && active.every((line) => matchesUnits(line, items.get(line.inventoryItemId), mapping.type === "recipe")) ? mapping.type : "review";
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
    if (menu.strictSet && base.status !== "combo") return "review";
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
    if (isOptionContainer(menu) && options.every((option) => option.status === "ignored")) return "review";
    if (base.status === "ignored" && options.every((option) => option.status === "ignored")) return "ignored";
    if (!["ignored", "direct", "recipe"].includes(base.status)
      || options.some((option) => !["ignored", "direct", "recipe"].includes(option.status))) return "review";
    const baseItems = new Set(base.active.map((line) => line.inventoryItemId));
    return options.some((option) => option.active.some((line) => baseItems.has(line.inventoryItemId))) ? "review" : "option";
  }

  function canSaveOption(menu: CostMenu, optionId: string) {
    if (!menu.code || unmatchedOptionRecords.has(menu.id) || kegs.has(menu.id)
      || menu.options.some((option) => option.identified === false)) return false;
    const ids = menu.options.map((option) => option.id);
    if (!ids.includes(optionId) || new Set(ids).size !== ids.length) return false;
    return [null, ...ids].every((id) => {
      const { records, mapping } = target(menu, id);
      return records.length === 1 && mapping?.active === true && mapping.codeSnapshot === menu.code
        && (mapping.targetType === undefined || mapping.targetType === (id === null ? "product" : "option"))
        && mapping.type === (id === optionId ? "recipe" : "ignore");
    });
  }

  function isOptionContainer(menu: CostMenu) {
    return menu.options.length > 0 && menu.price === 0 && target(menu, null).status === "ignored";
  }

  return { target, statusFor, canSaveOption, isOptionContainer, hasStaleOptions: (menu: CostMenu) => staleOptions.has(menu.id) };
}

export type MenuDeduction = ReturnType<typeof createMenuDeduction>;

// The list and detail RPC emit the same fields; JSON key order is not a version.
export const deductionSnapshotKey = (records: DeductionMapping[]) => JSON.stringify(records, [
  "id", "productId", "optionId", "targetType", "type", "inventoryItemId", "multiplier", "sourceQuantity", "sourceUnit",
  "sourcePackageQuantity", "sourcePackageUnit", "managedUnitSnapshot", "active", "archived", "version", "required", "quantity", "codeSnapshot", "rows",
]);

export function compareDeductionLine(
  before: DeductionLine | undefined, after: CostLineInput | undefined, item: CostInventoryItem | undefined,
): "existingOnly" | "unchanged" | "invalid" | "newLine" | "changed" {
  if (!after) return before?.active !== false && before ? "existingOnly" : "unchanged";
  if (!item?.isActive) return "invalid";
  const quantity = deductionRecipeQuantity(after.quantity, after.unit, item);
  if (quantity === null || (before && before.active !== false && !matchesUnits(before, item))) return "invalid";
  if (!before || before.active === false) return "newLine";
  const usesPackage = !metricOf(item.unit) && unitKey(item.unit) !== unitKey(after.unit);
  const source = usesPackage ? deductionPackage(after.quantity, after.unit) : null;
  if (usesPackage && !source) return "invalid";
  if (source ? before.sourceQuantity !== source.quantity || before.sourceUnit !== source.unit : before.sourceQuantity != null) return "changed";
  return before.quantity === quantity ? "unchanged" : "changed";
}
