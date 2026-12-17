export type BulkAllocation = { paymentDate: string; fundAccountId: number; amount: number };
export type BulkEmployeePayment = {
  userId: number;
  calculationHash: string;
  amountBasis: "app" | "statement";
  actualPaidAmount: number;
  differenceReason: string;
  allocations: BulkAllocation[];
};
export type BulkResidual = BulkAllocation & { reason: string };
export type BulkPaymentRequest = { requestId: string; month: string; payments: BulkEmployeePayment[]; residuals: BulkResidual[] };

export const BULK_PAYMENT_ENDPOINT = "/api/admin/payroll/payments/bulk";
export const validBulkPaymentId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const positiveAmount = (amount: unknown): amount is number => typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0;
export const validBulkPaymentDate = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^[2-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
export const paymentGroupKey = (allocation: Pick<BulkAllocation, "paymentDate" | "fundAccountId">) =>
  `${allocation.paymentDate}:${allocation.fundAccountId}`;

export function summarizeBulkPayments(payments: readonly BulkEmployeePayment[], residuals: readonly BulkResidual[]) {
  const groups = new Map<string, BulkAllocation & { residual: number }>();
  let actual = 0;
  for (const employee of payments) {
    actual += employee.actualPaidAmount;
    for (const allocation of employee.allocations) {
      const key = paymentGroupKey(allocation);
      const group = groups.get(key);
      if (group) group.amount += allocation.amount;
      else groups.set(key, { ...allocation, residual: 0 });
    }
  }
  for (const residual of residuals) {
    const group = groups.get(paymentGroupKey(residual));
    if (group) group.residual += residual.amount;
  }
  const rows = [...groups.values()].sort((a, b) => a.paymentDate.localeCompare(b.paymentDate) || a.fundAccountId - b.fundAccountId);
  const residualTotal = rows.reduce((sum, group) => sum + group.residual, 0);
  const byAccount = new Map<number, number>();
  for (const row of rows) byAccount.set(row.fundAccountId, (byAccount.get(row.fundAccountId) ?? 0) + row.amount + row.residual);
  return { actual, rows, byAccount, residualTotal, withdrawalTotal: actual + residualTotal };
}

const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : null;
const dateAccount = (row: Record<string, unknown>) => validBulkPaymentDate(row.paymentDate) && positiveAmount(row.fundAccountId)
  ? { paymentDate: row.paymentDate, fundAccountId: row.fundAccountId } : null;
const reason = (value: unknown) => typeof value === "string" && value.length <= 500 ? value.trim() : null;

// Canonical order makes a retry with reordered employees or transfers the same request.
export function parseBulkPaymentRequest(input: unknown): BulkPaymentRequest | null {
  const body = object(input);
  if (!body || !validBulkPaymentId(body.requestId) || typeof body.month !== "string" || !validBulkPaymentDate(body.month + "-01")
      || !Array.isArray(body.payments) || body.payments.length < 1 || body.payments.length > 250
      || !Array.isArray(body.residuals) || body.residuals.length > 250) return null;
  const payments: BulkEmployeePayment[] = [];
  const users = new Set<number>();
  for (const value of body.payments) {
    const row = object(value);
    if (!row || !positiveAmount(row.userId) || users.has(row.userId)
        || (row.amountBasis !== "app" && row.amountBasis !== "statement")
        || typeof row.calculationHash !== "string" || !/^[0-9a-f]{64}$/.test(row.calculationHash)
        || !positiveAmount(row.actualPaidAmount) || !Array.isArray(row.allocations)
        || row.allocations.length < 1 || row.allocations.length > 20) return null;
    const differenceReason = reason(row.differenceReason);
    if (differenceReason === null) return null;
    const allocations: BulkAllocation[] = [];
    const keys = new Set<string>();
    for (const entry of row.allocations) {
      const transfer = object(entry);
      const scope = transfer && dateAccount(transfer);
      if (!transfer || !scope || !positiveAmount(transfer.amount) || keys.has(paymentGroupKey(scope))) return null;
      keys.add(paymentGroupKey(scope));
      allocations.push({ ...scope, amount: transfer.amount });
    }
    if (allocations.reduce((sum, transfer) => sum + transfer.amount, 0) !== row.actualPaidAmount) return null;
    allocations.sort((a, b) => a.paymentDate.localeCompare(b.paymentDate) || a.fundAccountId - b.fundAccountId);
    users.add(row.userId);
    payments.push({ userId: row.userId, calculationHash: row.calculationHash, amountBasis: row.amountBasis,
      actualPaidAmount: row.actualPaidAmount, differenceReason, allocations });
  }
  payments.sort((a, b) => a.userId - b.userId);

  const residuals: BulkResidual[] = [];
  const groups = new Map(summarizeBulkPayments(payments, []).rows.map(row => [paymentGroupKey(row), row.amount]));
  const residualKeys = new Set<string>();
  for (const value of body.residuals) {
    const row = object(value);
    const scope = row && dateAccount(row);
    const explanation = row && reason(row.reason);
    if (!row || !scope || !explanation || typeof row.amount !== "number" || !Number.isSafeInteger(row.amount)
        || row.amount === 0 || Math.abs(row.amount) > 1000) return null;
    const key = paymentGroupKey(scope);
    const groupAmount = groups.get(key);
    if (groupAmount === undefined || groupAmount + row.amount <= 0 || residualKeys.has(key)) return null;
    residualKeys.add(key);
    residuals.push({ ...scope, amount: row.amount, reason: explanation });
  }
  residuals.sort((a, b) => a.paymentDate.localeCompare(b.paymentDate) || a.fundAccountId - b.fundAccountId);
  const totals = summarizeBulkPayments(payments, residuals);
  if (!Number.isSafeInteger(totals.actual) || !Number.isSafeInteger(totals.withdrawalTotal)) return null;
  return { requestId: body.requestId.toLowerCase(), month: body.month, payments, residuals };
}
