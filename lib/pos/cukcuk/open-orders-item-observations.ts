import type { CollectedOrder, OrderLine } from "./open-orders-core.ts";

export const ITEM_OBSERVATIONS_KEY = "orderItemObservations";
const VERSION = 1;
export const MAX_ITEM_OBSERVATIONS = 80;
export const MAX_ITEM_OBSERVATION_BYTES = 8192;
// Cooperative checkpoint budget. Synchronous work is checked at the next checkpoint.
export const ITEM_OBSERVATION_BUDGET_MS = 25;
const MAX_ORDERS = 4000;
const MAX_LINES = 12000;
// The existing collection schedule samples every five minutes during service.
const SAMPLE_INTERVAL_MS = 5 * 60_000;

export type ListingUncertainty = "listing_start_mismatch" | "listing_absent";
type Reason = ListingUncertainty | "order_missing" | "order_identity" | "observation_time" | "merge_related" | "quarantined"
  | "payment_or_status" | "table_context" | "incomplete_detail" | "line_identity"
  | "line_missing" | "line_replacement" | "monetary_detail" | "possible_transfer";
type Values = { quantity: number; price: number; amount: number };
type Event = { orderId: string } & (
  | { kind: "order_first_seen" | "header_status_5" }
  | { kind: "uncertain"; reason: Reason; detailId?: string }
  | { kind: "item_added" | "option_added"; detailId: string; parentDetailId?: string; observed: Values; moneyIncomplete?: true }
  | { kind: "item_changed" | "option_changed"; detailId: string; parentDetailId?: string;
      quantity?: [number, number]; price?: [number, number]; amount?: [number, number]; moneyIncomplete?: true }
);
type Candidate = { event: Event; flow?: "in" | "out" | "unknown" };
type Window = { from: string; to: string; elapsedMs: number };
type Gap = "sampled" | "over_sample_interval";
const observationVersion = { version: VERSION, baselineListing: "unavailable" } as const;
type Observation = typeof observationVersion & { window?: Window; gap?: Gap; eventCount?: number;
  droppedCount?: number; limits?: { eventCount: boolean; bytes: boolean }; events?: Event[] } & (
  | { status: "compared"; excluded: Partial<Record<Reason, number>>; omittedOrderCount: number }
  | { status: "baseline_missing" | "business_date_boundary" | "previous_failure" | "baseline_stale" | "input_limit" }
);
type Input = {
  // Contract 6 reads orders by the same scope/date used to claim this branch's collection.
  businessDate: string;
  windowFrom: string;
  baseline: { orders: readonly CollectedOrder[] | null; sync: unknown };
  orders: readonly CollectedOrder[];
  unverifiedListings: ReadonlyMap<string, ListingUncertainty>;
  detectedAt: number;
  staleAfterMs: number;
};

const identifier = (value: unknown) => typeof value === "string" && /^[a-z0-9_-]{1,64}$/i.test(value)
  && value !== "00000000-0000-0000-0000-000000000000" ? value.toLowerCase() : null;
const timestamp = (value: unknown) => typeof value === "string" && value.length <= 40
  && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
const open = (order: CollectedOrder) => order.statusClass === "open" && (order.status === 1 || order.status === 3);
const quarantined = (order: CollectedOrder) => Boolean(order.quarantinedAt || order.quarantineReason);
const links = (order?: CollectedOrder) => [order?.mergeTargetOrderId, order?.closureMergedIntoOrderId].filter(Boolean);
const values = ({ quantity, price, amount }: OrderLine): Values => ({ quantity, price, amount });

function orderIndex(orders: readonly CollectedOrder[], businessDate: string) {
  const index = new Map<string, CollectedOrder | null>();
  for (const order of orders) {
    const id = identifier(order?.orderId);
    if (id && order.businessDate === businessDate) index.set(id, index.has(id) ? null : order);
  }
  return index;
}

function lineIndex(order: CollectedOrder) {
  if (!order.lines?.length) return null;
  const index = new Map<string, OrderLine>();
  let amount = 0;
  for (const line of order.lines) {
    const id = identifier(line.detailId);
    if (!id || index.has(id) || ![line.quantity, line.price, line.amount].every(Number.isFinite)
      || line.quantity < 0 || line.price < 0 || line.amount < 0 || line.isOrphanOption
      || (line.unitName?.length ?? 0) > 64
      || line.isCanceled !== (line.quantity === 0)) return null;
    if (line.quantity > 0) amount += line.amount;
    index.set(id, line);
  }
  // A list with a valid shape can still be missing lines. Reconciliation is one
  // conservative check; discounted headers or unsupported line shapes may be excluded.
  for (const line of index.values()) {
    if (!line.isOption) continue;
    const parent = index.get(identifier(line.parentDetailId) ?? "");
    if (!parent || parent.isOption) return null;
  }
  return Math.abs(order.totalAmount - amount) <= 0.005 ? index : null;
}

const lineIdentity = (line: OrderLine) => JSON.stringify([
  identifier(line.itemId), identifier(line.additionId), identifier(line.parentDetailId), line.unitName, line.isOption,
]);

function sameIdentity(before: OrderLine, after: OrderLine) {
  return identifier(before.itemId) === identifier(after.itemId)
    && identifier(before.additionId) === identifier(after.additionId)
    && identifier(before.parentDetailId) === identifier(after.parentDetailId)
    && before.unitName === after.unitName && before.isOption === after.isOption;
}

function sameFacts(before: OrderLine, after: OrderLine) {
  return sameIdentity(before, after) && before.quantity === after.quantity && before.price === after.price
    && before.amount === after.amount && before.lineStatus === after.lineStatus
    && before.itemName === after.itemName && before.isOrphanOption === after.isOrphanOption;
}

function detailChanged(before: CollectedOrder, after: CollectedOrder) {
  if (before.status !== after.status || before.tableName !== after.tableName || before.totalAmount !== after.totalAmount
    || Boolean(before.closureReceiptId) !== Boolean(after.closureReceiptId)
    || quarantined(before) !== quarantined(after) || (before.mergeTargetOrderId ?? null) !== (after.mergeTargetOrderId ?? null)
    || (before.closureMergedIntoOrderId ?? null) !== (after.closureMergedIntoOrderId ?? null)
    || before.lines?.length !== after.lines?.length) return true;
  const old = new Map(before.lines?.map((line) => [line.detailId, line]));
  return after.lines?.some((line) => {
    const prior = old.get(line.detailId);
    return !prior || !sameFacts(prior, line);
  }) ?? false;
}

function verifiedLine(line: OrderLine, before: Map<string, OrderLine>, after: Map<string, OrderLine>) {
  if (line.lineStatus === 6 || (line.additionId !== null && !identifier(line.additionId))) return false;
  if (!line.isOption) return Boolean(identifier(line.itemId) && !line.parentDetailId && !line.additionId);
  const parentId = identifier(line.parentDetailId);
  const oldParent = parentId && before.get(parentId);
  const newParent = parentId && after.get(parentId);
  return Boolean((identifier(line.itemId) || identifier(line.additionId)) && oldParent && newParent
    && !oldParent.isOption && !newParent.isOption && identifier(oldParent.itemId)
    && oldParent.lineStatus !== 6 && newParent.lineStatus !== 6
    && oldParent.quantity > 0 && newParent.quantity > 0 && sameIdentity(oldParent, newParent));
}

function singleTable(order: CollectedOrder) {
  if ((order.tableName?.length ?? 0) > 64) return null;
  const name = order.tableName?.trim().toLowerCase();
  return name && !name.includes(",") ? name : null;
}

function lineObservations(orderId: string, before: Map<string, OrderLine>, after: Map<string, OrderLine>,
  sharedDetailIds: ReadonlySet<string>, checkpoint: () => void): Candidate[] {
  const result: Candidate[] = [];
  const replacement = [...before].some(([id, line]) => !after.has(id) || !sameIdentity(line, after.get(id)!));
  const increasing = new Set<string>();
  const decreasing = new Set<string>();
  for (const [id, line] of after) {
    const previous = before.get(id);
    if (previous && !sameIdentity(previous, line)) continue;
    if (line.quantity > (previous?.quantity ?? 0)) increasing.add(lineIdentity(line));
    if (previous && line.quantity < previous.quantity) decreasing.add(lineIdentity(previous));
  }
  for (const detailId of new Set([...before.keys(), ...after.keys()])) {
    checkpoint();
    const old = before.get(detailId);
    const current = after.get(detailId);
    if (!current) {
      result.push({ event: { kind: "uncertain", orderId, detailId, reason: "line_missing" }, flow: "out" });
      continue;
    }
    if (old && sameFacts(old, current)) continue;
    const identityChanged = old && !sameIdentity(old, current);
    const previousQuantity = old?.quantity ?? 0;
    // Quantities on different items cannot establish a direction of movement.
    const flow = identityChanged && (previousQuantity > 0 || current.quantity > 0) ? "unknown"
      : current.quantity < previousQuantity ? "out" : current.quantity > previousQuantity ? "in" : undefined;
    const parentDetailId = identifier(current.parentDetailId);
    const identityUncertain = sharedDetailIds.has(detailId) || (parentDetailId && sharedDetailIds.has(parentDetailId))
      || identityChanged || (old && !verifiedLine(old, before, after))
      || !verifiedLine(current, before, after);
    const mayBeReplacement = replacement || (flow === "in" && decreasing.has(lineIdentity(current)))
      || (flow === "out" && old && increasing.has(lineIdentity(old)));
    const reason = identityUncertain ? "line_identity" : mayBeReplacement ? "line_replacement" : null;
    if (reason) {
      result.push({ event: { kind: "uncertain", orderId, detailId, reason }, flow });
      continue;
    }
    const identity = { orderId, detailId, ...(parentDetailId ? { parentDetailId } : {}) };
    if (!old) {
      if (current.quantity > 0) result.push({ event: {
        ...identity, kind: current.isOption ? "option_added" : "item_added", observed: values(current),
        ...(!current.price || !current.amount ? { moneyIncomplete: true } : {}),
      }, flow });
      continue;
    }
    // The collector normalizes missing prices/amounts to zero. A zero boundary
    // has ambiguous monetary evidence, even when the quantity comparison is valid.
    const event: Event = { ...identity, kind: current.isOption ? "option_changed" : "item_changed" };
    if (old.quantity !== current.quantity) event.quantity = [old.quantity, current.quantity];
    if (old.price !== current.price) {
      if (old.price && current.price) event.price = [old.price, current.price];
      else event.moneyIncomplete = true;
    }
    if (old.amount !== current.amount) {
      if (old.amount && current.amount) event.amount = [old.amount, current.amount];
      else event.moneyIncomplete = true;
    }
    if (event.quantity || event.price || event.amount) result.push({ event, flow });
    else if (event.moneyIncomplete) result.push({ event: { kind: "uncertain", orderId, detailId, reason: "monetary_detail" } });
  }
  return result;
}

function previousWindow(input: Input):
  | { status: "baseline_missing" | "business_date_boundary" | "previous_failure" | "baseline_stale"; window?: Window }
  | { window: Window; previousAt: number; gap: Gap } {
  const sync = input.baseline.sync as { businessDate?: unknown; lastSuccessAt?: unknown;
    lastErrorCode?: unknown; consecutiveFailures?: unknown } | null;
  const previousAt = timestamp(sync?.lastSuccessAt);
  const elapsedMs = input.detectedAt - previousAt;
  if (sync?.businessDate && sync.businessDate !== input.businessDate) return { status: "business_date_boundary" };
  if (sync?.businessDate !== input.businessDate || !input.baseline.orders || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return { status: "baseline_missing" };
  }
  const window = { from: new Date(previousAt).toISOString(), to: new Date(input.detectedAt).toISOString(), elapsedMs };
  if (sync?.lastErrorCode || Number(sync?.consecutiveFailures) > 0) return { status: "previous_failure", window };
  if (elapsedMs > input.staleAfterMs) return { status: "baseline_stale", window };
  return { window, previousAt, gap: elapsedMs > SAMPLE_INTERVAL_MS ? "over_sample_interval" : "sampled" };
}

function collectCandidates(input: Input, previousAt: number, checkpoint: () => void) {
  const before = orderIndex(input.baseline.orders!, input.businessDate);
  const after = orderIndex(input.orders, input.businessDate);
  const related = new Set<string>();
  const owner = new Map<string, string>();
  const shared = new Set<string>();
  for (const index of [before, after]) {
    for (const [id, order] of index) {
      checkpoint();
      if (!order) continue;
      for (const target of links(order)) {
        related.add(id);
        const targetId = identifier(target);
        if (targetId) related.add(targetId);
      }
      for (const line of order.lines ?? []) {
        checkpoint();
        const detailId = identifier(line.detailId);
        if (!detailId) continue;
        const other = owner.get(detailId);
        if (other && other !== id) shared.add(detailId);
        else owner.set(detailId, id);
      }
    }
  }
  const candidates: Candidate[] = [];
  const excluded = new Map<Reason, number>();
  const windowStart = timestamp(input.windowFrom);
  const omittedOrderCount = input.baseline.orders!.length + input.orders.length - before.size - after.size;
  let topologyUncertain = omittedOrderCount > 0;
  const addExcluded = (orderId: string, reason: Reason, changed: boolean) => {
    excluded.set(reason, (excluded.get(reason) ?? 0) + 1);
    if (changed) {
      topologyUncertain = true;
      candidates.push({ event: { kind: "uncertain", orderId, reason } });
    }
  };
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    checkpoint();
    const old = before.get(id);
    const current = after.get(id);
    if (old === null || current === null) {
      addExcluded(id, "order_identity", old !== current);
      continue;
    }
    if (!current) {
      if (old && open(old) && !old.closureReceiptId) addExcluded(id, "order_missing", true);
      continue;
    }
    const start = timestamp(current.orderDate);
    const changed = () => !old || (old.orderDate !== current.orderDate && timestamp(old.orderDate) !== start)
      || detailChanged(old, current);
    const listingUncertainty = input.unverifiedListings.get(id);
    if (listingUncertainty) {
      // Recorded separately even when there is no detail change or usable baseline.
      topologyUncertain ||= changed();
      addExcluded(id, listingUncertainty, false);
      continue;
    }
    if (!Number.isFinite(start) || start > input.detectedAt
      || !(start >= windowStart && start < windowStart + 24 * 60 * 60_000)
      || (old && timestamp(old.orderDate) !== start)) {
      addExcluded(id, "order_identity", changed());
      continue;
    }
    const observed = timestamp(old?.providerObservedAt);
    const fresh = observed >= start && observed <= previousAt && input.detectedAt - observed <= input.staleAfterMs;
    // A matched, explicit Status 5 header is useful even with no line detail.
    if (old && old.status !== 5 && current.status === 5 && fresh && !quarantined(current)
      && !quarantined(old) && !current.closureReceiptId) {
      candidates.push({ event: { kind: "header_status_5", orderId: id } });
      topologyUncertain = true;
      continue;
    }
    if (related.has(id)) addExcluded(id, "merge_related", changed());
    else if (quarantined(current) || (old && quarantined(old))) addExcluded(id, "quarantined", changed());
    else if (!open(current) || current.closureReceiptId || (old && (!open(old) || old.closureReceiptId))) {
      const statusChanged = changed();
      if (statusChanged || (current.status !== 5 && current.status !== 4)) addExcluded(id, "payment_or_status", statusChanged);
    } else if (old && !fresh) addExcluded(id, "observation_time", changed());
    else if (!singleTable(current) || (old && singleTable(current) !== singleTable(old))) addExcluded(id, "table_context", changed());
    else {
      const latestLines = lineIndex(current);
      const previousLines = old && lineIndex(old);
      if (!latestLines || (old && !previousLines)) addExcluded(id, "incomplete_detail", changed());
      else if (previousLines) candidates.push(...lineObservations(id, previousLines, latestLines, shared, checkpoint));
      else if (start > previousAt && ![...latestLines.keys()].some((key) => shared.has(key))) {
        candidates.push({ event: { kind: "order_first_seen", orderId: id }, flow: "in" });
      } else addExcluded(id, "order_identity", true);
    }
  }
  const incoming = new Set<string>();
  const outgoing = new Set<string>();
  for (const { event, flow } of candidates) {
    if (flow === "in" || flow === "unknown") incoming.add(event.orderId);
    if (flow === "out" || flow === "unknown") outgoing.add(event.orderId);
  }
  const events = candidates.map(({ event, flow }): Event => {
    const opposite = flow === "in" ? outgoing : incoming;
    if (!flow || event.kind === "uncertain" || (!topologyUncertain && opposite.size <= Number(opposite.has(event.orderId)))) return event;
    return { kind: "uncertain", orderId: event.orderId, reason: "possible_transfer",
      ...("detailId" in event ? { detailId: event.detailId } : {}) };
  });
  const key = (event: Event) => `${event.orderId}/${"detailId" in event ? event.detailId ?? "" : ""}/${event.kind}`;
  events.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
  return { events, omittedOrderCount, excluded: Object.fromEntries([...excluded].sort(([a], [b]) => a < b ? -1 : 1)) };
}

function withBoundedEvents(observation: Observation, events: Event[], checkpoint: () => void): Observation {
  const result = { ...observation, eventCount: events.length, droppedCount: events.length,
    limits: { eventCount: events.length > MAX_ITEM_OBSERVATIONS, bytes: false }, events: [] as Event[] };
  // The empty envelope uses the widest dropped count and boolean representation.
  const encoder = new TextEncoder();
  let bytes = encoder.encode(JSON.stringify(result)).byteLength;
  for (const event of events.slice(0, MAX_ITEM_OBSERVATIONS)) {
    checkpoint();
    bytes += encoder.encode(JSON.stringify(event)).byteLength + Number(result.events.length > 0);
    if (bytes > MAX_ITEM_OBSERVATION_BYTES) {
      result.limits.bytes = true;
      break;
    }
    result.events.push(event);
    result.droppedCount--;
  }
  return result;
}

/** Compares normalized snapshots and returns diagnostic data only. */
export function buildItemObservations(input: Input, checkpoint: () => void = () => {}): Observation {
  // Contract 6 returns committed details and timestamps. Listing verification is
  // available only for this run and is retained in its existing manifest for review.
  const listingEvents: Event[] = [];
  for (const [id, reason] of input.unverifiedListings) {
    checkpoint();
    const orderId = identifier(id);
    if (orderId) listingEvents.push({ kind: "uncertain", orderId, reason });
  }
  listingEvents.sort((a, b) => a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0);
  const noComparison = (observation: Observation) =>
    listingEvents.length ? withBoundedEvents(observation, listingEvents, checkpoint) : observation;
  const comparison = previousWindow(input);
  if ("status" in comparison) return noComparison({ ...observationVersion, ...comparison });
  const { window, gap, previousAt } = comparison;
  const inputLimit: Observation = { ...observationVersion, status: "input_limit", window, gap };
  const before = input.baseline.orders!;
  if (before.length + input.orders.length > MAX_ORDERS) return noComparison(inputLimit);
  let lineCount = 0;
  for (const orders of [before, input.orders]) {
    for (const order of orders) {
      checkpoint();
      lineCount += order.lines?.length ?? 0;
      if (lineCount > MAX_LINES) return noComparison(inputLimit);
    }
  }
  const { events, excluded, omittedOrderCount } = collectCandidates(input, previousAt, checkpoint);
  return withBoundedEvents({ ...observationVersion, status: "compared", window, gap, excluded, omittedOrderCount },
    [...listingEvents, ...events], checkpoint);
}

const BUDGET_EXHAUSTED = Symbol("budget_exhausted");

export function withItemObservations(manifest: Record<string, unknown>, remainingMs: () => number,
  build: (checkpoint: () => void) => object, clock = () => performance.now()) {
  if (Object.prototype.hasOwnProperty.call(manifest, ITEM_OBSERVATIONS_KEY)) return manifest;
  let observation;
  try {
    if (remainingMs() < ITEM_OBSERVATION_BUDGET_MS) throw BUDGET_EXHAUSTED;
    const started = clock();
    const checkpoint = () => {
      if (clock() - started >= ITEM_OBSERVATION_BUDGET_MS) throw BUDGET_EXHAUSTED;
    };
    observation = build(checkpoint);
    checkpoint();
  } catch (error) {
    observation = { ...observationVersion, status: error === BUDGET_EXHAUSTED ? "budget_exhausted" : "build_failed" };
  }
  return { ...manifest, [ITEM_OBSERVATIONS_KEY]: observation };
}
