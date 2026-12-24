import type { TableOverview } from "./table-overview.ts";

export type PaymentObservation = { receiptId: number; firstVerifiedAt: string; expiresAt: string; expired: boolean };

/** A new DB-generated activation key is required for every OFF -> ON cycle. */
export function autoNormalActivation() {
  const key = process.env.BABA_TABLE_AUTO_NORMAL_ACTIVATION?.trim();
  return process.env.BABA_TABLE_AUTO_NORMAL_ENABLED?.trim() === "true"
    && process.env.POS_OPEN_ORDERS_READ_ENABLED?.trim() === "true"
    && key && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(key) ? key : null;
}

/** The database owns the automatic-return policy: 15 minutes from the first verified payment
 * (20261224163653), 30 before it is applied. Any other window is not trusted. */
export function observationWindow(observation: { firstVerifiedAt: string; expiresAt: string }) {
  const start = Date.parse(observation.firstVerifiedAt), end = Date.parse(observation.expiresAt);
  return Number.isFinite(start) && [15 * 60_000, 30 * 60_000].includes(end - start) ? { start, end } : null;
}

/** What the board may SHOW. Receipt ids only: it never authorizes a cleaning or a new observation. */
export type TableDisplayEvidence = { collecting: boolean; receipts: Record<string, { receiptId: number }>; cleanedTableIds: string[];
  observations: Record<string, PaymentObservation>; reviewTableIds: string[] };
type EvidenceContext = { keys: Record<string, { receiptId: number }>; cleanedTableIds: string[];
  observations?: Record<string, PaymentObservation>; reviewTableIds?: string[]; display?: unknown };
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const ids = (value: unknown): value is string[] => Array.isArray(value) && value.every(id => typeof id === "string");

/** `keys` is the execution contract and is empty while a POS collection runs. `display`
 * (20261224161754) is the DB's separate evidence for the board. A database without it, or any
 * malformed value, keeps the previous rule: no key, no payment shown. */
export function tableDisplayEvidence(context: EvidenceContext): TableDisplayEvidence {
  const d = context.display;
  if (record(d) && d.version === 1 && typeof d.collecting === "boolean" && ids(d.cleanedTableIds) && record(d.receipts)
    && Object.values(d.receipts).every(r => record(r) && Number.isSafeInteger(r.receiptId) && Number(r.receiptId) > 0)
    && (!context.observations || record(d.observations) && Object.values(d.observations).every(record) && ids(d.reviewTableIds))) {
    return { collecting: d.collecting, receipts: d.receipts as TableDisplayEvidence["receipts"], cleanedTableIds: d.cleanedTableIds,
      observations: (d.observations ?? {}) as TableDisplayEvidence["observations"], reviewTableIds: (d.reviewTableIds ?? []) as string[] };
  }
  return { collecting: false, receipts: context.keys, cleanedTableIds: context.cleanedTableIds, observations: context.observations ?? {},
    reviewTableIds: context.reviewTableIds ?? [] };
}

/** Only the server's current verified paid state can be retired. Never certify vacancy. */
export function applyPaymentObservations(overview: TableOverview, observations: Record<string, PaymentObservation>,
  eligible: Record<string, { receiptId: number }>, reviewTableIds: string[] = []) {
  for (const table of overview.tables) {
    if (table.state === "idle" && reviewTableIds.includes(table.id) && !eligible[table.id]) table.state = "unknown";
    if (table.state !== "paid") continue;
    const key = eligible[table.id], observation = observations[table.id];
    // Independent DB evidence is stricter than the display projection (e.g. merge conflicts).
    // `eligible` is the DB's display evidence, not permission to clean. Without it every paid
    // table, merged or not, is unknown.
    if (!key) { table.state = "unknown"; continue; }
    if (!observation || observation.receiptId !== key.receiptId) continue;
    const window = observationWindow(observation), now = Date.parse(overview.serverNow);
    if (!window || window.start > now) continue;
    table.paymentObservation = observation;
    if (observation.expired && now >= window.end) { table.state = "idle"; delete table.merge; }
  }
  if (overview.summary.paid !== null) overview.summary.paid = overview.tables.filter(t => t.state === "paid").length;
  overview.summary.unknown = overview.tables.filter(t => t.state === "unknown").length;
  if (overview.summary.unknown) {
    overview.summary.occupied = null; overview.summary.paid = null;
    if (overview.summary.occupiedConfirmed != null) overview.summary.occupiedPartial = true;
  }
}
