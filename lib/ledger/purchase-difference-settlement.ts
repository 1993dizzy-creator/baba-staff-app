// F-9-B: An Liên fruit paid in full at purchase. The writer
// (ledger_settle_purchase_difference_v1) re-checks everything here; this only decides what the
// screen may offer and validates the request shape.
import { sumPayableAmounts, type PurchaseSettlement } from "./payables.ts";

export const DIFFERENCE_SETTLEMENT_PARTY_ID = 27; // An Liên, by ledger party id, never by name
export const DIFFERENCE_SETTLEMENT_LIMIT = 10_000; // exclusive, for the whole purchase day
export const SETTLEMENT_BASES = ["prepaid", "same_day_final"] as const;
export type SettlementBasis = typeof SETTLEMENT_BASES[number];
export type DifferenceSettlementBody = {
  partyId: number; businessDate: string; payableIds: number[]; originalAmount: number; paidAmount: number;
  fundAccountId: number; occurredAt: string | null; paymentTransactionId: number | null;
  basis: SettlementBasis; sheetReference: string;
  sheetSourceKey: string; // sheet-entry:<file>:<tab>:<business date>:<entry id>
  paymentConfirmed: true; // the person or agent sending this states the sheet shows it fully paid
};
type OpenItem = { payableId: number; partyId: number; businessDate: string; remainingAmount: number; purchaseSettlement?: PurchaseSettlement };

// Returns the purchase day's open receipts and the one payment already recorded on them, if any.
export function differenceSettlementTarget(items: readonly OpenItem[]) {
  const open = items.filter(item => item.remainingAmount > 0);
  const first = open[0];
  if (!first || open.some(item => item.partyId !== DIFFERENCE_SETTLEMENT_PARTY_ID || item.businessDate !== first.businessDate)) return null;
  const payments = open.map(item => item.purchaseSettlement?.payments ?? []);
  const ids = new Set(payments.flat().map(payment => payment.transactionId));
  const recorded = payments.some(list => list.length > 0);
  // Mixed or several payments are not one settlement: leave them to a person.
  if (recorded && (ids.size !== 1 || payments.some(list => list.length !== 1) || payments[0][0].transactionId === null)) return null;
  return {
    partyId: first.partyId, businessDate: first.businessDate, payableIds: open.map(item => item.payableId),
    remainingAmount: sumPayableAmounts(open.map(item => item.remainingAmount)),
    paymentTransactionId: recorded ? payments[0][0].transactionId : null,
  };
}
export type DifferenceSettlementTarget = NonNullable<ReturnType<typeof differenceSettlementTarget>>;

export function planDifferenceSettlement(target: DifferenceSettlementTarget, paidAmount: number) {
  if (!Number.isFinite(paidAmount) || paidAmount <= 0 || Math.round(paidAmount * 1000) / 1000 !== paidAmount) return { error: "INVALID_AMOUNT" as const };
  const originalAmount = target.paymentTransactionId === null ? target.remainingAmount : sumPayableAmounts([paidAmount, target.remainingAmount]);
  const difference = sumPayableAmounts([originalAmount, -paidAmount]);
  if (difference < 0) return { error: "OVERPAID" as const };
  if (difference === 0) return { error: "NO_DIFFERENCE" as const };
  if (difference >= DIFFERENCE_SETTLEMENT_LIMIT) return { error: "DIFFERENCE_LIMIT_EXCEEDED" as const };
  return { originalAmount, paidAmount, difference, error: null };
}

// Same identity as fixed manual entries (manual-entry-verification.ts). Same rules as the writer: a
// row or cell position is not an identity, and the entry belongs to the settled day and its tab.
export function sheetSourceError(sourceKey: string, sheetReference: string, businessDate: string): "SHEET_SOURCE_UNCLEAR" | "SHEET_SOURCE_MISMATCH" | null {
  const source = /^sheet-entry:[\w-]{20,}:([\w-]+):(\d{4}-\d{2}-\d{2}):([a-z0-9][a-z0-9_-]{5,119})$/.exec(sourceKey.trim());
  if (!source || !/[a-z]{3}/.test(source[3]) || /(^|[-_])((row|line|cell|hang)[-_]?\d+|[a-uw-z]\d{1,6}|[a-z]{2}\d{1,6})($|[-_])/.test(source[3])
    || !/^[^!]+![A-Z]{1,3}[1-9]\d{0,5}$/.test(sheetReference.replace(/[\s$]/g, "").toUpperCase())) return "SHEET_SOURCE_UNCLEAR";
  if (source[2] !== businessDate || (/^20\d{2}(0[1-9]|1[0-2])01$/.test(source[1]) && source[1] !== `${businessDate.slice(0, 7).replace("-", "")}01`)) return "SHEET_SOURCE_MISMATCH";
  return null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELDS = ["requestId", "partyId", "businessDate", "payableIds", "originalAmount", "paidAmount", "fundAccountId", "occurredAt", "paymentTransactionId", "basis", "sheetReference", "sheetSourceKey", "paymentConfirmed"];
const positiveId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

// The settle and status routes send the same RPC arguments; a string is the refusal code.
export function differenceSettlementRpcArgs(input: unknown, actorUserId: number) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "INVALID_BODY";
  const body = input as Record<string, unknown>;
  if (body.paymentConfirmed !== true) return "CONFIRMATION_REQUIRED";
  if (Object.keys(body).length !== FIELDS.length || FIELDS.some(key => !Object.hasOwn(body, key))) return "INVALID_BODY";
  if (typeof body.requestId !== "string" || !UUID.test(body.requestId) || !positiveId(body.partyId) || !positiveId(body.fundAccountId)
    || typeof body.businessDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.businessDate) || Number.isNaN(Date.parse(body.businessDate))
    || !Array.isArray(body.payableIds) || !body.payableIds.length || body.payableIds.length > 200 || !body.payableIds.every(positiveId)
    || !amount(body.originalAmount) || !amount(body.paidAmount)
    || !(body.occurredAt === null || (typeof body.occurredAt === "string" && !Number.isNaN(Date.parse(body.occurredAt))))
    || !(body.paymentTransactionId === null || positiveId(body.paymentTransactionId))
    || (body.occurredAt === null) === (body.paymentTransactionId === null)
    || !SETTLEMENT_BASES.includes(body.basis as SettlementBasis)
    || typeof body.sheetReference !== "string" || !body.sheetReference.trim() || body.sheetReference.trim().length > 200
    || typeof body.sheetSourceKey !== "string" || body.sheetSourceKey.trim().length > 240) return "INVALID_BODY";
  const sourceError = sheetSourceError(body.sheetSourceKey, body.sheetReference, body.businessDate);
  if (sourceError) return sourceError;
  return {
    p_request_id: body.requestId, p_party_id: body.partyId, p_business_date: body.businessDate, p_payable_ids: body.payableIds as number[],
    p_original_amount: body.originalAmount, p_paid_amount: body.paidAmount, p_fund_account_id: body.fundAccountId, p_occurred_at: body.occurredAt,
    p_payment_transaction_id: body.paymentTransactionId, p_basis: body.basis as string, p_sheet_reference: body.sheetReference,
    p_sheet_source_key: body.sheetSourceKey, p_payment_confirmed: true, p_actor_user_id: actorUserId,
  };
}
