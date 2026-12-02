import type { RevenueReclassProjection } from "./effective-revenue.ts";

export function projectionMatchesPreflight(projection: readonly RevenueReclassProjection[] | null, digest: unknown) {
  const rows = projection ?? [];
  if (digest === undefined) return rows.length === 0;
  // Active rows are immutable. Replacement/reversal changes the active ID set.
  const activeIds = rows.map(row => String(row.id)).sort((a, b) => a.length - b.length || a.localeCompare(b));
  return digest === activeIds.join(",");
}

const PROJECTION_RPC = "ledger_revenue_reclass_projection_v1";

type ProjectionReader = {
  rpc(name: string, args: { p_from: string; p_to: string }): PromiseLike<{
    data: unknown;
    error: { code: string; message: string } | null;
  }>;
};

export async function readRevenueReclassification(db: ProjectionReader, from: string, endExclusive: string) {
  const to = new Date(Date.parse(endExclusive) - 86_400_000).toISOString().slice(0, 10);
  const { data, error } = await db.rpc(PROJECTION_RPC, { p_from: from, p_to: to });
  if (error) {
    if (error.code === "PGRST202" && error.message.startsWith(`Could not find the function public.${PROJECTION_RPC}(`)) return null;
    if (error.code === "42883" && error.message === `function public.${PROJECTION_RPC}(date, date) does not exist`) return null;
    throw error;
  }
  if (!Array.isArray(data) || !data.every(isProjection)) throw new Error("INVALID_LEDGER_REVENUE_PROJECTION");
  return data;
}

const isId = (value: unknown) => (typeof value === "number" || typeof value === "string") && /^[1-9]\d*$/.test(String(value));
const isAmount = (value: unknown) => (typeof value === "number" || typeof value === "string" && value.trim() !== "") && Number.isFinite(Number(value));
const isDate = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);

function isProjection(value: unknown): value is RevenueReclassProjection {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return isId(row.id) && isId(row.transactionId) && typeof row.originalType === "string" &&
    isDate(row.businessDate) && isDate(row.recognitionMonth) &&
    (row.sourceRecognitionMonth == null || isDate(row.sourceRecognitionMonth)) &&
    (row.originalRecognitionMonth == null || isDate(row.originalRecognitionMonth)) &&
    isAmount(row.salesAmount) && isAmount(row.paymentSwitchAmount) && isAmount(row.remainingAmount) &&
    (row.reconciliationDifference === undefined || isAmount(row.reconciliationDifference)) &&
    (row.linked === undefined || Array.isArray(row.linked) && row.linked.every(leg => leg && isId(leg.transactionId)));
}
