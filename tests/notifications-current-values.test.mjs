// UI-QA C/B: the present values of the notification list, read by the real module and the real supabase-js client against
// a fake transport: one read per type, the 24-hour supplier rule, and "not known" instead of a guess.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { loadTs } from './helpers/sales-auth-harness.mjs';
import * as types from '../lib/notifications/types.ts';
import { sumPayableAmounts } from '../lib/ledger/payables.ts';

const item = (id, typeCode, subjectType, subjectId, extra = {}) => ({ id, typeCode, subjectType, subjectId: String(subjectId), status: 'open', bodyKo: '', ...extra });
const supplier = (id, party, extra) => item(id, 'partner.supplier_payment_unconfirmed', 'ledger_party', party, extra);
const stock = (id, inventory, extra) => item(id, 'inventory.low_stock', 'inventory_item', inventory, extra);
const early = (id, record, extra) => item(id, 'attendance.early_leave_review', 'attendance_record', record, { bodyKo: 'QA · 2026-12-30 · 200분\n조퇴 기록을 검토해 주세요.', ...extra });

function setup(answers) {
  const calls = [];
  const supabaseServer = createClient('https://offline.invalid', 'offline', { auth: { persistSession: false }, global: { fetch: async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input); const table = url.pathname.split('/').pop();
    calls.push({ table, query: url.searchParams });
    const answer = answers[table];
    if (answer === 'hang') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    if (answer === 'fail' || answer === undefined) return Response.json({ message: 'down' }, { status: 500 });
    return Response.json(typeof answer === 'function' ? answer(url.searchParams) : answer);
  } } });
  const contexts = [];
  const loaded = loadTs('lib/notifications/current-values.ts', { 'server-only': {}, './types.ts': types, '@/lib/supabase/server': { supabaseServer }, '@/lib/ledger/payables': { sumPayableAmounts },
    '@/lib/attendance/early-leave-review-server': { loadEarlyLeaveReviewContexts: async (...args) => { contexts.push(args); if (answers.early === 'fail') throw new Error('x');
      if (answers.early === 'hang') return new Promise(() => {}); return new Map((answers.early ?? []).map(c => [c.id, c])); } } });
  return { calls, contexts, read: loaded.readCurrentValues, paid: loaded.readPaidTimes };
}
const payable = (id, party, amount, log, { partner = null, expenseParty = party, paid = [] } = {}) => ({ id, party_id: party, original_amount: amount, expense: { party_id: expenseParty, log: log === null ? null : String(log), partner },
  allocations: paid.map(([allocated_amount, status]) => ({ allocated_amount, payment: { status } })) });
const links = [{ business_partner_id: 30, ledger_party_id: 3 }, { business_partner_id: 100, ledger_party_id: 10 }];

test('supplier: purchases received 24 hours ago with an amount left, for all suppliers of the page in three reads', async () => {
  const s = setup({ business_partner_ledger_parties: links,
    ledger_payables: [payable(1, 3, 1000000, 11), payable(2, 3, '1000000.5', 12, { partner: '30' }), payable(3, 3, 900000, 13, { paid: [[100000, 'confirmed'], [500000, 'reversed']] }), payable(4, 3, 152999.5, 14),
      payable(5, 3, 230000, 15), // younger than 24 hours
      payable(6, 3, 50000, 16, { paid: [[50000, 'confirmed']] }), payable(7, 3, 9, 17, { partner: '31' }), payable(8, 3, 9, 18, { expenseParty: 4 }), payable(9, 3, 9, null), payable(10, 10, 800000, 20)],
    inventory_logs: query => { assert.equal(query.get('reason'), 'eq.purchase'); assert.equal(query.get('correction_of_inventory_log_id'), 'is.null');
      const cutoff = Date.parse(query.get('created_at').replace('lte.', '')); assert.ok(Math.abs(Date.now() - 86_400_000 - cutoff) < 5000);
      return query.get('id').slice(4, -1).split(',').map(Number).filter(id => id !== 15).map(id => ({ id, item_name: id === 20 ? ' ' : `KO ${id}`, item_name_vi: id === 20 ? ' Đũa ' : null })); } });
  const values = await s.read([supplier(1, 3), supplier(2, 10), supplier(3, 99), supplier(4, 3, { status: 'resolved' }), { id: 5, typeCode: 'x.y', status: 'open' }]);
  assert.deepEqual([...values], [[1, { kind: 'supplier_payment', count: 4, amount: 2953000 }], [2, { kind: 'supplier_payment', count: 1, amount: 800000, item: { ko: '', vi: 'Đũa' } }], [3, { kind: 'supplier_payment', count: 0, amount: 0 }]]);
  assert.deepEqual(s.calls.map(c => c.table).sort(), ['business_partner_ledger_parties', 'inventory_logs', 'ledger_payables']);
  assert.equal(s.calls.find(c => c.table === 'inventory_logs').query.get('select'), 'id,item_name,item_name_vi', 'the names come with the same read');
  const { query } = s.calls.find(c => c.table === 'ledger_payables');
  assert.deepEqual(['party_id', 'status', 'expense.status', 'expense.source_snapshot->>paymentVerification', 'expense.source_type'].map(k => query.get(k)),
    ['in.(3,10,99)', 'in.(unpaid,partially_paid)', 'eq.confirmed', 'eq.pending', 'in.(inventory_purchase_candidate,inventory_purchase_log,inventory_purchase_rebook)']);
});

test('stock and early leave: one read each; only open events of the page are read', async () => {
  const s = setup({ inventory: [{ id: 21, quantity: 40, low_stock_threshold: 40, unit: 'Chai' }, { id: 22, quantity: null, low_stock_threshold: '1.5', unit: null }, { id: 23, quantity: 3, low_stock_threshold: null, unit: 'Keg' }],
    early: [{ id: 3343, effectiveEarlyLeaveMinutes: 240 }] });
  const values = await s.read([stock(1, 21), stock(2, 22), stock(3, 23), stock(4, 24), stock(5, 25, { status: 'resolved' }), early(70, 3343), early(71, 9, { bodyKo: 'QA · 2026-12-28 · 30분\nx' })]);
  assert.deepEqual(Object.fromEntries(values), { 1: { kind: 'low_stock', quantity: 40, threshold: 40, unit: 'Chai' }, 2: { kind: 'low_stock', quantity: 0, threshold: 1.5, unit: '' }, 3: null, 4: null,
    70: { kind: 'early_leave', minutes: 240 }, 71: null });
  assert.deepEqual(s.calls.map(c => [c.table, c.query.get('id')]), [['inventory', 'in.(21,22,23,24)']]);
  assert.deepEqual(s.contexts, [['2026-12-28', '2026-12-30']]);
  assert.equal((await setup({}).read([stock(5, 25, { status: 'resolved' })])).size, 0);
  assert.equal((await setup({}).read(null)).size, 0);
});

test('a failed, cut or slow read is "not known" for its own type only, within two seconds', async () => {
  const all = [supplier(1, 3), stock(2, 21), early(3, 3343)];
  for (const answer of ['fail', Array.from({ length: 1000 }, (_, i) => payable(i, 3, 1, i + 1))]) {
    const s = setup({ business_partner_ledger_parties: links, ledger_payables: answer, inventory: [{ id: 21, quantity: 1, low_stock_threshold: 2, unit: 'Keg' }], early: 'fail' });
    const values = await s.read(all);
    assert.deepEqual([values.get(1), values.get(2)?.quantity, values.get(3)], [null, 1, null]);
  }
  const started = Date.now();
  const values = await setup({ business_partner_ledger_parties: links, ledger_payables: 'hang', inventory: 'hang', early: 'hang' }).read(all);
  assert.deepEqual([...values.values()], [null, null, null]);
  assert.ok(Date.now() - started < 2600);
});

test('paid times: one read by id for the POS events of the page, open or resolved; anything doubtful is null', async () => {
  const pos = (id, receipt, extra) => item(id, 'inventory.pos_deduction_pending', 'pos_receipt', receipt, { bodyKo: '영업일 2026-12-30 · 영수증 R\nx', ...extra });
  const row = (id, extra) => ({ id, business_date: '2026-12-30', ref_date: '2026-12-30T14:30:04.377+00:00', payment_status: 3, ...extra });
  const s = setup({ pos_sales_receipts: [row(1), row(2, { payment_status: 4 }), row(3, { business_date: '2026-12-29' }), row(4, { ref_date: null })] });
  // A part leader gets this event from the DB without a receipt: nothing is looked up for it.
  const leader = pos(8, 1, { subjectType: null, subjectId: null, bodyKo: '월간매출에서 담당 파트의 재고차감 현황을 확인하세요.' });
  const paidAt = '2026-12-30T14:30:04.377+00:00';
  assert.deepEqual([...(await s.paid([pos(1, 1), pos(2, 2), pos(3, 3), pos(4, 4), pos(5, 5), pos(6, 1, { status: 'resolved' }), pos(7, 1, { bodyKo: '영업일 - · 영수증 R' }), leader, stock(9, 21)]))],
    [[1, paidAt], [2, null], [3, null], [4, null], [5, null], [6, paidAt], [7, null]]);
  assert.deepEqual(s.calls.map(c => [c.table, c.query.get('select'), c.query.get('id')]), [['pos_sales_receipts', 'id,business_date,ref_date,payment_status', 'in.(1,2,3,4,5)']]);
  for (const items of [[leader, stock(9, 21)], [], null]) { const none = setup({}); assert.equal((await none.paid(items)).size, 0); assert.equal(none.calls.length, 0); }
  assert.deepEqual([...(await setup({ pos_sales_receipts: 'fail' }).paid([pos(1, 1)]))], [[1, null]]);
  const started = Date.now();
  assert.deepEqual([...(await setup({ pos_sales_receipts: 'hang' }).paid([pos(1, 1)]))], [[1, null]]); assert.ok(Date.now() - started < 2600);
});

test('every type has one work, and only a supplier payment has a link of its own', () => {
  const known = Object.keys(types.NOTIFICATION_TYPE_AREAS).map(typeCode => types.notificationWork({ typeCode, domain: '-' }));
  assert.ok(known.every(work => types.NOTIFICATION_WORK_FILTERS.includes(work) && work !== 'all'));
  assert.deepEqual(['attendance', 'payroll', 'inventory', 'partner', 'ledger', 'bar', 'sales', 'pos', 'tables', 'reservations', 'system', 'later'].map(domain => types.notificationWork({ typeCode: 'new.type', domain })),
    ['attendance', 'payroll', 'inventory', 'partner', 'ledger', 'bar', 'store', 'store', 'store', 'store', 'settings', 'settings']);
  assert.equal(types.notificationHref({ ...supplier(1, 3), href: '/admin/ledger/payables' }), '/admin/ledger/entries?payableParty=3');
  assert.equal(types.notificationHref({ ...supplier(1, 3), subjectType: 'ledger_payable', href: '/admin/ledger/payables' }), '/admin/ledger/payables');
  assert.equal(types.notificationHref({ ...supplier(1, '3&x=1'), href: '/admin/ledger/payables' }), '/admin/ledger/payables');
  assert.equal(types.notificationHref({ ...stock(1, 21), href: '/inventory?itemId=21' }), '/inventory?itemId=21');
});

test('24-hour boundary, partial, paid and cancelled purchases, against the filters that are really sent', async t => {
  const now = Date.parse('2026-12-30T05:00:00Z'); t.mock.timers.enable({ apis: ['Date'], now });
  const received = { 11: now - 86_400_001, 12: now - 86_400_000, 13: now - 86_399_999, 14: now - 9e7, 15: now - 9e7, 16: now - 9e7 };
  const table = [[11, 'unpaid', 100], [12, 'unpaid', 200], [13, 'unpaid', 400], [14, 'partially_paid', 1000, [[250.5, 'confirmed']]], [15, 'paid', 5000, [[5000, 'confirmed']]], [16, 'cancelled', 7000]]
    .map(([log, status, amount, paid]) => ({ status, row: payable(log, 3, amount, log, { paid }) }));
  const s = setup({ business_partner_ledger_parties: links,
    ledger_payables: query => table.filter(({ status }) => query.get('status').slice(4, -1).split(',').includes(status)).map(({ row }) => row),
    inventory_logs: query => query.get('id').slice(4, -1).split(',').map(Number).filter(id => received[id] <= Date.parse(query.get('created_at').slice(4))).map(id => ({ id })) });
  assert.deepEqual([...(await s.read([supplier(1, 3)])).values()], [{ kind: 'supplier_payment', count: 3, amount: 1049.5 }], 'exactly 24 hours counts, a millisecond less does not');
});
