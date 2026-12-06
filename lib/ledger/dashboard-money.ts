const compactNumber = new Intl.NumberFormat("vi-VN", { useGrouping: false, maximumFractionDigits: 2 });

export function compactLedgerMoney(amount: number | null | undefined) {
  if (amount == null || !Number.isFinite(amount)) return "—";
  const absolute = Math.abs(amount);
  const prefix = amount < 0 ? "−" : "";
  if (absolute > 0 && absolute < 5) return `${prefix}<0,01 k`;
  return absolute >= 1_000_000 ? `${prefix}${compactNumber.format(absolute / 1_000_000)} tr`
    : `${prefix}${compactNumber.format(absolute / 1_000)} k`;
}
