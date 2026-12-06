export const INVENTORY_WORK_STATES = ["pending", "review", "failed"] as const;
export type InventoryWorkState = typeof INVENTORY_WORK_STATES[number];
export type InventoryWorkTarget = { rootId: number; logId: number; date: string };
export type InventoryWorkSummary = {
  complete: boolean;
  total: number;
  selected: number;
  groups: Partial<Record<InventoryWorkState, {
    count: number; selected: number; targets: InventoryWorkTarget[];
  }>>;
};

export function inventoryWorkHref(target: InventoryWorkTarget, state: InventoryWorkState) {
  const query = new URLSearchParams({
    month: target.date.slice(0, 7),
    inventoryLogId: String(target.logId),
    sourceKey: `inventory-log:${target.logId}`,
  });
  if (state !== "pending") query.set("inventoryProjection", "1");
  return `/admin/ledger/entries?${query}`;
}
