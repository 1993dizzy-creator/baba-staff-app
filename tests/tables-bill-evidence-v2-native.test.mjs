// BABA-TABLE-ACCURACY-01: tables_bill_evidence_v2 on a real, disposable local PostgreSQL. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { enableAuto, installAutoFixture, scope } from './helpers/tables-auto-normal-fixture.mjs';

const sql = name => readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');
const V1 = sql('20261231161805_tables_bill_evidence.sql'), V2 = sql('20270101072229_tables_bill_evidence_v2.sql'),
  TOTALS = sql('20270101075637_tables_context_bill_totals.sql');

test('real PostgreSQL: service role only, one snapshot under concurrent marks, cost beside v1', { timeout: 90000 }, async t => {
  let cluster;
  try { cluster = await startPushCluster('table-accuracy', { bare: true }); }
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
       select n,100,'cukcuk',n,100000,n*100000,0,false,n=2,'{"OrderDetailID":"line"}' from generate_series(1,2) n`);
    await admin.query(V1); await admin.query(V2); await admin.query(TOTALS);
    await admin.query('update table_operations_private.config set enabled=true'); const activation = await enableAuto(db);
    const context = async (client, v) => (await client.query(`select public.tables_auto_context_${v}($1,$2,$3) r`, [scope, day, activation])).rows[0].r;
    const read = async (client, v, ids) => (await client.query(`select public.tables_bill_evidence_${v}($1::bigint[]) r`, [ids])).rows[0].r;

    await t.test('privileges', async () => {
      for (const role of ['anon', 'authenticated']) {
        await admin.query(`set role ${role}`);
        for (const name of ['public.tables_bill_evidence_v2', 'table_operations_private.bill_evidence_v2'])
          await assert.rejects(admin.query(`select ${name}('{100}'::bigint[])`), error => error.code === '42501');
        await admin.query('reset role');
      }
      await admin.query('set role service_role'); assert.equal((await read(admin, 'v2', [100])).length, 1); await admin.query('reset role');
    });

    await t.test('marks swapped by another session: every answer is exactly A or exactly B', async () => {
      const marks = row => row.lines.map(l => l.is_excluded).join(), swap = 'update pos_sales_receipt_lines set is_excluded=not is_excluded where receipt_id=100';
      const version = new Map(), a = (await read(admin, 'v2', [100]))[0]; version.set(a.version, marks(a));
      await admin.query(swap); const b = (await read(admin, 'v2', [100]))[0]; version.set(b.version, marks(b)); await admin.query(swap);
      assert.equal(version.size, 2); assert.notEqual(marks(a), marks(b));
      const writer = await cluster.connect(), reader = await cluster.connect(), seen = new Set(); let stop = false;
      await writer.query('reset role'); await reader.query('reset role');
      const writing = (async () => { let n = 0; while (!stop) { await writer.query(swap); n++; } return n; })();
      for (let i = 0; i < 1500; i++) { const [row] = await read(reader, 'v2', [100]); assert.equal(version.get(row.version), marks(row)); assert.equal(row.excluded_count, 1); seen.add(row.version); }
      stop = true; const writes = await writing; assert.equal(seen.size, 2); t.diagnostic(`1500 reads beside ${writes} writes, 0 mixed answers`);
    });

    await t.test('context totals changed by another session: receipts and totals are always one state', async () => {
      await assert.rejects(admin.query('set role authenticated').then(() => context(admin, 'v2')), error => error.code === '42501'); await admin.query('reset role');
      const flip = "update pos_sales_receipts set raw_json=raw_json||jsonb_build_object('TotalItemAmount',case when raw_json->>'TotalItemAmount'='1' then 2 else 1 end) where id=100";
      const pair = c => [c.receipts.find(r => r.id === 100).version, c.billTotals[100].itemTotal], states = new Map();
      for (let i = 0; i < 2; i++) { await admin.query(flip); states.set(...pair(await context(admin, 'v2'))); } assert.equal(states.size, 2);
      const writer = await cluster.connect(), reader = await cluster.connect(), seen = new Set(); let stop = false;
      await writer.query('reset role');
      const writing = (async () => { let n = 0; while (!stop) { await writer.query(flip); n++; } return n; })();
      for (let i = 0; i < 250; i++) { const [version, total] = pair(await context(reader, 'v2')); assert.equal(states.get(version), total); seen.add(version); }
      stop = true; const writes = await writing; assert.equal(seen.size, 2); t.diagnostic(`250 contexts beside ${writes} writes, 0 mixed answers`);
    });

    await t.test('cost of a full 64-bill batch', async () => {
      await admin.query(`insert into pos_sales_receipts(id,source,branch_id,business_date,payment_status,is_canceled,total_amount,final_amount,ref_date,ref_no,raw_json)
         select n,'cukcuk',(select branch_id from pos_sales_receipts where id=100),current_date-400,3,false,1,1,now(),n::text,'{"TotalItem":8}' from generate_series(1000,6999) n;
        insert into pos_sales_receipt_lines(id,receipt_id,source,quantity,unit_price,amount,discount_amount,is_canceled,is_excluded,raw_json)
         select r*10+l,r,'cukcuk',1,1,1,0,false,l>8,jsonb_build_object('OrderDetailID',l::text,'Pad',repeat('x',600)) from generate_series(1000,6999) r, generate_series(0,9) l; analyze`);
      const time = async (v, ids) => { const all = []; for (let i = 0; i < 25; i++) { const start = performance.now(); await read(admin, v, ids); all.push(performance.now() - start); } return all.sort((x, y) => x - y)[12]; };
      // A busy day: 60 receipts of this business day, 6 KB of POS data each.
      await admin.query(`insert into pos_sales_receipts(id,source,branch_id,business_date,payment_status,is_canceled,total_amount,final_amount,ref_date,ref_no,raw_json)
        select n,'cukcuk',(select branch_id from pos_sales_receipts where id=100),$1,3,false,1,1,now(),n::text,jsonb_build_object('TotalItemAmount',1,'OrderId','o'||n,'Pad',(select string_agg(md5(n::text||x),'') from generate_series(1,190) x)) from generate_series(8000,8059) n`, [day]);
      const contexts = { v1: [], v2: [] };
      for (let i = 0; i < 25; i++) for (const v of ['v1', 'v2']) { const start = performance.now(); await context(admin, v); contexts[v].push(performance.now() - start); }
      t.diagnostic(`context median ms, 61 receipts: ${JSON.stringify(Object.fromEntries(Object.entries(contexts).map(([v, all]) => [v, Number(all.sort((x, y) => x - y)[12].toFixed(2))])))}`);
      const batch = Array.from({ length: 64 }, (_, i) => 3000 + i), result = {};
      for (const [name, ids] of [['one', [3000]], ['batch', batch]]) for (const v of ['v1', 'v2']) result[`${name} ${v}`] = Number((await time(v, ids)).toFixed(2));
      t.diagnostic(`median ms, 60000 lines: ${JSON.stringify(result)}`); assert.ok(result['batch v2'] < 1000);
    });
  } finally { await cluster.stop(); }
});
