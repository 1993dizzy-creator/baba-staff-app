import assert from 'node:assert/strict';
import test from 'node:test';
import { tableHomeOrders, tableHomeReservations } from '../lib/sales/table-home-display.ts';

test('next confirmed reservations use table UUIDs and the current business day, including after midnight', () => {
  const day = '2026-12-22', tableId = 'verified-table-id';
  const row = (id, reservedAt, status = 'confirmed', tables = [{ tableId }], businessDate = day) => ({
    id, reservedAt, status, tables, partySize: id, businessDate,
  });
  const list = { today: day, permissions: { view: true }, truncated: false, tables: [{ id: tableId }], items: [
    row(8, '2026-12-23T02:30:00+07:00'),
    row(2, '2026-12-23T01:30:00+07:00'),
    row(3, '2026-12-23T01:10:00+07:00', 'cancelled'),
    row(4, '2026-12-23T01:15:00+07:00', 'pending'),
    row(5, '2026-12-23T01:20:00+07:00', 'confirmed', []),
    row(6, '2026-12-23T01:25:00+07:00', 'confirmed', [{ tableId: 'not-in-catalog' }]),
    row(7, '2026-12-22T23:30:00+07:00'),
    row(9, '2026-12-23T04:15:00+07:00', 'confirmed', [{ tableId }], '2026-12-23'),
  ] };
  const now = '2026-12-23T01:00:00+07:00';
  const result = tableHomeReservations(list, day, now);
  assert.deepEqual(result.byTable.get(tableId), { reservedAt: '2026-12-23T01:30:00+07:00', partySize: 2, count: 2 });
  assert.equal(result.review, 3);
  assert.equal(tableHomeReservations({ ...list, items: [] }, day, now).byTable.size, 0);
  assert.equal(tableHomeReservations(list, '2026-12-23', '2026-12-23T03:00:00+07:00'), null);
  assert.equal(tableHomeReservations({ ...list, truncated: true }, day, now), null);
  assert.equal(tableHomeReservations({ ...list, permissions: { view: false } }, day, now), null);
});

test('shared orders exclude unverified, quarantined, merged source and canceled lines without promoting options', () => {
  const line = (id, fields = {}) => ({ id, quantity: 2, option: false, canceled: false, ...fields });
  const order = (id, fields = {}) => ({ id, verifiedOpen: true, lines: [line(id)], ...fields });
  const kept = order('kept', { locations: ['BAR1', 'BAR2'], lines: [line('main'), line('option', { option: true }), line('void', { canceled: true }), line('zero', { quantity: 0 })] });
  const scene = { snapshotStatus: 'ok', catalogStatus: 'ok', tables: [
    { name: 'BAR1', state: 'occupied', orders: [kept, order('merged-source', { mergedInto: { orderId: 'kept' } }), order('quarantine', { quarantined: true })] },
    { name: 'BAR2', state: 'occupied', merge: { role: 'member' }, orders: [kept] },
    { name: 'BAR3', state: 'unknown', orders: [order('unknown')] },
  ], unlinked: [order('unverified', { verifiedOpen: false }), order('missing', { lines: null }),
    order('partial', { detailsNeedReview: true, tableName: 'Unconfirmed POS name' }), order('duplicate-line', { lines: [line('a'), line('a')] })] };
  const result = tableHomeOrders(scene);
  assert.equal(result.partial, true);
  assert.deepEqual(result.orders.map(({order, locations, lines, needsReview}) => [order.id, locations, lines.map(row => [row.id, row.option]), needsReview]),
    [['kept', ['BAR1', 'BAR2'], [['main', false], ['option', true]], true], ['missing', null, [], true], ['partial', null, [], true], ['duplicate-line', null, [], true]]);
  assert.deepEqual(tableHomeOrders({ ...scene, snapshotStatus: 'stale' }).orders, []);
  assert.deepEqual(tableHomeOrders({ ...scene, catalogStatus: 'unavailable' }).orders, []);
});

test('shared orders identify partial views without certifying uncertain or conflicting locations', () => {
  const order = { id: 'shared', verifiedOpen: true, locations: ['BAR1', 'BAR2'], lines: [{ id: 'meal', quantity: 1 }] };
  const bar1 = { name: 'BAR1', state: 'occupied', orders: [order] };
  const bar2 = { name: 'BAR2', state: 'unknown', orders: [order] };
  const overview = { snapshotStatus: 'ok', catalogStatus: 'ok', tables: [bar1, bar2], unlinked: [] };
  assert.equal(tableHomeOrders(overview).orders[0].locations, null);
  assert.equal(tableHomeOrders(overview).partial, true);
  const conflict = { ...bar2, state: 'occupied', orders: [{ ...order, locations: ['BAR2'] }] };
  assert.equal(tableHomeOrders({ ...overview, tables: [bar1, conflict] }).orders[0].locations, null);
  assert.deepEqual(tableHomeOrders({ ...overview, tables: [bar2] }), { orders: [], partial: true });
  assert.deepEqual(tableHomeOrders({ ...overview, tables: [] }), { orders: [], partial: false });
});
