// BABA-TABLE-HOME-01-STATUS2-FINAL: POS Status 2 is undocumented, so a table is judged by comparing its
// order with its single bill, line by line (OrderDetailID). Shapes of 2026-12-31 table 6 and
// 2026-12-23 table 16; synthetic identifiers, no customer data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTableOverview } from '../lib/sales/table-overview.ts';
import { billReceiptIds, compareOrderBill } from '../lib/sales/table-bill-evidence.ts';
import { classifyOrdersForBusinessDate } from '../lib/pos/cukcuk/open-orders-core.ts';
import { projectTableDetail } from '../lib/sales/table-detail.ts';
import { tableHomeOrders } from '../lib/sales/table-home-display.ts';
import { verifiedCurrentOrderAmount } from '../lib/sales/table-tile-amount.ts';
import { applyPaymentObservations } from '../lib/sales/table-auto-normal.ts';
import { babaTableCatalog } from '../lib/sales/baba-table-catalog.ts';
import { loadTs } from './helpers/sales-auth-harness.mjs';

const day = '2026-12-31', at = hm => `${day}T${hm}+07:00`;
const observed = at('22:12:20'), now = new Date(at('22:13:00'));
const did = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const line = (n, name, quantity, price, extra = {}) => ({ detailId: did(n), parentDetailId: null, additionId: null, itemId: did(500 + n), itemName: name,
  unitName: null, quantity, price, amount: quantity * price, lineStatus: 1, isOption: false, isOrphanOption: false, isCanceled: false, ...extra });
const gin = { itemId: did(900) }, bombay = parent => ({ itemId: null, additionId: did(901), parentDetailId: did(parent), isOption: true });
// Current order of table 6: 3,380,000 before VAT.
const table6 = () => [line(1, 'Marigetta', 1, 250000), line(2, 'Mực Khô', 1, 290000), line(3, 'Sapporo', 7, 90000),
  line(4, 'GIN TONIC', 5, 0, gin), line(5, 'Bombay', 5, 170000, bombay(4)), line(6, 'GIN TONIC', 4, 0, gin), line(7, 'Bombay', 4, 170000, bombay(6)),
  line(8, 'GIN TONIC', 4, 0, gin), line(9, 'Bombay', 4, 170000, bombay(8))];
const sum = lines => lines.reduce((total, l) => total + l.amount, 0);
const order = (extra = {}) => { const lines = extra.lines === undefined ? table6() : extra.lines;
  return { orderId: 'order-6', orderNo: '1.7', status: 2, statusClass: 'unknown', orderDate: at('20:10:13'), totalAmount: sum(lines ?? []), raw: {},
    businessDate: day, tableName: '6', lines, providerObservedAt: observed, ...extra }; };
const billed = (l, quantity = l.quantity) => ({ lineId: `ref-${l.detailId}`, parentLineId: l.parentDetailId ? `ref-${l.parentDetailId}` : null, itemName: l.itemName, explicit: true, orderDetailId: l.detailId, itemId: l.itemId, additionId: l.additionId, quantity, price: l.price,
  amount: quantity * l.price, discount: 0, canceled: false, excluded: false });
const issuedLines = () => { const [pizza, , beer, tonic, option] = table6(); return [billed(pizza), billed(tonic), billed(option), billed(beer, 6)]; };
const bill = (extra = {}) => { const lines = extra.lines ?? issuedLines();
  return { receiptId: 9802, number: '2601008444', paymentStatus: 1, isCanceled: false, refDate: at('20:58:28.203'), receivedAmount: 0,
    itemAmount: sum(lines), finalAmount: 1799000, itemCount: lines.length, modified: false, lines, ...extra }; };
const receipt = (extra = {}) => ({ orderId: 'order-6', receiptId: 9802, paymentStatus: 1, isCanceled: false, businessDate: day, tableName: '6',
  paidAt: at('20:58:28.203'), ...extra });
const build = ({ orders = [order()], receipts = [receipt()], bills = [bill()], ...rest } = {}) => buildTableOverview({ businessDate: day, now, enabled: true,
  catalog: babaTableCatalog(), cutoff: '03:00', sync: { businessDate: day, lastSuccessAt: observed, lastAttemptAt: observed, lastErrorCode: null },
  orders, receipts, bills, ...rest });
const tile = (view, name = '6') => view.tables.find(t => t.name === name);
/** Unknown with a stated reason, no softened label, and never paid or idle. */
const review = (view, reason) => { const t = tile(view); assert.equal(t.state, 'unknown'); assert.equal(t.paymentPending, undefined);
  assert.equal(t.orders.find(o => o.id === 'order-6').bill?.reason, reason); assert.equal(view.collection.health, 'evidence_conflict'); };

test('2026-12-31 table 6: items ordered after the bill keep the table in use; amounts on the same basis', () => {
  const before = tile(build({ bills: [] }));
  assert.equal(before.state, 'unknown');
  const view = build(), t = tile(view), current = t.orders[0];
  assert.equal(t.state, 'occupied'); assert.equal(current.verifiedOpen, true); assert.equal(t.paymentPending, undefined);
  assert.equal(current.amount, 3380000);
  assert.deepEqual(current.bill, { relation: 'unbilled', receiptId: 9802, number: '2601008444', issuedAt: at('20:58:28.203'),
    itemAmount: 1640000, finalAmount: 1799000, unbilledAmount: 1740000, unbilledQuantity: 10 });
  assert.equal(view.collection.health, 'healthy'); assert.equal(view.summary.unknown, 0); assert.equal(view.summary.occupied, 1);
  assert.equal(view.summary.paidCumulative, 0);
  assert.equal(verifiedCurrentOrderAmount(t, view.snapshotAt, view.serverNow, view.snapshotStatus, day), 3380000);
  assert.equal(tableHomeOrders(view).orders.length, 1);
  assert.equal(tableHomeOrders(view).partial, false);
});

test('the shared sales classification still reports Status 2 as unknown: no estimate or paid total changes', () => {
  const result = classifyOrdersForBusinessDate([order()], [receipt()], day);
  assert.equal(result.open.length, 0); assert.equal(result.converted, 0); assert.equal(result.receiptPending, 1);
  assert.deepEqual(result.uncertain.map(u => u.reason), ['unknown_status']);
});

test('an order that holds exactly its bill waits for the payment: unknown, labeled, never paid or cleanable', () => {
  const lines = table6().filter(l => [1, 3, 4, 5].includes(Number(l.detailId.slice(-2)))).map(l => l.itemName === 'Sapporo' ? { ...l, quantity: 6, amount: 540000 } : l);
  const view = build({ orders: [order({ lines })] }), t = tile(view);
  assert.equal(t.state, 'unknown'); assert.equal(t.paymentPending, true); assert.equal(t.orders[0].verifiedOpen, false);
  assert.equal(t.orders[0].bill.relation, 'same');
  assert.equal(view.tables.filter(x => x.state === 'unknown').length, 1);
  const detail = projectTableDetail({ table: t, catalog: babaTableCatalog().tables, overview: view, orders: [order({ lines })], receipts: [], now, historyFrom: day });
  assert.equal(detail.cleaning.enabled, false); assert.equal(detail.cleaning.reason, 'snapshot_unhealthy');
});

test('Status 2 alone, or without its bill read, decides nothing', () => {
  review(build({ receipts: [], bills: [] }), 'no_bill');
  review(build({ bills: [] }), 'unavailable');
  review(build({ bills: [bill({ paymentStatus: 3 })] }), 'unavailable');
  review(build({ receipts: [receipt({ isCanceled: true, paymentStatus: 4 })], bills: [] }), 'bill_canceled');
  for (const status of [null, 0, 6, 7]) {
    const t = tile(build({ orders: [order({ status })] }));
    assert.equal(t.state, 'unknown', String(status)); assert.equal(t.orders[0].bill, undefined);
  }
});

test('several, partly paid, mismatched or later bills keep the table unknown', () => {
  review(build({ receipts: [receipt(), receipt({ receiptId: 9803 })] }), 'multiple_bills');
  review(build({ bills: [bill({ receivedAmount: 500000 })] }), 'partial_payment');
  review(build({ bills: [bill({ receivedAmount: null })] }), 'unavailable');
  for (const other of [{ paymentStatus: 2 }, { paymentStatus: null }, { isCanceled: null }, { paidAt: at('20:00:00') }, { paidAt: at('22:30:00') }, { paidAt: null }])
    review(build({ receipts: [receipt(other)], bills: [bill({ ...other, refDate: other.paidAt ?? at('20:58:28.203') })] }), 'bill_mismatch');
  const moved = build({ receipts: [receipt({ tableName: '8' })] });
  review(moved, 'bill_mismatch'); assert.equal(tile(moved, '8').state, 'unknown');
  // Bill issued after the order was last seen: wait for the next collection.
  review(build({ receipts: [receipt({ paidAt: at('22:12:40') })], bills: [bill({ refDate: at('22:12:40') })] }), 'unavailable');
});

test('a bill is comparable only when every line and total agrees', () => {
  const lines = issuedLines(), alter = (index, extra) => bill({ lines: lines.map((l, i) => i === index ? { ...l, ...extra } : l), itemAmount: 1640000 });
  assert.equal(compareOrderBill(order(), bill()), 'unbilled');
  for (const [name, row] of Object.entries({
    'line without its order line': alter(0, { orderDetailId: null }), 'line of another order': alter(0, { orderDetailId: did(77), itemId: did(78) }),
    'other item': alter(0, { itemId: did(1) }), 'other option': alter(2, { additionId: did(1) }), 'other price': alter(3, { price: 80000, amount: 480000 }),
    'discounted line': alter(0, { discount: 1000 }), 'billed more than ordered': bill({ lines: [...lines.slice(0, 3), billed(table6()[2], 8)] }),
    'leftover line of an earlier issue': bill({ lines: [...lines, billed(table6()[0])], itemAmount: 1640000 }),
    'partly stored bill': bill({ lines: lines.slice(1), itemAmount: 1640000 }), 'no lines': bill({ lines: [], itemAmount: 0 }),
    'free item not stored': bill({ lines: lines.filter((_, i) => i !== 1), itemCount: 4 }), 'line count unknown': bill({ itemCount: null }),
    'option billed without its free parent': bill({ lines: lines.filter((_, i) => i !== 1) }),
    'discount not stored': alter(0, { discount: null }), 'cancel state not stored': alter(0, { canceled: null }), 'correction state not stored': bill({ modified: null }),
    'corrected by hand': bill({ modified: true }), 'no total': bill({ itemAmount: null }),
  })) { assert.equal(compareOrderBill(order(), row), ['line of another order', 'other item', 'other option', 'other price', 'billed more than ordered'].includes(name) ? 'changed' : null, name); }
  review(build({ bills: [bill({ modified: true })] }), 'unavailable');
  // Order line whose amount is not quantity x price, although the order total still adds up.
  assert.equal(compareOrderBill(order({ lines: table6().map((l, i) => i === 1 ? { ...l, quantity: 2 } : l) }), bill()), null);
  // A free addition is a remainder of its own kind; a canceled line counts for neither side.
  const all = bill({ lines: table6().map(l => billed(l)) });
  assert.equal(compareOrderBill(order({ lines: [...table6(), line(30, 'Free', 1, 0)] }), all), 'unbilled_free');
  assert.equal(compareOrderBill(order({ lines: [...table6(), line(30, 'Canceled', 1, 5000, { isCanceled: true })], totalAmount: 3380000 }), all), 'same');
  for (const change of [{ lineStatus: 6 }, { isOrphanOption: true }, { detailId: did(1) }, { quantity: NaN }])
    assert.equal(compareOrderBill(order({ lines: table6().map((l, i) => i === 1 ? { ...l, ...change } : l) }), bill()), null, JSON.stringify(change));
  assert.equal(compareOrderBill(order({ totalAmount: 1 }), bill()), null);
  // An item removed after the bill, even with others added, is a real difference.
  review(build({ orders: [order({ lines: table6().slice(1) })] }), 'items_changed');
  // One order line billed in two rows is one quantity.
  assert.equal(compareOrderBill(order(), bill({ lines: [...lines.slice(0, 3), billed(table6()[2], 2), { ...billed(table6()[2], 4), lineId: 'ref-second' }] })), 'unbilled');
});

test('paid afterwards: the finished bill ends the order; a remainder seen after the payment does not', () => {
  const paid = { paymentStatus: 3, paidAt: at('22:11:00') }, full = bill({ paymentStatus: 3, refDate: at('22:11:00'), receivedAmount: 3700000, lines: table6().map(l => billed(l)) });
  const done = build({ receipts: [receipt(paid)], bills: [full] });
  assert.equal(tile(done).state, 'paid'); assert.equal(tile(done).orders[0].bill, undefined); assert.equal(done.summary.paidCumulative, 1);
  const split = { ...full, lines: issuedLines(), itemAmount: 1640000, receivedAmount: 1799000, itemCount: 4 };
  const rest = build({ receipts: [receipt(paid)], bills: [split] });
  review(rest, 'paid_remaining');
  assert.equal(rest.summary.paidCumulative, 1); // the receipt itself is still counted once
  // Neither a stored timer nor a cleaning key turns that table idle.
  applyPaymentObservations(rest, { [tile(rest).id]: { receiptId: 9802, firstVerifiedAt: at('21:50:00'), expiresAt: at('22:05:00'), expired: true } }, { [tile(rest).id]: { receiptId: 9802 } });
  assert.equal(tile(rest).state, 'unknown');
  // The bill's own time is not the payment time: an order last seen before it proves no ending either.
  const later = at('22:12:40');
  review(build({ receipts: [receipt({ ...paid, paidAt: later })], bills: [{ ...split, refDate: later }] }), 'paid_unverified');
  // Every failed or impossible comparison keeps the table closed to paid, cleaning and auto-normal.
  for (const [name, bills] of Object.entries({ 'read failed': [], 'corrected by hand': [{ ...full, modified: true }], 'other time': [{ ...full, refDate: at('22:10:00') }],
    'pending copy': [{ ...full, paymentStatus: 1 }], 'line missing': [{ ...full, lines: full.lines.slice(1) }], 'partly received': [{ ...full, finalAmount: 3700000, receivedAmount: 1000 }],
    'received unknown': [{ ...full, receivedAmount: null }] })) {
    const view = build({ receipts: [receipt(paid)], bills }), id = tile(view).id;
    review(view, 'paid_unverified');
    applyPaymentObservations(view, { [id]: { receiptId: 9802, firstVerifiedAt: at('21:50:00'), expiresAt: at('22:05:00'), expired: true } }, { [id]: { receiptId: 9802 } });
    assert.equal(tile(view).state, 'unknown', name);
    assert.equal(view.tables.filter(t => t.state === 'unknown').length, 1, name);
  }
  // Amounts below zero prove nothing, paid or not.
  for (const abnormal of [{ receivedAmount: -1 }, { finalAmount: -1 }, { receivedAmount: 0, finalAmount: -1799000 }, { itemAmount: -1 }]) {
    review(build({ receipts: [receipt(paid)], bills: [{ ...full, ...abnormal }] }), 'paid_unverified');
    review(build({ receipts: [receipt(paid)], bills: [{ ...split, ...abnormal }] }), 'paid_unverified');
    review(build({ bills: [bill(abnormal)] }), 'bill_mismatch');
  }
  // CUKCUK leaves the received amount of many paid bills at 0.
  assert.equal(tile(build({ receipts: [receipt(paid)], bills: [{ ...full, receivedAmount: 0 }] })).state, 'paid');
  // Order content missing, no table name on the order, or another table on the bill.
  review(build({ orders: [order({ lines: null, totalAmount: 1 })], receipts: [receipt(paid)], bills: [] }), 'paid_unverified');
  review(build({ orders: [order({ tableName: null })], receipts: [receipt(paid)], bills: [] }), 'paid_unverified');
  const moved = build({ receipts: [receipt({ ...paid, tableName: '8' })], bills: [full] });
  assert.equal(tile(moved).state, 'unknown'); assert.equal(tile(moved, '8').state, 'unknown');
  // Status 4 keeps the existing rule, without any bill read; 1/3 still listed after the bill need it (ACCURACY-02).
  for (const status of [1, 3, 4]) { assert.equal(tile(build({ orders: [order({ status })], receipts: [receipt(paid)], bills: [] })).state, status === 4 ? 'paid' : 'unknown', String(status));
    assert.equal(tile(build({ orders: [order({ status })], receipts: [receipt(paid)], bills: [full] })).state, 'paid', String(status)); }
});

test('2026-12-23 table 16: in use after the bill, unknown once it is canceled, quarantine unchanged', () => {
  assert.equal(tile(build()).state, 'occupied');
  const canceled = receipt({ isCanceled: true, paymentStatus: 4 });
  review(build({ receipts: [canceled], bills: [] }), 'bill_canceled');
  const gone = build({ orders: [order({ quarantinedAt: observed })], receipts: [canceled], bills: [] });
  assert.equal(tile(gone).state, 'unknown'); assert.equal(tile(gone).orders[0].bill, undefined); assert.equal(gone.collection.health, 'partial');
  // Reissued: only the active bill counts.
  const reissued = build({ receipts: [canceled, receipt({ receiptId: 9900, paidAt: at('21:30:00') })], bills: [bill({ receiptId: 9900, refDate: at('21:30:00') })] });
  assert.equal(tile(reissued).state, 'occupied'); assert.equal(tile(reissued).orders[0].bill.receiptId, 9900);
});

test('merge targets, members and closures keep their own rules', () => {
  const member = order({ orderId: 'order-8', tableName: '8', status: 1, statusClass: 'open', mergeTargetOrderId: 'order-6', mergeTargetTable: '6, 8' });
  const target = tile(build({ orders: [order({ tableName: '6, 8' }), member] }));
  assert.notEqual(target.state, 'occupied'); assert.ok(target.orders.every(o => !o.bill));
  for (const extra of [{ mergeTargetOrderId: 'x' }, { closureReceiptId: 1 }, { closureMergedIntoOrderId: 'x' }, { quarantinedAt: observed }, { tableName: null }, { lines: null }, { status: 3 }, { businessDate: '2026-12-30' }])
    assert.deepEqual(billReceiptIds([order(extra)], [receipt()], day), [], JSON.stringify(extra));
});

test('a new guest at the same table: the new order decides, the earlier paid one is history', () => {
  const next = { ...order({ lines: [line(40, 'Beer', 1, 90000)] }), orderId: 'order-new', status: 1, statusClass: 'open', orderDate: at('22:05:00') };
  const view = build({ orders: [order({ status: 4, statusClass: 'paid_candidate', tableName: null, lines: null }), next], receipts: [receipt({ paymentStatus: 3, paidAt: at('22:00:00') })], bills: [] });
  assert.equal(tile(view).state, 'occupied');
  // Beside an unresolved Status 2 order it stays unknown.
  assert.equal(tile(build({ orders: [order(), next], bills: [] })).state, 'unknown');
  assert.equal(tile(build({ orders: [order(), next] })).state, 'occupied');
});

test('failed, old and out-of-day evidence never certifies the table', () => {
  const sync = extra => ({ businessDate: day, lastSuccessAt: observed, lastAttemptAt: observed, lastErrorCode: null, ...extra });
  assert.equal(tile(build({ sync: sync({ lastErrorCode: 'provider_timeout' }) })).state, 'unknown');
  assert.equal(tile(build({ readFailed: true })).state, 'unknown');
  assert.equal(tile(build({ now: new Date(at('22:22:21')) })).state, 'unknown'); // over 10 minutes
  const old = build({ orders: [order({ providerObservedAt: at('22:01:00') })] });
  assert.equal(tile(old).state, 'unknown'); assert.equal(tile(old).paymentPending, undefined);
  // 03:00 cutoff: still the same business day at 02:55, nothing current at 03:01.
  const night = '2027-01-01T02:54:00+07:00', late = { sync: sync({ lastSuccessAt: night, lastAttemptAt: night }), orders: [order({ providerObservedAt: night })] };
  assert.equal(tile(build({ ...late, now: new Date('2027-01-01T02:55:00+07:00') })).state, 'occupied');
  assert.equal(tile(build({ ...late, now: new Date('2027-01-01T03:01:00+07:00') })).state, 'unknown');
});

test('reader: only the context version is accepted; a verified version is not read again; failures stay local', async () => {
  const calls = []; let error = null, version = 'v1', extra = {};
  const row = { evidence: 'e', line_count: 4, excluded_count: 0, id: 9802, ref_no: '2601008444', payment_status: 1, is_canceled: false, ref_date: at('20:58:28.203'), receive_amount: '0', total_amount: '1640000.00',
    final_amount: '1799000.00', is_modified: false, item_count: '4', other_lines: 0, lines: issuedLines().map(l => ({ item_id: l.itemId, quantity: String(l.quantity), unit_price: l.price, amount: l.amount,
      discount_amount: 0, is_canceled: false, is_excluded: false, order_detail_id: l.orderDetailId, addition_id: l.additionId, line_id: l.lineId, parent_line_id: l.parentLineId, item_name: l.itemName, is_explicit: true })) };
  const { readVerifiedBills } = loadTs('lib/sales/table-bill-evidence-server.ts', { '@/lib/supabase/server': { supabaseServer: { rpc: (name, args) => {
    assert.equal(name, 'tables_bill_evidence_v3'); calls.push(args.p_receipts);
    return { abortSignal: async signal => { assert.ok(signal instanceof AbortSignal); return error ? { data: null, error } : { data: { contract: 3, bills: args.p_receipts.length ? [{ ...row, version, ...extra }] : [], orders: [{ order_id: 'order-6', observed_at: observed, free_lines: [] }] }, error: null }; } }; } } } });
  const budget = { allows: () => true, remaining: () => 5000 };
  const read = (wanted, options = {}) => readVerifiedBills({ orders: [order()], receipts: [receipt()], businessDate: day, scope: 's', budget, versions: new Map(wanted ? [[9802, wanted]] : []), ...options });
  assert.deepEqual(await read('v1', { orders: [order({ status: 3 })] }), []); assert.deepEqual(await read(null), []);
  assert.deepEqual(await read('v1', { budget: { allows: () => false, remaining: () => 0 } }), []);
  assert.equal(calls.length, 0);
  // The bill names another version than the context (also while changing A -> B -> A), or none.
  for (const other of ['v2', null, '']) { version = other; assert.deepEqual(await read('v1'), []); }
  version = 'v1'; extra = { lines: null }; assert.deepEqual(await read('v1'), []); extra = {};
  assert.equal(calls.length, 4);
  const known = { ...bill(), evidence: 'e', freeOrderLines: [] };
  assert.deepEqual(await read('v1'), [known]); assert.deepEqual(await read('v1'), [known]); assert.deepEqual(calls.slice(4), [[9802]]);
  const original = console.error, logs = []; console.error = (...args) => logs.push(args);
  try {
    version = 'v2'; error = { code: '57014' }; assert.deepEqual(await read('v2'), []); // the v1 copy never answers for v2
    error = { code: 'PGRST202' }; assert.deepEqual(await read('v2'), []); // function not installed yet
  } finally { console.error = original; }
  assert.deepEqual(logs.map(log => JSON.parse(log[1])).map(({ stage, code }) => [stage, code]), [['bill_evidence', '57014'], ['bill_evidence', 'PGRST202']]);
  error = null; assert.deepEqual(await read('v2'), [known]);
  // Lines the version does not cover: the bill is not the POS bill alone.
  version = 'v3'; extra = { other_lines: 1 }; assert.equal(compareOrderBill(order(), (await read('v3'))[0]), null);
  // With the mark of a correction that always comes with them, it is a corrected bill; without it, a contradiction.
  assert.equal((await read('v3'))[0].modified, null); version = 'v5'; extra = { other_lines: 1, is_modified: true }; assert.equal((await read('v5'))[0].modified, true);
  version = 'v4'; extra = { other_lines: undefined }; assert.deepEqual(await read('v4'), []);
});
