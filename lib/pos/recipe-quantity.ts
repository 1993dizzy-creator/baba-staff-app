// PostgreSQL numeric(12,4) rounds positive ties up. Work from decimal
// operands so a binary division cannot move a value across a storage boundary.
function decimal(value: unknown) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const match = /^\+?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(value).trim());
  if (!match || !(match[1] || match[2])) return null;
  const fraction = match[2] ?? "";
  const shift = Number(match[3] ?? 0) - fraction.length;
  const digits = match[1] + fraction;
  if (Math.abs(shift) > 400 || digits.length > 400) return null;
  return {
    numerator: BigInt(digits) * BigInt(10) ** BigInt(Math.max(shift, 0)),
    denominator: BigInt(10) ** BigInt(Math.max(-shift, 0)),
  };
}

export function recipeQuantity(value: unknown, divisor: unknown = 1, factor = 1): number | null {
  const amount = decimal(value), dividedBy = decimal(divisor);
  if (!amount || !dividedBy || dividedBy.numerator <= BigInt(0)) return null;
  const numerator = amount.numerator * dividedBy.denominator * BigInt(factor) * BigInt(10000);
  const denominator = amount.denominator * dividedBy.numerator;
  const ticks = (BigInt(2) * numerator + denominator) / (BigInt(2) * denominator);
  return ticks > BigInt(0) && ticks <= BigInt(999999999999) ? Number(ticks) / 10000 : null;
}
