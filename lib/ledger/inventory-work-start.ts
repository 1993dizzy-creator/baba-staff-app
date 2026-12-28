/** Longest wait for the ledger's own reads before the inventory work summary starts anyway. */
export const INVENTORY_WORK_MAX_WAIT_MS = 3000;

/** Settles when the core ledger reads end (either way), the wait limit passes, or the request is cancelled. */
export function waitForLedgerCore(core: Promise<unknown> | null, signal: AbortSignal, maxWaitMs = INVENTORY_WORK_MAX_WAIT_MS): Promise<void> {
  if (!core || signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, maxWaitMs);
    signal.addEventListener("abort", finish, { once: true });
    void core.then(finish, finish);
  });
}
