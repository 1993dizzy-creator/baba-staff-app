export function isPositiveReceiptQuantity(value: unknown): boolean {
  if (typeof value !== "number" && typeof value !== "string") return false;
  if (typeof value === "string" && !/^\d+$/.test(value.trim())) return false;
  return Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

// A legacy POS fraction can pass through unchanged when editing payment/VAT.
// Only newly entered/changed quantities must be integers.
export function isReceiptQuantityUpdateAllowed(value: unknown, original: unknown): boolean {
  if (isPositiveReceiptQuantity(value)) return true;
  return (typeof value === "number" || typeof value === "string") &&
    String(value).trim() !== "" && Number.isFinite(Number(value)) &&
    Number(value) > 0 && Number(value) === Number(original);
}
