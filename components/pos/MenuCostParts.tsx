import type { MenuCost, MenuStatus } from "@/lib/pos/menu-cost";
import type { MenuCostText } from "@/lib/text/menu-cost";
import styles from "./MenuCost.module.css";

export const won = (value: number) => `${Math.round(value).toLocaleString("en-US")}₫`;

// "Verified" by a recipe and "verified that nothing is added" are told apart.
export function StatusBadge({ status, t, cost, short }: { status: MenuStatus; t: MenuCostText; cost?: MenuCost; short?: boolean }) {
  return <span className={`${styles.badge} ${styles[status]}`} data-status={status}>{cost?.basis === "no_extra_cost" ? t.noExtraCost : (short ? t.statusShort : t.status)[status]}</span>;
}
// A number is only shown together with how certain it is. What a recipe cost when it was verified
// is a separate, second number once the prices have changed.
export function CostValue({ cost, t, caption }: { cost: MenuCost; t: MenuCostText; caption?: string }) {
  const amount = cost.total ?? (cost.level === "partial" ? cost.known : null);
  const past = cost.status === "verified" && cost.level !== "verified" ? cost.recipe?.verifiedUnitCost : null;
  return (
    <span className={styles.costValue} data-level={cost.level}>
      {caption && amount !== null ? <small>{caption}</small> : null}
      {amount === null ? null : <strong>{won(amount)}</strong>}
      <small>{t.level[cost.level]}</small>
      {past ? <small className={styles.past}>{t.atVerification(won(past))}</small> : null}
    </span>
  );
}
