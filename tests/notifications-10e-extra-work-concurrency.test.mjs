// BABA-NOTIFICATION-10E on real PostgreSQL with independent connections (throwaway local cluster): two administrators
// at once, an attendance correction during a decision, a payment during a decision, parallel sweeps, and the cost
// of one candidate request on a synthetic volume with the type OFF and ON.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { extraWorkFixture } from './helpers/extra-work-notification-fixture.mjs';
import { calculatePartTimeExtraWork } from '../lib/payroll/part-time-extra-work.ts';

const TYPE = 'payroll.extra_work_review';
const CHECKED = 'payroll_admin_set_extra_work_decision_checked_v1';

test('extra work decisions on real PostgreSQL', { timeout: 170_000 }, async t => {
  const cluster = await startPushCluster('extra-work', { bare: true });
  const { admin } = cluster;
  try {
    await admin.query('create role postgres superuser');
    class Database { exec(sql) { return admin.query(sql); } query(sql, args) { return admin.query(sql, args); } }
    await extraWorkFixture({ Database });
    await admin.query(`insert into public.users(id,role,is_active,name,username,hire_date) select g,'staff',true,'QA '||g,'qa'||g,'2026-09-20' from generate_series(301,340) g;
      insert into public.users(id,role,is_active,name,username,hire_date) select g,'staff',true,'QV '||g,'qv'||g,'2026-09-20' from generate_series(1000,1039) g;
      insert into public.payroll_contract_versions(id,user_id,pay_type,base_salary,effective_from) select g,g,'hourly',35000,'2026-01-01' from generate_series(301,340) g;
      insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,effective_from) select g,g,'18:00','23:00','2026-01-01' from generate_series(301,340) g;`);
    const one = async (sql, args) => (await admin.query(sql, args)).rows[0];
    const day = (await one(`select (((now() at time zone 'Asia/Ho_Chi_Minh')-interval '3 hours')::date-1)::text d`)).d;
    const add = (id, user) => admin.query(`insert into public.attendance_records(id,user_id,work_date,status,check_in_at,check_out_at) values($1,$2,$3::date,'done',
      ($3::date+time '18:00') at time zone 'Asia/Ho_Chi_Minh',($3::date+time '23:45') at time zone 'Asia/Ho_Chi_Minh')`, [id, user, day]);
    const [a, b, c] = [await cluster.connect(), await cluster.connect(), await cluster.connect(null)];
    const rpc = async (conn, name, args) => {
      const keys = Object.keys(args);
      const values = keys.map(k => (args[k] && typeof args[k] === 'object' && !Array.isArray(args[k]) ? JSON.stringify(args[k]) : args[k]));
      return (await conn.query(`select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')}) r`, values)).rows[0].r;
    };
    const candidate = async id => {
      const r = (await one('select to_jsonb(r) x from public.attendance_records r where id=$1', [id])).x;
      // The whole hourly rate, divided here like the payroll calculation: a float8 read as text loses digits (extra_float_digits 0).
      const rate = (await one('select round(notification_private.extra_work_minute_rate($1,$2::date)*60)::int x', [r.user_id, r.work_date])).x / 60;
      return calculatePartTimeExtraWork({ payType: 'hourly', attendanceRecordId: id, userId: r.user_id, businessDate: r.work_date, checkInAt: r.check_in_at, checkOutAt: r.check_out_at,
        contractId: r.user_id, contractRevision: 1, minuteRateAmount: rate, hourlyRateAmount: Math.round(rate * 60), scheduleId: r.user_id, scheduleRevision: 1, scheduleStartTime: '18:00', scheduleEndTime: '23:00',
        storeSettingId: 31, storeSettingRevision: 5, storeOpenTime: '16:00', storeCloseTime: '01:00' });
    };
    const decide = (conn, x, decision, actor, expected = null) => rpc(conn, CHECKED, { p_expected_decision_id: expected, p_payroll_month: `${x.businessDate.slice(0, 7)}-01`,
      p_attendance_record_id: x.attendanceRecordId, p_user_id: x.userId, p_business_date: x.businessDate, p_decision: decision, p_candidate_minutes: x.candidateMinutes, p_candidate_amount: x.candidateAmount,
      p_hourly_rate_amount: x.hourlyRateAmount, p_before_schedule_minutes: x.beforeScheduleMinutes, p_after_schedule_minutes: x.afterScheduleMinutes, p_excluded_before_open_minutes: x.excludedBeforeOpenMinutes,
      p_excluded_after_close_minutes: x.excludedAfterCloseMinutes, p_schedule_start_time: x.scheduleStartTime, p_schedule_end_time: x.scheduleEndTime, p_store_open_time: x.storeOpenTime, p_store_close_time: x.storeCloseTime,
      p_source_hash: x.sourceHash, p_source_snapshot: x.sourceSnapshot, p_decision_reason: null, p_actor_user_id: actor });
    const active = async id => (await admin.query('select decision from public.payroll_part_time_extra_work_decisions where attendance_record_id=$1 and cancelled_at is null', [id])).rows;
    const waiting = async () => {
      for (let i = 0; i < 300; i += 1) {
        if ((await one(`select count(*)::int n from pg_stat_activity where wait_event_type='Lock'`)).n > 0) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('nobody waited');
    };
    const later = `update public.attendance_records set check_out_at=check_out_at+interval '5 minutes' where id=200`;

    await t.test('two administrators with the same card: exactly one decision, never replaced', async () => {
      for (let i = 0; i < 12; i += 1) {
        const id = 100 + i; await add(id, 301 + i); const x = await candidate(id);
        const results = await Promise.all([decide(a, x, 'approved', 2), decide(b, x, 'rejected', 8)]);
        assert.deepEqual(results.map(r => r.status).sort(), ['changed', 'created']);
        assert.equal((await one('select count(*)::int n from public.payroll_part_time_extra_work_decisions where attendance_record_id=$1', [id])).n, 1);
      }
    });

    await t.test('correction and decision at once: one waits for the other, never a decision on old values, no deadlock', async () => {
      await add(200, 320); const x = await candidate(200);
      await c.query('begin'); await c.query(later);
      const pending = decide(a, x, 'approved', 2).then(r => r.status, e => e.message);
      await waiting(); await c.query('commit');
      assert.equal(await pending, 'changed'); assert.deepEqual(await active(200), []);
      const y = await candidate(200);
      await a.query('begin'); assert.equal((await decide(a, y, 'approved', 2)).status, 'created');
      const correction = c.query(later); await waiting(); await a.query('commit'); await correction;
      assert.equal((await one('select state from notification_private.extra_work_eval(200)')).state, 'open');
    });

    await t.test('a payment committed while the decision waits: refused by the paid lock', async () => {
      await add(201, 321); const x = await candidate(201);
      await c.query('begin'); await c.query('select pg_advisory_xact_lock(82119,321)');
      await c.query('insert into public.payroll_payment_batches values(1,$1)', [`${day.slice(0, 7)}-01`]);
      await c.query(`insert into public.payroll_employee_payments values(1,1,321,'paid','{}')`);
      const pending = decide(a, x, 'approved', 2).then(r => r.status, e => e.message);
      await waiting(); await c.query('commit');
      assert.match(await pending, /PAID/); assert.deepEqual(await active(201), []);
    });

    await t.test('eligibility changed while the decision waits: refused, nothing saved', async () => {
      const cases = [`update public.attendance_records set status='leave' where id=$r`, `update public.users set termination_date='2026-10-01' where id=$u`,
        `update public.users set hire_date=current_date+3 where id=$u`, `select pg_advisory_xact_lock($u); update public.payroll_contract_versions set calculation_basis='fixed_monthly' where user_id=$u`,
        `select pg_advisory_xact_lock(-$u::bigint); update public.employee_work_schedule_versions set end_time='23:40' where user_id=$u`];
      for (const [i, change] of cases.entries()) {
        const id = 210 + i, user = 325 + i; await add(id, user); const x = await candidate(id);
        await c.query('begin'); await c.query(change.replaceAll('$r', id).replaceAll('$u', user));
        const pending = decide(a, x, i % 2 ? 'approved' : 'rejected', 2).then(r => r.status, e => e.message);
        await waiting(); await c.query('commit');
        assert.equal(await pending, 'changed', change); assert.deepEqual(await active(id), []);
      }
    });

    await t.test('the other order: an employee change waits for the decision, then its mark is there', async () => {
      await add(220, 331); const x = await candidate(220);
      await a.query('begin'); assert.equal((await decide(a, x, 'approved', 2)).status, 'created');
      const change = c.query('update public.users set hire_date=current_date+3 where id=331'); await waiting(); await a.query('commit'); await change;
      assert.equal((await active(220)).length, 1); assert.equal((await one('select state from notification_private.extra_work_eval(220)')).state, 'clear');
    });

    await t.test('a writer that already holds the payroll lock never loses to a card: the card gives way, no deadlock', async () => {
      await add(221, 332); const x = await candidate(221);
      await c.query('begin'); await c.query('select pg_advisory_xact_lock(82119,332)');
      const pending = decide(a, x, 'approved', 2).then(r => r.status, e => e.code);
      await waiting(); await c.query(`update public.attendance_records set status='leave' where id=221`); await c.query('commit');
      assert.equal(await pending, '55P03'); assert.deepEqual(await active(221), []);
    });

    await t.test('a change committed after a check that did not see it is still found', async () => {
      await add(222, 333); await admin.query(`update public.payroll_contract_versions set calculation_basis='fixed_monthly' where user_id=333`);
      const sync = async () => (await rpc(a, 'notification_work_sync_v1', { p_type: TYPE, p_subject: 222 })).results[0].status;
      assert.equal(await sync(), 'obsolete');
      await c.query('begin'); await c.query(`update public.payroll_contract_versions set calculation_basis='minute' where user_id=333`);
      assert.equal(await sync(), 'obsolete', 'not visible yet'); await c.query('commit');
      const found = (await rpc(a, 'notification_work_candidates_v1', { p_limit: 50, p_force: true, p_types: [TYPE], p_lease: null })).items;
      assert.ok(found.some(i => Number(i.subject) === 222)); assert.equal(await sync(), 'disabled', 'found; the type is still OFF');
    });

    await t.test('cost of one candidate request beside 19,000 records: OFF adds next to nothing, ON stays bounded', async () => {
      await admin.query(`set session_replication_role=replica;
        insert into public.attendance_records(id,user_id,work_date,status,check_in_at,check_out_at) select 100000+g,1000+g%40,date '${day}'-(g/40)::int-1,'done',now(),now() from generate_series(1,19000) g;
        set session_replication_role=origin; analyze;`);
      const measure = async types => {
        const times = []; let result;
        for (let i = 0; i < 9; i += 1) {
          const started = performance.now();
          result = await rpc(a, 'notification_work_candidates_v1', { p_limit: 20, p_force: true, p_types: types, p_lease: null });
          times.push(performance.now() - started);
        }
        return { ms: times.sort((x, y) => x - y)[4], n: result.items.length };
      };
      const attendance = ['attendance.early_leave_review', 'attendance.missing_checkout'];
      const without = await measure(attendance), off = await measure([...attendance, TYPE]);
      await admin.query(`update notification_private.policies set enabled=true,updated_at=now()-interval '9 days' where type_code='${TYPE}';
        update notification_private.work_runtime set installed_at=now()-interval '10 days'`);
      const on = await measure([...attendance, TYPE]);
      const started = performance.now(); await admin.query('update public.users set level_program_enabled=false where id=1005'); const edit = performance.now() - started;
      t.diagnostic(`employee edit with its marks: ${edit.toFixed(1)} ms`);
      const evaluation = (await one('explain (analyze,format json) select * from notification_private.extra_work_eval(200)'))['QUERY PLAN'][0]['Execution Time'];
      t.diagnostic(`candidates ms: without ${without.ms.toFixed(1)}, OFF ${off.ms.toFixed(1)}, ON ${on.ms.toFixed(1)} (${on.n} items); one eval ${evaluation} ms`);
      assert.ok(off.ms < without.ms + 20 && on.ms < 150 && on.n <= 20 && evaluation < 50);
    });

    await t.test('parallel sweeps of one record: one notification', async () => {
      const connections = [a, b, await cluster.connect(), await cluster.connect()];
      const results = (await Promise.all(connections.map(async conn => {
        const out = []; for (let i = 0; i < 3; i += 1) out.push(await rpc(conn, 'notification_work_sync_v1', { p_type: TYPE, p_subject: 200 })); return out;
      }))).flat().map(r => r.results?.[0]?.status ?? r.status);
      assert.equal(results.filter(s => s === 'created').length, 1, results.join());
      assert.equal((await one(`select count(*)::int n from notification_private.notifications where type_code='${TYPE}' and subject_id='200'`)).n, 1);
    });
  } finally { await cluster.stop(); }
});
