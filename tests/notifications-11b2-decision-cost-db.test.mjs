// BABA-NOTIFICATION-11-B2-PERF-FIX: what one extra-work decision reads, that its result is the payroll result, that a
// slow request saves nothing late, and that every saved decision keeps its own sweep. The real route, loaders and
// SQL functions on isolated PGlite; synthetic staff only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { extraWorkFixture, payrollApi } from './helpers/extra-work-notification-fixture.mjs';
import { agePolicySql } from './helpers/work-notification-fixture.mjs';

const TYPE = 'payroll.extra_work_review';
const CHECKED = 'payroll_admin_set_extra_work_decision_checked_v1';
const PER_DECISION = ['attendance_records', 'employee_level_program_versions', 'employee_work_schedule_versions', 'payroll_contract_versions',
  'payroll_part_time_extra_work_decisions', 'rpc:notification_work_sync_v1', `rpc:${CHECKED}`, 'rpc:payroll_first_month_policies_v1',
  'rpc:store_business_date_for_timestamp_v1', 'store_setting_versions', 'users'];

async function setup() {
  const db = await extraWorkFixture(); const api = payrollApi(db);
  for (const [id, pay, salary] of [[301, 'hourly', 35000], [302, 'monthly', 9100000], [303, 'daily', 350000]]) {
    await db.query(`insert into public.users(id,role,is_active,name,username,hire_date) values($1,'staff',true,$2,$2,'2026-09-20')`, [id, `QA ${id}`]);
    await db.query(`insert into public.payroll_contract_versions(id,user_id,pay_type,base_salary,effective_from) values($1,$1,$2,$3,'2026-01-01')`, [id, pay, salary]);
    await db.query(`insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,effective_from) values($1,$1,'18:00','23:00','2026-01-01')`, [id]);
  }
  await db.query('update notification_private.policies set enabled=true where type_code=$1', [TYPE]); await db.exec(agePolicySql(TYPE, '90 days'));
  let id = 0;
  const add = async (user, day, minutes = 45) => { id += 1; await db.query(`insert into public.attendance_records(id,user_id,work_date,status,check_in_at,check_out_at,late_minutes)
    values($1,$2,$3::date,'done',($3::date+time '18:20') at time zone 'Asia/Ho_Chi_Minh',($3::date+time '23:00') at time zone 'Asia/Ho_Chi_Minh'+$4::int*interval '1 minute',20)`, [id, user, `2026-11-${String(day).padStart(2, '0')}`, minutes]); return id; };
  const sync = record => api.supabaseServer.rpc('notification_work_sync_v1', { p_type: TYPE, p_subject: record });
  const cards = async list => { const r = await api.get(`attendanceIds=${list.join(',')}`); assert.equal(r.ok, true, JSON.stringify(r)); return r.reviews; };
  const decide = (c, decision = 'approved', extra = {}) => api.post({ month: c.month, attendanceRecordId: c.attendanceRecordId, decision, sourceHash: c.sourceHash, expected: { decisionId: c.decisionId }, ...extra });
  const saved = async () => (await db.query('select attendance_record_id::int id,decision,candidate_minutes minutes,candidate_amount::int amount,source_hash hash from public.payroll_part_time_extra_work_decisions where cancelled_at is null order by 1')).rows;
  const open = async () => (await db.query(`select count(*)::int n from notification_private.notifications where type_code=$1 and status='open'`, [TYPE])).rows[0].n;
  const full = async () => (await api.monthly.loadPayrollMonthSnapshot('2026-11', { calculationEndDate: '2026-11-30' })).employees;
  return { db, api, add, sync, cards, decide, saved, open, full };
}

test('insurance, penalties, holidays and normalized lateness never change extra work: the same values without them', async () => {
  const s = await setup(); const ids = [];
  for (const user of [301, 302, 303]) for (let d = 1; d <= 4; d += 1) ids.push(await s.add(user, d, 30 + d));
  // Everything the shorter read leaves out, filled with values that do change the payroll of these days.
  await s.db.exec(`insert into public.payroll_insurance_setting_versions(id,user_id,is_enrolled,insurance_base_amount,effective_month,revision,created_by,created_at) select g,g,true,5000000,'2026-10-01',1,2,now() from generate_series(301,303) g;
    update public.payroll_settings set employee_insurance_rate_bp=1050,employer_insurance_rate_bp=2150,director_insurance_enabled=true,director_insurance_user_id=302,director_insurance_base_amount=5000000,director_insurance_rate_bp=3200;
    insert into public.attendance_record_manual_overrides overriding system value select * from jsonb_populate_record(null::public.attendance_record_manual_overrides,'{"id":1,"attendance_record_id":1,"override_metric":"late","override_action":"normalize"}')`);
  s.api.hooks.holidays = [{ id: 1, holidayDate: '2026-11-02', holidayCode: 'QA', holidayGroup: 'QA', holidayGroupSize: 1, isPaidHoliday: true, isEmployerSelected: false, internalPayMultiplier: 3, effectivePayMultiplier: 3 }];
  const whole = await s.full();
  const kinds = new Set(whole.flatMap(e => e.items.map(i => i.category)));
  for (const kind of ['insurance_employee_deduction', 'holiday_work_premium', 'late_deduction']) assert.ok(kinds.has(kind), `${kind} is in the payroll of this month`);
  const users = [301, 302, 303];
  const short = (await s.api.monthly.loadPayrollMonthSnapshot('2026-11', { calculationEndDate: '2026-11-30', userIds: users, extraWorkOnly: true })).employees;
  const work = list => list.filter(e => users.includes(e.userId)).map(e => [e.userId, e.partTimeExtraWork]);
  assert.equal(work(whole).flatMap(([, c]) => c).length, ids.length);
  assert.deepEqual(work(short), work(whole));
  for (const [, list] of work(whole)) for (const c of list) assert.deepEqual(await s.api.reviews.loadExtraWorkOfRecord('2026-11', c.attendanceRecordId), c);
  // Without userIds the option does nothing: a whole payroll can never lose its insurance or penalties by it.
  assert.deepEqual((await s.api.monthly.loadPayrollMonthSnapshot('2026-11', { calculationEndDate: '2026-11-30', extraWorkOnly: true })).employees, whole);
  assert.equal(await s.api.reviews.loadExtraWorkOfRecord('2026-10', ids[0]), null, 'another payroll month');
  assert.equal(await s.api.reviews.loadExtraWorkOfRecord('2026-11', 9999), null, 'no such record');
});

test('25 decisions: eleven calls each, one record read, its own sweep; saved values are the payroll values', async () => {
  const s = await setup(); const ids = []; for (let d = 1; d <= 25; d += 1) ids.push(await s.add(302, d, 30 + d));
  for (const id of ids) await s.sync(id);
  assert.equal(await s.open(), 25);
  const before = (await s.full()).flatMap(e => e.partTimeExtraWork);
  const list = await s.cards(ids); s.api.hooks.sweeps = 0; s.api.hooks.after = [];
  for (const [i, c] of list.entries()) {
    s.api.hooks.queries.length = 0; s.api.hooks.rowsRead = 0;
    assert.equal((await s.decide(c, i % 5 ? 'approved' : 'rejected')).ok, true);
    assert.deepEqual([...s.api.hooks.queries].sort(), PER_DECISION);
    assert.ok(s.api.hooks.rowsRead < 40, `rows do not grow with the month (${s.api.hooks.rowsRead})`);
    assert.equal(s.api.hooks.sweeps, i + 1, 'the group after every one');
    assert.equal(await s.open(), 24 - i, 'the own notification every time');
    for (const run of s.api.hooks.after.splice(0)) await run();
    assert.deepEqual(s.api.hooks.queries.slice(PER_DECISION.length), ['rpc:notification_work_candidates_v1', 'rpc:notification_work_release_v1']);
  }
  assert.deepEqual((await s.saved()).map(({ id, minutes, amount, hash }) => [id, minutes, amount, hash]), before.map(c => [c.attendanceRecordId, c.candidateMinutes, c.candidateAmount, c.sourceHash]));
  assert.ok((await s.full()).flatMap(e => e.partTimeExtraWork).every(c => c.status === 'approved' || c.status === 'rejected'));
});

test('the group sweep follows every saved decision: own notification settled or not, series stopped, last one refused', async () => {
  const s = await setup(); const list = await s.cards([await s.add(301, 1), await s.add(301, 2), await s.add(301, 3), await s.add(301, 4)]);
  s.api.hooks.sweeps = 0; s.api.hooks.after = [];
  /** The work after the answer, as the platform runs it. */
  const follow = async () => { for (const run of s.api.hooks.after.splice(0)) await run(); };
  for (const [i, answer] of [{ data: { status: 'busy' }, error: null }, { data: null, error: { code: '57014', message: 'timeout' } }].entries()) {
    s.api.hooks.rpc = async name => (name === 'notification_work_sync_v1' ? answer : null);
    assert.equal((await s.decide(list[i], 'approved')).ok, true); s.api.hooks.rpc = null;
    assert.equal(s.api.hooks.sweeps, i + 1); await follow();
  }
  assert.equal((await s.decide(list[2])).ok, true); assert.equal(s.api.hooks.sweeps, 3); await follow();
  // A series that ends without its last decision (stopped before it, or refused): the saved ones have been swept.
  assert.equal((await s.decide({ ...list[3], sourceHash: 'f'.repeat(64) })).http, 409); assert.equal(s.api.hooks.sweeps, 3);
  assert.equal((await s.decide(list[3], 'approved', { more: true })).ok, true, 'a page of the previous version'); assert.equal(s.api.hooks.sweeps, 4);
});

test('slow reads: a decision is not started after 10 s, and nothing is saved behind the back of the window', async () => {
  const s = await setup(); const [c, d] = await s.cards([await s.add(301, 1), await s.add(301, 2)]); const real = Date.now; let late = 0;
  try {
    Date.now = () => real() + late;
    s.api.hooks.delay = async name => { if (name === 'payroll_contract_versions') late = 47_900; };
    s.api.hooks.queries.length = 0;
    const r = await s.decide(c);
    assert.deepEqual([r.http, r.code], [503, 'PAYROLL_EXTRA_WORK_UNAVAILABLE']);
    assert.ok(!s.api.hooks.queries.includes(`rpc:${CHECKED}`), 'the writer was not called'); assert.deepEqual(await s.saved(), []);
    // Slow, but within the limit: saved as before.
    late = 0; s.api.hooks.delay = async name => { if (name === 'payroll_contract_versions') late = 9_000; };
    assert.equal((await s.decide(d)).ok, true);
  } finally { Date.now = real; }
  s.api.hooks.delay = null; assert.equal((await s.decide(c)).ok, true, 'the same card again');
  assert.equal((await s.saved()).length, 2);
});

test('two requests about one record and changed sources between the read and the save: one decision, never an old one', async () => {
  const s = await setup(); const [a, b, c, d] = await s.cards([await s.add(301, 1), await s.add(302, 1), await s.add(303, 1), await s.add(303, 2)]);
  const twice = [await s.decide(a), await s.decide(a, 'rejected')];
  assert.deepEqual(twice.map(r => [r.http, r.changed ?? null]), [[200, null], [409, true]]);
  const during = async (card, sql) => { s.api.hooks.rpc = async name => { if (name !== CHECKED) return null; s.api.hooks.rpc = null; await s.db.exec(sql); return null; }; return s.decide(card); };
  for (const [card, sql] of [[b, 'update public.payroll_contract_versions set base_salary=9200000 where user_id=302'],
    [c, `update public.attendance_records set check_out_at=check_out_at+interval '1 minute' where id=${c.attendanceRecordId}`],
    [d, `insert into public.payroll_payment_batches(id,payroll_month) values(1,'2026-11-01'); insert into public.payroll_employee_payments(id,payroll_batch_id,user_id,payment_status) values(1,1,303,'paid')`]]) {
    const r = await during(card, sql); assert.deepEqual([r.http, r.code], [409, card === d ? 'PAYROLL_EMPLOYEE_ALREADY_PAID' : 'PAYROLL_EXTRA_WORK_STALE']);
  }
  assert.deepEqual((await s.saved()).map(r => r.id), [a.attendanceRecordId]);
});
