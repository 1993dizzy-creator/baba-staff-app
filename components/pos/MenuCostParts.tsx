import type { MenuCost, MenuStatus } from "@/lib/pos/menu-cost";
import type { MenuCostText } from "@/lib/text/menu-cost";
import styles from "./MenuCost.module.css";

export const won = (value: number) => `${Math.round(value).toLocaleString("en-US")}₫`;

export function StatusBadge({ status, t }: { status: MenuStatus; t: MenuCostText }) {
  return <span className={`${styles.badge} ${styles[status]}`} data-status={status}>{t.status[status]}</span>;
}
// A number is only shown together with how certain it is.
export function CostValue({ cost, t }: { cost: MenuCost; t: MenuCostText }) {
  const amount = cost.total ?? (cost.level === "partial" ? cost.known : null);
  return (
    <span className={styles.costValue} data-level={cost.level}>
      {amount === null ? null : <strong>{won(amount)}</strong>}
      <small>{t.level[cost.level]}</small>
    </span>
  );
}
