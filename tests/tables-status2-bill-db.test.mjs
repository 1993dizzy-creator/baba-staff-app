// BABA-TABLE-HOME-01-STATUS2-FINAL-FIX-01: a paid Status 2 order over the real table functions.
// Isolated PGlite and synthetic data only. The database alone would give this table a cleaning key;
// the app must refuse without proof of the order's ending.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cleaningServiceFixture, CONTEXT_TOTALS } from './helpers/tables-cleaning-service-fixture.mjs';
import { addOrder, tableId, CHAIN, NEWEST } from './helpers/tables-cleaning-fixture.mjs';
import { autoContext } from './helpers/tables-auto-normal-fixture.mjs';
import { loadTs } from './helpers/sales-auth-harness.mjs';
import * as autoNormal from '../lib/sales/table-auto-normal.ts';

/** The official migration files themselves: v1 (FIX-02, applied) and v2 (BABA-TABLE-ACCURACY-01). */
const sql = name => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');
const BILL_EVIDENCE_V1 = sql('20261231161805_tables_bill_evidence.sql'), BILL_EVIDENCE = sql('20270101072229_tables_bill_evidence_v2.sql'),
  BILL_EVIDENCE_V3 = sql('20270101095953_tables_bill_evidence_v3.sql');
/** What the collector stores with a POS line: its own ID and the numbers the POS sent. */
const POS_RAW = `create function pos_raw_fixture() returns trigger language plpgsql as $$ begin
  if new.source='cukcuk' then new.raw_json=coalesce(new.raw_json,'{}')||jsonb_build_object('RefDetailId','ref-'||new.id,'Quantity',new.quantity,'UnitPrice',new.unit_price,'Amount',new.amount); end if;
  return new; end $$; create trigger pos_raw_fixture before insert or update on pos_sales_receipt_lines for each row execute function pos_raw_fixture();`;

async function setup({ migrated = true, totals = true, v3 = migrated } = {}) {
  const names = ['BABA_TABLE_CLEANING_ENABLED', 'POS_OPEN_ORDERS_READ_ENABLED', 'BABA_TABLE_AUTO_NORMAL_ENABLED', 'BABA_TABLE_AUTO_NORMAL_ACTIVATION'];
  const saved = names.map(name => process.env[name]);
  const f = await cleaningServiceFixture({ auto: true, totals, chain: CHAIN, after: NEWEST }), db = f.db, state = { fail: false, before: null, after: null, reads: 0, calls: [], answer: null };
  await db.exec(`alter table pos_sales_receipts add column if not exists receive_amount numeric, add column if not exists is_modified boolean;
   alter table pos_sales_receipt_lines add column if not exists item_id text, add column if not exists unit_price numeric, add column if not exists amount numeric,
    add column if not exists discount_amount numeric, add column if not exists raw_json jsonb, add column if not exists is_excluded boolean not null default false;
   update pos_sales_receipts set receive_amount=0,is_modified=false,raw_json=raw_json||'{"TotalItem":1,"TotalItemAmount":100000,"DiscountAmount":0,"PromotionAmount":0,"PromotionItemsAmount":0}' where id=100;
   ${POS_RAW}
   insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,item_id,quantity,unit_price,amount,final_amount,discount_amount,is_canceled,raw_json)
    values(1,100,'cukcuk','Synthetic menu',null,1,100000,100000,100000,0,false,'{"OrderDetailID":"line"}');`);
  await addOrder(db, f.day, { id: 'paid-order', status: 2 });
  await db.exec("update pos_open_orders_private.orders set order_date=clock_timestamp()-interval '10 minutes'");
  await db.exec(BILL_EVIDENCE_V1);
  if (migrated) await db.exec(BILL_EVIDENCE);
  if (v3) await db.exec(BILL_EVIDENCE_V3);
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
    const others = async () => (await f.db.query("select p.oid::regprocedure::text f,md5(pg_get_functiondef(p.oid)) h,p.proacl::text a from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','table_operations_private','pos_open_orders_private') and p.prokind='f' and p.proname not in ('bill_evidence_v2','tables_bill_evidence_v2','bill_evidence_v3','tables_bill_evidence_v3') order by 1")).rows;
    const before = await others();
    await f.db.exec(BILL_EVIDENCE); assert.deepEqual(await others(), before);
    await quiet(() => blocked(f, 'paid_unverified')); // the new app with v2 only
    await f.db.exec(BILL_EVIDENCE_V3); assert.deepEqual(await others(), before);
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
      const { billTotals, serverNow: a, ...v2 } = await call('v2'), { serverNow: b, ...v1 } = await call('v1');
      assert.equal(typeof a, typeof b); assert.deepEqual(v2, v1); assert.deepEqual(billTotals, { 100: { itemTotal: '100000', discounts: ['0', '0', '0'] } });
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
      await f.db.exec(swapped); await blocked(f, 'paid_changed'); await age(f, 15 * 60 + 1); await blocked(f, 'paid_changed');
    });
    await t.test('a new server, and one whose bill read fails', async () => {
      const see = async instance => (await instance.readCleaningState()).overview.tables.find(x => x.id === tableId).orders[0].bill.reason;
      assert.equal(await see(f.newInstance()), 'paid_changed');
      f.state.fail = true; assert.equal(await quiet(() => see(f.newInstance())), 'paid_unverified'); f.state.fail = false;
    });
    await t.test('the cause gone: the next ordinary read alone recovers it', async () => {
      await f.db.exec(settled); assert.equal((await f.tile()).state, 'idle'); // its own expired 15 minutes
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
      const saved = await f.confirm(token, 51).then(() => 'saved', error => error.message); f.setBeforeWrite(null);
      t.diagnostic(`write during that collection: ${saved}`);
      await blocked(f, 'paid_changed'); // whatever the write did, the table is not idle and nothing more is saved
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
