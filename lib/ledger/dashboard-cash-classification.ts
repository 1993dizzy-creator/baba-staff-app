import { businessFundMovementNet, type CashOutflowTransaction } from "./cash-outflow.ts";

const kinds = ["supplier_payment", "supplier_difference", "payroll_advance", "noncash_writeoff", "settlement_discount", "insurance_payment"] as const;
export type CashClassification = {
  id: number | string;
  transaction_id: number | string;
  related_transaction_id: number | string | null;
  kind: typeof kinds[number];
  amount: number | string;
  evidence_audit_id: number | string;
};
export type CashClassificationProjection = { records: CashClassification[]; invalid: number; review: "pending" | "confirmed" | "stale" };

type ProjectionReader = {
  rpc(name: string, args: { p_from: string; p_end: string }): PromiseLike<{
    data: unknown;
    error: { code: string; message: string } | null;
  }>;
};

const rpc = "ledger_dashboard_cash_projection_v1";
const isId = (value: unknown) => /^[1-9]\d*$/.test(String(value));

export async function readDashboardCashClassifications(db: ProjectionReader, start: string, end: string) {
  const { data, error } = await db.rpc(rpc, { p_from: start, p_end: end });
  if (error?.code === "PGRST202" && error.message.startsWith(`Could not find the function public.${rpc}(`)) return null;
  if (error?.code === "42883" && error.message === `function public.${rpc}(date, date) does not exist`) return null;
  if (error) throw error;
  // The earlier array contract cannot attest audit linkage or source integrity.
  if (Array.isArray(data)) return null;
  const projection = data as CashClassificationProjection | null;
  if (!projection || !Array.isArray(projection.records) || !Number.isSafeInteger(projection.invalid) || projection.invalid < 0 ||
    !["pending", "confirmed", "stale"].includes(projection.review) ||
    !projection.records.every((row: CashClassification) => row && isId(row.id) && isId(row.transaction_id) &&
    (row.related_transaction_id === null || isId(row.related_transaction_id)) && isId(row.evidence_audit_id) &&
    kinds.includes(row.kind) && Number.isFinite(Number(row.amount)) && Number(row.amount) !== 0)) {
    throw new Error("INVALID_DASHBOARD_CASH_PROJECTION");
  }
  return projection as CashClassificationProjection;
}

export function cashClassificationStatus(projection: CashClassificationProjection | null, applied: number, invalid: number) {
  if (!projection) return "unavailable" as const;
  if (invalid > 0 || projection.review === "stale") return "review_required" as const;
  if (projection.review === "confirmed") return applied > 0 ? "complete" as const : "not_required" as const;
  return applied > 0 ? "partial" as const : "unregistered" as const;
}

export function classifyDashboardCash(
  rows: readonly CashOutflowTransaction[], evidence: readonly CashClassification[] | null,
  accounts: ReadonlySet<number>, revenueIds: ReadonlySet<string>,
) {
  const byId = new Map(rows.map(row => [String(row.id), row]));
  const uses = new Map<string, number>();
  for (const record of evidence ?? []) {
    for (const id of [record.transaction_id, record.related_transaction_id]) {
      if (id !== null) uses.set(String(id), (uses.get(String(id)) ?? 0) + 1);
    }
  }
  const outflow = new Map<string, { amount: number; kind: CashClassification["kind"]; evidence: CashClassification }>();
  let salesReduction = 0;
  let invalid = 0;
  let applied = 0;
  for (const record of evidence ?? []) {
    const id = String(record.transaction_id);
    const relatedId = String(record.related_transaction_id);
    const row = byId.get(id);
    const related = byId.get(relatedId);
    const amount = Number(record.amount);
    const net = row ? businessFundMovementNet(row, accounts) : 0;
    const relatedNet = related ? businessFundMovementNet(related, accounts) : 0;
    const signedIncome = row ? Number(row.amount) * Number(row.economic_effect_sign ?? 1) : 0;
    if (!row || row.status !== "confirmed" || uses.get(id) !== 1 || revenueIds.has(id) ||
      (record.related_transaction_id !== null && (!related || related.status !== "confirmed" || uses.get(relatedId) !== 1 || revenueIds.has(relatedId)))) {
      invalid += 1;
      continue;
    }
    if (record.kind === "noncash_writeoff" && amount > 0 && row.type === "expense" &&
        net === -amount && related?.type === "sales" && relatedNet >= amount &&
        Number(related.amount) * Number(related.economic_effect_sign ?? 1) >= amount) {
      outflow.set(id, { amount: 0, kind: record.kind, evidence: record });
      salesReduction += amount;
    } else if (record.kind === "settlement_discount" && amount > 0 && row.type === "income" &&
        net === amount && signedIncome === amount && related?.type === "payable_payment" && relatedNet <= -amount) {
      outflow.set(id, { amount: -amount, kind: record.kind, evidence: record });
    } else if (record.related_transaction_id === null && net === -amount &&
        ((["balance_adjustment", "expense"].includes(row.type) &&
          (record.kind === "supplier_difference" || (amount > 0 && record.kind === "supplier_payment"))) ||
          (["balance_adjustment", "payroll_payment"].includes(row.type) && amount > 0 && record.kind === "payroll_advance") ||
          (row.type === "expense" && amount > 0 && record.kind === "insurance_payment"))) {
      outflow.set(id, { amount, kind: record.kind, evidence: record });
    } else {
      invalid += 1;
      continue;
    }
    applied += 1;
  }
  return { outflow, salesReduction, applied, invalid, installed: evidence !== null };
}

export type DashboardCashClassification = ReturnType<typeof classifyDashboardCash>;
