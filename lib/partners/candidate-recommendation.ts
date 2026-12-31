// BABA-NOTIFICATION-FINAL-QA-FIX-01: what a supplier waiting for registration most likely is, and whether it may be registered
// with one confirmation. Fixed rules on the existing item categories and partner subtypes only; nothing is guessed from a name.
import { resolveInventoryCategoryOption } from "../inventory/categories.ts";
import type { PartnerType } from "./policy.ts";

export type CandidateItem = { id: number; itemName: string | null; itemNameVi: string | null; part: string | null; category: string | null; categoryVi: string | null; isActive: boolean;
  /** A valid receipt of the item came from this name: what the class is judged by. */ received: boolean;
  /** The item defaults to this name: says where it is used, not what the supplier delivers. */ isDefault: boolean };
export type CandidateSubtype = { id: number; code: string; partnerType: string; nameKo: string | null; nameVi: string | null; isActive: boolean };
export type CandidateRecommendation = { partnerType: PartnerType; subtypeId: number; subtypeCode: string; nameKo: string | null; nameVi: string | null; /** Several kinds of food. */ mixed: boolean };
/**
 * ready: one confirmation registers it. Everything else is looked at in the full form:
 * duplicate (a partner has this name), no_receipt (only a default: nothing shows what it delivers), no_items (nor an active
 * item), unclear (no single class), mixed (it delivers several kinds), corrected (its receipts were moved to another supplier
 * while an item still defaults to it), unused (neither a receipt nor an item is left), unknown (could not be read, or an item
 * with this name already belongs to a partner). None of them ends the candidate: a corrected one may be a real supplier.
 */
export type CandidateState = "ready" | "duplicate" | "no_receipt" | "no_items" | "unclear" | "mixed" | "corrected" | "unused" | "unknown";
export type SupplierCandidate = {
  name: string;
  state: CandidateState;
  recommendation: CandidateRecommendation | null;
  items: CandidateItem[];
  duplicatePartner: { id: number; name: string; isActive: boolean } | null;
  /** Of what the user saw; a registration of anything else is refused. */
  version: string;
};

const FOOD = "food" as const, ALCOHOL = "alcohol" as const;
/** Canonical category of an item -> subtype code. A category that is not here says nothing about its supplier. */
const SUBTYPE_OF: Record<string, readonly [typeof FOOD | typeof ALCOHOL, string]> = {
  ...Object.fromEntries(["채소", "과일", "버섯", "허브"].map((name) => [`kitchen:${name}`, [FOOD, "vegetable_fruit"]])),
  "kitchen:육류": [FOOD, "meat"], "kitchen:해산물": [FOOD, "seafood"],
  "kitchen:유제품": [FOOD, "dairy_cheese"], "kitchen:치즈": [FOOD, "dairy_cheese"],
  "kitchen:소스": [FOOD, "sauce_seasoning"], "kitchen:조미료": [FOOD, "sauce_seasoning"], "kitchen:건어물": [FOOD, "dry_food"],
  ...Object.fromEntries(["가공식품", "식자재", "면류", "튀김류", "스낵", "견과류", "기름", "절임"].map((name) => [`kitchen:${name}`, [FOOD, "general_food"]])),
  ...Object.fromEntries(["위스키", "진", "럼", "보드카", "데킬라", "와인", "코냑", "리큐르", "비터", "베르무트"].map((name) => [`bar:${name}`, [ALCOHOL, "spirits"]])),
  ...Object.fromEntries(["맥주", "생맥주", "병맥주", "수제맥주", "소주"].map((name) => [`hall:${name}`, [ALCOHOL, "alcohol_other"]])),
};

/** By the received items alone, active or not: they were delivered. null = unclear: an item without a usable category, two partner types, two kinds of alcohol, or no such active subtype. */
export function recommendCandidate(items: readonly CandidateItem[], subtypes: readonly CandidateSubtype[]): CandidateRecommendation | null {
  const received = items.filter((item) => item.received);
  if (!received.length) return null;
  const found = received.map((item) => {
    const option = resolveInventoryCategoryOption(item.part, item.category, item.categoryVi);
    return option ? SUBTYPE_OF[`${(item.part ?? "").trim().toLocaleLowerCase()}:${option.ko}`] ?? null : null;
  });
  const first = found[0];
  if (!first || found.some((entry) => !entry || entry[0] !== first[0])) return null;
  const codes = new Set(found.map((entry) => entry![1]));
  const mixed = codes.size > 1;
  if (mixed && first[0] !== FOOD) return null;
  const code = mixed ? "general_food" : first[1];
  const subtype = subtypes.find((row) => row.code === code && row.partnerType === first[0] && row.isActive);
  return subtype ? { partnerType: first[0], subtypeId: subtype.id, subtypeCode: code, nameKo: subtype.nameKo, nameVi: subtype.nameVi, mixed } : null;
}

export type CandidateReceiptLog = { id: number; itemId: number | null; reason: string | null; change: number | null; supplier: string | null; partnerId: number | null; rootId: number | null };
/** Same limit as notification_private.supplier_alias_receipt_evidence. */
const MAX_CORRECTIONS = 128;
export const supplierKey = (name: unknown) => String(name ?? "").trim().toLowerCase();

/**
 * The receipts that ever carried this name, by the rule of supplier_alias_receipt_evidence: the quantity of a receipt is the
 * sum of its original and corrections, its supplier that of the latest correction. null = malformed or too long: not judged.
 */
export function receiptEvidence(name: string, logs: readonly CandidateReceiptLog[]): { valid: number; moved: number; items: Set<number> } | null {
  const key = supplierKey(name);
  const families = new Map<number, CandidateReceiptLog[]>();
  for (const log of logs) families.set(log.rootId ?? log.id, [...(families.get(log.rootId ?? log.id) ?? []), log]);
  let valid = 0, moved = 0;
  const items = new Set<number>();
  for (const [rootId, family] of families) {
    if (!family.some((log) => log.partnerId === null && supplierKey(log.supplier) === key)) continue;
    const root = family.find((log) => log.id === rootId);
    if (!root || root.rootId !== null || root.reason !== "purchase" || !((root.change ?? 0) > 0) || family.length - 1 > MAX_CORRECTIONS
      || family.some((log) => log.itemId !== root.itemId || log.reason !== "purchase" || log.change === null)) return null;
    const latest = family.reduce((left, right) => (right.id > left.id ? right : left));
    const quantity = family.reduce((sum, log) => sum + Math.round(log.change! * 1000), 0);
    if (quantity > 0 && latest.partnerId === null && supplierKey(latest.supplier) === key) { valid += 1; if (root.itemId !== null) items.add(root.itemId); }
    else if (quantity > 0) moved += 1;
  }
  return { valid, moved, items };
}

export function judgeCandidate(input: {
  items: readonly CandidateItem[]; recommendation: CandidateRecommendation | null; duplicate: boolean;
  /** An item carries this name together with a partner. */
  conflict: boolean;
  receipts: { valid: number; moved: number } | null;
  /** An administrator reopened it on purpose: the lack of receipts says nothing then. */
  reopened: boolean;
}): CandidateState {
  const { items, receipts } = input;
  if (input.duplicate) return "duplicate";
  if (!receipts || input.conflict) return "unknown";
  if (!input.reopened && receipts.valid === 0) {
    if (!items.length) return "unused";
    if (receipts.moved > 0) return "corrected";
  }
  if (receipts.valid === 0) return items.some((item) => item.isActive) ? "no_receipt" : "no_items";
  if (!input.recommendation) return "unclear";
  return input.recommendation.mixed ? "mixed" : "ready";
}
