export const inventoryWorkAdminRoles = ["owner", "master", "manager"] as const;

export type InventoryWorkReason = "shortage" | "reprocess" | "reprocessHeld" | "blocked" | "deduction" | "rollback" | "waiting" | "quantityUnknown";

export type InventoryWorkItem = {
  name: string;
  unit: string | null;
  required: number;
  available: number | null;
  shortage: number | null;
  restore: number | null;
  reasons: InventoryWorkReason[];
};

export type InventoryWorkEntry = {
  businessDate: string | null;
  items: InventoryWorkItem[];
  reasons: InventoryWorkReason[];
  execution: "available" | "held" | "unconfirmed";
};

export type InventoryWorkStatus =
  | { scope: "admin"; count: number; waitingCount: number; entries: (InventoryWorkEntry & { receiptId: number; refNo: string | null })[] }
  | { scope: "part"; count: number; waitingCount: number; entries: InventoryWorkEntry[] };
