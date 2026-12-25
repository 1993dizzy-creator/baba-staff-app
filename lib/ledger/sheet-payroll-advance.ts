// F-9-C: a salary advance the ledger sheet shows as paid but the APP is missing. The writer
// (ledger_record_sheet_payroll_advance_v1) re-checks everything; this validates the request shape.
import { getBusinessDate } from "../common/business-time.ts";
import { sheetSourceError } from "./purchase-difference-settlement.ts";

export type SheetPayrollAdvanceBody = {
  requestId: string; userId: number;
  employeeName: string; // as written in the sheet; must belong to this employee only
  amount: number; occurredAt: string; fromAccountId: number;
  payrollMonth: string; // YYYY-MM-01, the month it is deducted from
  sheetReference: string;
  sheetSourceKey: string; // sheet-entry:<file>:<tab>:<business date>:<entry id>
  paymentConfirmed: true; // the person or agent sending this states the sheet shows it paid
  separateTransactionIds: number[]; // same-amount advances checked to be different payments
  memo: string | null;
};
export type SheetAdvanceCandidate = { transactionId: number | null; payrollAdjustmentId: number | null };
export type SheetAdvanceRecord = { transactionId: number; payrollAdjustmentId: number };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OCCURRED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/;
const FIELDS = ["requestId", "userId", "employeeName", "amount", "occurredAt", "fromAccountId", "payrollMonth", "sheetReference", "sheetSourceKey", "paymentConfirmed", "separateTransactionIds", "memo"];
const positiveId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.trim().length <= max;

// A success without both ids proves nothing: null keeps the request pending.
export function sheetAdvanceRecord(value: unknown): SheetAdvanceRecord | null {
  const record = value as SheetAdvanceRecord | null | undefined;
  return positiveId(record?.transactionId) && positiveId(record?.payrollAdjustmentId)
    ? { transactionId: record.transactionId, payrollAdjustmentId: record.payrollAdjustmentId } : null;
}

// What the sheet reference itself says about the month: 12월, T12, Tháng 12, 2026-12, 12/2026, 202612.
// Same rules as ledger_sheet_month_check_v1. Several months, an impossible one, or none at all is not guessed.
export function sheetMonthError(sheetReference: string, tabId: string, payrollMonth: string): "SHEET_SOURCE_UNCLEAR" | "SHEET_SOURCE_MISMATCH" | null {
  const name = sheetReference.split("!")[0].normalize("NFC").replace(/[\s'"$]/g, "").toLowerCase();
  const all = (pattern: RegExp, group = 1) => [...name.matchAll(pattern)].map(match => Number(match[group]));
  const months = [...new Set([
    ...all(/([0-9]{1,4})월/g), ...all(/(^|[^a-z])(?:tháng|thang|t)[.]?([0-9]{1,4})/g, 2),
    ...all(/(?<![0-9])20[0-9]{2}[-./_년]?(0[1-9]|1[0-2]|[1-9])(?![0-9])/g),
    ...all(/(?<![0-9])20[0-9]{2}(0[1-9]|1[0-2])[0-3][0-9](?![0-9])/g),
    ...all(/(?<![0-9])(0?[1-9]|1[0-2])[-./_]20[0-9]{2}(?![0-9])/g),
  ])];
  const years = [...new Set([...all(/(?<![0-9])(20[0-9]{2})/g), ...all(/(?<![0-9])([0-9]{2})년/g).map(year => 2000 + year)])];
  if (months.length > 1 || years.length > 1 || months.some(month => month < 1 || month > 12)
    || /(?<![0-9])[0-9]{1,2}월?[-~][0-9]{1,2}월/.test(name)) return "SHEET_SOURCE_UNCLEAR";
  const [year, month] = payrollMonth.split("-").map(Number);
  if ((months.length && months[0] !== month) || (years.length && years[0] !== year)) return "SHEET_SOURCE_MISMATCH";
  return !months.length && !/^20\d{2}(0[1-9]|1[0-2])01$/.test(tabId) ? "SHEET_SOURCE_UNCLEAR" : null;
}

export function sheetAdvanceDateError(body: Pick<SheetPayrollAdvanceBody, "occurredAt" | "payrollMonth" | "sheetSourceKey" | "sheetReference">) {
  const businessDate = getBusinessDate(new Date(body.occurredAt));
  return sheetSourceError(body.sheetSourceKey, body.sheetReference, businessDate)
    ?? sheetMonthError(body.sheetReference, body.sheetSourceKey.trim().split(":")[2] ?? "", businessDate)
    ?? (body.payrollMonth !== `${businessDate.slice(0, 7)}-01` ? "PAYROLL_MONTH_MISMATCH" as const : null);
}

// The write and status routes send the same RPC arguments; a string is the refusal code.
export function sheetPayrollAdvanceRpcArgs(input: unknown, actorUserId: number) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "INVALID_BODY";
  const record = input as Record<string, unknown>, body = input as SheetPayrollAdvanceBody;
  if (record.paymentConfirmed !== true) return "CONFIRMATION_REQUIRED";
  if (Object.keys(record).length !== FIELDS.length || FIELDS.some(key => !Object.hasOwn(record, key))) return "INVALID_BODY";
  if (typeof record.requestId !== "string" || !UUID.test(record.requestId) || !positiveId(record.userId) || !text(record.employeeName, 200)
    || !positiveId(record.amount) || !positiveId(record.fromAccountId)
    || typeof record.occurredAt !== "string" || !OCCURRED_AT.test(record.occurredAt) || Number.isNaN(Date.parse(record.occurredAt))
    || typeof record.payrollMonth !== "string" || !/^\d{4}-(0[1-9]|1[0-2])-01$/.test(record.payrollMonth)
    || !text(record.sheetReference, 200) || !text(record.sheetSourceKey, 240)
    || !Array.isArray(record.separateTransactionIds) || record.separateTransactionIds.length > 50 || !record.separateTransactionIds.every(positiveId)
    || !(record.memo === null || (typeof record.memo === "string" && record.memo.trim().length <= 500))) return "INVALID_BODY";
  const dateError = sheetAdvanceDateError(body);
  if (dateError) return dateError;
  return {
    p_request_id: body.requestId, p_user_id: body.userId, p_employee_name: body.employeeName, p_amount: body.amount, p_occurred_at: body.occurredAt,
    p_from_account_id: body.fromAccountId, p_payroll_month: body.payrollMonth, p_sheet_reference: body.sheetReference, p_sheet_source_key: body.sheetSourceKey,
    p_payment_confirmed: true, p_separate_transaction_ids: body.separateTransactionIds, p_memo: body.memo, p_actor_user_id: actorUserId,
  };
}
