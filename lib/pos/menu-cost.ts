// Theoretical menu cost from recipes and current purchase prices. Pure and shared by the
// screen (live preview) and the server (verification), so both always agree.
// Cost analysis only: nothing here is used by, or writes to, the inventory deduction path.

import { getOptionPreparationPolicy, isCurrentOptionSource, OPTION_SOURCES, optionSnapshotMatches, type OptionSource } from "./option-preparation.ts";

export type CostInventoryItem = {
  id: number;
  name: string | null;
  nameVi: string | null;
  code: string | null;
  part: string | null;
  // As filed on the stock screen. For the ingredient list only.
  category?: string | null;
  categoryVi?: string | null;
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
  // The basis of the cost at the time of verification: the price of one itemUnit, and the amount in itemUnit.
  verifiedUnitPrice?: number | null;
  verifiedManagedQuantity?: number | null;
  verifiedCost?: number | null;
};
// What a version states. "recipe": its ingredients; without any it says nothing about the cost. The other two
// have no ingredients and exist only as the confirmation of an owner or master, with the reason in note:
// "no_extra_cost" (an option that uses no additional ingredient) and "option_based" (a menu made of its options).
export type RecipeKind = "recipe" | "no_extra_cost" | "option_based";
export type CostRecipe = {
  id: number;
  kind: RecipeKind;
  targetType: "product" | "option";
  productId: number;
  optionId: string | null;
  version: number;
  note: string | null;
  savedAt: string;
  savedBy: string;
  // A person confirmed the recipe. Prices change later without undoing that; the cost of that
  // moment stays in verifiedUnitCost and is never shown as the current cost.
  verifiedAt: string | null;
  verifiedBy: string | null;
  verifiedUnitCost: number | null;
  lines: CostRecipeLine[];
};
// The existing deduction settings, read only.
export type DeductionMapping = {
  id?: number;
  targetType?: string;
  productId: number;
  optionId: string | null;
  type: string;
  inventoryItemId: number | null;
  multiplier: number;
  sourceQuantity: number | null;
  sourceUnit: string | null;
  sourcePackageQuantity?: number | null;
  sourcePackageUnit?: string | null;
  active?: boolean;
  archived?: boolean;
  codeSnapshot?: string | null;
  connectionManagedUnit?: string | null;
  version?: number | null;
  rows: DeductionLine[];
};
export type DeductionLine = {
  id?: number;
  managedUnitSnapshot?: string | null;
  inventoryItemId: number;
  quantity: number;
  sourceQuantity: number | null;
  sourceUnit: string | null;
  sourcePackageQuantity?: number | null;
  sourcePackageUnit?: string | null;
  active?: boolean;
  required?: boolean | null;
  version?: number | null;
};
export type KegLink = { id?: number; updatedAt?: string; savedPack?: number; productId: number; inventoryItemId: number; quantity: number; unit: string };
export type CostMenuOption = { id: string; name: string; group: string; price: number; identified?: false };
export type CostSetChild = { productId: number | null; name: string; quantity: number | null; code?: string | null; inactive?: boolean };
export type CostMenu = {
  id: number;
  posItemId: string | null;
  displayBranchId?: string | null;
  code: string | null;
  name: string;
  nameVi: string | null;
  category: string | null;
  price: number;
  options: CostMenuOption[];
  children: CostSetChild[];
  strictSet?: boolean;
};
export type MenuCostCoreData = {
  // "missing": the cost recipe tables are not installed yet; estimates still work, saving does not.
  storage: "ready" | "missing";
  menus: CostMenu[];
  inventory: CostInventoryItem[];
  mappings: DeductionMapping[];
  kegs: KegLink[];
  recipes: CostRecipe[];
  // Whether this user may verify. Only for what the screen offers; the server and the database decide.
  canVerify?: boolean;
  canApproveOptionRelations?: boolean;
  optionPreparations?: import("./option-preparation").OptionPreparationState[];
  displayClassifications?: import("./menu-display-classification").MenuDisplaySnapshot[];
  canManageDisplayClassifications?: boolean;
  connectionWrites?: boolean;
  // Present when the response includes inactive/archived settings and unresolved legacy codes.
  deductionLegacyCodes?: string[];
};
export type MenuCostData = MenuCostCoreData & {
  salesFrom: string;
  salesThrough: string;
  sales: SaleRow[] | null;
};
// Everything sold in the period, also what no menu can be found for.
export type SaleRow = {
  kind: "item" | "custom" | "unlinked_option";
  posItemId: string | null;
  code: string | null;
  name: string | null;
  quantity: number;
  amount: number;
};
// "uncertain": sales exist that may belong to this menu but do not carry its POS id.
export type MenuSale = { quantity: number; amount: number; uncertain: boolean };

export type LineIssue =
  | "missing_item"
  | "inactive_item"
  | "missing_price"
  | "invalid_quantity"
  | "unit_mismatch"
  | "package_conflict"
  | "conversion_changed"
  | "duplicate_item";
// About the recipe only. A price is not part of it.
export type RecipeStatus = "none" | "draft" | "needs_fix" | "verified";
export type CostBasis = "cost_recipe" | "direct" | "keg" | "combo" | "deduction_recipe" | "no_extra_cost" | "option_based" | "none";
export type CostReason =
  | "no_ingredients"
  | "deduction_only"
  | "option_based"
  | "option_based_empty"
  | "option_unconfirmed"
  | "ingredients_linked"
  | "set_no_cost"
  | "excluded"
  | "manual"
  | "unmapped"
  | "keg_overlap"
  | "mapping_unclear"
  | "set_incomplete"
  | "set_nested";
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
  // verified: a verified recipe at the very prices it was verified with.
  // current: a verified recipe, recalculated because a purchase price changed since.
  // by_option: confirmed that only the options have a cost. There is no number for the menu, least of all 0.
  level: "verified" | "current" | "estimate" | "partial" | "unavailable" | "by_option";
  reason: CostReason | null;
  recipe: CostRecipe | null;
  children: Array<CostSetChild & { cost: MenuCost | null; issue?: "nested" | "duplicate" | "identity" | "quantity" | "inactive" | "options" }>;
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

// Line by line: two changes that cancel out are still other prices.
export const pricesAsVerified = (recipe: CostRecipe, itemById: ReadonlyMap<number, CostInventoryItem>) =>
  Boolean(recipe.verifiedAt) && recipe.lines.every((line) =>
    typeof line.verifiedUnitPrice === "number" && line.verifiedUnitPrice === itemById.get(line.inventoryItemId)?.price);

const targetKey = (productId: number, optionId: string | null) => `${productId}:${optionId ?? ""}`;
const NO_LINES: LinesCost = { lines: [], total: null, known: 0, issueCount: 0, oldestPriceDate: null };

export function createMenuCosts(data: MenuCostCoreData | MenuCostData, now = Date.now()) {
  const itemById = new Map(data.inventory.map((item) => [item.id, item]));
  const menuById = new Map(data.menus.map((menu) => [menu.id, menu]));
  const recipeByKey = new Map(data.recipes.map((recipe) => [targetKey(recipe.productId, recipe.optionId), recipe]));
  const storedOptionIds = new Map<number, string[]>();
  for (const recipe of data.recipes) {
    if (recipe.optionId && (recipe.verifiedAt || recipe.lines.length)) {
      const stored = storedOptionIds.get(recipe.productId) ?? [];
      stored.push(recipe.optionId);
      storedOptionIds.set(recipe.productId, stored);
    }
  }
  const preparationByKey = new Map(data.optionPreparations?.map((state) =>
    [targetKey(state.context.productId, state.context.optionId), state]));
  const optionPreparation = (productId: number, optionId: string) => {
    const key = targetKey(productId, optionId);
    const state = preparationByKey.get(key);
    const current = Boolean(state && !state.stale && optionSnapshotMatches(state,
      recipeByKey.get(key) ?? null, recipeByKey.get(targetKey(productId, null)) ?? null));
    const relationCurrent = (source: OptionSource) => Boolean(state && current && isCurrentOptionSource(state, source, now));
    const verified = (Object.keys(OPTION_SOURCES) as OptionSource[]).some((source) => state?.sources[source]?.verified && relationCurrent(source));
    return { state, current, relationCurrent, verified };
  };
  const menuIds = new Set(data.menus.flatMap((menu) => (menu.posItemId ? [menu.posItemId] : [])));
  const saleById = new Map<string, SaleRow>(), unmatchedSales: SaleRow[] = [];
  for (const sale of ("sales" in data ? data.sales : null) ?? []) {
    if (sale.kind === "item" && sale.posItemId && menuIds.has(sale.posItemId)) saleById.set(sale.posItemId, sale);
    else unmatchedSales.push(sale);
  }
  const text = (value: string | null) => (value ?? "").normalize("NFC").trim().toLowerCase();
  const unmatchedKeys = new Set(unmatchedSales.filter((sale) => sale.kind === "item")
    .flatMap((sale) => [text(sale.code) && `code:${text(sale.code)}`, text(sale.name) && `name:${text(sale.name)}`]).filter(Boolean));
  const kegByProduct = new Map<number, KegLink[]>(), mappingByKey = new Map<string, DeductionMapping[]>();
  for (const keg of data.kegs) kegByProduct.set(keg.productId, [...(kegByProduct.get(keg.productId) ?? []), keg]);
  for (const mapping of data.mappings) {
    if (mapping.active === false || mapping.archived) continue;
    const key = targetKey(mapping.productId, mapping.optionId);
    mappingByKey.set(key, [...(mappingByKey.get(key) ?? []), {
      ...mapping, rows: mapping.rows.filter((row) => row.active !== false),
    }]);
  }
  const cache = new Map<string, MenuCost>();

  const mappingOf = (productId: number, optionId: string | null) => {
    const rows = mappingByKey.get(targetKey(productId, optionId)) ?? [];
    return rows.length === 1 ? rows[0] : null;
  };
  const isSet = (productId: number) =>
    isCostSet(menuById.get(productId), mappingByKey.get(targetKey(productId, null)) ?? []);

  // The stock links say that something is used here, so "no ingredient cost" cannot be true.
  const namesIngredients = (productId: number, optionId: string | null) =>
    (!optionId && kegByProduct.has(productId)) || (mappingByKey.get(targetKey(productId, optionId)) ?? []).some((mapping) =>
      (mapping.type === "direct" && mapping.inventoryItemId) || (mapping.type === "recipe" && mapping.rows.length > 0));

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

  function evaluate(productId: number, optionId: string | null = null): MenuCost {
    const key = targetKey(productId, optionId);
    const cached = cache.get(key);
    if (cached) return cached;
    const recipe = recipeByKey.get(key) ?? null;
    const base = { status: "none" as RecipeStatus, recipe: recipe && (recipe.lines.length || recipe.kind !== "recipe") ? recipe : null, children: [] };
    const unavailable = (reason: CostReason, basis: CostBasis = "none"): MenuCost =>
      ({ ...base, ...NO_LINES, basis, level: "unavailable", reason });
    const fromLines = (lines: LinesCost, basis: CostBasis, reason: CostReason | null): MenuCost => ({
      ...base, ...lines, basis, reason, total: reason ? null : lines.total,
      level: !reason && lines.total !== null ? "estimate" : lines.known > 0 ? "partial" : "unavailable",
    });

    const build = (): MenuCost => {
      if (!optionId && isSet(productId)) {
        // A set costs what its items cost. A recipe of its own would count them twice.
        // A set inside a set (or in itself) is never opened, whatever was calculated before: the
        // deduction does not accept it either. So nothing recurses and no order can matter.
        const menu = menuById.get(productId);
        const members = menu?.children ?? [];
        const children: MenuCost["children"] = members.map((child) => {
          const linked = child.productId === null ? undefined : menuById.get(child.productId);
          const nested = linked !== undefined && isSet(linked.id);
          if (menu?.strictSet) {
            const issue = costSetMemberIssue(child, members, linked, nested);
            if (issue) return { ...child, cost: null, issue };
          }
          return {
            ...child, cost: !linked || !positive(child.quantity) ? null
              : nested ? { ...unavailable("set_nested", "combo"), recipe: null } : evaluate(linked.id),
          };
        });
        // Which option goes into the set is not known, so a menu made of its options leaves the set open.
        const statuses = children.map((child) => (child.cost?.basis === "option_based" ? "none" : child.cost?.status ?? "none"));
        const complete = children.length > 0 && children.every((child) => typeof child.cost?.total === "number");
        const known = children.reduce((sum, child) => sum + (child.cost && child.quantity !== null ? child.quantity * child.cost.known : 0), 0);
        const dates = children.map((child) => child.cost?.oldestPriceDate ?? null);
        const status: RecipeStatus = statuses.length && statuses.every((value) => value === "verified") ? "verified"
          : statuses.includes("needs_fix") ? "needs_fix"
            : statuses.every((value) => value === "none") ? "none" : "draft";
        const levels = children.map((child) => child.cost?.level);
        return {
          status, recipe: null, children, basis: "combo", lines: [], known, total: complete ? known : null,
          issueCount: children.filter((child) => typeof child.cost?.total !== "number").length,
          oldestPriceDate: dates.length && dates.every(Boolean) ? (dates as string[]).toSorted()[0] : null,
          level: complete ? (status !== "verified" ? "estimate" : levels.every((level) => level === "verified") ? "verified" : "current") : known > 0 ? "partial" : "unavailable",
          reason: complete ? null : "set_incomplete",
        };
      }
      if (recipe?.verifiedAt && recipe.kind !== "recipe") {
        const refuted = (reason: CostReason): MenuCost => ({ ...unavailable(reason), status: "needs_fix" });
        if (isSet(productId)) return refuted("set_no_cost");
        if (namesIngredients(productId, optionId)) return refuted("ingredients_linked");
        if (optionId) return { ...base, ...NO_LINES, status: "verified", basis: "no_extra_cost", level: "verified", reason: null, total: 0 };
        // If no option costs anything either, the menu would be free: then one of the statements is wrong.
        const costly = (menuById.get(productId)?.options ?? []).some((option) => recipeByKey.get(targetKey(productId, option.id))?.kind !== "no_extra_cost");
        return costly ? { ...base, ...NO_LINES, status: "verified", basis: "option_based", level: "by_option", reason: "option_based" } : refuted("option_based_empty");
      }
      if (recipe?.lines.length) {
        const lines = evaluateLines(recipe.lines, itemById);
        const result = fromLines(lines, "cost_recipe", null);
        // A missing price leaves the cost open, but says nothing against a verified recipe.
        const recipeIssue = lines.lines.some((line) => line.issue && !(recipe.verifiedAt && line.issue === "missing_price"));
        if (recipeIssue) return { ...result, status: "needs_fix" };
        if (!recipe.verifiedAt) return { ...result, status: "draft" };
        return { ...result, status: "verified", level: lines.total === null ? result.level : pricesAsVerified(recipe, itemById) ? "verified" : "current" };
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
        return unavailable(optionBased ? "option_unconfirmed" : "excluded");
      }
      return unavailable(mapping.type === "manual" ? "manual" : "mapping_unclear");
    };
    const result = build();
    const isManagedOption = optionId && !("sales" in data)
      && (preparationByKey.has(key) || getOptionPreparationPolicy(productId, menuById.get(productId)?.posItemId ?? null));
    if (isManagedOption && result.status === "verified" && !optionPreparation(productId, optionId).verified) {
      result.status = "needs_fix";
    }
    cache.set(key, result);
    return result;
  }

  return {
    itemById, menuById, evaluate, mappingLines, namesIngredients, isSet, optionPreparation,
    missingManagedOption: (menu: CostMenu) => !("sales" in data) && getOptionPreparationPolicy(menu.id, menu.posItemId)
      && (storedOptionIds.get(menu.id) ?? []).some((id) => !menu.options.some((option) => option.id === id)),
    recipeOf: (productId: number, optionId: string | null) => recipeByKey.get(targetKey(productId, optionId)) ?? null,
    unmatchedSales,
    saleOf: (menu: CostMenu): MenuSale | null => {
      const sale = menu.posItemId ? saleById.get(menu.posItemId) : undefined;
      const uncertain = !menu.posItemId || unmatchedKeys.has(`code:${text(menu.code)}`) || unmatchedKeys.has(`name:${text(menu.name)}`);
      return sale || uncertain ? { quantity: sale?.quantity ?? 0, amount: sale?.amount ?? 0, uncertain } : null;
    },
  };
}
export type MenuCosts = ReturnType<typeof createMenuCosts>;

export type MenuStatus = RecipeStatus | "partly_verified" | "excluded";
// Every option, the ones with a cost basis first. One without a basis is an open question, not a zero.
export const menuOptions = (costs: MenuCosts, menu: CostMenu) => menu.options
  .map((option) => ({ option, cost: costs.evaluate(menu.id, option.id) }))
  .toSorted((a, b) => Number(b.cost.basis !== "none") - Number(a.cost.basis !== "none"));
// The menu as a whole: the menu itself and all of its options. "verified" needs every one of them. That the
// menu is excluded from the deduction does not settle its own cost: that takes a recipe or a confirmation.
export function menuStatus(costs: MenuCosts, menu: CostMenu): MenuStatus {
  if (costs.missingManagedOption(menu)) return "needs_fix";
  const cost = costs.evaluate(menu.id), options = menuOptions(costs, menu).map((row) => row.cost.status);
  const statuses = [cost.status, ...options];
  if (statuses.includes("needs_fix")) return "needs_fix";
  if (statuses.includes("verified")) return statuses.every((status) => status === "verified") ? "verified" : "partly_verified";
  if (statuses.includes("draft")) return "draft";
  return cost.reason === "excluded" ? "excluded" : "none";
}

export function isCostSet(menu: CostMenu | undefined, mappings: DeductionMapping[]) {
  return Boolean(menu?.strictSet)
    || mappings.some((mapping) => mapping.type === "combo" && mapping.active !== false && !mapping.archived);
}

export function costSetMemberIssue(
  child: CostSetChild, members: CostSetChild[], linked: CostMenu | undefined, nested: boolean,
): MenuCost["children"][number]["issue"] {
  if (child.inactive) return "inactive";
  if (!linked) return "identity";
  if (nested) return "nested";
  if (!positive(child.quantity)) return "quantity";
  if (members.filter((member) => member.productId === linked.id).length > 1) return "duplicate";
  if (linked.options.length) return "options";
}
