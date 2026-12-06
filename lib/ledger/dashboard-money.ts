const compactNumber = new Intl.NumberFormat("vi-VN", { useGrouping: false, maximumFractionDigits: 2 });

export function compactLedgerMoney(amount: number | null | undefined) {
  if (amount == null || !Number.isFinite(amount)) return "—";
  const absolute = Math.abs(amount);
  const prefix = amount < 0 ? "−" : "";
  if (absolute > 0 && absolute < 5) return `${prefix}<0,01 k`;
  return absolute >= 1_000_000 ? `${prefix}${compactNumber.format(absolute / 1_000_000)} tr`
    : `${prefix}${compactNumber.format(absolute / 1_000)} k`;
}

const shareNumber = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 1 });

export function formatLedgerShare(share: number | null) {
  if (share === null || !Number.isFinite(share)) return "—";
  const absolute = Math.abs(share);
  const negative = share < 0;
  if (absolute > 0 && absolute < 0.05) return negative ? ">−0,1%" : "<0,1%";
  if (absolute >= 99.95 && absolute < 100) return negative ? "<−99,9%" : ">99,9%";
  if (absolute > 100 && shareNumber.format(absolute) === "100") return negative ? "<−100%" : ">100%";
  return (negative ? "−" : "") + shareNumber.format(absolute) + "%";
}
