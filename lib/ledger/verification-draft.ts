// Keep the original request through a lost response or reload in the current tab.
export function verificationDraftKey(flow: "manual" | "card") {
  const user = JSON.parse(localStorage.getItem("baba_user") || "null");
  if (!user?.id) throw new Error("LEDGER_SESSION_REQUIRED");
  return `ledger-verification:${user.id}:${flow}`;
}

export function heldLedgerDraftKey(storageKey: string, identity: string) {
  return `${storageKey}:held:${identity}`;
}

export function parkLedgerDraft(storageKey: string, identity: string, expected: object) {
  const original = sessionStorage.getItem(storageKey);
  if (original !== JSON.stringify(expected)) throw new Error("LEDGER_STATUS_PENDING");
  sessionStorage.setItem(heldLedgerDraftKey(storageKey, identity), original);
  sessionStorage.removeItem(storageKey);
}

export function resumeLedgerDraft(storageKey: string, identity: string) {
  const key = heldLedgerDraftKey(storageKey, identity);
  const held = sessionStorage.getItem(key);
  if (held !== null) {
    if (sessionStorage.getItem(storageKey)) throw new Error("LEDGER_STATUS_PENDING");
    sessionStorage.setItem(storageKey, held);
    sessionStorage.removeItem(key);
  }
  return held;
}
