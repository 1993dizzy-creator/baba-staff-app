// BABA-TABLE-HOME-01-STATUS2-FINAL-FIX-01: a paid Status 2 order over the real table functions.
// Isolated PGlite and synthetic data only. The database alone would give this table a cleaning key;
// the app must refuse without proof of the order's ending.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleaningServiceFixture } from './helpers/tables-cleaning-service-fixture.mjs';
import { addOrder, tableId, CHAIN, NEWEST } from './helpers/tables-cleaning-fixture.mjs';
import { autoContext } from './helpers/tables-auto-normal-fixture.mjs';
import { loadTs } from './helpers/sales-auth-harness.mjs';
import * as autoNormal from '../lib/sales/table-auto-normal.ts';

const BILL_SQL = `select id,ref_no,payment_status,is_canceled,ref_date,receive_amount,total_amount,final_amount,is_modified,raw_json->>'TotalItem' item_count,
 (select json_agg(json_build_object('item_id',l.item_id,'quantity',l.quantity,'unit_price',l.unit_price,'amount',l.amount,'discount_amount',l.discount_amount,
  'is_canceled',l.is_canceled,'order_detail_id',l.raw_json->>'OrderDetailID','addition_id',l.raw_json->>'InventoryItemAdditionID')) from public.pos_sales_receipt_lines l where l.receipt_id=r.id) lines
 from public.pos_sales_receipts r where source='cukcuk' and id=any($1)`;

async function setup() {
  const names = ['BABA_TABLE_CLEANING_ENABLED', 'POS_OPEN_ORDERS_READ_ENABLED', 'BABA_TABLE_AUTO_NORMAL_ENABLED', 'BABA_TABLE_AUTO_NORMAL_ACTIVATION'];
  const saved = names.map(name => process.env[name]);
  const f = await cleaningServiceFixture({ auto: true, chain: CHAIN, after: NEWEST }), db = f.db, state = { fail: false, during: null, reads: 0 };
  await db.exec(`alter table pos_sales_receipts add column if not exists receive_amount numeric, add column if not exists is_modified boolean;
   alter table pos_sales_receipt_lines add column if not exists item_id text, add column if not exists unit_price numeric, add column if not exists amount numeric,
    add column if not exists discount_amount numeric, add column if not exists raw_json jsonb;
   update pos_sales_receipts set receive_amount=0,is_modified=false,raw_json=raw_json||'{"TotalItem":1}' where id=100;
   insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,item_id,quantity,unit_price,amount,final_amount,discount_amount,is_canceled,raw_json)
    values(1,100,'cukcuk','Synthetic menu',null,1,100000,100000,100000,0,false,'{"OrderDetailID":"line"}');`);
  await addOrder(db, f.day, { id: 'paid-order', status: 2 });
  await db.exec("update pos_open_orders_private.orders set order_date=clock_timestamp()-interval '10 minutes'");
  f.adapter.from = table => {
    assert.equal(table, 'pos_sales_receipts'); let ids;
    const query = { select: () => query, eq: () => query, in: (column, value) => { ids = value; return query; }, abortSignal: async () => {
      state.reads++;
      if (state.fail) return { data: null, error: { code: '57014' } };
      const data = (await db.query(BILL_SQL, [ids])).rows.map(row => ({ ...row, ref_date: row.ref_date.toISOString() }));
      if (state.during) { const change = state.during; state.during = null; await db.exec(change); }
      return { data, error: null };
    } };
    return query;
  };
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
      // A new version first, so the detail is really read again; the change lands right after that read.
      await f.db.exec("update pos_sales_receipts set raw_json=raw_json||jsonb_build_object('Try',coalesce((raw_json->>'Try')::int,0)+1) where id=100");
      const before = (await f.db.query('select * from pos_sales_receipts where id=100')).rows[0];
      f.state.during = change;
      const view = (await f.service.readCleaningState()).overview;
      assert.equal(f.state.during, null); assert.equal(view.tables.find(x => x.id === tableId).state, 'unknown');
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
