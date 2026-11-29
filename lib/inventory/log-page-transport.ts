import type { InventoryItemNames } from "./current-item-names";

type NamedLog = { item_id?: number | null; currentItemNames?: InventoryItemNames | null };
type NamesByItemId = Record<string, InventoryItemNames | null>;
const owns = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

/** Opt-in wire format only. Historical rows, ordering and all audit fields stay intact. */
export function packInventoryLogNames<T extends NamedLog>(rows: T[]) {
  const names: NamesByItemId = {}, conflicts = new Set<string>();
  for (const row of rows) {
    const id = Number(row.item_id), value = row.currentItemNames;
    if (!Number.isSafeInteger(id) || id <= 0 || value === undefined) continue;
    const key = String(id);
    // Normal enrichment shares one object per item. Unexpected mixed versions
    // remain on their individual rows rather than losing a name/version.
    if (owns(names, key) && names[key] !== value && JSON.stringify(names[key]) !== JSON.stringify(value)) conflicts.add(key);
    else names[key] = value;
  }
  for (const key of conflicts) delete names[key];
  const data = rows.map(row => {
    if (row.currentItemNames === undefined || !owns(names, String(Number(row.item_id)))) return row;
    const stored = { ...row };
    delete stored.currentItemNames;
    return stored;
  });
  return { data, currentItemNamesByItemId: names };
}

/** Decode at the fetch boundary; the existing filtering/cards receive their original shape. */
export function unpackInventoryLogNames<T extends NamedLog>(result: { data?: T[]; currentItemNamesByItemId?: NamesByItemId }): T[] {
  const rows = result.data ?? [], names = result.currentItemNamesByItemId;
  if (!names) return rows;
  return rows.map(row => {
    const key = String(Number(row.item_id));
    return !owns(row, "currentItemNames") && owns(names, key) ? { ...row, currentItemNames: names[key] } : row;
  });
}
