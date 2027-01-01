// BABA-TABLE-ACCURACY-02. Bill and order SHAPES marked "real" were read from production (2026-10-20..12-31);
// identifiers and names are synthetic. Every other case is synthetic and is no evidence that it ever happened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTableOverview } from '../lib/sales/table-overview.ts';
import { compareItems, compareOrderBill, pendingReceiptIds } from '../lib/sales/table-bill-evidence.ts';
import { classifyOrdersForBusinessDate, normalizeOrderLines, runOpenOrderSync, withFreeLines, MAX_FREE_LINES, MAX_FREE_LINE_ORDERS } from '../lib/pos/cukcuk/open-orders-core.ts';
import { babaTableCatalog } from '../lib/sales/baba-table-catalog.ts';
import { loadTs } from './helpers/sales-auth-harness.mjs';

const day = '2026-12-31', at = hm => `${day}T${hm}+07:00`, issued = at('22:00:00'), observed = at('22:04:00'), now = new Date(at('22:05:00'));
/** [order line, item, quantity, price, option of] */
const order = (rows, extra = {}) => { const lines = rows.map(([id, item, quantity, price, parent]) => ({ detailId: id, parentDetailId: parent ?? null, additionId: parent ? item : null, itemId: parent ? null : item,
  itemName: item, unitName: null, quantity, price, amount: quantity * price, lineStatus: 1, isOption: !!parent, isOrphanOption: false, isCanceled: false }));
  return { orderId: 'order', orderNo: '1', status: 3, statusClass: 'open', orderDate: at('20:00:00'), totalAmount: lines.reduce((sum, l) => sum + l.amount, 0), raw: {},
    businessDate: day, tableName: '6', lines, providerObservedAt: observed, ...extra }; };
const bill = (rows, extra = {}) => { const lines = rows.map(([id, item, quantity, price, parent]) => ({ lineId: `ref-${id}`, parentLineId: parent ? `ref-${parent}` : null, orderDetailId: id, itemId: parent ? null : item,
  itemName: item, additionId: parent ? item : null, quantity, price, amount: quantity * price, discount: 0, canceled: false, excluded: false, explicit: true }));
  const total = lines.reduce((sum, l) => sum + l.amount, 0);
  return { receiptId: 1, number: '1', paymentStatus: 3, isCanceled: false, refDate: issued, receivedAmount: 0, itemAmount: total, finalAmount: total, itemCount: lines.length, modified: false, lines, ...extra }; };
const receipt = (row, extra = {}) => ({ orderId: 'order', receiptId: row.receiptId, paymentStatus: row.paymentStatus, isCanceled: row.isCanceled, businessDate: day, tableName: '6', paidAt: row.refDate, itemTotal: row.itemAmount, ...extra });
const board = (orders, receipts, bills) => buildTableOverview({ businessDate: day, now, enabled: true, catalog: babaTableCatalog(), cutoff: '03:00', orders, receipts, bills,
  sync: { businessDate: day, lastSuccessAt: observed, lastAttemptAt: observed, lastErrorCode: null } });
const show = (orders, receipts, bills) => { const view = board(orders, receipts, bills), t = view.tables.find(x => x.name === '6');
  assert.ok(view.tables.every(x => x === t || x.state === 'idle')); return [t.paymentPending ? 'pending' : t.state, ...t.orders.flatMap(o => o.bill?.reason ?? [])].join(' '); };
const states = (o, row) => [1, 3, 2].map(status => show([{ ...o, status }], [receipt(row)], [row]));

test('real shape 2026-12-24: one bill line for several order lines of the same item', () => {
  // Order lines of 4 and 6 stayed until the payment; the bill has one line of 10 with the ID of one of them.
  const split = order([['a', 'beer', 4, 70000], ['b', 'beer', 6, 70000], ['c', 'food', 1, 150000]]), printed = [['a', 'beer', 10, 70000], ['c', 'food', 1, 150000]];
  assert.equal(compareOrderBill(split, bill(printed)), 'same');
  assert.deepEqual(states(split, bill(printed)), ['paid', 'paid', 'paid']);
  assert.equal(show([{ ...split, status: 2 }], [receipt(bill(printed, { paymentStatus: 1 }))], [bill(printed, { paymentStatus: 1 })]), 'pending');
  // One more of it, in either line, is a remainder; one less is a change.
  for (const more of [[['a', 'beer', 5, 70000], ['b', 'beer', 6, 70000]], [['a', 'beer', 4, 70000], ['b', 'beer', 6, 70000], ['d', 'beer', 1, 70000]]])
    assert.deepEqual(compareItems(order([...more, ['c', 'food', 1, 150000]]), bill(printed)), { relation: 'unbilled', unbilledQuantity: 1, freeLines: [] });
  assert.equal(compareOrderBill(order([['a', 'beer', 4, 70000], ['b', 'beer', 5, 70000], ['c', 'food', 1, 150000]]), bill(printed)), 'changed');
  // Same item at another price, or another item at the same price, is never merged into it.
  assert.equal(compareOrderBill(order([['a', 'beer', 4, 70000], ['b', 'beer', 6, 80000], ['c', 'food', 1, 150000]]), bill(printed)), 'changed');
  assert.equal(compareOrderBill(order([['a', 'beer', 4, 70000], ['b', 'cola', 6, 70000], ['c', 'food', 1, 150000]]), bill(printed)), 'changed');
});

test('real shape: two bill lines that name one order line (3 groups in 3 months) are one quantity; a repeated line is not', () => {
  const o = order([['a', 'beer', 5, 70000]]), two = bill([['a', 'beer', 2, 70000], ['a', 'beer', 3, 70000]]);
  assert.equal(compareOrderBill(o, two), null); // the very same bill line twice
  two.lines[1].lineId = 'ref-a2';
  assert.equal(compareOrderBill(o, two), 'same');
  const other = structuredClone(two); other.lines[1].itemId = 'cola'; other.lines[1].itemName = 'cola'; assert.equal(compareOrderBill(o, other), 'changed'); // same order line, another item
});

test('options belong to their parent item', () => {
  const tonic = [['g', 'gin', 5, 0], ['x', 'bombay', 5, 170000, 'g'], ['h', 'gin', 4, 0], ['y', 'bombay', 4, 170000, 'h']];
  assert.equal(compareOrderBill(order(tonic), bill([['g', 'gin', 9, 0], ['x', 'bombay', 9, 170000, 'g']])), 'same');
  assert.deepEqual(compareItems(order(tonic), bill(tonic.slice(0, 2))), { relation: 'unbilled', unbilledQuantity: 4, freeLines: ['g', 'h'] }); // every line of that item must be proven free
  // The same option, same money, moved to another item.
  const two = [['g', 'gin', 1, 0], ['v', 'vodka', 1, 0], ['x', 'bombay', 1, 170000, 'g']];
  assert.equal(compareOrderBill(order([two[0], two[1], ['x', 'bombay', 1, 170000, 'v']]), bill(two)), 'changed');
  // The option of an earlier issue: excluded, still ordered.
  const again = bill([...two.slice(0, 2), ['x', 'bombay', 1, 170000, 'g']]); again.lines[2].excluded = true; again.itemCount = 2; again.itemAmount = 0;
  assert.deepEqual(compareItems(order(two), again), { relation: 'unbilled', unbilledQuantity: 1, freeLines: [] });
  for (const change of [{ parentLineId: null }, { parentLineId: 'ref-none' }, { parentLineId: 'ref-x' }]) { const row = bill(two); Object.assign(row.lines[2], change); assert.equal(compareOrderBill(order(two), row), null, JSON.stringify(change)); }
  const lost = order(two); lost.lines[2].parentDetailId = 'none'; assert.equal(compareOrderBill(lost, bill(two)), null);
});

test('same money, other content: paid orders are held, and nothing is called a remaining amount', () => {
  const base = [['a', 'beer', 2, 50000], ['b', 'food', 1, 150000]], paid = bill(base);
  assert.deepEqual(states(order(base), paid), ['paid', 'paid', 'paid']);
  for (const [name, rows] of Object.entries({ 'swapped': [['n', 'cola', 2, 50000], base[1]], 'swapped on the same order line': [['a', 'cola', 2, 50000], base[1]], 'swapped and one more free': [['n', 'cola', 2, 50000], base[1], ['z', 'nuts', 1, 0]],
    'one removed, one dearer': [['b', 'food', 1, 250000]] })) {
    assert.deepEqual(states(order(rows), paid), Array(3).fill('unknown paid_changed'), name);
    const evidence = board([order(rows)], [receipt(paid)], [paid]).tables.find(t => t.name === '6').orders[0].bill;
    assert.deepEqual([evidence.unbilledAmount, evidence.unbilledQuantity], [undefined, undefined]);
  }
  const free = board([order([...base, ['z', 'nuts', 2, 0]])], [receipt(paid)], [paid]).tables.find(t => t.name === '6').orders[0].bill;
  assert.deepEqual([free.reason, free.unbilledAmount, free.unbilledQuantity], ['paid_remaining', undefined, 2]);
  // The shared sales classification does not see any of it.
  const sales = o => { const c = classifyOrdersForBusinessDate([o], [receipt(paid)], day); return [c.converted, c.open.length, c.uncertain.length]; };
  assert.deepEqual(sales(order([['n', 'cola', 2, 50000], base[1]])), sales(order(base)));
});

test('unproven facts are never a proof of a normal end, and never called a change', () => {
  const base = [['a', 'beer', 2, 50000], ['b', 'food', 1, 0]];
  const line = (index, change) => { const o = order(base); Object.assign(o.lines[index], change); return o; };
  for (const [name, o] of Object.entries({ 'line status 6': line(0, { lineStatus: 6 }), 'orphan option': line(0, { isOrphanOption: true }), 'quantity NaN': line(0, { quantity: NaN }), 'negative price': line(1, { price: -1 }), 'no ID at all': line(1, { itemId: null, itemName: '' }),
    'header says more': order(base, { totalAmount: 100001 }) })) assert.equal(compareOrderBill(o, bill(base)), null, name);
  // The stored 0 may be a price the POS did not send: a priced bill line is then no proven change.
  assert.equal(compareOrderBill(order(base), bill([base[0], ['b', 'food', 1, 40000]])), null);
  assert.deepEqual(states(line(0, { lineStatus: 6 }), bill(base)), Array(3).fill('unknown paid_unverified'));
});

test('real shape 2026-10-20: bill canceled, issued again for the same order and paid; only the active one counts', () => {
  // 6 lines, canceled 23:55; 5 lines, same total, paid 00:04. Another order, day or table is never linked.
  const rows = [['a', 'beer', 10, 70000], ['b', 'food', 1, 1500000], ['c', 'cola', 1, 570000], ['d', 'ice', 1, 0], ['e', 'nuts', 1, 0]];
  const active = bill(rows), old = bill([...rows, ['f', 'free', 1, 0]], { receiptId: 2, paymentStatus: 4, isCanceled: true, refDate: at('21:50:00') });
  const both = [receipt(old), receipt(active)];
  for (const status of [1, 3, 2]) {
    assert.equal(show([order(rows, { status })], both, [active]), 'paid');
    assert.equal(show([order(rows, { status })], [...both].reverse(), [active, old]), 'paid');
    assert.equal(show([order([...rows, ['f', 'free', 1, 0]], { status })], both, [active]), 'unknown paid_remaining'); // still ordered, on the canceled bill only
  }
  assert.equal(show([order(rows, { status: 2 })], [receipt(old)], [old]), 'unknown bill_canceled');
  const two = { ...active, receiptId: 3 };
  assert.equal(show([order(rows, { status: 2 })], [receipt(active), receipt(two)], [active, two]), 'unknown multiple_bills'); // HOLD: never summed
});

const sent = (rows, status = 2) => [{ orderId: 'o', status, lines: normalizeOrderLines(rows) }];
const raw = (extra, id = '00000000-0000-4000-8000-000000000001') => ({ Id: id, ItemId: 'i', ItemName: 'Free', Quantity: 1, Price: 0, Amount: 0, Status: 1, ...extra });
const noted = (rows, status) => withFreeLines({ mode: 'full' }, sent(rows, status)).orderFreeLines?.orders[0].lines.length ?? 0;
test('collector: a free line is noted only when the POS itself sent its 0', () => {
  const absent = key => { const row = raw({}); delete row[key]; return row; };
  assert.deepEqual([raw({}), raw({ Price: '0', Amount: '0.00' }), { ...absent('Price'), UnitPrice: 0 }, raw({ ParentId: 'p', AdditionId: 'x' })].map(row => noted([row])), [1, 1, 1, 1]);
  for (const row of [absent('Price'), absent('Amount'), raw({ Price: null }), raw({ Amount: null }), raw({ Price: '' }), raw({ Amount: 'x' }), raw({ Price: NaN }), raw({ Price: false }), raw({ Price: 5 }), raw({ Amount: 5 }), raw({ UnitPrice: 5 }), raw({ Quantity: 0 }), raw({ Quantity: -1 })])
    assert.equal(noted([row]), 0, JSON.stringify(row));
  // Stored exactly as before: no new field on the line, the same 0 for a missing price.
  assert.deepEqual(normalizeOrderLines([raw({})]), normalizeOrderLines([absent('Price')]));
  assert.equal(noted([raw({}), absent('Price')]), 0); assert.equal(noted([absent('Price'), raw({})]), 0); // the same line twice, once without its price
  for (const status of [1, 3, 4, 5]) assert.equal(noted([raw({})], status), 0);
  // Read back from the database, a line has lost what the POS sent.
  assert.equal(withFreeLines({}, JSON.parse(JSON.stringify(sent([raw({})])))).orderFreeLines, undefined);
  for (const extra of [{ quarantineReason: 'x' }, { closureReceiptId: 1 }, { mergeTargetOrderId: 'x' }]) assert.equal(withFreeLines({}, [{ ...sent([raw({})])[0], ...extra }]).orderFreeLines, undefined);
  // No note: the very same manifest. Too many lines: that order is left out, never cut. An existing key is never replaced.
  const manifest = { mode: 'full' }; assert.equal(withFreeLines(manifest, []), manifest);
  const many = Array.from({ length: MAX_FREE_LINES + 1 }, (_, i) => raw({}, `line-${i}`)); assert.equal(noted(many), 0); assert.equal(noted(many.slice(1)), MAX_FREE_LINES);
  assert.equal(withFreeLines({}, Array.from({ length: 30 }, () => sent([raw({})])[0])).orderFreeLines.orders.length, MAX_FREE_LINE_ORDERS);
  assert.deepEqual(withFreeLines({ orderFreeLines: 1 }, sent([raw({})])), { orderFreeLines: 1 });
});

test('collector run: no extra POS call, unchanged payload, one small manifest key for Status 2 only', async () => {
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, ok = (Data, Total) => ({ status: 200, json: { Success: true, Code: 200, ErrorType: 0, Data, ...(Total ? { Total } : {}) } });
  const run = async (status, price) => { const sends = []; let commit;
    const rows = [{ Id: id(1), No: '1', Status: status, Date: '2026-12-31T20:00:00+07:00', TotalAmount: 0, TableName: '6' }];
    await runOpenOrderSync({ uuid: () => id(9), now: () => Date.parse('2026-12-31T14:00:00Z'), rpc: async (name, args) => { if (name.endsWith('commit')) commit = args; return name.endsWith('claim') ? { status: 'collecting' } : name.endsWith('read') ? { orders: [] } : { status: 'committed' }; },
      transport: { async login() {}, async sleep() {}, async send(request) { sends.push(request.kind); return request.kind === 'page' ? ok(rows, 1) : ok({ ...rows[0], CustomerName: 'secret', OrderDetails: [raw({ ...price }, id(5))] }); } } },
      { scope: 's', branchId: 'b', businessDate: day, windowFrom: '2026-12-30T20:00:00.000Z', cutoff: '03:00' });
    return { sends, commit }; };
  const free = await run(2, {}), gap = await run(2, { Price: undefined }), open = await run(1, {});
  assert.deepEqual(free.commit.p_manifest.orderFreeLines, { version: 1, orders: [{ orderId: id(1), lines: [id(5)] }] });
  assert.equal('orderFreeLines' in gap.commit.p_manifest, false); assert.equal('orderFreeLines' in open.commit.p_manifest, false);
  const { orderFreeLines, ...rest } = free.commit.p_manifest; assert.deepEqual(rest, gap.commit.p_manifest); assert.deepEqual(free.commit.p_orders, gap.commit.p_orders);
  assert.deepEqual([free.sends, JSON.stringify(orderFreeLines).includes('secret')], [['page', 'detail'], false]);
});

test('reader: at most one call, 0 without a candidate; a full cache never drops a bill in use; over 64 the newest 64 are read and the rest stays unproven', async () => {
  const wire = n => { const row = bill([['a', 'beer', 1, 50000]]); return { id: n, version: `v${n}`, evidence: `e${n}`, ref_no: '1', payment_status: 3, is_canceled: false, ref_date: issued, receive_amount: 0, total_amount: 50000, final_amount: 50000, is_modified: false, item_count: '1', other_lines: 0, line_count: 1, excluded_count: 0,
    lines: row.lines.map(l => ({ item_id: l.itemId, item_name: l.itemName, quantity: 1, unit_price: 50000, amount: 50000, discount_amount: 0, is_canceled: false, is_excluded: false, is_explicit: true, order_detail_id: 'a', addition_id: null, line_id: l.lineId, parent_line_id: null })) }; };
  const calls = []; let last;
  const { readVerifiedBills } = loadTs('lib/sales/table-bill-evidence-server.ts', { '@/lib/supabase/server': { supabaseServer: { rpc: (name, args) => { calls.push(args.p_receipts.length); last = args.p_receipts;
    return { abortSignal: async () => ({ data: { contract: 3, bills: args.p_receipts.length > 64 ? [] : args.p_receipts.map(wire), orders: [] }, error: null }) }; } } } });
  const read = (from, count, seen = observed) => { const ids = Array.from({ length: count }, (_, i) => from + i);
    return readVerifiedBills({ orders: ids.map(n => order([['a', 'beer', 1, 50000]], { orderId: `o${n}`, providerObservedAt: seen })), receipts: ids.map(n => receipt(bill([['a', 'beer', 1, 50000]], { receiptId: n }), { orderId: `o${n}` })),
      businessDate: day, scope: 's', versions: new Map(ids.map(n => [n, `v${n}`])), budget: { allows: () => true, remaining: () => 5000 } }); };
  const count = async (...args) => { const before = calls.length, rows = await read(...args); return [rows.length, calls.slice(before)]; };
  assert.deepEqual(await count(1, 0), [0, []]); assert.deepEqual(await count(1, 27, at('21:59:00')), [0, []]); // all seen before their bill
  assert.deepEqual(await count(1, 1), [1, [1]]); assert.deepEqual(await count(1, 27), [27, [26]]); assert.deepEqual(await count(1, 27), [27, []]);
  assert.deepEqual(await count(101, 40), [40, [40]]); assert.deepEqual(await count(1, 64), [64, [64 - 24]]); assert.deepEqual(await count(1, 64), [64, []]);
  assert.deepEqual(await count(1001, 70), [64, [64]]); assert.deepEqual([last[0], last.at(-1)], [1070, 1007]); // the six oldest: unknown, no other table
  assert.deepEqual(await count(1001, 70), [70, [6]]); // and the next read completes them
});

test('cost of the comparison itself', t => {
  const rows = Array.from({ length: 40 }, (_, i) => [`l${i}`, `item${i % 30}`, 1 + i % 3, 50000]);
  const orders = Array.from({ length: 64 }, (_, i) => order(rows, { orderId: `o${i}` })), bills = orders.map((_, i) => bill(rows, { receiptId: i + 1 })), receipts = bills.map((row, i) => receipt(row, { orderId: `o${i}` }));
  const result = {};
  for (const n of [0, 1, 27, 64]) { const all = []; for (let i = 0; i < 40; i++) { const start = performance.now(); board(orders.slice(0, n), receipts.slice(0, n), bills.slice(0, n)); all.push(performance.now() - start); }
    all.sort((a, b) => a - b); result[n] = [all[20], all[37]].map(ms => Number(ms.toFixed(2))); }
  t.diagnostic(`whole board, candidates of 40 lines: [p50, p95] ms ${JSON.stringify(result)}`); assert.ok(result[64][1] < 500);
});

test('FIX-01 C: options are compared with the very line they belong to', () => {
  const burger = (id, quantity = 1) => [id, 'burger', quantity, 90000], option = (id, name, parent, quantity = 1, price = 10000) => [id, name, quantity, price, parent];
  const base = [burger('a'), burger('b'), option('c', 'cheese', 'a'), option('d', 'bacon', 'a')];
  const result = (now, billed, change = row => row) => { const { relation, unbilledQuantity } = compareItems(order(now), change(bill(billed))); return relation === null ? 'inconclusive' : unbilledQuantity ? `${relation} ${unbilledQuantity}` : relation; };
  const without = (rows, ...ids) => rows.filter(([id]) => !ids.includes(id));
  for (const [name, now, billed, expected, change] of [
    ['unchanged', base, base, 'same'],
    ['bacon moved to the other burger, a new line', [...without(base, 'd'), option('d2', 'bacon', 'b')], base, 'inconclusive'],
    ['bacon moved, the same line', [...without(base, 'd'), option('d', 'bacon', 'b')], base, 'changed'],
    ['0 option moved', [...base.slice(0, 3), option('d', 'no ice', 'b', 1, 0)], [...base.slice(0, 3), option('d', 'no ice', 'a', 1, 0)], 'changed'],
    ['0 option added', [...base, option('e', 'no ice', 'b', 1, 0)], base, 'unbilled_free 1'],
    ['option added', [...base, option('e', 'egg', 'b')], base, 'unbilled 1'],
    ['option replaced for the same money', [...without(base, 'd'), option('e', 'egg', 'a')], base, 'changed'],
    ['option raised', [...without(base, 'd'), option('d', 'bacon', 'a', 2)], base, 'unbilled 1'],
    ['option lowered', base, [...without(base, 'd'), option('d', 'bacon', 'a', 2)], 'changed'],
    ['option removed', without(base, 'd'), base, 'changed'],
    ['only the parent replaced', [['n', 'pizza', 1, 90000], burger('b'), option('c', 'cheese', 'n'), option('d', 'bacon', 'n')], base, 'inconclusive'],
    ['orphan option', [...without(base, 'd'), option('d', 'bacon', 'gone')], base, 'inconclusive'],
    ['options crossed between equal burgers', [burger('a'), burger('b'), option('c', 'cheese', 'b'), option('d', 'cheese', 'a')], [burger('a'), burger('b'), option('c', 'cheese', 'a'), option('d', 'cheese', 'b')], 'inconclusive'],
    // Printed as one line: real bills (56 of 56) give such a line as many options as items.
    ['equal burgers printed as one', [burger('a', 4), burger('b', 6), option('c', 'cheese', 'a', 4), option('d', 'cheese', 'b', 6)], [burger('a', 10), option('c', 'cheese', 'a', 10)], 'same'],
    ['no options, printed as one', [burger('a', 4), burger('b', 6)], [burger('a', 10)], 'same'],
    ['different burgers printed as one', [burger('a'), burger('b'), option('c', 'cheese', 'a'), option('d', 'bacon', 'b')], [burger('a', 2), option('c', 'cheese', 'a'), option('d', 'bacon', 'a')], 'inconclusive'],
    ['the same, and one more option', [burger('a'), burger('b'), option('c', 'cheese', 'a'), option('d', 'bacon', 'b'), option('e', 'egg', 'b')], [burger('a', 2), option('c', 'cheese', 'a'), option('d', 'bacon', 'a')], 'unbilled 1'],
    ['one order line on two bill lines', [burger('a', 5), option('c', 'cheese', 'a', 5)], [burger('a', 2), option('c', 'cheese', 'a', 2), burger('z', 3), option('y', 'cheese', 'z', 3)], 'same',
      row => { row.lines[2].orderDetailId = 'a'; row.lines[3].orderDetailId = 'c'; return row; }],
    ['bill option without a parent', base, base, 'inconclusive', row => { row.lines[3].parentLineId = null; return row; }],
    ['bill line ID twice', base, base, 'inconclusive', row => { row.lines[1].lineId = row.lines[0].lineId; return row; }],
    ['parent excluded', base, base, 'inconclusive', row => { row.lines[0].excluded = true; row.itemCount--; return row; }],
    ['option excluded, still ordered', base, base, 'inconclusive', row => { row.lines[3].excluded = true; row.itemCount--; return row; }],
    ['option excluded, still ordered, bill total follows', base, base, 'unbilled 1', row => { row.lines[3].excluded = true; row.itemCount--; row.itemAmount -= 10000; return row; }],
    ['option canceled, still ordered, bill total follows', base, base, 'unbilled 1', row => { row.lines[3].canceled = true; row.itemAmount -= 10000; return row; }],
  ]) {
    const got = result(now, billed, change);
    assert.equal(got, expected, name);
    // On the board: only "same" is a finished payment.
    const row = (change ?? (x => x))(bill(billed));
    for (const status of [1, 2, 3]) assert.equal(show([order(now, { status })], [receipt(row, { itemTotal: order(now).totalAmount })], [row]).split(' ')[0], got === 'same' ? 'paid' : 'unknown', `${name} ${status}`);
  }
  // Discounted: amounts are not judged, a moved option still is a change.
  const moved = order([...base.slice(0, 3), option('d', 'bacon', 'b')]), row = bill(base);
  assert.equal(show([moved], [receipt(row, { itemTotal: null })], [row]), 'unknown paid_changed');
  assert.equal(show([order(base)], [receipt(row, { itemTotal: null })], [row]), 'paid');
  assert.equal(show([order(base.slice(0, 3))], [receipt(row, { itemTotal: null })], [row]), 'paid'); // holds less than billed: the existing rule
});

test('FIX-01 D-1: which paid bills still wait for the next collection', () => {
  const rows = [['a', 'beer', 1, 50000]], row = bill(rows), pending = (o, r = {}, others = []) => pendingReceiptIds([order(rows, o), ...others], [receipt(row, r)], day).has(1);
  for (const status of [1, 2, 3, null, 9]) {
    assert.equal(pending({ status, providerObservedAt: observed }), false, `after ${status}`);
    for (const providerObservedAt of [at('21:59:59'), issued, null, undefined, 'x']) assert.equal(pending({ status, providerObservedAt }), true, `${status} ${providerObservedAt}`);
    assert.equal(pending({ status }, { paidAt: null }), true);
  }
  const before = { providerObservedAt: at('21:59:59') };
  for (const ended of [{ status: 4 }, { status: 5 }, { closureReceiptId: 1 }, { closureMergedIntoOrderId: 'x' }, { mergeTargetOrderId: 'x' }, { quarantinedAt: observed }]) assert.equal(pending({ ...before, ...ended }), false, JSON.stringify(ended));
  assert.equal(pending(before, { paymentStatus: 1 }), false); assert.equal(pending(before, { orderId: 'other' }), false);
  assert.equal(pending(before, {}, [order(rows, { orderId: 'member', mergeTargetOrderId: 'ORDER' })]), false);
  // The payment itself is still shown.
  assert.equal(show([order(rows, before)], [receipt(row)], []), 'paid');
});
