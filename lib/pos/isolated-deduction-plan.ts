import type { CostInventoryItem } from "./menu-cost.ts";
import { deductionRecipeQuantity } from "./menu-deduction.ts";
import { recipeQuantity } from "./recipe-quantity.ts";
import {
  hasOptionSignal, identifyProductLine, identifyReceiptOption, parentReference, receiptLine, referencesParent,
  type CatalogProduct, type ReceiptEvidence, type ReceiptLine, type ReviewReason,
} from "./isolated-option-identity.ts";

type InventoryBasis = Pick<CostInventoryItem, "unit" | "contentQuantity" | "contentUnit">;
type Recipe = {
  semantic: "base" | "increment" | "complete_serving" | "set_component";
  evidence: string;
  ingredients: readonly { inventoryItemId: number; basis: InventoryBasis; quantity: number; unit: string }[];
};
type OptionRecipe = { optionId: string; recipe: Recipe };

type PlanContract = { productId: number } & (
  | { kind: "kitchen"; base: Recipe; increments: readonly OptionRecipe[] }
  | { kind: "bar"; parentMapping: "ignore"; completeServings: readonly OptionRecipe[] }
  | { kind: "set"; components: readonly { productId: number; recipe: Recipe }[] }
);

type Proof<T> = {
  receiptId: number;
  revision: string;
  parentRef: string;
  reference: string;
  rows: readonly (T & { ref: string; quantity: number | string })[];
};

export type DeductionEvidence = ReceiptEvidence & {
  inventory: readonly CostInventoryItem[];
  lifecycle: {
    intent: "initial" | "edit" | "cancel" | "reprocess";
    paymentStatus: number;
    canceled: boolean;
    previouslyApplied: boolean;
    revision: string;
    expectedRevision: string;
  };
  splitSelection?: Proof<{ optionId: string }>;
  explicitComponents?: Proof<{ productId: number }>;
};

type PlanReview = ReviewReason | "receipt_lifecycle" | "plan_contract" | "quantity"
  | "recipe_evidence" | "selection_quantity" | "selection_evidence" | "duplicate_option"
  | "set_members" | "set_option_dependency" | "set_child_evidence";
type Usage = { inventoryItemId: number; managedUnit: string; quantity: number };
type Plan =
  | { status: "review"; reason: PlanReview }
  | { status: "planned"; scope: "parent_line"; parentRef: string; usage: Usage[] };
type RecipeUse = { recipe: Recipe; expectedSemantic: Recipe["semantic"]; sales: bigint };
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

function matchesProof<T>(
  proof: Proof<T> | undefined, evidence: DeductionEvidence, parentRef: string,
  observed: readonly (T & { ref: string; quantity: bigint })[],
  sameIdentity: (a: T, b: T) => boolean,
) {
  if (!proof || proof.receiptId !== evidence.receiptId || proof.revision !== evidence.lifecycle.revision
    || proof.parentRef !== parentRef || !proof.reference.trim() || proof.rows.length !== observed.length) return false;
  return observed.every((actual) => {
    const matches = proof.rows.filter((claimed) => claimed.ref === actual.ref);
    return matches.length === 1 && sameIdentity(matches[0], actual) && exactQuantity(matches[0].quantity) === actual.quantity;
  });
}

function optionUses(
  evidence: DeductionEvidence, contract: Extract<PlanContract, { kind: "bar" | "kitchen" }>,
  ref: string, count: bigint,
) {
  const options = childrenOf(evidence, ref);
  const observed: { ref: string; optionId: string; quantity: bigint }[] = [];
  const uses: RecipeUse[] = contract.kind === "kitchen"
    ? [{ recipe: contract.base, expectedSemantic: "base", sales: count * scale }] : [];
  for (const line of options) {
    const identity = identifyReceiptOption(evidence, line.ref_detail_id);
    if (identity.status === "review") return identity;
    const optionRef = line.ref_detail_id!.trim();
    if (childrenOf(evidence, optionRef).length) return review("parent_reference");
    const quantity = exactQuantity(line.quantity);
    if (quantity === null || quantity > count) return review("selection_quantity");
    if (observed.some((entry) => entry.optionId === identity.optionId)) return review("duplicate_option");
    observed.push({ ref: optionRef, optionId: identity.optionId, quantity });
    const recipes = contract.kind === "bar" ? contract.completeServings : contract.increments;
    const matches = recipes.filter((row) => row.optionId === identity.optionId);
    if (matches.length !== 1) return review("recipe_evidence");
    uses.push({
      recipe: matches[0].recipe, expectedSemantic: contract.kind === "bar" ? "complete_serving" : "increment",
      sales: quantity * scale,
    });
  }
  if (contract.kind === "bar") {
    if (contract.parentMapping !== "ignore" || observed.reduce((sum, row) => sum + row.quantity, BigInt(0)) !== count) {
      return review("selection_quantity");
    }
    if (observed.length > 1 && !matchesProof(evidence.splitSelection, evidence, ref, observed, (a, b) => a.optionId === b.optionId)) {
      return review("selection_evidence");
    }
  }
  return { status: "resolved" as const, uses };
}

function setUses(
  evidence: DeductionEvidence, contract: Extract<PlanContract, { kind: "set" }>,
  product: CatalogProduct, ref: string, count: bigint,
) {
  const members = product.children ?? [];
  const expected = new Map<number, bigint>();
  const uses: RecipeUse[] = [];
  if (!members.length) return review("set_members");
  for (const member of members) {
    const matches = evidence.catalog.filter((row) => row.source === evidence.provider && row.id === member.productId);
    const component = matches[0];
    const memberCount = exactQuantity(member.quantity);
    if (matches.length !== 1 || component.is_active !== true || !component.pos_item_id.trim() || member.inactive
      || (member.code && member.code !== component.item_code) || component.kind === "set" || component.children?.length
      || component.id === product.id
      || expected.has(component.id) || memberCount === null
      || evidence.catalog.filter((row) => row.source === evidence.provider && row.pos_item_id === component.pos_item_id).length !== 1) {
      return review("set_members");
    }
    if (component.options.length) return review("set_option_dependency");
    const recipes = contract.components.filter((entry) => entry.productId === component.id);
    if (recipes.length !== 1) return review("recipe_evidence");
    const sales = count * memberCount;
    expected.set(component.id, sales);
    uses.push({ recipe: recipes[0].recipe, expectedSemantic: "set_component", sales });
  }
  // Explicit children corroborate the expansion only when each reference and
  // quantity is proven. An independent order never joins this parent group.
  const explicit: { ref: string; productId: number; quantity: bigint }[] = [];
  for (const line of childrenOf(evidence, ref)) {
    const found = receiptLine(evidence, line.ref_detail_id);
    if (found.status === "review") return found;
    const component = identifyProductLine(evidence, found.line, ref);
    if (component.status === "review") return component;
    const productId = component.product.id;
    const quantity = exactQuantity(line.quantity);
    const childRef = line.ref_detail_id!.trim();
    if (quantity === null || expected.get(productId) !== quantity * scale
      || explicit.some((child) => child.productId === productId) || childrenOf(evidence, childRef).length) {
      return review("set_child_evidence");
    }
    explicit.push({ ref: childRef, productId, quantity });
  }
  if (explicit.length && (explicit.length !== expected.size
    || !matchesProof(evidence.explicitComponents, evidence, ref, explicit, (a, b) => a.productId === b.productId))) {
    return review("set_child_evidence");
  }
  return { status: "resolved" as const, uses };
}

function calculateUsage(uses: readonly RecipeUse[], inventory: DeductionEvidence["inventory"]) {
  const totals = new Map<number, { managedUnit: string; quantity: bigint }>();
  for (const { recipe, expectedSemantic, sales } of uses) {
    if (recipe.semantic !== expectedSemantic || !recipe.evidence.trim() || !recipe.ingredients.length) return review("recipe_evidence");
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
export function planIsolatedDeduction(evidence: DeductionEvidence, parentRef: string, contract: PlanContract): Plan {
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
  if (contract.productId !== product.id || (contract.kind === "set") !== (product.kind === "set" || Boolean(product.children?.length))) {
    return review("plan_contract");
  }
  const count = exactQuantity(parent.line.quantity);
  if (count === null) return review("quantity");
  const ref = parentRef.trim();
  const resolved = contract.kind === "set" ? setUses(evidence, contract, product, ref, count) : optionUses(evidence, contract, ref, count);
  if (resolved.status === "review") return resolved;
  const result = calculateUsage(resolved.uses, evidence.inventory);
  if (result.status === "review") return result;
  return { status: "planned", scope: "parent_line", parentRef: ref, usage: result.usage };
}
