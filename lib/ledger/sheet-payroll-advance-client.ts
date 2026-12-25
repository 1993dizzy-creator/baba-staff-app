// One pending sheet advance per user in this tab. An uncertain outcome survives a reload and is resolved by
// the read-only status route, or sent again when that route finds no trace of the key.
import { sheetAdvanceRecord, type SheetAdvanceCandidate, type SheetAdvanceRecord, type SheetPayrollAdvanceBody } from "./sheet-payroll-advance.ts";

const path = "/api/admin/ledger/payroll-advances/sheet";
type Outcome = { status: "completed" | "cancelled" | "unconfirmed"; resendable?: boolean };
export class SheetAdvanceError extends Error {
  candidates: SheetAdvanceCandidate[];
  constructor(code: string, candidates: SheetAdvanceCandidate[] = []) { super(code); this.candidates = candidates; }
}

function storageKey() {
  const user = JSON.parse(localStorage.getItem("baba_user") || "null");
  if (!user?.id) throw new Error("PAYMENT_SESSION_REQUIRED");
  return `ledger-sheet-advance:${user.id}`;
}
export function pendingSheetAdvance(): SheetPayrollAdvanceBody | null {
  const raw = sessionStorage.getItem(storageKey());
  return raw ? JSON.parse(raw) as SheetPayrollAdvanceBody : null;
}
const post = (url: string, body: SheetPayrollAdvanceBody) => fetch(url, {
  method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

// Answers that do not prove the request recorded nothing.
const uncertain = new Set(["FORBIDDEN", "EVIDENCE_MISMATCH", "ADVANCE_CANCELLED"]);
// Refused before any lookup: proof only for a request that was never sent before.
const neverSent = new Set(["INVALID_BODY", "CONFIRMATION_REQUIRED", "SHEET_SOURCE_UNCLEAR", "SHEET_SOURCE_MISMATCH", "PAYROLL_MONTH_MISMATCH", "SHEET_ADVANCE_NOT_AVAILABLE", "REQUEST_CONFLICT"]);
let sending = false;
async function send(request: SheetPayrollAdvanceBody, onConfirmed: (record: SheetAdvanceRecord) => Promise<void>, resend: boolean) {
  const key = storageKey(), stored = JSON.stringify(request);
  if (sending || (resend ? sessionStorage.getItem(key) !== stored : pendingSheetAdvance())) throw new Error("PAYMENT_REQUEST_PENDING");
  sending = true;
  try {
    sessionStorage.setItem(key, stored); // Storage failure prevents sending.
    const response = await post(path, request);
    const result = await response.json();
    if (!response.ok || !result.ok) {
      const code = String(result.code || "SHEET_ADVANCE_FAILED");
      if (neverSent.has(code) ? !resend : result.refused === true && !uncertain.has(code)) sessionStorage.removeItem(key);
      throw new SheetAdvanceError(code, Array.isArray(result.candidates) ? result.candidates : []);
    }
    const record = sheetAdvanceRecord(result.result);
    if (!record) throw new Error("SHEET_ADVANCE_INCOMPLETE"); // stays pending: ask the status route
    try { await onConfirmed(record); } catch { throw new Error("PAYMENT_REFRESH_FAILED"); }
    sessionStorage.removeItem(key);
  } finally { sending = false; }
}
export const sendSheetAdvance = (request: SheetPayrollAdvanceBody, onConfirmed: (record: SheetAdvanceRecord) => Promise<void>) => send(request, onConfirmed, false);

export async function checkSheetAdvance(request: SheetPayrollAdvanceBody, onConfirmed: (record: SheetAdvanceRecord) => Promise<void>): Promise<Outcome> {
  const key = storageKey();
  const response = await post(`${path}/status`, request).catch(() => null);
  const result = await response?.json().catch(() => null);
  if (!response?.ok || !result?.ok) throw new Error("PAYMENT_STATUS_UNAVAILABLE");
  if (result.status !== "completed" && result.status !== "cancelled") return { status: "unconfirmed", resendable: result.resendable === true };
  const record = sheetAdvanceRecord(result);
  if (!record) throw new Error("PAYMENT_STATUS_UNAVAILABLE");
  if (result.status === "completed") { try { await onConfirmed(record); } catch { throw new Error("PAYMENT_REFRESH_FAILED"); } }
  if (sessionStorage.getItem(key) === JSON.stringify(request)) sessionStorage.removeItem(key);
  return { status: result.status };
}

// Sends the pending request again only if the server, asked now, has no trace of its key.
export async function resendSheetAdvance(request: SheetPayrollAdvanceBody, onConfirmed: (record: SheetAdvanceRecord) => Promise<void>): Promise<Outcome> {
  const outcome = await checkSheetAdvance(request, onConfirmed);
  if (outcome.status !== "unconfirmed") return outcome;
  if (!outcome.resendable) throw new Error("EVIDENCE_MISMATCH");
  await send(request, onConfirmed, true);
  return { status: "completed" };
}
