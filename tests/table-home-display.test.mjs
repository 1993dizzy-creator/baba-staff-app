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
  const kept = order('kept', { lines: [line('main'), line('option', { option: true }), line('void', { canceled: true }), line('zero', { quantity: 0 })] });
  const scene = { snapshotStatus: 'ok', catalogStatus: 'ok', tables: [
    { state: 'occupied', orders: [kept, order('merged-source', { mergedInto: { orderId: 'kept' } }), order('quarantine', { quarantined: true })] },
    { state: 'occupied', merge: { role: 'member' }, orders: [kept] },
    { state: 'unknown', orders: [order('unknown')] },
  ], unlinked: [order('unverified', { verifiedOpen: false }), order('missing', { lines: null }),
    order('partial', { detailsNeedReview: true }), order('duplicate-line', { lines: [line('a'), line('a')] })] };
  assert.deepEqual(tableHomeOrders(scene).map(({order, lines, needsReview}) => [order.id, lines.map(row => [row.id, row.option]), needsReview]),
    [['kept', [['main', false], ['option', true]], true], ['missing', [], true], ['partial', [], true], ['duplicate-line', [], true]]);
  assert.deepEqual(tableHomeOrders({ ...scene, snapshotStatus: 'stale' }), []);
  assert.deepEqual(tableHomeOrders({ ...scene, catalogStatus: 'unavailable' }), []);
});
