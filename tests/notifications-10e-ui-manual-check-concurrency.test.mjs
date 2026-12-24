// BABA-NOTIFICATION-10E-UI on real PostgreSQL with independent connections (throwaway local cluster): two administrators
// at once, a confirmation against the real resolution and against a new observation, and the cost of a 30-item list
// before and after the migration.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { LEDGER, MANUAL_CHECK_MIGRATION, MASTER, OWNER, POS, manualCheckFixture } from './helpers/manual-check-fixture.mjs';

test('confirmations on real PostgreSQL', { timeout: 170_000 }, async t => {
  const cluster = await startPushCluster('manual-check', { bare: true });
  const { admin } = cluster;
  try {
    await admin.query('create role postgres superuser');
    class Database { exec(sql) { return admin.query(sql); } query(sql, args) { return admin.query(sql, args); } }
    const f = await manualCheckFixture({ Database, migrate: false });
    const one = async (sql, args) => (await admin.query(sql, args)).rows[0];
    const [a, b] = [await cluster.connect(), await cluster.connect()];
    const list = async (conn, actor, filter = 'open') => (await conn.query('select public.notification_list_v1($1,$2,null,30) r', [actor, filter])).rows[0].r.items;
    const waiting = async () => { for (let i = 0; i < 200; i++) { if ((await one("select count(*)::int n from pg_stat_activity where wait_event_type='Lock'")).n) return; await new Promise(r => setTimeout(r, 10)); } throw new Error('nobody waited'); };

    await t.test('a 30-item list and the badge: calls, rows read, size and time before and after', async t => {
      await f.publish(f.run(300, [f.item('cash', 'store_cash', 6140000, 6182900), f.item('cho', 'cho_personal_custody', 1374000, 1374400)]));
      await admin.query(`insert into public.pos_sales_receipts(id,table_name) select g,'BAR'||g%20 from generate_series(20000,22999) g`);
      await admin.query(`with n as (insert into notification_private.notifications(type_code,domain,dedupe_key,severity,title_ko,title_vi,body_ko,body_vi,subject_type,subject_id,href,policy_revision,status,resolved_at,resolution_reason)
          select '${POS}','inventory','receipt:'||g||':stock','warning','재고 부족으로 POS 영수증 미차감','x','영업일 2026-12-21 · 영수증 '||g,'x','pos_receipt',g::text,'/admin/sales/receipts',2,
            case when g>=22970 then 'open' else 'resolved' end,case when g>=22970 then null else now() end,case when g>=22970 then null else 'qa' end from generate_series(20000,22999) g returning id)
        insert into notification_private.recipients(notification_id,user_id) select n.id,u from n,unnest(array[${OWNER},${MASTER}]) u`);
      await admin.query('analyze');
      const calls = { open: "select public.notification_list_v1(2,'open',null,30) r", resolved: "select public.notification_list_v1(2,'resolved',null,30) r", badge: 'select public.notification_unread_count_v1(2) r' };
      const measure = async sql => {
        for (let i = 0; i < 5; i++) await admin.query(sql);
        const plan = (await one(`explain (analyze,buffers,format json) ${sql}`))['QUERY PLAN'][0], times = [];
        const reads = async () => { await admin.query('select pg_stat_force_next_flush()'); return Number((await one("select sum(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0)) n from pg_stat_user_tables")).n); };
        const before = await reads(); await admin.query(sql); const tuples = await reads() - before;
        for (let i = 0; i < 30; i++) { const s = performance.now(); await admin.query(sql); times.push(performance.now() - s); }
        return { ms: Number(times.sort((x, y) => x - y)[15].toFixed(2)), buffers: plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'], tuples, bytes: Buffer.byteLength(JSON.stringify((await one(sql)).r)) };
      };
      const result = {};
      for (const [name, sql] of Object.entries(calls)) result[name] = { before: await measure(sql) };
      await admin.query(MANUAL_CHECK_MIGRATION); await admin.query('analyze');
      for (const [name, sql] of Object.entries(calls)) result[name].after = await measure(sql);
      t.diagnostic(JSON.stringify(result));
      for (const [name, { before, after }] of Object.entries(result)) {
        assert.ok(after.buffers <= before.buffers * 3 + 200 && after.ms <= before.ms * 3 + 20, `${name} ${JSON.stringify({ before, after })}`);
      }
      assert.equal((await list(a, OWNER)).length, 30);
      await admin.query(`update notification_private.notifications set status='resolved',resolved_at=now(),resolution_reason='qa' where type_code='${POS}' and status='open'`);
    });

    const check = (conn, actor, item) => conn.query('select public.notification_manual_check_v1($1,$2,$3,$4) r', [actor, item.id, item.typeCode, item.checkVersion]).then(r => r.rows[0].r);
    const audit = async id => (await one('select count(*)::int n from notification_private.manual_checks where notification_id=$1', [id])).n;

    await t.test('two administrators at once: one record, the same answer', async () => {
      const [item] = await list(a, OWNER);
      await a.query('begin'); const first = await check(a, OWNER, item);
      const second = check(b, MASTER, item); await waiting(); await a.query('commit');
      assert.deepEqual([first.status, first.already, await second], ['ok', false, { ...first, already: true }]);
      assert.equal(await audit(item.id), 1);
    });
    await t.test('a confirmation behind a resolution or a changed difference is refused; before them it does not stop them', async () => {
      const [item] = await list(a, OWNER);
      assert.equal(item.typeCode, LEDGER);
      const run = (minutes, sheet) => f.run(minutes, [f.item('cash', 'store_cash', sheet, 6182900), f.item('cho', 'cho_personal_custody', 1374000, 1374400)]
        .map((i, n) => n ? i : { ...i, change: { kind: 'sheet', ref: 'evidence:change', changedAt: f.at(minutes + 10) } }));
      const publish = value => admin.query('select notification_private.ledger_sheet_review_publish($1::jsonb) r', [JSON.stringify(value)]).then(r => r.rows[0].r.results.map(x => x.status));
      await admin.query('begin'); assert.deepEqual(await publish(run(260, 6000000)), ['observed', 'observed']);
      let late = check(b, MASTER, item); await new Promise(r => setTimeout(r, 200)); await admin.query('commit');
      assert.equal((await late).status, 'version_conflict');
      const changed = (await list(a, OWNER))[0];
      await admin.query('begin'); assert.deepEqual(await publish(run(220, 6182900)), ['resolved', 'observed']);
      late = check(b, MASTER, changed); await new Promise(r => setTimeout(r, 200)); await admin.query('commit');
      assert.equal((await late).status, 'already_resolved');
      assert.equal(await audit(item.id), 0);
      assert.deepEqual(await publish(run(180, 6100000)), ['created', 'observed']);
      const next = (await list(a, OWNER))[0];
      await a.query('begin'); assert.equal((await check(a, OWNER, next)).status, 'ok');
      const resolving = publish(run(140, 6182900)); await new Promise(r => setTimeout(r, 200)); await a.query('commit');
      assert.deepEqual([await resolving, await audit(next.id)], [['resolved', 'observed'], 1]);
    });
    await t.test('a row held for long is a failure, never a success or a queue', async () => {
      await f.shortage(9612);
      const item = (await list(a, OWNER)).find(i => i.typeCode === POS);
      await admin.query('begin'); await admin.query('select 1 from notification_private.notifications where id=$1 for update', [item.id]);
      await assert.rejects(check(b, MASTER, item), e => e.code === '55P03'); await admin.query('rollback');
      assert.equal(await audit(item.id), 0);
      assert.equal((await check(b, MASTER, item)).status, 'ok');
    });
  } finally { await cluster.stop(); }
});
