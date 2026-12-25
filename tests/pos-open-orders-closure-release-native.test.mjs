// Independent PostgreSQL sessions: a merged bill canceled or reissued while the real collector commits (FIX-03).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { nativeInventoryPostgres } from './helpers/inventory-native-postgres.mjs';
import { installAutoFixture, enableAuto, autoContext, observe } from './helpers/tables-auto-normal-fixture.mjs';
import { context, scope } from './helpers/tables-cleaning-fixture.mjs';
import { CHAIN, DISPLAY, PROOF, RELEASE, ORDINARY, board2242, idOf, putReceipt, sql } from './helpers/tables-display-evidence-fixture.mjs';

const attempt = p => p.then(value => ({ value }), error => ({ error }));
const settle = ms => new Promise(resolve => setTimeout(resolve, ms));
const PAIR = ['BAR6', '8'].map(idOf);
const CANCEL = id => `update pos_sales_receipts set is_canceled=true,payment_status=4,status_changed_at=clock_timestamp() where id=${id}`;
const WAITING = "select 1 from pg_locks where not granted and relation='public.pos_sales_receipts'::regclass";

async function installReservationScope(db) {
  await db.exec(`create schema if not exists extensions;
    alter table public.pos_sales_receipts add column ref_id text, add column is_modified boolean,
      add column synced_at timestamptz, add column updated_at timestamptz;
    create table public.pos_sales_sync_runs(id bigint primary key, source text, branch_id text, business_date date,
      status text, source_complete boolean, error_message text, started_at timestamptz, finished_at timestamptz, request_params jsonb);`);
  await db.exec(sql('20261102113150_pos_reliable_cukcuk_ingestion.sql').split('create table pos_ingest_private.snapshots')[0]);
  for (const name of ['20261114120000_create_reservation_inbox_foundation','20261114120001_reservation_phase1_hardening',
    '20261224133143_reservation_duration_and_overlap_review','20261224133508_reservation_pos_reconciliation',
    '20261224144027_reservation_pos_completion_revalidation','20261225081902_reservation_pos_partial_scope']) {
    await db.exec(sql(`${name}.sql`));
  }
}

test('native PostgreSQL closure release: cancel and reissue against a running commit',
  { skip: !process.env.QA_POSTGRES_BIN && 'QA_POSTGRES_BIN not set', timeout: 170000 }, async t => {
    const cwd = process.cwd(), dir = path.join(cwd, '.local/closure-release'); mkdirSync(dir, { recursive: true }); process.chdir(dir);
    const runtime = await nativeInventoryPostgres({ testContext: t }), metrics = []; t.diagnostic(runtime.version);
    const scenario = (name, run, after = [DISPLAY, PROOF, RELEASE], observer) => t.test(name, { timeout: 60000 }, async () => {
      const db = new runtime.Database(); await db.ready; const day = await installAutoFixture(db, { chain: CHAIN, after });
      if (observer) await installReservationScope(db);
      await db.exec('update table_operations_private.config set enabled=true'); const activation = await enableAuto(db);
      const other = await runtime.connect(db.name), board = await board2242(db, day, observer);
      const auto = () => autoContext(db, day, activation);
      const keys = async (names = ['8', 'BAR6']) => { const c = await auto(); return names.map(n => c.keys[idOf(n)]?.receiptId ?? null); };
      const row = async id => (await db.query('select closure_receipt_id::int c,quarantined_at is not null q,merge_target_order_id l from pos_open_orders_private.orders where order_id=$1', [id])).rows[0];
      /** Until the commit waits for the receipts another session is changing. */
      const blocked = async () => { for (let i = 0; i < 400; i++) { if ((await other.query(WAITING)).rowCount) return; await settle(10); } assert.fail('nobody waited'); };
      try {
        await run({ db, day, activation, other, board, auto, keys, row, blocked });
        assert.equal(Number((await db.query('select deadlocks from pg_stat_database where datname=current_database()')).rows[0].deadlocks), 0);
      } finally { await other.query('rollback'); await other.end(); await db.close(); }
    });
    try {
      const notified = [];
      await scenario('reservation scope includes extra quarantines from a concurrent receipt cancellation', async ({ db, other, board, blocked }) => {
        assert.equal(notified.length,1,'the first full run attests BAR11');
        const guest=board.guest('independent','1');
        await other.query('begin'); await other.query(CANCEL(board.mergedReceipt));
        const run=board.tryCollect(); await blocked(); await other.query('commit');
        const result=await run;
        assert.deepEqual([result.status,result.quarantined,result.reservationScopeReady],['committed',2,true]);
        assert.equal(notified.at(-1),result.runId);
        const { impact, manifest } = (await db.query(`select q.impact,r.manifest from reservation_private.pos_run_quarantine q
          join pos_open_orders_private.runs r on r.id=q.run_id where r.id=$1`,[result.runId])).rows[0];
        assert.equal(manifest.quarantinedCount,1,'the collector only sent BAR11');
        assert.ok(manifest.reservationNewOrders.some(o=>o.orderId===guest.orderId));
        const { matches } = (await db.query(`select reservation_private.parse_instant($1)=finished_at matches
          from pos_open_orders_private.runs where id=$2`,[manifest.reservationBaselineFinishedAt,notified[0]])).rows[0];
        assert.equal(matches,true);
        assert.deepEqual(impact.map(q=>[q.seed,q.tables]),[['m-eight',['8','bar6']],['q-old',['bar11']]]);
        const next=await board.tryCollect();
        assert.equal(next.reservationScopeReady,true);
        assert.deepEqual((await db.query('select impact from reservation_private.pos_run_quarantine where run_id=$1',[next.runId])).rows[0].impact,impact);
      }, [DISPLAY, PROOF, RELEASE], id=>notified.push(id));

      await scenario('canceled after the collector read it as valid: released in that same commit, others untouched', async ({ db, day, activation, other, board, auto, keys, row, blocked }) => {
        await observe(db, day, activation, undefined, [...PAIR, ...ORDINARY.map(idOf)]); const before = (await auto()).observations;
        await other.query('begin'); await other.query(CANCEL(board.mergedReceipt));
        const run = board.tryCollect(); await blocked(); await other.query('commit');
        const result = await run; assert.deepEqual([result.status, result.quarantined], ['committed', 2]);
        assert.deepEqual([await row('m-eight'), await keys()], [{ c: null, q: true, l: null }, [null, null]]);
        for (let i = 0; i < 3; i++) await board.collect();
        const after = (await auto()).observations; for (const n of ORDINARY) assert.deepEqual(after[idOf(n)], before[idOf(n)], n);
        assert.deepEqual(PAIR.map(id => after[id]), [undefined, undefined]);
      });
      await scenario('a cancellation that rolls back releases nothing', async ({ db, day, activation, other, board, auto, keys, row, blocked }) => {
        await observe(db, day, activation, undefined, PAIR); const before = (await auto()).observations;
        await other.query('begin'); await other.query(CANCEL(board.mergedReceipt));
        const run = board.tryCollect(); await blocked(); await other.query('rollback');
        assert.equal((await run).status, 'committed');
        assert.deepEqual([(await row('m-eight')).c, await keys(), (await auto()).observations], [board.mergedReceipt, [board.mergedReceipt, board.mergedReceipt], before]);
      });
      await scenario('a cancellation behind the commit lock waits for it; the next collection releases', async ({ db, other, board, keys, row }) => {
        const holder = await runtime.connect(db.name);
        try {
          await holder.query('begin'); await holder.query('lock table public.pos_sales_receipts in share mode'); // the lock a running commit holds
          const cancel = attempt(other.query(CANCEL(board.mergedReceipt))); await settle(200);
          assert.equal((await holder.query(WAITING)).rowCount, 1);
          await holder.query('commit'); assert.equal((await cancel).error, undefined);
          assert.deepEqual([(await row('m-eight')).c, await keys()], [board.mergedReceipt, [null, null]]); // locked at once, released next
          await board.collect(); assert.deepEqual(await row('m-eight'), { c: null, q: true, l: null });
        } finally { await holder.query('rollback'); await holder.end(); }
      });
      await scenario('canceled and reissued in one transaction during a commit: no old key, timer or cleaning returns', async ({ db, day, activation, other, board, auto, keys, row, blocked }) => {
        await observe(db, day, activation, undefined, PAIR); const c = await context(db, day), key = c.keys[idOf('8')];
        const clean = client => client.query('select public.tables_cleaning_confirm_v1($1,$2,$3,1,$4,$5,$6,$7::jsonb,$8::jsonb)', [scope, day, idOf('8'), '00000000-0000-4000-8000-000000000001',
          key.receiptId, key.evidenceKey, JSON.stringify(c.snapshot), JSON.stringify(c.receipts)]);
        await other.query('begin'); await other.query(CANCEL(board.mergedReceipt));
        await putReceipt(other, day, 700, 'm-six', 'BAR6, 8', { paidAgo: 1, amount: 200000, details: board.mergedDetails });
        const run = board.tryCollect(); await blocked(); await other.query('commit');
        assert.equal((await run).status, 'committed'); assert.deepEqual([(await row('m-eight')).q, await keys()], [true, [null, null]]);
        assert.equal((await attempt(clean(db))).error?.code, 'PT409');
        for (let i = 0; i < 2; i++) await board.collect();
        const now = await auto(); assert.deepEqual([PAIR.map(id => now.observations[id]), now.cleanedTableIds, await keys()], [[undefined, undefined], [], [null, null]]);
      });
      await scenario('linked merge canceled during a commit: never quarantined, back to its link', async ({ other, board, keys, row, blocked }) => {
        const a = board.guest('l-three', '3', 9), c = board.guest('l-two', 'BAR2', 8); await board.collect();
        board.merge(a, c); await board.collect(); await board.pay(a, 900); await board.collect();
        assert.equal((await row('l-two')).c, 900);
        await other.query('begin'); await other.query(CANCEL(900)); const run = board.tryCollect(); await blocked(); await other.query('commit');
        assert.equal((await run).status, 'committed'); await board.collect();
        assert.deepEqual([await row('l-two'), await keys(['3', 'BAR2']), await keys()], [{ c: null, q: false, l: 'l-three' }, [null, null], [board.mergedReceipt, board.mergedReceipt]]);
      });
      await scenario('receipts locked longer than the limit: the run fails, the snapshot stays, the next one succeeds', async ({ other, board, row }) => {
        await other.query('begin'); await other.query(CANCEL(board.mergedReceipt));
        const started = performance.now(), result = await board.tryCollect(), waited = performance.now() - started;
        assert.deepEqual([result, (await row('m-eight')).c], [{ status: 'failed', code: 'open_orders_vanished' }, board.mergedReceipt]);
        assert.ok(waited > 9000 && waited < 15000, String(waited));
        await other.query('commit'); await board.collect(); assert.equal((await row('m-eight')).q, true);
      });
      for (const [label, after, observer] of [['before', [DISPLAY, PROOF]], ['after', [DISPLAY, PROOF, RELEASE]],
        ['reservation scope enabled', [DISPLAY, PROOF, RELEASE], () => {}]]) {
        await scenario(`cost ${label}: a collection with one merge and 500 more receipts`, async ({ db, day, board }) => {
          await db.query(`insert into pos_sales_receipts(id,source,branch_id,business_date,payment_status,is_canceled,total_amount,final_amount,ref_date,raw_json)
            select 5000+n,'cukcuk',b.branch_id,$1::date,3,false,100000,100000,clock_timestamp()-interval '1 hour',jsonb_build_object('OrderId','x'||n,'TableName','7','pad',repeat(md5(n::text),120))
            from generate_series(1,500) n, (select branch_id from pos_sales_receipts limit 1) b`, [day]);
          await db.exec('analyze');
          const times = []; for (let i = 0; i < 15; i++) { const s = performance.now(); await board.collect(); times.push(performance.now() - s); }
          times.sort((x, y) => x - y); metrics.push({ label, medianMs: +times[7].toFixed(1), maxMs: +times[14].toFixed(1) }); t.diagnostic(JSON.stringify(metrics.at(-1)));
        }, after, observer);
      }
    } finally { writeFileSync(path.join(dir, 'native-metrics.json'), JSON.stringify({ version: runtime.version, metrics }, null, 2)); process.chdir(cwd); }
  });
