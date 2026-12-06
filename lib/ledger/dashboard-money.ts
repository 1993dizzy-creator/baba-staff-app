const compactNumber = new Intl.NumberFormat("vi-VN", { useGrouping: false, maximumFractionDigits: 2 });

export function compactLedgerMoney(amount: number | null | undefined, display: "amount" | "axis" = "amount") {
  if (amount == null || !Number.isFinite(amount)) return "—";
  const absolute = Math.abs(amount);
  const prefix = amount < 0 ? "−" : "";
  if (absolute > 0 && absolute < 5) return prefix + "<0,01k";
  if (absolute < 1_000_000) {
    const thousands = compactNumber.format(absolute / 1_000);
    return prefix + (thousands === "1000" ? "1tr" : thousands + "k");
  }
  const millionsText = compactNumber.format(absolute / 1_000_000);
  if (display === "axis") return prefix + millionsText + " tr";
  const [millions, fraction] = millionsText.split(",");
  return prefix + millions + "tr" + (fraction ? Number(fraction.padEnd(3, "0")) + "k" : "");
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
