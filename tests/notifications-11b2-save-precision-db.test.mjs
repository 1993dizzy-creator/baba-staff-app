// BABA-NOTIFICATION-11-B2-SAVE-FIX: decisions with a fractional minute rate under production's extra_float_digits
// (0), before and after the migration, through the real payroll route, loaders, checked RPC and notification
// functions. Isolated PGlite and, when the pinned local binaries exist, a throwaway native PostgreSQL. Synthetic staff.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { extraWorkFixture, payrollApi, PRECISION_MIGRATION } from './helpers/extra-work-notification-fixture.mjs';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { agePolicySql } from './helpers/work-notification-fixture.mjs';

const TYPE = 'payroll.extra_work_review';
const CHECKED = 'payroll_admin_set_extra_work_decision_checked_v1';
const STAFF = [[301, 'hourly', 35000], [302, 'monthly', 9100000], [303, 'daily', 350000], [304, 'hourly', 36000]];

async function setup({ Database, precise = false } = {}) {
  const db = await extraWorkFixture({ Database, precise });
  const api = payrollApi(db);
  const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
  const one = async (sql, args) => (await rows(sql, args))[0];
  // 21 finished days of November, so one employee has twenty records in one payroll month.
  const date = n => `2026-11-${String(n).padStart(2, '0')}`;
  for (const [id, pay, salary] of STAFF) {
    await db.query(`insert into public.users(id,role,is_active,name,username,hire_date) values($1,'staff',true,$2,$2,'2026-09-20')`, [id, `QA ${id}`]);
    await db.query(`insert into public.payroll_contract_versions(id,user_id,pay_type,base_salary,effective_from) values($1,$1,$2,$3,'2026-01-01')`, [id, pay, salary]);
    await db.query(`insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,effective_from) values($1,$1,'18:00','23:00','2026-01-01')`, [id]);
  }
  await db.query('update notification_private.policies set enabled=true where type_code=$1', [TYPE]);
  await db.exec(agePolicySql(TYPE, '90 days'));
  let id = 0;
  const add = async (user, n, minutes = 45) => { id += 1; await db.query(`insert into public.attendance_records(id,user_id,work_date,status,check_in_at,check_out_at)
    values($1,$2,$3::date,'done',($3::date+time '18:00') at time zone 'Asia/Ho_Chi_Minh',($3::date+time '23:00') at time zone 'Asia/Ho_Chi_Minh'+$4::int*interval '1 minute')`, [id, user, date(n), minutes]); return id; };
  const sync = async record => { const { data, error } = await api.supabaseServer.rpc('notification_work_sync_v1', { p_type: TYPE, p_subject: record }); assert.equal(error, null, JSON.stringify(error)); return data.results[0].status; };
  const notes = async list => (await rows('select subject_id s,status from notification_private.notifications where type_code=$1 and subject_id=any($2::text[]) order by id', [TYPE, list.map(String)])).map(r => r.status);
  const cards = async list => { const r = await api.get(`attendanceIds=${list.join(',')}`); assert.equal(r.ok, true, JSON.stringify(r)); return r.reviews; };
  const decide = (c, decision = 'approved', extra = {}) => api.post({ month: c.month, attendanceRecordId: c.attendanceRecordId, decision, sourceHash: c.sourceHash, expected: { decisionId: c.decisionId }, ...extra });
  const each = async (list, decision) => { const out = []; for (const c of list) out.push(await decide(c, decision)); return out; };
  const active = async () => Number((await one('select count(*) n from public.payroll_part_time_extra_work_decisions where cancelled_at is null')).n);
  const state = async record => (await one('select state from notification_private.extra_work_eval($1)', [record])).state;
  /** What the payroll screen, its banner and the pay use. */
  const screen = async () => (await api.monthly.loadPayrollMonthSnapshot('2026-11', { calculationEndDate: '2026-11-30' })).employees
    .flatMap(e => e.partTimeExtraWork).map(({ attendanceRecordId, candidateMinutes, candidateAmount, sourceHash, status }) => ({ id: Number(attendanceRecordId), candidateMinutes, candidateAmount, sourceHash, status }));
  const digits = n => db.exec(`set extra_float_digits = ${n}`);
  const fn = () => one(`select p.prosrc,p.proconfig,p.proacl::text acl,p.proowner::text owner,p.prosecdef,p.provolatile from pg_proc p where oid='notification_private.extra_work_candidate(bigint)'::regprocedure`);
  return { db, api, rows, one, add, sync, notes, cards, decide, each, active, state, screen, digits, fn };
}

const amounts = list => list.map(({ id, candidateMinutes, candidateAmount, sourceHash }) => [id, candidateMinutes, candidateAmount, sourceHash]);

async function story(t, Database) {
  const s = await setup({ Database });
  assert.equal((await s.one('show extra_float_digits')).extra_float_digits, '0', 'as in production');
  const twenty = []; for (let n = 1; n <= 20; n += 1) twenty.push(await s.add(301, n, 40 + n));
  const three = []; for (let n = 1; n <= 3; n += 1) three.push(await s.add(302, n, 45));
  const single = await s.add(303, 1, 50), whole = await s.add(304, 1, 45);
  const all = [...twenty, ...three, single, whole];
  for (const r of all) assert.equal(await s.sync(r), 'created');
  const before = await s.screen();
  assert.equal(before.length, all.length);

  await t.test('before the migration: every fractional rate is refused as changed, a whole rate is saved', async () => {
    const lost = await s.one(`select (c->>'minuteRateAmount') json, (c->>'minuteRateAmount')::float8 = notification_private.extra_work_minute_rate(301,'2026-11-01') same
      from notification_private.extra_work_candidate($1) c`, [twenty[0]]);
    assert.deepEqual(lost, { json: '583.333333333333', same: false });
    const refused = [...await s.each(await s.cards(twenty)), ...await s.each(await s.cards(three)), ...await s.each(await s.cards([single]))];
    assert.deepEqual([refused.length, new Set(refused.map(r => `${r.http} ${r.code} ${r.changed}`))], [24, new Set(['409 PAYROLL_EXTRA_WORK_STALE true'])]);
    assert.equal(await s.active(), 0);
    assert.ok((await s.notes(all)).every(x => x === 'open'));
    // The old single writer of the payroll card saves it, but the decided record is judged as work again (a silent one).
    const [c] = await s.cards([three[0]]);
    assert.equal((await s.api.post({ month: c.month, attendanceRecordId: c.attendanceRecordId, decision: 'approved', sourceHash: c.sourceHash })).ok, true);
    assert.equal(await s.sync(three[0]), 'disabled'); assert.equal(await s.state(three[0]), 'open');
    assert.equal((await s.api.cancel({ attendanceRecordId: three[0], cancellationReason: 'QA' })).ok, true);
    // The same refusal does not exist with PostgreSQL's own default: why the tests did not show it.
    await s.digits(1); assert.equal((await s.one(`select c->>'minuteRateAmount' x from notification_private.extra_work_candidate($1) c`, [twenty[0]])).x, '583.3333333333334'); await s.digits(0);
    assert.equal((await s.each(await s.cards([whole])))[0].ok, true);
  });

  await t.test('the migration changes one setting of one function, and no row', async () => {
    const old = await s.fn(); const others = () => s.rows(`select oid::regprocedure::text f,md5(prosrc) m,proconfig,proacl::text acl from pg_proc where pronamespace::regnamespace::text in ('public','notification_private') and proname<>'extra_work_candidate' order by 1`);
    const rest = await others(); const data = () => s.rows(`select (select jsonb_agg(d order by id) from public.payroll_part_time_extra_work_decisions d) d,(select jsonb_agg(n order by id) from notification_private.notifications n) n`);
    const rowsBefore = await data();
    await s.db.exec(PRECISION_MIGRATION);
    const now = await s.fn();
    assert.deepEqual(now.proconfig, [...old.proconfig, 'extra_float_digits=1']);
    assert.deepEqual({ ...now, proconfig: null }, { ...old, proconfig: null });
    assert.deepEqual(await others(), rest); assert.deepEqual(await data(), rowsBefore);
    assert.deepEqual(amounts(await s.screen()), amounts(before), 'minutes, amounts and hashes of payroll');
    await s.rows('select notification_private.extra_work_candidate($1)', [twenty[0]]);
    assert.equal((await s.one('show extra_float_digits')).extra_float_digits, '0', 'the session keeps its own setting');
    assert.equal((await s.one(`select has_function_privilege('service_role','notification_private.extra_work_candidate(bigint)','execute') x`)).x, false);
  });

  await t.test('after: a real difference is still refused, down to the last digit of the rate', async () => {
    const [c] = await s.cards([twenty[0]]);
    // The values of the card, sent to the checked RPC with one of them changed on the way.
    const through = async change => {
      let reached = false;
      s.api.hooks.rpc = async (name, params) => { if (name !== CHECKED) return null; reached = true; s.api.hooks.rpc = null; await change(params); return null; };
      const r = await s.decide(c); s.api.hooks.rpc = null; assert.equal(reached, true); return `${r.http} ${r.code} ${r.changed}`;
    };
    const changed = '409 PAYROLL_EXTRA_WORK_STALE true';
    const next = 583.3333333333335; assert.ok(next > 35000 / 60 && next - 35000 / 60 < 2.5e-13);
    assert.equal(await through(p => { p.p_source_snapshot = { ...p.p_source_snapshot, minuteRateAmount: next }; }), changed, 'the next double');
    assert.equal(await through(p => { p.p_source_snapshot = { ...p.p_source_snapshot, minuteRateAmount: 583.333333333333 }; }), changed, 'the rounded rate');
    assert.equal(await through(p => { p.p_candidate_amount += 1; }), changed);
    assert.equal(await through(p => { p.p_expected_decision_id = 999; }), changed);
    const undo = async (change, back) => { assert.equal(await through(() => s.db.exec(change)), changed, change); await s.db.exec(back); };
    await undo(`update public.payroll_contract_versions set base_salary=35001 where user_id=301`, `update public.payroll_contract_versions set base_salary=35000 where user_id=301`);
    await undo(`update public.payroll_contract_versions set revision=2 where user_id=301`, `update public.payroll_contract_versions set revision=1 where user_id=301`);
    await undo(`update public.attendance_records set check_out_at=check_out_at+interval '1 minute' where id=${twenty[0]}`, `update public.attendance_records set check_out_at=check_out_at-interval '1 minute' where id=${twenty[0]}`);
    assert.equal((await s.decide(c, 'approved', { sourceHash: 'a'.repeat(64) })).http, 409);
    assert.equal((await s.decide(c, 'approved', { expected: { decisionId: 7 } })).http, 409);
    s.api.hooks.role = 'manager'; assert.equal((await s.decide(c)).http, 403); s.api.hooks.role = 'owner';
    assert.equal(await s.active(), 1, 'only the whole rate saved before');
  });

  await t.test('after: 1, 3 and 20 decisions are saved with their amounts; notifications, screen and badge follow', async () => {
    const list = await s.cards(twenty);
    s.api.hooks.queries.length = 0; const [first] = await s.each(list.slice(0, 1)); const reads = s.api.hooks.queries.length;
    assert.equal(first.ok, true, JSON.stringify(first));
    const answers = await s.each(list.slice(1));
    assert.deepEqual(new Set(answers.map(r => `${r.http} ${r.decision?.status}`)), new Set(['200 created']));
    assert.equal(s.api.hooks.queries.length, reads * 20, 'the same database calls for each');
    t.diagnostic(`database calls per decision: ${reads}`);
    assert.ok((await s.each(await s.cards(three), 'rejected')).every(r => r.ok));
    assert.equal((await s.each(await s.cards([single]), 'rejected'))[0].ok, true);
    const saved = await s.rows(`select attendance_record_id::int id,decision,candidate_minutes m,candidate_amount::int a,source_hash h,source_snapshot->>'minuteRateAmount' r,decided_by::int by
      from public.payroll_part_time_extra_work_decisions where cancelled_at is null order by 1`);
    assert.deepEqual(saved.map(({ id, m, a, h }) => [id, m, a, h]), amounts(before).sort((x, y) => x[0] - y[0]));
    assert.ok(saved.every(x => x.by === 2) && saved.slice(0, 20).every(x => x.r === '583.3333333333334' && x.decision === 'approved') && saved.slice(20, 24).every(x => x.decision === 'rejected'));
    // Resolved by the decision itself; nothing is open for the badge or found again by the sweep.
    assert.ok((await s.notes(all)).every(x => x === 'resolved'));
    for (const r of all) { assert.equal(await s.state(r), 'clear'); assert.notEqual(await s.sync(r), 'created'); }
    assert.deepEqual((await s.screen()).filter(x => x.status === 'review_required' || x.status === 'stale'), []);
    assert.deepEqual(amounts(await s.screen()), amounts(before));
    // Pressed again with the old values: refused, nothing replaced.
    assert.ok((await s.each(list.slice(0, 3))).every(r => r.http === 409)); assert.equal(await s.active(), 25);
  });

  await t.test('after: cancel, recurrence, a new decision with audit, and the paid lock', async () => {
    const r = twenty[0];
    assert.equal((await s.api.cancel({ attendanceRecordId: r, cancellationReason: 'check again' })).ok, true);
    assert.equal(await s.sync(r), 'created'); assert.deepEqual(await s.notes([r]), ['resolved', 'open']);
    assert.equal((await s.each(await s.cards([r]), 'rejected'))[0].ok, true); assert.deepEqual(await s.notes([r]), ['resolved', 'resolved']);
    await s.db.exec(`update public.attendance_records set check_out_at=check_out_at+interval '7 minutes' where id=${r}`);
    assert.equal(await s.sync(r), 'created'); const [stale] = await s.cards([r]); assert.equal(stale.status, 'stale');
    assert.equal((await s.each([stale]))[0].ok, true);
    assert.deepEqual((await s.rows('select decision,cancelled_at is null active,cancellation_reason why from public.payroll_part_time_extra_work_decisions where attendance_record_id=$1 order by id', [r])),
      [{ decision: 'approved', active: false, why: 'check again' }, { decision: 'rejected', active: false, why: 'SOURCE_CHANGED_REVIEW_REPLACED' }, { decision: 'approved', active: true, why: null }]);
    const late = await s.add(301, 21, 45); const [c] = await s.cards([late]);
    await s.db.exec(`insert into public.payroll_payment_batches values(1,'2026-11-01'); insert into public.payroll_employee_payments values(1,1,301,'paid','{"net":1}')`);
    const paid = await s.decide(c); assert.deepEqual([paid.http, paid.code], [409, 'PAYROLL_EMPLOYEE_ALREADY_PAID']);
    assert.equal(await s.state(late), 'clear');
  });

  await t.test('after: exact for many rates and every session setting', async () => {
    await s.db.exec(`insert into public.payroll_payment_batches values(2,'2026-01-01'); delete from public.payroll_employee_payments`);
    for (const n of [-15, 0, 1, 3]) {
      await s.digits(n);
      for (const [user, record, pay] of [[301, twenty[1], '35000'], [302, three[1], '9100000'], [303, single, '350000']]) {
        const wrong = [];
        for (let i = 0; i < 25; i += 1) {
          await s.db.query('update public.payroll_contract_versions set base_salary=$1::numeric where user_id=$2', [Number(pay) + i * 137, user]);
          const r = await s.one(`select (c->>'minuteRateAmount')::float8 = notification_private.extra_work_minute_rate($2,(c->>'businessDate')::date) same, c->>'minuteRateAmount' json
            from notification_private.extra_work_candidate($1) c`, [record, user]);
          if (!r.same || String(Number(r.json)) !== r.json) wrong.push([n, user, i, r.json]);
        }
        assert.deepEqual(wrong, []);
        await s.db.query('update public.payroll_contract_versions set base_salary=$1::numeric where user_id=$2', [pay, user]);
      }
      const fractional = await s.add(303, 5 + n + 15, 50);
      assert.equal((await s.each(await s.cards([fractional])))[0].ok, true, `extra_float_digits ${n}`);
      assert.equal(await s.state(fractional), 'clear');
    }
  });
}

test('extra work decisions with production float settings (PGlite)', async t => { await story(t); });

const native = existsSync(`.local/pg-tools/node_modules/@embedded-postgres/${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}/native/bin`);
test('extra work decisions with production float settings (native PostgreSQL)', { skip: !native, timeout: 170_000 }, async t => {
  const cluster = await startPushCluster('extra-work-precision', { bare: true });
  try {
    await cluster.admin.query('create role postgres superuser');
    t.diagnostic((await cluster.admin.query('select version() v')).rows[0].v);
    await story(t, class { exec(sql) { return cluster.admin.query(sql); } query(sql, args) { return cluster.admin.query(sql, args); } });
  } finally { await cluster.stop(); }
});
