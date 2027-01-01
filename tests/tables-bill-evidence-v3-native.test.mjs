// BABA-TABLE-ACCURACY-02: tables_bill_evidence_v3 on a real, disposable local PostgreSQL. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { installAutoFixture, scope } from './helpers/tables-auto-normal-fixture.mjs';

const sql = name => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');
const V1 = sql('20261231161805_tables_bill_evidence.sql'), V2 = sql('20270101072229_tables_bill_evidence_v2.sql'),
  V3 = sql('20270101095953_tables_bill_evidence_v3.sql');

test('real PostgreSQL: service role only, one snapshot under concurrent marks, real collector commit, cost beside v2', { timeout: 90000 }, async t => {
  let cluster;
  try { cluster = await startPushCluster('table-accuracy-02', { bare: true }); }
  catch (error) { if (/Install the pinned/.test(error.message)) return t.skip('local PostgreSQL binaries not installed'); throw error; }
  try {
    const admin = cluster.admin, db = { exec: text => admin.query(text), query: (text, values) => admin.query(text, values) };
    await admin.query('create role postgres superuser'); // the production owner; this cluster is thrown away
    const day = await installAutoFixture(db);
    await admin.query(`alter table pos_sales_receipts add column if not exists receive_amount numeric, add column if not exists is_modified boolean;
      alter table pos_sales_receipt_lines add column if not exists item_id text, add column if not exists unit_price numeric, add column if not exists amount numeric,
       add column if not exists discount_amount numeric, add column if not exists raw_json jsonb, add column if not exists is_excluded boolean not null default false;
      update pos_sales_receipts set raw_json=raw_json||'{"TotalItem":1}' where id=100;
      insert into pos_sales_receipt_lines(id,receipt_id,source,quantity,unit_price,amount,discount_amount,is_canceled,is_excluded,raw_json)
       select n,100,'cukcuk',n,100000,n*100000,0,false,n=2,jsonb_build_object('OrderDetailID','line','RefDetailId','ref-'||n,'Quantity',n,'UnitPrice',100000,'Amount',n*100000) from generate_series(1,2) n`);
    await admin.query(V1); await admin.query(V2);
    const functions = async () => (await admin.query("select p.oid::regprocedure::text f,md5(pg_get_functiondef(p.oid)) h,p.proacl::text a from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','table_operations_private','pos_open_orders_private') and p.prokind='f' and p.proname not in ('bill_evidence_v3','tables_bill_evidence_v3','bill_evidence_version_v1') order by 1")).rows;
    const before = await functions(); await admin.query(V3); assert.deepEqual(await functions(), before);
    const read = async (client, ids, orders = []) => (await client.query('select public.tables_bill_evidence_v3($1::bigint[],$2,$3::date,$4::text[]) r', [ids, scope, day, orders])).rows[0].r;
    const old = async ids => (await admin.query('select public.tables_bill_evidence_v2($1::bigint[]) r', [ids])).rows[0].r;

    await t.test('service role only, read only, empty answers', async () => {
      for (const role of ['anon', 'authenticated']) {
        await admin.query(`set role ${role}`);
        for (const name of ['public.tables_bill_evidence_v3', 'table_operations_private.bill_evidence_v3'])
          await assert.rejects(admin.query(`select ${name}('{100}'::bigint[],'x',current_date,'{}'::text[])`), error => error.code === '42501');
        await admin.query('reset role');
      }
      await admin.query('set role service_role');
      await admin.query('begin read only'); assert.equal((await read(admin, [100])).bills.length, 1); await admin.query('commit');
      for (const [ids, orders] of [[[], []], [null, null], [[999], ['none']], [Array(65).fill(100), Array(65).fill('x')]]) assert.deepEqual(await read(admin, ids, orders), { contract: 3, bills: [], orders: [] });
      await admin.query('reset role');
      const rows = (await admin.query("select p.provolatile v,p.prosecdef d,p.proconfig::text c from pg_proc p where p.proname in ('bill_evidence_v3','tables_bill_evidence_v3') order by p.prosecdef")).rows;
      assert.deepEqual(rows, [{ v: 's', d: false, c: '{"search_path=\\"\\""}' }, { v: 's', d: true, c: '{"search_path=\\"\\""}' }]);
    });

    await t.test('the v2 answer plus the new line facts; raw numbers that are missing or differ are not explicit', async () => {
      const [{ evidence, ...row }] = (await read(admin, [100])).bills, [v2] = await old([100]); assert.match(evidence, /^[0-9a-f]{32}$/);
      assert.deepEqual({ contract: 2, ...row, lines: row.lines.map(({ item_name, line_id, parent_line_id, is_explicit, ...l }) => l) }, v2);
      assert.deepEqual(row.lines.map(l => [l.line_id, l.parent_line_id, l.is_explicit]), [['ref-1', null, true], ['ref-2', null, true]]);
      const keep = (await admin.query('select raw_json from pos_sales_receipt_lines where id=1')).rows[0].raw_json;
      for (const change of ["raw_json=raw_json-'UnitPrice'", "raw_json=raw_json||'{\"Amount\":null}'", "raw_json=raw_json||'{\"Quantity\":\"1\"}'", 'quantity=7', 'unit_price=null']) {
        await admin.query('begin'); await admin.query(`update pos_sales_receipt_lines set ${change} where id=1`); assert.equal((await read(admin, [100])).bills[0].lines[0].is_explicit, false, change); await admin.query('rollback');
      }
      assert.deepEqual((await admin.query('select raw_json from pos_sales_receipt_lines where id=1')).rows[0].raw_json, keep);
    });

    await t.test('one snapshot beside a concurrent writer', async () => {
      const shape = row => JSON.stringify(row.lines), swap = "update pos_sales_receipt_lines set is_excluded=not is_excluded,raw_json=raw_json||jsonb_build_object('ParentID',case when is_excluded then 'p' else 'q' end) where receipt_id=100";
      const seen = new Set(), writer = await cluster.connect(), reader = await cluster.connect(); await writer.query('reset role'); await reader.query('reset role');
      await writer.query(swap); const version = new Map();
      for (let i = 0; i < 2; i++) { const [row] = (await read(admin, [100])).bills; version.set(row.version, shape(row)); await writer.query(swap); } assert.equal(version.size, 2);
      let stop = false; const writing = (async () => { let n = 0; while (!stop) { await writer.query(swap); n++; } return n; })();
      for (let i = 0; i < 1000; i++) { const [row] = (await read(reader, [100])).bills; assert.equal(version.get(row.version), shape(row)); seen.add(row.version); }
      stop = true; const writes = await writing; assert.equal(seen.size, 2); t.diagnostic(`1000 reads beside ${writes} writes, 0 mixed answers`);
    });

    await t.test('free lines through the real commit function: this run only', async () => {
      const commit = async (manifest, price = 0) => { const run = randomUUID(), owner = randomUUID();
        await admin.query("update pos_open_orders_private.runs set started_at=clock_timestamp()-interval '10 minutes' where scope=$1", [scope]);
        await admin.query("update pos_open_orders_private.sync_state set last_attempt_at=clock_timestamp()-interval '10 minutes',last_success_at=clock_timestamp()-interval '10 minutes' where scope=$1", [scope]);
        const branch = (await admin.query('select branch_id b from pos_open_orders_private.sync_state where scope=$1', [scope])).rows[0].b;
        const claim = (await admin.query('select public.pos_open_orders_claim($1,$2,$3,$4,$5) r', [run, owner, scope, branch, day])).rows[0].r; assert.equal(claim.status, 'collecting', JSON.stringify(claim));
        const line = (detailId, price) => ({ detailId, parentDetailId: null, additionId: null, itemId: detailId, itemName: detailId, unitName: null, quantity: 1, price, amount: price, lineStatus: 1, isOption: false, isOrphanOption: false, isCanceled: false });
        const result = (await admin.query('select public.pos_open_orders_commit($1,$2,$3,$4) r', [run, owner, JSON.stringify({ mode: 'full', businessDate: day, selectedCount: 1, enumeratedCount: 1, total: 1, quarantinedCount: 0, ...manifest }),
          JSON.stringify([{ orderId: 'free-order', orderNo: '1', status: 2, statusClass: 'unknown', orderDate: (await admin.query("select clock_timestamp()-interval '1 second' t")).rows[0].t, businessDate: day, totalAmount: 50000 + price, tableName: '6', lines: [line('beer', 50000), line('gift', price)] }])])).rows[0].r;
        assert.equal(result.status, 'committed', JSON.stringify(result)); return (await read(admin, [], ['free-order'])).orders[0]; };
      const note = { orderFreeLines: { version: 1, orders: [{ orderId: 'free-order', lines: ['gift', 'beer'] }] } };
      const first = await commit(note); assert.deepEqual(first.free_lines, ['gift']); // a priced line is never free, whatever a note says
      const observed = (await admin.query('select public.pos_open_orders_read($1,$2) r', [scope, day])).rows[0].r.orders.find(o => o.orderId === 'free-order').providerObservedAt;
      assert.equal(first.observed_at, observed); // the very text the board compares
      const next = await commit({}); assert.deepEqual(next.free_lines, []); assert.notEqual(next.observed_at, first.observed_at); // the earlier note is not inherited
      assert.deepEqual((await commit(note)).free_lines, ['gift']); assert.deepEqual((await commit(note, 7000)).free_lines, []);
    });

    await t.test('cost', async () => {
      await admin.query(`insert into pos_sales_receipts(id,source,branch_id,business_date,payment_status,is_canceled,total_amount,final_amount,ref_date,ref_no,raw_json)
         select n,'cukcuk',(select branch_id from pos_sales_receipts where id=100),current_date-400,3,false,1,1,now(),n::text,'{"TotalItem":8}' from generate_series(1000,6999) n;
        insert into pos_sales_receipt_lines(id,receipt_id,source,item_name,quantity,unit_price,amount,discount_amount,is_canceled,is_excluded,raw_json)
         select r*10+l,r,'cukcuk','Menu '||l,1,1,1,0,false,l>8,jsonb_build_object('OrderDetailID',l::text,'RefDetailId',l::text,'Quantity',1,'UnitPrice',1,'Amount',1,'Pad',repeat('x',600)) from generate_series(1000,6999) r, generate_series(0,9) l; analyze`);
      const result = {};
      for (const n of [1, 27, 64]) { const ids = Array.from({ length: n }, (_, i) => 3000 + i), all = { v2: [], v3: [] }; let bytes;
        for (let i = 0; i < 30; i++) { let start = performance.now(); await old(ids); all.v2.push(performance.now() - start); start = performance.now(); const answer = await read(admin, ids, ['free-order']); all.v3.push(performance.now() - start); bytes = JSON.stringify(answer).length; }
        result[n] = { ...Object.fromEntries(Object.entries(all).map(([v, ms]) => { ms.sort((a, b) => a - b); return [v, [ms[15], ms[28]].map(x => Number(x.toFixed(2)))]; })), kB: Math.round(bytes / 1024) }; }
      t.diagnostic(`[p50, p95] ms, 60000 lines stored, 10 lines a bill: ${JSON.stringify(result)}`); assert.ok(result[64].v3[1] < 1000);
    });
  } finally { await cluster.stop(); }
});
