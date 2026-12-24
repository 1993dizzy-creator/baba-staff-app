// BABA-TABLE-HOME-01-PARTIAL-FIX-02: cleaning and automatic return for merges proven at payment, the
// 15-minute window and canceled merged receipts. Real migration chain + real server module, synthetic data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { autoContext, observe } from './helpers/tables-auto-normal-fixture.mjs';
import { scope } from './helpers/tables-cleaning-fixture.mjs';
import { applyPaymentObservations } from '../lib/sales/table-auto-normal.ts';
import { buildTableOverview } from '../lib/sales/table-overview.ts';
import { babaTableCatalog } from '../lib/sales/baba-table-catalog.ts';
import { DISPLAY, PROOF, ORDINARY, OCCUPIED, ago, board2242, claim, expire, having, idOf, putOrder, putReceipt, run } from './helpers/tables-display-evidence-fixture.mjs';

const FULL = { after: [DISPLAY, PROOF] };
const request = (n, token) => ({ requestId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, ...token });
const clearDay = db => db.exec('delete from pos_open_orders_private.orders;delete from pos_sales_receipts');
async function mergedPair(f) {
  await clearDay(f.db);
  await putReceipt(f.db, f.day, 200, 'six', 'BAR6, 8');
  await putOrder(f.db, f.day, 'six'); await f.db.exec("update pos_open_orders_private.orders set last_table_name='BAR6',last_table_observed_at=order_date where order_id='six'");
  await putOrder(f.db, f.day, 'eight', { table: '8', start: 50, closedBy: 200, into: 'six' });
}

test('BAR6 + 8 from the real collector: paid, cleanable one by one, returned after 15 minutes', async () => {
  await run(FULL, async f => {
    const { collect } = await board2242(f.db, f.day);
    await f.worker.observeVerifiedPayments();
    assert.equal(await f.count('payment_observations'), 12); // the merged pair included, never BAR9/BAR11
    const first = async () => (await f.db.query('select table_id,first_verified_at from table_operations_private.payment_observations order by 1')).rows;
    const stored = await first();
    let states = await f.states();
    assert.deepEqual(having(states, 'paid'), [...ORDINARY, '8', 'BAR6'].sort());
    assert.deepEqual(having(states, 'unknown'), ['BAR11', 'BAR9']);
    for (const name of ['8', 'BAR6']) {
      const d = await f.getDetail(idOf(name));
      assert.deepEqual([d.cleaning.enabled, d.cleaning.reason, d.timer.enabled, d.merges[0].verified], [true, 'ready', true, true], name);
      assert.equal(Date.parse(d.timer.expiresAt) - Date.parse(d.timer.firstVerifiedAt), 15 * 60_000);
    }
    // Further collections and reads never restart the timer or repeat the save.
    await collect(); await f.worker.observeVerifiedPayments(); await collect(); await f.worker.observeVerifiedPayments();
    assert.deepEqual(await first(), stored);
    // Manual cleaning of 8 only; a resend is the same event.
    const token = (await f.getDetail(idOf('8'))).cleaning.token;
    const saved = await f.service.confirmTableCleaning(idOf('8'), 1, request(1, token));
    assert.equal((await f.service.confirmTableCleaning(idOf('8'), 1, request(1, token))).eventId, saved.eventId);
    assert.equal((await f.service.confirmTableCleaning(idOf('8'), 2, request(2, token))).eventId, saved.eventId);
    await collect(); await f.worker.observeVerifiedPayments(); // the cleaning also survives the next collection
    states = await f.states(); assert.deepEqual([states['8'], states.BAR6], ['idle', 'paid']);
    // During a collection both stay as shown, and BAR6 cannot be cleaned.
    const ready = (await f.getDetail(idOf('BAR6'))).cleaning.token, running = await claim(f.db, f.day);
    assert.deepEqual(await f.states(), states);
    const locked = await f.getDetail(idOf('BAR6'));
    assert.deepEqual([locked.cleaning.enabled, locked.cleaning.reason, locked.timer.enabled], [false, 'state_changed', true]);
    await assert.rejects(f.service.confirmTableCleaning(idOf('BAR6'), 1, request(3, ready)), /CLEANING_STALE/);
    await running.finish(); await collect();
    await expire(f, ['BAR6', '1'], 15);
    states = await f.states(); assert.deepEqual([states.BAR6, states['1'], states['8'], states['4']], ['idle', 'idle', 'idle', 'paid']);
    assert.deepEqual(having(states, 'unknown'), ['BAR11', 'BAR9']);
    assert.deepEqual(having(states, 'occupied'), [...OCCUPIED].sort());
    assert.equal(await f.count('cleaning_events'), 1); // the automatic return writes no cleaning
    assert.equal((await f.service.readCleaningState()).overview.summary.paidCumulative, 12); // sales count unchanged
  });
});

test('15 minutes: exact boundary in the app, database expiry, and the window of the old database', async () => {
  const now = new Date('2026-11-13T13:30:00Z');
  const at = (ageMs, minutes) => {
    const v = buildTableOverview({ businessDate: '2026-11-13', now, catalog: babaTableCatalog(), enabled: true, orders: [], receipts: [],
      sync: { businessDate: '2026-11-13', lastSuccessAt: now.toISOString(), lastAttemptAt: now.toISOString(), lastErrorCode: null } });
    const table = v.tables[0], start = now.getTime() - ageMs; table.state = 'paid';
    applyPaymentObservations(v, { [table.id]: { receiptId: 1, firstVerifiedAt: new Date(start).toISOString(), expiresAt: new Date(start + minutes * 60_000).toISOString(),
      expired: ageMs >= minutes * 60_000 } }, { [table.id]: { receiptId: 1 } });
    return [table.state, !!table.paymentObservation];
  };
  assert.deepEqual(at(899_000, 15), ['paid', true]); assert.deepEqual(at(899_999, 15), ['paid', true]);
  assert.deepEqual(at(900_000, 15), ['idle', true]); assert.deepEqual(at(1_500_000, 15), ['idle', true]);
  assert.deepEqual(at(1_500_000, 30), ['paid', true]); assert.deepEqual(at(1_800_000, 30), ['idle', true]);
  assert.deepEqual(at(1_500_000, 20), ['paid', false]); // an unknown window is never trusted
  // An observation saved under the old policy keeps its first time; only the reading changes.
  await run({ after: [DISPLAY] }, async f => {
    await f.worker.observeVerifiedPayments();
    const rows = async () => (await f.db.query('select * from table_operations_private.payment_observations')).rows;
    for (const [minutes, before, after] of [[14.8, 'paid', 'paid'], [15, 'paid', 'idle'], [29.8, 'paid', 'idle'], [30, 'idle', 'idle']]) {
      await expire(f, ['BAR4'], minutes); const stored = await rows();
      assert.equal((await f.states()).BAR4, before, 'before ' + minutes);
      await f.db.exec('begin'); await f.db.exec(PROOF.replace(/^begin;$/m, '').replace(/^commit;$/m, ''));
      assert.equal((await f.states()).BAR4, after, 'after ' + minutes);
      assert.deepEqual(await rows(), stored);
      await f.db.exec('rollback');
    }
  });
});

test('ordinary payments and linked merges: keys, epochs and stored events survive the migration unchanged', async () => {
  await run({ after: [DISPLAY] }, async f => {
    await f.worker.observeVerifiedPayments();
    await f.service.confirmTableCleaning(f.tableId, 1, request(1, (await f.getDetail()).cleaning.token));
    await putReceipt(f.db, f.day, 300, 'five', '5'); await putOrder(f.db, f.day, 'five');
    await putReceipt(f.db, f.day, 301, 'nine', 'BAR9, 2'); await putOrder(f.db, f.day, 'nine');
    await putOrder(f.db, f.day, 'two', { table: '2', start: 50, closedBy: 301, into: 'nine', link: 'nine' });
    // Ordinary payment after a quarantined order and a table with an open order.
    await putReceipt(f.db, f.day, 302, 'three', '3'); await putOrder(f.db, f.day, 'three-new', { table: '3', start: 2, status: 1 });
    const before = await f.auto(), states = await f.states();
    assert.ok(['BAR4', '5', 'BAR9', '2'].every(n => before.keys[idOf(n)]) && !before.keys[idOf('3')]);
    await f.db.exec(PROOF);
    const after = await f.auto();
    assert.deepEqual([after.keys, after.cleanedTableIds, after.reviewTableIds], [before.keys, before.cleanedTableIds, before.reviewTableIds]);
    assert.equal(after.observations[f.tableId].firstVerifiedAt, before.observations[f.tableId].firstVerifiedAt);
    assert.deepEqual(await f.states(), states);
    await assert.rejects(f.db.exec(PROOF), /source_mismatch/); await f.db.exec('rollback');
  });
  // The order of the two migrations is enforced.
  await run({ after: [] }, async f => { await assert.rejects(f.db.exec(PROOF), /source_mismatch/); await f.db.exec('rollback'); });
});

test('execution keys of a proven merge: every missing or conflicting proof keeps the lock', async () => {
  await run(FULL, async f => {
    const { db, day } = f, set = (id, sql) => db.exec(`update pos_open_orders_private.orders set ${sql} where order_id='${id}'`);
    const scenario = async (label, change, expected, states = {}) => {
      await mergedPair(f); await change();
      const c = await f.auto();
      assert.deepEqual(Object.fromEntries(['8', 'BAR6'].map(n => [n, c.keys[idOf(n)]?.receiptId ?? null])), expected, label);
      const shown = await f.states(); for (const [n, s] of Object.entries(states)) assert.equal(shown[n], s, `${label}: ${n}`);
      for (const n of ['8', 'BAR6']) if (!expected[n]) assert.equal((await f.getDetail(idOf(n))).cleaning.enabled, false, label);
    };
    const none = { 8: null, BAR6: null }, all = { 8: 200, BAR6: 200 }, both = s => ({ 8: s, BAR6: s });
    await scenario('proven', async () => {}, all, both('paid'));
    await scenario('composite name only, no closure', () => db.exec("delete from pos_open_orders_private.orders where order_id='eight'"), none);
    await scenario('surviving order missing', () => db.exec("delete from pos_open_orders_private.orders where order_id='six'"), none);
    await scenario('surviving order last seen elsewhere', () => set('six', "last_table_name='7'"), none);
    await scenario('surviving order canceled', () => set('six', "status=5,status_class='canceled',last_table_name=null,last_table_observed_at=null"), none);
    await scenario('member table not named by the receipt', () => set('eight', "table_name='7'"), none);
    await scenario('receipt names only one table (#8885)', () => db.exec(`update pos_sales_receipts set raw_json=raw_json||'{"TableName":"BAR6"}'`), none);
    await scenario('unexplained table', () => db.exec(`update pos_sales_receipts set raw_json=raw_json||'{"TableName":"BAR6, 7, 8"}'`), none);
    await scenario('unknown table', () => db.exec(`update pos_sales_receipts set raw_json=raw_json||'{"TableName":"X1, 8"}'`), none);
    await scenario('pending link into the same order', () => putOrder(db, day, 'pending', { table: '7', start: 40, status: 1, link: 'six' }), none);
    await scenario('member started after the payment', () => set('eight', "order_date=clock_timestamp()-interval '1 minute'"), none);
    await scenario('second active bill', () => putReceipt(db, day, 201, 'six', 'BAR6', { status: 1 }), none, both('unknown'));
    await scenario('two paid bills', () => putReceipt(db, day, 201, 'six', 'BAR6, 8'), none, both('unknown'));
    await scenario('unpaid bill at 8', () => putReceipt(db, day, 201, 'other', '8', { status: 1 }), { 8: null, BAR6: 200 }, { 8: 'unknown', BAR6: 'paid' });
    await scenario('new guest at 8', () => putOrder(db, day, 'new', { table: '8', start: 5, status: 1 }), { 8: null, BAR6: 200 }, { BAR6: 'paid' });
    await scenario('new composite order over 8', () => putOrder(db, day, 'new', { table: '7, 8', start: 5, status: 1 }), { 8: null, BAR6: 200 });
    await scenario('vanished order at BAR6', () => putOrder(db, day, 'gone', { table: 'BAR6', start: 40, status: 1, quarantined: true }), { 8: 200, BAR6: null }, { BAR6: 'unknown', 8: 'paid' });
    await scenario('vanished order at another table', () => putOrder(db, day, 'gone', { table: 'BAR11', start: 40, status: 1, quarantined: true }), all, { ...both('paid'), BAR11: 'unknown' });
    await scenario('newer canceled bill at 8', () => putReceipt(db, day, 201, 'other', '8', { paidAgo: 5, status: 4, canceled: true }), { 8: null, BAR6: 200 }, { 8: 'unknown', BAR6: 'paid' });
    await scenario('newer unproven composite payment', () => putReceipt(db, day, 201, 'other', '7, 8', { paidAgo: 5 }), { 8: null, BAR6: 200 });
    await scenario('later ordinary payment at 8', async () => { await putReceipt(db, day, 201, 'later', '8', { paidAgo: 5 }); await putOrder(db, day, 'later', { start: 15 }); },
      { 8: 201, BAR6: 200 }, both('paid'));
    await scenario('previous business day', () => db.exec('update pos_sales_receipts set business_date=business_date-1'), none);
    // Merged tables without proof cannot be submitted either, whatever the caller claims.
    const c = await f.auto();
    await assert.rejects(observe(db, day, f.activation, { ...c, keys: { [idOf('8')]: { receiptId: 200, autoKey: 'f'.repeat(32) } } }, [idOf('8')]), e => e.code === 'PT409');
  });
});

test('canceled and reissued merged receipt: old proof is void, only its own tables become unknown', async () => {
  await run(FULL, async f => {
    const { db, day } = f; await mergedPair(f);
    await putReceipt(db, day, 199, 'old', 'BAR6', { paidAgo: 55 }); // an older payment that must not come back
    await putReceipt(db, day, 210, 'seven', '7');
    await f.worker.observeVerifiedPayments();
    await f.service.confirmTableCleaning(idOf('8'), 1, request(1, (await f.getDetail(idOf('8'))).cleaning.token));
    await expire(f, ['BAR6'], 20);
    assert.deepEqual(having(await f.states(), 'paid'), ['7']); // 8 cleaned, BAR6 returned
    await db.exec('update pos_sales_receipts set is_canceled=true,payment_status=4 where id=200');
    let states = await f.states();
    assert.deepEqual([having(states, 'unknown'), having(states, 'paid')], [['8', 'BAR6'], ['7']]);
    assert.deepEqual([await f.count('invalidations'), await f.count('auto_invalidations')], [1, 2]);
    // Undoing the cancellation does not revive the old cleaning or timer.
    await db.exec('update pos_sales_receipts set is_canceled=false,payment_status=3 where id=200');
    states = await f.states(); assert.deepEqual([states['8'], states.BAR6], ['paid', 'paid']);
    assert.equal((await f.auto()).observations[idOf('BAR6')], undefined);
    // Reissued as another receipt: not proven for the group until the collector closes it again.
    await db.exec('update pos_sales_receipts set is_canceled=true,payment_status=4 where id=200');
    await putReceipt(db, day, 201, 'six', 'BAR6, 8', { paidAgo: 5 });
    states = await f.states(); assert.deepEqual([states['8'], states.BAR6, states['7']], ['unknown', 'unknown', 'paid']);
    assert.deepEqual([(await f.auto()).keys[idOf('8')], (await f.auto()).keys[idOf('BAR6')]], [undefined, undefined]);
    // Later facts decide again: a new guest, then that guest's own payment.
    await putOrder(db, day, 'guest', { table: 'BAR6', start: 2, status: 1 });
    assert.notEqual((await f.states()).BAR6, 'paid');
  });
  // Base policy alone (also without the automatic feature): the group is unknown, a later payment wins.
  const now = new Date(), day = new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);
  const order = (orderId, extra) => ({ orderId, orderNo: orderId, status: 4, statusClass: 'paid_candidate', orderDate: ago(60), businessDate: day, tableName: null, totalAmount: 1, lines: [], raw: {}, ...extra });
  const view = (members, receipts) => Object.fromEntries(buildTableOverview({ businessDate: day, now, catalog: babaTableCatalog(), enabled: true,
    sync: { businessDate: day, lastSuccessAt: now.toISOString(), lastAttemptAt: now.toISOString(), lastErrorCode: null },
    orders: [order('six', { lastTableName: 'BAR6, 8', lastTableObservedAt: ago(30) }), ...members], receipts: receipts.map(r => ({ businessDate: day, isCanceled: false, paymentStatus: 3, ...r })) })
    .tables.map(t => [t.name, t.state]));
  const canceled = { receiptId: 1, orderId: 'six', tableName: 'BAR6, 8', isCanceled: true, paymentStatus: 4, paidAt: ago(20) };
  const pending = order('eight', { status: 1, statusClass: 'open', tableName: '8', mergeTargetOrderId: 'six', mergeTargetTable: 'BAR6, 8', mergeLinkedAt: ago(40) });
  assert.deepEqual(having(view([pending], [canceled]), 'unknown'), ['8', 'BAR6']); // link released to pending by the collector
  assert.deepEqual(having(view([pending], [canceled, { receiptId: 2, orderId: 'x', tableName: 'BAR6', paidAt: ago(40) }]), 'unknown'), ['8', 'BAR6']);
  assert.deepEqual(having(view([pending], [canceled, { receiptId: 2, orderId: 'x', tableName: 'BAR6', paidAt: ago(5) }]), 'unknown'), ['8']);
  assert.deepEqual(having(view([], [canceled]), 'unknown'), []); // ordinary canceled payment: existing policy
});

test('migration scope: evidence, one context, private helpers; no data change, grant or stored-time rewrite', async () => {
  const code = PROOF.replace(/--.*$/gm, '');
  // The two hooks keep their own insert into the invalidation tables; nothing else writes.
  const outsideHooks = code.replace(/create or replace function table_operations_private\.(?:auto_)?invalidate_order_v1[\s\S]*?end \$\$;/g, '');
  assert.doesNotMatch(outsideHooks.replace(/after insert or update on/g, ''), /\b(insert\s+into|delete\s+from|update\s+\w)|\btruncate\b|\bgrant\b|\balter\b|create (?:table|index|policy)/i);
  assert.deepEqual([...code.matchAll(/create (?:or replace )?function (\S+)\(/g)].map(m => m[1].split('.')[1]),
    ['merge_proof_receipt_v1', 'evidence_v1', 'merged_payment_display_v1', 'auto_context_v1', 'invalidate_order_v1', 'auto_invalidate_order_v1']);
  assert.deepEqual(code.match(/drop [^;]+;/g), ['drop function table_operations_private.merged_payment_display_v1(text,date);',
    'drop trigger tables_cleaning_order_invalidation on pos_open_orders_private.orders;', 'drop trigger tables_auto_order_invalidation on pos_open_orders_private.orders;']);
  assert.doesNotMatch(code, /30 minutes/);
  await run(FULL, async f => {
    // A day boundary is refused by the same guard as before.
    await assert.rejects(f.db.query('select public.tables_auto_context_v1($1,$2::date-1,$3)', [scope, f.day, f.activation]), e => e.code === 'PT409');
    assert.equal((await autoContext(f.db, f.day, f.activation)).enabled, true);
  });
});
