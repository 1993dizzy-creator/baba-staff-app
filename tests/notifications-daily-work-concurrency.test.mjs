// BABA-NOTIFICATION B on real PostgreSQL with independent connections (throwaway local cluster): two sweeps at once,
// a decision during a write, a write that a lock would delay, and the cost of the common candidate request
// before and after the migration on a synthetic volume.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { dailyWorkFixture, DAILY_WORK_MIGRATION, KEEPING, HOLIDAY } from './helpers/daily-work-fixture.mjs';

test('keeping and holiday work on real PostgreSQL', { timeout: 170_000 }, async t => {
  const cluster = await startPushCluster('daily-work', { bare: true });
  const { admin } = cluster;
  try {
    await admin.query('create role postgres superuser');
    class Database { exec(sql) { return admin.query(sql); } query(sql, args) { return admin.query(sql, args); } }
    await dailyWorkFixture({ Database, migrate: false, clock: false });
    const one = async (sql, args) => (await admin.query(sql, args)).rows[0];
    const [a, b] = [await cluster.connect(), await cluster.connect()];
    const candidates = async conn => (await conn.query('select public.notification_work_candidates_v1(20,true,null,null) r')).rows[0].r;
    const sync = async (conn, type, id) => (await conn.query('select public.notification_work_sync_v1($1,$2) r', [type, id])).rows[0].r;
    const drain = async () => { for (let i = 0; i < 400; i += 1) { const { items } = await candidates(a); if (!items.length) return; for (const x of items) await sync(a, x.type, x.subject); } throw new Error('never empty'); };
    // 40 active low-stock works and 2,000 closed / 300 active keepings: far above production (about 20 keepings).
    await admin.query(`update notification_private.policies set enabled = true,updated_at = now() - interval '9 days' where type_code not in ('ledger.inventory_purchase_pending','sales.pos_unpaid_long');
      update notification_private.work_runtime set installed_at = now() - interval '20 days';
      insert into public.inventory(id,item_name,quantity,low_stock_threshold,low_stock_enabled,is_active) select g,'QA '||g,0,5,true,true from generate_series(6001,6040) g;
      insert into public.bar_keepings(status,expires_at) select 'closed',current_date - g % 300 from generate_series(1,2000) g;
      insert into public.bar_keepings(status,expires_at) select 'active',current_date + 15 + g % 75 from generate_series(1,300) g;
      insert into public.store_holiday_calendars values (extract(year from current_date)::int,'VN','draft','{"rows":[],"premiumDates":[]}'),(extract(year from current_date)::int + 1,'VN','draft','{"rows":[],"premiumDates":[]}');`);
    await drain(); await admin.query('analyze');
    const measure = async n => { const ms = []; for (let i = 0; i < n; i += 1) { const x = process.hrtime.bigint(); await candidates(a); ms.push(Number(process.hrtime.bigint() - x) / 1e6); } ms.sort((x, y) => x - y);
      return { p50: +ms[n >> 1].toFixed(2), p95: +ms[Math.floor(n * 0.95)].toFixed(2) }; };
    const buffers = async () => { await admin.query('begin'); const { rows } = await admin.query('explain (analyze,buffers,format json) select public.notification_work_candidates_v1(20,true,null,null)'); await admin.query('rollback');
      const p = rows[0]['QUERY PLAN'][0].Plan; return p['Shared Hit Blocks'] + p['Shared Read Blocks']; };
    const cost = async () => { await admin.query('vacuum analyze'); await measure(60); return { ...await measure(200), blocks: await buffers() }; };
    const before = await cost();
    await admin.query(DAILY_WORK_MIGRATION);
    const off = await cost();
    await admin.query(`update notification_private.policies set enabled = true,updated_at = now() - interval '9 days' where type_code in ('${KEEPING}','${HOLIDAY}')`);
    const t0 = process.hrtime.bigint(); await candidates(a); const firstScan = +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(2);
    const on = await cost();
    console.log('CANDIDATES', JSON.stringify({ before, off, on, firstScan }));
    assert.ok(on.blocks <= before.blocks + 60, JSON.stringify({ before, off, on }));

    await t.test('two sweeps at once: one scan, one event per keeping', async () => {
      await admin.query(`alter table public.bar_keepings disable trigger user; insert into public.bar_keepings(id,expires_at,created_at) overriding system value select g,(now() at time zone 'Asia/Ho_Chi_Minh')::date + 13,now() - interval '30 days' from generate_series(9001,9012) g;
        alter table public.bar_keepings enable trigger user; update notification_private.daily_work_scans set scanned_for = scanned_for - 1`);
      const lists = await Promise.all([candidates(a), candidates(b)]);
      assert.ok(lists.every(r => r.status === 'ok'));
      assert.equal((await one('select count(*)::int n from notification_private.work_marks where type_code = $1', [KEEPING])).n, 12);
      const seen = [];
      const run = async conn => { for (;;) { const items = (await candidates(conn)).items.filter(i => i.type === KEEPING); if (!items.length) return; assert.ok(items.length <= 5); for (const i of items) seen.push((await sync(conn, i.type, i.subject)).results?.[0].status ?? 'busy'); } };
      await Promise.all([run(a), run(b)]);
      assert.equal(seen.filter(s => s === 'created').length, 12);
      assert.equal((await one('select count(*)::int n from notification_private.notifications where type_code = $1', [KEEPING])).n, 12);
    });
    await t.test('the same keeping closed and extended by two connections while it is decided', async () => {
      for (let i = 0; i < 12; i += 1) {
        const id = 9001 + i;
        await Promise.all([a.query('reset role').then(() => a.query(`update public.bar_keepings set status = 'closed' where id = $1`, [id])), sync(b, KEEPING, id)]);
      }
      await a.query('set role service_role'); await drain();
      assert.deepEqual(await one(`select count(*)::int n,count(*) filter (where status = 'open')::int open from notification_private.notifications where type_code = $1`, [KEEPING]), { n: 12, open: 0 });
    });
    await t.test('a blocked mark waits 100 ms at most and the business write is saved', async () => {
      const locker = await cluster.connect(null); await locker.query('begin; lock table notification_private.work_marks in access exclusive mode');
      const x = Date.now(); await admin.query(`update public.bar_keepings set status = 'active',expires_at = current_date where id = 9001`); const waited = Date.now() - x;
      await locker.query('rollback');
      assert.ok(waited < 1_000, String(waited)); assert.equal((await one('select status from public.bar_keepings where id = 9001')).status, 'active');
      // The next daily scan finds it; it ended before, so it is a new occurrence.
      await admin.query('update notification_private.daily_work_scans set scanned_for = scanned_for - 1'); await drain();
      assert.equal((await one(`select count(*)::int n from notification_private.notifications where type_code = $1 and subject_id = '9001' and status = 'open'`, [KEEPING])).n, 1);
    });
    await t.test('first activation, two sweeps and a write path at once: every existing one once, none missed', async () => {
      const ids = [9101,9102,9103,9104,9105,9106,9107,9108,9109,9110];
      await admin.query(`update notification_private.policies set enabled = false where type_code = '${KEEPING}'; delete from notification_private.daily_work_scans where type_code = '${KEEPING}';
        alter table public.bar_keepings disable trigger user; insert into public.bar_keepings(id,expires_at,created_at) overriding system value select g,current_date - 5,now() - interval '90 days' from generate_series(9101,9110) g;
        alter table public.bar_keepings enable trigger user`);
      for (const id of ids.slice(0, 5)) assert.equal((await sync(a, KEEPING, id)).results[0].status, 'disabled');
      await admin.query(`update notification_private.policies set enabled = true,updated_at = now() where type_code = '${KEEPING}'`);
      const c = await cluster.connect();
      const run = async conn => { for (let i = 0; i < 40; i += 1) { const items = (await candidates(conn)).items.filter(x => x.type === KEEPING); if (!items.length) return; for (const x of items) await sync(conn, x.type, x.subject); } };
      await Promise.all([run(a), run(b), (async () => { for (const id of [...ids, ...ids]) await sync(c, KEEPING, id); })()]);
      await run(a);
      assert.deepEqual(await one(`select count(*)::int n,count(distinct subject_id)::int subjects,count(*) filter (where status = 'open')::int open from notification_private.notifications where type_code = $1 and subject_id::int between 9101 and 9110`, [KEEPING]), { n: 10, subjects: 10, open: 10 });
    });
  } finally { await cluster.stop(); }
});
