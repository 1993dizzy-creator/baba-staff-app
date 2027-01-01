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
    await admin.query("set track_functions = 'all'"); await admin.query('analyze');
    const list = (filter, before = null, limit = 30) => `select public.notification_list_v1(${OWNER},'${filter}',${before ?? 'null'},${limit}) r`;
    const calls = { open: list('open'), all: list('all'), resolved: list('resolved'), badge: `select public.notification_unread_count_v1(${OWNER}) r` };
    const functions = async () => { await admin.query('select pg_stat_force_next_flush()'); return Number((await one("select coalesce(sum(calls),0) n from pg_stat_user_functions where funcname='notification_list_v1'")).n); };
    const measure = async sql => {
      for (let i = 0; i < 10; i++) await admin.query(sql);
      const plan = (await one(`explain (analyze,buffers,format json) ${sql}`))['QUERY PLAN'][0], times = [], from = await functions();
      const r = (await one(sql)).r, lists = await functions() - from;
      for (let i = 0; i < 200; i++) { const s = performance.now(); await admin.query(sql); times.push(performance.now() - s); }
      times.sort((x, y) => x - y);
      return { p50: Number(times[100].toFixed(2)), p95: Number(times[190].toFixed(2)), buffers: plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'], listCalls: lists, items: r.items?.length,
        rest: r.related?.length, days: r.ledgerDays?.length, kb: Number((Buffer.byteLength(JSON.stringify(r)) / 1024).toFixed(1)),
        // As the route sends a list to the screen (days=1).
        sentKb: r.ledgerDays && !sql.includes('ledger_day:') ? Number((Buffer.byteLength(JSON.stringify({ ...r, items: r.items.map(({ detail, ...item }) => (item.subjectType === 'ledger_sheet_review' ? item : { ...item, detail })) })) / 1024).toFixed(1)) : undefined };
    };
    const before = {}, after = {};
    for (const [name, sql] of Object.entries(calls)) before[name] = await measure(sql);
    await f.apply(); await admin.query('analyze');
    for (const [name, sql] of Object.entries(calls)) after[name] = await measure(sql);
    t.diagnostic(JSON.stringify({ before })); t.diagnostic(JSON.stringify({ after }));
    if (after.open.days === undefined) return; // an earlier version of the migration, measured for comparison
    for (const name of ['open', 'all', 'resolved']) {
      assert.deepEqual([after[name].items, after[name].listCalls], [30, 1], name);
      assert.ok(after[name].kb <= before[name].kb + 4 && after[name].buffers <= before[name].buffers + 1000, `${name} ${JSON.stringify([before[name], after[name]])}`);
    }
    assert.ok(after.badge.buffers <= before.badge.buffers * 1.2);
    // One day when it is opened: a usual one, the oldest, and the pages of one with 400.
    await admin.query(`with s as (select * from notification_private.notifications where dedupe_key='qa:3000'), n as (insert into notification_private.notifications(type_code,domain,dedupe_key,severity,title_ko,title_vi,body_ko,body_vi,subject_type,subject_id,href,policy_revision,detail)
        select s.type_code,s.domain,'qb:'||g,s.severity,s.title_ko,s.title_vi,'2026-03-01'||substr(s.body_ko,11),s.body_vi,s.subject_type,(950000+g)::text,s.href,s.policy_revision,s.detail from s,generate_series(1,400) g order by g returning id)
      insert into notification_private.recipients(notification_id,user_id) select n.id,u from n,unnest(array[${OWNER},${MASTER}]) u`); await admin.query('analyze');
    const second = (await one(list('ledger_day:2026-03-01', null, 50))).r.nextBeforeId;
    const day = { usual: await measure(list('ledger_day:2025-10-27', null, 50)), oldest: await measure(list('ledger_day:2025-01-02', null, 50)), big: await measure(list('ledger_day:2026-03-01', null, 50)), bigNext: await measure(list('ledger_day:2026-03-01', second, 50)) };
    t.diagnostic(JSON.stringify({ day })); t.diagnostic(JSON.stringify({ openWithBigDay: await measure(calls.open) }));
    assert.deepEqual([day.usual.items, day.oldest.items, day.big.items, day.bigNext.items], [10, 10, 50, 50]);
  } finally { await cluster.stop(); }
});
