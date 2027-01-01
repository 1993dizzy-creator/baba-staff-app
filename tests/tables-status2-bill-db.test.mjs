// BABA-TABLE-HOME-01-STATUS2-FINAL-FIX-01: a paid Status 2 order over the real table functions.
// Isolated PGlite and synthetic data only. The database alone would give this table a cleaning key;
// the app must refuse without proof of the order's ending.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { cleaningServiceFixture, CONTEXT_TOTALS, SAVE_EVIDENCE, BILL_COLUMNS } from './helpers/tables-cleaning-service-fixture.mjs';
import { addOrder, tableId, scope, branch, CHAIN, NEWEST } from './helpers/tables-cleaning-fixture.mjs';
import { autoContext } from './helpers/tables-auto-normal-fixture.mjs';
import { loadTs } from './helpers/sales-auth-harness.mjs';
import * as autoNormal from '../lib/sales/table-auto-normal.ts';
import { BABA_TABLES } from '../lib/sales/baba-table-catalog.ts';

/** The official migration files themselves: v1 (FIX-02, applied) and v2 (BABA-TABLE-ACCURACY-01). */
const sql = name => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');
const BILL_EVIDENCE_V1 = sql('20261231161805_tables_bill_evidence.sql'), BILL_EVIDENCE = sql('20270101072229_tables_bill_evidence_v2.sql'),
  BILL_EVIDENCE_V3 = sql('20270101095953_tables_bill_evidence_v3.sql');
/** What the collector stores with a POS line: its own ID and the numbers the POS sent. */
const POS_RAW = `create function pos_raw_fixture() returns trigger language plpgsql as $$ begin
  if new.source='cukcuk' then new.raw_json=coalesce(new.raw_json,'{}')||jsonb_build_object('RefDetailId','ref-'||new.id,'Quantity',new.quantity,'UnitPrice',new.unit_price,'Amount',new.amount); end if;
  return new; end $$; create trigger pos_raw_fixture before insert or update on pos_sales_receipt_lines for each row execute function pos_raw_fixture();`;

async function setup({ migrated = true, totals = true, v3 = migrated, save = v3 && totals, ...options } = {}) {
  const names = ['BABA_TABLE_CLEANING_ENABLED', 'POS_OPEN_ORDERS_READ_ENABLED', 'BABA_TABLE_AUTO_NORMAL_ENABLED', 'BABA_TABLE_AUTO_NORMAL_ACTIVATION'];
  const saved = names.map(name => process.env[name]);
  const f = await cleaningServiceFixture({ auto: true, totals, save: false, chain: CHAIN, after: NEWEST, ...options }), db = f.db, state = { fail: false, before: null, after: null, reads: 0, calls: [], answer: null };
  await db.exec(`${BILL_COLUMNS}
   update pos_sales_receipts set receive_amount=0,is_modified=false,raw_json=raw_json||'{"TotalItem":1,"TotalItemAmount":100000,"DiscountAmount":0,"PromotionAmount":0,"PromotionItemsAmount":0}' where id=100;
   ${POS_RAW}
   insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,item_id,quantity,unit_price,amount,final_amount,discount_amount,is_canceled,raw_json)
    values(1,100,'cukcuk','Synthetic menu',null,1,100000,100000,100000,0,false,'{"OrderDetailID":"line"}');`);
  await addOrder(db, f.day, { id: 'paid-order', status: 2 });
  await db.exec("update pos_open_orders_private.orders set order_date=clock_timestamp()-interval '10 minutes'");
  await db.exec(BILL_EVIDENCE_V1);
  if (migrated) await db.exec(BILL_EVIDENCE);
  if (v3) await db.exec(BILL_EVIDENCE_V3);
  if (save) await db.exec(SAVE_EVIDENCE);
  const rpc = f.adapter.rpc, run = async name => { const change = state[name]; state[name] = null; if (change) await db.exec(change); };
  // state.before / state.after: a change committed just before / after the bill is read.
  // state.answer: what the server receives instead of a context's totals; the database itself is unchanged.
  f.adapter.rpc = (name, args) => { state.calls.push(name); return name !== 'tables_bill_evidence_v3' ? { abortSignal: async signal => {
    const result = await rpc(name, args).abortSignal(signal);
    return state.answer && name.endsWith('_context_v2') && result.data?.enabled ? { data: state.answer(result.data), error: null } : result;
  } } : { abortSignal: async () => {
    state.reads++;
    if (state.fail) return { data: null, error: { code: '57014' } };
    await run('before');
    try {
      const data = (await db.query('select public.tables_bill_evidence_v3($1::bigint[],$2,$3::date,$4::text[]) r', [args.p_receipts, args.p_scope, args.p_day, args.p_orders])).rows[0].r;
      await run('after');
      return { data, error: null };
    } catch (error) { return { data: null, error: { code: error.code } }; }
  } }; };
  names.forEach((name, i) => { process.env[name] = i === 3 ? f.activation : 'true'; });
  const worker = loadTs('lib/sales/table-payment-observer-server.ts', { 'server-only': {}, '@/lib/supabase/server': { supabaseServer: f.adapter },
    './table-auto-normal': autoNormal, './table-cleaning-server': f.service });
  const count = async table => (await db.query(`select count(*)::int n from table_operations_private.${table}`)).rows[0].n;
  return { ...f, state, worker, count, tile: async () => (await f.service.readCleaningState()).overview.tables.find(t => t.id === tableId),
    key: async () => (await autoContext(db, f.day, f.activation)).keys[tableId],
    confirm: (key, n = 1) => f.service.confirmTableCleaning(tableId, 1, { requestId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      businessDate: f.day, receiptId: key.receiptId, evidenceKey: key.evidenceKey }),
    close: async () => { await db.close(); names.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; }); } };
}
const quiet = async run => { const original = console.error; console.error = () => {}; try { return await run(); } finally { console.error = original; } };
/** The DB offers its key, yet nothing in the app may use it. */
async function blocked(f, reason) {
  const refusal = (await f.service.readCleaningState()).guarded ? /CLEANING_STALE/ : /CLEANING_UNAVAILABLE/;
  const key = await f.key(); assert.ok(key?.evidenceKey, 'the database alone would allow it');
  const events = await f.count('cleaning_events'), seen = await f.count('payment_observations');
  const tile = await f.tile(); assert.equal(tile.state, 'unknown'); assert.equal(tile.orders.find(o => o.id === 'paid-order').bill.reason, reason);
  const detail = await f.getDetail(); assert.equal(detail.cleaning.enabled, false); assert.equal(detail.cleaning.token, undefined);
  await assert.rejects(() => f.confirm(key, 99), refusal);
  await f.worker.observeVerifiedPayments();
  assert.deepEqual([await f.count('cleaning_events'), await f.count('payment_observations')], [events, seen]);
}

/** New app, database without 20270101104153: a proven payment is shown, but nothing is saved, and v1 is not used instead. */
async function unguarded(f) {
  assert.equal((await f.tile()).state, 'paid'); const detail = await f.getDetail(), key = await f.key(); assert.deepEqual([detail.cleaning.enabled, detail.cleaning.reason], [false, 'storage_not_approved']);
  const rows = async () => [await f.count('cleaning_events'), await f.count('payment_observations')], before = await rows(); f.state.calls.length = 0;
  await assert.rejects(() => f.confirm(key, 98), /CLEANING_UNAVAILABLE/); await f.worker.observeVerifiedPayments();
  assert.deepEqual(await rows(), before); assert.deepEqual(f.state.calls.filter(name => /confirm|observe/.test(name)), []);
}

test('read failure blocks paid, cleaning and the timer; recovery restores all; a changed bill blocks again', async t => {
  const f = await setup();
  try {
    await t.test('failed', async () => { f.state.fail = true; await quiet(() => blocked(f, 'paid_unverified')); });
    await t.test('recovered: paid, cleanable, observed once; later requests read no bill', async () => {
      f.state.fail = false;
      assert.equal((await f.tile()).state, 'paid'); assert.equal((await f.getDetail()).cleaning.enabled, true);
      await f.worker.observeVerifiedPayments(); assert.equal(await f.count('payment_observations'), 1);
      const reads = f.state.reads; await f.tile(); await f.getDetail(); assert.equal(f.state.reads, reads);
      f.state.fail = true; assert.equal((await f.tile()).state, 'paid'); f.state.fail = false; // proven content, same version
    });
    await t.test('15 minutes: paid just before, idle after', async () => {
      const age = seconds => f.db.exec(`update table_operations_private.payment_observations set first_verified_at=clock_timestamp()-interval '${seconds} seconds'`);
      await age(15 * 60 - 20); assert.equal((await f.tile()).state, 'paid');
      await age(15 * 60 + 1); assert.equal((await f.tile()).state, 'idle');
    });
    await t.test('an expired timer never hides items added after the payment', async () => {
      await f.db.exec('update pos_open_orders_private.order_lines set quantity=2,amount=200000; update pos_open_orders_private.orders set total_amount=200000');
      await blocked(f, 'paid_remaining');
      await f.db.exec('update pos_open_orders_private.order_lines set quantity=1,amount=100000; update pos_open_orders_private.orders set total_amount=100000');
      assert.equal((await f.tile()).state, 'paid'); // not idle: the changed order ended that timer
    });
    await t.test('changed bill, unread: the earlier copy is not reused', async () => {
      await f.db.exec("update pos_sales_receipt_lines set raw_json=raw_json||'{\"Note\":\"x\"}'");
      f.state.fail = true; await quiet(() => blocked(f, 'paid_unverified')); f.state.fail = false;
      assert.equal((await f.tile()).state, 'paid');
    });
  } finally { await f.close(); }
});

test('A -> B -> A: a bill that covers the order only for a moment is never stored or reused as A', async () => {
  const f = await setup();
  try {
    // The order holds 2, bill A lists 1. Bill B lists both, and A is back before anyone asks for a version again.
    await f.db.exec('update pos_open_orders_private.order_lines set quantity=2,amount=200000; update pos_open_orders_private.orders set total_amount=200000');
    const bill = quantity => `update pos_sales_receipts set total_amount=${quantity * 100000},final_amount=${quantity * 100000} where id=100;
      update pos_sales_receipt_lines set quantity=${quantity},amount=${quantity * 100000},final_amount=${quantity * 100000} where id=1`;
    const version = async () => (await f.db.query('select table_operations_private.receipt_version_v1(100) v')).rows[0].v, a = await version();
    f.state.before = bill(2); f.state.after = bill(1);
    const during = await f.tile();
    assert.deepEqual([f.state.before, f.state.after], [null, null]); assert.equal(await version(), a); // the hash came back
    assert.equal(during.state, 'unknown'); assert.equal(during.orders[0].bill.reason, 'paid_unverified');
    // Nothing of B was kept: A is read again, and is what it is.
    const reads = f.state.reads; await blocked(f, 'paid_remaining'); assert.equal(f.state.reads, reads + 3); // the board once, then again before each refused write
    // B for real: naturally recovered, paid, observed and cleanable.
    await f.db.exec(bill(2)); assert.equal((await f.tile()).state, 'paid');
    await f.worker.observeVerifiedPayments(); assert.equal(await f.count('payment_observations'), 1);
    assert.equal((await f.confirm((await f.getDetail()).cleaning.token, 7)).saved, true); assert.equal((await f.tile()).state, 'idle');
  } finally { await f.close(); }
});

test('v2 migration: read only, service role only, the same lines as the version, and not used by the v3 app', async () => {
  const f = await setup({ migrated: false });
  try {
    await quiet(() => blocked(f, 'paid_unverified')); // the new app with v1 only: unknown, and v1 is not used instead
    const others = async () => (await f.db.query("select p.oid::regprocedure::text f,md5(pg_get_functiondef(p.oid)) h,p.proacl::text a from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','table_operations_private','pos_open_orders_private') and p.prokind='f' and p.proname not in ('bill_evidence_v2','tables_bill_evidence_v2','bill_evidence_v3','tables_bill_evidence_v3','bill_evidence_version_v1') order by 1")).rows;
    const before = await others();
    await f.db.exec(BILL_EVIDENCE); assert.deepEqual(await others(), before);
    await quiet(() => blocked(f, 'paid_unverified')); // the new app with v2 only
    await f.db.exec(BILL_EVIDENCE_V3); assert.deepEqual(await others(), before);
    await unguarded(f); await f.db.exec(SAVE_EVIDENCE);
    assert.equal((await f.tile()).state, 'paid');
    for (const row of (await f.db.query("select p.provolatile v,p.proconfig::text c,has_function_privilege('service_role',p.oid,'execute') s,has_function_privilege('authenticated',p.oid,'execute') u,has_function_privilege('anon',p.oid,'execute') n from pg_proc p where proname in ('bill_evidence_v2','tables_bill_evidence_v2')")).rows)
      assert.deepEqual([row.v, row.s, row.u, row.n, /search_path/.test(row.c)], ['s', true, false, false, true]);
    const read = async ids => (await f.db.query('select public.tables_bill_evidence_v2($1::bigint[]) r', [ids])).rows[0].r;
    await f.db.exec('set role service_role');
    const [row] = await read([100, 100]); assert.deepEqual([(await read([100, 100])).length, await read([999]), await read(null), await read(Array(65).fill(100))], [1, [], [], []]);
    await f.db.exec('reset role');
    // The previous app keeps its v1 answer: the same bill, without the marks.
    const [old] = (await f.db.query("select public.tables_bill_evidence_v1('{100}'::bigint[]) r")).rows[0].r;
    const { contract, line_count: count, excluded_count: excluded, ...rest } = row;
    assert.deepEqual([contract, count, excluded], [2, 1, 0]);
    assert.deepEqual({ ...rest, lines: rest.lines.map(l => { const line = { ...l }; delete line.is_excluded; return line; }) }, old);
    assert.equal(row.version, (await f.db.query('select table_operations_private.receipt_version_v1(100) v')).rows[0].v);
    assert.deepEqual([row.lines.length, row.other_lines], [1, 0]);
    // A line of another source is outside the version: counted, never listed as a POS line.
    await f.db.exec("insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,quantity,unit_price,amount,final_amount,discount_amount,is_canceled) values(3,100,'manual','Extra',1,1,1,1,0,false)");
    const [mixed] = await read([100]); assert.equal(mixed.version, row.version); assert.deepEqual([mixed.lines, mixed.other_lines], [row.lines, 1]);
    // A changed version definition stops the migration instead of pairing it with other lines.
    await f.db.exec('drop function public.tables_bill_evidence_v2(bigint[]); drop function table_operations_private.bill_evidence_v2(bigint[]); alter function table_operations_private.receipt_version_v1(bigint) rename to receipt_version_old;'
      + "create function table_operations_private.receipt_version_v1(p_id bigint) returns text language sql stable as $$ select 'x' $$");
    await assert.rejects(() => f.db.exec(BILL_EVIDENCE), /tables_bill_evidence_v2_source_mismatch/); await f.db.exec('rollback');
  } finally { await f.close(); }
});

const races = {
  'final amount': 'update pos_sales_receipts set final_amount=90000 where id=100',
  'free item added': `insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,quantity,unit_price,amount,final_amount,discount_amount,is_canceled,raw_json) values(2,100,'cukcuk','Free',1,0,0,0,0,false,'{"OrderDetailID":"other"}')`,
  'item quantity': 'update pos_sales_receipt_lines set quantity=2 where receipt_id=100',
  'received amount': 'update pos_sales_receipts set receive_amount=5000 where id=100',
  'canceled': 'update pos_sales_receipts set payment_status=4,is_canceled=true where id=100',
  'table': `update pos_sales_receipts set raw_json=raw_json||'{"TableName":"BAR5"}' where id=100`,
  'order id': `update pos_sales_receipts set raw_json=raw_json||'{"OrderId":"other-order"}' where id=100`,
};
test('a bill changed between the context and its detail read is no evidence; other tables are untouched', async t => {
  const f = await setup();
  try {
    for (const [name, change] of Object.entries(races)) await t.test(name, async () => {
      // A new version first, so the bill is really read again; the change lands between the context and that read.
      await f.db.exec("update pos_sales_receipts set raw_json=raw_json||jsonb_build_object('Try',coalesce((raw_json->>'Try')::int,0)+1) where id=100");
      const before = (await f.db.query('select * from pos_sales_receipts where id=100')).rows[0];
      f.state.before = change;
      const view = (await f.service.readCleaningState()).overview;
      assert.equal(f.state.before, null); assert.equal(view.tables.find(x => x.id === tableId).state, 'unknown');
      assert.equal(view.tables.filter(x => x.state === 'unknown').length, 1);
      await f.db.query('update pos_sales_receipts set final_amount=$1,receive_amount=$2,payment_status=$3,is_canceled=$4,raw_json=$5 where id=100',
        [before.final_amount, before.receive_amount, before.payment_status, before.is_canceled, JSON.stringify(before.raw_json)]);
      await f.db.exec('delete from pos_sales_receipt_lines where id=2; update pos_sales_receipt_lines set quantity=1 where id=1');
      assert.equal((await f.tile()).state, 'paid');
    });
    await t.test('changed between the app decision and the write: the database refuses', async () => {
      const token = (await f.getDetail()).cleaning.token;
      f.setBeforeWrite(db => db.exec('update pos_sales_receipt_lines set amount=1 where id=1'));
      await assert.rejects(() => f.confirm(token, 5), /CLEANING_STALE/);
      f.setBeforeWrite(null); assert.equal(await f.count('cleaning_events'), 0);
      await f.db.exec('update pos_sales_receipt_lines set amount=100000 where id=1');
      assert.equal((await f.confirm((await f.getDetail()).cleaning.token, 6)).saved, true);
      assert.equal((await f.tile()).state, 'idle');
    });
  } finally { await f.close(); }
});

// --- BABA-TABLE-ACCURACY-01. Synthetic facts only.
/** What every collection does besides its change: the order rows are written again. */
const COLLECTED = '; update pos_open_orders_private.orders set observed_at=clock_timestamp(); update pos_open_orders_private.sync_state set last_success_at=clock_timestamp()';
const setOrder = (f, quantity) => f.db.exec(`update pos_open_orders_private.order_lines set quantity=${quantity},amount=${quantity * 100000} where order_id='paid-order' and detail_id='line';
  update pos_open_orders_private.orders set total_amount=${quantity * 100000} where order_id='paid-order'`);
const addItem = f => f.db.query(`insert into pos_open_orders_private.order_lines(scope,business_date,order_id,detail_id,item_name,quantity,price,amount,is_option,is_orphan_option,is_canceled)
  select scope,business_date,order_id,'extra','Later item',1,50000,50000,false,false,false from pos_open_orders_private.orders where order_id='paid-order'`)
  .then(() => f.db.exec("update pos_open_orders_private.orders set total_amount=150000 where order_id='paid-order'"));
/** The bill was issued for two, then again: the first issue's line stays as an excluded one. */
const reissue = f => f.db.exec(`insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,quantity,unit_price,amount,final_amount,discount_amount,is_canceled,is_excluded,raw_json)
  values(2,100,'cukcuk','Synthetic menu',2,100000,200000,200000,0,false,true,'{"OrderDetailID":"line"}')`);
const mark = excluded => `update pos_sales_receipt_lines set is_excluded=${excluded} where id=2`;
const billVersion = async f => (await f.db.query('select table_operations_private.receipt_version_v1(100) v')).rows[0].v;
const ageLast = (f, seconds) => f.db.exec(`update table_operations_private.payment_observations set first_verified_at=clock_timestamp()-interval '${seconds} seconds' where id=(select max(id) from table_operations_private.payment_observations)`);
const age = (f, seconds) => f.db.exec(`update table_operations_private.payment_observations set first_verified_at=clock_timestamp()-interval '${seconds} seconds'`);

test('reissued bill: its excluded line is listed with its mark, versioned, and no longer blocks the proof', async t => {
  const f = await setup();
  try {
    await reissue(f);
    await t.test('database: v2 marks it, v1 does not', async () => {
      const read = async v => (await f.db.query(`select public.tables_bill_evidence_${v}('{100}'::bigint[]) r`)).rows[0].r[0];
      const now = await read('v2'), old = await read('v1');
      assert.deepEqual([now.line_count, now.excluded_count, now.item_count, now.lines.map(l => l.is_excluded)], [2, 1, '1', [false, true]]);
      assert.equal(now.version, old.version); assert.equal(old.lines.length, 2); assert.equal('is_excluded' in old.lines[0], false);
    });
    await t.test('paid, cleanable and observed', async () => {
      assert.equal((await f.tile()).state, 'paid'); assert.equal((await f.getDetail()).cleaning.enabled, true);
      await f.worker.observeVerifiedPayments(); assert.equal(await f.count('payment_observations'), 1);
    });
    await t.test('mark removed: another version, blocked; restored: proven again from one read', async () => {
      const a = await billVersion(f); await f.db.exec(mark(false)); assert.notEqual(await billVersion(f), a);
      await blocked(f, 'paid_unverified');
      await f.db.exec(mark(true)); assert.equal(await billVersion(f), a);
      const reads = f.state.reads; // one copy per bill: the blocked version replaced it
      assert.equal((await f.tile()).state, 'paid'); await f.tile(); assert.equal(f.state.reads, reads + 1);
    });
    await t.test('mark changed between the decision and the write: refused', async () => {
      const token = (await f.getDetail()).cleaning.token;
      f.setBeforeWrite(db => db.exec(mark(false)));
      await assert.rejects(() => f.confirm(token, 11), /CLEANING_STALE/); f.setBeforeWrite(null);
      assert.equal(await f.count('cleaning_events'), 0); await f.db.exec(mark(true));
    });
    await t.test('items still in the order that only the excluded line names are not paid', async () => {
      await setOrder(f, 2); await blocked(f, 'paid_remaining'); await setOrder(f, 1);
      assert.equal((await f.tile()).state, 'paid');
    });
    await t.test('rows are kept as they were', async () => {
      assert.deepEqual((await f.db.query('select id::int,quantity::int q,is_excluded x from pos_sales_receipt_lines order by id')).rows, [{ id: 1, q: 1, x: false }, { id: 2, q: 2, x: true }]);
    });
  } finally { await f.close(); }
});

test('mark A -> B -> A around the read: the state that covers the order for a moment is not kept', async () => {
  const f = await setup();
  try {
    await reissue(f); await setOrder(f, 2);
    // A: one item billed, the line for two excluded. B: the other way round, which covers the whole order.
    const swap = (one, two, total) => `update pos_sales_receipt_lines set is_excluded=${one} where id=1; update pos_sales_receipt_lines set is_excluded=${two} where id=2;
      update pos_sales_receipts set total_amount=${total},final_amount=${total} where id=100`;
    const a = await billVersion(f);
    f.state.before = swap(true, false, 200000); f.state.after = swap(false, true, 100000);
    const during = await f.tile(); assert.equal(await billVersion(f), a);
    assert.deepEqual([during.state, during.orders[0].bill.reason], ['unknown', 'paid_unverified']);
    await blocked(f, 'paid_remaining');
    await f.db.exec(swap(true, false, 200000)); assert.equal((await f.tile()).state, 'paid');
  } finally { await f.close(); }
});

test('Phase C: every state recovers, or closes again, from the next ordinary read alone; another table never moves', async () => {
  const f = await setup();
  try {
    await reissue(f); await addOrder(f.db, f.day, { name: 'BAR5', id: 'other-order' });
    const states = async () => { const view = (await f.service.readCleaningState()).overview;
      assert.equal(view.tables.find(x => x.name === 'BAR5').state, 'occupied'); assert.ok(view.tables.filter(x => x.state === 'unknown').length <= 1);
      return view.tables.find(x => x.id === tableId).state; };
    f.state.fail = true; await quiet(async () => assert.equal(await states(), 'unknown')); await quiet(() => blocked(f, 'paid_unverified')); // read failed
    f.state.fail = false; assert.equal(await states(), 'paid'); // next read
    await f.worker.observeVerifiedPayments(); assert.equal(await f.count('payment_observations'), 1);
    await age(f, 15 * 60 - 20); assert.equal(await states(), 'paid');
    await addItem(f); await age(f, 15 * 60 + 1); assert.equal(await states(), 'unknown'); await blocked(f, 'paid_remaining'); // ordered after the payment
    // The same bill is issued and paid again with everything on it.
    await f.db.exec(`update pos_sales_receipts set total_amount=150000,final_amount=150000,raw_json=raw_json||'{"TotalItem":2}' where id=100;
      insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,quantity,unit_price,amount,final_amount,discount_amount,is_canceled,raw_json)
       values(3,100,'cukcuk','Later item',1,50000,50000,50000,0,false,'{"OrderDetailID":"extra"}')`);
    assert.equal(await states(), 'paid'); // not idle: the old timer belongs to the earlier content
    await f.worker.observeVerifiedPayments();
    await age(f, 15 * 60 - 20); assert.equal(await states(), 'paid'); await age(f, 15 * 60 + 1); assert.equal(await states(), 'idle');
    // Cleaned or returned, a new order at the table decides again.
    await addOrder(f.db, f.day, { id: 'next-guest' }); assert.equal(await states(), 'occupied');
  } finally { await f.close(); }
});

// --- FIX-01: a Status 1/3 order that holds more than its paid bill. Synthetic; no production case is known.
const openStatus = (f, status) => f.db.exec(`update pos_open_orders_private.orders set status=${status},status_class='${status === 1 ? 'open' : 'unknown'}' where order_id='paid-order'`);
/** The same bill issued and paid again with the later item on it. */
const billEverything = f => f.db.exec(`update pos_sales_receipts set total_amount=150000,final_amount=150000,raw_json=raw_json||'{"TotalItem":2,"TotalItemAmount":150000}' where id=100;
  insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,quantity,unit_price,amount,final_amount,discount_amount,is_canceled,raw_json)
   values(3,100,'cukcuk','Later item',1,50000,50000,50000,0,false,'{"OrderDetailID":"extra"}')`);
for (const status of [1, 3]) test(`Status ${status} with unbilled items: no paid, cleaning, observation or return; the cause decides, not a cache`, async t => {
  const f = await setup();
  try {
    await openStatus(f, status);
    await t.test('fully billed: as before, from one bill read, and another before a write', async () => {
      assert.equal((await f.tile()).state, 'paid'); await f.worker.observeVerifiedPayments();
      assert.deepEqual([await f.count('payment_observations'), f.state.reads], [1, 2]);
      assert.equal((await f.confirm((await f.getDetail()).cleaning.token, 31)).saved, true); assert.equal((await f.tile()).state, 'idle');
    });
    await t.test('item added to a cleaned table with an expired observation: blocked, also for a direct API call', async () => {
      await age(f, 15 * 60 + 1); await addItem(f); await blocked(f, 'paid_remaining');
      assert.equal((await f.tile()).orders.find(o => o.id === 'paid-order').bill.unbilledAmount, 50000);
    });
    await t.test('the bill read fails: known instance, two new instances, all still blocked', async () => {
      await f.db.exec("update pos_sales_receipts set raw_json=raw_json||'{\"Note\":1}' where id=100"); f.state.fail = true;
      await quiet(() => blocked(f, 'paid_unverified'));
      for (const instance of [f.newInstance(), f.newInstance()]) await quiet(async () => {
        const tile = (await instance.readCleaningState()).overview.tables.find(x => x.id === tableId); assert.deepEqual([tile.state, tile.orders[0].bill.reason], ['unknown', 'paid_unverified']);
        const key = await f.key(); await assert.rejects(() => instance.confirmTableCleaning(tableId, 1, { requestId: '00000000-0000-4000-8000-000000000041', businessDate: f.day, receiptId: key.receiptId, evidenceKey: key.evidenceKey }), /CLEANING_STALE/);
      });
      f.state.fail = false; await blocked(f, 'paid_remaining');
    });
    await t.test('A -> B -> A around the bill read stays blocked', async () => {
      await f.db.exec("update pos_sales_receipts set raw_json=raw_json||'{\"Note\":2}' where id=100");
      f.state.before = "update pos_sales_receipts set raw_json=raw_json||'{\"Note\":3}' where id=100"; f.state.after = "update pos_sales_receipts set raw_json=raw_json||'{\"Note\":2}' where id=100";
      assert.equal((await f.tile()).orders[0].bill.reason, 'paid_unverified'); await blocked(f, 'paid_remaining');
    });
    await t.test('really billed: the next ordinary read recovers, with a new 15 minutes', async () => {
      await billEverything(f); assert.equal((await f.tile()).state, 'paid');
      await f.worker.observeVerifiedPayments(); await age(f, 15 * 60 - 20); assert.equal((await f.tile()).state, 'paid');
    });
    await t.test('order changed between the decision and the write: refused, then blocked', async () => {
      const token = (await f.getDetail()).cleaning.token, events = await f.count('cleaning_events');
      f.setBeforeWrite(() => setOrder(f, 3)); await assert.rejects(() => f.confirm(token, 51), /CLEANING_STALE/); f.setBeforeWrite(null);
      assert.equal(await f.count('cleaning_events'), events);
      await blocked(f, 'paid_unverified'); // worth more than the bill, but its lines do not add up to its total
    });
  } finally { await f.close(); }
});

/** No usable context: no board, no cleaning, no observation, on this and on a new instance; v1 is never asked. */
async function refused(f) {
  const key = await f.key(), rows = async () => [await f.count('cleaning_events'), await f.count('payment_observations')], saved = await rows();
  assert.ok(key?.evidenceKey, 'the database alone would allow it'); f.state.calls.length = 0;
  const request = { requestId: '00000000-0000-4000-8000-000000000061', businessDate: f.day, receiptId: key.receiptId, evidenceKey: key.evidenceKey };
  for (const instance of [f.service, f.newInstance()]) {
    await assert.rejects(() => instance.readCleaningState(), /CLEANING_UNAVAILABLE/);
    await assert.rejects(() => instance.confirmTableCleaning(tableId, 1, request), /CLEANING_UNAVAILABLE/);
  }
  await f.worker.observeVerifiedPayments();
  assert.deepEqual([...new Set(f.state.calls)].filter(name => !name.endsWith('_context_v2')), []); assert.deepEqual(await rows(), saved);
}
const withTotals = change => data => ({ ...data, billTotals: change(structuredClone(data.billTotals)) });
const shape = value => withTotals(totals => ({ ...totals, 100: value }));
const good = { itemTotal: '100000', discounts: ['0', '0', '0'] };
for (const status of [1, 3]) test(`FIX-02, Status ${status}: a missing function or an incomplete answer never cleans, observes or returns a table`, async t => {
  const f = await setup();
  try {
    await openStatus(f, status); assert.equal((await f.tile()).state, 'paid');
    await f.worker.observeVerifiedPayments(); await age(f, 15 * 60 + 1); assert.equal((await f.tile()).state, 'idle');
    const broken = { 'no entry': withTotals(() => ({})), 'empty entry': shape({}), 'null entry': shape(null), 'text entry': shape('100000'), 'array entry': shape([]),
      'no itemTotal': shape({ discounts: good.discounts }), 'no discounts': shape({ itemTotal: '100000' }), 'two discounts': shape({ ...good, discounts: ['0', '0'] }), 'four discounts': shape({ ...good, discounts: ['0', '0', '0', '0'] }),
      'discounts as an object': shape({ ...good, discounts: { 0: '0', 1: '0', 2: '0' } }), 'boolean amount': shape({ ...good, itemTotal: true }), 'object amount': shape({ ...good, itemTotal: {} }), 'object discount': shape({ ...good, discounts: ['0', {}, '0'] }),
      'no totals': withTotals(() => undefined), 'null totals': withTotals(() => null), 'totals as an array': withTotals(() => [good]),
      'a bill the context does not have': withTotals(totals => ({ ...totals, 101: good })), 'the same bill twice': data => ({ ...data, receipts: [...data.receipts, data.receipts[0]] }) };
    for (const added of [false, true]) {
      // The order is fully billed first: a broken answer may not certify that either.
      if (added) { await addItem(f); await blocked(f, 'paid_remaining'); }
      for (const [name, answer] of Object.entries(broken)) await t.test(`${added ? 'remainder' : 'after a good answer'}: ${name}`, async () => { f.state.answer = answer; await quiet(() => refused(f)); f.state.answer = null; });
      await t.test(`${added ? 'remainder' : 'after a good answer'}: functions missing`, async () => {
        await f.db.exec('alter function public.tables_auto_context_v2(text,date,uuid) rename to hidden_auto; alter function public.tables_cleaning_context_v2(text,date) rename to hidden_cleaning');
        await quiet(() => refused(f)); assert.deepEqual([...new Set(f.state.calls)], ['tables_auto_context_v2', 'tables_cleaning_context_v2']);
        await f.db.exec('alter function public.hidden_cleaning(text,date) rename to tables_cleaning_context_v2');
        // Only the automatic one missing: the manual context still has the totals and decides.
        const manual = await quiet(() => f.tile()); assert.equal(manual.state, added ? 'unknown' : 'paid');
        await f.db.exec('alter function public.hidden_auto(text,date,uuid) rename to tables_auto_context_v2');
      });
      await t.test(`${added ? 'remainder' : 'after a good answer'}: an amount that is no number holds this table only`, async () => {
        for (const value of ['abc', '', '-1', 'NaN', '1e5', '9'.repeat(309)]) { f.state.answer = shape({ ...good, itemTotal: value }); await blocked(f, added ? 'paid_remaining' : 'paid_unverified'); }
        for (const value of ['x', '-100', '9'.repeat(309)]) for (let i = 0; i < 3; i++) {
          f.state.answer = shape({ ...good, discounts: good.discounts.map((zero, at) => at === i ? value : zero) }); f.state.calls.length = 0;
          await blocked(f, added ? 'paid_remaining' : 'paid_unverified');
          assert.deepEqual(f.state.calls.filter(name => /confirm|observe/.test(name)), []);
        }
        f.state.answer = null; assert.equal((await f.tile()).state, added ? 'unknown' : 'idle');
      });
    }
    await t.test('the POS itself sent no amount, or a discount: a complete answer; items alone decide', async () => {
      for (const facts of [{ itemTotal: null, discounts: [null, null, null] }, { itemTotal: '100000', discounts: ['5000', '0', '0'] }]) { f.state.answer = shape(facts); await blocked(f, 'paid_remaining'); } // it holds an item the bill does not
      await f.db.exec("delete from pos_open_orders_private.order_lines where detail_id='extra'; update pos_open_orders_private.orders set total_amount=100000 where order_id='paid-order'");
      for (const facts of [{ itemTotal: null, discounts: [null, null, null] }, { itemTotal: '100000', discounts: ['5000', '0', '0'] }]) { f.state.answer = shape(facts); assert.notEqual((await f.tile()).state, 'unknown'); }
      f.state.answer = null;
    });
  } finally { await f.close(); }
});

test('context totals: read only, v1 plus one field, service role only; absent, nothing is certified or saved', async () => {
  const f = await setup({ totals: false });
  try {
    await openStatus(f, 3); await addItem(f);
    await quiet(() => refused(f)); // new app, database without the v2 contexts
    const others = async () => (await f.db.query("select p.oid::regprocedure::text f,md5(pg_get_functiondef(p.oid)) h,p.proacl::text a from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','table_operations_private','pos_open_orders_private') and p.prokind='f' and p.proname not in ('bill_totals_v1','tables_cleaning_context_v2','tables_auto_context_v2') order by 1")).rows;
    const before = await others(); await f.db.exec(CONTEXT_TOTALS); assert.deepEqual(await others(), before);
    assert.equal((await f.tile()).state, 'unknown');
    for (const row of (await f.db.query("select p.provolatile v,p.proconfig::text c,has_function_privilege('service_role',p.oid,'execute') s,has_function_privilege('authenticated',p.oid,'execute') u,has_function_privilege('anon',p.oid,'execute') n from pg_proc p where proname in ('bill_totals_v1','tables_cleaning_context_v2','tables_auto_context_v2')")).rows)
      assert.deepEqual([row.v, row.s, row.u, row.n, /search_path/.test(row.c)], ['s', true, false, false, true]);
    await f.db.exec('set role service_role');
    for (const [name, args] of [['auto', [f.activation]], ['cleaning', []]]) {
      const call = async v => (await f.db.query(`select public.tables_${name}_context_${v}((select scope from s),(select d from s)${args.length ? ',$1' : ''}) r`.replace('select public', "with s as (select $SCOPE$ scope,$DAY$ d) select public")
        .replace('$SCOPE$', `'${(await f.service.readCleaningState()).scope}'::text`).replace('$DAY$', `'${f.day}'::date`), args)).rows[0].r;
      const { billTotals, saveContract, serverNow: a, ...v2 } = await call('v2'), { serverNow: b, ...v1 } = await call('v1');
      assert.equal(typeof a, typeof b); assert.deepEqual(v2, v1); assert.equal(saveContract, undefined); assert.deepEqual(billTotals, { 100: { itemTotal: '100000', discounts: ['0', '0', '0'] } });
    }
    await f.db.exec('reset role');
    // A correction made in the app changes total_amount, not the POS fact.
    await f.db.exec('update pos_sales_receipts set total_amount=900000,is_modified=true where id=100'); assert.equal((await f.tile()).state, 'unknown');
    await f.db.exec('update table_operations_private.auto_config set enabled=false');
    assert.deepEqual((await f.db.query("select public.tables_auto_context_v2('x',$1,$2) r", [f.day, f.activation])).rows[0].r, { enabled: false });
  } finally { await f.close(); }
});

// --- BABA-TABLE-ACCURACY-02. Synthetic facts only.
const settled = "update pos_open_orders_private.order_lines set detail_id='line',item_name='Synthetic menu',item_id=null where order_id='paid-order'";
const swapped = "update pos_open_orders_private.order_lines set detail_id='other',item_name='Other menu',item_id='other-item' where order_id='paid-order'";
for (const status of [1, 3, 2]) test(`ACCURACY-02, Status ${status}: another item for the same money is never cleaned, observed or returned`, async t => {
  const f = await setup();
  try {
    await openStatus(f, status); assert.equal((await f.tile()).state, 'paid');
    await f.worker.observeVerifiedPayments(); assert.equal(await f.count('payment_observations'), 1);
    await t.test('swapped, with a live and with an expired observation', async () => {
      await f.db.exec(swapped + COLLECTED); await blocked(f, 'paid_changed'); await age(f, 15 * 60 + 1); await blocked(f, 'paid_changed');
    });
    await t.test('a new server, and one whose bill read fails', async () => {
      const see = async instance => (await instance.readCleaningState()).overview.tables.find(x => x.id === tableId).orders[0].bill.reason;
      assert.equal(await see(f.newInstance()), 'paid_changed');
      f.state.fail = true; assert.equal(await quiet(() => see(f.newInstance())), 'paid_unverified'); f.state.fail = false;
    });
    await t.test('the cause gone: the next ordinary read alone recovers it', async () => {
      await f.db.exec(settled + COLLECTED); assert.equal((await f.tile()).state, 'paid'); // the expired timer ended with the change
      await f.worker.observeVerifiedPayments(); assert.equal(await f.count('payment_observations'), 2);
      await ageLast(f, 15 * 60 - 1); assert.equal((await f.tile()).state, 'paid'); await ageLast(f, 15 * 60); assert.equal((await f.tile()).state, 'idle');
    });
    await t.test('a free item added: held without an amount', async () => {
      await f.db.exec("insert into pos_open_orders_private.order_lines(scope,business_date,order_id,detail_id,item_name,quantity,price,amount,is_option,is_orphan_option,is_canceled) select scope,business_date,order_id,'gift','Gift',2,0,0,false,false,false from pos_open_orders_private.orders where order_id='paid-order'");
      await blocked(f, 'paid_remaining'); const { bill } = (await f.tile()).orders[0]; assert.deepEqual([bill.unbilledAmount, bill.unbilledQuantity], [undefined, 2]);
      await f.db.exec("delete from pos_open_orders_private.order_lines where detail_id='gift'");
    });
    await t.test('collected between the decision and the write', async () => {
      await age(f, 60); const token = (await f.getDetail()).cleaning.token; assert.ok(token);
      // As a collection commits it: new order rows of a new run, and a new success time.
      f.setBeforeWrite(db => db.exec(`${swapped}; update pos_open_orders_private.orders set run_id=gen_random_uuid(),observed_at=clock_timestamp() where order_id='paid-order'; update pos_open_orders_private.sync_state set last_success_at=clock_timestamp(),last_attempt_at=clock_timestamp(),last_success_run_id=gen_random_uuid()`));
      const events = await f.count('cleaning_events');
      await assert.rejects(() => f.confirm(token, 51), /CLEANING_STALE/); f.setBeforeWrite(null);
      assert.equal(await f.count('cleaning_events'), events); await blocked(f, 'paid_changed');
    });
  } finally { await f.close(); }
});

test('ACCURACY-02, Status 2 unpaid: a free item keeps the table in use only when its own collection noted the POS 0', async t => {
  const f = await setup();
  try {
    const scope = (await f.service.readCleaningState()).scope, run = '00000000-0000-4000-8000-00000000f001';
    const note = (lines, extra = {}) => JSON.stringify({ mode: 'full', orderFreeLines: { version: 1, orders: [{ orderId: 'paid-order', lines }], ...extra } });
    await f.db.exec("update pos_sales_receipts set payment_status=1,receive_amount=0,ref_date=clock_timestamp()-interval '5 minutes' where id=100");
    await f.db.exec("insert into pos_open_orders_private.order_lines(scope,business_date,order_id,detail_id,item_name,quantity,price,amount,is_option,is_orphan_option,is_canceled) select scope,business_date,order_id,'gift','Gift',1,0,0,false,false,false from pos_open_orders_private.orders where order_id='paid-order'");
    await f.db.query("insert into pos_open_orders_private.runs(id,scope,branch_id,business_date,owner_token,status,lease_until,finished_at,manifest) values($1,$2,'b',$3,$1,'committed',clock_timestamp(),clock_timestamp(),$4)", [run, scope, f.day, note(['gift'])]);
    const show = async (change, manifest) => { // every collection is a new observation
      await f.db.query('update pos_open_orders_private.runs set manifest=$1::jsonb,status=$2 where id=$3', [manifest ?? note(['gift']), 'committed', run]); if (change) await f.db.exec(change);
      await f.db.exec('update pos_open_orders_private.orders set observed_at=clock_timestamp(); update pos_open_orders_private.sync_state set last_success_at=clock_timestamp()');
      const tile = await f.tile(); return [tile.state, tile.orders[0].bill.relation, tile.orders[0].bill.reason, tile.orders[0].bill.unbilledAmount, tile.orders[0].bill.unbilledQuantity]; };
    const unproven = ['unknown', 'review', 'unavailable', undefined, undefined], inUse = ['occupied', 'unbilled', undefined, undefined, 1], own = `update pos_open_orders_private.orders set run_id='${run}'`;
    await t.test('no note from its run (every earlier collection): not guessed', async () => assert.deepEqual(await show(), unproven));
    await t.test('noted: in use, one read per collection', async () => {
      assert.deepEqual(await show(own), inUse); const reads = f.state.reads; await f.tile(); await f.getDetail(); assert.equal(f.state.reads, reads);
      assert.deepEqual(await show(), inUse); assert.equal(f.state.reads, reads + 1); assert.equal((await f.getDetail()).cleaning.enabled, false);
    });
    for (const [name, manifest] of Object.entries({ 'another line': note(['line']), 'another order': JSON.stringify({ orderFreeLines: { version: 1, orders: [{ orderId: 'x', lines: ['gift'] }] } }), 'another version': note(['gift'], { version: 2 }), 'no manifest key': '{}' }))
      await t.test(name, async () => assert.deepEqual(await show(null, manifest), unproven));
    await t.test('run not committed', async () => { await show(); await f.db.exec(`update pos_open_orders_private.runs set status='failed'`); await f.db.exec('update pos_open_orders_private.orders set observed_at=clock_timestamp(); update pos_open_orders_private.sync_state set last_success_at=clock_timestamp()');
      assert.equal((await f.tile()).orders[0].bill.reason, 'unavailable'); });
    await t.test('read failed after a good one: not reused for the next collection, recovered after it', async () => {
      assert.deepEqual(await show(), inUse); f.state.fail = true; assert.deepEqual(await quiet(() => show()), unproven); f.state.fail = false; assert.deepEqual(await show(), inUse);
    });
    await t.test('billed as well: waiting for the payment', async () => {
      await f.db.exec(`update pos_sales_receipts set raw_json=raw_json||'{"TotalItem":2}' where id=100; insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,quantity,unit_price,amount,final_amount,discount_amount,is_canceled,raw_json) values(9,100,'cukcuk','Gift',1,0,0,0,0,false,'{"OrderDetailID":"gift"}')`);
      const tile = await f.tile(); assert.deepEqual([tile.state, tile.paymentPending, tile.orders[0].bill.relation], ['unknown', true, 'same']);
    });
  } finally { await f.close(); }
});

test('ACCURACY-02: a line of another source is outside the version, yet a remembered bill never lets it through to a write', async () => {
  const f = await setup();
  try {
    const token = (await f.getDetail()).cleaning.token; assert.ok(token);
    const version = await billVersion(f), reads = f.state.reads;
    await f.db.exec("insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,quantity,unit_price,amount,final_amount,discount_amount,is_canceled) values(3,100,'manual','Extra',1,1,1,1,0,false)");
    assert.equal(await billVersion(f), version);
    await assert.rejects(() => f.confirm(token, 71), /CLEANING_STALE/); assert.equal(f.state.reads, reads + 1);
    await f.worker.observeVerifiedPayments(); assert.deepEqual([await f.count('payment_observations'), await f.count('cleaning_events')], [0, 0]);
    // The next collection: the board reads it again as well, on every server.
    await f.db.exec('update pos_open_orders_private.orders set observed_at=clock_timestamp(); update pos_open_orders_private.sync_state set last_success_at=clock_timestamp()');
    await blocked(f, 'paid_unverified');
    await f.db.exec("delete from pos_sales_receipt_lines where id=3; update pos_open_orders_private.orders set observed_at=clock_timestamp(); update pos_open_orders_private.sync_state set last_success_at=clock_timestamp()");
    assert.equal((await f.tile()).state, 'paid');
  } finally { await f.close(); }
});

const POS_LINE = 'insert into pos_sales_receipt_lines(id,receipt_id,source,item_id,item_name,quantity,unit_price,amount,final_amount,discount_amount,is_canceled,raw_json)';
const posLine = (detailId, quantity = 1, price = 100000, more = {}) => ({ detailId, parentDetailId: null, additionId: null, itemId: detailId, itemName: detailId, unitName: null, quantity, price, amount: quantity * price, lineStatus: 1, isOption: false, isOrphanOption: false, isCanceled: false, ...more });
const BASE = [posLine('beer')];

// FIX-01 on a real, disposable PostgreSQL: the app's own service and observer on their own connection, a second writer,
// and the collector's own claim/commit functions. Synthetic data only.
test('native PostgreSQL: saves, timers and the collector with tables_save_evidence', { timeout: 240000 }, async t => {
  let cluster, f;
  try { cluster = await startPushCluster('table-save-evidence', { bare: true }); }
  catch (error) { if (/Install the pinned/.test(error.message)) return t.skip('local PostgreSQL binaries not installed'); throw error; }
  const log = console.error;
  try {
    const admin = cluster.admin, db = { exec: text => admin.query(text), query: (text, values) => admin.query(text, values), close() {} };
    await admin.query('create role postgres superuser'); // the production owner; this cluster is thrown away
    f = await setup({ db, save: false }); const { day, activation } = f, one = async (text, values) => (await admin.query(text, values)).rows[0];
    const functions = async () => (await admin.query("select p.oid::regprocedure::text f,md5(pg_get_functiondef(p.oid)) h,p.proacl::text a from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','table_operations_private','pos_open_orders_private') and p.prokind='f' order by 1")).rows;
    const before = await functions(); await admin.query(SAVE_EVIDENCE); const after = new Map((await functions()).map(row => [row.f, row]));
    const pool = await Promise.all(Array.from({ length: 6 }, () => cluster.connect())); for (const client of pool) await client.query('reset role');
    const [app, writer, ...others] = pool, hook = { save: null, fail: false, results: [], drop: null };
    // hook.save runs between the app's last read and its write; what it returns runs while that write is under way.
    f.adapter.rpc = (name, args) => ({ abortSignal: async () => {
      if (name === 'tables_bill_evidence_v3' && hook.fail) return { data: null, error: { code: '57014' } };
      const fields = Object.keys(args), values = Object.values(args).map(v => v && typeof v === 'object' && !(Array.isArray(v) && name.startsWith('tables_bill')) ? JSON.stringify(v) : v);
      let release; if (/confirm|observe/.test(name) && hook.save) { const run = hook.save; hook.save = null; release = await run(); }
      try { const call = app.query(`select public.${name}(${fields.map((k, i) => `${k} => $${i + 1}`).join(',')}) r`, values); call.catch(() => {});
        if (release) await release();
        const data = (await call).rows[0].r; if (hook.drop && data.bills) data.bills = data.bills.filter(bill => bill.id !== hook.drop); hook.results.push([name, data]); return { data, error: null }; }
      catch (error) { hook.results.push([name, error.code]); return { data: null, error: { code: error.code, message: error.message } }; }
    } });
    const observe = async () => { hook.results.length = 0; await quiet(() => f.worker.observeVerifiedPayments()); return hook.results.find(([name]) => name.includes('observe'))?.[1]; };
    const other = BABA_TABLES[4], tile = async (id = tableId, service = f.service) => (await service.readCleaningState()).overview.tables.find(x => x.id === id).state;
    const rows = async () => [await f.count('cleaning_events'), await f.count('payment_observations')], ended = async () => [await f.count('invalidations'), await f.count('auto_invalidations')];
    const confirm = key => f.service.confirmTableCleaning(tableId, 1, { requestId: randomUUID(), businessDate: day, receiptId: key.receiptId, evidenceKey: key.evidenceKey });
    const token = async () => (await f.getDetail()).cleaning.token;
    const active = seconds => admin.query('update table_operations_private.payment_observations o set first_verified_at=clock_timestamp()-make_interval(secs=>$1) where not exists(select 1 from table_operations_private.auto_invalidations i where i.event_id=o.id)', [seconds]);
    const proofs = view => JSON.stringify(view.evidence.get(tableId));
    const started = (await one("select clock_timestamp()-interval '30 minutes' t")).t;
    /** One whole collection through the collector's own functions. Nothing else writes orders here. */
    const commit = async (client, lines, { status = 3, extra = [], only } = {}) => {
      await client.query("update pos_open_orders_private.runs set started_at=clock_timestamp()-interval '10 minutes'; update pos_open_orders_private.sync_state set last_attempt_at=clock_timestamp()-interval '10 minutes',last_success_at=clock_timestamp()-interval '10 minutes'");
      const run = randomUUID(), owner = randomUUID(), claim = (await client.query('select public.pos_open_orders_claim($1,$2,$3,$4,$5) r', [run, owner, scope, branch, day])).rows[0].r; assert.equal(claim.status, 'collecting', JSON.stringify(claim));
      const order = (orderId, tableName, items, state) => ({ orderId, orderNo: '1', status: state, statusClass: state === 4 ? 'paid_candidate' : 'unknown', orderDate: started, businessDate: day, totalAmount: (items ?? BASE).reduce((sum, l) => sum + l.amount, 0), tableName, lines: items });
      const orders = only ?? [order('paid-order', 'BAR4', lines, status), order('other-order', other.MapObjectName, BASE, 3), ...extra];
      const result = (await client.query('select public.pos_open_orders_commit($1,$2,$3,$4) r', [run, owner, JSON.stringify({ mode: 'full', businessDate: day, selectedCount: orders.length, enumeratedCount: orders.length, total: orders.length, quarantinedCount: 0 }), JSON.stringify(orders)])).rows[0].r;
      assert.equal(result.status, 'committed', JSON.stringify(result));
    };
    const collect = (lines = BASE, options) => commit(admin, lines, options);
    /** Two paid tables whose orders the POS still lists: both are decided by their bills. */
    const reset = async () => {
      await writer.query('rollback'); await admin.query("update pos_open_orders_private.runs set status='failed' where status='collecting'"); // whatever a failed case left open
      await admin.query(`delete from table_operations_private.auto_invalidations; delete from table_operations_private.invalidations; delete from table_operations_private.payment_observations; delete from table_operations_private.cleaning_events;
        delete from pos_sales_receipt_lines; delete from pos_sales_receipts; delete from pos_open_orders_private.orders where order_id='first-order';
        insert into pos_sales_receipts(id,source,branch_id,business_date,payment_status,is_canceled,total_amount,final_amount,receive_amount,is_modified,ref_date,ref_no,raw_json)
         select n,'cukcuk','${branch}','${day}',3,false,100000,100000,0,false,clock_timestamp()-interval '1 minute',n::text,jsonb_build_object('OrderId',case n when 100 then 'paid-order' else 'other-order' end,'TableName',case n when 100 then 'BAR4' else '${other.MapObjectName}' end,'TotalItem',1,'TotalItemAmount',100000,'DiscountAmount',0,'PromotionAmount',0,'PromotionItemsAmount',0) from generate_series(100,101) n;
        ${POS_LINE} select n-99,n,'cukcuk','beer','beer',1,100000,100000,100000,0,false,'{"OrderDetailID":"beer"}' from generate_series(100,101) n`);
      await collect(); assert.deepEqual([await tile(), await tile(other.MapObjectID)], ['paid', 'paid']);
    };
    /** Every way the evidence of one bill and its order can change. again: a collection with these lines for that order. */
    const changesOf = (receipt, line, again) => {
      const extra = source => `${POS_LINE} values(900,${receipt},${source},null,'Extra',1,1,1,1,0,false,'{}')`, manual = extra("'manual'");
      return { 'other source: inserted': [manual], 'other source: changed': ['update pos_sales_receipt_lines set quantity=2 where id=900', manual], 'other source: deleted': ['delete from pos_sales_receipt_lines where id=900', manual], 'no source: inserted': [extra('null')],
        'POS line: inserted': [extra("'cukcuk'")], 'POS line: changed': [`update pos_sales_receipt_lines set quantity=2 where id=${line}`], 'POS line: deleted': [`delete from pos_sales_receipt_lines where id=${line}`],
        'bill canceled': [`update pos_sales_receipts set payment_status=5,is_canceled=true where id=${receipt}`], 'bill issued again': [`update pos_sales_receipt_lines set is_excluded=true where id=${line}; ${extra("'cukcuk'")}`],
        'item ordered, by a collection': [client => again(client, [...BASE, posLine('wine')])], 'item replaced, by a collection': [client => again(client, [posLine('wine')])] };
    };
    const changes = changesOf(100, 1, commit), manual = changes['other source: inserted'][0];
    const waiting = async client => { for (let i = 0; i < 400; i++) { if ((await admin.query("select 1 from pg_stat_activity where pid=$1 and wait_event_type='Lock'", [client.processID])).rows.length) return true; await delay(3); } return false; };
    const apply = (client, change) => typeof change === 'function' ? change(client) : client.query(change);
    const between = change => async () => { await apply(admin, change); };
    /** The change began first and is still open when the save asks for its locks. */
    const during = (change, end = 'commit') => async () => { await writer.query('begin'); await apply(writer, change); return async () => { const waited = await waiting(app); await writer.query(end); assert.ok(waited, 'the save never waited for the writer'); }; };

    const neverSaved = async (name, change, start) => {
      for (const timing of [between, during]) {
        await start(); const key = await token(); assert.ok(key); hook.save = timing(change);
        await assert.rejects(() => confirm(key), /CLEANING_STALE/); assert.equal(hook.save, null); assert.deepEqual(await rows(), [0, 0]);
        await start(); hook.save = timing(change); const answer = await observe(); assert.equal(hook.save, null);
        // Only the changed table is left out; a POS change refuses the whole outdated snapshot, as before.
        if (/source/.test(name)) { assert.deepEqual(answer, { saved: 1, enabled: true, skipped: 1 }); assert.equal((await one('select table_id from table_operations_private.payment_observations')).table_id, other.MapObjectID); assert.deepEqual(await rows(), [0, 1]); }
        else { assert.ok(['PT409', '55P03'].includes(answer), JSON.stringify(answer)); assert.deepEqual(await rows(), [0, 0]); }
      }
      await start(); hook.save = during(change, 'rollback'); assert.equal((await confirm(await token())).saved, true); assert.deepEqual(await rows(), [1, 0]); // taken back: saved
    };

    await t.test('migration: only the two context wrappers changed; service role only; never twice', async () => {
      assert.deepEqual(before.filter(row => after.get(row.f).h !== row.h || after.get(row.f).a !== row.a).map(row => row.f.replace(/\(.*/, '')), ['tables_auto_context_v2', 'tables_cleaning_context_v2']);
      const added = [...after.keys()].filter(name => !before.some(row => row.f === name)); assert.equal(added.length, 13);
      for (const name of [...added, 'table_operations_private.bill_evidence_version_v1(bigint)']) for (const role of ['service_role', 'authenticated', 'anon'])
        assert.equal((await one('select has_function_privilege($1,$2,$3) ok', [role, name, 'EXECUTE'])).ok, role === 'service_role' && /confirm_v2|payments_v2/.test(name), `${role} ${name}`);
      await assert.rejects(admin.query(SAVE_EVIDENCE), /source_mismatch/); await admin.query('rollback');
    });

    for (const [name, [change, first]] of Object.entries(changes)) await t.test(`${name}: no row when it lands between read and save, nor when the save waits for it`, async () => {
      await neverSaved(name, change, async () => { await reset(); if (first) await admin.query(`${first}; update pos_sales_receipts set is_modified=true where id=100`); assert.equal(await tile(), 'paid'); });
    });

    await t.test('the save first, the change waits: it then ends the saved cleaning and timer of that table only', async () => {
      await reset(); const answer = await observe(); assert.deepEqual([answer.saved, answer.skipped], [2, 0]); await active(16 * 60); assert.equal(await tile(), 'idle');
      const view = await f.service.readCleaningState(), key = view.context.keys[tableId]; await writer.query('begin');
      await writer.query('select public.tables_cleaning_confirm_v2($1,$2,$3,1,$4,100,$5,$6,$7,$8)', [scope, day, tableId, randomUUID(), key.evidenceKey, JSON.stringify(view.context.snapshot), JSON.stringify(view.context.receipts), proofs(view)]);
      const change = others[0].query(`update pos_sales_receipts set is_modified=true where id=100; ${manual}`), waited = await waiting(others[0]); await writer.query('commit'); await change; assert.ok(waited);
      assert.deepEqual(await ended(), [1, 1]); assert.deepEqual([await tile(), await tile(other.MapObjectID)], ['paid', 'idle']);
    });

    await t.test('direct calls with an old key, old snapshot, missing or foreign evidence, or another day save nothing', async () => {
      await reset(); const view = await f.service.readCleaningState(), key = view.context.keys[tableId], good = view.evidence.get(tableId), [proof] = good;
      const call = (change = {}) => { const a = { day, key: key.evidenceKey, snapshot: view.context.snapshot, receipts: view.context.receipts, evidence: good, ...change };
        return admin.query('select public.tables_cleaning_confirm_v2($1,$2,$3,1,$4,100,$5,$6,$7,$8)', [scope, a.day, tableId, randomUUID(), a.key, JSON.stringify(a.snapshot), JSON.stringify(a.receipts), JSON.stringify(a.evidence)]); };
      const yesterday = (await one('select ($1::date-1)::text d', [day])).d;
      for (const evidence of [null, 'x', [null], [{ ...proof, evidence: null }], [{ ...proof, receiptId: '100' }]]) await assert.rejects(call({ evidence }), error => error.code === '22023', JSON.stringify(evidence));
      for (const change of [{ evidence: [] }, { evidence: [{ ...proof, evidence: 'x' }] }, { evidence: [proof, proof] }, { evidence: [...good, ...view.evidence.get(other.MapObjectID)] }, { evidence: view.evidence.get(other.MapObjectID) }, { key: 'f'.repeat(32) }, { snapshot: {} }, { receipts: [] }, { day: yesterday }]) await assert.rejects(call(change), error => error.code === 'PT409', JSON.stringify(change));
      const batch = (evidence, id = 100) => admin.query('select public.tables_observe_payments_v2($1,$2,$3,$4,$5,$6) r', [scope, day, activation, JSON.stringify([{ tableId, receiptId: id, autoKey: key.autoKey, evidence }]), JSON.stringify(view.context.snapshot), JSON.stringify(view.context.receipts)]);
      for (const evidence of [[], [{ ...proof, evidence: 'x' }], [proof, proof]]) assert.equal((await batch(evidence)).rows[0].r.skipped, 1);
      for (const [evidence, id] of [[undefined, 100], [null, 100], [1, 100], [good, '100']]) await assert.rejects(batch(evidence, id), error => error.code === '22023');
      await collect(); await assert.rejects(call(), error => error.code === 'PT409'); await assert.rejects(batch(good), error => error.code === 'PT409'); assert.deepEqual(await rows(), [0, 0]); // after the next collection
    });

    await t.test('double clicks and repeated observers: one row each', async () => {
      await reset(); const view = await f.service.readCleaningState(), key = view.context.keys[tableId], request = randomUUID();
      const clicks = await Promise.all(others.map((client, i) => client.query('select public.tables_cleaning_confirm_v2($1,$2,$3,1,$4,100,$5,$6,$7,$8) r', [scope, day, tableId, i ? request : randomUUID(), key.evidenceKey, JSON.stringify(view.context.snapshot), JSON.stringify(view.context.receipts), proofs(view)]).then(r => r.rows[0].r.eventId, error => error.code)));
      assert.equal(await f.count('cleaning_events'), 1, String(clicks)); assert.equal(new Set(clicks).size, 1, String(clicks));
      assert.equal((await observe()).saved, 2); assert.equal(await observe(), undefined); assert.equal(await f.count('payment_observations'), 2);
    });

    await t.test('D-1: listed before its bill: shown as paid, not saved until the next collection', async () => {
      await reset(); await admin.query("update pos_sales_receipts set ref_date=(select max(observed_at) from pos_open_orders_private.orders) where id=100"); // the same moment
      const { cleaning } = await f.getDetail(); assert.deepEqual([await tile(), cleaning.enabled, cleaning.reason, cleaning.token], ['paid', false, 'ending_pending', undefined]);
      const view = await f.service.readCleaningState(), key = view.context.keys[tableId]; await assert.rejects(() => confirm(key), /CLEANING_STALE/);
      const { v } = await one('select table_operations_private.bill_evidence_version_v1(100) v'), sent = JSON.stringify([{ receiptId: 100, evidence: v }]);
      await assert.rejects(admin.query('select public.tables_cleaning_confirm_v2($1,$2,$3,1,$4,100,$5,$6,$7,$8)', [scope, day, tableId, randomUUID(), key.evidenceKey, JSON.stringify(view.context.snapshot), JSON.stringify(view.context.receipts), sent]), error => error.code === 'PT409');
      assert.equal((await observe()).saved, 1); assert.deepEqual(await rows(), [0, 1]); // the other table only
      await collect([posLine('wine')]); assert.equal(await tile(), 'unknown'); await observe(); assert.deepEqual(await rows(), [0, 1]); // swapped while the bill was printed
      await collect(); assert.equal((await f.getDetail()).cleaning.enabled, true); assert.equal((await observe()).saved, 1);
      await reset(); await collect(null, { status: 4 }); await admin.query('update pos_sales_receipts set ref_date=clock_timestamp() where id=100'); assert.equal((await f.getDetail()).cleaning.enabled, true); // ended in the POS
    });

    await t.test('D-2: a changed order ends its timer and cleaning for good; a gap or an unchanged collection does not', async () => {
      await reset(); await observe(); assert.equal((await confirm(await token())).saved, true); await active(16 * 60);
      const both = async () => [await tile(), await tile(other.MapObjectID)]; assert.deepEqual(await both(), ['idle', 'idle']);
      await collect(); await collect([posLine('beer', 1, 100000, { lineStatus: 3 })]); assert.deepEqual([await both(), await ended()], [['idle', 'idle'], [0, 0]]);
      // A failed bill read, then a collection without lines: unknown, no write, and afterwards the same timer.
      const written = await rows(); hook.fail = true; await collect(); assert.equal(await quiet(() => tile(tableId, f.newInstance())), 'unknown'); hook.fail = false; assert.deepEqual([await both(), await ended(), await rows()], [['idle', 'idle'], [0, 0], written]);
      await collect(null); assert.equal(await tile(), 'unknown'); await collect(); assert.deepEqual([await both(), await ended(), await rows()], [['idle', 'idle'], [0, 0], written]);
      for (const [name, lines] of Object.entries({ added: [...BASE, posLine('wine')], replaced: [posLine('wine')], free: [...BASE, posLine('gift', 1, 0)], cheaper: [posLine('beer', 1, 50000)] })) {
        const was = await ended(); await collect(lines); assert.equal(await tile(), 'unknown', name); assert.equal((await ended())[1], was[1] + 1, name);
        await observe(); await collect(); assert.deepEqual(await both(), ['paid', 'idle'], name); // changed back: a new wait
        assert.equal((await observe()).saved, 1, name);
        for (const [seconds, expected] of [[14 * 60 + 58, 'paid'], [15 * 60, 'idle']]) { await active(seconds); assert.equal(await tile(), expected, `${name} ${seconds}`); }
        assert.equal(await tile(tableId, f.newInstance()), 'idle'); await active(16 * 60);
      }
      assert.equal((await ended())[0], 1);
    });

    await t.test('D-2: another active bill of the same order under another table ends the timer, also once it is gone', async () => {
      await reset(); await observe(); await active(16 * 60); assert.equal(await tile(), 'idle');
      await admin.query(`insert into pos_sales_receipts select (jsonb_populate_record(r,jsonb_build_object('id',102,'ref_no','102','raw_json',r.raw_json||'{"TableName":"17"}'))).* from pos_sales_receipts r where id=100`);
      assert.equal(await tile(), 'unknown'); await admin.query('delete from pos_sales_receipts where id=102'); assert.deepEqual([await tile(), await tile(other.MapObjectID)], ['paid', 'idle']);
    });

    // FIX-02: two finished parties at one table. Both bills decide, only the later one (100) has the keys.
    const second = (lines = BASE, more = {}) => ({ orderId: 'first-order', orderNo: '3', status: 3, statusClass: 'unknown', orderDate: started, businessDate: day, totalAmount: (lines ?? BASE).reduce((sum, l) => sum + l.amount, 0), tableName: 'BAR4', lines, ...more });
    const again = (client, lines, more) => commit(client, BASE, { extra: [second(lines, more)] }), collectBoth = (lines, more) => again(admin, lines, more);
    const earlierBill = () => admin.query(`insert into pos_sales_receipts select (jsonb_populate_record(r,jsonb_build_object('id',102,'ref_no','102','ref_date',r.ref_date-interval '1 minute','raw_json',r.raw_json||'{"OrderId":"first-order"}'))).* from pos_sales_receipts r where id=100;
        ${POS_LINE} values(3,102,'cukcuk','beer','beer',1,100000,100000,100000,0,false,'{"OrderDetailID":"beer"}')`);
    const resetBoth = async first => {
      await reset(); await earlierBill();
      if (first) await admin.query(`${first}; update pos_sales_receipts set is_modified=true where id=102`);
      await collectBoth(); assert.deepEqual([await tile(), await tile(other.MapObjectID)], ['paid', 'paid']);
    };
    const states = async () => [await tile(), await tile(other.MapObjectID)];

    await t.test('FIX-02: two paid orders at one table: paid, cleaned and observed once, each bill proven', async () => {
      await resetBoth(); const view = await f.service.readCleaningState(); assert.deepEqual([view.context.keys[tableId].receiptId, view.evidence.get(tableId).map(x => x.receiptId)], [100, [100, 102]]);
      assert.equal((await observe()).saved, 2); assert.equal((await confirm(await token())).saved, true); assert.deepEqual([await states(), await rows()], [['idle', 'paid'], [1, 2]]);
    });

    for (const [name, [change, first]] of Object.entries(changesOf(102, 3, again))) await t.test(`FIX-02, the earlier bill of the table, ${name}: no row, before the save or while it waits`, () =>
      neverSaved(name, change, () => resetBoth(first)));

    await t.test('FIX-02: a list of proofs that is not exactly the database\'s own is refused', async () => {
      await resetBoth(); await collectBoth(); const view = await f.service.readCleaningState(), key = view.context.keys[tableId], good = view.evidence.get(tableId), foreign = view.evidence.get(other.MapObjectID);
      const args = [JSON.stringify(view.context.snapshot), JSON.stringify(view.context.receipts)];
      const clean = evidence => admin.query('select public.tables_cleaning_confirm_v2($1,$2,$3,1,$4,100,$5,$6,$7,$8)', [scope, day, tableId, randomUUID(), key.evidenceKey, ...args, JSON.stringify(evidence)]);
      const batch = async evidence => (await one('select public.tables_observe_payments_v2($1,$2,$3,$4,$5,$6) r', [scope, day, activation, JSON.stringify([{ tableId, receiptId: 100, autoKey: key.autoKey, evidence }]), ...args])).r;
      const wrong = { 'earlier bill missing': good.slice(0, 1), 'latest bill missing': good.slice(1), none: [], doubled: [...good, good[1]], 'one twice, one missing': [good[0], good[0]], 'another table\'s added': [...good, ...foreign], 'another table\'s instead': [good[0], foreign[0]],
        'unknown bill added': [...good, { receiptId: 999, evidence: 'x' }], 'hashes swapped': [{ ...good[0], evidence: good[1].evidence }, { ...good[1], evidence: good[0].evidence }], 'old hash': [good[0], { ...good[1], evidence: 'f'.repeat(32) }] };
      for (const [name, evidence] of Object.entries(wrong)) { await assert.rejects(clean(evidence), error => error.code === 'PT409', name); assert.deepEqual(await batch(evidence), { saved: 0, enabled: true, skipped: 1 }, name); }
      assert.deepEqual(await rows(), [0, 0]); assert.equal((await batch([...good].reverse())).saved, 1); await clean(good); assert.deepEqual(await rows(), [1, 1]); // the order of the list says nothing
    });

    await t.test('FIX-02: the bill of one of the two orders cannot be read: only this table is held', async () => {
      await resetBoth(); const fresh = f.newInstance(), key = await token(); hook.drop = 102;
      assert.deepEqual([await quiet(() => tile(tableId, fresh)), await tile(other.MapObjectID, fresh)], ['unknown', 'paid']);
      await assert.rejects(() => confirm(key), /CLEANING_STALE/); assert.equal((await observe()).saved, 1); assert.deepEqual(await rows(), [0, 1]);
      hook.drop = null; assert.equal(await tile(tableId, fresh), 'paid'); assert.equal((await observe()).saved, 1); assert.equal((await confirm(key)).saved, true);
    });

    await t.test('FIX-02: the earlier order not seen since its bill: paid is shown, nothing rests on it until the next collection', async () => {
      const unseen = () => admin.query("update pos_open_orders_private.orders set observed_at=(select ref_date from pos_sales_receipts where id=102) where order_id='first-order'"); // the same moment
      await resetBoth(); await observe(); await active(16 * 60); assert.deepEqual(await states(), ['idle', 'idle']);
      await unseen(); assert.deepEqual(await states(), ['paid', 'idle']); await collectBoth(); assert.deepEqual([await states(), await ended()], [['idle', 'idle'], [0, 0]]); // no change of the order: the same timer
      await resetBoth(); await unseen(); const { cleaning } = await f.getDetail(); assert.deepEqual([await tile(), cleaning.enabled, cleaning.reason, cleaning.token], ['paid', false, 'ending_pending', undefined]);
      const view = await f.service.readCleaningState(), key = view.context.keys[tableId]; await assert.rejects(() => confirm(key), /CLEANING_STALE/);
      const both = JSON.stringify((await admin.query('select id "receiptId",table_operations_private.bill_evidence_version_v1(id) evidence from pos_sales_receipts where id in(100,102) order by id')).rows.map(x => ({ ...x, receiptId: Number(x.receiptId) })));
      for (const evidence of [both, proofs(view)]) await assert.rejects(admin.query('select public.tables_cleaning_confirm_v2($1,$2,$3,1,$4,100,$5,$6,$7,$8)', [scope, day, tableId, randomUUID(), key.evidenceKey, JSON.stringify(view.context.snapshot), JSON.stringify(view.context.receipts), evidence]), error => error.code === 'PT409');
      assert.equal((await observe()).saved, 1); assert.deepEqual(await rows(), [0, 1]);
      await collectBoth(); assert.equal((await f.getDetail()).cleaning.enabled, true); assert.equal((await observe()).saved, 1); assert.equal((await confirm(await token())).saved, true);
    });

    await t.test('FIX-02: an order the POS finished proves its own end: not held, not sent, its items no longer matter', async () => {
      await resetBoth(); await collectBoth(null, { status: 4, tableName: null, statusClass: 'paid_candidate' }); await admin.query("update pos_open_orders_private.orders set observed_at=observed_at-interval '5 minutes' where order_id='first-order'");
      const view = await f.service.readCleaningState(); assert.deepEqual(view.evidence.get(tableId).map(x => x.receiptId), [100]); assert.equal((await f.getDetail()).cleaning.enabled, true); await observe(); assert.equal((await confirm(await token())).saved, true);
      await collectBoth(null, { status: 4, tableName: null, statusClass: 'paid_candidate', totalAmount: 1 }); await admin.query(changesOf(102, 3)['other source: inserted'][0]); assert.deepEqual(await ended(), [0, 0]);
    });

    await t.test('FIX-02: a change of the earlier order ends timer and cleaning for good, also once it is back; a gap does not', async () => {
      await resetBoth(); await observe(); assert.equal((await confirm(await token())).saved, true); await active(16 * 60); assert.deepEqual(await states(), ['idle', 'idle']);
      await collectBoth(); await collectBoth(null); assert.equal(await tile(), 'unknown'); await collectBoth(); hook.fail = true; await collectBoth(); assert.equal(await quiet(() => tile(tableId, f.newInstance())), 'unknown'); hook.fail = false;
      assert.deepEqual([await states(), await ended()], [['idle', 'idle'], [0, 0]]);
      const option = posLine('cheese', 1, 0, { parentDetailId: 'beer', additionId: 'cheese', itemId: null, isOption: true });
      let times = 0; const restart = async (name, change, restore) => {
        await change(); assert.notEqual(await tile(), 'idle', name); await observe(); await restore(); assert.deepEqual(await states(), ['paid', 'idle'], name); assert.equal((await ended())[1], ++times, name);
        assert.equal((await observe()).saved, 1, name); for (const [seconds, expected] of [[14 * 60 + 58, 'paid'], [15 * 60, 'idle']]) { await active(seconds); assert.equal(await tile(), expected, `${name} ${seconds}`); }
        assert.equal(await tile(tableId, f.newInstance()), 'idle'); await active(16 * 60);
      };
      for (const [name, lines] of Object.entries({ added: [...BASE, posLine('wine')], 'replaced at the same price': [posLine('wine')], 'free item': [...BASE, posLine('gift', 1, 0)], 'free option': [...BASE, option], 'another quantity': [posLine('beer', 2, 100000)], cheaper: [posLine('beer', 1, 50000)] }))
        await restart(name, () => collectBoth(lines), () => collectBoth());
      const bill = { 'bill canceled, then valid again': ['update pos_sales_receipts set payment_status=5,is_canceled=true where id=102', 'update pos_sales_receipts set payment_status=3,is_canceled=false where id=102'],
        'issued again and back': ['update pos_sales_receipt_lines set is_excluded=true where id=3', 'update pos_sales_receipt_lines set is_excluded=false where id=3'],
        'second bill under another table, then gone': [`insert into pos_sales_receipts select (jsonb_populate_record(r,jsonb_build_object('id',103,'ref_no','103','raw_json',r.raw_json||'{"TableName":"17"}'))).* from pos_sales_receipts r where id=102`, 'delete from pos_sales_receipts where id=103'] };
      for (const [name, [change, restore]] of Object.entries(bill)) await restart(name, () => admin.query(change), () => admin.query(restore));
      // A line added in the app and removed again, unseen by any read in between.
      await admin.query(changesOf(102, 3)['other source: inserted'][0]); await admin.query('delete from pos_sales_receipt_lines where id=900'); assert.deepEqual([await states(), (await ended())[1]], [['paid', 'idle'], times + 1]);
      assert.equal((await ended())[0], 1);
    });

    await t.test('FIX-02: the same order ID at another branch or on another day ends nothing; the next day still counts', async () => {
      const copy = (id, from, branchId, days) => `insert into pos_sales_receipts select (jsonb_populate_record(r,jsonb_build_object('id',${id},'ref_no','${id}','branch_id',${branchId},'business_date',r.business_date+${days},'raw_json',r.raw_json||'{"TableName":"17"}'))).* from pos_sales_receipts r where id=${from}`;
      const own = `'${branch}'`, far = "'another-branch'";
      for (const from of [100, 102]) {
        await resetBoth(); await observe(); assert.equal((await confirm(await token())).saved, true); await active(16 * 60); assert.deepEqual(await states(), ['idle', 'idle']);
        for (const [place, days] of [[far, 0], [far, 1], [own, -1], [own, -30], [own, 2]]) {
          await admin.query(copy(110, from, place, days)); await admin.query(`${POS_LINE} values(910,110,'manual',null,'Extra',1,1,1,1,0,false,'{}')`);
          await admin.query('update pos_sales_receipt_lines set quantity=2 where id=910; update pos_sales_receipts set total_amount=1 where id=110; update pos_sales_receipts set payment_status=5,is_canceled=true where id=110; delete from pos_sales_receipt_lines where id=910; delete from pos_sales_receipts where id=110');
          assert.deepEqual([await states(), await ended()], [['idle', 'idle'], [0, 0]], `${from} ${place} ${days}`);
        }
        await admin.query(copy(110, from, far, 0)); await admin.query(`update pos_sales_receipts set branch_id=${own} where id=110`); await admin.query(`update pos_sales_receipts set branch_id=${far} where id=110; delete from pos_sales_receipts where id=110`);
        assert.deepEqual([await states(), await ended()], [['paid', 'idle'], [1, 1]], `${from}: moved here and away`);
        await resetBoth(); await observe(); await active(16 * 60); await admin.query(copy(110, from, own, 1)); assert.equal(await tile(), 'unknown'); await admin.query('delete from pos_sales_receipts where id=110'); assert.deepEqual([await states(), await ended()], [['paid', 'idle'], [0, 1]], `${from}: next day`);
      }
    });

    await t.test('FIX-02, previous app: its timers and cleanings rest on both orders too', async () => {
      await resetBoth(); const view = (await one('select public.tables_auto_context_v2($1,$2,$3) r', [scope, day, activation])).r, key = view.keys[tableId], args = [JSON.stringify(view.snapshot), JSON.stringify(view.receipts)];
      await one('select public.tables_observe_payments_v1($1,$2,$3,$4,$5,$6) r', [scope, day, activation, JSON.stringify([{ tableId, receiptId: 100, autoKey: key.autoKey }]), ...args]);
      await one('select public.tables_cleaning_confirm_v1($1,$2,$3,1,$4,100,$5,$6,$7) r', [scope, day, tableId, randomUUID(), key.evidenceKey, ...args]);
      await collectBoth([posLine('wine')]); await collectBoth(); assert.deepEqual(await ended(), [1, 1]);
    });

    // FIX-03. A copy of a bill of this order: where it lies, whether it counts.
    const billCopy = (id, from, { table = '17', canceled = false, status = canceled ? 5 : 3, branchId = branch, days = 0, orderId, minutes = 5 } = {}) => `insert into pos_sales_receipts select (jsonb_populate_record(r,jsonb_build_object('id',${id},'ref_no','${id}','branch_id','${branchId}','business_date',r.business_date+${days},'payment_status',${status},'is_canceled',${canceled},
      'ref_date',r.ref_date-interval '${minutes} minutes','raw_json',r.raw_json||'{"TableName":"${table}"${orderId ? `,"OrderId":"${orderId}"` : ''}}'))).* from pos_sales_receipts r where id=${from}`;
    const expired = async () => { await active(16 * 60); assert.deepEqual([await states(), await ended()], [['idle', 'idle'], [0, 0]]); };
    const saveV1 = async () => { const view = (await one('select public.tables_auto_context_v2($1,$2,$3) r', [scope, day, activation])).r, args = [JSON.stringify(view.snapshot), JSON.stringify(view.receipts)];
      await one('select public.tables_observe_payments_v1($1,$2,$3,$4,$5,$6) r', [scope, day, activation, JSON.stringify([tableId, other.MapObjectID].map(id => ({ tableId: id, receiptId: view.keys[id].receiptId, autoKey: view.keys[id].autoKey }))), ...args]);
      await one('select public.tables_cleaning_confirm_v1($1,$2,$3,1,$4,100,$5,$6,$7) r', [scope, day, tableId, randomUUID(), view.keys[tableId].evidenceKey, ...args]); };
    const saveV2 = async () => { assert.equal((await observe()).saved, 2); assert.equal((await confirm(await token())).saved, true); };
    const finished = { status: 4, tableName: null, statusClass: 'paid_candidate' };
    const endings = { 'never collected': [() => collect()], 'never collected, previous app': [() => collect(), saveV1], 'finished in the POS': [() => collectBoth(null, finished)],
      'no longer listed, closed by its own bill': [async () => { await collectBoth(); await collectBoth(BASE, { closureReceiptId: 102 }); }, saveV2, () => collectBoth(BASE, { closureReceiptId: 102 })] };
    for (const [name, [arrange, save = saveV2, again = arrange]] of Object.entries(endings)) await t.test(`FIX-03, earlier bill, its order ${name}: another bill of that order elsewhere ends timer and cleaning for good`, async () => {
      for (const [how, restore] of Object.entries({ deleted: 'delete from pos_sales_receipts where id=103', canceled: 'update pos_sales_receipts set payment_status=5,is_canceled=true where id=103' })) {
        await reset(); await earlierBill(); await arrange(); assert.deepEqual(await states(), ['paid', 'paid']); await save(); await expired();
        // Not held and not compared: collected again, and an item of that old bill changed.
        await again(); await admin.query('update pos_sales_receipt_lines set quantity=2 where id=3'); await admin.query('update pos_sales_receipt_lines set quantity=1 where id=3'); await expired();
        // An order the POS finished names no table any more; with two bills the whole board waits, as before.
        await admin.query(billCopy(103, 102)); assert.deepEqual([await states(), await ended()], [['unknown', name.startsWith('finished') ? 'unknown' : 'idle'], [1, 1]], how); assert.equal((await f.getDetail()).cleaning.enabled, false);
        await admin.query(restore); assert.deepEqual([await states(), await ended()], [['paid', 'idle'], [1, 1]], how);
        assert.deepEqual((await f.service.readCleaningState()).evidence.get(tableId).map(x => x.receiptId), [100]);
        assert.equal((await observe()).saved, 1); for (const [seconds, expected] of [[14 * 60 + 59, 'paid'], [15 * 60, 'idle']]) { await active(seconds); assert.equal(await tile(), expected, `${how} ${seconds}`); }
        await active(60); assert.equal(await tile(), 'paid'); assert.equal((await confirm(await token())).saved, true); assert.deepEqual([await tile(), await rows(), await ended()], ['idle', [2, 3], [1, 1]]); // cleaned anew
      }
    });
    await t.test('FIX-03, earlier bill, its order never collected: another bill of it lands before the save or while it waits: no row', () =>
      neverSaved('another bill', billCopy(103, 102), async () => { await reset(); await earlierBill(); await collect(); assert.equal(await tile(), 'paid'); }));

    await t.test('FIX-03: items of a bill that no longer counts end nothing; those of one that does still end its table only', async () => {
      const line = (id, receipt) => `${POS_LINE} values(${id},${receipt},'cukcuk','wine','wine',1,1,1,1,0,false,'{}')`, move = (id, to) => `update pos_sales_receipt_lines set receipt_id=${to} where id=${id}`;
      const inactive = { 'canceled (5)': { canceled: true }, 'canceled (4)': { status: 4 }, 'marked canceled only': { canceled: true, status: 3 } };
      for (const from of [100, 102]) for (const [name, state] of Object.entries(inactive)) {
        await resetBoth(); await admin.query(`${billCopy(104, from, { ...state, table: 'BAR4' })}; ${line(904, 104)}`); await saveV2(); await expired();
        for (const change of [line(905, 104), 'update pos_sales_receipt_lines set quantity=3 where receipt_id=104', "update pos_sales_receipt_lines set source='manual' where id=905", 'delete from pos_sales_receipt_lines where receipt_id=104']) { await admin.query(change); assert.deepEqual([await states(), await ended()], [['idle', 'idle'], [0, 0]], `${from} ${name}: ${change}`); }
      }
      // Lines moved between bills: each side counts by its own bill.
      const start = async () => { await resetBoth(); await admin.query([billCopy(104, 102, { canceled: true, table: 'BAR4' }), billCopy(105, 102, { canceled: true, minutes: 6 }), billCopy(106, 102, { branchId: 'another-branch' }), billCopy(107, 102, { days: -1 }), billCopy(108, 102, { orderId: 'someone-else', table: 'takeaway' }),
        line(903, 102), ...[104, 105, 106, 107, 108].map(id => line(id + 800, id)), 'update pos_sales_receipt_lines set is_excluded=true where id=903'].join(';')); await saveV2(); await expired(); };
      await start(); for (const [id, to] of [[904, 105], [905, 104], [906, 105], [907, 104], [908, 105], [905, 108], [904, 107], [904, 106]]) { await admin.query(move(id, to)); assert.deepEqual([await states(), await ended()], [['idle', 'idle'], [0, 0]], `${id} to ${to}`); }
      for (const [name, change, back] of [['from a canceled bill', move(904, 102), move(904, 104)], ['to a canceled bill', move(903, 104), move(903, 102)], ['from another branch', move(906, 102), move(906, 106)], ['to another day', move(903, 107), move(903, 102)], ['changed', 'update pos_sales_receipt_lines set quantity=9 where id=3', 'update pos_sales_receipt_lines set quantity=1 where id=3'],
        ['added', line(909, 102), 'delete from pos_sales_receipt_lines where id=909']]) {
        await start(); await admin.query(change); assert.deepEqual(await ended(), [1, 1], name); await admin.query(back); assert.deepEqual([await states(), await ended()], [['paid', 'idle'], [1, 1]], name);
      }
    });

    await t.test('FIX-03: canceled, changed while canceled, then valid or issued again: the old timer and cleaning never return', async () => {
      const cancel = 'update pos_sales_receipts set payment_status=5,is_canceled=true where id=102', items = ['update pos_sales_receipt_lines set quantity=2 where id=3', 'update pos_sales_receipt_lines set quantity=1 where id=3'];
      for (const [name, steps] of Object.entries({ 'valid again': [cancel, ...items, 'update pos_sales_receipts set payment_status=3,is_canceled=false where id=102'],
        'issued again as another bill': [cancel, ...items, `${billCopy(109, 102, { table: 'BAR4', minutes: 0 })}; ${POS_LINE} values(919,109,'cukcuk','beer','beer',1,100000,100000,100000,0,false,'{"OrderDetailID":"beer"}')`],
        'in one transaction': [[cancel, ...items, 'update pos_sales_receipts set payment_status=3,is_canceled=false where id=102'].join(';')] })) {
        await resetBoth(); await saveV2(); await expired(); for (const step of steps) await admin.query(step);
        assert.deepEqual([await states(), await ended()], [['paid', 'idle'], [1, 1]], name); assert.equal((await observe()).saved, 1); assert.equal(await tile(), 'paid'); assert.equal((await f.getDetail()).cleaning.enabled, true);
      }
      // Two connections: an item changes while the cancellation is not committed yet.
      await resetBoth(); await saveV2(); await expired(); await writer.query('begin'); await writer.query(cancel); const item = others[0].query(items[0]), waited = await waiting(others[0]); await writer.query('commit'); await item; assert.ok(waited); await admin.query(`${items[1]}; update pos_sales_receipts set payment_status=3,is_canceled=false where id=102`);
      assert.deepEqual([await states(), await ended()], [['paid', 'idle'], [1, 1]]);
    });

    await t.test('previous app on the new database: v1 saves as before, and its timers end with a change too', async () => {
      await reset(); const view = (await one('select public.tables_auto_context_v2($1,$2,$3) r', [scope, day, activation])).r, key = view.keys[tableId], args = [JSON.stringify(view.snapshot), JSON.stringify(view.receipts)];
      assert.deepEqual((await one('select public.tables_observe_payments_v1($1,$2,$3,$4,$5,$6) r', [scope, day, activation, JSON.stringify([{ tableId, receiptId: 100, autoKey: key.autoKey }]), ...args])).r, { saved: 1, enabled: true });
      assert.equal((await one('select public.tables_cleaning_confirm_v1($1,$2,$3,1,$4,100,$5,$6,$7) r', [scope, day, tableId, randomUUID(), key.evidenceKey, ...args])).r.saved, true);
      await collect([...BASE, posLine('wine')]); await collect(); assert.deepEqual(await ended(), [1, 1]);
    });

    await t.test('cost', async () => {
      await reset(); await observe(); const ms = {}, timed = async (name, run) => { const start = performance.now(); await run(); (ms[name] ??= []).push(performance.now() - start); };
      const many = Array.from({ length: 118 }, (_, i) => ({ orderId: `o${i}`, orderNo: '2', status: 4, statusClass: 'paid_candidate', orderDate: started, businessDate: day, totalAmount: 1, tableName: null, lines: null }));
      for (const name of ['collect', 'collect_without_hook', 'collect']) { await admin.query(`alter table pos_open_orders_private.orders ${name === 'collect' ? 'enable' : 'disable'} trigger tables_order_content_invalidation`); for (let i = 0; i < 8; i++) await timed(name, () => collect(BASE, { extra: many })); }
      const view = await f.service.readCleaningState(), key = view.context.keys, args = [JSON.stringify(view.context.snapshot), JSON.stringify(view.context.receipts)];
      const tables = JSON.stringify([[tableId, 100], [other.MapObjectID, 101]].map(([id, receiptId]) => ({ tableId: id, receiptId, autoKey: key[id].autoKey, evidence: view.evidence.get(id) })));
      for (let i = 0; i < 20; i++) for (const v of ['v1', 'v2']) {
        await timed(`observe_${v}`, () => admin.query(`select public.tables_observe_payments_${v}($1,$2,$3,$4,$5,$6)`, [scope, day, activation, tables, ...args])); await admin.query('begin');
        await timed(`confirm_${v}`, () => admin.query(`select public.tables_cleaning_confirm_${v}($1,$2,$3,1,$4,100,$5,$6,$7${v === 'v2' ? ',$8' : ''})`, [scope, day, tableId, randomUUID(), key[tableId].evidenceKey, ...args, ...(v === 'v2' ? [proofs(view)] : [])])); await admin.query('rollback'); }
      t.diagnostic(`[p50, p95] ms, 120 orders: ${JSON.stringify(Object.fromEntries(Object.entries(ms).map(([name, all]) => { all.sort((a, b) => a - b); return [name, [0.5, 0.95].map(p => Number(all[Math.floor((all.length - 1) * p)].toFixed(2)))]; })))}`);
      // [paid orders still listed, tables they sit at]: every bill of five lines has to be proven.
      for (const [orders, tables] of [[1, 1], [2, 1], [27, 27], [54, 27], [64, 27]]) {
        await admin.query(`delete from table_operations_private.auto_invalidations; delete from table_operations_private.invalidations; delete from table_operations_private.payment_observations; delete from table_operations_private.cleaning_events; delete from pos_sales_receipt_lines; delete from pos_sales_receipts; delete from pos_open_orders_private.orders;
          insert into pos_sales_receipts(id,source,branch_id,business_date,payment_status,is_canceled,total_amount,final_amount,receive_amount,is_modified,ref_date,ref_no,raw_json)
           select 1000+i,'cukcuk','${branch}','${day}',3,false,100000,100000,0,false,clock_timestamp()-interval '60 seconds'+i*interval '1 millisecond',i::text,jsonb_build_object('OrderId','size'||i,'TableName',(array['${BABA_TABLES.map(x => x.MapObjectName).join("','")}'])[i%${tables}+1],'TotalItem',5,'TotalItemAmount',100000,'DiscountAmount',0,'PromotionAmount',0,'PromotionItemsAmount',0,'Pad',repeat('x',3000)) from generate_series(0,${orders - 1}) i;
          ${POS_LINE} select r.id*10+j,r.id,'cukcuk','m'||j,'m'||j,1,20000,20000,20000,0,false,jsonb_build_object('OrderDetailID','m'||j) from pos_sales_receipts r cross join generate_series(0,4) j`);
        const items = Array.from({ length: 5 }, (_, j) => posLine(`m${j}`, 1, 20000));
        await commit(admin, BASE, { only: Array.from({ length: orders }, (_, i) => ({ orderId: `size${i}`, orderNo: '2', status: 3, statusClass: 'unknown', orderDate: started, businessDate: day, totalAmount: 100000, tableName: BABA_TABLES[i % tables].MapObjectName, lines: items })) });
        await admin.query('analyze'); const state = await f.service.readCleaningState(), keys = state.context.keys, sent = [JSON.stringify(state.context.snapshot), JSON.stringify(state.context.receipts)], cost = {};
        const time = async (name, run) => { const start = performance.now(); const result = await run(); (cost[name] ??= []).push(performance.now() - start); return result; };
        const batch = Object.entries(keys).map(([id, k]) => ({ tableId: id, receiptId: k.receiptId, autoKey: k.autoKey, evidence: state.evidence.get(id) })), [first] = batch; assert.equal(batch.length, tables);
        const save = async () => (await one('select public.tables_observe_payments_v2($1,$2,$3,$4,$5,$6) r', [scope, day, activation, JSON.stringify(batch), ...sent])).r;
        for (let i = 0; i < 20; i++) { await admin.query('begin'); assert.equal((await time('observe', save)).saved, tables); await admin.query('rollback'); await admin.query('begin');
          await time('confirm', () => admin.query('select public.tables_cleaning_confirm_v2($1,$2,$3,1,$4,$5,$6,$7,$8,$9)', [scope, day, first.tableId, randomUUID(), first.receiptId, keys[first.tableId].evidenceKey, ...sent, JSON.stringify(first.evidence)])); await admin.query('rollback'); }
        await save(); // with timers in place: a whole collection's rewrite, and a changed line in every bill
        for (let i = 0; i < 20; i++) { await time('orders', () => admin.query('update pos_open_orders_private.orders set observed_at=clock_timestamp()')); await admin.query('begin'); await time('lines', () => admin.query('update pos_sales_receipt_lines set quantity=quantity+1')); await admin.query('rollback'); }
        t.diagnostic(`${orders} orders at ${tables} tables, proofs ${JSON.stringify(batch.map(x => x.evidence)).length} bytes, [p50, p95] ms: ${JSON.stringify(Object.fromEntries(Object.entries(cost).map(([name, all]) => { all.sort((a, b) => a - b); return [name, [0.5, 0.95].map(p => Number(all[Math.floor((all.length - 1) * p)].toFixed(1)))]; })))}`);
      }
      assert.equal(Number((await one('select deadlocks n from pg_stat_database where datname=current_database()')).n), 0);
    });
  } finally { console.error = log; await f?.close(); await cluster.stop(); }
});
