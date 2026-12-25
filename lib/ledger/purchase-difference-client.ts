// One pending settlement per user in this tab; an uncertain outcome survives a reload and is
// resolved by the read-only status route, or resent when that route finds no trace of the key.
import { pendingPayablePayment } from "./payable-payment-client.ts";
import { DIFFERENCE_SETTLEMENT_PARTY_ID, type DifferenceSettlementBody } from "./purchase-difference-settlement.ts";

export type DifferenceSettlementRequest = DifferenceSettlementBody & { requestId: string };
const path = "/api/admin/ledger/payables/settle-difference";
function storageKey() {
  const user = JSON.parse(localStorage.getItem("baba_user") || "null");
  if (!user?.id) throw new Error("PAYMENT_SESSION_REQUIRED");
  return `ledger-purchase-difference:${user.id}:${DIFFERENCE_SETTLEMENT_PARTY_ID}`;
}
export function pendingDifferenceSettlement(): DifferenceSettlementRequest | null {
  const raw = sessionStorage.getItem(storageKey());
  return raw ? JSON.parse(raw) as DifferenceSettlementRequest : null;
}
const post = (url: string, body: DifferenceSettlementRequest) => fetch(url, {
  method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

// Answers that do not prove the request recorded nothing.
const uncertain = new Set(["FORBIDDEN", "IDEMPOTENCY_STATE_INVALID", "SETTLEMENT_EVIDENCE_MISMATCH"]);
// Refused before any lookup: proof only for a request that was never sent before.
const neverSent = new Set(["INVALID_BODY", "CONFIRMATION_REQUIRED", "SHEET_SOURCE_UNCLEAR", "SHEET_SOURCE_MISMATCH", "SETTLEMENT_NOT_AVAILABLE", "IDEMPOTENCY_CONFLICT"]);
let sending = false;
async function send(request: DifferenceSettlementRequest, onConfirmed: () => Promise<void>, resend: boolean) {
  const key = storageKey(), stored = JSON.stringify(request);
  if (sending || (resend ? sessionStorage.getItem(key) !== stored : pendingDifferenceSettlement()) || pendingPayablePayment(request.partyId)) throw new Error("PAYMENT_REQUEST_PENDING");
  sending = true;
  try {
    sessionStorage.setItem(key, stored); // Storage failure prevents sending.
    const response = await post(path, request);
    const result = await response.json();
    if (!response.ok || !result.ok) {
      const code = String(result.code || "SETTLEMENT_FAILED");
      if (neverSent.has(code) ? !resend : result.refused === true && !uncertain.has(code)) sessionStorage.removeItem(key);
      throw new Error(code);
    }
    try { await onConfirmed(); } catch { throw new Error("PAYMENT_REFRESH_FAILED"); }
    sessionStorage.removeItem(key);
  } finally { sending = false; }
}
export const sendDifferenceSettlement = (request: DifferenceSettlementRequest, onConfirmed: () => Promise<void>) => send(request, onConfirmed, false);

type Outcome = { status: "completed" | "unconfirmed" | "rejected"; reason?: string; resendable?: boolean };
export async function checkDifferenceSettlement(request: DifferenceSettlementRequest, onConfirmed: () => Promise<void>): Promise<Outcome> {
  const key = storageKey();
  const response = await post(`${path}/status`, request).catch(() => null);
  const result = await response?.json().catch(() => null);
  if (!response?.ok || !result?.ok) throw new Error("PAYMENT_STATUS_UNAVAILABLE");
  if (result.status !== "completed" && result.status !== "rejected") return { status: "unconfirmed", resendable: result.resendable === true };
  if (result.status === "completed") { try { await onConfirmed(); } catch { throw new Error("PAYMENT_REFRESH_FAILED"); } }
  if (sessionStorage.getItem(key) === JSON.stringify(request)) sessionStorage.removeItem(key);
  return { status: result.status, reason: result.reason };
}

// Sends the pending request again only if the server, asked now, has no trace of its key.
export async function resendDifferenceSettlement(request: DifferenceSettlementRequest, onConfirmed: () => Promise<void>): Promise<Outcome> {
  const outcome = await checkDifferenceSettlement(request, onConfirmed);
  if (outcome.status !== "unconfirmed") return outcome;
  if (!outcome.resendable) throw new Error("SETTLEMENT_EVIDENCE_MISMATCH");
  await send(request, onConfirmed, true);
  return { status: "completed" };
}
