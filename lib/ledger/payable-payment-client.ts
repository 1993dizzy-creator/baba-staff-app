// One logical attempt per user/party in this tab. Uncertain outcomes survive reloads.
export type PayablePaymentBody = {
  partyId: number; fundAccountId: number; occurredAt: string; amount: number;
  allocations: { payableId: number; allocatedAmount: number }[]; memo: string | null;
};
export type PendingPayablePayment = {
  requestId: string; body: PayablePaymentBody; fixedRequestId?: true; requireReconciliation?: true;
};
export function requiresPayablePaymentReconciliation(pending: PendingPayablePayment | null): boolean {
  return pending?.fixedRequestId === true || pending?.requireReconciliation === true;
}
const changedEvent = "ledger-payable-payment-changed";
const running = new Map<string, Promise<void>>();
const reconciling = new Set<string>();
// Only V2 business validation results prove this key has no successful payment.
// Authentication/API refusals can occur AFTER an earlier committed response was lost.
const refusedPaymentCodes = new Set(["INVALID_AMOUNT", "INVALID_PARTY", "INVALID_ACCOUNT", "INVALID_ALLOCATIONS", "DUPLICATE_PAYABLE", "PAYABLE_PARTY_MISMATCH", "INVALID_ALLOCATION", "ALLOCATION_SUM_MISMATCH", "AMOUNT_EXCEEDS_OUTSTANDING", "ALREADY_PAID"]);
function storagePrefix() {
  const user = JSON.parse(localStorage.getItem("baba_user") || "null");
  if (!user?.id) throw new Error("PAYMENT_SESSION_REQUIRED");
  return `ledger-payable-payment:${user.id}:`;
}
function storageKey(partyId: number) {
  return storagePrefix() + partyId;
}
function canonical(body: PayablePaymentBody) {
  return JSON.stringify({ partyId: body.partyId, fundAccountId: body.fundAccountId, amount: body.amount, occurredAt: new Date(body.occurredAt).toISOString(),
    allocations: [...body.allocations].sort((a, b) => a.payableId - b.payableId)
      .map(({ payableId, allocatedAmount }) => ({ payableId, allocatedAmount })),
    memo: body.memo?.replace(/^ +| +$/g, "") || null });
}
export function normalizePayableRequestId(input: string): string {
  const id = input.trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id : "";
}
export function pendingPayablePayment(partyId: number): PendingPayablePayment | null {
  const raw = sessionStorage.getItem(storageKey(partyId));
  return raw ? JSON.parse(raw) as PendingPayablePayment : null;
}
export function payableReconciliationParties(): number[] {
  const prefix = storagePrefix();
  return Object.keys(sessionStorage).filter(key => key.startsWith(prefix))
    .map(key => Number(key.slice(prefix.length)))
    .filter(partyId => Number.isSafeInteger(partyId) && partyId > 0 && requiresPayablePaymentReconciliation(pendingPayablePayment(partyId)));
}
function changed() { window.dispatchEvent(new Event(changedEvent)); }
export function subscribePayablePayment(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === "baba_user" || event.key === null) listener();
  };
  window.addEventListener(changedEvent, listener);
  window.addEventListener("baba_user_updated", listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(changedEvent, listener);
    window.removeEventListener("baba_user_updated", listener);
    window.removeEventListener("storage", onStorage);
  };
}
export async function reconcileFixedPayablePayment(
  displayed: PendingPayablePayment,
  onConfirmed: () => Promise<void>,
): Promise<"completed" | "unconfirmed" | "rejected"> {
  const { partyId } = displayed.body;
  const key = storageKey(partyId);
  const stored = sessionStorage.getItem(key);
  const pending = stored ? JSON.parse(stored) as PendingPayablePayment : null;
  if (!pending || !requiresPayablePaymentReconciliation(pending)
    || JSON.stringify(pending) !== JSON.stringify(displayed) || running.has(key) || reconciling.has(key)) {
    throw new Error("PAYMENT_REQUEST_PENDING");
  }
  const assertCurrent = () => {
    if (storageKey(partyId) !== key || sessionStorage.getItem(key) !== stored) throw new Error("PAYMENT_REQUEST_PENDING");
  };

  reconciling.add(key);
  try {
    const response = await fetch("/api/admin/ledger/payables/pay/status", {
      method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...pending.body, requestId: pending.requestId }),
    }).catch(() => { throw new Error("PAYMENT_STATUS_UNAVAILABLE"); });
    const result = await response.json().catch(() => null);
    assertCurrent();
    if (!response.ok || !result?.ok) throw new Error("PAYMENT_STATUS_UNAVAILABLE");
    if (result.status === "rejected") return "rejected";
    if (result.status !== "completed" || typeof result.paymentTransactionId !== "string"
      || !/^[1-9]\d*$/.test(result.paymentTransactionId)) return "unconfirmed";

    try { await onConfirmed(); } catch { throw new Error("PAYMENT_REFRESH_FAILED"); }
    assertCurrent();
    sessionStorage.removeItem(key);
    changed();
    return "completed";
  } finally {
    reconciling.delete(key);
  }
}

export function sendPayablePayment(
  body: PayablePaymentBody,
  onConfirmed: () => Promise<void>,
  options?: { requestId: string; recover?: true },
): Promise<void> {
  const requestId = options && normalizePayableRequestId(options.requestId);
  if (options && !requestId) return Promise.reject(new Error("INVALID_REQUEST_ID"));
  const key = storageKey(body.partyId);
  const pending = pendingPayablePayment(body.partyId);
  if (options?.recover && !pending) return Promise.reject(new Error("PAYMENT_REQUEST_PENDING"));
  // Hold fixed requests at the send boundary. Recovery validates a confirmed
  // payment using only the status endpoint and never enters this payment path.
  if (requiresPayablePaymentReconciliation(pending)) {
    return Promise.reject(new Error("PAYMENT_REQUEST_PENDING"));
  }
  if (pending && (
    (requestId ? pending.requestId.toLowerCase() !== requestId : pending.fixedRequestId)
    || canonical(pending.body) !== canonical(body)
  )) return Promise.reject(new Error("PAYMENT_REQUEST_PENDING"));
  const active = running.get(key);
  if (active) return active;
  const attempt: PendingPayablePayment = pending ?? {
    requestId: requestId || crypto.randomUUID(), body,
    ...(requestId && { fixedRequestId: true }),
  };
  // Storage failure prevents sending: losing the key would make retry unsafe.
  if (!pending) sessionStorage.setItem(key, JSON.stringify(attempt));
  // An explicit submission shows its exact body. Recovery always uses the stored body.
  const submittedBody = options && !options.recover ? body : attempt.body;
  const work = (async () => {
    const response = await fetch("/api/admin/ledger/payables/pay", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...submittedBody, requestId: attempt.requestId }),
    });
    const result = await response.json();
    if (!response.ok) {
      if ([400, 409].includes(response.status) && refusedPaymentCodes.has(result.code)) {
        sessionStorage.removeItem(key); changed();
      }
      throw new Error(result.code || "PAYMENT_FAILED");
    }
    if (!result.ok || result.result?.status !== "paid") throw new Error("PAYMENT_RESULT_UNCERTAIN");
    if (storageKey(body.partyId) !== key) throw new Error("PAYMENT_SESSION_REQUIRED");
    await onConfirmed(); // Retain the key if refreshing displayed balances fails.
    if (storageKey(body.partyId) !== key) throw new Error("PAYMENT_SESSION_REQUIRED");
    sessionStorage.removeItem(key);
  })().finally(() => { running.delete(key); changed(); });
  running.set(key, work);
  changed();
  return work;
}
