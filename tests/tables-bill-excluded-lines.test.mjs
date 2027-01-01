// BABA-TABLE-ACCURACY-01: lines a later issue replaced stay stored as excluded; only current ones are the bill.
// BILLS holds the real shape (quantity, price, mark, TotalItem, total) of the eight paid bills of 2026-12-25..31,
// with synthetic identifiers. Their orders' items were NOT kept: every order below is SYNTHETIC, built from the
// current lines. It is no evidence that those orders ever were Status 2 or shown as unknown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTableOverview } from '../lib/sales/table-overview.ts';
import { billReceiptIds, compareOrderBill, posItemTotal } from '../lib/sales/table-bill-evidence.ts';
import { classifyOrdersForBusinessDate } from '../lib/pos/cukcuk/open-orders-core.ts';
import { applyPaymentObservations } from '../lib/sales/table-auto-normal.ts';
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
const billLine = ([key, quantity, price, excluded = false, parent]) => ({ lineId: `${excluded ? 'old' : 'ref'}-${key}`, parentLineId: parent ? `ref-${parent}` : null, itemName: key, explicit: true, orderDetailId: key, itemId: parent ? null : `item-${key}`, additionId: parent ? `add-${key}` : null,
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
  // A free item has no amount, yet it is an item the bill does not list.
  const free = bill(9740, { lines: [...bill(9740).lines, billLine(['z', 1, 0, X])] });
  assert.equal(state(orderOf([...currentRows(9740), ['z', 1, 0]]), free), 'paid_remaining');
  assert.equal(state(orderOf([...currentRows(9740), ['z', 1, 0]]), { ...free, paymentStatus: 1 }), 'unavailable'); // unpaid: in use only with the POS's own 0
  assert.equal(state(orderOf([...currentRows(9740), ['z', 1, 0]]), { ...free, paymentStatus: 1, freeOrderLines: ['z'] }), 'occupied');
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
  const changed = ['other item, same amount', 'other order line', 'other option', 'quantity', 'price'];
  for (const [name, row] of Object.entries({
    'line without its own ID': first({ lineId: null }), 'two lines with one ID': first({ lineId: 'ref-b' }), 'numbers the POS did not send': first({ explicit: false }), 'sending unknown': first({ explicit: null }),
    'option of a line the order does not link': first({ parentLineId: 'ref-b' }), 'name only, item ID lost': first({ itemId: null, itemName: 'other' }),
    'other item, same amount': first({ itemId: 'item-z' }), 'other order line': first({ orderDetailId: 'z', itemId: 'item-z' }), 'same item under a lost order line': first({ orderDetailId: 'z' }), 'no order line': first({ orderDetailId: null }), 'other option': first({ additionId: 'add-z' }),
    discount: first({ discount: 1000 }), 'discount unknown': first({ discount: null }), 'cancel state unknown': first({ canceled: null }), quantity: first({ quantity: 2, amount: 300000 }), 'zero quantity': first({ quantity: 0, amount: 0 }),
    price: first({ price: 75000, quantity: 2 }), amount: first({ amount: 149000 }), 'negative amount': first({ quantity: -1, amount: -150000 }),
    'current line twice': bill(9740, { lines: [...lines, lines[0]] }), 'current line missing': bill(9740, { lines: lines.slice(1) }),
    'corrected by hand': bill(9740, { modified: true }), 'TotalItem counts the excluded line': bill(9740, { itemCount: 5 }), 'no TotalItem': bill(9740, { itemCount: null }), 'other total': bill(9740, { itemAmount: 750000 }),
  })) assert.equal(compareOrderBill(order, row), changed.includes(name) ? 'changed' : null, name);
  assert.equal(compareOrderBill(order, first({ itemId: null })), 'same'); // typed in by hand on the POS: no item ID, the same name on the same order line
  // An option stays current although its free parent was excluded.
  const orphan = bill(9737, { itemCount: 3, lines: bill(9737).lines.map(l => l.orderDetailId === 'a' ? { ...l, excluded: true } : l) });
  assert.equal(compareOrderBill(orderOf(currentRows(9737)), orphan), null);
  for (const amounts of [{ receivedAmount: -1 }, { finalAmount: -1 }, { receivedAmount: 1000 }]) assert.equal(state(order, bill(9740, amounts)), 'paid_unverified');
});

test('reader: only a complete v3 answer is kept; one bad bill does not touch another', async () => {
  const wire = id => ({ id, version: `v-${id}`, evidence: `e-${id}`, ref_no: String(id), payment_status: 3, is_canceled: false, ref_date: issued, receive_amount: 0, total_amount: BILLS[id][1],
    final_amount: bill(id).finalAmount, is_modified: false, item_count: String(BILLS[id][0]), other_lines: 0, line_count: BILLS[id][2].length, excluded_count: BILLS[id][2].filter(r => r[3]).length,
    lines: bill(id).lines.map(l => ({ item_id: l.itemId, quantity: l.quantity, unit_price: l.price, amount: l.amount, discount_amount: 0, is_canceled: false, is_excluded: l.excluded,
      order_detail_id: l.orderDetailId, addition_id: l.additionId, line_id: l.lineId, parent_line_id: l.parentLineId, item_name: l.itemName, is_explicit: true })) });
  let data = [], calls = 0, envelope = bills => ({ contract: 3, bills, orders: [] });
  const { readVerifiedBills } = loadTs('lib/sales/table-bill-evidence-server.ts', { '@/lib/supabase/server': { supabaseServer: { rpc: name => {
    assert.equal(name, 'tables_bill_evidence_v3'); calls++; return { abortSignal: async () => ({ data: envelope(data), error: null }) }; } } } });
  const orders = [9821, 9740].map(id => orderOf(currentRows(id), { orderId: `o${id}` })), receipts = [9821, 9740].map(id => ({ orderId: `o${id}`, receiptId: id, paymentStatus: 3, isCanceled: false, businessDate: day }));
  const read = async () => (await readVerifiedBills({ orders, receipts, businessDate: day, scope: 's', budget: { allows: () => true, remaining: () => 5000 },
    versions: new Map([[9821, 'v-9821'], [9740, 'v-9740']]) })).map(row => row.receiptId).sort();
  const good = wire(9740), line = change => ({ ...wire(9821), lines: wire(9821).lines.map((l, i) => i === 1 ? { ...l, ...change } : l) });
  const original = console.error; console.error = () => {};
  try { for (const wrong of [rows => rows, bills => ({ contract: 2, bills, orders: [] }), bills => ({ contract: 4, bills, orders: [] }), bills => ({ contract: 3, bills }), () => null]) {
    const right = envelope; envelope = wrong; data = [wire(9821), good]; assert.deepEqual(await read(), []); envelope = right; } } finally { console.error = original; }
  for (const [name, row] of Object.entries({ 'line ID as number': line({ line_id: 7 }), 'parent missing': line({ parent_line_id: undefined }), 'name missing': line({ item_name: undefined }), 'sent unknown': line({ is_explicit: null }), 'mark null': line({ is_excluded: null }), 'mark as text': line({ is_excluded: 'true' }),
    'mark missing': line({ is_excluded: undefined }), 'cancel state null': line({ is_canceled: null }), 'id as number': line({ order_detail_id: 7 }), 'discount null': line({ discount_amount: null }), 'discount missing': line({ discount_amount: undefined }), 'discount NaN': line({ discount_amount: 'NaN' }), 'quantity as text': line({ quantity: 'x' }), 'amount boolean': line({ amount: true }),
    ...Object.fromEntries([['is_modified', [null, undefined, 'false', 0]], ['other_lines', [null, undefined, '0', -1, 0.5, 'x']], ['evidence', [null, undefined, '']], ['total_amount', [undefined, 'NaN', true, 'x']], ['receive_amount', [undefined, 'NaN']]]
      .flatMap(([field, values]) => values.map(value => [`${field} ${typeof value} ${value}`, { ...wire(9821), [field]: value }]))),
    'line null': { ...wire(9821), lines: [null] },
    'line lost': { ...wire(9821), lines: wire(9821).lines.slice(1) }, 'excluded count': { ...wire(9821), excluded_count: 3 }, 'counts missing': { ...wire(9821), line_count: undefined },
    'not an object': 'x', 'null': null })) {
    data = [row]; assert.deepEqual(await read(), [], name);
  }
  data = [wire(9821), { ...wire(9821), is_modified: true }]; assert.deepEqual(await read(), [], 'two answers for one bill');
  data = [line({ is_excluded: null }), good]; assert.deepEqual(await read(), [9740]);
  const before = calls; data = [wire(9821)]; assert.deepEqual(await read(), [9740, 9821]); assert.equal(calls, before + 1);
  data = []; assert.deepEqual(await read(), [9740, 9821]); assert.equal(calls, before + 1); // both proven: no read
});

// FIX-01: a documented open order (Status 1/3) worth more than its single paid bill. SYNTHETIC; no such
// remainder was found in production.
const rows = [['a', 1, 150000], ['b', 2, 50000]], later = [...rows, ['new', 1, 90000]]; // 250,000 and 340,000
const paidBill = (extra = {}) => ({ orderId: 'order', receiptId: 1, paymentStatus: 3, isCanceled: false, businessDate: day, tableName: '6', paidAt: issued, itemTotal: 250000, ...extra });
const board = (orders, receipts, { bills = [], at: when = now, sync = {} } = {}) => buildTableOverview({ businessDate: day, now: when, enabled: true, catalog: babaTableCatalog(), cutoff: '03:00', bills, orders, receipts,
  sync: { businessDate: day, lastSuccessAt: observed, lastAttemptAt: observed, lastErrorCode: null, ...sync } });
const seen = (view, name = '6') => { const t = view.tables.find(x => x.name === name), bills = t.orders.flatMap(o => o.bill?.reason ?? []); return bills.length ? `${t.state} ${bills}` : t.state; };
const evidence = (lines = rows, extra = {}) => ({ ...bill(9740), receiptId: 1, itemAmount: 250000, finalAmount: 275000, itemCount: lines.length, lines: lines.map(billLine), ...extra });

for (const status of [1, 3]) test(`Status ${status} order beside its bills`, () => {
  const order = (lines, extra = {}) => orderOf(lines, { status, statusClass: status === 1 ? 'open' : 'unknown', ...extra });
  const guest = order([['g', 1, 70000]], { orderId: 'guest', orderDate: at('22:05:00') });
  const next = order([['n', 1, 80000]], { orderId: 'next', status: 4, statusClass: 'paid_candidate', orderDate: at('22:01:00') }), nextBill = paidBill({ orderId: 'next', receiptId: 2, itemTotal: 80000, paidAt: at('22:10:00') });
  const member = order(rows, { orderId: 'member', tableName: '8', mergeTargetOrderId: 'order', mergeTargetTable: '6, 8' });
  const printed = order([...rows, ['b2', 3, 50000]]); printed.lines[2].itemId = 'item-b';
  const review = 'unknown paid_unverified', rest = 'unknown paid_remaining', changed = 'unknown paid_changed', full = { bills: [evidence()] };
  for (const [name, orders, receipts, expected, options] of [
    ['bill covers the order', [order(rows)], [paidBill()], 'paid', full],
    ['bill covers the order, not read', [order(rows)], [paidBill()], review],
    ['last seen before the bill: the existing rule, no read', [order(rows, { providerObservedAt: at('21:58:00') })], [paidBill()], 'paid'],
    ['two order lines printed as one', [printed], [paidBill({ itemTotal: 400000 })], 'paid', { bills: [evidence([rows[0], ['b', 5, 50000]], { itemAmount: 400000 })] }],
    ['item added', [order(later)], [paidBill()], rest, full],
    ['quantity raised', [order([['a', 1, 150000], ['b', 3, 50000]])], [paidBill()], rest, full],
    ['added beside an excluded line of an earlier issue', [order(later)], [paidBill()], rest, { bills: [evidence([...rows, ['new', 1, 90000, X]], { itemCount: 2 })] }],
    ['bill not read', [order(later)], [paidBill()], review],
    ['bill line missing', [order(later)], [paidBill()], review, { bills: [evidence(rows, { itemCount: 3 })] }],
    ['corrected by hand', [order(later)], [paidBill()], review, { bills: [evidence(rows, { modified: true })] }],
    ['partly received', [order(later)], [paidBill()], rest, { bills: [evidence(rows, { receivedAmount: 1000 })] }],
    ['discounted line', [order(later)], [paidBill()], review, { bills: [evidence(rows, { lines: rows.map(billLine).map(l => ({ ...l, discount: 1 })) })] }],
    ['order item not stored', [order(later, { lines: null })], [paidBill()], review],
    ['last seen before the bill', [order(later, { providerObservedAt: at('21:58:00') })], [paidBill()], review, full],
    ['bill says the same lines but another total', [order(later)], [paidBill()], review, { bills: [evidence(later, { itemAmount: 340000 })] }],
    // ACCURACY-02: the amount alone does not show these.
    ['free item added', [order([...rows, ['z', 1, 0]])], [paidBill()], rest, full],
    ['other item, same amount', [order([['a', 1, 150000], ['c', 2, 50000]])], [paidBill()], changed, full],
    ['item removed', [order(rows.slice(0, 1))], [paidBill()], changed, full],
    ['price changed, quantity too', [order([['a', 1, 150000], ['b', 1, 100000]])], [paidBill()], changed, full],
    // Corrected by hand: this module judges nothing, the POS amounts decide as before.
    ['equal, corrected by hand', [order(rows)], [paidBill()], 'paid', { bills: [evidence(rows, { modified: true })] }],
    // Discounted: no amount is judged. Only an order that holds more than the bill is held.
    ['discounted, not read', [order(rows)], [paidBill({ itemTotal: null })], review],
    ['discounted, same items', [order(rows)], [paidBill({ itemTotal: null })], 'paid', { bills: [evidence(rows, { itemAmount: 225000 })] }],
    ['discounted line, same items', [order(rows)], [paidBill()], 'paid', { bills: [evidence(rows, { lines: rows.map(billLine).map(l => ({ ...l, discount: 1000 })) })] }],
    ...[null, undefined, -1, NaN, Infinity, '0'].map(discount => [`no readable discount ${discount}`, [order(rows)], [paidBill({ itemTotal: null })], review, { bills: [evidence(rows, { lines: rows.map(billLine).map((l, i) => i ? l : { ...l, discount }) })] }]),
    ...[null, undefined].map(modified => [`correction unknown ${modified}`, [order(rows)], [paidBill({ itemTotal: null })], review, { bills: [evidence(rows, { modified })] }]),
    ...Object.entries({ 'header amount missing': { itemAmount: null }, 'final amount missing': { finalAmount: null }, 'negative header': { itemAmount: -1 }, 'no lines': { lines: [] }, 'mark missing': { lines: rows.map(billLine).map(l => ({ ...l, excluded: null })) }, 'NaN quantity': { lines: rows.map(billLine).map(l => ({ ...l, quantity: NaN })) } })
      .flatMap(([name, wrong]) => [['discounted', { itemTotal: null }, {}], ['corrected', {}, { modified: true }]].map(([kind, bill, row]) => [`${kind}: ${name}`, [order(rows)], [paidBill(bill)], review, { bills: [evidence(rows, { ...row, ...wrong })] }])),
    ...Object.entries({ 'a bill line missing': { itemCount: 3 }, 'unknown parent': { lines: rows.map(billLine).map((l, i) => i ? { ...l, parentLineId: 'none' } : l) }, 'line twice': { itemCount: 3, lines: [...rows, rows[0]].map(billLine) } })
      .map(([name, wrong]) => [`discounted: ${name}`, [order(rows)], [paidBill({ itemTotal: null })], review, { bills: [evidence(rows, wrong)] }]),
    ['POS total not delivered', [order(rows)], [paidBill({ itemTotal: undefined })], 'paid', full], ['POS total not delivered, bill incomparable', [order(rows)], [paidBill({ itemTotal: undefined })], review, { bills: [evidence(rows, { itemCount: 3 })] }],
    ['discounted, a gift only the bill has', [order(rows)], [paidBill({ itemTotal: null })], 'paid', { bills: [evidence([...rows, ['gift', 1, 0]])] }],
    ['discounted, item added', [order(later)], [paidBill({ itemTotal: null })], rest, full],
    ['discounted, item swapped', [order([['a', 1, 150000], ['c', 2, 50000]])], [paidBill({ itemTotal: null })], rest, full],
    // Existing rules, unchanged.
    ['issued, not paid', [order(later)], [paidBill({ paymentStatus: 1 })], 'occupied'],
    ['canceled bill', [order(later)], [paidBill({ paymentStatus: 4, isCanceled: true })], 'unknown'],
    ['two active bills', [order(later)], [paidBill(), paidBill({ receiptId: 2, paymentStatus: 1 })], 'unknown'],
    ['receipt not collected yet', [order(later)], [], 'occupied'],
    ['quarantined', [order(later, { quarantinedAt: observed })], [paidBill()], 'unknown'],
    ['a new guest after the payment', [order(rows), guest], [paidBill()], 'occupied', full],
    ['merged pair, one paid bill', [order(rows, { tableName: '6, 8' }), member], [paidBill({ tableName: '6, 8' })], 'paid'],
    // Never hidden by another order of the table.
    ['remainder beside a new guest', [order(later), guest], [paidBill()], rest, full],
    ['remainder beside a later paid order', [order(later), next], [paidBill(), nextBill], rest, full],
  ]) {
    const view = board(orders, receipts, options); assert.equal(seen(view), expected, name);
    for (const t of view.tables) if (!['6', '8'].includes(t.name)) assert.equal(t.state, 'idle', name);
  }
  // Every table the bill names is held, also one only the bill names.
  for (const tableName of ['6, 8', '6']) { const view = board([order(later, { tableName }), member], [paidBill({ tableName: '6, 8' })]);
    assert.deepEqual(['6', '8'].map(name => view.tables.find(t => t.name === name).state), ['unknown', 'unknown'], tableName); }
  const moved = board([order(later)], [paidBill({ tableName: '8' })]); assert.deepEqual([seen(moved), seen(moved, '8')], [review, 'unknown']);

  const view = board([order(later)], [paidBill()], full), tile = view.tables.find(t => t.name === '6');
  assert.deepEqual([tile.orders[0].bill.unbilledAmount, tile.orders[0].verifiedOpen, tile.paymentPending, view.summary.paidCumulative], [90000, false, undefined, 1]);
  // The shared sales classification is the same with and without a remainder.
  const sales = lines => { const c = classifyOrdersForBusinessDate([order(lines)], [paidBill()], day); return [c.converted, c.open.length, c.uncertain.length]; };
  assert.deepEqual(sales(later), [1, 0, 0]); assert.deepEqual(sales(later), sales(rows));
  // A stored observation never turns it idle: before, at and after its 15 minutes. An ordinary payment returns exactly then.
  for (const [minutes, ordinary] of [[14.99, 'paid'], [15, 'idle'], [15.01, 'idle']]) for (const [lines, expected] of [[later, 'unknown'], [rows, ordinary]]) {
    const v = board([order(lines)], [paidBill()], full), id = v.tables.find(t => t.name === '6').id, first = now.getTime() - minutes * 60_000;
    applyPaymentObservations(v, { [id]: { receiptId: 1, firstVerifiedAt: new Date(first).toISOString(), expiresAt: new Date(first + 15 * 60_000).toISOString(), expired: minutes >= 15 } }, { [id]: { receiptId: 1 } });
    assert.equal(v.tables.find(t => t.name === '6').state, expected, `${minutes}`);
  }
  // 03:00 cutoff: held until the end of the business day, nothing certified after it.
  const night = '2027-01-01T02:54:00+07:00', late = time => ({ ...full, at: new Date(time), sync: { lastSuccessAt: night, lastAttemptAt: night } });
  for (const time of ['2027-01-01T02:55:00+07:00', '2027-01-01T03:01:00+07:00'])
    assert.equal(board([order(later, { providerObservedAt: night })], [paidBill()], late(time)).tables.find(t => t.name === '6').state, 'unknown', time);
});

test('the amount rule reads no bill unless it holds, and Status 4 and 2 keep their own rules', () => {
  // Last seen before the bill's time, so only the amount can name it.
  const ids = (lines, extra, receipt) => billReceiptIds([orderOf(lines, { providerObservedAt: at('21:58:00'), ...extra })], [paidBill(receipt)], day);
  assert.deepEqual([ids(later, { status: 3 }), ids(later, { status: 1 })], [[1], [1]]);
  for (const [lines, extra, receipt] of [[rows, { status: 3 }], [rows, { status: 1 }], [later, { status: 4 }], [later, { status: 3, quarantinedAt: observed }], [later, { status: 3, mergeTargetOrderId: 'x' }],
    [later, { status: 3, closureReceiptId: 1 }], [later, { status: 3, businessDate: '2026-12-30' }], [later, { status: 3 }, { paymentStatus: 1 }], [later, { status: 3 }, { itemTotal: null }]])
    assert.deepEqual(ids(lines, extra, receipt), [], JSON.stringify([extra, receipt]));
  // Still listed after it: read, whatever the amounts say; everything else stays out.
  const after = (extra, receipt, others = []) => billReceiptIds([orderOf(rows, { status: 3, providerObservedAt: observed, ...extra }), ...others], [paidBill(receipt)], day);
  assert.deepEqual([after(), after({ status: 1 }), after({}, { itemTotal: null })], [[1], [1], [1]]);
  for (const [extra, receipt] of [[{ status: 4 }], [{ quarantinedAt: observed }], [{ mergeTargetOrderId: 'x' }], [{ closureReceiptId: 1 }], [{ closureMergedIntoOrderId: 'x' }], [{ tableName: '6, 8' }, { tableName: '6, 8' }], [{ tableName: null }], [{}, { tableName: '8' }],
    [{ providerObservedAt: issued }], [{ providerObservedAt: null }], [{}, { paidAt: null }], [{}, { paymentStatus: 1 }], [{}, { businessDate: '2027-01-01' }], [{ businessDate: '2026-12-30' }]])
    assert.deepEqual(after(extra, receipt), [], JSON.stringify([extra, receipt]));
  assert.deepEqual(after({}, {}, [orderOf(rows, { orderId: 'm', status: 3, mergeTargetOrderId: 'order' })]), []); // the surviving order of a merge
  assert.equal(seen(board([orderOf(later, { status: 4, statusClass: 'paid_candidate' })], [paidBill()])), 'paid');
  // Order amounts carry two decimals: that much and no more is rounding.
  const by = total => ids(rows, { status: 3, totalAmount: total }); assert.deepEqual([by(250000), by(250000.004), by(250000.01), by(249999)], [[], [], [1], []]);
  const facts = (itemTotal, ...discounts) => posItemTotal({ itemTotal, discounts });
  assert.deepEqual([facts('250000', '0', '0', '0'), facts(0, 0, 0, 0)], [250000, 0]);
  // Sent by the POS, not comparable / sent, but no amount / the answer itself is incomplete.
  for (const value of [facts('250000', '1000', '0', '0'), facts('250000', '0', '0', '5'), facts('250000', '0', '0', null), facts(null, '0', '0', '0')]) assert.equal(value, null);
  for (const value of [facts('', '0', '0', '0'), facts('-1', '0', '0', '0'), facts('0x10', '0', '0', '0'), facts(NaN, '0', '0', '0'), facts('1', ' ', '0', '0')]) assert.equal(value, 'invalid');
  // FIX-03: each of the four amounts must be finite and not negative.
  const huge = '9'.repeat(309);
  for (const bad of ['-100', '-0.01', huge, -1, Infinity]) for (let i = 0; i < 4; i++) { const four = ['250000', '0', '0', '0']; four[i] = bad; assert.equal(facts(...four), 'invalid', `${i}`); }
  assert.equal(facts('250000', '1000', '-100', null), 'invalid'); assert.equal(facts(null, '0', huge, '0'), 'invalid');
  assert.deepEqual([facts('250000', '0.00', 0, '0'), facts('250000', '0', '0', '1000.5')], [250000, null]);
  for (const value of [facts('250000', '0', '0'), facts(undefined, '0', '0', '0'), facts('1', '0', undefined, '0'), facts(true, '0', '0', '0'), posItemTotal({}), posItemTotal({ itemTotal: '1' }), posItemTotal([]), posItemTotal(null), posItemTotal('1')])
    assert.equal(value, undefined);
});

// FIX-02: a canceled bill names where the order was. Only the order, its valid bill and a proven merge hold a table.
for (const status of [1, 2, 3]) test(`Status ${status}: a canceled bill of the same order never touches another table`, () => {
  const order = (extra = {}) => orderOf(later, { status, statusClass: status === 1 ? 'open' : 'unknown', ...extra });
  const guest = orderOf([['g', 1, 70000]], { status: 1, statusClass: 'open', orderId: 'guest', tableName: '8', orderDate: at('21:30:00') });
  const canceled = (tableName, extra = {}) => paidBill({ receiptId: 2, paymentStatus: 4, isCanceled: true, tableName, paidAt: at('21:00:00'), ...extra });
  const both = view => ['6', '8'].map(name => view.tables.find(t => t.name === name).state);
  for (const options of [{ bills: [evidence()] }, {}]) for (const [name, orders, receipts, expected] of [
    ['canceled at 8, a guest at 8', [order(), guest], [paidBill(), canceled('8')], ['unknown', 'occupied']],
    ['canceled by status 5', [order(), guest], [paidBill(), canceled('8', { paymentStatus: 5 })], ['unknown', 'occupied']],
    ['canceled at 8, nobody there', [order()], [paidBill(), canceled('8')], ['unknown', 'idle']],
    ['canceled for both tables, since released', [order(), guest], [paidBill(), canceled('6, 8')], ['unknown', 'occupied']],
    ['only the valid bill names the table', [order({ tableName: null }), guest], [paidBill(), canceled('8')], ['unknown', 'occupied']],
    // Protection that stays: the valid bill names both, or a member order is still linked.
    ['valid bill for both tables', [order()], [paidBill({ tableName: '6, 8' }), canceled('6')], ['unknown', 'unknown']],
    ['linked member', [order({ tableName: '6, 8' }), orderOf(rows, { status: 3, orderId: 'member', tableName: '8', mergeTargetOrderId: 'order', mergeTargetTable: '6, 8' })], [paidBill({ tableName: '6, 8' })], ['unknown', 'unknown']],
  ]) {
    const view = board(orders, receipts, options); assert.deepEqual(both(view), expected, name);
    assert.ok(view.tables.every(t => ['6', '8'].includes(t.name) || t.state === 'idle'), name);
  }
});

// Options are ordinary lines with a parent.
for (const status of [1, 3]) test(`Status ${status}: options`, () => {
  const base = [['p', 1, 100000], ['o', 1, 30000, false, 'p']], full = evidence(base, { itemAmount: 130000 });
  const order = lines => orderOf(lines, { status, statusClass: status === 1 ? 'open' : 'unknown' });
  const canceledOption = lines => { const o = order(lines); o.lines = o.lines.map(l => l.detailId === 'x' ? { ...l, isCanceled: true } : l); return { ...o, totalAmount: 130000 }; };
  const show = (o, bill = full, itemTotal = 130000) => seen(board([o], [paidBill({ itemTotal })], { bills: bill ? [bill] : [] }));
  for (const [name, o, expected, bill] of [
    ['all on the bill', order(base), 'paid'],
    ['priced option added', order([...base, ['x', 1, 20000, false, 'p']]), 'unknown paid_remaining'],
    ['option quantity raised', order([base[0], ['o', 2, 30000, false, 'p']]), 'unknown paid_remaining'],
    ['priced option added, bill not read', order([...base, ['x', 1, 20000, false, 'p']]), 'unknown paid_unverified', null],
    ['option only on an excluded line', order([...base, ['x', 1, 20000, false, 'p']]), 'unknown paid_remaining', evidence([...base, ['x', 1, 20000, X, 'p']], { itemAmount: 130000, itemCount: 2 })],
    ['parent and option only on excluded lines', order([...base, ['q', 1, 50000], ['x', 1, 20000, false, 'q']]), 'unknown paid_remaining', evidence([...base, ['q', 1, 50000, X], ['x', 1, 20000, X, 'q']], { itemAmount: 130000, itemCount: 2 })],
    ['excluded lines the order no longer has', order(base), 'paid', evidence([...base, ['q', 1, 50000, X], ['x', 1, 20000, X, 'q']], { itemAmount: 130000, itemCount: 2 })],
    ['canceled option, not in the total', canceledOption([...base, ['x', 1, 20000, false, 'p']]), 'paid'],
    // ACCURACY-02: equal amounts.
    ['other option, same amount', order([base[0], ['y', 1, 30000, false, 'p']]), 'unknown paid_changed'],
    ['free option added', order([...base, ['z', 1, 0, false, 'p']]), 'unknown paid_remaining'],
    ['option under another item', { ...order([...base, ['q', 1, 0]]), lines: order([...base, ['q', 1, 0]]).lines.map(l => l.detailId === 'o' ? { ...l, parentDetailId: 'q' } : l) }, 'unknown paid_changed', evidence([...base, ['q', 1, 0]], { itemAmount: 130000 })],
    ['option billed without its parent line', order(base), 'unknown paid_unverified', { ...full, lines: full.lines.map(l => ({ ...l, parentLineId: null })) }],
  ]) assert.equal(show(o, bill === undefined ? full : bill), expected, name);
  assert.equal(seen(board([order([...base, ['x', 1, 20000, false, 'p']])], [paidBill({ itemTotal: null })], { bills: [full] })), 'unknown paid_remaining'); // discounted bill: items only
});
