// BABA-NOTIFICATION-10E: the SQL rule of payroll.extra_work_review against the real payroll calculation
// (loadPayrollMonthSnapshot), on boundary cases and a seeded matrix of synthetic staff.
import assert from 'node:assert/strict';
import test from 'node:test';
import { extraWorkFixture, payrollApi } from './helpers/extra-work-notification-fixture.mjs';

const pad = n => String(n).padStart(2, '0');
const at = (date, clock) => { const [h, m] = clock.split(':').map(Number); const d = new Date(`${date}T00:00:00+07:00`); return new Date(d.getTime() + (h * 60 + m) * 60_000).toISOString(); };

/** Extra work per record: from the payroll calculation of each month, and from the notification rule. */
async function compare(db, api, months) {
  const payroll = new Map();
  for (const month of months) {
    const period = await api.monthly.resolvePayrollOverviewPeriod(month);
    const snapshot = await api.monthly.loadPayrollMonthSnapshot(month, { calculationEndDate: period.calculationEndDate });
    for (const e of snapshot.employees) for (const c of e.partTimeExtraWork) payroll.set(Number(c.attendanceRecordId), c);
    // 11-B2-PERF-FIX: without the reads that cannot change extra work, the same candidates (minutes, amounts, hashes, decisions).
    const work = s => s.employees.map(e => [e.userId, e.partTimeExtraWork]);
    const userIds = (await db.query('select id::int id from public.users')).rows.map(r => r.id);
    assert.deepEqual(work(await api.monthly.loadPayrollMonthSnapshot(month, { calculationEndDate: period.calculationEndDate, userIds, extraWorkOnly: true })), work(snapshot), month);
  }
  const sql = (await db.query(`select r.id::int id, r.user_id::int uid, e.state, e.payload->>'bodyKo' body, e.occurred_at at,
    notification_private.extra_work_candidate(r.id)->>'minuteRateAmount' rate from public.attendance_records r, lateral notification_private.extra_work_eval(r.id) e order by r.id`)).rows;
  // The decision of one record is made on that record's own reads: the same candidate, or none.
  for (const { id } of sql.filter((_, i) => i % Math.ceil(sql.length / 60) === 0)) {
    const month = (await db.query(`select to_char(work_date,'YYYY-MM') m from public.attendance_records where id=$1`, [id])).rows[0].m;
    assert.deepEqual(await api.reviews.loadExtraWorkOfRecord(month, id), payroll.get(id) ?? null, `record ${id}`);
  }
  const different = [];
  for (const row of sql) {
    const c = payroll.get(row.id);
    const open = Boolean(c) && (c.status === 'review_required' || c.status === 'stale');
    if (row.state !== (open ? 'open' : 'clear')) {
      different.push(JSON.stringify([row.id, row.state, c?.status ?? null, (await db.query(`select to_jsonb(r) r, to_jsonb(u) u,
        (select jsonb_agg(to_jsonb(x)) from public.payroll_contract_versions x where x.user_id=u.id) c, (select jsonb_agg(to_jsonb(x)) from public.employee_work_schedule_versions x where x.user_id=u.id) s,
        (select jsonb_agg(to_jsonb(x)) from public.employee_level_program_versions x where x.user_id=u.id) l
        from public.attendance_records r join public.users u on u.id=r.user_id where r.id=$1`, [row.id])).rows[0]]));
      continue;
    }
    if (!open) continue;
    assert.match(row.body, new RegExp(` · ${c.candidateMinutes}분\\n`), `record ${row.id}`);
    assert.equal(Number(row.rate), c.minuteRateAmount, `rate of record ${row.id}`);
    assert.ok(row.at, 'a fact time');
  }
  assert.equal(different.length, 0, `${different.length} differ:\n${different.slice(0, 6).join('\n')}`);
  return { payroll, sql };
}

test('boundaries: 29/30/31 minutes, seconds, before/after the shift, midnight and the 03:00 limit, each pay type', async () => {
  const db = await extraWorkFixture(); const api = payrollApi(db);
  const cases = [ // pay type, shift, in, out, expected minutes (null: no extra work)
    ['hourly', '18:00', '23:00', '18:00', '23:29', null], ['hourly', '18:00', '23:00', '18:00', '23:30', 30], ['hourly', '18:00', '23:00', '18:00', '23:31', 31],
    ['daily', '18:00', '23:00', '18:00', '23:29', null], ['daily', '18:00', '23:00', '18:00', '23:30', 30], ['daily', '18:00', '23:00', '18:00', '23:31', 31],
    ['monthly', '18:00', '23:00', '18:00', '23:29', null], ['monthly', '18:00', '23:00', '18:00', '23:30', 30], ['monthly', '18:00', '23:00', '18:00', '23:31', 31],
    ['hourly', '18:00', '23:00', '17:45', '23:15', 30], ['monthly', '18:00', '23:00', '17:00', '23:10', null],   // early work: hourly/daily only
    ['hourly', '18:00', '23:00', '15:00', '23:00', 120],                                                       // not before the store opens
    ['hourly', '16:00', '23:30', '16:00', '24:10', 40], ['monthly', '16:00', '23:30', '16:00', '24:00', 30],   // across midnight
    ['hourly', '16:00', '24:30', '16:00', '26:30', 30], ['monthly', '16:00', '25:00', '16:00', '26:30', 90],   // hourly ends at close 01:00, monthly at 03:00
    ['monthly', '16:00', '25:00', '16:00', '27:40', 120], ['hourly', '18:00', '23:00', '18:00', '18:00', null],
  ];
  let id = 0;
  for (const [pay, start, end, inn, out] of cases) {
    id += 1; const user = 200 + id; const clock = v => { const [h, m] = v.split(':').map(Number); return `${pad(h % 24)}:${pad(m)}`; };
    await db.query(`insert into public.users(id,role,is_active,name,username,hire_date) values($1,'staff',true,$2,$2,'2026-10-20')`, [user, `QA ${user}`]);
    await db.query(`insert into public.payroll_contract_versions(id,user_id,pay_type,base_salary,effective_from) values($1,$1,$2,$3,'2026-01-01')`, [user, pay, pay === 'hourly' ? 35000 : pay === 'daily' ? 360000 : 9100000]);
    await db.query(`insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,effective_from) values($1,$1,$2,$3,'2026-01-01')`, [user, clock(start), clock(end)]);
    await db.query(`insert into public.attendance_records(id,user_id,work_date,status,check_in_at,check_out_at) values($1,$2,'2026-12-10','done',$3,$4)`, [id, user, at('2026-12-10', inn), at('2026-12-10', out)]);
  }
  // 59 seconds never complete the 30th minute.
  await db.query(`insert into public.attendance_records(id,user_id,work_date,status,check_in_at,check_out_at) values(90,201,'2026-12-11','done',$1,$2)`, [at('2026-12-11', '18:00'), new Date(Date.parse(at('2026-12-11', '23:29')) + 59_999).toISOString()]);
  const { payroll } = await compare(db, api, ['2026-12']);
  cases.forEach(([, , , , , minutes], i) => assert.equal(payroll.get(i + 1)?.candidateMinutes ?? null, minutes, `case ${i + 1} ${cases[i].join(' ')}`));
  assert.equal(payroll.has(90), false);
});

test('first-month policy: pending, wrong, rehired, moved hire date and normal months give the payroll result; corrections restore it', async () => {
  const db = await extraWorkFixture(); const api = payrollApi(db);
  const add = async (user, { hire = '2026-11-10', policy = '2026-11-10', status = 'active', first = user, basis = 'minute', from = '2026-11-01', end = null }) => {
    await db.query(`insert into public.users(id,role,is_active,name,username,hire_date,termination_date) values($1,'staff',true,$2,$2,$3,$4)`, [user, `QA ${user}`, hire, end]);
    await db.query(`insert into public.payroll_contract_versions(id,user_id,pay_type,calculation_basis,base_salary,effective_from) values($1,$1,'monthly',$2,9100000,$3)`, [user, basis, from]);
    await db.query(`insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,effective_from) values($1,$1,'18:00','23:00','2026-01-01')`, [user]);
    if (policy) await db.query(`insert into public.payroll_first_month_policies(user_id,hire_date,first_contract_id,status,created_by) values($1,$2,$3,$4,2)`, [user, policy, status === 'active' ? first : null, status]);
    for (const [i, date] of ['2026-11-20', '2026-12-10'].entries()) await db.query(`insert into public.attendance_records(id,user_id,work_date,status,check_in_at,check_out_at) values($1,$2,$3,'done',$4,$5)`, [user * 10 + i, user, date, at(date, '18:00'), at(date, '23:45')]);
  };
  await add(401, { policy: null });                                    // no policy: both months
  await add(402, { status: 'pending' });                               // unconfirmed: only the next month
  await add(403, {});                                                  // confirmed, but the contract is not the fixed one: only the next month
  await add(404, { basis: 'fixed_monthly' });                          // confirmed and normal: fixed salary, never
  await add(405, { hire: '2026-12-01' });                              // hire date moved to another month: neither month
  await add(406, { hire: '2026-11-12' });                              // moved inside the month: only the next month
  await add(407, {}); await db.query(`insert into public.employee_level_audit_logs(user_id,action) values(407,'level_reset_on_rehire')`);
  await add(408, { end: '2026-12-15' });
  const open = async () => (await compare(db, api, ['2026-11', '2026-12'])).sql.filter(r => r.state === 'open').map(r => r.id);
  const next = [4021, 4031, 4061, 4071, 4081];
  assert.deepEqual(await open(), [4010, 4011, ...next]);
  // The hire date is put back: payroll finds the extra work of December again, and so does the notification.
  await db.exec(`update public.users set hire_date='2026-11-10' where id in (405,406)`);
  assert.deepEqual(await open(), [4010, 4011, ...[...next, 4051].sort()]);
  // Confirmed later with the fixed contract: normal, but fixed.
  await db.exec(`update public.payroll_contract_versions set calculation_basis='fixed_monthly' where id=402; update public.payroll_first_month_policies set status='active',first_contract_id=402 where user_id=402`);
  assert.deepEqual(await open(), [4010, 4011, 4031, 4051, 4061, 4071, 4081]);
});

test('seeded matrix: contracts, schedules, levels, hours, employment and decisions give the payroll result', async () => {
  const db = await extraWorkFixture(); const api = payrollApi(db);
  let seed = 20261224; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = list => list[Math.floor(rnd() * list.length)];
  const months = ['2026-09', '2026-10', '2026-11', '2026-12'];
  // A second hours version with a closed Monday and later hours from 11/15.
  await db.exec(`insert into public.store_setting_versions(id,business_day_cutoff_time,effective_from_business_date,state,revision) values(32,'03:00','2026-11-15','active',6);
    insert into public.store_attendance_policies(setting_version_id,early_leave_grace_minutes) values(32,60);
    insert into public.store_business_hours(setting_version_id,weekday,is_closed,open_time,close_time) select 32,n,n=1,case when n=1 then null else time '17:00' end,case when n=1 then null else time '02:00' end from generate_series(0,6) n;`);
  let record = 0, version = 1000; const inserts = [];
  for (let u = 300; u < 360; u += 1) {
    const role = pick(['staff', 'staff', 'staff', 'leader', 'manager', 'owner', 'master']);
    await db.query(`insert into public.users(id,role,is_active,name,username,hire_date,termination_date,is_system_account,payroll_eligible_override,level_program_enabled,level_base_date_override,level_base_mode)
      values($1,$2,true,$3,$3,$4,$5,$6,$7,$8,$9,$10)`, [u, role, `QA ${u}`, pick(['2024-01-31', '2025-03-15', '2025-08-16', '2026-02-28', '2026-10-05', null, '2025-12-31']),
      pick([null, null, null, null, '2026-11-20', '2026-12-05']), rnd() < 0.05, role === 'owner' || role === 'master' ? pick([null, true]) : pick([null, null, null, false, true]),
      pick([true, true, null, false]), ...pick([[null, null], ['2025-05-10', null], ['2025-05-01', 'hire_month'], ['2025-05-01', 'override_month'], [null, 'hire_month']])]);   // month modes store a first day (as production does)
    const pay = pick(['hourly', 'hourly', 'daily', 'monthly', 'monthly']);
    const salary = { hourly: 35000, daily: 361111, monthly: 9100000 };
    const split = rnd() < 0.3 ? pick(['2026-11-10', '2026-12-08']) : null; const next = split && pick(['hourly', 'daily', 'monthly', 'fixed']);
    const contract = (type, from, to, revision) => db.query(`insert into public.payroll_contract_versions(id,user_id,pay_type,calculation_basis,base_salary,fixed_raise_amount,standard_workdays,standard_minutes_per_day,effective_from,effective_to,revision)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [++version, u, type === 'fixed' ? 'monthly' : type, type === 'fixed' ? 'fixed_monthly' : 'minute', salary[type] ?? 9000000, pick([0, 170003]), pick([26, 26, 24]), pick([600, 540, 300]), from, to, revision]);
    await contract(pay, '2026-01-01', split && rnd() < 0.1 ? null : split, 1);   // sometimes two overlapping contracts
    if (split) await contract(next, split, null, 2);
    const shift = () => pick([['16:00', '01:00'], ['18:00', '23:00'], ['17:30', '00:30'], ['16:00', '23:30'], ['20:00', '02:00'], ['01:00', '02:30']]);
    const move = rnd() < 0.3 ? '2026-11-25' : null;
    const schedule = (from, to, revision) => { const [s, e] = shift(); return db.query(`insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,unpaid_break_minutes,effective_from,effective_to,revision) values($1,$2,$3,$4,$5,$6,$7,$8)`, [++version, u, s, e, pick([0, 0, 30]), from, to, revision]); };
    await schedule('2026-01-01', move, 1); if (move) await schedule(move, null, 2);
    if (rnd() < 0.5) await db.query(`insert into public.employee_level_program_versions(id,user_id,enabled,effective_from,effective_to,base_date,base_date_mode,salary_raise_enabled,revision) values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [++version, u, rnd() < 0.8, pick(['2026-09-01', '2026-11-12']), pick([null, '2026-12-15']), ...pick([[null, null], ['2025-06-20', 'hire_date'], ['2025-06-01', 'hire_month'], ['2025-06-01', 'override_month'], ['2025-06-20', 'override']]), rnd() < 0.8, 1]);
    // Every third one has a first-month policy: pending or active, for the real or another hire date.
    if (u % 3 === 0) { const active = u % 2 === 0; await db.query(`insert into public.payroll_first_month_policies(user_id,hire_date,first_contract_id,status,created_by)
      select id,coalesce(case when $2 then greatest(hire_date,date '2026-08-01') end,'2026-11-05'),case when $3 then (select min(c.id) from public.payroll_contract_versions c where c.user_id=$1) end,case when $3 then 'active' else 'pending' end,2 from public.users where id=$1`, [u, u % 4 < 2, active]); }
    for (const month of months) for (const day of [2, 6, 9, 13, 16, 20]) {
      const date = `${month}-${pad(day)}`; const start = 15 * 60 + Math.floor(rnd() * 240); const out = 22 * 60 + Math.floor(rnd() * 360);
      inserts.push([++record, u, date, pick(['done', 'done', 'done', 'done', 'late', 'leave', 'unauthorized_absence']), new Date(Date.parse(at(date, '0:0')) + start * 60_000 + Math.floor(rnd() * 60_000)).toISOString(),
        rnd() < 0.04 ? null : new Date(Date.parse(at(date, '0:0')) + out * 60_000 + Math.floor(rnd() * 60_000)).toISOString()]);
    }
  }
  await db.query(`insert into public.attendance_records(id,user_id,work_date,status,check_in_at,check_out_at) select * from jsonb_to_recordset($1::jsonb) as x(a bigint,b bigint,c date,d text,e timestamptz,f timestamptz)`,
    [JSON.stringify(inserts.map(([a, b, c, d, e, f]) => ({ a, b, c, d, e, f })))]);
  const first = await compare(db, api, months);
  const open = first.sql.filter(r => r.state === 'open');
  assert.ok(open.length > 150 && open.length < first.sql.length - 150, `a mixed matrix (${open.length} of ${first.sql.length})`);

  // Decide every second one with the real RPC, then change some sources: decided -> clear, stale -> open again.
  let decided = 0;
  for (const [index, row] of open.entries()) {
    if (index % 2) continue;
    const c = first.payroll.get(row.id);
    const { data, error } = await api.supabaseServer.rpc('payroll_admin_set_part_time_extra_work_decision_v1', { p_payroll_month: `${c.businessDate.slice(0, 7)}-01`, p_attendance_record_id: row.id, p_user_id: c.userId, p_business_date: c.businessDate,
      p_decision: index % 4 ? 'approved' : 'rejected', p_candidate_minutes: c.candidateMinutes, p_candidate_amount: c.candidateAmount, p_hourly_rate_amount: c.hourlyRateAmount, p_before_schedule_minutes: c.beforeScheduleMinutes, p_after_schedule_minutes: c.afterScheduleMinutes,
      p_excluded_before_open_minutes: c.excludedBeforeOpenMinutes, p_excluded_after_close_minutes: c.excludedAfterCloseMinutes, p_schedule_start_time: c.scheduleStartTime, p_schedule_end_time: c.scheduleEndTime, p_store_open_time: c.storeOpenTime, p_store_close_time: c.storeCloseTime,
      p_source_hash: c.sourceHash, p_source_snapshot: c.sourceSnapshot, p_decision_reason: null, p_actor_user_id: 2 });
    assert.equal(error, null, JSON.stringify([error, c])); assert.equal(data.status, 'created'); decided += 1;
  }
  const second = await compare(db, api, months);
  assert.equal(second.sql.filter(r => r.state === 'open').length, open.length - decided);
  await db.exec(`update public.attendance_records set check_out_at = check_out_at + interval '7 minutes' where id % 5 = 0 and check_out_at is not null;
    update public.payroll_contract_versions set revision = revision + 1 where user_id % 7 = 0;
    update public.employee_work_schedule_versions set end_time = end_time - interval '10 minutes' where user_id % 11 = 0;`);
  const third = await compare(db, api, months);
  assert.ok(third.sql.filter(r => r.state === 'open').length > open.length - decided, 'changed sources need a new decision');
});
