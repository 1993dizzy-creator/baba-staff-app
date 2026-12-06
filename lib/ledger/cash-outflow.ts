type CashMovement = {
  amount?: number | string;
  fund_account?: { id?: number | string; type?: string | null; code?: string | null } | null;
};

export type CashOutflowTransaction = {
  id?: number | string;
  type: string;
  status?: string;
  business_date: string;
  source_type: string;
  source_key?: string | null;
  source_snapshot?: Record<string, unknown> | null;
  memo?: string | null;
  amount?: number | string;
  economic_effect_sign?: number | string | null;
  movements?: readonly CashMovement[];
};

const CASH_PAYMENT_TYPES = new Set([
  "expense",
  "payable_payment",
  "payroll_payment",
  "prepaid_expense_payment",
]);

const OPERATING_BALANCE_ADJUSTMENT_PREFIXES = [
  "historical-payable-bridge:",
  "sheet-balance-adjustment:",
];

export const roundLedgerMoney = (amount: number) => Math.round(amount * 1000) / 1000;

export function isTechnicalCashAdjustment(row: CashOutflowTransaction) {
  if (/technical_adjustment/.test(row.source_type)) return true;
  if (/월말\s*잔액\s*맞춤|상세\s*전환\s*상쇄|기술적\s*보정/.test(row.memo ?? "")) return true;
  if (row.type === "balance_adjustment" || row.source_type === "ledger_correction") {
    if (row.source_type === "ledger_correction" &&
      /technical|reversal|rebook/i.test(
        `${row.source_snapshot?.adjustmentType ?? ""} ${row.source_snapshot?.originalSourceType ?? ""}`
      )) return true;
    return /technical_adjustment|reversal|rebook/.test(row.source_key ?? "") ||
      /reversal|rebook|기술적|상쇄/i.test(row.memo ?? "");
  }
  return false;
}

function isOperatingBalanceAdjustment(row: CashOutflowTransaction, businessFundNet: number) {
  return row.type === "balance_adjustment" && businessFundNet < 0 &&
    !row.source_key?.startsWith("owner-capital-recovery:") &&
    OPERATING_BALANCE_ADJUSTMENT_PREFIXES.some((prefix) => row.source_key?.startsWith(prefix));
}

function isOperatingCorrection(row: CashOutflowTransaction, businessFundNet: number) {
  if (row.source_type !== "ledger_correction" || row.type !== "expense" || businessFundNet >= 0) return false;
  if (row.source_snapshot?.adjustmentType === "employee_meal") return true;
  const economicDelta = Number(row.source_snapshot?.economicDelta);
  return Number.isFinite(economicDelta) && economicDelta > 0 &&
    Array.isArray(row.source_snapshot?.movementAdjustments);
}

export function computeActualCashOutflow(
  transactions: readonly CashOutflowTransaction[],
  businessFundAccountIds: ReadonlySet<number>,
  month: string,
) {
  return Math.max(0, roundLedgerMoney(listActualCashOutflowItems(
    transactions,
    businessFundAccountIds,
    month,
  ).reduce((sum, item) => sum + item.amount, 0)));
}

export type ActualCashOutflowItem = {
  transaction: CashOutflowTransaction;
  amount: number;
};

export function businessFundMovementNet(
  row: CashOutflowTransaction,
  businessFundAccountIds: ReadonlySet<number>,
) {
  return roundLedgerMoney((row.movements ?? []).reduce((sum, movement) =>
    businessFundAccountIds.has(Number(movement.fund_account?.id)) &&
      movement.fund_account?.type !== "card_clearing" && movement.fund_account?.code !== "card_clearing"
      ? sum + Number(movement.amount ?? 0)
      : sum,
  0));
}

export function listActualCashOutflowItems(
  transactions: readonly CashOutflowTransaction[],
  businessFundAccountIds: ReadonlySet<number>,
  month: string,
  overrides: ReadonlyMap<string, { amount: number }> = new Map(),
): ActualCashOutflowItem[] {
  // Cash KPIs and category breakdowns share the same payment movements in every
  // month. Legacy sheet totals are non-cash evidence, never payment overrides.
  const start = `${month}-01`;
  const endDate = new Date(`${start}T00:00:00Z`);
  endDate.setUTCMonth(endDate.getUTCMonth() + 1);
  const end = endDate.toISOString().slice(0, 10);

  return transactions.flatMap((row): ActualCashOutflowItem[] => {
    if (row.business_date < start || row.business_date >= end || (row.status != null && row.status !== "confirmed")) return [];
    const override = overrides.get(String(row.id));
    if (override) return override.amount === 0 ? [] : [{ transaction: row, amount: override.amount }];
    const transactionNet = businessFundMovementNet(row, businessFundAccountIds);
    if (row.type === "payroll_payment" && row.source_type === "payroll_advance_payment_reversal") {
      return transactionNet > 0 ? [{ transaction: row, amount: -transactionNet }] : [];
    }
    if (isTechnicalCashAdjustment(row)) return [];

    let included = false;
    if (row.type === "balance_adjustment") {
      included = isOperatingBalanceAdjustment(row, transactionNet);
    } else if (row.source_type === "ledger_correction") {
      included = isOperatingCorrection(row, transactionNet);
    } else {
      included = CASH_PAYMENT_TYPES.has(row.type);
    }
    return included && transactionNet !== 0
      ? [{ transaction: row, amount: roundLedgerMoney(-transactionNet) }]
      : [];
  });
}
