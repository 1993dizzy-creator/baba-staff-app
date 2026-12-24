// Independent PostgreSQL sessions: merges proven at payment, 15-minute return and commit-time order hooks.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { nativeInventoryPostgres } from './helpers/inventory-native-postgres.mjs';
import { installAutoFixture, enableAuto, autoContext, observe } from './helpers/tables-auto-normal-fixture.mjs';
import { context, scope } from './helpers/tables-cleaning-fixture.mjs';
import { CHAIN, DISPLAY, PROOF, claim, idOf, putOrder, putReceipt } from './helpers/tables-display-evidence-fixture.mjs';

const attempt = p => p.then(value => ({ value }), error => ({ error }));
const settle = ms => new Promise(resolve => setTimeout(resolve, ms));
const PAIR = ['BAR6', '8'].map(idOf);
const LOCK = "select pg_advisory_xact_lock(hashtextextended('pos_open_orders:'||$1,0))";
const CLOSED = "closure_receipt_id=200,closure_merged_into_order_id='six',closure_confirmed_at=clock_timestamp(),closure_evidence_hash=";
const OPENED = 'closure_receipt_id=null,closure_merged_into_order_id=null,closure_confirmed_at=null,closure_evidence_hash=null';
const CANCEL = 'update pos_sales_receipts set is_canceled=true,payment_status=4 where id=200';

async function pair(db, day) {
  await putReceipt(db, day, 200, 'six', 'BAR6, 8'); await putOrder(db, day, 'six');
  await putOrder(db, day, 'eight', { table: '8', start: 50, closedBy: 200, into: 'six' });
}
const clean = (client, day, c, n, actor) => { const key = c.keys[idOf('8')];
  return client.query('select public.tables_cleaning_confirm_v1($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) r', [scope, day, idOf('8'), actor,
    '00000000-0000-4000-8000-' + String(n).padStart(12, '0'), key.receiptId, key.evidenceKey, JSON.stringify(c.snapshot), JSON.stringify(c.receipts)]).then(r => r.rows[0].r); };
/** What the collector's commit does to a closed order: delete, insert without the closure, restore it. */
async function rewrite(client, change) {
  await client.query(LOCK, [scope]);
  const { rows: [{ hash }] } = await client.query("select closure_evidence_hash hash from pos_open_orders_private.orders where order_id='eight'");
  await client.query('create temp table kept on commit drop as select * from pos_open_orders_private.orders');
  await client.query('delete from pos_open_orders_private.orders');
  await client.query('update kept set ' + OPENED);
  await client.query('insert into pos_open_orders_private.orders select * from kept');
  if (!change) await client.query(`update pos_open_orders_private.orders set ${CLOSED}'${hash}' where order_id='eight'`);
  return hash;
}

test('native PostgreSQL merge proof: races, collector rewrites and cost',
  { skip: !process.env.QA_POSTGRES_BIN && 'QA_POSTGRES_BIN not set', timeout: 120000 }, async t => {
    const cwd = process.cwd(), dir = path.join(cwd, '.local/tables-merge-proof'); mkdirSync(dir, { recursive: true }); process.chdir(dir);
    const runtime = await nativeInventoryPostgres({ testContext: t }), metrics = []; t.diagnostic(runtime.version);
    const scenario = (name, after, run) => t.test(name, { timeout: 40000 }, async () => {
      const db = new runtime.Database(); await db.ready; const day = await installAutoFixture(db, { chain: CHAIN, after });
      await db.exec('update table_operations_private.config set enabled=true'); const activation = await enableAuto(db);
      const a = await runtime.connect(db.name), b = await runtime.connect(db.name);
      const count = async name => Number((await db.query(`select count(*) n from table_operations_private.${name}`)).rows[0].n);
      const auto = () => autoContext(db, day, activation);
      try { await run({ db, a, b, day, activation, count, auto }); assert.equal(Number((await db.query('select deadlocks from pg_stat_database where datname=current_database()')).rows[0].deadlocks), 0); }
      finally { await a.query('rollback'); await b.query('rollback'); await a.end(); await b.end(); await db.close(); }
    });
    try {
      await scenario('concurrent observers and two staff members save each merged table once', [DISPLAY, PROOF], async ({ db, a, b, day, activation, count, auto }) => {
        await pair(db, day); const c = await auto();
        const both = await Promise.all([observe(a, day, activation, c, PAIR), observe(b, day, activation, c, PAIR)]);
        assert.deepEqual([both[0].saved + both[1].saved, await count('payment_observations')], [2, 2]);
        const manual = await context(db, day), done = await Promise.all([clean(a, day, manual, 1, 1), clean(b, day, manual, 2, 2)]);
        assert.equal(done[0].eventId, done[1].eventId); assert.equal(await count('cleaning_events'), 1);
        assert.deepEqual((await auto()).cleanedTableIds, [idOf('8')]);
      });
      await scenario('a collector rewrite keeps timer and cleaning; a changed closure ends them for good', [DISPLAY, PROOF], async ({ db, a, b, day, activation, count, auto }) => {
        await pair(db, day); await observe(db, day, activation, undefined, PAIR);
        const first = (await auto()).observations, manual = await context(db, day);
        await b.query('begin'); await rewrite(b);
        const waiting = attempt(clean(a, day, manual, 1, 1)); await settle(300); await b.query('commit');
        // The clean submitted before the rewrite either still matches the committed facts or is refused.
        const outcome = await waiting; if (outcome.error) { assert.equal(outcome.error.code, 'PT409'); await clean(a, day, await context(db, day), 1, 1); }
        assert.deepEqual((await auto()).observations, first);
        await b.query('begin'); await rewrite(b); await b.query('commit');
        assert.deepEqual([await count('auto_invalidations'), await count('invalidations'), await count('cleaning_events')], [0, 0, 1]);
        await b.query('begin'); const hash = await rewrite(b, true); await b.query('commit');
        assert.deepEqual([await count('auto_invalidations'), await count('invalidations')], [2, 1]);
        await b.query(`update pos_open_orders_private.orders set ${CLOSED}'${hash}' where order_id='eight'`);
        const c = await auto(); assert.deepEqual([c.observations, c.cleanedTableIds], [{}, []]);
      });
      await scenario('cancellation first: a waiting confirmation and the observer are refused', [DISPLAY, PROOF], async ({ db, a, b, day, activation, count, auto }) => {
        await pair(db, day); const manual = await context(db, day), c = await auto();
        await b.query('begin'); await b.query(CANCEL);
        assert.equal((await attempt(observe(a, day, activation, c, PAIR))).error?.code, '55P03');
        const waiting = attempt(clean(a, day, manual, 1, 1)); await settle(300); await b.query('commit');
        assert.equal((await waiting).error?.code, 'PT409');
        assert.equal((await attempt(observe(a, day, activation, c, PAIR))).error?.code, 'PT409');
        assert.deepEqual([await count('cleaning_events'), await count('payment_observations')], [0, 0]);
      });
      await scenario('confirmation first, cancellation second: saved cleaning and timers are invalidated', [DISPLAY, PROOF], async ({ db, a, b, day, activation, count, auto }) => {
        await pair(db, day); await observe(db, day, activation, undefined, PAIR); const manual = await context(db, day);
        await a.query('begin'); await clean(a, day, manual, 1, 1);
        const canceling = b.query(CANCEL); await settle(200); await a.query('commit'); await canceling;
        assert.deepEqual([await count('cleaning_events'), await count('invalidations'), await count('auto_invalidations')], [1, 1, 2]);
        const c = await auto(); assert.deepEqual([c.cleanedTableIds, c.observations, c.keys[idOf('8')]], [[], {}, undefined]);
      });
      await scenario('own receipt of the merged order committed before a waiting confirmation: refused; after one: invalidated', [DISPLAY, PROOF], async ({ db, a, b, day, activation, count, auto }) => {
        await pair(db, day); await observe(db, day, activation, undefined, PAIR); const manual = await context(db, day);
        await b.query('begin'); await putReceipt(b, day, 201, 'eight', '7', { paidAgo: 1 });
        const waiting = attempt(clean(a, day, manual, 1, 1)); await settle(300); await b.query('commit');
        assert.equal((await waiting).error?.code, 'PT409');
        assert.deepEqual([await count('cleaning_events'), await count('auto_invalidations'), (await auto()).keys[idOf('BAR6')]], [0, 2, undefined]);
        await db.exec('delete from pos_sales_receipts where id=201'); const again = await context(db, day);
        await a.query('begin'); await clean(a, day, again, 2, 1);
        const own = putReceipt(b, day, 201, 'eight', null, { paidAgo: 1 }); await settle(200); await a.query('commit'); await own;
        assert.deepEqual([await count('cleaning_events'), await count('invalidations')], [1, 1]);
      });
      await scenario('new guest committed before a waiting confirmation: only that table is refused', [DISPLAY, PROOF], async ({ db, a, b, day, count, auto }) => {
        await pair(db, day); const manual = await context(db, day);
        await b.query('begin'); await b.query(LOCK, [scope]); await putOrder(b, day, 'guest', { table: '8', start: 1, status: 1 });
        const waiting = attempt(clean(a, day, manual, 1, 1)); await settle(300); await b.query('commit');
        assert.equal((await waiting).error?.code, 'PT409'); assert.equal(await count('cleaning_events'), 0);
        const c = await auto(); assert.deepEqual([c.keys[idOf('8')], c.keys[idOf('BAR6')]?.receiptId], [undefined, 200]);
      });
      // One busy evening: 27 tables, 120 receipts x 6 lines, 120 orders, one merged payment.
      await scenario('cost of one read before and after', [DISPLAY], async ({ db, day, activation }) => {
        const names = (await db.query('select table_name from table_operations_private.catalog order by 1')).rows.map(r => r.table_name);
        for (let i = 0; i < 120; i++) { await putReceipt(db, day, 1000 + i, 'load-' + i, names[i % 25], { paidAgo: 125 - i, details: Array(6).fill({ ItemName: 'Synthetic', Amount: 1 }) });
          await putOrder(db, day, 'load-' + i, { start: 130 - i }); }
        await putReceipt(db, day, 200, 'six', 'BAR6, 8', { paidAgo: 1 }); await putOrder(db, day, 'six'); await putOrder(db, day, 'eight', { table: '8', start: 50, closedBy: 200, into: 'six' });
        await db.exec("insert into pos_sales_receipt_lines select r.id*10+g,r.id,'cukcuk','Synthetic',1,20000,false from pos_sales_receipts r cross join generate_series(1,6) g; analyze");
        const measure = async label => { const times = []; let last;
          for (let i = 0; i < 11; i++) { const s = performance.now(); last = await autoContext(db, day, activation); if (i >= 2) times.push(performance.now() - s); }
          times.sort((x, y) => x - y); metrics.push({ case: label, medianMs: +times[4].toFixed(1), maxMs: +times[8].toFixed(1), keys: Object.keys(last.keys).length }); return times[4]; };
        const write = async label => { const times = [];
          for (let i = 0; i < 5; i++) { const s = performance.now(); await db.exec('begin;' + "update pos_open_orders_private.orders set order_no=order_no||'x';commit"); times.push(performance.now() - s); }
          times.sort((x, y) => x - y); metrics.push({ case: label, medianMs: +times[2].toFixed(1) }); return times[2]; };
        const old = await measure('161754, idle'); let run = await claim(db, day); const oldRun = await measure('161754, collecting'); await run.finish(); await write('161754, 122 order rows rewritten');
        await db.exec(PROOF);
        const next = await measure('FIX-02, idle'); run = await claim(db, day); const nextRun = await measure('FIX-02, collecting'); await run.finish(); await write('FIX-02, 122 order rows rewritten');
        t.diagnostic(JSON.stringify(metrics));
        assert.ok(next < old * 1.25 + 10 && nextRun < oldRun * 1.25 + 10, JSON.stringify(metrics));
      });
    } finally { writeFileSync(path.join(dir, 'native-metrics.json'), JSON.stringify({ version: runtime.version, metrics }, null, 2)); process.chdir(cwd); }
  });
