// KEEPING-01 on real PostgreSQL with independent connections (throwaway local cluster): two people at once, and a
// confirmation while the expiry date is changed or the keeping is closed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { KEEPING, OWNER } from './helpers/daily-work-fixture.mjs';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { BAR_LEADER, keepingCheckFixture } from './helpers/keeping-check-fixture.mjs';

test('keeping confirmations on real PostgreSQL', { timeout: 170_000 }, async t => {
  const cluster = await startPushCluster('keeping-check', { bare: true });
  const { admin } = cluster;
  try {
    await admin.query('create role postgres superuser');
    class Database { exec(sql) { return admin.query(sql); } query(sql, args) { return admin.query(sql, args); } }
    const s = await keepingCheckFixture({ Database });
    const [a, b] = [await cluster.connect(), await cluster.connect()];
    const check = (conn, actor, item) => conn.query('select public.notification_manual_check_v1($1,$2,$3,$4) r', [actor, item.id, KEEPING, item.checkVersion]).then(r => r.rows[0].r);
    const sync = (conn, id) => conn.query('select public.notification_work_sync_v1($1,$2) r', [KEEPING, id]).then(r => r.rows[0].r.results[0].status);
    const waiting = async () => { for (let i = 0; i < 200; i++) { if ((await s.rows("select count(*)::int n from pg_stat_activity where wait_event_type='Lock'"))[0].n) return; await new Promise(r => setTimeout(r, 10)); } throw new Error('no wait'); };
    const fresh = async id => { await s.add(id, '2028-06-20'); assert.equal(await sync(a, id), 'created'); return s.card(OWNER, id); };
    const records = async item => (await s.rows('select count(*)::int n from notification_private.manual_checks where notification_id = $1', [item.id]))[0].n;

    await t.test('the owner and the BAR leader at once: one record, the same answer', async () => {
      const item = await fresh(1);
      await a.query('begin'); const first = await check(a, OWNER, item); const second = check(b, BAR_LEADER, item); await waiting(); await a.query('commit');
      assert.deepEqual([first.already, await second, await records(item)], [false, { ...first, already: true }, 1]);
    });
    await t.test('the date changes in another transaction during the confirmation: the new date is asked again', async () => {
      const item = await fresh(2);
      await admin.query('begin'); await admin.query("update public.bar_keepings set expires_at = '2028-06-22' where id = 2");
      assert.equal((await check(a, OWNER, item)).status, 'ok', 'what was shown is still true for everyone');
      await admin.query('commit');
      assert.ok(await s.card(OWNER, 2), 'before the sync'); await sync(b, 2);
      const again = await s.card(OWNER, 2);
      assert.deepEqual([again.id, again.check ?? null, again.detail.expiresAt], [item.id, null, '2028-06-22']);
      assert.equal((await check(a, OWNER, item)).status, 'version_conflict');
    });
    await t.test('behind a sync with the new date, or a resolution: refused and not recorded', async () => {
      const item = await fresh(3);
      await admin.query("update public.bar_keepings set expires_at = '2028-06-22' where id = 3");
      await b.query('begin'); await sync(b, 3); const late = check(a, OWNER, item); await waiting(); await b.query('commit');
      assert.equal((await late).status, 'version_conflict');
      const other = await fresh(4);
      await admin.query("update public.bar_keepings set status = 'closed' where id = 4");
      await b.query('begin'); await sync(b, 4); const closed = check(a, OWNER, other); await waiting(); await b.query('commit');
      assert.equal((await closed).status, 'already_resolved'); assert.deepEqual([await records(item), await records(other)], [0, 0]);
    });
    await t.test('confirmations, syncs and date changes together: no deadlock, and the list never says confirmed about another date', async () => {
      for (let id = 11; id <= 30; id++) {
        const item = await fresh(id), date = id % 2 ? '2028-06-20' : '2028-06-21';
        await Promise.all([check(a, OWNER, item), sync(b, id), admin.query('update public.bar_keepings set expires_at = $2 where id = $1', [id, date])]);
        await sync(b, id);
        const now = await s.card(OWNER, id, 'all');
        assert.equal(now.detail.expiresAt, date); if (date !== '2028-06-20') assert.ok(!now.check, String(id));
      }
    });
  } finally { await cluster.stop(); }
});
