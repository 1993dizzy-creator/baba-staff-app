// BABA-TABLE-HOME-01-PARTIAL-FIX-02: cleaning and automatic return for merges proven at payment, the
// 15-minute window and canceled merged receipts. Real migration chain + real server module, synthetic data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { autoContext, observe } from './helpers/tables-auto-normal-fixture.mjs';
import { scope } from './helpers/tables-cleaning-fixture.mjs';
import { applyPaymentObservations } from '../lib/sales/table-auto-normal.ts';
import { buildTableOverview } from '../lib/sales/table-overview.ts';
import { babaTableCatalog } from '../lib/sales/baba-table-catalog.ts';
import { DISPLAY, PROOF, ORDINARY, OCCUPIED, ago, board2242, claim, expire, having, idOf, putOrder, putReceipt, run, seal } from './helpers/tables-display-evidence-fixture.mjs';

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

const live = async f => [await f.count('payment_observations') - await f.count('auto_invalidations'), await f.count('cleaning_events') - await f.count('invalidations')];
const keysOf = async f => { const c = await f.auto(); return ['8', 'BAR6'].map(n => c.keys[idOf(n)]?.receiptId ?? null); };

test('proof facts outside the epoch: a committed change ends old records for good, a rewrite inside one transaction does not', async () => {
  await run(FULL, async f => {
    const { db, day } = f;
    const start = async () => { await db.exec('delete from table_operations_private.auto_invalidations;delete from table_operations_private.invalidations;delete from table_operations_private.payment_observations;delete from table_operations_private.cleaning_events'); await mergedPair(f);
      await putReceipt(db, day, 210, 'seven', '7'); await putOrder(db, day, 'seven');
      await f.worker.observeVerifiedPayments(); await f.service.confirmTableCleaning(idOf('8'), 1, request(1, (await f.getDetail(idOf('8'))).cleaning.token));
      assert.deepEqual(await live(f), [3, 1]); };
    const changes = {
      'last table of the surviving order': ["last_table_name='7'", "last_table_name='BAR6'", 'six'],
      'quarantine of the member': ["closure_receipt_id=null,closure_merged_into_order_id=null,closure_evidence_hash=null,quarantined_at=clock_timestamp(),quarantine_reason='vanished_unconfirmed',status=1,status_class='open'",
        "closure_receipt_id=200,closure_merged_into_order_id='six',closure_evidence_hash=md5('x'),quarantined_at=null,quarantine_reason=null,status=4,status_class='paid_candidate'", 'eight'],
      'link of the surviving order': ["merge_target_order_id='other',merge_linked_at=clock_timestamp(),merge_target_table='7',status=1,status_class='open',table_name='BAR6',last_table_name=null,last_table_observed_at=null", "merge_target_order_id=null,merge_linked_at=null,merge_target_table=null,status=4,status_class='paid_candidate',table_name=null,last_table_name='BAR6',last_table_observed_at=order_date", 'six'],
      'evidence hash of the member': ["closure_evidence_hash=md5('x')", null, 'eight'],
    };
    for (const [label, [change, back, id]] of Object.entries(changes)) {
      const set = async sql => { if (sql) await db.exec(`update pos_open_orders_private.orders set ${sql} where order_id='${id}'`); if (sql !== change) await seal(db, 200); };
      await start(); await db.exec('begin'); await set(change); await set(back); await db.exec('commit');
      assert.deepEqual([await live(f), await keysOf(f)], [[3, 1], [200, 200]], label + ': same transaction');
      await set(change); assert.deepEqual([await live(f), await keysOf(f)], [[1, 0], [null, null]], label + ': committed'); // table 7 stays
      await set(back); assert.deepEqual([await live(f), await keysOf(f)], [[1, 0], [200, 200]], label + ': restored, old records stay void');
      const c = await f.auto(); assert.deepEqual([Object.keys(c.observations), c.cleanedTableIds], [[idOf('7')], []], label);
    }
    // A link into the paid order appears and disappears again.
    await start(); await putOrder(db, day, 'late', { table: '5', start: 40, status: 1, link: 'six' });
    assert.deepEqual([await live(f), await keysOf(f)], [[1, 0], [null, null]]);
    await db.exec("delete from pos_open_orders_private.orders where order_id='late'");
    assert.deepEqual([await live(f), await keysOf(f)], [[1, 0], [200, 200]]);
    // A later ordinary payment at 8 rests on the earlier merge as well.
    await start(); await putReceipt(db, day, 220, 'later', '8', { paidAgo: 5 }); await putOrder(db, day, 'later', { start: 15 });
    await f.worker.observeVerifiedPayments(); assert.deepEqual(await keysOf(f), [220, 200]);
    await db.exec("update pos_open_orders_private.orders set last_table_name='7' where order_id='six'");
    await db.exec("update pos_open_orders_private.orders set last_table_name='BAR6' where order_id='six'");
    assert.deepEqual(Object.keys((await f.auto()).observations), [idOf('7')]);
    // Three tables: a receipt of the member at 5 also reaches the later payment at 8.
    await start(); await db.exec(`update pos_sales_receipts set raw_json=raw_json||'{"TableName":"BAR6, 5, 8"}' where id=200`);
    await putOrder(db, day, 'five', { table: '5', start: 50, closedBy: 200, into: 'six' });
    await putReceipt(db, day, 220, 'later', '8', { paidAgo: 5 }); await putOrder(db, day, 'later', { start: 15 }); await f.worker.observeVerifiedPayments();
    const seen = async () => Object.keys((await f.auto()).observations).sort(), expected = ['8', 'BAR6', '5', '7'].map(idOf).sort();
    assert.deepEqual(await seen(), expected);
    await putReceipt(db, day, 230, 'five', '12'); assert.deepEqual(await keysOf(f), [null, null]); await db.exec('delete from pos_sales_receipts where id=230');
    assert.deepEqual([await keysOf(f), (await seen()).filter(id => ['8', 'BAR6', '5'].map(idOf).includes(id))], [[220, 200], []]);
    // Linked merge and ordinary payment: facts their own evidence does not use never end them.
    await clearDay(db); await db.exec('delete from table_operations_private.auto_invalidations;delete from table_operations_private.payment_observations');
    await putReceipt(db, day, 301, 'nine', 'BAR9, 2'); await putOrder(db, day, 'nine');
    await putOrder(db, day, 'two', { table: '2', start: 50, closedBy: 301, into: 'nine', link: 'nine' });
    await putReceipt(db, day, 210, 'seven', '7'); await putOrder(db, day, 'seven');
    await f.worker.observeVerifiedPayments();
    await db.exec("update pos_open_orders_private.orders set last_table_name='BAR9',last_table_observed_at=order_date where order_id in('nine','seven')");
    await db.exec("update pos_open_orders_private.orders set closure_confirmed_at=clock_timestamp() where order_id='two'");
    assert.deepEqual([await f.count('payment_observations'), await f.count('auto_invalidations')], [3, 0]);
    // ... but a receipt of the linked member itself is the same conflict.
    await putReceipt(db, day, 302, 'two', null); assert.deepEqual([await f.count('auto_invalidations'), (await f.auto()).keys[idOf('BAR9')]], [2, undefined]);
  });
});

test('a receipt of the merged order itself: locked at once under any table name, reopened only by the next collection', async () => {
  for (const table of ['7', null, '8']) await run(FULL, async f => {
    const { db, day } = f, b = await board2242(db, day), label = 'own receipt at ' + table;
    await f.worker.observeVerifiedPayments(); await f.service.confirmTableCleaning(idOf('8'), 1, request(1, (await f.getDetail(idOf('8'))).cleaning.token));
    const all = await f.count('payment_observations'); assert.deepEqual(await keysOf(f), [b.mergedReceipt, b.mergedReceipt]);
    // The receipt collector is ahead of the open-order collector.
    await putReceipt(db, day, 500, 'm-eight', table, { paidAgo: 1 }); await db.exec('update pos_sales_receipts set status_changed_at=clock_timestamp() where id=500');
    assert.deepEqual(await keysOf(f), [null, null], label); assert.equal((await f.getDetail(idOf('BAR6'))).cleaning.enabled, false);
    const states = await f.states(); assert.ok(!['8', 'BAR6'].some(n => states[n] === 'idle'), label + JSON.stringify(states));
    assert.equal(await f.count('invalidations'), 1); assert.ok(await f.count('auto_invalidations') >= 2);
    // Canceled again before any collection: still locked, then proven again by the real collector.
    await db.exec('update pos_sales_receipts set is_canceled=true,payment_status=4,status_changed_at=clock_timestamp() where id=500');
    assert.deepEqual(await keysOf(f), [null, null], label + ': canceled, not collected');
    await b.collect();
    const c = await f.auto();
    if (table === '8') assert.equal(c.keys[idOf('8')], undefined, 'a newer canceled bill at 8 keeps that table locked');
    else assert.equal(c.keys[idOf('8')]?.receiptId, b.mergedReceipt, label);
    assert.equal(c.keys[idOf('BAR6')]?.receiptId, b.mergedReceipt, label);
    assert.deepEqual([c.observations[idOf('8')], c.observations[idOf('BAR6')], c.cleanedTableIds.includes(idOf('8'))], [undefined, undefined, false], label);
    assert.ok(all >= 12);
  });
  // A bill of the merged order first seen as canceled never was active: no conflict, nothing invalidated.
  await run(FULL, async f => {
    const b = await board2242(f.db, f.day); await f.worker.observeVerifiedPayments();
    await putReceipt(f.db, f.day, 500, 'm-eight', '7', { paidAgo: 50, status: 4, canceled: true });
    const o = (await f.auto()).observations; assert.deepEqual([await keysOf(f), o[idOf('8')]?.receiptId, o[idOf('BAR6')]?.receiptId], [[b.mergedReceipt, b.mergedReceipt], b.mergedReceipt, b.mergedReceipt]);
  });
  // The own receipt stays: the collector drops the merge, nothing of the group is cleanable by it.
  await run(FULL, async f => {
    const b = await board2242(f.db, f.day); await putReceipt(f.db, f.day, 500, 'm-eight', '7', { paidAgo: 1 }); await b.tryCollect();
    assert.deepEqual(await keysOf(f), [null, null]);
  });
});

/** What the collector submits for the merged order after the cancellation. The existing commit rule
 * (commit_quarantine_v1, unchanged here) refuses to quarantine an order already closed by evidence. */
const release = async (f, b) => {
  assert.deepEqual(await b.tryCollect(), { status: 'failed', code: 'open_orders_vanished' }); assert.deepEqual(await keysOf(f), [null, null]);
  await f.db.exec("update pos_open_orders_private.orders set closure_receipt_id=null,closure_merged_into_order_id=null,closure_evidence_hash=null,closure_confirmed_at=null,quarantined_at=clock_timestamp(),quarantine_reason='vanished_unconfirmed' where order_id='m-eight'");
};
test('merged payment canceled, tables reused: the new payment is cleaned or returned after 15 minutes, old records stay void', async () => {
  await run(FULL, async f => {
    const { db, day } = f, b = await board2242(db, day);
    await f.worker.observeVerifiedPayments(); await f.service.confirmTableCleaning(idOf('8'), 1, request(1, (await f.getDetail(idOf('8'))).cleaning.token));
    await db.query('update pos_sales_receipts set is_canceled=true,payment_status=4,status_changed_at=clock_timestamp() where id=$1', [b.mergedReceipt]);
    const pick = async () => { const s = await f.states(); return [s['8'], s.BAR6, s['4'], s['7']]; };
    assert.deepEqual(await pick(), ['unknown', 'unknown', 'paid', 'paid']);
    await release(f, b); await b.collect(); assert.deepEqual(await pick(), ['unknown', 'unknown', 'paid', 'paid'], 'after the next collection');
    assert.deepEqual(await keysOf(f), [null, null]);
    const g8 = b.guest('g-eight', '8'), g6 = b.guest('g-six', 'BAR6'); await b.collect();
    let s = await pick(); assert.equal(s[1], 'occupied'); assert.ok(['occupied', 'unknown'].includes(s[0]), s[0]); assert.deepEqual(await keysOf(f), [null, null]);
    await b.pay(g8, 600); await b.pay(g6, 601); await b.collect(); await f.worker.observeVerifiedPayments();
    assert.deepEqual([await keysOf(f), await pick()], [[600, 601], ['paid', 'paid', 'paid', 'paid']]);
    const o = (await f.auto()).observations; assert.deepEqual([o[idOf('8')].receiptId, o[idOf('BAR6')].receiptId, o[idOf('8')].expired], [600, 601, false]);
    const detail = await f.getDetail(idOf('8')); assert.deepEqual([detail.cleaning.enabled, detail.cleaning.token.receiptId], [true, 600]);
    await f.service.confirmTableCleaning(idOf('8'), 1, request(2, detail.cleaning.token));
    assert.deepEqual((await pick()).slice(0, 2), ['idle', 'paid']);
    const age = seconds => db.query("update table_operations_private.payment_observations set first_verified_at=clock_timestamp()-make_interval(secs=>$1) where receipt_id=601", [seconds]);
    await age(890); assert.equal((await pick())[1], 'paid'); await age(900); assert.equal((await pick())[1], 'idle');
    await b.collect(); assert.deepEqual((await pick()).slice(0, 2), ['idle', 'idle']);
    assert.deepEqual([await f.count('cleaning_events'), await f.count('invalidations')], [2, 1]);
  });
});

test('merged payment canceled and reissued: locked without a new proof, a new timer with one', async () => {
  await run(FULL, async f => {
    const { db, day } = f, b = await board2242(db, day); await f.worker.observeVerifiedPayments();
    const old = (await f.auto()).observations[idOf('8')];
    await db.query('update pos_sales_receipts set is_canceled=true,payment_status=4,status_changed_at=clock_timestamp() where id=$1', [b.mergedReceipt]);
    await putReceipt(db, day, 700, 'm-six', 'BAR6, 8', { paidAgo: 1, amount: 200000, details: b.mergedDetails });
    assert.deepEqual(await keysOf(f), [null, null]);
    await release(f, b); await b.collect(); // the POS no longer lists the menu of the paid order: the existing proof rule refuses
    assert.deepEqual(await keysOf(f), [null, null]); const s = await f.states(); assert.deepEqual([s['8'], s.BAR6, s['7']], ['unknown', 'unknown', 'paid']);
    // The closure as the collector writes it once the reissued bill is proven.
    await db.exec("update pos_open_orders_private.orders set quarantined_at=null,quarantine_reason=null,closure_receipt_id=700,closure_merged_into_order_id='m-six',closure_evidence_hash=md5('x'),closure_confirmed_at=clock_timestamp() where order_id='m-eight'");
    assert.deepEqual(await keysOf(f), [null, null], 'closure without the matching evidence hash');
    await seal(db, 700); assert.deepEqual(await keysOf(f), [700, 700]);
    await f.worker.observeVerifiedPayments(); const now = (await f.auto()).observations;
    for (const n of ['8', 'BAR6']) { assert.equal(now[idOf(n)].receiptId, 700); assert.ok(Date.parse(now[idOf(n)].firstVerifiedAt) > Date.parse(old.firstVerifiedAt)); assert.equal(now[idOf(n)].expired, false); }
    assert.deepEqual((await f.states())['8'], 'paid');
  });
});

test('migration scope: evidence, one context, private helpers; no data change, grant or stored-time rewrite', async () => {
  const code = PROOF.replace(/--.*$/gm, '');
  // The four hooks keep their own insert into the invalidation tables; nothing else writes.
  const outsideHooks = code.replace(/create or replace function table_operations_private\.(?:auto_)?invalidate_(?:order|receipt)_v1[\s\S]*?end \$\$;/g, '');
  assert.doesNotMatch(outsideHooks.replace(/after insert or update on/g, ''), /\b(insert\s+into|delete\s+from|update\s+\w)|\btruncate\b|\bgrant\b|\balter\b|create (?:table|index|policy)/i);
  assert.deepEqual([...code.matchAll(/create (?:or replace )?function (\S+)\(/g)].map(m => m[1].split('.')[1]),
    ['merge_proof_receipt_v1', 'merge_receipt_conflict_v1', 'merged_event_void_v1', 'evidence_v1', 'merged_payment_display_v1', 'auto_context_v1',
      'invalidate_order_v1', 'auto_invalidate_order_v1', 'invalidate_receipt_v1', 'auto_invalidate_receipt_v1']);
  assert.deepEqual(code.match(/drop [^;]+;/g), ['drop function table_operations_private.merged_payment_display_v1(text,date);',
    'drop trigger tables_cleaning_order_invalidation on pos_open_orders_private.orders;', 'drop trigger tables_auto_order_invalidation on pos_open_orders_private.orders;']);
  assert.doesNotMatch(code, /30 minutes/);
  await run(FULL, async f => {
    // A day boundary is refused by the same guard as before.
    await assert.rejects(f.db.query('select public.tables_auto_context_v1($1,$2::date-1,$3)', [scope, f.day, f.activation]), e => e.code === 'PT409');
    assert.equal((await autoContext(f.db, f.day, f.activation)).enabled, true);
  });
});
