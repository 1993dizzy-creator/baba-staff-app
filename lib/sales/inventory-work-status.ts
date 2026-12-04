export const inventoryWorkAdminRoles = ["owner", "master", "manager"] as const;

export type InventoryWorkReason = "shortage" | "reprocess" | "blocked" | "deduction" | "rollback" | "waiting";

export type InventoryWorkItem = {
  name: string;
  unit: string | null;
  required: number;
  available: number;
  shortage: number;
  reasons: InventoryWorkReason[];
};

export type InventoryWorkEntry = {
  businessDate: string | null;
  items: InventoryWorkItem[];
  reasons: InventoryWorkReason[];
};

export type InventoryWorkStatus =
  | { scope: "admin"; count: number; waitingCount: number; entries: (InventoryWorkEntry & { receiptId: number; refNo: string | null })[] }
  | { scope: "part"; count: number; waitingCount: number; entries: InventoryWorkEntry[] };
