// BABA-TABLE-HOME-01-PARTIAL-FIX: what the board shows is separate from permission to clean/return.
// Real migration chain on PGlite + the real server module (table-cleaning-server.ts). Synthetic data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleaningServiceFixture } from './helpers/tables-cleaning-service-fixture.mjs';
import { loadTs } from './helpers/sales-auth-harness.mjs';
import { scope, context, confirm } from './helpers/tables-cleaning-fixture.mjs';
import { autoContext, observe } from './helpers/tables-auto-normal-fixture.mjs';
import * as autoNormal from '../lib/sales/table-auto-normal.ts';
import { CHAIN, DISPLAY, ORDINARY, EXPIRED, OCCUPIED, board2242, claim, idOf, nameOf, putOrder, putReceipt } from './helpers/tables-display-evidence-fixture.mjs';

const ENV = ['BABA_TABLE_CLEANING_ENABLED', 'POS_OPEN_ORDERS_READ_ENABLED', 'BABA_TABLE_AUTO_NORMAL_ENABLED', 'BABA_TABLE_AUTO_NORMAL_ACTIVATION'];
async function run(options, body) {
  const saved = ENV.map(n => process.env[n]), f = await cleaningServiceFixture({ auto: true, chain: CHAIN, after: [DISPLAY], ...options });
  ENV.slice(0, 3).forEach(n => { process.env[n] = 'true'; }); process.env[ENV[3]] = f.activation;
  f.calls = []; const original = f.adapter.rpc; f.adapter.rpc = (name, args) => { f.calls.push(name); return original(name, args); };
  f.worker = loadTs('lib/sales/table-payment-observer-server.ts', { 'server-only': {}, '@/lib/supabase/server': { supabaseServer: f.adapter },
    './table-auto-normal': autoNormal, './table-cleaning-server': f.service });
  f.states = async () => Object.fromEntries((await f.service.readCleaningState()).overview.tables.map(t => [t.name, t.state]));
  f.auto = () => autoContext(f.db, f.day, f.activation);
  f.count = async table => (await f.db.query(`select count(*)::int n from table_operations_private.${table}`)).rows[0].n;
  try { await body(f); } finally { await f.db.close(); ENV.forEach((n, i) => saved[i] === undefined ? delete process.env[n] : process.env[n] = saved[i]); }
}
const having = (states, state) => Object.keys(states).filter(n => states[n] === state).sort();
const expire = (f, names) => f.db.query(`update table_operations_private.payment_observations set first_verified_at=clock_timestamp()-interval '40 minutes' where table_id=any($1::uuid[])`, [names.map(idOf)]);
/** Fields of the previous contract, without the read time. */
const executionPart = context => { const rest = { ...context }; delete rest.serverNow; delete rest.display; return rest; };

test('22:42 board: identical before, during and after a collection; permission stays closed during it', async () => {
  await run({}, async f => {
    const { collect } = await board2242(f.db, f.day);
    await f.worker.observeVerifiedPayments();
    assert.equal(await f.count('payment_observations'), 10); // never BAR6/8/BAR9/BAR11
    await expire(f, EXPIRED);
    const before = await f.states();
    assert.deepEqual(having(before, 'paid'), [...ORDINARY.filter(n => !EXPIRED.includes(n)), '8', 'BAR6'].sort());
    assert.deepEqual(having(before, 'unknown'), ['BAR11', 'BAR9']);
    assert.deepEqual(having(before, 'occupied'), [...OCCUPIED].sort());
    const cumulative = async () => (await f.service.readCleaningState()).overview.summary.paidCumulative, sales = await cumulative();
    assert.equal(sales, 12);
    const idleContext = await f.auto(), manual = await context(f.db, f.day);
    assert.deepEqual([idleContext.display.collecting, idleContext.keys[idOf('8')], idleContext.keys[idOf('BAR6')]], [false, undefined, undefined]);

    const running = await claim(f.db, f.day);
    assert.equal(await cumulative(), sales); // one receipt of two tables is still counted once
    f.calls.length = 0;
    assert.deepEqual(await f.states(), before);
    assert.deepEqual(f.calls, ['tables_auto_context_v1']); // still one database round trip
    const during = await f.auto();
    assert.deepEqual([during.keys, during.cleanedTableIds, during.observations], [{}, [], {}]);
    assert.equal(during.display.collecting, true);
    assert.deepEqual({ ...during.display, collecting: false }, idleContext.display);
    assert.doesNotMatch(JSON.stringify(during.display), /evidenceKey|autoKey|orderEpoch/);
    // No button, no token, no saved observation, and the database refuses keys read earlier.
    const detail = await f.getDetail(idOf('1'));
    assert.deepEqual([detail.table.state, detail.cleaning.enabled, detail.cleaning.token], ['paid', false, undefined]);
    f.calls.length = 0; await f.worker.observeVerifiedPayments();
    assert.deepEqual(f.calls, ['tables_auto_context_v1']);
    await assert.rejects(observe(f.db, f.day, f.activation, { ...during, keys: idleContext.keys }, [idOf('1')]), e => e.code === 'PT409');
    const key = manual.keys[idOf('1')];
    await assert.rejects(f.db.query('select public.tables_cleaning_confirm_v1($1,$2,$3,1,gen_random_uuid(),$4,$5,$6::jsonb,$7::jsonb)',
      [scope, f.day, idOf('1'), key.receiptId, key.evidenceKey, JSON.stringify(during.snapshot), JSON.stringify(during.receipts)]), e => e.code === 'PT409');
    await assert.rejects(f.service.confirmTableCleaning(idOf('1'), 1, { requestId: '00000000-0000-4000-8000-000000000009', businessDate: f.day, ...key }), /CLEANING_STALE/);
    assert.deepEqual([await f.count('cleaning_events'), await f.count('payment_observations')], [0, 10]);

    await running.finish(); await collect();
    assert.deepEqual(await f.states(), before);
    // A merged payment without a prior link: paid, but locked for both actions.
    for (const name of ['8', 'BAR6']) {
      const d = await f.getDetail(idOf(name));
      assert.deepEqual([d.table.state, d.cleaning.enabled, d.cleaning.reason, d.timer.enabled], ['paid', false, 'merge_review', false], name);
    }
    assert.equal((await f.getDetail(idOf('1'))).cleaning.enabled, true);
  });
});

test('old database / old app: the execution fields are byte-identical, the new app falls back', async () => {
  await run({ after: [] }, async f => {
    await board2242(f.db, f.day);
    await f.worker.observeVerifiedPayments(); await expire(f, EXPIRED);
    const old = { idle: executionPart(await f.auto()), manual: await context(f.db, f.day) };
    // New app on the old database: the previous board, no failure.
    assert.deepEqual(having(await f.states(), 'unknown'), ['8', 'BAR11', 'BAR6', 'BAR9']);
    const running = await claim(f.db, f.day);
    old.during = executionPart(await f.auto()); old.manualDuring = await context(f.db, f.day);
    assert.equal(having(await f.states(), 'unknown').length, 14);
    await f.db.exec(DISPLAY); // applied while the app runs
    assert.deepEqual(executionPart(await f.auto()), old.during);
    assert.deepEqual(executionPart(await context(f.db, f.day)), old.manualDuring);
    assert.deepEqual(having(await f.states(), 'unknown'), ['BAR11', 'BAR9']);
    // finish() changes only the run row, not the snapshot
    await running.finish();
    const idle = executionPart(await f.auto());
    old.idle.snapshot = idle.snapshot; old.manual.snapshot = idle.snapshot; // lastAttemptAt moved with the claim
    assert.deepEqual(idle, old.idle);
    assert.deepEqual(executionPart(await context(f.db, f.day)), old.manual);
    await assert.rejects(f.db.exec(DISPLAY), /source_mismatch/); await f.db.exec('rollback');
  });
});

test('manual cleaning survives a collection, also with the automatic feature off', async () => {
  await run({}, async f => {
    const id = f.tableId, detail = await f.getDetail();
    await f.service.confirmTableCleaning(id, 1, { requestId: '00000000-0000-4000-8000-000000000001', ...detail.cleaning.token });
    await claim(f.db, f.day);
    assert.equal((await f.states()).BAR4, 'idle');
    process.env.BABA_TABLE_AUTO_NORMAL_ENABLED = 'false';
    assert.equal((await f.states()).BAR4, 'idle');
    await assert.rejects(confirm(f.db, f.day, { ...await context(f.db, f.day), keys: { [id]: detail.cleaning.token } }, { requestId: '00000000-0000-4000-8000-000000000002' }), e => e.code === 'PT409');
    process.env.BABA_TABLE_AUTO_NORMAL_ENABLED = 'true';
    // The amount of the receipt changes during the collection: the cleaning no longer covers it.
    await f.db.exec('update pos_sales_receipts set final_amount=120000 where id=100');
    assert.equal((await f.states()).BAR4, 'paid');
    assert.equal(await f.count('cleaning_events'), 1);
  });
});

test('facts that change during a collection are judged again at once', async () => {
  await run({}, async f => {
    await f.worker.observeVerifiedPayments(); await expire(f, ['BAR4']);
    await claim(f.db, f.day);
    assert.equal((await f.states()).BAR4, 'idle');
    const cases = [
      ["update pos_sales_receipts set is_canceled=true,payment_status=4 where id=100", 'unknown'], // canceled after it was observed
      ["insert into pos_sales_receipts(id,source,branch_id,business_date,payment_status,is_canceled,total_amount,final_amount,ref_date,ref_no,raw_json) select 101,source,branch_id,business_date,3,false,90000,90000,clock_timestamp(),'101',raw_json from pos_sales_receipts where id=100", 'paid'], // reissued: a new payment, not the old timer
      ["update pos_sales_receipts set payment_status=1 where id=101", 'unknown'],
      ["update pos_sales_receipts set payment_status=3 where id=101", 'paid'],
    ];
    for (const [statement, expected] of cases) { await f.db.exec(statement); assert.equal((await f.states()).BAR4, expected, statement); }
    await putOrder(f.db, f.day, 'next-guest', { table: 'BAR4', start: 0, status: 1 });
    assert.notEqual((await f.states()).BAR4, 'paid');
    assert.equal((await f.auto()).display.receipts[f.tableId], undefined);
  });
});

test('collecting = a live lease in the database; failures, delay and another day show nothing', async () => {
  await run({}, async f => {
    const sync = set => f.db.exec('update pos_open_orders_private.sync_state set ' + set);
    // A later attempt time alone is not a running collection.
    await sync("last_attempt_at=last_success_at+interval '1 second'");
    let c = await f.auto(); assert.equal(c.display.collecting, false); assert.ok(c.keys[f.tableId]);
    const running = await claim(f.db, f.day);
    assert.equal((await f.auto()).display.collecting, true);
    await f.db.exec("update pos_open_orders_private.runs set lease_until=clock_timestamp()-interval '1 second' where status='collecting'");
    c = await f.auto(); assert.equal(c.display.collecting, false); assert.ok(c.keys[f.tableId]); // expired lease
    await f.db.exec("update pos_open_orders_private.runs set lease_until=clock_timestamp()+interval '1 minute' where status='collecting'");
    for (const set of ["last_error_code='provider_timeout'", "last_success_at=clock_timestamp()-interval '11 minutes'", "last_success_at=clock_timestamp()+interval '1 minute'",
      'business_date=business_date-1']) {
      await sync(set); c = await f.auto();
      assert.deepEqual([c.keys, c.display.receipts, c.display.observations, c.display.cleanedTableIds], [{}, {}, {}, []], set);
      // Another day's snapshot is refused as a whole; the others make the whole board unknown.
      if (set.startsWith('business_date')) await assert.rejects(f.states(), /CLEANING_UNAVAILABLE/);
      else assert.deepEqual(new Set(Object.values(await f.states())), new Set(['unknown']), set);
      await f.db.query('update pos_open_orders_private.sync_state set last_error_code=null,last_success_at=clock_timestamp(),business_date=$1', [f.day]);
    }
    await running.finish();
    // 03:00 boundary: the previous business day is refused, not displayed.
    await assert.rejects(f.db.query('select public.tables_auto_context_v1($1,$2::date-1,$3)', [scope, f.day, f.activation]), e => e.code === 'PT409');
    await assert.rejects(f.db.query('select public.tables_cleaning_context_v1($1,$2::date-1)', [scope, f.day]), e => e.code === 'PT409');
  });
});

test('merged payment display: proven only, every existing refusal kept, never a key', async () => {
  await run({}, async f => {
    const { db, day } = f;
    const shown = async () => { const c = await f.auto();
      for (const [id, r] of Object.entries(c.display.receipts)) if (r.merged) assert.equal(c.keys[id], undefined);
      return Object.fromEntries(Object.entries(c.display.receipts).filter(([, r]) => r.merged).map(([id, r]) => [nameOf(id), r.receiptId])); };
    const merged = { 8: 200, BAR6: 200 };
    const scenario = async (label, change, expected, states = {}) => {
      await db.exec('delete from pos_open_orders_private.orders;delete from pos_sales_receipts');
      await putReceipt(db, day, 200, 'six', 'BAR6, 8');
      await putOrder(db, day, 'six', {}); await putOrder(db, day, 'eight', { table: '8', start: 50, closedBy: 200, into: 'six' });
      await change();
      assert.deepEqual(await shown(), expected, label);
      const now = await f.states(); for (const [name, state] of Object.entries(states)) assert.equal(now[name], state, label + ' ' + name);
    };
    const both = state => ({ 8: state, BAR6: state });
    await scenario('proven', async () => {}, merged, both('paid'));
    await scenario('receipt canceled', () => db.exec('update pos_sales_receipts set is_canceled=true,payment_status=4'), {},
      { 8: 'unknown', BAR6: 'idle' }); // the base policy (unchanged) treats the canceled target itself as revoked
    await scenario('second active bill of the order', () => putReceipt(db, day, 201, 'six', 'BAR6', { status: 1 }), {}, both('unknown'));
    await scenario('unpaid bill at one table', () => putReceipt(db, day, 201, 'other', '8', { status: 1 }), { BAR6: 200 }, { 8: 'unknown', BAR6: 'paid' });
    await scenario('new guest at 8', () => putOrder(db, day, 'new', { table: '8', start: 5, status: 1 }), { BAR6: 200 }, { BAR6: 'paid' });
    await scenario('vanished order at BAR6', () => putOrder(db, day, 'gone', { table: 'BAR6', start: 40, status: 1, quarantined: true }), { 8: 200 }, { BAR6: 'unknown', 8: 'paid' });
    await scenario('newer canceled receipt at 8', () => putReceipt(db, day, 201, 'other', '8', { paidAgo: 5, status: 4, canceled: true }), { BAR6: 200 }, { 8: 'unknown' });
    await scenario('pending link into the same order', () => putOrder(db, day, 'pending', { table: '7', start: 40, status: 1, link: 'six' }), {});
    await scenario('composite name with an unexplained table', () => db.exec(`update pos_sales_receipts set raw_json=raw_json||'{"TableName":"BAR6, 7, 8"}'`), {});
    await scenario('composite name with an unknown table', () => db.exec(`update pos_sales_receipts set raw_json=raw_json||'{"TableName":"X1, 8"}'`), {});
    await scenario('composite name alone, no closed member', () => db.exec("delete from pos_open_orders_private.orders where order_id='eight'"), {}, { 8: 'idle' });
    await scenario('later ordinary payment at 8', async () => { await putReceipt(db, day, 201, 'later', '8', { paidAgo: 5 }); await putOrder(db, day, 'later', { start: 15 }); },
      { 8: 201, BAR6: 200 }, both('paid'));
    // Table 7 was paid before its next order was merged away: its last payment is not proven current.
    await scenario('older payment, then merged elsewhere', async () => { await putReceipt(db, day, 199, 'old', '7', { paidAgo: 55 });
      await putOrder(db, day, 'seven', { table: '7', start: 45, closedBy: 200, into: 'six' }); }, merged, { 7: 'unknown' });
    // Linked before payment (contract 6): own keys, ordinary cleaning, no display-only entry.
    await scenario('linked merge', () => db.exec("update pos_open_orders_private.orders set merge_target_order_id='six',merge_linked_at=clock_timestamp(),merge_target_table='BAR6, 8' where order_id='eight'"), {}, both('paid'));
    const linked = await f.auto(); assert.ok(linked.keys[idOf('8')] && linked.keys[idOf('BAR6')]);
    assert.equal((await f.getDetail(idOf('8'))).cleaning.enabled, true);
  });
});

test('display contract parser: anything malformed keeps the previous rule', () => {
  const legacy = { keys: { a: { receiptId: 1 } }, cleanedTableIds: ['a'], observations: {}, reviewTableIds: ['b'] };
  const expected = { receipts: legacy.keys, cleanedTableIds: ['a'], observations: {}, reviewTableIds: ['b'] };
  const good = { version: 1, collecting: true, receipts: { c: { receiptId: 3, merged: true } }, cleanedTableIds: [], observations: {}, reviewTableIds: [] };
  assert.deepEqual(autoNormal.tableDisplayEvidence({ ...legacy, display: good }).receipts, good.receipts);
  for (const display of [undefined, null, [], 'x', { ...good, version: 2 }, { ...good, collecting: 'yes' }, { ...good, receipts: { c: { receiptId: '3' } } }, { ...good, receipts: { c: null } },
    { ...good, cleanedTableIds: null }, { ...good, observations: null }, { ...good, observations: { c: null } }, { ...good, reviewTableIds: [1] }]) {
    assert.deepEqual(autoNormal.tableDisplayEvidence({ ...legacy, display }), expected, JSON.stringify(display));
  }
});

test('migration scope: two contexts and one private helper; no data change, no new grant', () => {
  const code = DISPLAY.replace(/--.*$/gm, '');
  assert.doesNotMatch(code, /\b(insert\s+into|delete\s+from|update\s+\w)/i);
  assert.doesNotMatch(code, /\bdrop\b|\btruncate\b|\bgrant\b|\balter\b|create (?:table|index|trigger|policy)/i);
  assert.deepEqual([...code.matchAll(/create (?:or replace )?function (\S+)\(/g)].map(m => m[1]),
    ['table_operations_private.merged_payment_display_v1', 'table_operations_private.auto_context_v1', 'table_operations_private.context_v1']);
});
