// BABA-NOTIFICATION-11-B3-C-RETIRE-SAFE(-FIX-01, -FIX-02): the termination guard with the real profile, rehire, confirmation,
// payment and attendance-lock functions on a throwaway local PostgreSQL. Synthetic staff only; never a production DB.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import test, { after, afterEach, before } from 'node:test';
import pg from 'pg';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { definition, evidence, install, newEmployee, pay, read, roster, MONTH } from './helpers/payroll-batch-safety-fixture.mjs';

pg.types.setTypeParser(1082, (value) => value);
const file = (suffix) => read('supabase/migrations/' + readdirSync('supabase/migrations').find((name) => name.endsWith(suffix)));
const MIGRATION = file('_guard_employee_termination.sql');
const SOURCES = read('tests/payroll-accounting-confirmation-db.test.mjs').split('const sources = `')[1].split('`;')[0];
const V11 = 'employee_update_profile_and_level_v11', V10 = 'employee_update_profile_and_level_v10', V4 = 'employee_rehire_with_level_policy_v4';
const md5 = (text) => createHash('md5').update(text.replaceAll('\r', '')).digest('hex');
const HIRE = '2026-08-16', AMOUNT = 4129032, hash = 'a'.repeat(64);

let cluster, db, a, b, api, storm, counter = 0, before11, today;
before(async () => {
  cluster = await startPushCluster('termination', { bare: true });
  db = { query: (sql, params) => cluster.admin.query(sql, params), exec: (sql) => cluster.admin.query(sql) };
  await db.exec('create role postgres superuser');
  await install(db);
  const settlement = '20261116163616_payroll_2026_10_special_settlement.sql', split = read('supabase/migrations/' + settlement);
  await db.exec(split.slice(split.indexOf('create table public.payroll_employee_payment_allocations'), split.indexOf('create table public.payroll_special_settlement_requests')));
  for (const name of ['payroll_refresh_payment_tax_totals_v1', 'ledger_project_payroll_payment_group_v1', 'payroll_cancel_employee_payment_v3']) await db.exec(definition(settlement, name));
  await db.exec(read('supabase/migrations/20261217155405_payroll_bulk_payment.sql'));
  await db.exec(SOURCES);
  await db.exec(read('supabase/migrations/20261222144500_payroll_accounting_confirmation.sql'));
  await db.exec(read('supabase/migrations/20261226091854_payroll_confirm_accounting_state_guard.sql'));
  await db.exec(definition('20261110133028_employee_level_safe_next_month_v11.sql', V11));
  // The live trigger that makes an attendance write take the month and employee locks of the payroll.
  await db.exec(definition('20261001061230_add_early_leave_admin_selection.sql', 'attendance_lock_paid_early_leave_source_v1'));
  await db.exec(`alter table attendance_records add constraint attendance_records_user_id_fkey foreign key (user_id) references users(id), add column if not exists status text default 'done';
    alter table attendance_records add column if not exists late_minutes int default 0, add column if not exists work_minutes int default 0, add column if not exists early_leave_minutes int default 0, add column if not exists note text,
      add column if not exists approval_status text, add column if not exists is_staff_direct_leave boolean default false, add column if not exists updated_at timestamptz default now();
    create table attendance_record_audit_logs(id bigint generated always as identity primary key, attendance_record_id bigint, source_attendance_record_id bigint, target_user_id bigint, work_date date, action text, actor_user_id bigint, before_snapshot jsonb, after_snapshot jsonb, reason text);
    create trigger attendance_records_paid_early_leave_source_lock before insert or delete or update on attendance_records for each row execute function attendance_lock_paid_early_leave_source_v1();
    grant usage on schema public to service_role; grant select, insert, update on users, attendance_records, attendance_record_audit_logs to service_role; alter role service_role bypassrls;
    revoke all on function ${V11}(bigint,jsonb,boolean,date,text,date,boolean,text,bigint,text,bigint,bigint) from public;
    grant execute on function ${V11}(bigint,jsonb,boolean,date,text,date,boolean,text,bigint,text,bigint,bigint) to service_role`);
  await db.exec(definition('20260813180226_add_safe_approved_leave_cancellation.sql', 'attendance_admin_cancel_record_v1'));
  today = await one(db, "select (now() at time zone 'Asia/Ho_Chi_Minh')::date r");
  before11 = await body(V11);
  [a, b, api, ...storm] = await Promise.all(Array.from({ length: 9 }, () => cluster.connect(null)));
  for (const client of [a, b, api, ...storm]) await client.query("set statement_timeout='10s'; set deadlock_timeout='100ms'; set role service_role");
}, { timeout: 60000 });
after(async () => { await cluster?.stop(); });
afterEach(async () => {
  for (const client of [a, b, api]) { await client.query('rollback'); await client.query('set role service_role'); }
  await db.query('select pg_stat_force_next_flush()'); await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(Number(await one(db, 'select deadlocks r from pg_stat_database where datname=current_database()')), 0, 'no deadlock');
  if (await one(db, "select to_regclass('employee_termination_private.pending_changes') r")) assert.equal(Number(await one(db, 'select count(*) r from employee_termination_private.pending_changes')), 0, 'nothing is left over');
});

const one = async (client, sql, params) => (await client.query(sql, params)).rows[0]?.r;
const rows = async (sql, params) => (await db.query(sql, params)).rows;
const body = (name) => one(db, 'select prosrc r from pg_proc where proname=$1', [name]);
const day = (date, add) => new Date(Date.parse(date + 'T00:00:00Z') + add * 864e5).toISOString().slice(0, 10);
const employee = async (options) => { const row = await newEmployee(db, `leave-${++counter}`, options); return { ...row, id: Number(row.id) }; };
const user = async (id) => (await rows('select hire_date, termination_date, is_active from users where id=$1', [id]))[0];
const EMPLOYED = { hire_date: HIRE, termination_date: null, is_active: true };
const history = (id) => rows('select * from employee_termination_audit_logs where user_id=$1 order by id', [id]);
const actions = async (id) => (await history(id)).map((row) => row.action);
const attend = (client, id, date, open = false) => client.query(`insert into attendance_records(user_id,work_date,check_in_at,check_out_at) values($1,$2::date,$2::date+time '10:00',${open ? 'null' : "$2::date+time '18:00'"})`, [id, date]);
const leave = (client, id, date) => client.query("insert into attendance_records(user_id,work_date,status) values($1,$2,'leave')", [id, date]);
const update = async (client, id, updates, { actor = 1, name = 'owner', fn = V11 } = {}) => {
  const [version] = await rows('select id,revision from employee_level_program_versions where user_id=$1 and effective_from<=now() and effective_to is null order by revision desc limit 1', [id]);
  const common = [id, JSON.stringify(updates), actor, name];
  const args = "p_user_id=>$1,p_updates=>$2,p_level_program_enabled=>false,p_effective_from=>null,p_base_date_mode=>'hire_month',p_base_date_override=>null,p_salary_raise_enabled=>false,p_change_reason=>null,p_actor_id=>$3,p_actor_username=>$4";
  return fn === V10 ? one(client, `select ${V10}(${args}) r`, common)
    : one(client, `select ${V11}(${args},p_expected_version_id=>$5,p_expected_revision=>$6) r`, [...common, version?.id ?? null, version?.revision ?? null]);
};
const context = ({ seen = null, hire = HIRE, seenActive = seen === null, role = 'staff', reason = 'moved away', source = 'attendance_calendar' } = {}) =>
  ({ expectedHireDate: hire, expectedTerminationDate: seen, expectedIsActive: seenActive, expectedRole: role, reason, source });
/** The save both screens send. seen...: the employment the sender saw. */
const terminate = (client, id, date, { active = false, actor, name, more = {}, ...options } = {}) =>
  update(client, id, { termination_date: date, is_active: active, ...more, termination_context: context(options) }, { actor, name });
const rehire = (client, id, date) => one(client, `select ${V4}($1,$2,false,'back',1,'owner',null,null) r`, [id, date]);
const reset = () => db.exec("set session_replication_role=replica; truncate payroll_payment_batches, payroll_employee_payments, payroll_payment_audit_logs, payroll_accounting_confirmations, payroll_accounting_sources cascade; set session_replication_role=origin");
const lastDay = () => day(today.slice(0, 7) + '-01', -1), lastMonth = () => lastDay().slice(0, 7) + '-01';
const nextMonth = (month) => day(month, 32).slice(0, 7) + '-01';
const monthsFrom = (first, last) => { const list = []; for (let month = first; month <= last; month = nextMonth(month)) list.push(month); return list; };
/** A month as the payroll leaves it: a completed batch with, or without, a paid payment of this employee (written past the payment triggers). */
const settle = async (id, month, paid = true) => {
  await db.exec('set session_replication_role=replica');
  const batch = await one(db, `insert into payroll_payment_batches(payroll_month,status,target_employee_count,paid_employee_count,engine_version,common_settings_snapshot,started_by,completed_by,completed_at) values($1,'completed',1,1,'fixture','{}',1,1,now())
    on conflict(payroll_month) do update set updated_at=now() returning id r`, [month]);
  if (paid) await db.query(`insert into payroll_employee_payments(payroll_batch_id,user_id,employee_name,employee_snapshot,payment_status,calculation_snapshot,calculation_hash,calculated_net_amount,actual_paid_amount,difference_amount,employee_insurance_amount,employer_insurance_amount,payment_date,paid_by,paid_at)
    values($1,$2,'x','{}','paid','{}','x',100,100,0,0,0,$3,1,now())`, [batch, id, day(month, 40)]);
  await db.exec('set session_replication_role=origin');
};
const refused = (promise, message, detail) => assert.rejects(promise, (error) => { assert.match(error.message, message); if (detail) assert.equal(error.detail, detail); return true; });

const states = async (id, month = MONTH) => (await one(db, 'select payroll_source_states_v1($1,$2) r', [month, [id]]))[id];
const confirmations = (id) => rows('select * from payroll_accounting_confirmations where user_id=$1 order by id', [id]);
/** What payroll_confirm_accounting_v1 compares: the latest history row of the employee. */
const base = async (id, month = MONTH) => {
  const row = (await confirmations(id)).filter((item) => item.payroll_month === month).at(-1);
  return row ? `${id}:${row.id}:${row.end_reason ?? (row.paid_payment_id ? 'paid' : 'active')}` : `${id}:none`;
};
const confirmArgs = async (id, month = MONTH) => [randomUUID(), hash, month, JSON.stringify({ sourceId: 'exception', sourceVersion: 'v1', sourceFingerprint: '', directorInsuranceAmount: 0 }),
  JSON.stringify([{ userId: id, basis: 'exception', sourceRef: '', approvalReference: 'fixture', appSourceHash: hash, sourceState: await states(id, month), app: { preInsurancePayoutAmount: AMOUNT, advanceAmount: 0 },
    employeeInsuranceAmount: 0, employerInsuranceAmount: 0, employeePitAmount: 0, companyPitAmount: 0, netAmount: AMOUNT }]), JSON.stringify([await base(id, month)])];
const confirmWith = (client, args) => one(client, 'select payroll_confirm_accounting_v1($1,$2,$3,$4,$5,1,$6) r', args);
const confirm = async (client, id, month) => confirmWith(client, await confirmArgs(id, month));
const snapshotOf = async (id) => {
  const snapshot = await evidence(db, id), row = (await confirmations(id)).at(-1);
  // As the server calculates it: the calendar-day pay of a first month names the stored last day.
  snapshot.employee.firstMonthProration.terminationDate = (await user(id)).termination_date;
  return { ...snapshot, accountingConfirmation: { id: Number(row.id), sourceHash: hash, sourceState: await states(id) } };
};
const payNow = async (client, target, people, snapshot) => pay(client, target.id, roster(people), { snapshot: snapshot ?? await snapshotOf(target.id), amount: AMOUNT });
const asOwner = async (client, run) => { await client.query('reset role'); try { return await run(client); } finally { await client.query('set role service_role').catch(() => {}); } };
/** first runs in an open transaction on A; second must be seen waiting for A before A ends. */
async function race(first, second) {
  await a.query('begin'); const held = await first(a);
  const [pidA, pidB] = await Promise.all([a, b].map((client) => one(client, 'select pg_backend_pid() r')));
  const pending = second(b).then((value) => ({ value }), (error) => ({ error }));
  let blocked = false;
  for (let i = 0; i < 300 && !blocked; i++) { blocked = (await one(db, 'select pg_blocking_pids($1) r', [pidB])).includes(pidA); if (!blocked) await new Promise((resolve) => setTimeout(resolve, 5)); }
  await a.query('commit');
  const result = await pending;
  assert.ok(blocked, 'the second call waits for the first');
  return { held, ...result };
}

test('before the migration the new save is refused as a whole and ordinary profile saves still work', async () => {
  const { id } = await employee();
  await refused(terminate(api, id, today), /INVALID_EMPLOYEE_UPDATE_KEY/);
  assert.deepEqual(await user(id), EMPLOYED);
  assert.equal((await update(api, id, { name: 'Renamed' })).name, 'Renamed');
});

test('the migration adds one block to v11 and v4, keeps signatures and rights, and is refused on any other version', async () => {
  const [v10, v4] = [await body(V10), await body(V4)];
  assert.deepEqual([md5(before11), md5(v10), md5(v4)], ['28cb58d0779134be44be0477b50c52de', 'fc34b5773fc6bd07e32eb5043dafa4dc', 'ca920c723e5201a48b65af710ac7f338'], 'production functions');
  // The payroll and attendance functions these tests run are the ones in production (read on 2026-12-29).
  const live = { attendance_admin_cancel_record_v1: '2b550625aaaa68464fcd425d39041726', payroll_cancel_employee_payment_v1: '2cd93f5aaf6150dfa37c19c228951da5', payroll_cancel_employee_payment_v3: '3def9e4be31cb6fc212737c5c53ef308', payroll_confirm_accounting_v1: '85c45f01910d5f6782073eb4076b0c4d',
    payroll_lock_months_v1: 'ba1ac1bdb352c09d708b659be67ab921', payroll_pay_employee_v3: '72b940839cd93e6de272d04e9c25ef74', payroll_source_states_v1: '0ba04a4eb4bd6a307ef4695252ca2468' };
  for (const [name, hash] of Object.entries(live)) assert.equal(md5(await body(name)), hash, name);
  const contract = () => rows(`select p.oid::regprocedure::text signature, pg_get_function_arguments(p.oid) args, pg_get_function_result(p.oid) result, prosecdef, provolatile, proconfig, proowner::regrole::text owner,
    array(select r from unnest(array['anon','authenticated','service_role']) r where has_function_privilege(r, p.oid, 'execute')) callers from pg_proc p where proname = any($1) order by 1`, [[V10, V11, V4]]);
  const kept = await contract();
  await db.exec(MIGRATION);
  assert.deepEqual(await contract(), kept, 'signature, result, owner, search path and callers');
  assert.deepEqual(kept.map((row) => row.callers), [['service_role'], ['service_role'], ['service_role']]);
  assert.equal(await body(V10), v10);
  // Everything that was there is still there, in one piece before and one piece after the added block.
  for (const [name, old, must] of [[V11, before11, ['TERMINATION_STALE', 'pending_changes']], [V4, v4, ['pending_changes']]]) {
    const now = await body(name);
    let head = 0; while (old[head] === now[head] && head < old.length) head += 1;
    const tail = old.length - head;
    assert.equal(now.slice(0, head) + now.slice(now.length - tail), old, `${name}: nothing removed or changed`);
    for (const text of must) assert.ok(now.slice(head - 1, now.length - tail).includes(text), `${name}: ${text}`);
  }
  await refused(db.exec(MIGRATION), /EMPLOYEE_TERMINATION_BASELINE_CHANGED/); await db.exec('rollback');
  // Rights: the history can only be read by the server, the private record by nobody.
  for (const role of ['anon', 'authenticated', 'service_role']) {
    for (const right of ['select', 'insert', 'update', 'delete', 'truncate']) assert.equal(await one(db, 'select has_table_privilege($1,$2,$3) r', [role, 'public.employee_termination_audit_logs', right]), role === 'service_role' && right === 'select', `${role} ${right}`);
    assert.equal(await one(db, "select has_schema_privilege($1,'employee_termination_private','usage') r", [role]), false);
    assert.equal(await one(db, "select has_table_privilege($1,'employee_termination_private.pending_changes','insert, select, update, delete') r", [role]), false);
    assert.equal(await one(db, "select bool_or(has_function_privilege($1,oid,'execute')) r from pg_proc where proname in ('users_guard_termination_v1','users_guard_rehire_by_hire_date_v1','attendance_guard_termination_v1','employed_days','hire_passes_last_day')", [role]), false);
  }
  assert.deepEqual((await rows("select relname, relrowsecurity from pg_class where relname in ('employee_termination_audit_logs','pending_changes') order by 1")).map((row) => row.relrowsecurity), [true, true]);
});

test('the calendar changes the last day and the access only, keeps the last day and its leave, and is recorded once', async () => {
  const { id } = await employee();
  // Values a full profile save would have rewritten: another schedule than the stored version, a level reservation, a login switch.
  await db.query("update users set work_start_time='15:00', app_login_enabled=true, position='legacy' where id=$1", [id]);
  await db.query(`insert into employee_level_program_versions(user_id,enabled,effective_from,base_date,base_date_mode,salary_raise_enabled,revision,change_reason,created_by,created_by_username)
    select $1,true,(date_trunc('month',$2::date)+interval '1 month')::date,'2026-09-01','hire_month',true,9,'reserved',1,'owner'`, [id, today]);
  await attend(db, id, day(today, -1)); await leave(db, id, today);
  const everything = async () => [await rows('select * from attendance_records where user_id=$1 order by id', [id]), await rows('select * from employee_level_program_versions where user_id=$1 order by id', [id]),
    await rows('select * from employee_work_schedule_versions where user_id=$1 order by id', [id]), await rows('select * from employee_level_audit_logs where user_id=$1', [id]), await rows('select * from payroll_contract_versions where user_id=$1', [id])];
  const [[before], kept] = [await rows('select * from users where id=$1', [id]), await everything()];
  const saved = await terminate(api, id, today);
  assert.deepEqual([saved.termination_date, saved.is_active, 'password' in saved], [today, false, false]);
  assert.deepEqual(await rows('select * from users where id=$1', [id]), [{ ...before, termination_date: today, is_active: false }]);
  assert.deepEqual(await everything(), kept);
  const [row, ...rest] = await history(id);
  assert.equal(rest.length, 0); assert.ok(row.created_at);
  delete row.id; delete row.created_at;
  assert.deepEqual(row, { user_id: String(id), action: 'terminated', previous_termination_date: null, next_termination_date: today, previous_hire_date: HIRE, next_hire_date: HIRE,
    previous_is_active: true, next_is_active: false, actor_id: '1', actor_username: 'owner', source: 'attendance_calendar', reason: 'moved away' });
  await refused(api.query('delete from employee_termination_audit_logs'), /permission denied/);
  // Nothing else can travel with the calendar's save.
  const other = await employee();
  for (const more of [{ name: 'X' }, { role: 'owner' }, { hire_date: '2026-08-20' }]) await refused(terminate(api, other.id, today, { more }), /INVALID_EMPLOYEE_UPDATES/);
  await refused(terminate(api, other.id, null, { active: true }), /INVALID_EMPLOYEE_UPDATES/);
  assert.deepEqual([await user(other.id), await history(other.id)], [EMPLOYED, []]);
});

test('correction, cancellation and rehire are told apart, and the ordinary profile save still works', async () => {
  const { id } = await employee(), manage = { source: 'employee_management' };
  await terminate(api, id, today);
  await terminate(api, id, day(today, -2), { seen: today, ...manage, reason: ' ' });
  await terminate(api, id, null, { seen: day(today, -2), ...manage, active: true });
  assert.deepEqual(await user(id), EMPLOYED);
  assert.equal((await update(api, id, { name: 'Kept working', work_start_time: '17:00' })).name, 'Kept working');
  await terminate(api, id, day(today, -2));
  // The same day or earlier is a cancellation in disguise.
  for (const date of [day(today, -2), day(today, -9)]) await refused(rehire(api, id, date), /REHIRE_DATE_NOT_AFTER_TERMINATION/);
  // The worked days of the same month are not paid yet, and nothing of the refused rehire stays.
  const kept = async () => [await rows('select * from users where id=$1', [id]), await history(id), await rows('select * from employee_level_program_versions where user_id=$1 order by id', [id]), await rows('select * from employee_level_audit_logs where user_id=$1 order by id', [id])], before = await kept();
  await refused(rehire(api, id, today), /REHIRE_PREVIOUS_PAYROLL_UNPAID/);
  assert.deepEqual(await kept(), before);
  assert.deepEqual((await history(id)).map((r) => [r.action, r.previous_termination_date, r.next_termination_date, r.source, r.reason, r.actor_id]), [
    ['terminated', null, today, 'attendance_calendar', 'moved away', '1'], ['termination_date_changed', today, day(today, -2), 'employee_management', null, '1'],
    ['termination_cancelled', day(today, -2), null, 'employee_management', 'moved away', '1'], ['terminated', null, day(today, -2), 'attendance_calendar', 'moved away', '1']]);
});

test('wrong or outdated values, open or later attendance and unauthorized callers are refused without a trace', async () => {
  const { id } = await employee(), staff = await employee();
  const unchanged = async () => assert.deepEqual([await user(id), await history(id)], [EMPLOYED, []]);
  await refused(terminate(api, id, day(today, 1)), /TERMINATION_DATE_IN_FUTURE/);
  await refused(terminate(api, id, day(HIRE, -1)), /TERMINATION_DATE_BEFORE_HIRE_DATE/);
  await refused(terminate(api, id, today, { active: true, source: 'employee_management' }), /TERMINATION_ACCOUNT_STILL_ACTIVE/);
  const stale = (promise) => assert.rejects(promise, (error) => error.code === 'PT409' && error.message === 'TERMINATION_STALE');
  for (const seen of [{ seen: day(today, -3), seenActive: true }, { hire: '2026-08-15' }, { seenActive: false }, { role: 'leader' }]) for (const source of ['attendance_calendar', 'employee_management']) await stale(terminate(api, id, today, { ...seen, source }));
  await refused(terminate(api, id, today, { actor: staff.id, name: staff.username }), /FORBIDDEN/);
  await refused(terminate(api, id, today, { actor: 1, name: staff.username }), /FORBIDDEN/);
  await unchanged();
  // The role or the access changed after the screen was read; an owner is never ended from the calendar.
  const changed = await employee();
  await db.query("update users set role='leader' where id=$1", [changed.id]); await stale(terminate(api, changed.id, today));
  await db.query("update users set role='staff', is_active=false where id=$1", [changed.id]); await stale(terminate(api, changed.id, today));
  await stale(terminate(api, changed.id, today, { seenActive: false })); // inactive without a last day: the management screen decides
  for (const role of ['owner', 'master']) { await db.query('update users set role=$2, is_active=true where id=$1', [changed.id, role]); await refused(terminate(api, changed.id, today, { role }), /TERMINATION_NOT_ALLOWED/); }
  assert.equal((await history(changed.id)).length, 0);
  await attend(db, id, day(today, -20), true);
  await refused(terminate(api, id, today), /TERMINATION_OPEN_ATTENDANCE/, day(today, -20));
  await db.query('update attendance_records set check_out_at=now() where user_id=$1', [id]);
  await attend(db, id, day(today, -1)); await leave(db, id, day(today, 5));
  await refused(terminate(api, id, day(today, -2)), /TERMINATION_ATTENDANCE_AFTER/, `${day(today, -1)}, ${day(today, 5)}`);
  // A refusal undoes the other fields of the same save too.
  await refused(terminate(api, id, day(today, -2), { source: 'employee_management', more: { name: 'Half saved', work_start_time: '12:00' } }), /TERMINATION_ATTENDANCE_AFTER/);
  assert.notEqual(await one(db, 'select name r from users where id=$1', [id]), 'Half saved');
  await unchanged();
});

test('no caller can forge, reuse or leave behind the permission to change the date', async () => {
  const { id } = await employee(), direct = (client, target = id) => client.query('update users set termination_date=$2, is_active=false where id=$1', [target, today]);
  const required = (promise) => refused(promise, /TERMINATION_CONTEXT_REQUIRED/);
  // Every other way in: a save without the context, an incomplete one, v10 and the table itself.
  await required(update(api, id, { termination_date: today, is_active: false }));
  for (const value of [{}, null, [], { ...context(), expectedRole: undefined }]) await required(update(api, id, { termination_date: today, is_active: false, termination_context: value }));
  await required(update(api, id, { termination_date: today, is_active: false }, { fn: V10 }));
  await required(direct(api));
  // A setting anybody can write means nothing, not even together with v10 or as a rehire.
  for (const source of ['rehire', 'attendance_calendar']) {
    await api.query("select set_config('baba.termination_context',$1,false)", [JSON.stringify({ userId: id, actorId: 1, actorUsername: 'owner', source, reason: 'forged' })]);
    await required(direct(api)); await required(update(api, id, { termination_date: today, is_active: false }, { fn: V10 }));
  }
  await refused(api.query("insert into employee_termination_private.pending_changes(user_id,source,actor_id,actor_username) values($1,'rehire',1,'owner')", [id]), /permission denied/);
  // A login like the API's own that never took, or left, an API role.
  await db.exec('create role fixture_authenticator login noinherit; grant service_role to fixture_authenticator; grant usage on schema public to fixture_authenticator; grant select, update on users to fixture_authenticator; alter role fixture_authenticator bypassrls');
  const outsider = await cluster.connect(null);
  await outsider.query('set session authorization fixture_authenticator');
  await required(direct(outsider)); await outsider.query('set role service_role'); await required(direct(outsider)); await outsider.query('reset role'); await required(direct(outsider));
  // A context whose save changes no date is not kept for what follows in the same transaction or connection.
  await api.query('begin');
  await update(api, id, { name: 'Only the name', termination_date: null, termination_context: context({ source: 'employee_management' }) });
  await required(direct(api)); await api.query('rollback');
  await update(api, id, { name: 'Only the name', termination_context: context({ source: 'employee_management' }) }); await required(direct(api));
  // One that was used is used up: the second change of the same transaction needs its own.
  await api.query('begin'); await terminate(api, id, today);
  await required(api.query('update users set termination_date=null, is_active=true where id=$1', [id])); await api.query('rollback');
  // It belongs to one employee, and a rehire's permission does not end or cancel another employment.
  const [other, left] = [await employee(), await employee()];
  await api.query('begin'); await terminate(api, other.id, today); await required(direct(api)); await api.query('rollback');
  await terminate(api, left.id, lastDay()); for (const month of monthsFrom(MONTH, lastMonth())) await settle(left.id, month);
  await api.query('begin'); await rehire(api, left.id, today); await required(direct(api, left.id)); await api.query('rollback');
  assert.deepEqual([await user(id), await history(id), await history(other.id), await actions(left.id)], [EMPLOYED, [], [], ['terminated']]);
  await reset();
  // Approved SQL of the database owner meets the same checks and is recorded as such.
  await attend(db, id, today);
  await refused(db.query('update users set termination_date=$2, is_active=false where id=$1', [id, day(today, -1)]), /TERMINATION_ATTENDANCE_AFTER/);
  await direct(db);
  const [row] = await history(id); assert.deepEqual([row.source, row.actor_id, row.actor_username], ['direct', null, 'baba_test']);
});

test('payroll: only a confirmed, started or completed month that would change is locked, also when the hire date moves', async () => {
  const month = `${today.slice(0, 7)}-01`, last = day(month, -1), lastMonth = `${last.slice(0, 7)}-01`, manage = { source: 'employee_management' };
  const confirmed = await employee(), other = await employee();
  await confirm(db, confirmed.id, lastMonth);
  await refused(terminate(api, confirmed.id, day(last, -1)), /TERMINATION_PAYROLL_LOCKED/, last.slice(0, 7));
  await terminate(api, confirmed.id, last); // the whole confirmed month stays employed
  await refused(terminate(api, confirmed.id, day(last, -1), { seen: last, ...manage }), /TERMINATION_PAYROLL_LOCKED/, last.slice(0, 7));
  await terminate(api, confirmed.id, null, { seen: last, active: true, ...manage });
  await terminate(api, other.id, day(last, -1)); // another employee's confirmation is no obstacle
  // A payment batch of August: started, then completed.
  const [paid, unpaid, moved] = [await employee(), await employee(), await employee()], people = [paid, unpaid, moved];
  await confirm(db, paid.id); await payNow(db, paid, people);
  assert.equal(await one(db, 'select status r from payroll_payment_batches'), 'paying');
  const payments = () => rows('select * from payroll_employee_payments order by id'), stored = await payments();
  const locked = async () => {
    for (const { id } of people) await refused(terminate(api, id, '2026-08-30'), /TERMINATION_PAYROLL_LOCKED/, '2026-08');
    // The last day alone would be free, but the new hire date changes August, in either direction and by any path.
    for (const hire_date of ['2026-08-20', '2026-08-10']) {
      await refused(terminate(api, moved.id, today, { ...manage, more: { hire_date } }), /TERMINATION_PAYROLL_LOCKED/, '2026-08');
      await refused(db.query('update users set hire_date=$2, termination_date=$3, is_active=false where id=$1', [moved.id, hire_date, today]), /TERMINATION_PAYROLL_LOCKED/, '2026-08');
    }
  };
  await locked();
  await db.query("update payroll_payment_batches set status='completed', completed_by=1, completed_at=now(), target_employee_count=1, paid_employee_count=1");
  await locked();
  await terminate(api, paid.id, '2026-08-31'); // August is paid to its last day either way
  assert.deepEqual([await user(moved.id), await history(moved.id)], [EMPLOYED, []]);
  assert.deepEqual(await payments(), stored);
});

test('rehire only after every month of the previous employment is really paid to this employee', async () => {
  await reset();
  const people = [await employee(), await employee(), await employee()], [x, y, z] = people, august = '2026-08';
  for (const { id } of people) await terminate(api, id, '2026-08-31');
  const unpaid = (id, detail = august) => refused(rehire(api, id, today), /REHIRE_PREVIOUS_PAYROLL_UNPAID/, detail);
  await unpaid(x.id); // no payment batch at all
  await confirm(db, x.id); await unpaid(x.id); // confirmed is not paid
  await one(db, "select payroll_revoke_accounting_v1($1,$2,'fixture',1) r", [MONTH, (await confirmations(x.id)).at(-1).id]);
  await unpaid(x.id); // and a revoked confirmation does not make it paid either
  // The real payment. While the batch is open the payment can be cancelled, so it does not count yet.
  await confirm(db, x.id); await payNow(db, x, [x, y]);
  const run = await one(db, 'select id r from payroll_payment_batches'), cancelPay = (id) => one(db, "select payroll_cancel_employee_payment_v3($1,$2,'fixture',1) r", [run, id]);
  await unpaid(x.id); await unpaid(y.id);
  await cancelPay(x.id); await unpaid(x.id);
  await confirm(db, x.id); await payNow(db, x, [x, y]); await confirm(db, y.id); await payNow(db, y, [x, y]);
  assert.equal(await one(db, 'select status r from payroll_payment_batches'), 'completed', 'the last payment completes the batch');
  await unpaid(z.id); // the batch is completed, but not with a payment of this employee
  const stored = await rows('select * from payroll_employee_payments order by id');
  const pays = await rows('select * from payroll_contract_versions where user_id=$1', [x.id]);
  await rehire(api, x.id, today);
  assert.deepEqual(await user(x.id), { hire_date: today, termination_date: null, is_active: true });
  assert.deepEqual((await history(x.id)).map((row) => [row.action, row.previous_termination_date, row.next_termination_date, row.previous_hire_date, row.next_hire_date, row.source, row.reason, row.actor_id]).at(-1),
    ['rehired', '2026-08-31', null, HIRE, today, 'rehire', 'back', '1']);
  assert.deepEqual([await rows('select * from payroll_employee_payments order by id'), await rows('select * from payroll_contract_versions where user_id=$1', [x.id])], [stored, pays]);
  await assert.rejects(cancelPay(x.id), /PAYROLL_BATCH_COMPLETED/);
  await refused(rehire(api, x.id, today), /REHIRE_NOT_ALLOWED/);
  // The new employment, ended in its own month, is unpaid again; the months between the two employments are not asked for.
  await terminate(api, x.id, today, { hire: today });
  await refused(rehire(api, x.id, day(today, 1)), /REHIRE_PREVIOUS_PAYROLL_UNPAID/, today.slice(0, 7));
});

test('rehire: every single month counts, and a moved hire date, a changed role or a settled new month does not help', async () => {
  await reset();
  const months = monthsFrom(MONTH, lastMonth()), names = months.map((month) => month.slice(0, 7)), manage = { source: 'employee_management' };
  const [every, moved, worked, role] = [await employee(), await employee(), await employee({ active: false }), await employee()];
  await terminate(api, every.id, lastDay());
  await refused(rehire(api, every.id, today), /REHIRE_PREVIOUS_PAYROLL_UNPAID/, names.slice(0, 6).join(', '));
  await settle(every.id, months[0], false); for (const month of months.slice(1)) await settle(every.id, month);
  await refused(rehire(api, every.id, today), /REHIRE_PREVIOUS_PAYROLL_UNPAID/, names[0]);
  await settle(every.id, months[0]);
  await refused(rehire(api, every.id, day(lastDay(), 0)), /REHIRE_DATE_NOT_AFTER_TERMINATION/);
  await rehire(api, every.id, today);
  assert.deepEqual(await actions(every.id), ['terminated', 'rehired']);
  await reset();
  // A new hire date alone is still accepted, but the contract and the work of the earlier months stay known.
  await attend(db, worked.id, '2026-08-20');
  for (const person of [moved, worked]) {
    await db.query('update users set hire_date=$2 where id=$1', [person.id, lastMonth()]);
    await terminate(api, person.id, lastDay(), { hire: lastMonth() }); await settle(person.id, lastMonth());
  }
  await refused(rehire(api, moved.id, today), /REHIRE_PREVIOUS_PAYROLL_UNPAID/, names.slice(0, -1).join(', '));
  await refused(rehire(api, worked.id, today), /REHIRE_PREVIOUS_PAYROLL_UNPAID/, '2026-08');
  await reset();
  await terminate(api, role.id, lastDay());
  for (const sql of ["role='owner'", "role='staff', payroll_eligible_override=false"]) { await db.query(`update users set ${sql} where id=$1`, [role.id]); await refused(rehire(api, role.id, today), /REHIRE_PREVIOUS_PAYROLL_UNPAID/); }
  // Payroll never paid this account and it has no contract: there is nothing to wait for.
  const never = await employee({ active: false });
  await db.query('update users set payroll_eligible_override=false where id=$1', [never.id]);
  await terminate(api, never.id, lastDay()); await rehire(api, never.id, today);
  // The new employment does not begin in a month that is already settled.
  const early = await employee();
  await terminate(api, early.id, day(lastDay(), -5), manage); for (const month of months) await settle(early.id, month);
  await refused(rehire(api, early.id, lastDay()), /TERMINATION_PAYROLL_LOCKED/, lastDay().slice(0, 7));
  await rehire(api, early.id, today);
  await reset();
});

test('rehire: only the months from August 2026 on are asked for, and that limit holds for nothing else', async () => {
  await reset();
  const joined = async (hire, last, options) => { const person = await employee(options); await db.query('update users set hire_date=$2 where id=$1', [person.id, hire]); await attend(db, person.id, last); await terminate(api, person.id, last, { hire }); return person.id; };
  const unpaid = (id, detail) => refused(rehire(api, id, today), /REHIRE_PREVIOUS_PAYROLL_UNPAID/, detail);
  const months = monthsFrom(MONTH, lastMonth()), names = months.map((month) => month.slice(0, 7)).slice(0, 6).join(', ');
  // Employed before August only, by date, work and contract: rehired without any record of a payment.
  const past = await joined('2026-03-16', '2026-07-31', { active: false }); await rehire(api, past, today);
  assert.deepEqual([await user(past), await actions(past)], [{ hire_date: today, termination_date: null, is_active: true }, ['terminated', 'rehired']]);
  // One day into August is August.
  const edge = await joined('2026-03-16', '2026-08-01', { active: false }); await unpaid(edge, '2026-08');
  // Employed across the limit: every month from August on, and none before it.
  const across = await joined('2025-08-13', lastDay()); await unpaid(across, names);
  for (const month of months.slice(1)) await settle(across, month);
  await unpaid(across, '2026-08'); await settle(across, MONTH, false); await unpaid(across, '2026-08'); // completed without this employee
  await settle(across, MONTH);
  await db.query("update payroll_payment_batches set status='paying', completed_by=null, completed_at=null, target_employee_count=2 where payroll_month=$1", [MONTH]);
  await unpaid(across, '2026-08'); // paid, but the batch is still open
  await db.query("update payroll_payment_batches set status='completed', completed_by=1, completed_at=now(), target_employee_count=1 where payroll_month=$1", [MONTH]);
  const stored = await rows('select * from payroll_employee_payments order by id');
  await rehire(api, across, today);
  assert.deepEqual([await actions(across), await rows('select * from payroll_employee_payments order by id')], [['terminated', 'rehired'], stored]);
  await settle(edge, MONTH); await rehire(api, edge, today);
  // A settled earlier month still locks its employed days, and a rehire still may not begin in it.
  await reset(); await settle(past, '2026-07-01');
  const july = await employee({ active: false }); await db.query("update users set hire_date='2026-03-16' where id=$1", [july.id]);
  await refused(terminate(api, july.id, '2026-07-30', { hire: '2026-03-16' }), /TERMINATION_PAYROLL_LOCKED/, '2026-07');
  await reset(); await terminate(api, july.id, '2026-06-30', { hire: '2026-03-16' }); await settle(past, '2026-07-01');
  await refused(rehire(api, july.id, '2026-07-10'), /TERMINATION_PAYROLL_LOCKED/, '2026-07');
  await reset();
});

test('a cancellation, a correction or a new hire date cannot replace the rehire', async () => {
  const manage = { source: 'employee_management' }, last = day(today, -3), back = day(today, -1);
  const required = (promise) => refused(promise, /REHIRE_REQUIRED/), hire = (client, id, date) => update(client, id, { hire_date: date });
  const undo = (id, seen, more) => terminate(api, id, null, { seen, active: true, ...manage, more });
  // Cancelled together with a new hire date, or the new hire date afterwards, also in steps.
  const one1 = await employee(); await terminate(api, one1.id, last);
  await required(undo(one1.id, last, { hire_date: back }));
  await undo(one1.id, last); assert.deepEqual(await user(one1.id), EMPLOYED);
  await required(hire(api, one1.id, back)); await required(db.query('update users set hire_date=$2 where id=$1', [one1.id, back]));
  await db.query('update users set hire_date=null where id=$1', [one1.id]); await required(db.query('update users set hire_date=$2 where id=$1', [one1.id, back]));
  await db.query('update users set hire_date=$2 where id=$1', [one1.id, HIRE]);
  // The last day corrected to a later one first, with or without the hire date.
  const two = await employee(); await terminate(api, two.id, last);
  await required(terminate(api, two.id, today, { seen: last, ...manage, more: { hire_date: back } }));
  await terminate(api, two.id, today, { seen: last, ...manage }); await undo(two.id, today); await required(hire(api, two.id, back));
  assert.deepEqual([await user(two.id), await actions(two.id)], [EMPLOYED, ['terminated', 'termination_date_changed', 'termination_cancelled']]);
  // What is not a rehire stays possible: corrections of a hire date, and a profile save after a cancellation.
  await hire(api, two.id, '2026-08-20'); await hire(api, two.id, HIRE);
  assert.equal((await update(api, two.id, { name: 'Kept', work_start_time: '17:00' })).name, 'Kept');
  const three = await employee(); await db.query('update users set hire_date=$2 where id=$1', [three.id, back]); assert.equal((await user(three.id)).hire_date, back);
});

test('a termination after a confirmed or paid month keeps every stored value; a payment prepared before it is refused', async () => {
  // August open again for this test: the batch of the earlier test is removed with its rows.
  await reset();
  const people = [await employee(), await employee(), await employee()], [now, monthEnd, already] = people;
  // One of them is past the first month, so that no calendar-day evidence is compared.
  await db.query('delete from payroll_first_month_policies where user_id=$1', [now.id]);
  const stored = (id) => confirmations(id);
  for (const { id } of people) await confirm(db, id);
  const kept = [await stored(now.id), await stored(monthEnd.id)], oldState = await states(now.id), prepared = await snapshotOf(now.id);
  // Last month confirmed and unpaid, then a termination today; and one on the last day of the confirmed month.
  await terminate(api, now.id, today); await terminate(api, monthEnd.id, '2026-08-31');
  assert.deepEqual([await stored(now.id), await stored(monthEnd.id)], kept, 'the confirmations stay as they were');
  assert.notEqual(await states(now.id), oldState, 'the employee row is part of the compared state');
  await refused(payNow(db, now, people, prepared), /PAYROLL_ACCOUNTING_SOURCE_CHANGED/);
  assert.equal((await rows('select * from payroll_employee_payments where payment_status=$1', ['paid'])).length, 0);
  // Read again, the same confirmation is paid with the same amount and hash: the database asks for no new confirmation.
  for (const person of [now, monthEnd]) await payNow(db, person, people);
  const paid = async () => rows("select user_id, calculated_net_amount, actual_paid_amount, calculation_hash, calculation_snapshot from payroll_employee_payments where payment_status='paid' order by user_id");
  const before = await paid();
  assert.deepEqual(before.map((row) => [Number(row.user_id), Number(row.actual_paid_amount), row.calculation_hash]), [[now.id, AMOUNT, 'fixture-hash'], [monthEnd.id, AMOUNT, 'fixture-hash']]);
  // The month is in payment: somebody who is not paid yet can still leave today and is still paid for it.
  assert.equal(await one(db, 'select status r from payroll_payment_batches'), 'paying');
  await terminate(api, already.id, today);
  await payNow(db, already, people);
  // And corrections of somebody already paid change nothing that was paid.
  await terminate(api, now.id, day(today, -1), { seen: today, source: 'employee_management' });
  assert.deepEqual((await paid()).filter((row) => Number(row.user_id) !== already.id), before);
});

test('confirmation or payment at the same moment as a termination', async () => {
  await reset();
  const people = await Promise.all([employee(), employee(), employee(), employee()]), [p, q, r, s] = people;
  // The confirmation is first: the termination waits for the employee row, then finds the confirmed month.
  let args = await confirmArgs(p.id);
  let second = await race((client) => asOwner(client, () => confirmWith(client, args)), (client) => terminate(client, p.id, '2026-08-30'));
  assert.match(second.error?.message, /TERMINATION_PAYROLL_LOCKED/);
  // The termination is first: the waiting confirmation was calculated from the old employment and stores nothing.
  args = await confirmArgs(q.id);
  second = await race((client) => terminate(client, q.id, '2026-08-30'), (client) => asOwner(client, () => confirmWith(client, args)));
  assert.match(second.error?.message, /PAYROLL_ACCOUNTING_SOURCE_CHANGED/);
  assert.equal((await confirmations(q.id)).length, 0);
  // A payroll that only holds the month so far is not waited for.
  await a.query('begin'); await a.query('select pg_advisory_xact_lock(82118, 202608)');
  await refused(terminate(b, s.id, '2026-08-30'), /TERMINATION_BUSY/); await a.query('rollback');
  // Payment first, termination today second: both are stored. Termination first: the prepared payment is refused.
  const roster3 = [p, r, s];
  await confirm(db, r.id); await confirm(db, s.id);
  const [paidR, paidS] = [await snapshotOf(r.id), await snapshotOf(s.id)];
  second = await race((client) => asOwner(client, () => payNow(client, r, roster3, paidR)), (client) => terminate(client, r.id, today));
  assert.equal(second.error, undefined); assert.equal((await user(r.id)).termination_date, today);
  second = await race((client) => terminate(client, s.id, today), (client) => asOwner(client, () => payNow(client, s, roster3, paidS)));
  assert.match(second.error?.message, /PAYROLL_ACCOUNTING_SOURCE_CHANGED/);
  assert.deepEqual((await rows("select user_id from payroll_employee_payments where payment_status='paid'")).map((row) => Number(row.user_id)), [r.id]);
  for (const [{ id }, count] of [[p, 0], [q, 1], [r, 1], [s, 1]]) assert.equal((await history(id)).length, count);
  assert.deepEqual((await rows("select actual_paid_amount::int amount, calculation_hash from payroll_employee_payments where payment_status='paid'")), [{ amount: AMOUNT, calculation_hash: 'fixture-hash' }]);
});

test('an earlier month is never confirmed from the values before a termination that is being saved', async () => {
  await reset();
  // Today, the last day of the confirmed month, and the calendar-day first month: none changes a day of that month.
  for (const [month, last] of [[lastMonth(), today], [lastMonth(), lastDay()], [MONTH, today]]) {
    const [first, second] = [await employee(), await employee()];
    let args = await confirmArgs(first.id, month);
    let result = await race((client) => asOwner(client, () => confirmWith(client, args)), (client) => terminate(client, first.id, last));
    assert.equal(result.error, undefined);
    const [kept] = await confirmations(first.id); assert.deepEqual([kept.payroll_month, kept.ended_at, (await user(first.id)).termination_date], [month, null, last]);
    args = await confirmArgs(second.id, month);
    result = await race((client) => terminate(client, second.id, last), (client) => asOwner(client, () => confirmWith(client, args)));
    assert.match(result.error?.message ?? 'confirmed with outdated values', /PAYROLL_ACCOUNTING_SOURCE_CHANGED/);
    assert.deepEqual([(await confirmations(second.id)).length, await actions(second.id)], [0, ['terminated']]);
    await confirm(db, second.id, month); assert.equal((await confirmations(second.id)).length, 1); // read again
  }
  // Another payroll job in an earlier open month: a short refusal. A completed month is not touched and not waited for.
  const other = await employee(), key = Number(lastMonth().slice(0, 7).replace('-', ''));
  await a.query('begin'); await a.query('select pg_advisory_xact_lock(82118, $1)', [key]);
  await refused(terminate(b, other.id, today), /TERMINATION_BUSY/);
  await reset(); await settle(other.id, lastMonth());
  await terminate(b, other.id, today); await a.query('rollback'); await reset();
});

test('two administrators, a repeated save and a lost answer change the date once', async () => {
  const { id } = await employee();
  for (const date of [today, day(today, -1)]) {
    const target = await employee();
    const second = await race((client) => terminate(client, target.id, today), (client) => terminate(client, target.id, date));
    assert.equal(second.error?.message, 'TERMINATION_STALE');
    assert.deepEqual([(await user(target.id)).termination_date, (await history(target.id)).length], [today, 1]);
  }
  await terminate(api, id, today);
  await assert.rejects(terminate(api, id, today), /TERMINATION_STALE/);
  // A profile save that was read before the termination does not send the date, so it cannot undo it.
  await update(api, id, { name: 'Later' });
  assert.deepEqual([(await user(id)).termination_date, (await history(id)).length], [today, 1]);
  // Several employees at once do not wait for each other's rows.
  const staff = await Promise.all([employee(), employee(), employee()]);
  for (const person of staff) await terminate(api, person.id, today);
  for (const person of staff) assert.deepEqual(await actions(person.id), ['terminated']);
});

test('attendance written at the same moment: whichever is first decides', async () => {
  const [early, late, planned, blocked, checkIn] = await Promise.all([employee(), employee(), employee(), employee(), employee()]);
  assert.match((await race((client) => attend(client, early.id, today), (client) => terminate(client, early.id, day(today, -1)))).error?.message, /TERMINATION_ATTENDANCE_AFTER/);
  assert.match((await race((client) => leave(client, planned.id, day(today, 40)), (client) => terminate(client, planned.id, today))).error?.message, /TERMINATION_ATTENDANCE_AFTER/);
  assert.match((await race((client) => terminate(client, late.id, day(today, -1)), (client) => attend(client, late.id, today))).error?.message, /ATTENDANCE_AFTER_TERMINATION/);
  assert.match((await race((client) => terminate(client, blocked.id, today), (client) => leave(client, blocked.id, day(today, 40)))).error?.message, /ATTENDANCE_AFTER_TERMINATION/);
  // A check-in on the last day: first it refuses the termination, second it would never be checked out.
  assert.match((await race((client) => terminate(client, checkIn.id, today), (client) => attend(client, checkIn.id, today, true))).error?.message, /ATTENDANCE_OPEN_AFTER_TERMINATION/);
  await attend(api, late.id, day(today, -1)); // a complete missing record of an employed day can still be added
  await refused(api.query('update attendance_records set work_date=$2 where user_id=$1', [late.id, today]), /ATTENDANCE_AFTER_TERMINATION/);
  assert.equal(Number(await one(db, 'select count(*) r from attendance_records r join users u on u.id=r.user_id where r.work_date>u.termination_date')), 0);
});

test('after the last day no record becomes one without a check-out, and ordinary corrections stay possible', async () => {
  const [left, first, second, third] = [await employee(), await employee(), await employee(), await employee()], open = /ATTENDANCE_OPEN_AFTER_TERMINATION/;
  const set = (client, id, date, sql) => client.query(`update attendance_records set ${sql} where user_id=$1 and work_date=$2`, [id, date]);
  const cancelOut = (client, id, date) => one(client, "select attendance_admin_cancel_record_v1('cancel_check_out',$1,$2,1,'fixture') r", [id, date]);
  const dates = [today, day(today, -1), day(today, -2), day(today, -4)];
  await attend(db, left.id, dates[0]); await leave(db, left.id, dates[1]); await db.query("insert into attendance_records(user_id,work_date,status) values($1,$2,'blank')", [left.id, dates[2]]);
  await terminate(api, left.id, today);
  const stored = () => rows('select * from attendance_records where user_id=$1 order by work_date', [left.id]), before = await stored();
  await refused(set(api, left.id, dates[0], 'check_out_at=null'), open);
  await refused(cancelOut(api, left.id, dates[0]), open);
  for (const date of [dates[1], dates[2]]) await refused(set(api, left.id, date, "status='working', check_in_at=now()"), open);
  assert.deepEqual(await stored(), before); assert.equal(Number(await one(db, 'select count(*) r from attendance_record_audit_logs')), 0);
  // Times, a complete record on a blank day, a memo on the leave and a missing day are corrections as before.
  await set(api, left.id, dates[0], "check_in_at=check_in_at+interval '1 hour', check_out_at=check_out_at-interval '1 hour', note='fixed'");
  await set(api, left.id, dates[1], "note='kept leave'"); await set(api, left.id, dates[2], "status='done', check_in_at=work_date+time '10:00', check_out_at=work_date+time '18:00'");
  await attend(api, left.id, dates[3]);
  // An old open record of somebody who left can be corrected in steps until it is complete.
  await db.exec('set session_replication_role=replica'); await attend(db, left.id, day(today, -6), true); await db.exec('set session_replication_role=origin');
  await set(api, left.id, day(today, -6), "check_in_at=check_in_at+interval '5 minutes', note='step'"); await set(api, left.id, day(today, -6), "check_out_at=work_date+time '18:00'");
  assert.equal(Number(await one(db, 'select count(*) r from attendance_records where user_id=$1 and check_in_at is not null and check_out_at is null', [left.id])), 0);
  // Still employed: a check-out can be cancelled as before.
  await attend(db, first.id, today); assert.equal((await cancelOut(api, first.id, today)).status, 'ok'); await set(api, first.id, today, 'check_out_at=now()');
  // At the same moment, in both orders and through both ways.
  for (const [person, clear] of [[first, (client, id) => set(client, id, today, 'check_out_at=null')], [second, (client, id) => cancelOut(client, id, today)]]) {
    if (person === second) await attend(db, person.id, today);
    assert.match((await race((client) => clear(client, person.id), (client) => terminate(client, person.id, today))).error?.message ?? '', /TERMINATION_OPEN_ATTENDANCE/);
    await set(api, person.id, today, 'check_out_at=now()');
    assert.match((await race((client) => terminate(client, person.id, today), (client) => clear(client, person.id))).error?.message ?? '', open);
  }
  await leave(db, third.id, today);
  assert.match((await race((client) => terminate(client, third.id, today), (client) => set(client, third.id, today, "status='working', check_in_at=now()"))).error?.message ?? '', open);
});

test('all writers at once: no deadlock, only the expected refusals, no lost or later record, no doubled history', async () => {
  const month = `${day(today.slice(0, 7) + '-01', -1).slice(0, 7)}-01`, seen = new Set();
  const expected = {
    terminate: ['TERMINATION_STALE', 'TERMINATION_BUSY', 'TERMINATION_ATTENDANCE_AFTER', 'TERMINATION_OPEN_ATTENDANCE'], reopen: ['ATTENDANCE_OPEN_AFTER_TERMINATION'],
    attend: ['ATTENDANCE_AFTER_TERMINATION'], confirm: ['PAYROLL_ACCOUNTING_SOURCE_CHANGED'], profile: [],
  };
  let ended = 0;
  for (let round = 0; round < 8; round++) {
    const staff = await Promise.all([employee(), employee(), employee()]);
    const jobs = staff.flatMap(({ id }) => [['terminate', (c) => terminate(c, id, day(today, -1))], ['terminate', (c) => terminate(c, id, today)], ['attend', (c) => attend(c, id, today)], ['attend', (c) => attend(c, id, day(today, -1))],
      ['attend', (c) => attend(c, id, day(today, -3))], ['profile', (c) => update(c, id, { name: 'Storm' })], ['reopen', (c) => c.query('update attendance_records set check_out_at=null where user_id=$1 and work_date=$2', [id, day(today, -3)])], ['confirm', (c) => asOwner(c, () => confirm(c, id, month))]]).map((job) => ({ job, order: Math.random() })).sort((x, y) => x.order - y.order).map(({ job }) => job);
    await Promise.all(storm.map(async (client) => {
      while (jobs.length) {
        const [kind, job] = jobs.pop();
        await job(client).catch((error) => { assert.ok(expected[kind].includes(error.message), `${kind}: ${error.message}`); seen.add(error.message); });
      }
    }));
    for (const { id } of staff) {
      const { termination_date: date } = await user(id);
      assert.equal((await history(id)).length, date ? 1 : 0); ended += date ? 1 : 0;
      assert.equal(Number(await one(db, 'select count(*) r from attendance_records r join users u on u.id=r.user_id where u.id=$1 and (r.work_date>u.termination_date or u.termination_date is not null and r.check_in_at is not null and r.check_out_at is null)', [id])), 0);
    }
  }
  assert.ok(ended > 0 && seen.has('TERMINATION_STALE'), 'the writers really met');
});
