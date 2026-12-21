// BABA-NOTIFICATION-09-EXPANSION-FIX on real PostgreSQL with independent connections (throwaway local
// cluster, same pinned local-only binaries as the 01-B suites): the transition triggers never wait on a
// running synchronization, a business row lock never blocks a synchronization, concurrent
// synchronizations answer busy, a trigger that cannot record in time gives up without failing the write,
// and the install (no baseline scan) on a synthetic volume while business writes continue.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { WORK_MIGRATION, workChainBefore, agePolicySql } from './helpers/work-notification-fixture.mjs';

const timed = async promise => { const started = performance.now(); const value = await promise; return [value, performance.now() - started]; };
const r = async (c, sql, args) => (await c.query(sql, args)).rows;
const sync = async (c, type, subject) => (await c.query('select public.notification_work_sync_v1($1,$2) r', [type, subject])).rows[0].r;
const marks = async (c, id) => (await r(c, 'select edge from notification_private.work_marks where subject_id=$1 order by id', [id])).map(x => x.edge);

test('09-EXPANSION-FIX real PostgreSQL contention', { timeout: 300000 }, async t => {
  const cluster = await startPushCluster('work-conc', { bare: true });
  const { admin } = cluster;
  try {
    t.diagnostic((await admin.query('select version() v')).rows[0].v);
    for (const sql of workChainBefore) await admin.query(sql);
    // Synthetic volume before the install (business rows only; nothing is scanned by the install).
    await admin.query(`
      insert into public.inventory select g,'Item '||g,'Mặt hàng '||g,case when g%2=0 then 'bar' else 'kitchen' end,'ea',
        10,5,true,true,null from generate_series(1,5000) g;
      insert into public.inventory_logs(id,item_name,business_date,reason,created_at)
        select g,'Item '||(g%5000),current_date - (g%400),'purchase',now() - (g%400) * interval '1 day' from generate_series(1,200000) g;
      insert into public.ledger_inventory_projection_status select g,'synced','OK',now() from generate_series(1,200000) g;
      insert into public.attendance_records(user_id,work_date,status,check_in_at,check_out_at)
        select 1 + g%12, current_date - 1 - g/12, 'done', now() - (g/12+1) * interval '1 day', now() - (g/12+1) * interval '1 day' + interval '8 hours'
        from generate_series(0,59999) g;
      insert into public.pos_sales_receipts select g,'cukcuk',3,false,now(),now(),current_date - (g%400),'R'||g,1000,now()
        from generate_series(1,100000) g;
      analyze;`);

    await t.test('install on the synthetic volume: no scan, business writes continue around it', async () => {
      const writer = await cluster.connect(null);
      let stop = false, worst = 0, writes = 0;
      const loop = (async () => {
        while (!stop) {
          const [, ms] = await timed(writer.query('update public.inventory set quantity = quantity where id = 77'));
          worst = Math.max(worst, ms); writes += 1;
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      })();
      const [, installMs] = await timed(admin.query(WORK_MIGRATION));
      stop = true; await loop;
      t.diagnostic(`install ${installMs.toFixed(0)} ms; concurrent business writes ${writes}, worst wait ${worst.toFixed(0)} ms`);
      assert.ok(installMs < 5000, `install ${installMs}`);
      assert.ok(worst < 5000);
      assert.equal((await r(admin, 'select count(*)::int n from notification_private.work_subjects'))[0].n, 0);
      for (const type of ['inventory.low_stock', 'attendance.missing_checkout']) {
        await admin.query(`update notification_private.policies set enabled = true where type_code = '${type}'`);
        await admin.query(agePolicySql(type, '5 days'));
      }
    });

    const a = await cluster.connect(), b = await cluster.connect(null), c = await cluster.connect();

    await t.test('a business write during a long synchronization is not blocked, and its transition survives', async () => {
      await admin.query('update public.inventory set quantity = 1 where id = 1');
      await a.query('begin');
      try {
      assert.equal((await sync(a, 'inventory.low_stock', 1)).results[0].status, 'created');
      // The synchronization transaction is still open (subject row lock, consumed marks).
      const [, restockMs] = await timed(b.query('update public.inventory set quantity = 20 where id = 1'));
      const [, lowMs] = await timed(b.query('update public.inventory set quantity = 0 where id = 1'));
      t.diagnostic(`inventory writes during sync: ${restockMs.toFixed(1)} / ${lowMs.toFixed(1)} ms`);
      assert.ok(restockMs < 200 && lowMs < 200);
      // A second synchronization of the same subject meanwhile: busy / retry, never waits.
      const [second, secondMs] = await timed(sync(c, 'inventory.low_stock', 1));
      assert.ok(second.status === 'busy' || second.results?.[0]?.status === 'retry', JSON.stringify(second));
      assert.ok(secondMs < 1000);
      await a.query('commit');
      } finally { await a.query('rollback').catch(() => {}); }
      assert.deepEqual(await marks(admin, 1), ['clear', 'open'], 'transitions after the decision are kept');
      const next = (await sync(a, 'inventory.low_stock', 1)).results[0];
      assert.deepEqual([next.previous?.status, next.status], ['resolved', 'created']);
      assert.deepEqual(await marks(admin, 1), []);
    });

    await t.test('attendance check-out during a long synchronization is not blocked', async () => {
      await admin.query('delete from public.attendance_records where user_id = 3 and work_date = current_date - 2');
      const [{ id }] = await r(admin, `insert into public.attendance_records(user_id,work_date,status,check_in_at)
        values (3, current_date - 2, 'working', now() - interval '2 days') returning id::int`);
      await a.query('begin');
      try {
        const first = (await sync(a, 'attendance.missing_checkout', id)).results[0];
        assert.equal(first.status, 'created', JSON.stringify(first));
        const [, ms] = await timed(b.query(`update public.attendance_records set check_out_at = now(), status = 'done' where id = ${id}`));
        t.diagnostic(`check-out during sync: ${ms.toFixed(1)} ms`);
        assert.ok(ms < 200);
        await a.query('commit');
      } finally { await a.query('rollback').catch(() => {}); }
      assert.equal((await sync(a, 'attendance.missing_checkout', id)).results[0].status, 'resolved');
    });

    await t.test('a business row lock held by a slow write never blocks the synchronization', async () => {
      await admin.query('update public.inventory set quantity = 2 where id = 2');
      await b.query('begin');
      await b.query('update public.inventory set note = $1 where id = 2', ['slow write']);
      const [result, ms] = await timed(sync(a, 'inventory.low_stock', 2));
      t.diagnostic(`sync beside a held business row lock: ${ms.toFixed(1)} ms`);
      assert.equal(result.results[0].status, 'created');
      assert.ok(ms < 500);
      await b.query('commit');
    });

    await t.test('a trigger that cannot record within its lock timeout gives up; the business write commits', async () => {
      const locker = await cluster.connect(null);
      await locker.query('begin');
      await locker.query('lock table notification_private.work_marks in access exclusive mode');
      const [, ms] = await timed(b.query('update public.inventory set quantity = 1 where id = 3'));
      t.diagnostic(`write while the mark table is locked: ${ms.toFixed(1)} ms`);
      await locker.query('rollback');
      assert.ok(ms < 1000, `${ms}`);
      assert.equal(Number((await r(admin, 'select quantity from public.inventory where id = 3'))[0].quantity), 1);
      assert.deepEqual(await marks(admin, 3), [], 'transition not recorded (reported as a conservative gap)');
      // Without its transition the occurrence has no reliable fact time: not sent.
      assert.equal((await sync(a, 'inventory.low_stock', 3)).results[0].reason, 'no_fact_time');
    });

    await t.test('parallel write bursts and sweeps: no write waits, every transition is consumed once', async () => {
      const writers = []; for (let i = 0; i < 4; i++) writers.push(await cluster.connect(null));
      const sweepers = [a, c];
      let worst = 0;
      await Promise.all([
        ...writers.map(async (w, i) => {
          for (let n = 0; n < 40; n++) {
            const [, ms] = await timed(w.query(`update public.inventory set quantity = ${n % 2 ? 9 : 1} where id = ${100 + i}`));
            worst = Math.max(worst, ms);
          }
        }),
        ...sweepers.map(async s => { for (let n = 0; n < 30; n++) for (let i = 0; i < 4; i++) await sync(s, 'inventory.low_stock', 100 + i); }),
      ]);
      t.diagnostic(`worst write during parallel sweeps: ${worst.toFixed(1)} ms`);
      assert.ok(worst < 500);
      for (let i = 0; i < 4; i++) await sync(a, 'inventory.low_stock', 100 + i);
      assert.equal((await r(admin, 'select count(*)::int n from notification_private.work_marks where subject_id between 100 and 103'))[0].n, 0);
      // Final state agrees with the business row: the last write set 9 (not low) -> no open notification.
      const open = await r(admin, `select subject_id from notification_private.notifications
        where type_code='inventory.low_stock' and subject_id in ('100','101','102','103') and status='open'`);
      assert.deepEqual(open, []);
      const gens = await r(admin, `select subject_id::int, generation::int g from notification_private.work_subjects
        where type_code='inventory.low_stock' and subject_id between 100 and 103 order by 1`);
      t.diagnostic(`generations recorded: ${JSON.stringify(gens)}`);
    });

    await t.test('targets of a paying write wait briefly for a running synchronization, else leave a transition', async () => {
      await admin.query(`update notification_private.policies set enabled = true where type_code = 'sales.pos_unpaid_long'`);
      await admin.query(agePolicySql('sales.pos_unpaid_long', '5 days'));
      await admin.query(`insert into public.pos_sales_receipts values (900001,'cukcuk',1,false,now()-interval '40 minutes',null,current_date,'RX1',1,now()),
        (900002,'cukcuk',1,false,now()-interval '40 minutes',null,current_date,'RX2',1,now())`);
      for (const id of [900001, 900002]) assert.equal((await sync(admin, 'sales.pos_unpaid_long', id)).results[0].status, 'created');
      const targets = (c, id) => c.query("select public.notification_work_sync_targets_v1('pos_receipt', $1::bigint[]) r", [[id]]).then(x => x.rows[0].r);
      const status = async id => (await r(admin, "select status from notification_private.notifications where type_code='sales.pos_unpaid_long' and subject_id=$1", [String(id)]))[0].status;
      // A sweep's synchronization of the receipt is running (it read the state before the payment).
      await a.query('begin');
      try {
        await sync(a, 'sales.pos_unpaid_long', 900001);
        await b.query('update public.pos_sales_receipts set payment_status = 3 where id = 900001');
        const pending = timed(targets(c, 900001));
        await new Promise(resolve => setTimeout(resolve, 300));
        await a.query('commit');
        const [result, ms] = await pending;
        t.diagnostic(`targets waited ${ms.toFixed(0)} ms for the running sync`);
        assert.equal(result.results[0].sync.results[0].status, 'resolved', JSON.stringify(result));
      } finally { await a.query('rollback').catch(() => {}); }
      assert.equal(await status(900001), 'resolved');
      // Held longer than the 1-second wait: busy, with a transition kept for the next sweep.
      await a.query('begin');
      try {
        await sync(a, 'sales.pos_unpaid_long', 900002);
        await b.query('update public.pos_sales_receipts set payment_status = 3 where id = 900002');
        const [result, ms] = await timed(targets(c, 900002));
        t.diagnostic(`targets gave up after ${ms.toFixed(0)} ms`);
        assert.deepEqual(result.results[0].sync, { status: 'busy', marked: true });
        assert.ok(ms < 2000);
        await a.query('commit');
      } finally { await a.query('rollback').catch(() => {}); }
      const found = (await c.query('select public.notification_work_candidates_v1(20, true) r')).rows[0].r.items;
      assert.ok(found.some(i => i.type === 'sales.pos_unpaid_long' && Number(i.subject) === 900002), JSON.stringify(found));
      assert.equal((await sync(c, 'sales.pos_unpaid_long', 900002)).results[0].status, 'resolved');
      assert.equal(await status(900002), 'resolved');
    });

    await t.test('two instances: a delayed release of an expired lease never ends the newer lease', async () => {
      const types = ['attendance.early_leave_review', 'attendance.missing_checkout'];
      const take = (c, lease) => c.query('select public.notification_work_candidates_v1(20, false, $1::text[], $2::uuid) r', [types, lease ?? null]).then(x => x.rows[0].r);
      const release = (c, lease) => c.query('select public.notification_work_release_v1($1::text[], $2::uuid) r', [types, lease]).then(x => x.rows[0].r);
      const one = await take(a);
      await admin.query("update notification_private.work_gates set started_at = now() - interval '31 seconds'");
      const [two, three] = await Promise.all([take(c), take(a)]);
      assert.deepEqual([two.status, three.status].sort(), ['ok', 'throttled'], 'exactly one instance takes the expired lease');
      const owner = two.status === 'ok' ? two.lease : three.lease;
      assert.deepEqual(await release(c, one.lease), { status: 'not_owner', again: false });
      assert.equal((await take(a)).status, 'throttled');
      assert.deepEqual(await release(a, owner), { status: 'ok', again: true });
    });

    await t.test('candidate query cost on the synthetic volume', async () => {
      const [, ms] = await timed(a.query('select public.notification_work_candidates_v1(20, true) r'));
      t.diagnostic(`candidates (force, 20) ${ms.toFixed(1)} ms`);
      assert.ok(ms < 1500);
    });
  } finally {
    await cluster.stop();
  }
});
