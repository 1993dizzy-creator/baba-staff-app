// BABA-NOTIFICATION-10E: payroll.extra_work_review from occurrence to decision, through the real payroll route,
// loaders, decision RPCs, triggers and notification functions (isolated PGlite, synthetic staff only).
import assert from 'node:assert/strict';
import test from 'node:test';
import { extraWorkFixture, payrollApi, client, load, EXTRA_WORK_MIGRATION } from './helpers/extra-work-notification-fixture.mjs';
import { agePolicySql } from './helpers/work-notification-fixture.mjs';

const TYPE = 'payroll.extra_work_review';
const OWNER = 2, MASTER = 8, MANAGER = 9;

async function setup({ enabled = true, push = false, age = '9 days' } = {}) {
  const db = await extraWorkFixture(); const api = payrollApi(db);
  const one = async (sql, args = []) => (await db.query(sql, args)).rows[0];
  // The last finished business day (its 03:00 end is always past), so every run stays inside the discovery window.
  const day = (await one(`select (((now() at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date - 1)::text d`)).d;
  const before = n => one('select ($1::date - $2::int)::text d', [day, n]).then(r => r.d);
  for (const [id, pay, salary] of [[301, 'hourly', 35000], [302, 'monthly', 9100000], [303, 'daily', 360000], [304, 'hourly', 35000]]) {
    await db.query(`insert into public.users(id,role,is_active,name,username,hire_date) values($1,'staff',true,$2,$2,'2026-09-20')`, [id, `QA Staff ${id}`]);
    await db.query(`insert into public.payroll_contract_versions(id,user_id,pay_type,base_salary,effective_from) values($1,$1,$2,$3,'2026-01-01')`, [id, pay, salary]);
    await db.query(`insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,effective_from) values($1,$1,'18:00','23:00','2026-01-01')`, [id]);
  }
  if (enabled) {
    await db.query('update notification_private.policies set enabled=true,push_enabled=$2 where type_code=$1', [TYPE, push]);
    await db.exec(agePolicySql(TYPE, age));
  }
  const rpc = async (fn, params) => { const { data, error } = await api.supabaseServer.rpc(fn, params); assert.equal(error, null, JSON.stringify(error)); return data; };
  let id = 0;
  const add = async (user, minutes = 45, date = day) => { id += 1; await db.query(`insert into public.attendance_records(id,user_id,work_date,status,check_in_at,check_out_at)
    values($1,$2,$3,'done',($3::date + time '18:00') at time zone 'Asia/Ho_Chi_Minh',($3::date + time '23:00') at time zone 'Asia/Ho_Chi_Minh' + $4 * interval '1 minute')`, [id, user, date, minutes]); return id; };
  const extend = (record, minutes) => db.query(`update public.attendance_records set check_out_at=check_out_at + $2 * interval '1 minute' where id=$1`, [record, minutes]);
  const sync = async record => (await rpc('notification_work_sync_v1', { p_type: TYPE, p_subject: record })).results[0];
  const state = async record => (await db.query(`select status,resolution_reason reason from notification_private.notifications where type_code=$1 and subject_id=$2 order by id`, [TYPE, String(record)])).rows.map(r => r.status);
  const sweep = () => rpc('notification_work_candidates_v1', { p_limit: 40, p_force: true, p_types: [TYPE], p_lease: null });
  const card = async record => { const r = await api.get(`attendanceIds=${record}`); assert.equal(r.ok, true, JSON.stringify(r)); return r.reviews[0] ?? null; };
  const decide = (c, decision = 'approved', extra = {}) => api.post({ month: c.month, attendanceRecordId: c.attendanceRecordId, decision, sourceHash: c.sourceHash, expected: { decisionId: c.decisionId }, ...extra });
  const decisions = async record => (await db.query(`select id::int id,decision,cancelled_at is null active,cancellation_reason reason,decided_by::int actor,candidate_minutes minutes,candidate_amount::int amount from public.payroll_part_time_extra_work_decisions where attendance_record_id=$1 order by id`, [record])).rows;
  return { db, api, one, day, before, add, extend, sync, state, sweep, card, decide, decisions, rpc };
}

test('installs OFF, and turning it on never brings back earlier work', async () => {
  const s = await setup({ enabled: false });
  assert.deepEqual(await s.one('select enabled,in_app_enabled app,push_enabled push,rules from notification_private.policies where type_code=$1', [TYPE]),
    { enabled: false, app: true, push: false, rules: { groups: [{ roles: ['owner', 'master'], parts: [] }], userIds: [] } });
  const old = await s.add(301);
  assert.equal((await s.sync(old)).status, 'disabled'); assert.deepEqual(await s.state(old), []);
  // ON now: the day ended before that. No row, neither directly nor by discovery.
  await s.db.query('update notification_private.policies set enabled=true,updated_at=now() where type_code=$1', [TYPE]);
  assert.equal((await s.sync(old)).status, 'disabled');
  const found = await s.sweep(); assert.equal((found.items ?? []).length, 0, JSON.stringify(found));
  assert.deepEqual(await s.state(old), []);
  // A record saved after ON is new work.
  // Already judged while OFF: silent until it has been resolved once (the common rule of every work type).
  await s.extend(old, 5); assert.equal((await s.sync(old)).status, 'disabled');
  const other = await s.add(302); await s.db.query("update notification_private.work_marks set marked_at=marked_at-interval '1 hour' where subject_id=$1", [other]);
  await s.db.query("update notification_private.policies set updated_at=now()-interval '1 minute' where type_code=$1", [TYPE]);
  assert.equal((await s.sync(other)).status, 'disabled', 'saved before ON');
  const third = await s.add(303); assert.equal((await s.sync(third)).status, 'created', 'saved after ON');
  // The installation refuses a second run and a different baseline.
  await assert.rejects(s.db.exec(EXTRA_WORK_MIGRATION)); await s.db.exec('rollback');
});

test('card values equal the payroll screen; approve, refuse, cancel and recurrence', async () => {
  const s = await setup();
  const [a, b, c, short] = [await s.add(301, 45), await s.add(302, 60), await s.add(303, 30), await s.add(304, 29)];
  for (const r of [a, b, c, short]) await s.sync(r);
  assert.deepEqual([await s.state(a), await s.state(b), await s.state(c), await s.state(short)], [['open'], ['open'], ['open'], []]);
  const period = await s.api.monthly.resolvePayrollOverviewPeriod(s.day.slice(0, 7));
  const screen = (await s.api.monthly.loadPayrollMonthSnapshot(s.day.slice(0, 7), { calculationEndDate: period.calculationEndDate })).employees.flatMap(e => e.partTimeExtraWork);
  s.api.hooks.queries.length = 0;
  const answer = await s.api.get(`attendanceIds=${[a, b, c, short].join(',')}`);
  const queries = [...s.api.hooks.queries];
  assert.equal(answer.reviews.length, 3);
  for (const r of answer.reviews) {
    const p = screen.find(x => Number(x.attendanceRecordId) === r.attendanceRecordId);
    assert.deepEqual([r.candidateMinutes, r.candidateAmount, r.sourceHash, r.scheduleStartTime, r.scheduleEndTime], [p.candidateMinutes, p.candidateAmount, p.sourceHash, p.scheduleStartTime, p.scheduleEndTime]);
    assert.deepEqual([r.scheduledMinutes, r.actualMinutes], [300, 300 + r.candidateMinutes]);
  }
  // One card or many: the same reads (no N+1).
  s.api.hooks.queries.length = 0; await s.card(a);
  assert.deepEqual([...s.api.hooks.queries].sort(), queries.sort());

  const [ca, cb] = [await s.card(a), await s.card(b)];
  const approved = await s.decide(ca); assert.equal(approved.http, 200, JSON.stringify(approved));
  assert.equal((await s.decide(cb, 'rejected')).ok, true);
  assert.deepEqual([await s.state(a), await s.state(b)], [['resolved'], ['resolved']], 'resolved before the answer');
  const [saved] = await s.decisions(a);
  assert.deepEqual([saved.decision, saved.minutes, saved.amount, saved.actor], ['approved', ca.candidateMinutes, ca.candidateAmount, OWNER]);
  // Pressed again with the old card: refused, nothing changes.
  assert.deepEqual([(await s.decide(ca)).http, (await s.decide(ca, 'rejected')).http], [409, 409]);
  assert.equal((await s.decisions(a)).length, 1);
  // Repeated syncs create nothing.
  await s.sync(a); await s.sync(a); assert.deepEqual(await s.state(a), ['resolved']);

  // Cancelled on the payroll screen: open again; decided again: resolved.
  assert.equal((await s.api.cancel({ attendanceRecordId: a, cancellationReason: 'check again' })).ok, true);
  assert.equal((await s.sync(a)).status, 'created'); assert.deepEqual(await s.state(a), ['resolved', 'open']);
  assert.equal((await s.decide(await s.card(a), 'rejected')).ok, true); assert.deepEqual(await s.state(a), ['resolved', 'resolved']);
  // Source changed after the decision: stale, open again with the previous decision named; the new one replaces it with an audit row.
  await s.extend(b, 10); await s.sync(b); assert.deepEqual(await s.state(b), ['resolved', 'open']);
  const stale = await s.card(b); assert.deepEqual([stale.status, stale.previousDecision, stale.candidateMinutes], ['stale', 'rejected', 70]);
  assert.equal((await s.decide(stale)).ok, true);
  assert.deepEqual((await s.decisions(b)).map(d => [d.decision, d.active]), [['rejected', false], ['approved', true]]);
  // Work that no longer reaches 30 minutes ends by itself.
  await s.extend(c, -10); await s.sync(c); assert.deepEqual(await s.state(c), ['resolved']);
});

test('nothing is saved when another administrator, the record, the contract or the payment came first', async () => {
  const s = await setup();
  const r = await s.add(301, 45); await s.sync(r); const seen = await s.card(r);
  // Another administrator decided on the payroll screen between the check and the save.
  const month = seen.month; const real = s.api.hooks;
  real.rpc = async name => { if (name !== 'payroll_admin_set_extra_work_decision_checked_v1') return null; real.rpc = null;
    real.actorId = MASTER; assert.equal((await s.api.post({ month, attendanceRecordId: r, decision: 'rejected', sourceHash: seen.sourceHash })).ok, true); real.actorId = OWNER; return null; };
  assert.deepEqual([await s.decide(seen).then(a => `${a.code} ${a.changed}`), (await s.decisions(r)).map(d => [d.decision, d.actor, d.active])], ['PAYROLL_EXTRA_WORK_STALE true', [['rejected', MASTER, true]]]);

  // The record is corrected between the check and the save: refused by the decision RPC itself.
  const r2 = await s.add(302, 45); await s.sync(r2); const seen2 = await s.card(r2);
  real.rpc = async name => { if (name !== 'payroll_admin_set_extra_work_decision_checked_v1') return null; real.rpc = null; await s.extend(r2, 5); return null; };
  { const refused = await s.decide(seen2); assert.deepEqual([refused.http, refused.changed], [409, true], 'proven by the database'); } assert.deepEqual(await s.decisions(r2), []);
  { const refused = await s.decide(seen2); assert.deepEqual([refused.http, refused.changed], [409, true], 'and by the source hash afterwards'); }
  // Contract changed under an open card.
  const seen3 = await s.card(r2); await s.db.exec('update public.payroll_contract_versions set revision=revision+1 where user_id=302');
  assert.equal((await s.decide(seen3)).http, 409); assert.deepEqual(await s.decisions(r2), []); assert.deepEqual(await s.state(r2), ['open']);

  // Paid: shown as paid, refused by the server, the notification ends, the paid snapshot is untouched.
  const seen4 = await s.card(r2);
  await s.db.query(`insert into public.payroll_payment_batches values(1,$1)`, [`${month}-01`]);
  await s.db.exec(`insert into public.payroll_employee_payments values(1,1,302,'paid','{"net":1}')`);
  const paid = await s.decide(seen4); assert.deepEqual([paid.http, paid.code], [409, 'PAYROLL_EMPLOYEE_ALREADY_PAID']);
  assert.equal((await s.card(r2)).paid, true);
  await s.sync(r2); assert.deepEqual(await s.state(r2), ['resolved']);
  assert.deepEqual((await s.one('select calculation_snapshot x from public.payroll_employee_payments')).x, { net: 1 });
});

test('forged, incomplete and unauthorised requests', async () => {
  const s = await setup();
  const r = await s.add(301, 45); await s.sync(r); const c = await s.card(r);
  for (const [name, change, http] of [['hash', { sourceHash: 'a'.repeat(64) }, 409], ['decision id', { expected: { decisionId: 99 } }, 409], ['no decision id', { expected: {} }, 400], ['null expected', { expected: null }, 400],
    ['text id', { expected: { decisionId: '1' } }, 400], ['decision', { decision: 'paid' }, 400], ['other month', { month: '2026-10' }, 409], ['unknown record', { attendanceRecordId: 987654 }, 409]]) {
    assert.equal((await s.decide(c, 'approved', change)).http, http, name);
  }
  assert.deepEqual(await s.decisions(r), []);
  // Client amounts are ignored: the server's calculation is saved.
  assert.equal((await s.decide(c, 'approved', { candidateAmount: 99_000_000, candidateMinutes: 600, userId: 302 })).ok, true);
  assert.deepEqual((await s.decisions(r)).map(d => [d.minutes, d.amount]), [[c.candidateMinutes, c.candidateAmount]]);
  s.api.hooks.role = 'manager'; s.api.hooks.actorId = MANAGER;
  assert.deepEqual([(await s.api.get(`attendanceIds=${r}`)).http, (await s.decide(c)).http], [403, 403]);
  s.api.hooks.role = 'owner'; s.api.hooks.actorId = OWNER;
  for (const bad of ['', '0', '1,x', '-1', '1;2', Array.from({ length: 101 }, (_, i) => i + 1).join(',')]) assert.equal((await s.api.get(`attendanceIds=${encodeURIComponent(bad)}`)).http, 400, bad.slice(0, 9));
  // Only service_role can call it, and a manager never sees the notification.
  for (const role of ['anon', 'authenticated']) for (const f of ['public.payroll_admin_set_extra_work_decision_checked_v1(bigint,bigint,bigint,date,date,text,integer,bigint,bigint,integer,integer,integer,integer,time,time,time,time,text,jsonb,text,bigint)', 'notification_private.extra_work_eval(bigint)'])
    assert.equal((await s.one('select has_function_privilege($1,$2,$3) x', [role, f, 'execute'])).x, false);
  const r2 = await s.add(303, 45); await s.sync(r2);
  assert.deepEqual((await s.db.query(`select r.user_id::int u from notification_private.recipients r join notification_private.notifications n on n.id=r.notification_id where n.type_code=$1 and n.subject_id=$2 order by 1`, [TYPE, String(r2)])).rows.map(x => x.u), [OWNER, MASTER]);
});

test('failed reads and lost answers never look like a success', async () => {
  const s = await setup();
  const r = await s.add(301, 45); await s.sync(r); const c = await s.card(r);
  for (const table of ['attendance_records', 'payroll_contract_versions', 'payroll_part_time_extra_work_decisions']) {
    s.api.hooks.failRead = new Set([table]);
    assert.deepEqual([(await s.decide(c)).http, (await s.api.get(`attendanceIds=${r}`)).http], [503, 500], table);
  }
  s.api.hooks.failRead = new Set(['payroll_employee_payments']); assert.equal((await s.api.get(`attendanceIds=${r}`)).http, 500);
  s.api.hooks.failRead = null;
  const answer = code => { s.api.hooks.rpc = async name => name === 'payroll_admin_set_extra_work_decision_checked_v1' ? { data: null, error: { code, message: 'x' } } : null; };
  answer('PGRST202'); assert.equal((await s.decide(c)).http, 503, 'before the migration is applied');
  // 11-B2: rolled back, but nothing proves a changed record: a series must not go on after it.
  for (const code of ['55P03', '40P01', '40001', '22023', '42501', '55000', '23505', '23514']) {
    answer(code); const refused = await s.decide(c); assert.deepEqual([refused.http, refused.code, refused.changed], [409, 'PAYROLL_EXTRA_WORK_STALE', false], code);
  }
  answer('57014'); assert.equal((await s.decide(c)).http, 500, 'unknown outcome is not reported as refused');
  s.api.hooks.rpc = null; assert.deepEqual(await s.decisions(r), []); assert.deepEqual(await s.state(r), ['open']);
  // Saved, but the notification synchronization failed: still a success; the next sweep resolves it.
  s.api.hooks.rpc = async name => name === 'notification_work_sync_v1' ? { data: null, error: { code: '57014', message: 'timeout' } } : null;
  assert.equal((await s.decide(c)).ok, true); s.api.hooks.rpc = null;
  assert.deepEqual(await s.state(r), ['open']); await s.sync(r); assert.deepEqual(await s.state(r), ['resolved']);
});

test('the existing payroll screen request keeps its behaviour', async () => {
  const s = await setup();
  const r = await s.add(301, 45); const c = await s.card(r);
  const body = { month: c.month, attendanceRecordId: r, decision: 'approved', sourceHash: c.sourceHash };
  assert.deepEqual([(await s.api.post(body)).decision.status, (await s.api.post(body)).decision.status], ['created', 'unchanged']);
  assert.equal((await s.api.post({ ...body, decision: 'rejected' })).decision.status, 'created', 'a change of mind there still replaces the decision');
  assert.ok(s.api.hooks.sweeps >= 1, 'the notification follows after the answer');
});

test('discovery: finished days once, later versions, no notification for a running day; app and push separation', async () => {
  const s = await setup({ push: true });
  const r = await s.add(301, 45); const older = await s.add(302, 45, await s.before(2)); const small = await s.add(303, 10);
  const today = await s.add(304, 45, await s.before(-1));
  const ids = async () => (await s.sweep()).items.map(i => Number(i.subject)).sort((x, y) => x - y);
  // Marks point at fresh writes; without them the finished days are still found (a missed trigger).
  await s.db.exec('delete from notification_private.work_marks');
  const first = await ids(); assert.deepEqual(first, [r, older, small], 'the running day is not asked');
  for (const x of first) await s.sync(x);
  await s.sync(today); assert.deepEqual(await s.state(today), []);
  assert.deepEqual([await s.state(r), await s.state(older), await s.state(small)], [['open'], ['open'], []]);
  // Active ones are re-checked at most every two minutes; the decided small one is not asked again.
  assert.deepEqual(await ids(), []);
  // A new schedule version makes 40 minutes of extra work out of that short day.
  await s.db.exec(`update public.employee_work_schedule_versions set effective_to='2026-10-02' where user_id=303;
    insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,effective_from,revision,created_at) values(903,303,'18:00','22:30','2026-10-02',2,now());`);
  assert.deepEqual(await ids(), [small]); await s.sync(small); assert.deepEqual(await s.state(small), ['open']);
  // Bodies: name, day, minutes; never an amount. Fixed push area.
  const row = await s.one(`select title_ko,title_vi,body_ko,body_vi,href from notification_private.notifications where type_code=$1 and subject_id=$2`, [TYPE, String(r)]);
  assert.deepEqual(row, { title_ko: '추가근무 검토', title_vi: 'Duyệt làm thêm giờ', body_ko: `QA Staff 301 · ${s.day} · 45분\n추가근무를 승인하거나 거절해 주세요.`,
    body_vi: `QA Staff 301 · ${s.day} · 45 phút\nVui lòng duyệt hoặc từ chối giờ làm thêm.`, href: `/admin/payroll?month=${s.day.slice(0, 7)}` });
  assert.deepEqual(await s.one('select area_code a,requires_occurred_at o from notification_private.type_push_areas where type_code=$1', [TYPE]), { a: 'PAYROLL', o: true });
});

test('a first-month policy month never opens; a corrected hire date does, from the correction', async () => {
  const s = await setup();
  await s.db.query(`update public.users set hire_date=$1 where id in (301,302)`, [s.day]);
  await s.db.query(`insert into public.payroll_first_month_policies(user_id,hire_date,created_by) values(301,$1,2),(302,date_trunc('month',$1::date)-interval '1 month',2)`, [s.day]);
  await s.db.exec('delete from notification_private.work_marks');
  const [a, b] = [await s.add(301, 45), await s.add(302, 45)];
  for (const r of [a, b]) { assert.equal((await s.sync(r)).status, 'obsolete'); assert.deepEqual(await s.state(r), []); assert.equal(await s.card(r), null); }
  await s.db.query(`update public.users set hire_date=(date_trunc('month',$1::date)-interval '1 month')::date where id=302`, [s.day]);
  assert.deepEqual((await s.sweep()).items.map(i => Number(i.subject)), [b]);
  assert.equal((await s.sync(b)).status, 'created'); assert.equal((await s.sync(a)).status, 'obsolete');
});

test('changes without a new version or a changed record are found: contract correction, employee, level, cancelled payment', async () => {
  const s = await setup();
  const open = async (change, record) => {
    await s.db.exec(change); assert.ok((await s.sweep()).items.some(i => Number(i.subject) === record), change);
    assert.equal((await s.sync(record)).status, 'created', change); assert.equal((await s.sync(record)).status, 'observed');
  };
  const gone = async (change, record) => { await s.db.exec(change); await s.sync(record); assert.equal((await s.state(record)).at(-1), 'resolved', change); };
  const r = await s.add(301, 45); await s.db.exec(`update public.payroll_contract_versions set calculation_basis='fixed_monthly' where user_id=301`);
  assert.equal((await s.sync(r)).status, 'obsolete'); assert.deepEqual((await s.sweep()).items, [], 'checked once, not asked again');
  // Same row, same revision, same created_at.
  await open(`update public.payroll_contract_versions set calculation_basis='minute' where user_id=301`, r);
  for (const [off, on] of [[`payroll_eligible_override=false`, `payroll_eligible_override=null`], [`termination_date='2026-10-01'`, `termination_date=null`], [`hire_date=current_date+5`, `hire_date='2026-09-20'`], [`is_system_account=true`, `is_system_account=false`]]) {
    await gone(`update public.users set ${off} where id=301`, r); await open(`update public.users set ${on} where id=301`, r);
  }
  const month = s.day.slice(0, 7);
  await s.db.exec(`insert into public.payroll_payment_batches values(1,'${month}-01')`);
  await gone(`insert into public.payroll_employee_payments values(1,1,301,'paid','{}')`, r);
  await open(`update public.payroll_employee_payments set payment_status='unpaid' where id=1`, r);
  // A decided record whose rate changes in place: the decision is stale.
  assert.equal((await s.decide(await s.card(r))).ok, true);
  await open(`update public.payroll_contract_versions set base_salary=36000 where user_id=301`, r);
  // A level version for the day.
  assert.equal((await s.decide(await s.card(r))).ok, true);
  await open(`insert into public.employee_level_program_versions(id,user_id,enabled,effective_from,base_date,base_date_mode,revision,created_at) values(1,301,true,'2026-10-01','2025-01-01','hire_month',1,now()-interval '3 minutes')`, r);
  // Unrelated edits leave nothing; a version for later days touches no finished day.
  await s.db.exec(`delete from notification_private.work_marks; update public.users set name='QA Renamed',part='kitchen' where id=301; update public.payroll_contract_versions set rounding_mode=rounding_mode where user_id=301;
    update public.employee_work_schedule_versions set effective_to=current_date+9 where user_id=301; insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,effective_from,revision) values(990,301,'17:00','23:00',current_date+9,2)`);
  assert.equal((await s.one('select count(*)::int n from notification_private.work_marks')).n, 0);
});

test('an employee change never brings back work from before the type was on', async () => {
  const s = await setup({ enabled: false });
  const old = await s.add(301, 45, await s.before(3)); await s.db.exec('delete from notification_private.work_marks');   // never checked: from before the installation
  await s.db.query(`update notification_private.policies set enabled=true,updated_at=now() where type_code=$1`, [TYPE]);
  await s.db.exec(`update public.users set level_program_enabled=false where id=301; update public.payroll_contract_versions set base_salary=36000 where user_id=301`);
  assert.deepEqual((await s.sweep()).items, []); assert.deepEqual(await s.state(old), []);
});

test('eligibility lost after the card was shown: refused in the database, no decision, no audit, notification untouched', async () => {
  const s = await setup();
  const month = s.day.slice(0, 7);
  const changes = [
    [`update public.attendance_records set status='leave' where id=$r`, `update public.attendance_records set status='done' where id=$r`],
    [`update public.attendance_records set status='unauthorized_absence' where id=$r`, `update public.attendance_records set status='done' where id=$r`],
    [`update public.users set payroll_eligible_override=false where id=301`, `update public.users set payroll_eligible_override=null where id=301`],
    [`update public.users set termination_date='2026-10-01' where id=301`, `update public.users set termination_date=null where id=301`],
    [`update public.users set is_system_account=true where id=301`, `update public.users set is_system_account=false where id=301`],
    [`insert into public.payroll_first_month_policies(user_id,hire_date,created_by) values(301,'${month}-01',2)`, `delete from public.payroll_first_month_policies`],
    [`insert into public.payroll_contract_versions(id,user_id,pay_type,calculation_basis,base_salary,effective_from) values(77,301,'monthly','fixed_monthly',9000000,'${month}-01')`, `delete from public.payroll_contract_versions where id=77`],
  ];
  const r = await s.add(301, 45); await s.sync(r);
  for (const [change, back] of changes) for (const decision of ['approved', 'rejected']) {
    const seen = await s.card(r); let reached = false;
    // The server has already recalculated the candidate: only the database can still see the change.
    s.api.hooks.rpc = async name => { if (name !== 'payroll_admin_set_extra_work_decision_checked_v1') return null; reached = true; s.api.hooks.rpc = null; await s.db.exec(change.replace('$r', r)); return null; };
    const answer = await s.decide(seen, decision);
    assert.deepEqual([reached, answer.http, answer.code], [true, 409, 'PAYROLL_EXTRA_WORK_STALE'], change);
    assert.deepEqual(await s.decisions(r), [], change); assert.deepEqual(await s.state(r), ['open'], change);
    assert.equal((await s.one(`select count(*)::int n from notification_private.work_marks where edge='clear' and type_code='payroll.extra_work_review'`)).n, 0, change);
    await s.db.exec(back.replace('$r', r));
  }
  assert.equal((await s.decide(await s.card(r))).ok, true); assert.deepEqual(await s.state(r), ['resolved']);
});

test('a database without the migration: attendance alerts keep their sweep', async () => {
  const db = await extraWorkFixture({ migrate: false }); const hooks = { queries: [], rpc: null };
  const supabaseServer = client(db, hooks); const asked = [];
  hooks.rpc = async (name, params) => { if (name === 'notification_work_candidates_v1') asked.push(params.p_types); return null; };
  const work = load('lib/notifications/work.ts', new Map([['next/server', { after() {} }], ['@/lib/supabase/server', { supabaseServer }], ['./push/server.ts', { dispatchPushDeliveries: async () => {}, PUSH_LIMITS: { roundWorstMs: 22000 } }]]));
  const types = [...work.WORK_GROUPS.attendance];
  const first = await work.sweepWorkNotifications({ deadlineMs: Date.now() + 40_000, force: true, types });
  assert.equal(first.status, 'ok', JSON.stringify(first));
  assert.deepEqual(asked, [types, types.filter(t => t !== TYPE)], 'asked once with it, then without');
  await work.sweepWorkNotifications({ deadlineMs: Date.now() + 40_000, force: true, types }); assert.deepEqual(asked.at(-1), types.filter(t => t !== TYPE)); assert.equal(asked.length, 3);
  assert.equal((await work.sweepWorkNotifications({ deadlineMs: Date.now() + 40_000, force: true, types: [TYPE] })).status, 'unavailable');
  assert.equal(asked.length, 3, 'nothing is asked for the missing type alone');
});

test('11-B2: twenty records of one employee, decided one after another with the values of one read', async () => {
  const s = await setup();
  // The contract hours change half way: each day keeps the hours in force on that day.
  const change = await s.before(9);
  await s.db.query('update public.employee_work_schedule_versions set effective_to=$1 where user_id=301', [change]);
  await s.db.query(`insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,effective_from) values(9301,301,'18:00','22:30',$1)`, [change]);
  const ids = [];
  for (let n = 0; n < 20; n += 1) ids.push(await s.add(301, 45, await s.before(n)));
  const noticed = []; for (const id of ids) if ((await s.sync(id)).status === 'created') noticed.push(id);
  assert.ok(noticed.length > 0);
  s.api.hooks.queries.length = 0;
  const { reviews } = await s.api.get(`attendanceIds=${ids.join(',')}`);
  const months = new Set(reviews.map(r => r.month)).size;
  assert.equal(reviews.length, 20);
  assert.equal(s.api.hooks.queries.filter(q => q === 'payroll_contract_versions').length, months, 'one calculation per month, not per record');
  for (const r of reviews) {
    const later = r.businessDate >= change;
    assert.deepEqual([r.scheduleEndTime, r.scheduledMinutes, r.actualMinutes, r.candidateMinutes], later ? ['22:30', 270, 345, 75] : ['23:00', 300, 345, 45]);
    assert.deepEqual([r.beforeScheduleMinutes, r.afterScheduleMinutes, r.excludedBeforeOpenMinutes, r.excludedAfterCloseMinutes], [0, r.candidateMinutes, 0, 0]);
  }
  // Another administrator takes one of them meanwhile: only that one is refused, the values of the others stay valid.
  s.api.hooks.actorId = MASTER; assert.equal((await s.decide(reviews[7], 'rejected')).ok, true); s.api.hooks.actorId = OWNER;
  const answers = [];
  const perDecision = new Set();
  for (const review of reviews) {
    s.api.hooks.queries.length = 0;
    answers.push((await s.decide(review)).http);
    if (answers.at(-1) === 200) perDecision.add(s.api.hooks.queries.length);
  }
  assert.deepEqual(answers, reviews.map((_, i) => (i === 7 ? 409 : 200)));
  assert.equal(perDecision.size, 1, 'the cost of a decision does not grow with the series');
  for (const [i, r] of reviews.entries()) {
    const saved = await s.decisions(r.attendanceRecordId);
    assert.deepEqual(saved.map(d => [d.decision, d.minutes, d.amount, d.actor, d.active]), [[i === 7 ? 'rejected' : 'approved', r.candidateMinutes, r.candidateAmount, i === 7 ? MASTER : OWNER, true]]);
  }
  for (const id of noticed) assert.deepEqual(await s.state(id), ['resolved']);
});
