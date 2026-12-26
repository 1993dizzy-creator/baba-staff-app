// Theoretical menu cost from recipes and current purchase prices. Pure and shared by the
// screen (live preview) and the server (verification), so both always agree.
// Cost analysis only: nothing here is used by, or writes to, the inventory deduction path.

export type CostInventoryItem = {
  id: number;
  name: string | null;
  nameVi: string | null;
  code: string | null;
  part: string | null;
  unit: string;
  price: number | null;
  contentQuantity: number | null;
  contentUnit: string | null;
  isActive: boolean;
  priceDate: string | null;
};
export type CostLineInput = { inventoryItemId: number; quantity: number; unit: string };
export type CostRecipeLine = CostLineInput & {
  itemName?: string | null;
  itemUnit: string;
  itemContentQuantity: number | null;
  itemContentUnit: string | null;
};
export type CostRecipe = {
  id: number;
  targetType: "product" | "option";
  productId: number;
  optionId: string | null;
  version: number;
  note: string | null;
  savedAt: string;
  savedBy: string;
  verifiedAt: string | null;
  verifiedBy: string | null;
  verifiedUnitCost: number | null;
  lines: CostRecipeLine[];
};
// The existing deduction settings, read only.
export type DeductionMapping = {
  productId: number;
  optionId: string | null;
  type: string;
  inventoryItemId: number | null;
  multiplier: number;
  sourceQuantity: number | null;
  sourceUnit: string | null;
  rows: Array<{ inventoryItemId: number; quantity: number; sourceQuantity: number | null; sourceUnit: string | null }>;
};
export type KegLink = { productId: number; inventoryItemId: number; quantity: number; unit: string };
export type CostMenuOption = { id: string; name: string; group: string; price: number };
export type CostMenu = {
  id: number;
  posItemId: string | null;
  code: string | null;
  name: string;
  nameVi: string | null;
  category: string | null;
  price: number;
  options: CostMenuOption[];
  children: Array<{ productId: number | null; name: string; quantity: number }>;
};
export type MenuCostData = {
  // "missing": the cost recipe tables are not installed yet; estimates still work, saving does not.
  storage: "ready" | "missing";
  salesFrom: string;
  salesThrough: string;
  menus: CostMenu[];
  inventory: CostInventoryItem[];
  mappings: DeductionMapping[];
  kegs: KegLink[];
  recipes: CostRecipe[];
  sales: Array<{ posItemId: string; quantity: number; amount: number }> | null;
};

export type LineIssue =
  | "missing_item"
  | "inactive_item"
  | "missing_price"
  | "invalid_quantity"
  | "unit_mismatch"
  | "package_conflict"
  | "conversion_changed"
  | "duplicate_item";
export type RecipeStatus = "none" | "draft" | "needs_fix" | "verified";
export type CostBasis = "cost_recipe" | "direct" | "keg" | "combo" | "deduction_recipe" | "none";
export type CostReason =
  | "no_ingredients"
  | "deduction_only"
  | "option_based"
  | "excluded"
  | "manual"
  | "unmapped"
  | "keg_overlap"
  | "mapping_unclear"
  | "set_incomplete";
export type EvaluatedLine = CostLineInput & {
  item: CostInventoryItem | null;
  // In the unit the item is bought and priced in.
  managedQuantity: number | null;
  cost: number | null;
  issue: LineIssue | null;
};
export type LinesCost = {
  lines: EvaluatedLine[];
  // Only when every line is certain. A partial sum is never a total.
  total: number | null;
  known: number;
  issueCount: number;
  oldestPriceDate: string | null;
};
export type MenuCost = LinesCost & {
  status: RecipeStatus;
  basis: CostBasis;
  level: "verified" | "estimate" | "partial" | "unavailable";
  reason: CostReason | null;
  recipe: CostRecipe | null;
  children: Array<{ productId: number | null; name: string; quantity: number; cost: MenuCost | null }>;
};

const METRIC: Record<string, { kind: "mass" | "volume"; base: number }> = {
  g: { kind: "mass", base: 1 },
  gr: { kind: "mass", base: 1 },
  kg: { kind: "mass", base: 1000 },
  ml: { kind: "volume", base: 1 },
  l: { kind: "volume", base: 1000 },
  "lít": { kind: "volume", base: 1000 },
  lit: { kind: "volume", base: 1000 },
};
const unitKey = (unit: string | null | undefined) => (unit ?? "").normalize("NFC").trim().toLowerCase();
export const metricOf = (unit: string | null | undefined) => METRIC[unitKey(unit)] ?? null;
const positive = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;
const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * 1e-9;

function packageOf(item: Pick<CostInventoryItem, "unit" | "contentQuantity" | "contentUnit">) {
  const metric = metricOf(item.contentUnit);
  return metric && positive(item.contentQuantity) ? { ...metric, amount: item.contentQuantity * metric.base } : null;
}
// "g" with "2.5 g per unit" does not say whether the price is for 1 g or for 2.5 g.
function hasPackageConflict(item: CostInventoryItem) {
  const managed = metricOf(item.unit), content = packageOf(item);
  return Boolean(managed && content && (managed.kind !== content.kind || !close(managed.base, content.amount)));
}

// The units a person can enter for this item: its own unit, and g/kg or ml/L when known.
export function unitChoices(item: CostInventoryItem): string[] {
  const kind = metricOf(item.unit)?.kind ?? packageOf(item)?.kind;
  const metric = kind === "mass" ? ["g", "kg"] : kind === "volume" ? ["ml", "L"] : [];
  return metricOf(item.unit) ? metric : [item.unit, ...metric];
}
export const isUnitChoice = (item: CostInventoryItem, unit: string) =>
  unitKey(unit) === unitKey(item.unit) || unitChoices(item).some((choice) => unitKey(choice) === unitKey(unit));

export function toManagedQuantity(quantity: number, unit: string, item: CostInventoryItem): number | null {
  if (unitKey(unit) && unitKey(unit) === unitKey(item.unit)) return quantity;
  const used = metricOf(unit), managed = metricOf(item.unit), content = packageOf(item);
  if (!used) return null;
  if (managed) return managed.kind === used.kind ? (quantity * used.base) / managed.base : null;
  return content && content.kind === used.kind ? (quantity * used.base) / content.amount : null;
}

export function evaluateLines(
  lines: Array<CostLineInput & Partial<CostRecipeLine>>,
  itemById: ReadonlyMap<number, CostInventoryItem>
): LinesCost {
  const seen = new Set<number>();
  const evaluated = lines.map((line): EvaluatedLine => {
    const item = itemById.get(line.inventoryItemId) ?? null;
    const duplicate = seen.has(line.inventoryItemId);
    seen.add(line.inventoryItemId);
    const result = (issue: LineIssue | null, managedQuantity: number | null = null, cost: number | null = null) => ({
      inventoryItemId: line.inventoryItemId, quantity: line.quantity, unit: line.unit, item, managedQuantity, cost, issue,
    });
    if (!item) return result("missing_item");
    if (duplicate) return result("duplicate_item");
    if (!positive(line.quantity)) return result("invalid_quantity");
    if (hasPackageConflict(item)) return result("package_conflict");
    const managed = toManagedQuantity(line.quantity, line.unit, item);
    if (managed === null) return result("unit_mismatch");
    // A saved line whose item was changed since then: the entered amount may mean something else now.
    if (line.itemUnit !== undefined && (line.itemUnit !== item.unit
      || (line.itemContentQuantity ?? null) !== item.contentQuantity || (line.itemContentUnit ?? null) !== item.contentUnit)) {
      return result("conversion_changed", managed);
    }
    // 0 is "not registered", never "free".
    if (!positive(item.price)) return result("missing_price", managed);
    return result(item.isActive ? null : "inactive_item", managed, managed * item.price);
  });
  const known = evaluated.reduce((sum, line) => sum + (line.cost ?? 0), 0);
  const issueCount = evaluated.filter((line) => line.issue).length;
  const priced = evaluated.filter((line) => line.cost !== null);
  const dates = priced.map((line) => line.item?.priceDate ?? null);
  return {
    lines: evaluated, known, issueCount,
    total: evaluated.length > 0 && issueCount === 0 ? known : null,
    // One unknown date makes the "prices as of" date unknown.
    oldestPriceDate: dates.length && dates.every(Boolean) ? (dates as string[]).toSorted()[0] : null,
  };
}

const targetKey = (productId: number, optionId: string | null) => `${productId}:${optionId ?? ""}`;
const NO_LINES: LinesCost = { lines: [], total: null, known: 0, issueCount: 0, oldestPriceDate: null };

export function createMenuCosts(data: MenuCostData) {
  const itemById = new Map(data.inventory.map((item) => [item.id, item]));
  const menuById = new Map(data.menus.map((menu) => [menu.id, menu]));
  const recipeByKey = new Map(data.recipes.map((recipe) => [targetKey(recipe.productId, recipe.optionId), recipe]));
  const saleById = new Map((data.sales ?? []).map((sale) => [sale.posItemId, sale]));
  const kegByProduct = new Map<number, KegLink[]>(), mappingByKey = new Map<string, DeductionMapping[]>();
  for (const keg of data.kegs) kegByProduct.set(keg.productId, [...(kegByProduct.get(keg.productId) ?? []), keg]);
  for (const mapping of data.mappings) {
    const key = targetKey(mapping.productId, mapping.optionId);
    mappingByKey.set(key, [...(mappingByKey.get(key) ?? []), mapping]);
  }
  const cache = new Map<string, MenuCost>();

  const mappingOf = (productId: number, optionId: string | null) => {
    const rows = mappingByKey.get(targetKey(productId, optionId)) ?? [];
    return rows.length === 1 ? rows[0] : null;
  };
  const isSet = (productId: number) =>
    (mappingByKey.get(targetKey(productId, null)) ?? []).some((mapping) => mapping.type === "combo");

  // Ingredients the existing deduction settings name. Used for an estimate and as a copy source.
  function mappingLines(productId: number, optionId: string | null): CostLineInput[] {
    const mapping = mappingOf(productId, optionId);
    const kegs = optionId ? [] : kegByProduct.get(productId) ?? [];
    const line = (inventoryItemId: number, managed: number, quantity: number | null, unit: string | null): CostLineInput =>
      positive(quantity) && unit
        ? { inventoryItemId, quantity, unit }
        : { inventoryItemId, quantity: managed, unit: itemById.get(inventoryItemId)?.unit ?? "" };
    if (kegs.length) return kegs.map((keg) => ({ inventoryItemId: keg.inventoryItemId, quantity: keg.quantity, unit: keg.unit }));
    if (mapping?.type === "direct" && mapping.inventoryItemId) {
      return [line(mapping.inventoryItemId, mapping.multiplier, mapping.sourceQuantity, mapping.sourceUnit)];
    }
    return mapping?.type === "recipe"
      ? mapping.rows.map((row) => line(row.inventoryItemId, row.quantity, row.sourceQuantity, row.sourceUnit)) : [];
  }

  function evaluate(productId: number, optionId: string | null = null, insideSet = false): MenuCost {
    const key = targetKey(productId, optionId);
    const cached = cache.get(key);
    if (cached) return cached;
    const recipe = recipeByKey.get(key) ?? null;
    const base = { status: "none" as RecipeStatus, recipe: recipe?.lines.length ? recipe : null, children: [] };
    const unavailable = (reason: CostReason, basis: CostBasis = "none"): MenuCost =>
      ({ ...base, ...NO_LINES, basis, level: "unavailable", reason });
    const fromLines = (lines: LinesCost, basis: CostBasis, reason: CostReason | null): MenuCost => ({
      ...base, ...lines, basis, reason, total: reason ? null : lines.total,
      level: !reason && lines.total !== null ? "estimate" : lines.known > 0 ? "partial" : "unavailable",
    });

    const build = (): MenuCost => {
      if (!optionId && isSet(productId)) {
        if (insideSet) return unavailable("set_incomplete", "combo");
        // A set costs what its items cost. A recipe of its own would count them twice.
        const children = (menuById.get(productId)?.children ?? []).map((child) => ({
          ...child, cost: child.productId ? evaluate(child.productId, null, true) : null,
        }));
        const statuses = children.map((child) => child.cost?.status ?? "none");
        const complete = children.length > 0 && children.every((child) => typeof child.cost?.total === "number");
        const known = children.reduce((sum, child) => sum + child.quantity * (child.cost?.known ?? 0), 0);
        const dates = children.map((child) => child.cost?.oldestPriceDate ?? null);
        const status: RecipeStatus = statuses.length && statuses.every((value) => value === "verified") ? "verified"
          : statuses.includes("needs_fix") ? "needs_fix"
            : statuses.every((value) => value === "none") ? "none" : "draft";
        return {
          status, recipe: null, children, basis: "combo", lines: [], known, total: complete ? known : null,
          issueCount: children.filter((child) => typeof child.cost?.total !== "number").length,
          oldestPriceDate: dates.length && dates.every(Boolean) ? (dates as string[]).toSorted()[0] : null,
          level: complete ? (status === "verified" ? "verified" : "estimate") : known > 0 ? "partial" : "unavailable",
          reason: complete ? null : "set_incomplete",
        };
      }
      if (recipe?.lines.length) {
        const lines = evaluateLines(recipe.lines, itemById);
        const result = fromLines(lines, "cost_recipe", null);
        if (lines.total === null) return { ...result, status: "needs_fix" };
        return recipe.verifiedAt ? { ...result, status: "verified", level: "verified" } : { ...result, status: "draft" };
      }
      const candidates = mappingByKey.get(key) ?? [], mapping = mappingOf(productId, optionId);
      if (candidates.length > 1) return unavailable("mapping_unclear");
      const kegs = optionId ? [] : kegByProduct.get(productId) ?? [];
      if (kegs.length) {
        // Two links to beer for one menu: which of them is the real use is not known.
        if (kegs.length > 1 || mapping?.type === "direct" || mapping?.type === "recipe") return unavailable("keg_overlap", "keg");
        return fromLines(evaluateLines(mappingLines(productId, null), itemById), "keg", null);
      }
      if (!mapping) return unavailable("unmapped");
      if (mapping.type === "direct") {
        return mapping.inventoryItemId ? fromLines(evaluateLines(mappingLines(productId, optionId), itemById), "direct", null)
          : unavailable("no_ingredients", "direct");
      }
      if (mapping.type === "recipe") {
        // Deduction recipes only name the tracked ingredients, so their sum is never the whole cost.
        return mapping.rows.length
          ? fromLines(evaluateLines(mappingLines(productId, optionId), itemById), "deduction_recipe", "deduction_only")
          : unavailable("no_ingredients", "deduction_recipe");
      }
      if (mapping.type === "ignore") {
        const optionBased = !optionId && (menuById.get(productId)?.options ?? []).some((option) =>
          recipeByKey.get(targetKey(productId, option.id))?.lines.length
          || ["direct", "recipe"].includes(mappingOf(productId, option.id)?.type ?? ""));
        return unavailable(optionBased ? "option_based" : "excluded");
      }
      return unavailable(mapping.type === "manual" ? "manual" : "mapping_unclear");
    };
    const result = build();
    // The nested answer for a set inside a set is only valid there.
    if (!(insideSet && isSet(productId))) cache.set(key, result);
    return result;
  }

  return {
    itemById, menuById, evaluate, mappingLines, isSet,
    recipeOf: (productId: number, optionId: string | null) => recipeByKey.get(targetKey(productId, optionId)) ?? null,
    saleOf: (menu: CostMenu) => (menu.posItemId ? saleById.get(menu.posItemId) : undefined) ?? null,
  };
}
export type MenuCosts = ReturnType<typeof createMenuCosts>;

export type MenuStatus = RecipeStatus | "excluded";
// The options that decide the cost of a menu whose own line uses no stock.
export const costOptions = (costs: MenuCosts, menu: CostMenu) => menu.options
  .map((option) => ({ option, cost: costs.evaluate(menu.id, option.id) }))
  .filter(({ cost }) => cost.recipe || cost.basis !== "none");
export function menuStatus(costs: MenuCosts, menu: CostMenu): MenuStatus {
  const cost = costs.evaluate(menu.id);
  if (cost.status !== "none") return cost.status;
  if (cost.reason === "excluded") return "excluded";
  if (cost.reason !== "option_based") return "none";
  const statuses = costOptions(costs, menu).map((row) => row.cost.status);
  if (statuses.length && statuses.every((status) => status === "verified")) return "verified";
  if (statuses.includes("needs_fix")) return "needs_fix";
  return statuses.every((status) => status === "none") ? "none" : "draft";
}
