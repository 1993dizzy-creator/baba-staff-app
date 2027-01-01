import "server-only";
import { supabaseServer } from "@/lib/supabase/server";
import { autoNormalActivation, observationWindow, type PaymentObservation } from "./table-auto-normal";
import { readCleaningState, savedEvidence } from "./table-cleaning-server";

/** The same auto context already holds this candidate's stored observation (current generation,
 * autoKey and receipt, not invalidated), so the observe RPC could only insert nothing for it.
 * Any missing, mismatched or malformed field counts as unproven and keeps the RPC. */
function alreadyObserved(observation: PaymentObservation | undefined, receiptId: number, serverNow: string | undefined) {
  if (!observation || typeof observation !== "object" || !Number.isSafeInteger(receiptId) || observation.receiptId !== receiptId
    || typeof observation.firstVerifiedAt !== "string" || typeof observation.expiresAt !== "string"
    || typeof observation.expired !== "boolean" || typeof serverNow !== "string") return false;
  const window = observationWindow(observation), now = Date.parse(serverNow);
  return !!window && Number.isFinite(now) && window.start <= now && observation.expired === (now >= window.end);
}

/** Called with Next after() only after a successful central collection commit.
 * Independent RPC/transaction; no provider access and no effect on the collector result.
 * Failed observations are retried by the next successful collection, never by GET.
 */
export async function observeVerifiedPayments() {
  const activation = autoNormalActivation();
  if (!activation) return;
  try {
    const state = await readCleaningState(new Date(), 2_000, undefined, undefined, true);
    if (!state?.context.observations || !state.guarded || state.base.snapshotStatus !== "ok") return;
    const tables = state.base.tables.filter(t => t.state === "paid" && state.context.keys[t.id]?.autoKey && !state.pending.has(state.context.keys[t.id].receiptId))
      .map(t => ({ tableId: t.id, receiptId: state.context.keys[t.id].receiptId, autoKey: state.context.keys[t.id].autoKey,
        evidence: savedEvidence(state, state.context.keys[t.id].receiptId) }));
    if (!tables.length) return;
    // Repeated runs re-send already observed tables; the RPC would lock, revalidate and save 0.
    // One new or unproven candidate still sends the whole unchanged batch.
    const observations = state.context.observations;
    if (tables.every(t => alreadyObserved(Object.hasOwn(observations, t.tableId) ? observations[t.tableId] : undefined,
      t.receiptId, state.context.serverNow))) return;
    const result = await supabaseServer.rpc("tables_observe_payments_v2", { p_scope: state.scope, p_day: state.day,
      p_activation: activation, p_tables: tables, p_snapshot: state.context.snapshot, p_receipts: state.context.receipts })
      .abortSignal(AbortSignal.timeout(2_000));
    if (result.error) throw Error("observation_failed");
  } catch {
    // Fixed diagnostic only: no provider payload, credentials, customer data or raw SQL.
    console.error("[TABLE_PAYMENT_OBSERVATION_FAILED]");
  }
}
