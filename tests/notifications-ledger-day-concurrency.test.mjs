// BABA-NOTIFICATION-UI-REFINE-01-A on real PostgreSQL (throwaway local cluster): what the days of a page cost.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { ledgerDayFixture } from './helpers/ledger-day-fixture.mjs';
import { LEDGER, MASTER, OWNER } from './helpers/manual-check-fixture.mjs';

test('the list and the badge with 3,000 notifications, before and after', { timeout: 170_000 }, async t => {
  const cluster = await startPushCluster('ledger-day', { bare: true }), { admin } = cluster;
  try {
    await admin.query('create role postgres superuser');
    class Database { exec(sql) { return admin.query(sql); } query(sql, args) { return admin.query(sql, args); } }
    const f = await ledgerDayFixture({ Database, migrate: false }), one = async sql => (await admin.query(sql)).rows[0];
    assert.equal((await f.publish(f.run(300, [f.missing('a', 'store_cash', 350000)]))).status, 'ok');
    // 300 days with 10 reviews each, 8 of them resolved; the newest page holds three days.
    await admin.query(`with s as (select * from notification_private.notifications where type_code='${LEDGER}' limit 1), n as (insert into notification_private.notifications(type_code,domain,dedupe_key,severity,title_ko,title_vi,body_ko,body_vi,subject_type,subject_id,href,policy_revision,detail,status,resolved_at,resolution_reason)
        select s.type_code,s.domain,'qa:'||g,s.severity,s.title_ko,s.title_vi,to_char(date '2025-01-01'+(g/10)::int,'YYYY-MM-DD')||substr(s.body_ko,11),s.body_vi,s.subject_type,(900000+g)::text,s.href,s.policy_revision,s.detail,
          case when g%10<2 then 'open' else 'resolved' end,case when g%10<2 then null else now() end,case when g%10<2 then null else 'qa' end from s,generate_series(1,3000) g order by g returning id)
      insert into notification_private.recipients(notification_id,user_id) select n.id,u from n,unnest(array[${OWNER},${MASTER}]) u`);
    await admin.query('analyze');
    const calls = { open: `select public.notification_list_v1(${OWNER},'open',null,30) r`, all: `select public.notification_list_v1(${OWNER},'all',null,30) r`, badge: `select public.notification_unread_count_v1(${OWNER}) r` };
    const measure = async sql => {
      for (let i = 0; i < 5; i++) await admin.query(sql);
      const plan = (await one(`explain (analyze,buffers,format json) ${sql}`))['QUERY PLAN'][0], times = [];
      for (let i = 0; i < 20; i++) { const s = performance.now(); await admin.query(sql); times.push(performance.now() - s); }
      const r = (await one(sql)).r;
      return { ms: Number(times.sort((x, y) => x - y)[10].toFixed(1)), buffers: plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'], items: r.items?.length, related: r.related?.length, kb: Math.round(Buffer.byteLength(JSON.stringify(r)) / 1024) };
    };
    const result = {};
    for (const [name, sql] of Object.entries(calls)) result[name] = { before: await measure(sql) };
    await f.apply(); await admin.query('analyze');
    for (const [name, sql] of Object.entries(calls)) result[name].after = await measure(sql);
    t.diagnostic(JSON.stringify(result));
    assert.deepEqual([result.open.after.items, result.badge.after.buffers <= result.badge.before.buffers * 1.2], [30, true]);
    for (const name of ['open', 'all']) assert.ok(result[name].after.ms <= 250, JSON.stringify(result[name]));
  } finally { await cluster.stop(); }
});
