// One pending settlement per user in this tab; an uncertain outcome survives a reload and is
// resolved by the read-only status route or by resending the same key and body.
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

let sending = false;
export async function sendDifferenceSettlement(request: DifferenceSettlementRequest, onConfirmed: () => Promise<void>) {
  const key = storageKey(), pending = pendingDifferenceSettlement(), stored = JSON.stringify(request);
  if (sending || (pending && JSON.stringify(pending) !== stored) || pendingPayablePayment(request.partyId)) throw new Error("PAYMENT_REQUEST_PENDING");
  sending = true;
  try {
    sessionStorage.setItem(key, stored); // Storage failure prevents sending.
    const response = await post(path, request);
    const result = await response.json();
    if (!response.ok || !result.ok) {
      const code = String(result.code || "SETTLEMENT_FAILED");
      // These answers prove this key and body recorded nothing. Anything else stays pending.
      if (code === "INVALID_BODY" || code === "SETTLEMENT_NOT_AVAILABLE"
        || (result.refused === true && !["FORBIDDEN", "IDEMPOTENCY_STATE_INVALID"].includes(code))) sessionStorage.removeItem(key);
      throw new Error(code);
    }
    try { await onConfirmed(); } catch { throw new Error("PAYMENT_REFRESH_FAILED"); }
    sessionStorage.removeItem(key);
  } finally { sending = false; }
}

export async function checkDifferenceSettlement(request: DifferenceSettlementRequest, onConfirmed: () => Promise<void>): Promise<{ status: "completed" | "unconfirmed" | "rejected"; reason?: string }> {
  const key = storageKey();
  const response = await post(`${path}/status`, request).catch(() => null);
  const result = await response?.json().catch(() => null);
  if (!response?.ok || !result?.ok) throw new Error("PAYMENT_STATUS_UNAVAILABLE");
  if (result.status !== "completed" && result.status !== "rejected") return { status: "unconfirmed" };
  if (result.status === "completed") { try { await onConfirmed(); } catch { throw new Error("PAYMENT_REFRESH_FAILED"); } }
  if (sessionStorage.getItem(key) === JSON.stringify(request)) sessionStorage.removeItem(key);
  return { status: result.status, reason: result.reason };
}
