import type { CostInventoryItem } from "./menu-cost.ts";
import { deductionRecipeQuantity } from "./menu-deduction.ts";
import { recipeQuantity } from "./recipe-quantity.ts";
import {
  hasOptionSignal, identifyProductLine, identifyReceiptOption, parentReference, receiptLine, referencesParent,
  type CatalogProduct, type ReceiptEvidence, type ReceiptLine, type ReviewReason,
} from "./isolated-option-identity.ts";

type InventoryBasis = Pick<CostInventoryItem, "unit" | "contentQuantity" | "contentUnit">;
type Version = { id: number; version: number };
type RecipeRef = { mapping: Version; recipe: Version };
type Recipe = Version & {
  mapping: Version;
  active: boolean;
  semantic: "base" | "increment" | "complete_serving" | "set_component";
  ingredients: readonly { inventoryItemId: number; basis: InventoryBasis; quantity: number; unit: string }[];
};
type OptionRecipe = { optionId: string; recipe: RecipeRef };

type PlanContract = { productId: number; policyVersion: number; parent: Version } & (
  | { kind: "kitchen"; base: RecipeRef; increments: readonly OptionRecipe[] }
  | { kind: "bar"; parentMapping: "ignore"; completeServings: readonly OptionRecipe[] }
  | { kind: "set"; components: readonly { productId: number; recipe: RecipeRef }[] }
);

type ProductScope = { provider: string; productId: number; posItemId: string; catalogVersion: number };
type Policy = ProductScope & { version: number; kind: PlanContract["kind"]; approved: boolean; active: boolean };
type Mapping = ProductScope & Version & {
  optionId: string | null;
  kind: "recipe" | "ignore" | "combo";
  active: boolean;
  recipe: Version | null;
};

type ProvedRow = { ref: string; productId: number; optionId: string | null; recipe: RecipeRef };
type Proof = Version & ProductScope & {
  kind: "split_selection" | "explicit_components";
  source: ReceiptEvidence["source"];
  approved: boolean;
  active: boolean;
  receiptId: number;
  revision: string;
  parentRef: string;
  parentMapping: Version;
  policyVersion: number;
  rows: readonly (ProvedRow & { quantity: number | string })[];
};

// Supplied by an independent, trusted snapshot reader. Requests carry references
// only; they cannot introduce mappings, ingredients or an approved proof here.
export type PlanEvidence = {
  businessDate: string;
  policies: readonly Policy[];
  mappings: readonly Mapping[];
  recipes: readonly Recipe[];
  inventory: readonly CostInventoryItem[];
  proofs: readonly Proof[];
};

export type DeductionEvidence = ReceiptEvidence & {
  lifecycle: {
    intent: "initial" | "edit" | "cancel" | "reprocess";
    paymentStatus: number;
    canceled: boolean;
    previouslyApplied: boolean;
    revision: string;
    expectedRevision: string;
  };
  splitSelection?: Version;
  explicitComponents?: Version;
};

type PlanReview = ReviewReason | "receipt_lifecycle" | "plan_contract" | "quantity"
  | "recipe_evidence" | "selection_quantity" | "selection_evidence" | "duplicate_option"
  | "set_members" | "set_option_dependency" | "set_child_evidence";
type Usage = { inventoryItemId: number; managedUnit: string; quantity: number };
type Plan =
  | { status: "review"; reason: PlanReview }
  | { status: "planned"; scope: "parent_line"; parentRef: string; usage: Usage[] };
type RecipeUse = { recipe: Recipe; sales: bigint };
const review = (reason: PlanReview): Extract<Plan, { status: "review" }> => ({ status: "review", reason });

const scale = BigInt(10000);
const scaledSale = scale * scale;
const scaledUsage = scaledSale * scale;

// Accept exact positive sale quantities at the supported scale. An uncertain
// fraction must not become a valid selection through rounding.
function exactQuantity(value: ReceiptLine["quantity"]): bigint | null {
  const text = String(value).trim();
  if (!/^\+?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)
    || (text.split(".")[1] ?? "").replace(/0+$/, "").length > 4) return null;
  const stored = recipeQuantity(value);
  return stored === null ? null : BigInt(Math.round(stored * Number(scale)));
}

function childrenOf(evidence: ReceiptEvidence, ref: string) {
  return evidence.lines.filter((line) => line.receipt_id === evidence.receiptId && referencesParent(line, ref));
}

function hasUnassignedOption(evidence: ReceiptEvidence) {
  return evidence.lines.some((line) => {
    if (line.receipt_id !== evidence.receiptId || !hasOptionSignal(line) || line.is_canceled || line.is_excluded) return false;
    const link = parentReference(line);
    if (!link.valid || !link.value || link.value === line.ref_detail_id?.trim()) return true;
    const parent = receiptLine(evidence, link.value);
    return parent.status === "review" || parent.line.is_option !== false;
  });
}

const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;
const sameVersion = (a: Version | null | undefined, b: Version | null | undefined) =>
  Boolean(a && b && positiveInteger(a.id) && positiveInteger(a.version) && a.id === b.id && a.version === b.version);
const sameRecipe = (a: RecipeRef | undefined, b: RecipeRef) =>
  sameVersion(a?.mapping, b.mapping) && sameVersion(a?.recipe, b.recipe);
const sameScope = (scope: ProductScope, product: CatalogProduct) =>
  scope.provider === product.source && scope.productId === product.id && scope.posItemId === product.pos_item_id
  && positiveInteger(product.catalogVersion) && scope.catalogVersion === product.catalogVersion;

function currentMapping(snapshot: PlanEvidence, product: CatalogProduct, optionId: string | null, expected: Version) {
  const matches = snapshot.mappings.filter((row) => row.provider === product.source && row.productId === product.id
    && row.optionId === optionId);
  const mapping = matches[0];
  return matches.length === 1 && mapping.active === true && sameScope(mapping, product) && sameVersion(mapping, expected)
    && snapshot.mappings.filter((row) => row.id === mapping.id).length === 1
    ? mapping : null;
}

function currentRecipe(
  snapshot: PlanEvidence, product: CatalogProduct, optionId: string | null, expected: RecipeRef | undefined,
  semantic: Recipe["semantic"],
) {
  if (!expected?.mapping || !expected.recipe) return null;
  if (optionId !== null) {
    const options = product.options.filter((option) => option.id === optionId);
    if (options.length !== 1 || options[0].isActive !== true) return null;
  }
  const mapping = currentMapping(snapshot, product, optionId, expected.mapping);
  if (!mapping || mapping.kind !== "recipe" || !mapping.recipe || !sameVersion(mapping.recipe, expected.recipe)) return null;
  const matches = snapshot.recipes.filter((recipe) => recipe.id === expected.recipe.id);
  const recipe = matches[0];
  return matches.length === 1 && recipe.active === true && sameVersion(recipe, expected.recipe)
    && sameVersion(recipe.mapping, mapping) && recipe.semantic === semantic ? recipe : null;
}

type PlanScope = { product: CatalogProduct; parentRef: string; contract: PlanContract; snapshot: PlanEvidence };
type ObservedRow = ProvedRow & { quantity: bigint };

function matchesProof(
  scope: PlanScope, evidence: DeductionEvidence, kind: Proof["kind"], expected: Version | undefined,
  observed: readonly ObservedRow[],
) {
  if (!expected) return false;
  const matches = scope.snapshot.proofs.filter((row) => row.id === expected.id);
  const proof = matches[0];
  if (matches.length !== 1 || !sameVersion(proof, expected) || proof.kind !== kind
    || proof.active !== true || proof.approved !== true || !sameScope(proof, scope.product)
    || proof.receiptId !== evidence.receiptId || proof.source !== evidence.source || proof.revision !== evidence.lifecycle.revision
    || proof.parentRef !== scope.parentRef || !sameVersion(proof.parentMapping, scope.contract.parent)
    || proof.policyVersion !== scope.contract.policyVersion || !Array.isArray(proof.rows)
    || proof.rows.length !== observed.length) return false;
  return observed.every((actual) => {
    const matches = proof.rows.filter((claimed) => claimed.ref === actual.ref);
    return matches.length === 1 && matches[0].productId === actual.productId && matches[0].optionId === actual.optionId
      && sameRecipe(matches[0].recipe, actual.recipe) && exactQuantity(matches[0].quantity) === actual.quantity;
  });
}

function optionUses(
  evidence: DeductionEvidence, contract: Extract<PlanContract, { kind: "bar" | "kitchen" }>,
  scope: PlanScope, count: bigint,
) {
  const { product, snapshot, parentRef: ref } = scope;
  const options = childrenOf(evidence, ref);
  const observed: ObservedRow[] = [];
  const uses: RecipeUse[] = [];
  if (contract.kind === "kitchen") {
    if (!sameVersion(contract.base?.mapping, contract.parent)) return review("recipe_evidence");
    const recipe = currentRecipe(snapshot, product, null, contract.base, "base");
    if (!recipe) return review("recipe_evidence");
    uses.push({ recipe, sales: count * scale });
  }
  for (const line of options) {
    const identity = identifyReceiptOption(evidence, line.ref_detail_id);
    if (identity.status === "review") return identity;
    const optionRef = line.ref_detail_id!.trim();
    if (childrenOf(evidence, optionRef).length) return review("parent_reference");
    const quantity = exactQuantity(line.quantity);
    if (quantity === null || quantity > count) return review("selection_quantity");
    if (observed.some((entry) => entry.optionId === identity.optionId)) return review("duplicate_option");
    const recipes = contract.kind === "bar" ? contract.completeServings : contract.increments;
    const matches = recipes.filter((row) => row.optionId === identity.optionId);
    if (matches.length !== 1) return review("recipe_evidence");
    const requested = matches[0].recipe;
    const recipe = currentRecipe(snapshot, product, identity.optionId, requested, contract.kind === "bar" ? "complete_serving" : "increment");
    if (!recipe) return review("recipe_evidence");
    observed.push({ ref: optionRef, productId: product.id, optionId: identity.optionId, recipe: requested, quantity });
    uses.push({ recipe, sales: quantity * scale });
  }
  if (contract.kind === "bar") {
    if (observed.reduce((sum, row) => sum + row.quantity, BigInt(0)) !== count) {
      return review("selection_quantity");
    }
    if (observed.length > 1 && !matchesProof(scope, evidence, "split_selection", evidence.splitSelection, observed)) {
      return review("selection_evidence");
    }
  }
  return { status: "resolved" as const, uses };
}

function setUses(
  evidence: DeductionEvidence, contract: Extract<PlanContract, { kind: "set" }>,
  scope: PlanScope, count: bigint,
) {
  const { product, snapshot, parentRef: ref } = scope;
  if (product.options.length) return review("set_option_dependency");
  const members = product.children ?? [];
  const expected = new Map<number, { sales: bigint; recipe: RecipeRef }>();
  const uses: RecipeUse[] = [];
  if (!members.length) return review("set_members");
  for (const member of members) {
    const matches = evidence.catalog.filter((row) => row.source === evidence.provider && row.id === member.productId);
    const component = matches[0];
    const memberCount = exactQuantity(member.quantity);
    if (matches.length !== 1 || component.is_active !== true || !positiveInteger(component.id)
      || !component.pos_item_id.trim() || member.inactive
      || (member.code && member.code !== component.item_code) || component.kind === "set" || component.children?.length
      || component.id === product.id
      || expected.has(component.id) || memberCount === null
      || evidence.catalog.filter((row) => row.source === evidence.provider && row.pos_item_id === component.pos_item_id).length !== 1) {
      return review("set_members");
    }
    if (component.options.length) return review("set_option_dependency");
    const recipes = contract.components.filter((entry) => entry.productId === component.id);
    if (recipes.length !== 1) return review("recipe_evidence");
    const requested = recipes[0].recipe;
    const recipe = currentRecipe(snapshot, component, null, requested, "set_component");
    if (!recipe) return review("recipe_evidence");
    const sales = count * memberCount;
    expected.set(component.id, { sales, recipe: requested });
    uses.push({ recipe, sales });
  }
  // Explicit children corroborate the expansion only when each reference and
  // quantity is proven. An independent order never joins this parent group.
  const explicit: ObservedRow[] = [];
  for (const line of childrenOf(evidence, ref)) {
    const found = receiptLine(evidence, line.ref_detail_id);
    if (found.status === "review") return found;
    const component = identifyProductLine(evidence, found.line, ref);
    if (component.status === "review") return component;
    const productId = component.product.id;
    const quantity = exactQuantity(line.quantity);
    const childRef = line.ref_detail_id!.trim();
    const match = expected.get(productId);
    if (quantity === null || !match || match.sales !== quantity * scale
      || explicit.some((child) => child.productId === productId) || childrenOf(evidence, childRef).length) {
      return review("set_child_evidence");
    }
    explicit.push({ ref: childRef, productId, optionId: null, recipe: match.recipe, quantity });
  }
  if (explicit.length && (explicit.length !== expected.size
    || !matchesProof(scope, evidence, "explicit_components", evidence.explicitComponents, explicit))) {
    return review("set_child_evidence");
  }
  return { status: "resolved" as const, uses };
}

function calculateUsage(uses: readonly RecipeUse[], inventory: PlanEvidence["inventory"]) {
  const totals = new Map<number, { managedUnit: string; quantity: bigint }>();
  for (const { recipe, sales } of uses) {
    if (!Array.isArray(recipe.ingredients) || !recipe.ingredients.length) return review("recipe_evidence");
    const items = new Set<number>();
    for (const { inventoryItemId, basis, quantity, unit } of recipe.ingredients) {
      const matches = inventory.filter((row) => row.id === inventoryItemId);
      const item = matches[0];
      if (matches.length !== 1 || item.isActive !== true || !Number.isSafeInteger(item.id) || item.id <= 0 || items.has(item.id)
        || item.unit !== basis.unit || item.contentQuantity !== basis.contentQuantity || item.contentUnit !== basis.contentUnit) {
        return review("recipe_evidence");
      }
      items.add(item.id);
      const managed = deductionRecipeQuantity(quantity, unit, item);
      if (managed === null) return review("quantity");
      const rounded = recipeQuantity((BigInt(Math.round(managed * Number(scale))) * sales).toString(), scaledUsage.toString());
      if (rounded === null) return review("quantity");
      const prior = totals.get(item.id);
      if (prior && prior.managedUnit !== item.unit) return review("recipe_evidence");
      const ticks = (prior?.quantity ?? BigInt(0)) + BigInt(Math.round(rounded * Number(scale)));
      if (ticks >= BigInt(1000000000000)) return review("quantity");
      totals.set(item.id, { managedUnit: item.unit, quantity: ticks });
    }
  }
  return {
    status: "resolved" as const,
    usage: Array.from(totals, ([inventoryItemId, { managedUnit, quantity }]) => ({
      inventoryItemId, managedUnit, quantity: Number(quantity) / Number(scale),
    })),
  };
}

// This result covers one parent line. It establishes neither receipt eligibility
// nor permission to save or apply any deduction.
export function planIsolatedDeduction(
  evidence: DeductionEvidence, parentRef: string, contract: PlanContract, snapshot?: PlanEvidence,
): Plan {
  const state = evidence.lifecycle;
  if (state.intent !== "initial" || state.paymentStatus !== 3 || state.canceled !== false
    || state.previouslyApplied !== false || !state.revision.trim() || state.revision !== state.expectedRevision) {
    return review("receipt_lifecycle");
  }
  const parent = receiptLine(evidence, parentRef);
  if (parent.status === "review") return parent;
  if (hasUnassignedOption(evidence)) return review("parent_reference");
  const identity = identifyProductLine(evidence, parent.line);
  if (identity.status === "review") return identity;
  const { product } = identity;
  if (!snapshot || snapshot.businessDate !== evidence.businessDate || contract.productId !== product.id
    || !Array.isArray(snapshot.policies) || !Array.isArray(snapshot.mappings)
    || !Array.isArray(snapshot.recipes) || !Array.isArray(snapshot.inventory) || !Array.isArray(snapshot.proofs)
    || (contract.kind === "set") !== (product.kind === "set" || Boolean(product.children?.length))) {
    return review("plan_contract");
  }
  const policies = snapshot.policies.filter((policy) => policy.provider === product.source && policy.productId === product.id);
  const policy = policies[0];
  if (policies.length !== 1 || !sameScope(policy, product) || policy.approved !== true || policy.active !== true
    || policy.kind !== contract.kind || !positiveInteger(policy.version) || policy.version !== contract.policyVersion) {
    return review("plan_contract");
  }
  const mapping = currentMapping(snapshot, product, null, contract.parent);
  const expectedMapping = contract.kind === "kitchen" ? "recipe" : contract.kind === "bar" ? "ignore" : "combo";
  if (!mapping || mapping.kind !== expectedMapping || (expectedMapping !== "recipe" && mapping.recipe !== null)
    || (contract.kind === "bar" && contract.parentMapping !== "ignore")) return review("plan_contract");
  const count = exactQuantity(parent.line.quantity);
  if (count === null) return review("quantity");
  const ref = parentRef.trim();
  const scope = { product, parentRef: ref, contract, snapshot };
  const resolved = contract.kind === "set" ? setUses(evidence, contract, scope, count) : optionUses(evidence, contract, scope, count);
  if (resolved.status === "review") return resolved;
  const result = calculateUsage(resolved.uses, snapshot.inventory);
  if (result.status === "review") return result;
  return { status: "planned", scope: "parent_line", parentRef: ref, usage: result.usage };
}
