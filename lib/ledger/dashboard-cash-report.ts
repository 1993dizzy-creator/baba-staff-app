import {
  businessFundMovementNet,
  listActualCashOutflowItems,
  roundLedgerMoney,
  type CashOutflowTransaction,
} from "./cash-outflow.ts";
import type { DashboardCashClassification } from "./dashboard-cash-classification.ts";
import type { RevenueReclassProjection } from "./effective-revenue.ts";

export type CashReportCategory = {
  id: number | string;
  name: string;
  kind: string;
  parent_id: number | string | null;
};

export type CashReportTransaction = CashOutflowTransaction & {
  id: number | string;
  category?: { id?: number | string | null } | null;
};

export type PayableAllocationCategory = {
  paymentTransactionId: number;
  allocatedAmount: number;
  expenseCategoryId: number | null;
};

export type CashBreakdownRow = {
  id: number;
  name: string;
  amount: number;
  details: Array<{ id: number; name: string; amount: number; evidence?: Array<{ transactionId: string; auditId?: string; relatedId?: string | null; amount: number }> }>;
};

export type DashboardCashReport = {
  expenseBreakdown: CashBreakdownRow[];
  investmentCashFlow: number;
  otherFundAdjustment: number;
  operatingIncomeMovement: number;
  actualCashOutflowMovement?: number;
  reclassifiedFundMovements?: { incoming: number; outgoing: number };
  receipts?: { salesReceipts: number; otherCashIncome: number; netReceipts: number; cardDeposits: number;
    incomeRows: Array<{ transaction: CashReportTransaction; amount: number }>; conflicts: number };
};

const FALLBACK = {
  prepaid: { id: -101, name: "선급·기타지출" },
  adjustment: { id: -102, name: "이월·기타조정" },
  other: { id: -103, name: "기타 실제지출" },
};

// Every amount added to a top-level row is also added to exactly one detail,
// so a parent always equals the sum of its details. Without a child category
// the detail names the known cause instead of dropping the amount.
const DETAIL = {
  payroll: { id: -201, name: "급여 지급" },
  priorPayroll: { id: -208, name: "전월 급여 지급" },
  advance: { id: -209, name: "당월 가불 지급" },
  insurance: { id: -210, name: "보험 실제 납부" },
  supplier: { id: -211, name: "거래처 지급 · 연결 확인 필요" },
  difference: { id: -212, name: "거래처 지급 차액" },
  discount: { id: -213, name: "정산 할인" },
  unallocatedPayable: { id: -202, name: "미배분 미지급금 지급" },
  prepaid: { id: -203, name: "선급비용 지급" },
  balanceAdjustment: { id: -204, name: "잔액 조정" },
  correction: { id: -205, name: "장부 정정" },
  directParent: { id: -206, name: "세부분류 없음" },
  uncategorized: { id: -207, name: "분류 미지정" },
};

function monthEnd(month: string) {
  const value = new Date(`${month}-01T00:00:00Z`);
  value.setUTCMonth(value.getUTCMonth() + 1);
  return value.toISOString().slice(0, 10);
}

function categoryPath(categoryId: number, byId: ReadonlyMap<number, CashReportCategory>) {
  const path: CashReportCategory[] = [];
  const visited = new Set<number>();
  let current = byId.get(categoryId);
  while (current && !visited.has(Number(current.id))) {
    path.push(current);
    visited.add(Number(current.id));
    current = current.parent_id == null ? undefined : byId.get(Number(current.parent_id));
  }
  return path;
}

function snapshotCategoryId(snapshot: Record<string, unknown> | null | undefined) {
  for (const key of ["categoryId", "category_id", "expenseCategoryId", "originalCategoryId"]) {
    const value = Number(snapshot?.[key]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return null;
}

function payrollCategory(categories: readonly CashReportCategory[]) {
  return categories.find((category) =>
    category.kind === "expense" && category.parent_id == null && /인건비|급여/.test(category.name),
  );
}

export function buildActualCashExpenseBreakdown(
  transactions: readonly CashReportTransaction[],
  categories: readonly CashReportCategory[],
  allocations: readonly PayableAllocationCategory[],
  businessFundAccountIds: ReadonlySet<number>,
  month: string,
  classifications?: DashboardCashClassification,
) {
  const byId = new Map(categories.map((category) => [Number(category.id), category]));
  const allocationsByPayment = new Map<number, PayableAllocationCategory[]>();
  for (const allocation of allocations) {
    const rows = allocationsByPayment.get(allocation.paymentTransactionId) ?? [];
    rows.push(allocation);
    allocationsByPayment.set(allocation.paymentTransactionId, rows);
  }
  const rows = new Map<number, CashBreakdownRow & { detailMap: Map<number, CashBreakdownRow["details"][number]> }>();
  const add = (categoryId: number | null, amount: number, fallback: { id: number; name: string }, causeDetail?: { id: number; name: string }, evidence?: CashBreakdownRow["details"][number]["evidence"]) => {
    if (Math.abs(amount) < 0.0005) return;
    const path = categoryId == null ? [] : categoryPath(categoryId, byId);
    const validPath = path.length > 0 && path[0].kind === "expense" ? path : [];
    const top = validPath.at(-1);
    const id = top ? Number(top.id) : fallback.id;
    const row = rows.get(id) ?? { id, name: top?.name ?? fallback.name, amount: 0, details: [], detailMap: new Map() };
    row.amount = roundLedgerMoney(row.amount + amount);
    const child = validPath.length > 1 ? validPath.at(-2)! : null;
    const detail = evidence && causeDetail ? causeDetail : child
      ? { id: Number(child.id), name: child.name }
      : causeDetail ?? (top ? DETAIL.directParent : DETAIL.uncategorized);
    const item: CashBreakdownRow["details"][number] = row.detailMap.get(detail.id) ?? { ...detail, amount: 0 };
    item.amount = roundLedgerMoney(item.amount + amount);
    if (evidence) item.evidence = [...(item.evidence ?? []), ...evidence];
    row.detailMap.set(detail.id, item);
    rows.set(id, row);
  };

  const payroll = payrollCategory(categories);
  for (const item of listActualCashOutflowItems(transactions, businessFundAccountIds, month, classifications?.outflow)) {
    const transaction = item.transaction as CashReportTransaction;
    const classified = classifications?.outflow.get(String(transaction.id));
    const directId = Number(transaction.category?.id) || null;
    const source = { transactionId: String(transaction.id), amount: item.amount };
    const labor = { id: -104, name: "인건비" };
    if (classified) {
      const { kind, evidence } = classified;
      const cause = kind === "payroll_advance" ? DETAIL.advance : kind === "insurance_payment" ? DETAIL.insurance :
        kind === "settlement_discount" ? DETAIL.discount : kind === "supplier_difference" ? DETAIL.difference : DETAIL.supplier;
      const categoryId = kind === "payroll_advance" ? Number(payroll?.id) || null : directId;
      add(categoryId, item.amount, kind === "payroll_advance" ? labor : FALLBACK.other, cause, [{
        transactionId: String(transaction.id), auditId: String(evidence.evidence_audit_id),
        relatedId: evidence.related_transaction_id === null ? null : String(evidence.related_transaction_id), amount: item.amount,
      }]);
      continue;
    }
    if (transaction.type === "payable_payment") {
      const paymentAllocations = allocationsByPayment.get(Number(transaction.id)) ?? [];
      let allocated = 0;
      for (const allocation of paymentAllocations) {
        add(allocation.expenseCategoryId, allocation.allocatedAmount, FALLBACK.other);
        allocated += allocation.allocatedAmount;
      }
      add(null, roundLedgerMoney(item.amount - allocated), FALLBACK.other, DETAIL.unallocatedPayable);
      continue;
    }
    if (transaction.type === "payroll_payment") {
      const advance = transaction.source_type === "payroll_advance_payment_reversal" ||
        transaction.source_snapshot?.paymentKind === "advance" ||
        /^payroll-advance-payment:\d{4}-\d{2}-\d{2}:user:\d+(?::[\da-f-]{36})?$/.test(transaction.source_key ?? "");
      const earnedMonth = String(transaction.source_snapshot?.payrollMonth ?? "").slice(0, 7);
      add(payroll ? Number(payroll.id) : null, item.amount, labor,
        advance ? DETAIL.advance : earnedMonth === previousMonth(month) ? DETAIL.priorPayroll : DETAIL.payroll,
        classifications ? [source] : undefined);
      continue;
    }
    const directCategoryId = Number(transaction.category?.id);
    const safeCategoryId = Number.isFinite(directCategoryId) && directCategoryId > 0
      ? directCategoryId
      : snapshotCategoryId(transaction.source_snapshot);
    if (transaction.type === "prepaid_expense_payment") {
      add(safeCategoryId, item.amount, FALLBACK.prepaid, DETAIL.prepaid);
    } else if (transaction.type === "balance_adjustment" || transaction.source_type === "ledger_correction") {
      add(safeCategoryId, item.amount, FALLBACK.adjustment, transaction.type === "balance_adjustment" ? DETAIL.balanceAdjustment : DETAIL.correction);
    } else {
      const insurance = safeCategoryId !== null && byId.get(safeCategoryId)?.name === "보험";
      add(safeCategoryId, item.amount, FALLBACK.other, insurance ? DETAIL.insurance : undefined,
        insurance && classifications ? [source] : undefined);
    }
  }

  return [...rows.values()]
    .map(({ detailMap, ...row }) => ({
      ...row,
      details: [...detailMap.values()].filter((detail) => Math.abs(detail.amount) >= 0.0005).sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name)),
    }))
    .filter((row) => Math.abs(row.amount) >= 0.0005 || row.details.length > 0)
    .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));
}

function previousMonth(month: string) {
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() - 1);
  return date.toISOString().slice(0, 7);
}

// Explicit source identifiers are authoritative; owner settlement type alone
// is insufficient. Mixed legacy recovery/profit payments remain general settlements.
export function isInvestmentCashMovement(transaction: CashReportTransaction) {
  if (transaction.type === "investment" || ["owner_investment", "owner_investment_recovery"].includes(transaction.source_type)) return true;
  if (transaction.source_key?.startsWith("owner-capital-recovery:") || transaction.source_key?.startsWith("owner-capital-recovery-pending:")) return true;
  if (transaction.type !== "owner_settlement_payment" && transaction.source_type !== "owner_settlement_payment") return false;
  const snapshot = transaction.source_snapshot;
  return snapshot?.settlementType === "capital_recovery" ||
    (snapshot?.settlementType == null && Number(snapshot?.recoveryPaid) > 0 && snapshot?.pureProfitPaid != null && Number(snapshot.pureProfitPaid) === 0);
}

export function computeDashboardFundFlows(
  transactions: readonly CashReportTransaction[],
  businessFundAccountIds: ReadonlySet<number>,
  month: string,
  reclassifiedFundTransactionIds: ReadonlySet<string> = new Set(),
  classifications?: DashboardCashClassification,
) {
  const start = `${month}-01`;
  const end = monthEnd(month);
  const outflows = listActualCashOutflowItems(transactions, businessFundAccountIds, month, classifications?.outflow);
  const outflowTransactions = new Set(outflows.map(item => item.transaction));
  let investmentCashFlow = 0;
  let otherFundAdjustment = 0;
  let operatingIncomeMovement = 0;
  let reclassifiedIncoming = 0;
  let reclassifiedOutgoing = 0;
  for (const transaction of transactions) {
    if (transaction.business_date < start || transaction.business_date >= end ||
      (transaction.status != null && transaction.status !== "confirmed")) continue;
    if (reclassifiedFundTransactionIds.has(String(transaction.id))) {
      for (const movement of transaction.movements ?? []) {
        const amount = businessFundMovementNet({ ...transaction, movements: [movement] }, businessFundAccountIds);
        if (amount > 0) reclassifiedIncoming += amount;
        else reclassifiedOutgoing -= amount;
      }
      continue;
    }
    const net = businessFundMovementNet(transaction, businessFundAccountIds);
    if (classifications?.outflow.has(String(transaction.id))) continue;
    if (net === 0 || outflowTransactions.has(transaction)) continue;
    if (isInvestmentCashMovement(transaction)) {
      investmentCashFlow += net;
    } else if (["sales", "income", "card_settlement_deposit"].includes(transaction.type)) {
      operatingIncomeMovement += net;
    } else if (transaction.type !== "opening") {
      otherFundAdjustment += net;
    }
  }
  return {
    actualCashOutflowMovement: roundLedgerMoney(outflows.reduce((sum, item) => reclassifiedFundTransactionIds.has(String(item.transaction.id)) ? sum : sum + item.amount, 0)),
    investmentCashFlow: roundLedgerMoney(investmentCashFlow),
    otherFundAdjustment: roundLedgerMoney(otherFundAdjustment),
    operatingIncomeMovement: roundLedgerMoney(operatingIncomeMovement - (classifications?.salesReduction ?? 0)),
    ...(reclassifiedFundTransactionIds.size ? { reclassifiedFundMovements: { incoming: roundLedgerMoney(reclassifiedIncoming), outgoing: roundLedgerMoney(reclassifiedOutgoing) } } : {}),
  };
}

export function buildDashboardCashReport(
  transactions: readonly CashReportTransaction[],
  categories: readonly CashReportCategory[],
  allocations: readonly PayableAllocationCategory[],
  businessFundAccountIds: ReadonlySet<number>,
  month: string,
  balanceAccountIds: ReadonlySet<number> = businessFundAccountIds,
  reclassifiedFundTransactionIds: ReadonlySet<string> = new Set(),
  classifications?: DashboardCashClassification,
  revenueProjection?: readonly RevenueReclassProjection[],
): DashboardCashReport {
  if (revenueProjection) {
    return buildMovementCashReport(transactions, categories, allocations, balanceAccountIds, month, classifications, revenueProjection);
  }
  return {
    expenseBreakdown: buildActualCashExpenseBreakdown(transactions, categories, allocations, businessFundAccountIds, month, classifications),
    ...computeDashboardFundFlows(transactions, balanceAccountIds, month, reclassifiedFundTransactionIds, classifications),
  };
}

function buildMovementCashReport(
  transactions: readonly CashReportTransaction[],
  categories: readonly CashReportCategory[],
  allocations: readonly PayableAllocationCategory[],
  accounts: ReadonlySet<number>,
  month: string,
  classifications: DashboardCashClassification | undefined,
  revenueProjection: readonly RevenueReclassProjection[],
) {
  const rows = transactions.filter(row => row.business_date >= `${month}-01` && row.business_date < monthEnd(month) && row.status === "confirmed");
  const byId = new Map(rows.map(row => [String(row.id), row]));
  const net = (row: CashReportTransaction) => businessFundMovementNet(row, accounts);
  const revenueById = new Map<string, { sales: number; remainder: number }>();
  let conflicts = 0;
  for (const evidence of revenueProjection) {
    if (evidence.businessDate.slice(0, 7) !== month) continue;
    const id = String(evidence.transactionId);
    const ids = [id, ...(evidence.linked ?? []).map(leg => String(leg.transactionId))];
    const source = byId.get(id);
    const linkedRows = ids.flatMap(key => {
      const row = byId.get(key);
      return row ? [row] : [];
    });
    const sales = Number(evidence.salesAmount);
    const observed = roundLedgerMoney(linkedRows.reduce((sum, row) => sum + net(row), 0));
    const expectedRemainder = Number(evidence.originalType === "income" ? evidence.remainingAmount : evidence.reconciliationDifference ?? evidence.remainingAmount);
    const remaining = roundLedgerMoney(observed - sales);
    const incoming = linkedRows.reduce((sum, row) => sum + Math.max(net(row), 0), 0);
    if (source?.type !== evidence.originalType || linkedRows.length !== ids.length || new Set(ids).size !== ids.length ||
      ids.some(key => revenueById.has(key)) || sales < 0 || sales > incoming || remaining !== roundLedgerMoney(expectedRemainder)) {
      conflicts += 1;
      continue;
    }
    revenueById.set(id, { sales, remainder: remaining });
    for (const linkedId of ids.slice(1)) revenueById.set(linkedId, { sales: 0, remainder: 0 });
  }

  const ordinaryRows = rows.filter(row => !revenueById.has(String(row.id)));
  const payments = listActualCashOutflowItems(ordinaryRows, accounts, month, classifications?.outflow);
  const paymentRows = new Set(payments.map(item => item.transaction));
  const incomeRows: Array<{ transaction: CashReportTransaction; amount: number }> = [];
  let salesReceipts = -(classifications?.salesReduction ?? 0);
  let cardDeposits = 0;
  let investmentCashFlow = 0;
  let otherFundAdjustment = 0;
  for (const row of rows) {
    const id = String(row.id);
    const classifiedRevenue = revenueById.get(id);
    if (classifiedRevenue) {
      salesReceipts += classifiedRevenue.sales;
      if (row.type === "income" && classifiedRevenue.remainder !== 0) incomeRows.push({ transaction: row, amount: classifiedRevenue.remainder });
      if (row.type !== "income") otherFundAdjustment += classifiedRevenue.remainder;
      continue;
    }
    if (paymentRows.has(row) || classifications?.outflow.has(id)) continue;
    const amount = net(row);
    if (row.type === "opening" || amount === 0) continue;
    if (isInvestmentCashMovement(row)) investmentCashFlow += amount;
    else if (row.type === "sales") salesReceipts += amount;
    else if (row.type === "card_settlement_deposit") cardDeposits += amount;
    else if (row.type === "income") incomeRows.push({ transaction: row, amount });
    else otherFundAdjustment += amount;
  }
  salesReceipts = roundLedgerMoney(salesReceipts + cardDeposits);
  const otherCashIncome = roundLedgerMoney(incomeRows.reduce((sum, row) => sum + row.amount, 0));
  return {
    expenseBreakdown: buildActualCashExpenseBreakdown(ordinaryRows, categories, allocations, accounts, month, classifications),
    actualCashOutflowMovement: roundLedgerMoney(payments.reduce((sum, item) => sum + item.amount, 0)),
    investmentCashFlow: roundLedgerMoney(investmentCashFlow),
    otherFundAdjustment: roundLedgerMoney(otherFundAdjustment),
    operatingIncomeMovement: roundLedgerMoney(salesReceipts + otherCashIncome),
    receipts: { salesReceipts, otherCashIncome, netReceipts: roundLedgerMoney(salesReceipts + otherCashIncome),
      cardDeposits: roundLedgerMoney(cardDeposits), incomeRows, conflicts },
  };
}
