// BABA-TABLE-HOME-01-STATUS2-FINAL-FIX-01: a paid Status 2 order over the real table functions.
// Isolated PGlite and synthetic data only. The database alone would give this table a cleaning key;
// the app must refuse without proof of the order's ending.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cleaningServiceFixture } from './helpers/tables-cleaning-service-fixture.mjs';
import { addOrder, tableId, CHAIN, NEWEST } from './helpers/tables-cleaning-fixture.mjs';
import { autoContext } from './helpers/tables-auto-normal-fixture.mjs';
import { loadTs } from './helpers/sales-auth-harness.mjs';
import * as autoNormal from '../lib/sales/table-auto-normal.ts';

/** The official migration file itself (FIX-02): version, header and lines from one snapshot. */
const BILL_EVIDENCE = readFileSync(new URL('../supabase/migrations/20261231161805_tables_bill_evidence.sql', import.meta.url), 'utf8');

async function setup({ migrated = true } = {}) {
  const names = ['BABA_TABLE_CLEANING_ENABLED', 'POS_OPEN_ORDERS_READ_ENABLED', 'BABA_TABLE_AUTO_NORMAL_ENABLED', 'BABA_TABLE_AUTO_NORMAL_ACTIVATION'];
  const saved = names.map(name => process.env[name]);
  const f = await cleaningServiceFixture({ auto: true, chain: CHAIN, after: NEWEST }), db = f.db, state = { fail: false, before: null, after: null, reads: 0 };
  await db.exec(`alter table pos_sales_receipts add column if not exists receive_amount numeric, add column if not exists is_modified boolean;
   alter table pos_sales_receipt_lines add column if not exists item_id text, add column if not exists unit_price numeric, add column if not exists amount numeric,
    add column if not exists discount_amount numeric, add column if not exists raw_json jsonb;
   update pos_sales_receipts set receive_amount=0,is_modified=false,raw_json=raw_json||'{"TotalItem":1}' where id=100;
   insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,item_id,quantity,unit_price,amount,final_amount,discount_amount,is_canceled,raw_json)
    values(1,100,'cukcuk','Synthetic menu',null,1,100000,100000,100000,0,false,'{"OrderDetailID":"line"}');`);
  await addOrder(db, f.day, { id: 'paid-order', status: 2 });
  await db.exec("update pos_open_orders_private.orders set order_date=clock_timestamp()-interval '10 minutes'");
  if (migrated) await db.exec(BILL_EVIDENCE);
  const rpc = f.adapter.rpc, run = async name => { const change = state[name]; state[name] = null; if (change) await db.exec(change); };
  // state.before / state.after: a change committed just before / after the bill is read.
  f.adapter.rpc = (name, args) => name !== 'tables_bill_evidence_v1' ? rpc(name, args) : { abortSignal: async () => {
    state.reads++;
    if (state.fail) return { data: null, error: { code: '57014' } };
    await run('before');
    try {
      const data = (await db.query('select public.tables_bill_evidence_v1($1::bigint[]) r', [args.p_receipts])).rows[0].r;
      await run('after');
      return { data, error: null };
    } catch (error) { return { data: null, error: { code: error.code } }; }
  } };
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
  const key = await f.key(); assert.ok(key?.evidenceKey, 'the database alone would allow it');
  const events = await f.count('cleaning_events'), seen = await f.count('payment_observations');
  const tile = await f.tile(); assert.equal(tile.state, 'unknown'); assert.equal(tile.orders.find(o => o.id === 'paid-order').bill.reason, reason);
  const detail = await f.getDetail(); assert.equal(detail.cleaning.enabled, false); assert.equal(detail.cleaning.token, undefined);
  await assert.rejects(() => f.confirm(key, 99), /CLEANING_STALE/);
  await f.worker.observeVerifiedPayments();
  assert.deepEqual([await f.count('cleaning_events'), await f.count('payment_observations')], [events, seen]);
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
    const reads = f.state.reads; await blocked(f, 'paid_remaining'); assert.equal(f.state.reads, reads + 1);
    // B for real: naturally recovered, paid, observed and cleanable.
    await f.db.exec(bill(2)); assert.equal((await f.tile()).state, 'paid');
    await f.worker.observeVerifiedPayments(); assert.equal(await f.count('payment_observations'), 1);
    assert.equal((await f.confirm((await f.getDetail()).cleaning.token, 7)).saved, true); assert.equal((await f.tile()).state, 'idle');
  } finally { await f.close(); }
});

test('migration: read only, service role only, the same lines as the version, and safe while absent', async () => {
  const f = await setup({ migrated: false });
  try {
    await quiet(() => blocked(f, 'paid_unverified')); // the new app before the migration
    const others = async () => (await f.db.query("select p.oid::regprocedure::text f,md5(pg_get_functiondef(p.oid)) h,p.proacl::text a from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','table_operations_private','pos_open_orders_private') and p.prokind='f' and p.proname not in ('bill_evidence_v1','tables_bill_evidence_v1') order by 1")).rows;
    const before = await others();
    await f.db.exec(BILL_EVIDENCE); assert.deepEqual(await others(), before);
    assert.equal((await f.tile()).state, 'paid');
    for (const row of (await f.db.query("select p.provolatile v,p.proconfig::text c,has_function_privilege('service_role',p.oid,'execute') s,has_function_privilege('authenticated',p.oid,'execute') u,has_function_privilege('anon',p.oid,'execute') n from pg_proc p where proname in ('bill_evidence_v1','tables_bill_evidence_v1')")).rows)
      assert.deepEqual([row.v, row.s, row.u, row.n, /search_path/.test(row.c)], ['s', true, false, false, true]);
    const read = async ids => (await f.db.query('select public.tables_bill_evidence_v1($1::bigint[]) r', [ids])).rows[0].r;
    await f.db.exec('set role service_role');
    const [row] = await read([100, 100]); assert.deepEqual([(await read([100, 100])).length, await read([999]), await read(null), await read(Array(65).fill(100))], [1, [], [], []]);
    await f.db.exec('reset role');
    assert.equal(row.version, (await f.db.query('select table_operations_private.receipt_version_v1(100) v')).rows[0].v);
    assert.deepEqual([row.lines.length, row.other_lines], [1, 0]);
    // A line of another source is outside the version: counted, never listed as a POS line.
    await f.db.exec("insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,quantity,unit_price,amount,final_amount,discount_amount,is_canceled) values(3,100,'manual','Extra',1,1,1,1,0,false)");
    const [mixed] = await read([100]); assert.equal(mixed.version, row.version); assert.deepEqual([mixed.lines, mixed.other_lines], [row.lines, 1]);
    // A changed version definition stops the migration instead of pairing it with other lines.
    await f.db.exec('drop function public.tables_bill_evidence_v1(bigint[]); drop function table_operations_private.bill_evidence_v1(bigint[]); alter function table_operations_private.receipt_version_v1(bigint) rename to receipt_version_old;'
      + "create function table_operations_private.receipt_version_v1(p_id bigint) returns text language sql stable as $$ select 'x' $$");
    await assert.rejects(() => f.db.exec(BILL_EVIDENCE), /tables_bill_evidence_source_mismatch/); await f.db.exec('rollback');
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
