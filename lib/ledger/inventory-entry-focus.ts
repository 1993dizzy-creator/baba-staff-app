import type { LedgerEntry, LedgerEntryItem } from "./entries";

export type InventoryLedgerFocus = { logId: number; sourceKey: string };

// Reads ?inventoryLogId=&sourceKey= from the ledger entries URL. Both must describe the
// same original receipt; anything else is ignored rather than guessed.
export function parseInventoryLedgerFocus(params: { get(name: string): string | null }): InventoryLedgerFocus | null {
  const raw = params.get("inventoryLogId");
  const logId = raw && /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(logId) || logId < 1) return null;
  const expected = `inventory-log:${logId}`;
  const sourceKey = params.get("sourceKey") ?? expected;
  return sourceKey === expected ? { logId, sourceKey } : null;
}

// ?transactionId= opens one ledger transaction's detail (e.g. a rent month or payment
// linked from 임대료 관리). Anything but a positive integer is ignored.
export function parseTransactionLedgerFocus(params: { get(name: string): string | null }) {
  const raw = params.get("transactionId");
  const id = raw && /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

// ?payableParty= opens one supplier of 미납금 현황 (from a supplier payment notification).
export function parsePayablePartyFocus(params: { get(name: string): string | null }) {
  const raw = params.get("payableParty");
  return raw && /^[1-9]\d{0,14}$/.test(raw) ? Number(raw) : null;
}

// The same URL without the one-shot focus parameters, so a later remount, month
// switch or back/forward never reopens the receipt's sheet by itself.
export function ledgerHrefWithoutInventoryFocus(pathname: string, search: string) {
  const params = new URLSearchParams(search);
  params.delete("inventoryLogId");
  params.delete("sourceKey");
  params.delete("inventoryProjection");
  params.delete("transactionId");
  params.delete("payableParty");
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

const itemMatches =(item: LedgerEntryItem, focus: InventoryLedgerFocus) =>
  item.inventoryLogId === focus.logId && (item.sourceKey ?? `inventory-log:${item.inventoryLogId}`) === focus.sourceKey;

// The pending candidate is the actionable row; otherwise the currently posted expense.
export function findInventoryLedgerFocus(entries: readonly LedgerEntry[], focus: InventoryLedgerFocus) {
  const matches = entries.filter(entry => entry.drilldown === "inventory" && entry.items.some(item => itemMatches(item, focus)));
  const entry = matches.find(row => row.status === "pending") ?? matches[0];
  if (!entry) return null;
  const item = entry.items.find(row => itemMatches(row, focus))!;
  return { entry, item, itemKey: String(item.candidateId ?? item.transactionId) };
}
