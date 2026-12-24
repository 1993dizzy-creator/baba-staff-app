// Independent PostgreSQL sessions: display evidence during a collection never opens a write path.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { nativeInventoryPostgres } from './helpers/inventory-native-postgres.mjs';
import { installAutoFixture, enableAuto, autoContext, observe } from './helpers/tables-auto-normal-fixture.mjs';
import { context, confirm, scope, tableId } from './helpers/tables-cleaning-fixture.mjs';
import { CHAIN, DISPLAY, branchId, claim, idOf, putOrder, putReceipt } from './helpers/tables-display-evidence-fixture.mjs';

const attempt = p => p.then(value => ({ value }), error => ({ error }));
const settle = ms => new Promise(resolve => setTimeout(resolve, ms));
const CLAIM = 'select public.pos_open_orders_claim(gen_random_uuid(),gen_random_uuid(),$1,$2,$3,0)';

test('native PostgreSQL display evidence: collection races, locks, privileges and cost',
  { skip: !process.env.QA_POSTGRES_BIN && 'QA_POSTGRES_BIN not set', timeout: 120000 }, async t => {
    const cwd = process.cwd(), dir = path.join(cwd, '.local/tables-display-evidence'); mkdirSync(dir, { recursive: true }); process.chdir(dir);
    const runtime = await nativeInventoryPostgres({ testContext: t }), metrics = []; t.diagnostic(runtime.version);
    const scenario = (name, after, run) => t.test(name, { timeout: 40000 }, async () => {
      const db = new runtime.Database(); await db.ready; const day = await installAutoFixture(db, { chain: CHAIN, after });
      await db.exec('update table_operations_private.config set enabled=true'); const activation = await enableAuto(db);
      const a = await runtime.connect(db.name), b = await runtime.connect(db.name);
      const count = async name => Number((await db.query(`select count(*) n from table_operations_private.${name}`)).rows[0].n);
      try { await run({ db, a, b, day, activation, count }); assert.equal(Number((await db.query('select deadlocks from pg_stat_database where datname=current_database()')).rows[0].deadlocks), 0); }
      finally { await a.query('rollback'); await b.query('rollback'); await a.end(); await b.end(); await db.close(); }
    });
    try {
      await scenario('observer meets a collection: lock wait aborts, then the running collection refuses it', [DISPLAY], async ({ db, a, b, day, activation, count }) => {
        const before = await autoContext(db, day, activation);
        await b.query('begin'); await b.query(CLAIM, [scope, branchId, day]);
        assert.equal((await autoContext(a, day, activation)).display.collecting, false); // uncommitted claim is invisible
        assert.equal((await attempt(observe(a, day, activation, before))).error?.code, '55P03');
        await b.query('commit');
        const during = await autoContext(a, day, activation);
        assert.deepEqual([during.display.collecting, during.keys, during.display.receipts[tableId].receiptId], [true, {}, 100]);
        assert.equal((await attempt(observe(a, day, activation, { ...during, keys: before.keys }))).error?.code, 'PT409');
        assert.equal(await count('payment_observations'), 0);
      });
      await scenario('cleaning confirmation waiting behind a claim is refused once the collection runs', [DISPLAY], async ({ db, a, b, day, count }) => {
        const ready = await context(db, day);
        await b.query('begin'); await b.query(CLAIM, [scope, branchId, day]);
        const waiting = attempt(confirm(a, day, ready)); await settle(300);
        await b.query('commit');
        assert.equal((await waiting).error?.code, 'PT409'); assert.equal(await count('cleaning_events'), 0);
      });
      await scenario('confirmation first, claim second: saved once and still displayed during the collection', [DISPLAY], async ({ db, a, b, day, activation, count }) => {
        await a.query('begin'); await confirm(a, day, await context(db, day));
        const claiming = b.query(CLAIM, [scope, branchId, day]); await settle(200); await a.query('commit'); await claiming;
        const during = await autoContext(db, day, activation);
        assert.deepEqual([during.cleanedTableIds, during.display.cleanedTableIds, await count('cleaning_events')], [[], [tableId], 1]);
      });
      await scenario('concurrent observers save each table once; merged payments cannot be submitted', [DISPLAY], async ({ db, a, b, day, activation, count }) => {
        await putReceipt(db, day, 200, 'six', 'BAR6, 8'); await putOrder(db, day, 'six'); await putOrder(db, day, 'eight', { table: '8', start: 50, closedBy: 200, into: 'six' });
        for (const [i, name] of ['1', '2', '3', '4'].entries()) await putReceipt(db, day, 300 + i, 'o' + name, name);
        const c = await autoContext(db, day, activation), ids = [tableId, ...['1', '2', '3', '4'].map(idOf)];
        assert.equal(c.display.receipts[idOf('8')].merged, true);
        const both = await Promise.all([observe(a, day, activation, c, ids), observe(b, day, activation, c, ids)]);
        assert.deepEqual([both[0].saved + both[1].saved, await count('payment_observations')], [5, 5]);
        for (const key of [undefined, { receiptId: 200, autoKey: 'f'.repeat(32) }]) {
          assert.equal((await attempt(observe(a, day, activation, { ...c, keys: { [idOf('8')]: key } }, [idOf('8')]))).error?.code, 'PT409');
        }
        assert.equal(await count('payment_observations'), 5);
      });
      await scenario('a board read during a collection holds no lock; roles are unchanged', [DISPLAY], async ({ db, a, b, day, activation }) => {
        await claim(db, day);
        await a.query('begin'); await autoContext(a, day, activation); await b.query("set statement_timeout='700ms'");
        await b.query('update pos_sales_receipts set final_amount=110000 where id=100');
        assert.equal((await b.query("select pg_try_advisory_xact_lock(hashtextextended('pos_open_orders:'||$1,0)) ok", [scope])).rows[0].ok, true);
        await a.query('commit');
        for (const role of ['anon', 'authenticated']) { await a.query('set role ' + role); await assert.rejects(() => autoContext(a, day, activation), /permission denied/); await a.query('reset role'); }
        await a.query('set role service_role'); assert.equal((await autoContext(a, day, activation)).display.collecting, true);
        await assert.rejects(() => a.query('select table_operations_private.merged_payment_display_v1($1,$2)', [scope, day]), /permission denied/);
        await a.query('reset role');
      });
      // One busy evening: 27 tables, 120 receipts x 6 lines, 120 orders.
      await scenario('cost of one read before and after the migration', [], async ({ db, day, activation }) => {
        const names = (await db.query('select table_name from table_operations_private.catalog order by 1')).rows.map(r => r.table_name);
        for (let i = 0; i < 120; i++) { await putReceipt(db, day, 1000 + i, 'load-' + i, names[i % 25], { paidAgo: 125 - i, details: Array(6).fill({ ItemName: 'Synthetic', Amount: 1 }) });
          await putOrder(db, day, 'load-' + i, { start: 130 - i }); }
        await db.exec("insert into pos_sales_receipt_lines select r.id*10+g,r.id,'cukcuk','Synthetic',1,20000,false from pos_sales_receipts r cross join generate_series(1,6) g; analyze");
        const measure = async label => { const times = []; let last;
          for (let i = 0; i < 11; i++) { const s = performance.now(); last = await autoContext(db, day, activation); if (i >= 2) times.push(performance.now() - s); }
          times.sort((x, y) => x - y); metrics.push({ case: label, medianMs: +times[4].toFixed(1), maxMs: +times[8].toFixed(1), bytes: JSON.stringify(last).length, keys: Object.keys(last.keys).length }); return times[4]; };
        const old = await measure('before migration, no collection');
        let run = await claim(db, day); await measure('before migration, collecting'); await run.finish();
        await db.exec(DISPLAY);
        const idle = await measure('after, no collection'); run = await claim(db, day);
        const during = await measure('after, collecting'); await run.finish();
        await db.exec("update pos_open_orders_private.orders set table_name='BAR11',closure_receipt_id=1119,closure_merged_into_order_id='load-119',closure_confirmed_at=clock_timestamp() where order_id='load-118'");
        await measure('after, no collection, one merged payment');
        assert.ok(idle < old * 1.5 + 10 && during < old * 1.5 + 10, JSON.stringify(metrics));
      });
    } finally { writeFileSync(path.join(dir, 'native-metrics.json'), JSON.stringify({ version: runtime.version, metrics }, null, 2)); process.chdir(cwd); }
  });
