import type { CostSetChild } from "./menu-cost.ts";

export type ReceiptLine = {
  receipt_id: number;
  source: string;
  ref_detail_id: string | null;
  parent_ref_detail_id: string | null;
  item_id: string | null;
  item_code: string | null;
  is_option: boolean;
  is_canceled: boolean;
  is_excluded: boolean;
  ref_detail_type: number;
  quantity: number | string | null;
  raw_json: Readonly<Record<string, unknown>>;
};

export type CatalogProduct = {
  source: string;
  id: number;
  pos_item_id: string;
  item_code: string | null;
  is_active: boolean;
  kind: "item" | "set";
  options: readonly CatalogOption[];
  // The strict cost catalog projection retains invalid quantities and unresolved children.
  children?: readonly CostSetChild[];
};

type CatalogOption = { id: string; name: string; unitPrice: number; isActive: boolean };

export type OptionRelation = {
  provider: string;
  parentPosItemId: string;
  rawOptionId: string;
  canonicalOptionId: string;
  catalogSnapshot: Pick<CatalogOption, "name" | "unitPrice">;
  evidence: { kind: "provider" | "approved_alias" | "candidate"; reference: string };
  version: number;
  active: boolean;
  validFrom: string;
  validThrough: string | null;
};

export type ReceiptEvidence = {
  receiptId: number;
  source: "cukcuk" | "manual";
  provider: "cukcuk";
  businessDate: string;
  lines: readonly ReceiptLine[];
  catalog: readonly CatalogProduct[];
  relations: readonly OptionRelation[];
  relationVersion: number;
};

export type ReviewReason =
  | "line_reference" | "receipt_scope" | "inactive_line" | "line_kind" | "parent_reference"
  | "product_identity" | "option_identity" | "option_relation" | "option_catalog_drift";
type Review = { status: "review"; reason: ReviewReason };

const review = (reason: ReviewReason): Review => ({ status: "review", reason });
const id = (value: string | null) => value?.trim() || null;
const additionFields = [
  "InventoryItemAdditionID", "InventoryItemAdditionId", "AdditionID",
  "AdditionId", "OptionID", "OptionId", "additionId",
] as const;
const parentFields = ["ParentID", "ParentId", "parentID", "parentId"] as const;
const itemFields = ["ItemID", "ItemId", "itemID", "itemId", "InventoryItemID"] as const;
const codeFields = ["ItemCode", "itemCode"] as const;

function sourceValue(raw: ReceiptLine["raw_json"], fields: readonly string[]) {
  const values = new Set<string>();
  for (const field of fields) {
    const value = raw[field];
    if (value == null || value === "") continue;
    if (typeof value !== "string" || !value.trim()) return { valid: false, value: null };
    values.add(value.trim());
  }
  return { valid: values.size <= 1, value: values.values().next().value ?? null };
}

export function receiptLine(evidence: ReceiptEvidence, ref: string | null) {
  if (!Number.isSafeInteger(evidence.receiptId) || evidence.receiptId <= 0 || evidence.provider !== "cukcuk"
    || (evidence.source !== "cukcuk" && evidence.source !== "manual")) return review("receipt_scope");
  const key = id(ref);
  if (!key) return review("line_reference");
  const matches = evidence.lines.filter((line) => line.receipt_id === evidence.receiptId && id(line.ref_detail_id) === key);
  if (matches.length !== 1) return review("line_reference");
  const line = matches[0];
  if (line.source !== evidence.source) return review("receipt_scope");
  if (line.is_canceled !== false || line.is_excluded !== false) return review("inactive_line");
  return { status: "identified" as const, line };
}

export function parentReference(line: ReceiptLine) {
  const raw = sourceValue(line.raw_json, parentFields);
  const normalized = id(line.parent_ref_detail_id);
  return { valid: raw.valid && (raw.value === null || raw.value === normalized), value: normalized };
}

export function referencesParent(line: ReceiptLine, ref: string) {
  return id(line.parent_ref_detail_id) === ref || parentFields.some((key) => {
    const value = line.raw_json[key];
    return typeof value === "string" && value.trim() === ref;
  });
}

export function hasOptionSignal(line: ReceiptLine) {
  return line.is_option === true || line.ref_detail_type === 2
    || additionFields.some((field) => line.raw_json[field] != null && line.raw_json[field] !== "");
}

function productClaims(line: ReceiptLine, product: CatalogProduct) {
  const rawId = sourceValue(line.raw_json, itemFields);
  const rawCode = sourceValue(line.raw_json, codeFields);
  const internalId = line.raw_json.productId;
  return rawId.valid && rawCode.valid
    && [id(line.item_id), rawId.value].every((value) => value === null || value === product.pos_item_id)
    && [id(line.item_code), rawCode.value].every((value) => value === null || value === product.item_code)
    && (internalId == null || internalId === product.id);
}

export function identifyProductLine(evidence: ReceiptEvidence, line: ReceiptLine, parent: string | null = null) {
  if (line.receipt_id !== evidence.receiptId || line.source !== evidence.source) return review("receipt_scope");
  if (line.is_canceled !== false || line.is_excluded !== false) return review("inactive_line");
  const link = parentReference(line);
  const option = sourceValue(line.raw_json, additionFields);
  if (!link.valid || link.value !== parent || line.is_option !== false || line.ref_detail_type !== 1
    || !option.valid || option.value) return review("line_kind");
  const itemId = id(line.item_id);
  if (!itemId) return review("product_identity");
  const products = evidence.catalog.filter((product) => product.source === evidence.provider && product.pos_item_id === itemId);
  const product = products[0];
  if (products.length !== 1 || product.is_active !== true || !Number.isSafeInteger(product.id) || product.id <= 0
    || !productClaims(line, product)) return review("product_identity");
  return { status: "identified" as const, product };
}

function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function selectRelation(evidence: ReceiptEvidence, product: CatalogProduct, rawOptionId: string) {
  const matches = evidence.relations.filter((relation) => relation.provider === product.source
    && relation.parentPosItemId === product.pos_item_id && relation.rawOptionId === rawOptionId
    && relation.active === true && relation.evidence.kind !== "candidate");
  if (!matches.every((r) => validDate(r.validFrom) && (r.validThrough === null
      || (validDate(r.validThrough) && r.validThrough >= r.validFrom)))) return review("option_relation");
  const current = matches.filter((r) => r.validFrom <= evidence.businessDate
    && (r.validThrough === null || r.validThrough >= evidence.businessDate));
  if (current.some((r) => (r.evidence.kind !== "provider" && r.evidence.kind !== "approved_alias")
    || !id(r.evidence.reference) || r.version !== evidence.relationVersion
    || !Number.isSafeInteger(r.version) || r.version <= 0)) return review("option_relation");
  const official = current.find((r) => r.evidence.kind === "provider");
  const aliases = current.filter((r) => r.evidence.kind === "approved_alias");
  if (current.length - aliases.length > 1 || aliases.length > 1
    || new Set(current.map((r) => r.canonicalOptionId)).size > 1) return review("option_relation");
  return { status: "identified" as const, relation: official ?? aliases[0] };
}

// Same-receipt identity only. Names, prices and sort order cannot supply an ID.
export function identifyReceiptOption(evidence: ReceiptEvidence, optionRef: string | null) {
  const result = receiptLine(evidence, optionRef);
  if (result.status === "review") return result;
  const { line } = result;
  const link = parentReference(line);
  if (line.is_option !== true || line.ref_detail_type !== 2 || !validDate(evidence.businessDate)) return review("line_kind");
  if (!link.valid || !link.value || link.value === id(line.ref_detail_id)) return review("parent_reference");
  const parent = receiptLine(evidence, link.value);
  if (parent.status === "review") return parent;
  const match = identifyProductLine(evidence, parent.line);
  if (match.status === "review") return match;
  const { product } = match;
  const raw = sourceValue(line.raw_json, additionFields);
  if (!raw.valid || !raw.value || product.kind === "set" || product.children?.length
    || !productClaims(line, product)) return review("option_identity");
  const evidenceMatch = selectRelation(evidence, product, raw.value);
  if (evidenceMatch.status === "review") return evidenceMatch;
  const { relation } = evidenceMatch;
  const direct = product.options.some((option) => option.id === raw.value);
  if ((!direct && !relation) || (direct && relation && relation.canonicalOptionId !== raw.value)) return review("option_relation");
  const canonical = relation?.canonicalOptionId ?? raw.value;
  const candidates = product.options.filter((option) => option.id === canonical);
  const option = candidates[0];
  if (candidates.length !== 1 || option.isActive !== true || !id(option.name)
    || !Number.isFinite(option.unitPrice) || option.unitPrice < 0) return review("option_identity");
  if (relation && (relation.catalogSnapshot.name !== option.name || relation.catalogSnapshot.unitPrice !== option.unitPrice)) {
    return review("option_catalog_drift");
  }
  return {
    status: "identified" as const, product, parent: parent.line, optionId: option.id, rawOptionId: raw.value,
    identity: relation?.evidence.kind ?? ("canonical" as const),
  };
}
