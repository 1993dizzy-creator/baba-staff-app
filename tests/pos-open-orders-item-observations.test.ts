import assert from "node:assert/strict";
import test from "node:test";
import { buildItemObservations, ITEM_OBSERVATIONS_KEY, MAX_ITEM_OBSERVATIONS, MAX_ITEM_OBSERVATION_BYTES,
  withItemObservations } from "../lib/pos/cukcuk/open-orders-item-observations.ts";
import { runOpenOrderSync, OPEN_ORDERS_RPC, type CollectedOrder, type OrderLine,
  type OrderTransport } from "../lib/pos/cukcuk/open-orders-core.ts";
import { buildOrderChangeLog, withOrderChangeLog } from "../lib/pos/cukcuk/open-orders-change-log.ts";

const businessDate = "2026-11-24";
const windowFrom = "2026-11-23T20:00:00.000Z";
const start = "2026-11-24T13:00:00.000Z";
const previousAt = "2026-11-24T13:05:00.000Z";
const detectedAt = Date.parse("2026-11-24T13:10:00.000Z");
const sync = { businessDate, lastSuccessAt: previousAt, consecutiveFailures: 0, lastErrorCode: null };
const line = (detailId: string, quantity = 1, extra: Partial<OrderLine> = {}): OrderLine => ({
  detailId, parentDetailId: null, additionId: null, itemId: `item-${detailId}`, itemName: "private item label",
  unitName: null, quantity, price: 10, amount: 10 * quantity, lineStatus: 1,
  isOption: false, isOrphanOption: false, isCanceled: quantity === 0, ...extra,
});
const option = (quantity: number, extra: Partial<OrderLine> = {}) =>
  line("option", quantity, { parentDetailId: "base", additionId: "addon", isOption: true, ...extra });
const order = (orderId: string, lines: OrderLine[] | null, extra: Partial<CollectedOrder> = {}): CollectedOrder => ({
  raw: { CustomerName: "private customer", Phone: "private phone" }, orderId, orderNo: "private order number",
  status: 1, statusClass: "open", orderDate: start, businessDate, tableName: "private table label", lines,
  totalAmount: lines?.reduce((sum, l) => sum + (l.quantity > 0 ? l.amount : 0), 0) ?? 0,
  providerObservedAt: previousAt, ...extra,
});
const compare = (previous: CollectedOrder[], orders: CollectedOrder[],
  overrides: Partial<Parameters<typeof buildItemObservations>[0]> = {}) => buildItemObservations({
  businessDate, windowFrom, baseline: { orders: previous, sync }, orders, unverifiedListings: new Map(),
  detectedAt, staleAfterMs: 600_000, ...overrides,
});

test("stable menu and option identities record normalized deltas and additions, distinct from order first seen", () => {
  const before = [order("a", [line("base"), option(2), line("plate")])];
  const after = [order("a", [line("base", 2, { price: 12, amount: 24 }), option(1),
    line("plate"), line("new"), line("extra", 1, { isOption: true, additionId: "extra-addon", parentDetailId: "base" })])];
  const newOrder = order("b", [line("fresh")], { orderDate: "2026-11-24T13:08:00.000Z", tableName: "B" });
  const result = compare(before, after);
  assert.deepEqual(result.events, [
    { kind: "item_changed", orderId: "a", detailId: "base", quantity: [1, 2], price: [10, 12], amount: [10, 24] },
    { kind: "option_added", orderId: "a", detailId: "extra", parentDetailId: "base", observed: { quantity: 1, price: 10, amount: 10 } },
    { kind: "item_added", orderId: "a", detailId: "new", observed: { quantity: 1, price: 10, amount: 10 } },
    { kind: "option_changed", orderId: "a", detailId: "option", parentDetailId: "base", quantity: [2, 1], amount: [20, 10] },
  ]);
  assert.deepEqual(compare(before, [...before, newOrder]).events, [{ kind: "order_first_seen", orderId: "b" }]);
  // New order and other order's decrease can be a split. Keep both flow observations uncertain.
  const split = compare(before, [order("a", [line("base"), option(1), line("plate")]), newOrder]);
  assert.deepEqual(split.events?.map((e) => [e.orderId, e.kind, "reason" in e && e.reason]), [
    ["a", "uncertain", "possible_transfer"], ["b", "uncertain", "possible_transfer"],
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private|customer|phone/i);
  assert.deepEqual(compare(before, after), compare(before, after));
  assert.deepEqual(compare(before, after), compare(before, [...after].reverse().map((o) => ({ ...o, lines: [...o.lines!].reverse() }))));
  assert.deepEqual(compare(after, after).events, []);
});

test("order ID reuse, replacement, changed parents and conflicting identities yield uncertainty", () => {
  const before = [order("a", [line("base"), option(1)])];
  const reused = order("a", [line("base", 2)], { orderDate: "2026-11-24T13:04:00.000Z" });
  assert.deepEqual(compare(before, [reused]).events, [{ kind: "uncertain", orderId: "a", reason: "order_identity" }]);
  for (const after of [
    order("a", [line("base", 2, { itemId: "different-item" }), option(2)]),
    order("a", [line("replacement"), option(1, { parentDetailId: "replacement" })]),
    order("a", [line("base"), option(2, { additionId: "different-addon" })]),
    order("a", [line("base"), line("base", 2)]),
    order("a", [line("base", 2, { itemId: null })]),
  ]) {
    const r = compare(before, [after]);
    assert.ok(r.events?.length);
    assert.ok(r.events?.every((e) => e.kind === "uncertain"));
  }
  const renamed = order("rename", [line("base")], { orderDate: "2026-11-24T13:08:00.000Z" });
  assert.ok(compare(before, [renamed]).events?.every((event) => event.kind === "uncertain"));
  assert.deepEqual(compare([...before, before[0]], before).events,
    [{ kind: "uncertain", orderId: "a", reason: "order_identity" }]);
  const splitLine = compare([order("a", [line("base", 2)])],
    [order("a", [line("base"), line("part", 1, { itemId: "item-base" })])]);
  assert.deepEqual(splitLine.events?.map((event) => "reason" in event && event.reason), ["line_replacement", "line_replacement"]);
});

test("movement, merges and re-splits suppress target growth and transferred lines", () => {
  const source = order("source", [line("base")], { tableName: "2" });
  const target = order("target", [line("target-line")], { tableName: "BAR9" });
  const grown = order("target", [line("target-line", 2)], { tableName: "BAR9" });
  const linked = { ...source, mergeTargetOrderId: target.orderId };
  const isUncertain = (r: ReturnType<typeof compare>, id: string, reason: string) =>
    assert.ok(r.events?.some((e) => e.orderId === id && e.kind === "uncertain" && e.reason === reason));
  for (const [before, after] of [
    [[source, target], [linked, grown]],
    [[linked, target], [linked, grown]],
    [[linked, target], [source, grown]],
    [[{ ...linked, mergeTargetOrderId: null, closureReceiptId: 17, closureMergedIntoOrderId: target.orderId }, target], [source, grown]],
  ]) isUncertain(compare(before, after), "target", "merge_related");
  assert.deepEqual(compare([linked, target], [linked, target]).events, []);
  const separate = order("separate", [line("separate-line")], { tableName: "4" });
  const neutralTarget = { ...target, mergeTargetOrderId: null, closureMergedIntoOrderId: null };
  assert.deepEqual(compare([linked, neutralTarget, separate],
    [linked, target, order("separate", [line("separate-line", 2)], { tableName: "4" })]).events,
  [{ kind: "item_changed", orderId: "separate", detailId: "separate-line", quantity: [1, 2], amount: [10, 20] }]);
  isUncertain(compare([target], [{ ...grown, tableName: "11" }]), "target", "table_context");
  isUncertain(compare([target], [{ ...grown, tableName: "BAR9, 2" }]), "target", "table_context");
  isUncertain(compare([source, target], [grown]), "target", "possible_transfer");
  isUncertain(compare([source, target], [source, order("target", [line("target-line"), line("base")], { tableName: "BAR9" })]),
    "target", "line_identity");
  const mergedNew = order("merged", [line("merged-line")], { tableName: "9", orderDate: "2026-11-24T13:08:00.000Z" });
  isUncertain(compare([source, target], [{ ...source, mergeTargetOrderId: "merged" }, mergedNew]), "merged", "merge_related");
});

test("reused line identity with uncomparable quantities makes cross-order addition and growth uncertain", () => {
  const source = order("source", [line("reused", 2, { itemId: "transferred" })], { tableName: "2" });
  const target = order("target", [line("existing", 1, { itemId: "transferred" })]);
  const grown = order("target", [line("existing", 2, { itemId: "transferred" }), line("added", 1, { itemId: "transferred" })]);
  for (const quantity of [2, 3]) {
    const replaced = order("source", [line("reused", quantity, { itemId: "replacement" })], { tableName: "2" });
    const expected = [
      { kind: "uncertain", orderId: "source", detailId: "reused", reason: "line_identity" },
      { kind: "uncertain", orderId: "target", detailId: "added", reason: "possible_transfer" },
      { kind: "uncertain", orderId: "target", detailId: "existing", reason: "possible_transfer" },
    ];
    assert.deepEqual(compare([source, target], [replaced, grown]).events, expected);
    assert.deepEqual(compare([target, source], [grown, replaced]).events, expected);
  }
});

test("payment detail loss, explicit Status 5, line loss, Status 6 and zero quantity stay distinct", () => {
  const before = order("a", [line("base"), line("plate")]);
  const paid = order("a", null, { status: 4, statusClass: "paid_candidate" });
  const canceled = order("a", null, { status: 5, statusClass: "canceled" });
  assert.deepEqual(compare([before], [paid]).events, [{ kind: "uncertain", orderId: "a", reason: "payment_or_status" }]);
  assert.deepEqual(compare([before], [canceled]).events, [{ kind: "header_status_5", orderId: "a" }]);
  assert.deepEqual(compare([canceled], [canceled]).events, []);
  assert.deepEqual(compare([before], [order("a", [line("base")])]).events,
    [{ kind: "uncertain", orderId: "a", detailId: "plate", reason: "line_missing" }]);
  assert.deepEqual(compare([before], [order("a", [line("base"), line("plate", 0, { lineStatus: 6 })])]).events,
    [{ kind: "uncertain", orderId: "a", detailId: "plate", reason: "line_identity" }]);
  assert.deepEqual(compare([before], [order("a", [line("base"), line("plate", 0)])]).events,
    [{ kind: "item_changed", orderId: "a", detailId: "plate", quantity: [1, 0], moneyIncomplete: true }]);
  assert.deepEqual(compare([before], [order("a", [line("base"), line("plate", 1, { price: 0 })])]).events,
    [{ kind: "uncertain", orderId: "a", detailId: "plate", reason: "monetary_detail" }]);
});

test("failed, stale, absent, wrong-day and degraded snapshots cannot certify changes", () => {
  const before = order("a", [line("base")]);
  const after = order("a", [line("base", 2)]);
  for (const [status, baseline] of [
    ["previous_failure", { orders: [before], sync: { ...sync, lastErrorCode: "provider_timeout", consecutiveFailures: 1 } }],
    ["baseline_stale", { orders: [before], sync: { ...sync, lastSuccessAt: "2026-11-24T12:59:59.999Z" } }],
    ["baseline_missing", { orders: null, sync }],
    ["business_date_boundary", { orders: [before], sync: { ...sync, businessDate: "2026-11-23" } }],
  ] as const) {
    const r = compare([before], [after], { baseline });
    assert.equal(r.status, status);
    assert.equal(r.events, undefined);
  }
  assert.equal(compare([before], [after], { detectedAt: Date.parse(start) + 900_001 }).status, "baseline_stale");
  assert.equal(compare([before], [after], { detectedAt: detectedAt + 1 }).gap, "over_sample_interval");
  for (const [prior, current, reason] of [
    [{ ...before, providerObservedAt: "2026-11-24T12:59:00.000Z" }, after, "observation_time"],
    [before, { ...after, quarantineReason: "vanished_unconfirmed" }, "quarantined"],
    [before, { ...after, lines: null }, "incomplete_detail"],
    [before, { ...after, totalAmount: 999 }, "incomplete_detail"],
    [before, order("a", [line("base"), option(1, { isOrphanOption: true })]), "incomplete_detail"],
    [before, { ...after, orderDate: "2026-11-23T19:59:59.999Z" }, "order_identity"],
  ] as const) {
    assert.deepEqual(compare([prior], [current]).events, [{ kind: "uncertain", orderId: "a", reason }]);
  }
  assert.deepEqual(compare([before], [after], { unverifiedListings: new Map([["a", "listing_start_mismatch"]]) }).events,
    [{ kind: "uncertain", orderId: "a", reason: "listing_start_mismatch" }]);
  const withoutBaseline = compare([], [after], {
    baseline: { orders: [], sync: null }, unverifiedListings: new Map([["a", "listing_absent"]]),
  });
  assert.equal(withoutBaseline.status, "baseline_missing");
  assert.equal(withoutBaseline.baselineListing, "unavailable");
  assert.deepEqual(withoutBaseline.events, [{ kind: "uncertain", orderId: "a", reason: "listing_absent" }]);
});

test("deterministic count and serialized byte limits, input ceiling, and safe time and error markers", () => {
  const count = MAX_ITEM_OBSERVATIONS + 12;
  const many = (prefix: string, quantity: number) => Array.from({ length: count }, (_, n) => line(`${prefix}${n}`, quantity));
  const small = compare([order("a", many("s", 1))], [order("a", many("s", 2))]);
  assert.equal(small.eventCount, count);
  assert.equal(small.events?.length, MAX_ITEM_OBSERVATIONS);
  assert.deepEqual(small.limits, { eventCount: true, bytes: false });
  const longId = "x".repeat(60);
  const first = order(longId, many("y".repeat(60), 1));
  const second = order(longId, many("y".repeat(60), 2));
  const listing = order("z", [line("other")]);
  const coverage = { unverifiedListings: new Map([["z", "listing_start_mismatch"]] as const) };
  const large = compare([first, listing], [second, listing], coverage);
  assert.equal(large.limits?.bytes, true);
  assert.deepEqual(large.events?.[0], { kind: "uncertain", orderId: "z", reason: "listing_start_mismatch" });
  assert.equal(large.droppedCount, count + 1 - large.events!.length);
  assert.ok(Buffer.byteLength(JSON.stringify(large)) <= MAX_ITEM_OBSERVATION_BYTES);
  assert.deepEqual(large, compare([listing, first], [listing, { ...second, lines: [...second.lines!].reverse() }], coverage));
  assert.equal(compare([], [order("overflow", Array.from({ length: 12001 }, () => line("x")))]).status, "input_limit");
  const manifest = { orderChanges: { version: 1, events: [] } };
  for (const [expected, remaining, build] of [
    ["budget_exhausted", 24, () => assert.fail("must skip build")],
    ["budget_exhausted", 100, (check: () => void) => { check(); return {}; }],
    ["build_failed", 100, () => { throw new Error("private error"); }],
  ] as const) {
    let tick = 0;
    const result = withItemObservations(manifest, () => remaining, build, () => tick++ * 30);
    assert.equal(result.orderChanges, manifest.orderChanges);
    assert.deepEqual(result[ITEM_OBSERVATIONS_KEY], { version: 1, baselineListing: "unavailable", status: expected });
  }
});

test("collector keeps original commit arguments and call counts under success, observation error and deadline pressure", async () => {
  const prior = order("a", [line("base")]);
  const later = order("a", [line("base", 2)], { tableName: "Moved" });
  const rpcCalls: string[] = [];
  const posCalls: string[] = [];
  const commits: Record<string, unknown>[] = [];
  const context = { businessDate, windowFrom, cutoff: "03:00", scope: "fixture:branch", branchId: "branch" };
  const header = { Id: later.orderId, No: later.orderNo, Date: start, Status: 1, TotalAmount: later.totalAmount };
  const transport: OrderTransport = {
    async login() { posCalls.push("login"); },
    async send(request) {
      posCalls.push(request.kind);
      return { status: 200, json: { Success: true, Code: 200, ErrorType: 0, Total: 1, Data: request.kind === "page" ? [header]
        : { ...header, TableName: later.tableName, OrderDetails: [{ Id: "base", ItemId: "item-base",
          ItemName: "private item label", Status: 1, Quantity: 2, Price: 10, Amount: 20 }] } } };
    },
  };
  for (const mode of ["before", "normal", "error", "deadline"] as const) {
    rpcCalls.length = posCalls.length = 0;
    let late = 0;
    const result = await runOpenOrderSync({
      transport, uuid: () => "test-run",
      now: () => mode === "deadline" && posCalls.includes("detail") && ++late >= 2 ? detectedAt + 149_999 : detectedAt,
      async rpc(name, args) {
        rpcCalls.push(name);
        if (name === OPEN_ORDERS_RPC.claim) return { status: "collecting" };
        if (name === OPEN_ORDERS_RPC.read) return { recoveryContractVersion: mode === "before" ? 5 : 6, orders: [prior],
          get sync() { if (mode === "error") throw new Error("private error"); return sync; } };
        if (name === OPEN_ORDERS_RPC.commit) { commits.push(args); return { status: "committed" }; }
        assert.fail(`unexpected RPC: ${name}`);
      },
      async loadReceiptEvidence() { assert.fail("unexpected receipt read"); },
      async loadMergeReceiptEvidence() { assert.fail("unexpected merge read"); },
    }, context);
    assert.equal(result.status, "committed");
    assert.deepEqual(posCalls, ["login", "page", "detail"]);
    assert.deepEqual(rpcCalls, [OPEN_ORDERS_RPC.claim, OPEN_ORDERS_RPC.read, OPEN_ORDERS_RPC.commit]);
  }
  const [baseline, ...variants] = commits;
  const baselineManifest = baseline.p_manifest as Record<string, unknown>;
  const expected = withOrderChangeLog({}, () => buildOrderChangeLog({
    runId: "test-run", detectedAt: new Date(detectedAt).toISOString(), businessDate, previousOrders: [prior], orders: [later],
  }));
  assert.deepEqual(baselineManifest.orderChanges, expected.orderChanges);
  for (const [index, commit] of variants.entries()) {
    const { [ITEM_OBSERVATIONS_KEY]: observation, ...legacy } = commit.p_manifest as Record<string, { status: string }>;
    assert.equal(observation.status, ["compared", "build_failed", "budget_exhausted"][index]);
    assert.deepEqual({ ...commit, p_manifest: legacy }, baseline);
    assert.doesNotMatch(JSON.stringify(commit.p_orders), /private customer|private phone/);
  }
});
