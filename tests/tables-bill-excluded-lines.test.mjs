// BABA-TABLE-ACCURACY-01 Phase A: lines a later issue replaced stay stored as excluded; only current ones are the bill.
// BILLS holds the real shape (quantity, price, mark, TotalItem, total) of the eight paid bills of 2026-12-25..31,
// with synthetic identifiers. Their orders' items were NOT kept: every order below is SYNTHETIC, built from the
// current lines. It is no evidence that those orders ever were Status 2 or shown as unknown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTableOverview } from '../lib/sales/table-overview.ts';
import { compareOrderBill } from '../lib/sales/table-bill-evidence.ts';
import { babaTableCatalog } from '../lib/sales/baba-table-catalog.ts';
import { loadTs } from './helpers/sales-auth-harness.mjs';

const X = true;
/** receipt: [TotalItem, total before VAT, [order line, quantity, price, excluded, option of]] */
const BILLS = {
  9722: [6, 3210000, [['a', 8, 70000], ['b', 3, 250000, X], ['c', 2, 100000], ['d', 1, 250000], ['e', 1, 270000], ['f', 1, 180000], ['b', 7, 250000]]],
  9737: [4, 540000, [['a', 1, 0], ['o', 1, 160000, X, 'a'], ['b', 1, 180000], ['c', 1, 200000], ['o', 1, 160000, false, 'a']]],
  9740: [4, 720000, [['a', 1, 150000], ['b', 1, 50000], ['c', 1, 300000], ['d', 1, 220000], ['e', 1, 30000, X]]],
  9772: [2, 430000, [['a', 1, 130000], ['b', 8, 70000, X], ['c', 6, 50000, X], ['d', 1, 60000, X], ['c', 6, 50000]]],
  9810: [3, 590000, [['a', 1, 250000], ['b', 1, 60000], ['c', 3, 70000, X], ['c', 4, 70000]]],
  9817: [2, 500000, [['a', 1, 150000, X], ['b', 1, 200000], ['a', 2, 150000]]],
  9818: [4, 870000, [['a', 4, 50000, X], ['b', 1, 60000], ['a', 5, 50000], ['c', 1, 200000], ['d', 2, 180000]]],
  9821: [7, 589000, [['a', 1, 0], ['o', 1, 170000, X, 'a'], ['b', 1, 90000], ['c', 1, 99000], ['d', 1, 0], ['p', 1, 170000, X, 'd'], ['e', 1, 60000],
    ['o', 1, 170000, X, 'a'], ['p', 1, 170000, X, 'd'], ['o', 1, 170000, false, 'a'], ['p', 1, 170000, false, 'd']]],
};
const day = '2026-12-31', at = hm => `${day}T${hm}+07:00`, observed = at('22:12:20'), now = new Date(at('22:13:00')), issued = at('22:00:00');
const billLine = ([key, quantity, price, excluded = false, parent]) => ({ orderDetailId: key, itemId: parent ? null : `item-${key}`, additionId: parent ? `add-${key}` : null,
  quantity, price, amount: quantity * price, discount: 0, canceled: false, excluded });
const bill = (id, extra = {}) => ({ receiptId: Number(id), number: String(id), paymentStatus: 3, isCanceled: false, refDate: issued, receivedAmount: 0, itemAmount: BILLS[id][1],
  finalAmount: Math.round(BILLS[id][1] * 1.1), itemCount: BILLS[id][0], modified: false, lines: BILLS[id][2].map(billLine), ...extra });
const orderLine = ([key, quantity, price, , parent]) => ({ detailId: key, parentDetailId: parent ?? null, additionId: parent ? `add-${key}` : null, itemId: parent ? null : `item-${key}`,
  itemName: key, unitName: null, quantity, price, amount: quantity * price, lineStatus: 1, isOption: !!parent, isOrphanOption: false, isCanceled: false });
const orderOf = (rows, extra = {}) => { const lines = rows.map(orderLine);
  return { orderId: 'order', orderNo: '1', status: 2, statusClass: 'unknown', orderDate: at('20:10:00'), totalAmount: lines.reduce((sum, l) => sum + l.amount, 0), raw: {},
    businessDate: day, tableName: '6', lines, providerObservedAt: observed, ...extra }; };
const currentRows = id => BILLS[id][2].filter(row => !row[3]);
const state = (order, row) => { const view = buildTableOverview({ businessDate: day, now, enabled: true, catalog: babaTableCatalog(), cutoff: '03:00',
  sync: { businessDate: day, lastSuccessAt: observed, lastAttemptAt: observed, lastErrorCode: null }, orders: [order], bills: [row],
  receipts: [{ orderId: 'order', receiptId: row.receiptId, paymentStatus: row.paymentStatus, isCanceled: false, businessDate: day, tableName: '6', paidAt: issued }] });
  const tile = view.tables.find(t => t.name === '6'); assert.ok(view.tables.every(t => t === tile || t.state === 'idle'));
  return tile.paymentPending ? 'pending' : tile.orders[0].bill?.reason ?? tile.state; };

test('the eight bills: unmarked lines never matched TotalItem, current lines match count and total', () => {
  let excluded = 0;
  for (const id of Object.keys(BILLS)) {
    const row = bill(id), order = orderOf(currentRows(id)); excluded += row.lines.filter(l => l.excluded).length;
    assert.equal(compareOrderBill(order, { ...row, lines: row.lines.map(l => ({ ...l, excluded: false })) }), null, `${id} as before`);
    assert.equal(compareOrderBill(order, row), 'same', id);
    assert.equal(state(order, row), 'paid', id);
    assert.equal(state(order, { ...row, paymentStatus: 1 }), 'pending', id); // issued, nothing received
    const more = orderOf([...currentRows(id), ['new', 1, 90000]]);
    assert.equal(state(more, row), 'paid_remaining', id);
    assert.equal(state(more, { ...row, paymentStatus: 1 }), 'occupied', id);
  }
  assert.equal(excluded, 13);
  assert.deepEqual([bill(9821).lines.length, currentRows(9821).length], [11, 7]);
});

test('an item only an excluded line names is still in the order: never paid', () => {
  assert.equal(state(orderOf(BILLS[9740][2]), bill(9740)), 'paid_remaining'); // priced
  assert.equal(compareOrderBill(orderOf(BILLS[9740][2]), bill(9740)), 'unbilled');
  // The earlier, larger quantity is still ordered.
  const bigger = bill(9817, { itemCount: 2, itemAmount: 350000, lines: [['a', 2, 150000, X], ['b', 1, 200000], ['a', 1, 150000]].map(billLine) });
  assert.equal(state(orderOf([['a', 2, 150000], ['b', 1, 200000]]), bigger), 'paid_remaining');
  // A free item: no proof either way.
  const free = bill(9740, { lines: [...bill(9740).lines, billLine(['z', 1, 0, X])] });
  assert.equal(state(orderOf([...currentRows(9740), ['z', 1, 0]]), free), 'paid_unverified');
  assert.equal(state(orderOf(currentRows(9740)), free), 'paid');
});

test('marks: reactivated, wrong, unknown or total exclusion is judged by what is current', () => {
  const order = orderOf(currentRows(9740)), lines = bill(9740).lines, flip = (index, value) => lines.map((l, i) => i === index ? { ...l, excluded: value } : l);
  assert.equal(compareOrderBill(order, bill(9740, { lines: flip(4, false) })), null);
  assert.equal(compareOrderBill(orderOf(BILLS[9740][2]), bill(9740, { lines: flip(4, false), itemCount: 5, itemAmount: 750000 })), 'same'); // really back on the bill
  for (const value of [null, undefined, 0, 1, 'false', 'true']) for (const index of [0, 4])
    assert.equal(compareOrderBill(order, bill(9740, { lines: flip(index, value) })), null, `${index} ${value}`);
  assert.equal(compareOrderBill(order, bill(9740, { lines: flip(0, true) })), null); // current line wrongly excluded
  assert.equal(compareOrderBill(order, bill(9740, { lines: flip(0, true), itemCount: 3 })), null); // and its count, not its money
  assert.equal(compareOrderBill(order, bill(9740, { lines: lines.map(l => ({ ...l, excluded: true })), itemCount: 0, itemAmount: 0 })), null);
});

test('exclusion is not cancellation, and no other check is relaxed', () => {
  const order = orderOf(currentRows(9740)), lines = bill(9740).lines;
  const first = change => bill(9740, { lines: lines.map((l, i) => i === 0 ? { ...l, ...change } : l) });
  // A canceled current line is on the bill (TotalItem counts it) but bills nothing.
  const canceled = billLine(['q', 1, 20000]); canceled.canceled = true;
  assert.equal(compareOrderBill(order, bill(9740, { lines: [...lines, canceled], itemCount: 5 })), 'same');
  assert.equal(compareOrderBill(order, bill(9740, { lines: [...lines, canceled] })), null);
  for (const [name, row] of Object.entries({
    'other item, same amount': first({ itemId: 'item-z' }), 'other order line': first({ orderDetailId: 'z' }), 'no order line': first({ orderDetailId: null }), 'other option': first({ additionId: 'add-z' }),
    discount: first({ discount: 1000 }), 'discount unknown': first({ discount: null }), 'cancel state unknown': first({ canceled: null }), quantity: first({ quantity: 2 }), 'zero quantity': first({ quantity: 0, amount: 0 }),
    price: first({ price: 75000, quantity: 2 }), amount: first({ amount: 149000 }), 'negative amount': first({ quantity: -1, amount: -150000 }),
    'current line twice': bill(9740, { lines: [...lines, lines[0]] }), 'current line missing': bill(9740, { lines: lines.slice(1) }),
    'corrected by hand': bill(9740, { modified: true }), 'TotalItem counts the excluded line': bill(9740, { itemCount: 5 }), 'no TotalItem': bill(9740, { itemCount: null }), 'other total': bill(9740, { itemAmount: 750000 }),
  })) assert.equal(compareOrderBill(order, row), null, name);
  // An option stays current although its free parent was excluded.
  const orphan = bill(9737, { itemCount: 3, lines: bill(9737).lines.map(l => l.orderDetailId === 'a' ? { ...l, excluded: true } : l) });
  assert.equal(compareOrderBill(orderOf(currentRows(9737)), orphan), null);
  for (const amounts of [{ receivedAmount: -1 }, { finalAmount: -1 }, { receivedAmount: 1000 }]) assert.equal(state(order, bill(9740, amounts)), 'paid_unverified');
});

test('reader: only a complete v2 answer is kept; one bad bill does not touch another', async () => {
  const wire = id => ({ contract: 2, id, version: `v-${id}`, ref_no: String(id), payment_status: 3, is_canceled: false, ref_date: issued, receive_amount: 0, total_amount: BILLS[id][1],
    final_amount: bill(id).finalAmount, is_modified: false, item_count: String(BILLS[id][0]), other_lines: 0, line_count: BILLS[id][2].length, excluded_count: BILLS[id][2].filter(r => r[3]).length,
    lines: bill(id).lines.map(l => ({ item_id: l.itemId, quantity: l.quantity, unit_price: l.price, amount: l.amount, discount_amount: 0, is_canceled: false, is_excluded: l.excluded,
      order_detail_id: l.orderDetailId, addition_id: l.additionId })) });
  let data = [], calls = 0;
  const { readVerifiedBills } = loadTs('lib/sales/table-bill-evidence-server.ts', { '@/lib/supabase/server': { supabaseServer: { rpc: name => {
    assert.equal(name, 'tables_bill_evidence_v2'); calls++; return { abortSignal: async () => ({ data, error: null }) }; } } } });
  const orders = [9821, 9740].map(id => orderOf(currentRows(id), { orderId: `o${id}` })), receipts = [9821, 9740].map(id => ({ orderId: `o${id}`, receiptId: id, paymentStatus: 3, isCanceled: false, businessDate: day }));
  const read = async () => (await readVerifiedBills({ orders, receipts, businessDate: day, budget: { allows: () => true, remaining: () => 5000 },
    versions: new Map([[9821, 'v-9821'], [9740, 'v-9740']]) })).map(row => row.receiptId).sort();
  const good = wire(9740), line = change => ({ ...wire(9821), lines: wire(9821).lines.map((l, i) => i === 1 ? { ...l, ...change } : l) });
  const v1 = wire(9821); delete v1.contract;
  for (const [name, row] of Object.entries({ 'v1 answer': v1, 'later contract': { ...wire(9821), contract: 3 }, 'mark null': line({ is_excluded: null }), 'mark as text': line({ is_excluded: 'true' }),
    'mark missing': line({ is_excluded: undefined }), 'cancel state null': line({ is_canceled: null }), 'id as number': line({ order_detail_id: 7 }), 'line null': { ...wire(9821), lines: [null] },
    'line lost': { ...wire(9821), lines: wire(9821).lines.slice(1) }, 'excluded count': { ...wire(9821), excluded_count: 3 }, 'counts missing': { ...wire(9821), line_count: undefined },
    'not an object': 'x', 'null': null })) {
    data = [row]; assert.deepEqual(await read(), [], name);
  }
  data = [wire(9821), { ...wire(9821), is_modified: true }]; assert.deepEqual(await read(), [], 'two answers for one bill');
  data = [line({ is_excluded: null }), good]; assert.deepEqual(await read(), [9740]);
  const before = calls; data = [wire(9821)]; assert.deepEqual(await read(), [9740, 9821]); assert.equal(calls, before + 1);
  data = []; assert.deepEqual(await read(), [9740, 9821]); assert.equal(calls, before + 1); // both proven: no read
});

// Phase B, HOLD: today's rule for a documented open order (Status 1/3) and its bills. SYNTHETIC; no such paid
// remainder was found in production. A separate decision to change the rule changes the rows marked "gap".
for (const status of [1, 3]) test(`Phase B (HOLD, synthetic): Status ${status} order beside its bills`, () => {
  const rows = [['a', 1, 150000], ['b', 2, 50000]], later = [...rows, ['new', 1, 90000]];
  const receipt = (extra = {}) => ({ orderId: 'order', receiptId: 1, paymentStatus: 3, isCanceled: false, businessDate: day, tableName: '6', paidAt: issued, ...extra });
  const view = (orders, receipts) => buildTableOverview({ businessDate: day, now, enabled: true, catalog: babaTableCatalog(), cutoff: '03:00', bills: [], orders, receipts,
    sync: { businessDate: day, lastSuccessAt: observed, lastAttemptAt: observed, lastErrorCode: null } });
  const order = (lines, extra = {}) => orderOf(lines, { status, statusClass: status === 1 ? 'open' : 'unknown', ...extra });
  const at6 = (orders, receipts) => view(orders, receipts).tables.find(t => t.name === '6').state;
  const guest = order([['g', 1, 70000]], { orderId: 'guest', orderDate: at('22:05:00') });
  const member = order(rows, { orderId: 'member', tableName: '8', mergeTargetOrderId: 'order', mergeTargetTable: '6, 8' });
  for (const [name, orders, receipts, expected] of [
    ['bill covers the order', [order(rows)], [receipt()], 'paid'],
    ['gap: item ordered after the payment', [order(later)], [receipt()], 'paid'],
    ['gap: quantity raised after the payment', [order([['a', 1, 150000], ['b', 3, 50000]])], [receipt()], 'paid'],
    ['order last seen before its bill', [order(later, { providerObservedAt: at('21:58:00') })], [receipt()], 'paid'],
    ['issued, not paid', [order(later)], [receipt({ paymentStatus: 1 })], 'occupied'],
    ['canceled bill', [order(later)], [receipt({ paymentStatus: 4, isCanceled: true })], 'unknown'],
    ['two active bills', [order(later)], [receipt(), receipt({ receiptId: 2, paymentStatus: 1 })], 'unknown'],
    ['bill names another table', [order(later)], [receipt({ tableName: '8' })], 'unknown'],
    ['a new guest after the payment', [order(rows), guest], [receipt()], 'occupied'],
    ['merged pair, one paid bill', [order(rows, { tableName: '6, 8' }), member], [receipt({ tableName: '6, 8' })], 'paid'],
    ['receipt not collected yet', [order(later)], [], 'occupied'],
  ]) assert.equal(at6(orders, receipts), expected, name);
});
