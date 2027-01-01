export const OPTION_PREPARATION_ACTIONS = ["review", "approve", "revoke", "verify", "prepare"] as const;
export type OptionPreparationAction = (typeof OPTION_PREPARATION_ACTIONS)[number];
export type OptionPreparationPolicy = "increment_only" | "complete_drink";

// The pre-migration app also needs to identify the protected scope. Candidate
// receipt keys and approval records stay in the database.
const B2_PRODUCTS: ReadonlyArray<{ id: number; posId: string; policy: OptionPreparationPolicy }> = [
  { id: 167, posId: "ad40d782-e196-491a-bc4c-c5b707387ba0", policy: "increment_only" },
  { id: 166, posId: "864dd656-acfb-4707-b4cd-91dd004443c1", policy: "increment_only" },
  { id: 165, posId: "bda010f0-48c4-4e7b-a6be-a590b5851899", policy: "increment_only" },
  { id: 266, posId: "1a8e72f6-3102-4216-9863-1528154f6a53", policy: "increment_only" },
  { id: 256, posId: "861b1c14-4ac5-4917-b43c-48a9a544978e", policy: "increment_only" },
  { id: 49, posId: "b10052c8-3a8c-4983-ad55-031121ae837b", policy: "complete_drink" },
  { id: 48, posId: "2b399289-5778-400c-b7bb-89074f2387a4", policy: "complete_drink" },
  { id: 308, posId: "86dc473f-45dd-4c74-bd29-8121a794ec80", policy: "complete_drink" },
  { id: 46, posId: "07cfe1ee-73f8-4c12-9c1a-acf6a18197e9", policy: "complete_drink" },
  { id: 306, posId: "e65a527a-853d-4c8b-97a8-0d2d69bf774a", policy: "complete_drink" },
];

export function getOptionPreparationPolicy(productId: number, posId: string | null) {
  const match = B2_PRODUCTS.find((product) => product.id === productId || product.posId === posId);
  return match?.policy;
}

export type PreparationMaterial = {
  itemId: number;
  name: string | null;
  nameVi: string | null;
  unit: string;
  packQuantity: number | null;
  packUnit: string | null;
  quantity: number;
  inputUnit: string;
  managedQuantity: number | null;
  usable: boolean;
};

type RelationState = {
  version: number | null;
  valid: boolean;
  source: "cukcuk" | "manual" | null;
  origin: "pos-original" | "app-manual" | null;
  rawId: string | null;
  evidence: string | null;
  approvedBy: number | null;
  validFrom: string | null;
  validUntil: string | null;
};

export type OptionPreparationState = {
  context: {
    productId: number;
    posId: string;
    optionId: string;
    catalogIds: string[];
    policy: OptionPreparationPolicy;
    recipeVersionId: number | null;
    recipeVersion: number | null;
    relationshipVersion: number | null;
    materials: PreparationMaterial[];
  };
  optionActive: boolean;
  observedRawId: string | null;
  policyHold: boolean;
  policyAllowed: boolean;
  canMeasure: boolean;
  verified: boolean;
  recipeSaved: boolean;
  relationship: RelationState;
  manualRelationship: RelationState;
  editedRelationship: RelationState;
  plan: {
    version: number;
    current: boolean;
    itemIds: number[];
    recipeVersion: number;
    relationshipVersion: number;
    materials: PreparationMaterial[];
  } | null;
};
