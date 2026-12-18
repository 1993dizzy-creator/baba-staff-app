import type { AccrualReport } from "./accrual-report";
import type { SalesReceiptExplanation } from "./card-settlements";
import type { CardSettlementSource } from "./provisional-operating-profit";
import type { AverageDailySales } from "./bep-estimate";

export type DashboardCategory = {
  id: number | string;
  name: string;
  kind: "income" | "expense";
  parent_id: number | string | null;
};

export type DashboardProfitTransaction = {
  type: string;
  amount: number | string;
  economic_effect_sign?: number | string | null;
  category_id?: number | string | null;
};

export type DashboardIncomeDetailTransaction = {
  id: number | string;
  type: string;
  amount: number | string;
  economic_effect_sign?: number | string | null;
  recognition_month?: string | null;
  memo?: string | null;
  party_id?: number | string | null;
  category?: { id?: number | string | null } | null;
};

export type DashboardAccount = {
  code?: string | null;
  type: string;
  is_business_fund: boolean;
  balance: number;
  openingBalance: number;
  display_name?: string | null;
};

export type DashboardSummary = {
  cardFeePending?: boolean;
  cardAttributionAdjustment?: number | null;
  recognizedPayroll?: number;
  income: number;
  expense: number;
  operatingProfit: number;
  receivedIncome: number;
  actualCashOutflow: number;
  otherIncome: number;
  salesIncome?: number;
  salesOperatingProfit?: number;
  salesReceipts?: number;
  netReceipts?: number;
  paymentSwitchReceipts?: number;
  reclassifiedFundSales?: number;
  balanceAdjustmentRemainder?: number;
};

export type DashboardLedgerData = {
  partners?: Array<{ ledgerPartyId: number; emoji?: string | null }>;
  salesReceiptExplanation?: SalesReceiptExplanation;
  cardEstimateInputs?: CardSettlementSource;
  month: string;
  fundsView: { mode: "live" | "provisional" | "closed_snapshot" };
  summary: DashboardSummary;
  accounts: DashboardAccount[];
  categories: DashboardCategory[];
  profitTransactions: DashboardProfitTransaction[];
  transactions?: DashboardIncomeDetailTransaction[];
  // Dashboard scope only: display-only accrual view (lib/ledger/accrual-report.ts).
  accrual?: AccrualReport;
  cashClassification?: { installed: boolean; applied: number; invalid: number; revenueConflicts?: number;
    status?: "unavailable" | "unregistered" | "partial" | "review_required" | "complete" | "not_required" };
  cashBasis?: "movement" | "legacy";
  cardDepositDifference?: { movement: number; reconciliation: number };
  salesBreakdown?: { pos: number; additional: number; reclassified: number };
  cashReceiptEvidence?: Array<{ kind: string; transactionId: string; auditId: string; relatedId: string; amount: number; paymentBeforeDiscount?: number }>;
  insuranceReview?: boolean;
  cardPending?: { monthEnd: number; outstanding: number };
  cashTrend?: Array<{ month: string; balance: number }>;
  /** BEP-02 display-only POS daily average (registered business days only). */
  averageDailySales?: AverageDailySales;
  /** BEP-02-UI-FIX-2 display-only composition of the P&L other income (recognition month). */
  otherIncomeBreakdown?: OtherIncomeBreakdown;
  periodAvailable?: boolean;
  cashReport: {
    expenseBreakdown: ExpenseBreakdownRow[];
    investmentCashFlow: number;
    otherFundAdjustment: number;
    operatingIncomeMovement: number;
    actualCashOutflowMovement?: number;
    reclassifiedFundMovements?: { incoming: number; outgoing: number };
  };
};

export type BreakdownRow = {
  id: number;
  name: string;
  amount: number;
};

export type IncomeBreakdownRow = BreakdownRow & {
  details: BreakdownRow[];
};

export type ExpenseBreakdownRow = BreakdownRow & {
  details: Array<BreakdownRow & { evidence?: Array<{ transactionId: string; auditId?: string; relatedId?: string | null; amount: number }> }>;
};

export type BreakdownChange =
  | { kind: "percent"; percent: number }
  | { kind: "new" }
  | { kind: "none" };

const INCOME_TYPES = new Set(["sales", "income"]);
const EXPENSE_TYPES = new Set(["expense", "expense_recognition"]);
const UNCATEGORIZED_INCOME = { id: -2, name: "분류 미지정" };

const numberValue = (value: number | string | null | undefined) => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

// Display sums only: trims floating-point noise without rounding real ₫ fractions.
const roundMoney = (value: number) => Math.round(value * 1000) / 1000;
const transactionAmount = (transaction: DashboardProfitTransaction) =>
  numberValue(transaction.amount) * numberValue(transaction.economic_effect_sign ?? 1);

export function shiftLedgerMonth(month: string, delta: number) {
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + delta);
  return date.toISOString().slice(0, 7);
}

export function previousLedgerMonth(month: string) {
  return shiftLedgerMonth(month, -1);
}

export function percentageChange(current: number, previous: number) {
  if (previous === 0) return null;
  const result = ((current - previous) / Math.abs(previous)) * 100;
  return Number.isFinite(result) ? result : null;
}

export function cashDifferenceChange(current: number, previous: number) {
  if (previous < 0 && current > 0) return { percent: null, transition: "deficit_to_surplus" as const };
  if (previous > 0 && current < 0) return { percent: null, transition: "surplus_to_deficit" as const };
  if (previous === 0 || current === 0 || Math.sign(current) !== Math.sign(previous)) {
    return { percent: null, transition: null };
  }
  return { percent: percentageChange(current, previous), transition: null };
}

function categoryIndex(categories: readonly DashboardCategory[]) {
  return new Map(categories.map((category) => [Number(category.id), category]));
}

function categoryPath(
  categoryId: number,
  categories: ReadonlyMap<number, DashboardCategory>,
) {
  const path: DashboardCategory[] = [];
  const visited = new Set<number>();
  let current = categories.get(categoryId);
  while (current && !visited.has(Number(current.id))) {
    path.push(current);
    visited.add(Number(current.id));
    current = current.parent_id == null ? undefined : categories.get(Number(current.parent_id));
  }
  return path;
}

export function buildIncomeBreakdown(
  categories: readonly DashboardCategory[],
  transactions: readonly DashboardProfitTransaction[],
  detailTransactions: readonly DashboardIncomeDetailTransaction[] = [],
  month?: string,
) {
  const byId = categoryIndex(categories);
  // Rows roll up to the top-level income category (e.g. 예금이자 → 영업수입),
  // like the expense breakdown; child-category transactions stay as details.
  const topLevel = (categoryId: number) => {
    const path = categoryPath(categoryId, byId);
    return path.length ? path[path.length - 1] : undefined;
  };
  const amounts = new Map<number, BreakdownRow>();
  for (const transaction of transactions) {
    if (!INCOME_TYPES.has(transaction.type)) continue;
    const category = byId.get(Number(transaction.category_id));
    const top = topLevel(Number(transaction.category_id));
    const group = category?.kind === "income" && top ? top : transaction.type === "income" ? UNCATEGORIZED_INCOME : null;
    if (!group) continue;
    const id = Number(group.id);
    const row = amounts.get(id) ?? { id, name: group.name, amount: 0 };
    row.amount += transactionAmount(transaction);
    amounts.set(id, row);
  }
  const detailsByCategory = new Map<number, BreakdownRow[]>();
  for (const transaction of detailTransactions) {
    const categoryId = Number(transaction.category?.id);
    const category = byId.get(categoryId);
    const top = topLevel(categoryId);
    if (
      transaction.type !== "income" ||
      (month && transaction.recognition_month?.slice(0, 7) !== month)
    ) continue;
    const group = category?.kind === "income" && top ? top : UNCATEGORIZED_INCOME;
    const memoName = incomeDetailName(transaction.memo, category?.name ?? group.name);
    const detail: BreakdownRow = {
      id: Number(transaction.id),
      // Keep the source category visible for child-category details.
      name: !category || category.id === group.id || memoName === category.name ? memoName : `${category.name} · ${memoName}`,
      amount: transactionAmount(transaction),
    };
    detailsByCategory.set(Number(group.id), [...(detailsByCategory.get(Number(group.id)) ?? []), detail]);
  }
  return [...amounts.values()]
    .map((row): IncomeBreakdownRow => {
      const details = detailsByCategory.get(row.id) ?? [];
      const detailTotal = details.reduce((sum, detail) => sum + detail.amount, 0);
      return {
        ...row,
        details: details.length > 0 && Math.abs(detailTotal - row.amount) < 0.001
          ? details.sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name))
          : [],
      };
    })
    .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));
}

export function incomeDetailName(memo: string | null | undefined, fallback: string) {
  const parts = String(memo ?? "")
    .split(/\s*[·•]\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => !/(\d{1,2}월\s*시트|현금\s*수입|계정\s*수입|monthly\s*sheet|cash\s*income|account\s*income)/i.test(part));
  return parts[0] ?? fallback;
}

export type OtherIncomeBreakdown = {
  /** summary.otherIncome, the figure the management P&L uses. */
  total: number;
  /** Recognition-month income rows with their economic sign, before the sales reclassification. */
  originalTotal: number;
  /** Share of those rows reclassified to sales (subtracted from other income). */
  reclassifiedToSales: number;
  /** total - (originalTotal - reclassifiedToSales); non-zero means the rows do not explain the total. */
  difference: number;
  /** Details carry `memo` (the original memo) when the shown text was taken out of it. */
  rows: Array<IncomeBreakdownRow & { details: Array<BreakdownRow & { memo?: string }> }>;
  /** Income rows whose memo/category detail is not among the loaded month rows. */
  rowsWithoutDetail: number;
};

export const MISSING_MEMO_PREFIX = "적요 미확인 #";

// Leading references in a memo segment: who approved/checked it, a date, or where it came from.
const MEMO_REFERENCE = [
  /^(?:Owner|GPT|Dot)\b[\s:]*/i,
  /^\d{4}-\d{2}-\d{2}\b\s*/,
  /^BABA\s+Sheet\s+\d{1,2}월\s*\d+행\s*/i,
  /^\d{1,2}월\s*!\s*[A-Z]{1,3}\d+\s*/,
  /^\d{1,2}월\s*(?:시트|장부)\s*(?:행\s*)?[A-Z]{0,3}\d+(?:행)?\s*/,
  /^\d{1,2}:\d{2}\s*ICT\s*기장\s*/,
];
// Segments that record approval, review, bookkeeping or reconciliation rather than what was received.
const MEMO_ADMINISTRATIVE = /승인|검산|검수|정본|기장|기표|중복|확인 필요|원POS|POS 일계|원영수증|POS\/VAT|정산대기|미배분|시각 미상|입금시간|보완|vs POS|합산|^시트\s|^실제 현금 수입|^\d{1,2}월\s*(?:시트|장부)/;

/**
 * BEP-02 other income display: the transaction content inside a memo. It only selects
 * and trims text that is already in the memo (never writes new text); null when no
 * segment clearly describes the transaction.
 */
export function otherIncomeMemoContent(memo: string | null | undefined) {
  for (const part of String(memo ?? "").split(/\s*[·•]\s*/)) {
    let text = part.trim();
    for (let changed = true; changed && text;) {
      changed = false;
      for (const pattern of MEMO_REFERENCE) {
        const next = text.replace(pattern, "").trim();
        if (next !== text) { text = next; changed = true; }
      }
    }
    if (text && /\p{L}/u.test(text) && !MEMO_ADMINISTRATIVE.test(text)) return text;
  }
  return null;
}
const MEMO_PLACEHOLDER = "\u0000memo#";

/**
 * BEP-02-UI-FIX-2: display-only composition of the P&L other income from rows the
 * dashboard API already loads (recognition-month income rows, economic sign,
 * sales reclassification). It never feeds a calculation and is not the cash
 * receipt composition.
 */
export function buildOtherIncomeBreakdown({ categories, rows, detailRows, month, reclassifiedToSales, total }: {
  categories: readonly DashboardCategory[];
  rows: readonly (DashboardProfitTransaction & { id: number | string })[];
  detailRows: readonly DashboardIncomeDetailTransaction[];
  month: string;
  reclassifiedToSales: number;
  total: number;
}): OtherIncomeBreakdown {
  const incomeRows = rows.filter(row => row.type === "income");
  const detailById = new Map(detailRows.filter(row => row.type === "income").map(row => [String(row.id), row]));
  // Details carry the P&L row's own amount and category; the loaded row only adds the memo.
  // A row whose memo is not loaded is listed by its transaction number, never with a made-up memo.
  // Also when the loaded row's memo is null, empty or whitespace only.
  const hasMemo = (row: { id: number | string }) => String(detailById.get(String(row.id))?.memo ?? "").trim() !== "";
  const missing = incomeRows.filter(row => !hasMemo(row));
  // The shown name is the content found in the memo; without a clear content segment the whole
  // original memo is shown (placeholder keeps buildIncomeBreakdown from re-splitting it).
  const originalMemo = new Map(incomeRows.filter(hasMemo).map(row => [String(row.id), String(detailById.get(String(row.id))!.memo).trim()]));
  const details = incomeRows.map(row => ({ ...(detailById.get(String(row.id)) ?? { id: row.id, type: "income" }),
    memo: hasMemo(row) ? otherIncomeMemoContent(originalMemo.get(String(row.id))) ?? `${MEMO_PLACEHOLDER}${row.id}` : `${MISSING_MEMO_PREFIX}${row.id}`,
    amount: row.amount, economic_effect_sign: row.economic_effect_sign, category: { id: row.category_id ?? null }, recognition_month: `${month}-01` }));
  const originalTotal = roundMoney(incomeRows.reduce((sum, row) => sum + transactionAmount(row), 0));
  const reclassified = roundMoney(reclassifiedToSales);
  return {
    total,
    originalTotal,
    reclassifiedToSales: reclassified,
    difference: roundMoney(total - (originalTotal - reclassified)),
    rows: buildIncomeBreakdown(categories, incomeRows, details, month).map(row => ({ ...row, details: row.details.map(detail => {
      const original = originalMemo.get(String(detail.id));
      const name = original === undefined ? detail.name : detail.name.replace(`${MEMO_PLACEHOLDER}${detail.id}`, original);
      // Keep the original memo viewable whenever the shown text is only part of it.
      return original !== undefined && !name.endsWith(original) ? { ...detail, name, memo: original } : { ...detail, name };
    }) })),
    rowsWithoutDetail: missing.length,
  };
}

export function buildExpenseBreakdown(
  categories: readonly DashboardCategory[],
  transactions: readonly DashboardProfitTransaction[],
) {
  const byId = categoryIndex(categories);
  const topRows = new Map<number, ExpenseBreakdownRow & { detailMap: Map<number, BreakdownRow> }>();
  for (const transaction of transactions) {
    if (!EXPENSE_TYPES.has(transaction.type) || transaction.category_id == null) continue;
    const path = categoryPath(Number(transaction.category_id), byId);
    if (path.length === 0 || path[0].kind !== "expense") continue;
    const top = path.at(-1)!;
    const topId = Number(top.id);
    const row = topRows.get(topId) ?? {
      id: topId,
      name: top.name,
      amount: 0,
      details: [],
      detailMap: new Map<number, BreakdownRow>(),
    };
    const amount = transactionAmount(transaction);
    row.amount += amount;
    const detail = path.length > 1 ? path.at(-2)! : null;
    if (detail) {
      const detailId = Number(detail.id);
      const detailRow = row.detailMap.get(detailId) ?? {
        id: detailId,
        name: detail.name,
        amount: 0,
      };
      detailRow.amount += amount;
      row.detailMap.set(detailId, detailRow);
    }
    topRows.set(topId, row);
  }
  return [...topRows.values()]
    .map(({ detailMap, ...row }) => ({
      ...row,
      details: [...detailMap.values()].sort(
        (a, b) => b.amount - a.amount || a.name.localeCompare(b.name),
      ),
    }))
    .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));
}

// Month-over-month change for a breakdown row. A previous amount of 0 has no
// meaningful %, so a new positive amount is flagged as "new" instead.
export function breakdownChange(currentAmount: number, previousAmount: number): BreakdownChange {
  if (previousAmount === 0) return currentAmount > 0 ? { kind: "new" } : { kind: "none" };
  const percent = percentageChange(currentAmount, previousAmount);
  return percent === null || percent === 0 ? { kind: "none" } : { kind: "percent", percent };
}

export function withMonthChange<T extends BreakdownRow>(current: readonly T[], previous: readonly BreakdownRow[]) {
  const previousById = new Map(previous.map((row) => [row.id, row.amount]));
  return current.map((row) => ({ ...row, change: breakdownChange(row.amount, previousById.get(row.id) ?? 0) }));
}

export function sumBusinessFundBalances(
  accounts: readonly DashboardAccount[],
  field: "balance" | "openingBalance",
) {
  return accounts
    .filter(
      (account) =>
        account.is_business_fund &&
        account.type !== "card_clearing" &&
        account.code !== "card_clearing",
    )
    .reduce((sum, account) => sum + numberValue(account[field]), 0);
}

function buildReceivedIncomeRows(data: DashboardLedgerData): IncomeBreakdownRow[] {
  const otherIncomeRows = buildIncomeBreakdown(
    data.categories,
    data.profitTransactions.filter((transaction) => transaction.type === "income"),
    data.transactions ?? [],
    data.summary.netReceipts === undefined ? data.month : undefined,
  );
  const actualSalesReceipts = data.summary.salesReceipts ?? (numberValue(data.summary.receivedIncome) - numberValue(data.summary.otherIncome));
  return [
    { id: -1, name: "실제 매출입금", amount: actualSalesReceipts, details: [] },
    ...otherIncomeRows,
  ].filter((row) => Math.abs(row.amount) >= 0.0005)
    .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));
}

export function buildDashboardReport(
  current: DashboardLedgerData,
  previous?: DashboardLedgerData,
) {
  const income = previous ? withMonthChange(buildReceivedIncomeRows(current), buildReceivedIncomeRows(previous))
    : buildReceivedIncomeRows(current).map(row => ({ ...row, change: { kind: "none" as const } }));
  const expenses = previous ? withMonthChange(current.cashReport.expenseBreakdown, previous.cashReport.expenseBreakdown)
    : current.cashReport.expenseBreakdown.map(row => ({ ...row, change: { kind: "none" as const } }));
  const netReceipts = current.summary.netReceipts ?? current.summary.receivedIncome;
  const previousSummary = previous?.summary ?? current.summary;
  const previousNetReceipts = previousSummary.netReceipts ?? previousSummary.receivedIncome;
  const cashDifference = netReceipts - current.summary.actualCashOutflow;
  const cashFlowOutflow = current.cashReport.actualCashOutflowMovement ?? current.summary.actualCashOutflow;
  const previousCashDifference = previousNetReceipts - previousSummary.actualCashOutflow;
  const normalized = current.cashBasis === "movement" || (current.cashBasis === undefined && (current.cashClassification?.applied ?? 0) > 0);
  const receivedIncome = normalized ? netReceipts :
    current.summary.netReceipts === undefined ? current.summary.receivedIncome : current.cashReport.operatingIncomeMovement;
  const reclassifiedMovements = current.cashReport.reclassifiedFundMovements;
  const reclassifiedNet = !normalized && reclassifiedMovements ? reclassifiedMovements.incoming - reclassifiedMovements.outgoing : 0;
  const otherFundAdjustment = numberValue(current.cashReport.otherFundAdjustment) +
    (normalized && current.cashBasis !== "movement" ? numberValue(current.summary.balanceAdjustmentRemainder) : 0);
  return {
    kpis: {
      income: netReceipts,
      expense: current.summary.actualCashOutflow,
      cashDifference,
      operatingProfit: current.summary.operatingProfit,
      incomeChange: previous ? percentageChange(netReceipts, previousNetReceipts) : null,
      expenseChange: previous ? percentageChange(current.summary.actualCashOutflow, previousSummary.actualCashOutflow) : null,
      cashDifferenceChange: cashDifferenceChange(cashDifference, previousCashDifference),
      operatingProfitChange: cashDifferenceChange(current.summary.operatingProfit, previousSummary.operatingProfit),
    },
    profitAndLoss: {
      income: current.summary.income,
      expense: current.summary.expense,
      operatingProfit: current.summary.operatingProfit,
      ...(current.summary.salesOperatingProfit === undefined ? {} : { salesOperatingProfit: current.summary.salesOperatingProfit }),
    },
    income,
    expenses,
    cashFlow: {
      openingBalance: sumBusinessFundBalances(current.accounts, "openingBalance"),
      receivedIncome,
      ...(!normalized && reclassifiedMovements ? {
        reclassifiedMovements,
        paymentSwitchReceipts: current.summary.paymentSwitchReceipts,
        reclassifiedFundSales: current.summary.reclassifiedFundSales,
        balanceAdjustmentRemainder: current.summary.balanceAdjustmentRemainder,
      } : {}),
      investmentCashFlow: numberValue(current.cashReport.investmentCashFlow),
      otherFundAdjustment,
      actualCashOutflow: normalized ? current.summary.actualCashOutflow : cashFlowOutflow,
      closingBalance: sumBusinessFundBalances(current.accounts, "balance"),
      reconciliationDifference: numberValue(sumBusinessFundBalances(current.accounts, "balance")) -
        (numberValue(sumBusinessFundBalances(current.accounts, "openingBalance")) +
          receivedIncome - (normalized ? current.summary.actualCashOutflow : cashFlowOutflow) + reclassifiedNet +
          numberValue(current.cashReport.investmentCashFlow) + otherFundAdjustment),
    },
  };
}
