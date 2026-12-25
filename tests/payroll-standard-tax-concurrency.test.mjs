// BABA-NOTIFICATION-11-B3-A-FIX: the first-profile RPC against the real writers it can meet (contract, accounting
// confirmation, payment, insurance, rehire, profile update, manual profile) on a throwaway local PostgreSQL.
// Every race is a real lock wait between two connections, in both orders. Synthetic staff; never a production DB.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import test, { after, afterEach, before } from 'node:test';
import pg from 'pg';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { definition, evidence, install, newEmployee, pay, read, roster, MONTH } from './helpers/payroll-batch-safety-fixture.mjs';

pg.types.setTypeParser(1082, (value) => value);
const FIRST_PROFILE = read('supabase/migrations/' + readdirSync('supabase/migrations').find((name) => name.endsWith('_payroll_standard_tax_first_profile.sql')));
// md5 of the production function bodies without CR (read-only query, 2026-12-26). The two tax functions were
// applied with other line breaks than the file, so they are compared without any whitespace.
const NO_SPACES = ['payroll_create_tax_setting_version_v1', 'payroll_lock_paid_tax_setting_v1'];
const PRODUCTION = {
  accounting_payment_guard: 'd721907a7f40f164a25a4d271e7adaa1', employee_rehire_with_level_policy_v4: 'ca920c723e5201a48b65af710ac7f338',
  employee_update_profile_and_level_v10: 'fc34b5773fc6bd07e32eb5043dafa4dc', employee_update_profile_and_level_v11: '28cb58d0779134be44be0477b50c52de',
  payroll_assert_actor_v2: 'badd88bcc68097fc39b5a57f0ed55172', payroll_confirm_accounting_v1: '4041f1b12ee0f95a9022ecd9f5fbb2a4',
  payroll_correct_latest_unused_contract_core_v2: 'e1a419328ed5db850981c93b46088338', payroll_correct_latest_unused_contract_v4: '620ff7ef4387c2f1ee2c425dac1d3825',
  payroll_create_contract_version_v2: 'd350c9b4fb4ff5cb6880c703ace0df27', payroll_create_contract_version_v6: 'e1bb3c60e0169aa0242792ed96f14d19',
  payroll_create_insurance_setting_version_v1: '7ff722da96797a2482729751c3b02db2', payroll_create_tax_setting_version_v1: 'b3c83d034d13d7171f6e19f160481717',
  payroll_link_first_month_contract_v1: '5ce20d0109584eacc1cd4c97ea2ef428', payroll_lock_months_v1: 'ba1ac1bdb352c09d708b659be67ab921',
  payroll_lock_paid_tax_setting_v1: '7994cd1b625c506a003712e0de72d3b8', payroll_pay_employee_v3: '72b940839cd93e6de272d04e9c25ef74',
  payroll_revoke_accounting_v1: 'f450937547ede4f41052c5187bd9ecf7',
};
const SOURCES = read('tests/payroll-accounting-confirmation-db.test.mjs').split('const sources = `')[1].split('`;')[0];

let cluster, db, a, b, storm, counter = 0;
before(async () => {
  cluster = await startPushCluster('standard-tax-race', { bare: true });
  db = { query: (sql, params) => cluster.admin.query(sql, params), exec: (sql) => cluster.admin.query(sql) };
  await db.exec('create role postgres superuser');
  await install(db);
  const split = read('supabase/migrations/20261116163616_payroll_2026_10_special_settlement.sql');
  await db.exec(split.slice(split.indexOf('create table public.payroll_employee_payment_allocations'), split.indexOf('create table public.payroll_special_settlement_requests')));
  for (const name of ['payroll_refresh_payment_tax_totals_v1', 'ledger_project_payroll_payment_group_v1', 'payroll_cancel_employee_payment_v3']) await db.exec(definition('20261116163616_payroll_2026_10_special_settlement.sql', name));
  await db.exec(read('supabase/migrations/20261217155405_payroll_bulk_payment.sql'));
  await db.exec(SOURCES);
  await db.exec(read('supabase/migrations/20261222144500_payroll_accounting_confirmation.sql'));
  await db.exec(definition('20260909231222_fix_contract_correction_payment_snapshot.sql', 'payroll_correct_latest_unused_contract_core_v2'));
  await db.exec(definition('202608070003_fix_fixed_monthly_contract_delegate.sql', 'payroll_correct_latest_unused_contract_v4'));
  await db.exec(definition('20261110133028_employee_level_safe_next_month_v11.sql', 'employee_update_profile_and_level_v11'));
  const insurance = read('supabase/migrations/202607310001_add_payroll_insurance_v5.sql');
  await db.exec(insurance.match(/create table public\.payroll_insurance_setting_versions \([\s\S]*?\n\);/)[0]);
  await db.exec(definition('202607310001_add_payroll_insurance_v5.sql', 'payroll_create_insurance_setting_version_v1'));
  // The tax migration up to the payment columns, which the payment fixture already has.
  const tax = read('supabase/migrations/20260908115312_add_payroll_tax_versions.sql');
  await db.exec(tax.slice(tax.indexOf('begin;') + 6, tax.indexOf('alter table public.payroll_payment_batches')));
  // as 202608020001 leaves it: corrections are audited too
  await db.exec("alter table public.payroll_contract_audit_logs drop constraint payroll_contract_audit_logs_action_check, add constraint payroll_contract_audit_logs_action_check check (action in ('created','corrected'))");
  await db.exec(FIRST_PROFILE);
  [a, b, ...storm] = await Promise.all(Array.from({ length: 8 }, () => cluster.connect(null)));
  for (const client of [a, b, ...storm]) await client.query("set statement_timeout='15s'; set deadlock_timeout='100ms'");
}, { timeout: 60000 });
after(async () => { await cluster?.stop(); });
afterEach(async () => {
  for (const client of [a, b]) await client.query('rollback');
  await db.query('select pg_stat_force_next_flush()'); await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(Number((await db.query('select deadlocks from pg_stat_database where datname=current_database()')).rows[0].deadlocks), 0, 'no deadlock');
});

const one = async (client, sql, params) => (await client.query(sql, params)).rows[0].r;
const auto = (client, id, actor = 1, name = 'Auto') => one(client, 'select payroll_create_standard_tax_setting_v1($1,true,true,true,false,0,$2,$3) r', [id, name, actor]);
const manual = (client, id) => one(client, "select payroll_create_tax_setting_version_v1($1,'2026-08-01','resident_progressive',2,'company_bears','Manual','none',0,1,'manual') r", [id]);
const profiles = async (id) => (await db.query('select * from payroll_tax_setting_versions where user_id=$1 order by revision', [id])).rows;
const employee = (options) => newEmployee(db, `race-${++counter}`, options);
const contract = (client, id, from = '2026-10-01') => one(client, "select payroll_create_contract_version_v6($1,'monthly',9000000,0,26,$2,1,'raise') r", [id, from]);
const insure = (client, id) => one(client, "select payroll_create_insurance_setting_version_v1($1,true,5000000,'2026-08-01',1,'x') r", [id]);
const update = async (client, id, updates) => {
  const version = (await db.query('select id,revision from employee_level_program_versions where user_id=$1 and effective_from<=now() and effective_to is null order by revision desc limit 1', [id])).rows[0];
  return one(client, "select employee_update_profile_and_level_v11($1,$2,false,null,'hire_month',null,false,null,1,'owner',$3,$4) r", [id, JSON.stringify(updates), version?.id ?? null, version?.revision ?? null]);
};
// Only the locks of an extra-work decision, in its order; the decision itself has its own tests.
const decisionLocks = (client, id) => client.query(`do $$ begin perform pg_advisory_xact_lock(${id}); perform 1 from users where id=${id} for share;
  perform pg_advisory_xact_lock(-${id}); perform pg_advisory_xact_lock(82119,${id}); end $$`);
const amounts = { employeeInsuranceAmount: 0, employerInsuranceAmount: 0, employeePitAmount: 0, companyPitAmount: 0, netAmount: 4129032 };
const hash = 'a'.repeat(64);
const states = async (id) => (await one(db, 'select payroll_source_states_v1($1,$2) r', [MONTH, [id]]))[id];
const confirm = async (client, id) => one(client, 'select payroll_confirm_accounting_v1($1,$2,$3,$4,$5,1) r', [randomUUID(), hash, MONTH, JSON.stringify({ directorInsuranceAmount: 0 }),
  JSON.stringify([{ userId: id, basis: 'exception', approvalReference: 'fixture', appSourceHash: hash, sourceState: await states(id), app: { preInsurancePayoutAmount: 4129032, advanceAmount: 0 }, ...amounts }])]);
const confirmation = async (id) => (await db.query('select id from payroll_accounting_confirmations where user_id=$1 and ended_at is null', [id])).rows[0]?.id;

/** first runs in an open transaction on A; second must be seen waiting for A before A ends. */
async function race(first, second, { end = 'commit' } = {}) {
  await a.query('begin'); const held = await first(a);
  const [pidA, pidB] = await Promise.all([a, b].map((client) => one(client, 'select pg_backend_pid() r')));
  const pending = second(b).then((value) => ({ value }), (error) => ({ error }));
  let blocked = false;
  for (let i = 0; i < 300 && !blocked; i++) {
    blocked = (await one(db, 'select pg_blocking_pids($1) r', [pidB])).includes(pidA);
    if (!blocked) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await a.query(end);
  const result = await pending;
  assert.ok(blocked, 'the second call waits for the first');
  return { held, ...result };
}

test('the raced functions are the production ones', async () => {
  const bodies = Object.fromEntries((await db.query('select proname, prosrc from pg_proc where proname = any($1)', [Object.keys(PRODUCTION)])).rows
    .map((row) => [row.proname, createHash('md5').update(row.prosrc.replace(NO_SPACES.includes(row.proname) ? /[ \r\n\t]/g : /\r/g, '')).digest('hex')]));
  assert.deepEqual(bodies, PRODUCTION);
});

test('actor: a deactivation or role change that commits first refuses the call; one that comes later waits', async () => {
  for (const [name, updates] of [['off', { is_active: false }], ['demoted', { role: 'staff' }]]) for (const actorFirst of [true, false]) {
    const actor = (await db.query("insert into users(username,password,name,role,hire_date) values($1,'fixture',$1,'owner','2025-01-01') returning id", [`actor-${name}-${actorFirst}`])).rows[0].id;
    const { id } = await employee();
    const change = (client) => client.query(updates.role ? "update users set role='staff' where id=$1" : 'update users set is_active=false where id=$1', [actor]);
    const result = actorFirst ? await race(change, (client) => auto(client, id, actor)) : await race((client) => auto(client, id, actor), change);
    if (actorFirst) { assert.equal(result.error?.code, '42501'); assert.equal((await profiles(id)).length, 0); }
    else { assert.equal(result.held.status, 'created'); assert.equal((await profiles(id)).length, 1); }
    assert.equal((await auto(db, (await employee()).id, actor).catch((error) => error)).code, '42501');
  }
});

test('employee: termination and rehire that commit first are seen; the profile history stays when they come later', async () => {
  const leave = { is_active: false, termination_date: '2026-12-25' };
  const leaving = await employee();
  assert.equal((await race((client) => update(client, leaving.id, leave), (client) => auto(client, leaving.id))).value.status, 'manual_required');
  assert.equal((await profiles(leaving.id)).length, 0);
  const later = await employee();
  assert.equal((await race((client) => auto(client, later.id), (client) => update(client, later.id, leave))).error, undefined);
  assert.equal((await profiles(later.id)).length, 1);
  // rehired within the contract month: dates alone could not tell, the rehire record does
  const back = await employee(); await update(db, back.id, leave);
  const rehire = (client) => one(client, "select employee_rehire_with_level_policy_v4($1,'2026-12-26',false,'back',1,'owner',null,null) r", [back.id]);
  assert.equal((await race(rehire, (client) => auto(client, back.id))).value.status, 'manual_required');
  assert.equal((await profiles(back.id)).length, 0);
});

test('contract: a new version, a correction or the very first contract in flight is waited for and read again', async () => {
  const changed = await employee();
  const first = await race((client) => contract(client, changed.id), (client) => auto(client, changed.id));
  assert.deepEqual([first.held.status, first.value.status, (await profiles(changed.id)).length], ['created', 'manual_required', 0]);
  const later = await employee();
  const second = await race((client) => auto(client, later.id), (client) => contract(client, later.id));
  assert.deepEqual([second.held.status, second.value.status, (await profiles(later.id)).length], ['created', 'created', 1]);
  // a correction keeps the start date, so the profile is still right
  const corrected = await employee();
  const row = (await db.query('select c.id, c.revision, c.effective_from, (select max(id) from payroll_contract_audit_logs where contract_version_id=c.id) audit from payroll_contract_versions c where user_id=$1', [corrected.id])).rows[0];
  const third = await race((client) => one(client, "select payroll_correct_latest_unused_contract_v4($1,$2,$3,$4,$5,'monthly',8500000,0,26,$5,1,null,'typo') r", [row.id, corrected.id, row.revision, row.audit, row.effective_from]), (client) => auto(client, corrected.id));
  assert.deepEqual([third.held.status, third.value.status, third.value.setting.effective_month], ['corrected', 'created', '2026-08-01']);
  // first contract not visible yet: its month was not locked, so nothing is saved until the next try
  const fresh = await employee({ active: false });
  assert.equal((await auto(db, fresh.id)).status, 'contract_required');
  const fourth = await race((client) => one(client, "select payroll_link_first_month_contract_v1($1,8000000,0,26,'2026-08-01',1) r", [fresh.id]), (client) => auto(client, fresh.id));
  assert.deepEqual([fourth.value.status, (await profiles(fresh.id)).length, (await auto(db, fresh.id)).status], ['contract_changed', 0, 'created']);
});

test('insurance: an enrollment that commits first contradicts "not enrolled"', async () => {
  const enrolled = await employee(), later = await employee();
  assert.equal((await race((client) => insure(client, enrolled.id), (client) => auto(client, enrolled.id))).value.status, 'insurance_mismatch');
  assert.equal((await race((client) => auto(client, later.id), (client) => insure(client, later.id))).held.status, 'created');
  assert.equal((await profiles(enrolled.id)).length, 0);
});

test('all writers at once: no deadlock, no second automatic version, no lost manual version', async () => {
  let automatic = 0, confirmed = 0;
  for (let round = 0; round < 6; round++) {
    const staff = [await employee(), await employee(), await employee()];
    const jobs = staff.flatMap(({ id }) => [(c) => auto(c, id), (c) => auto(c, id), (c) => manual(c, id), (c) => contract(c, id), (c) => insure(c, id), (c) => confirm(c, id), (c) => update(c, id, { is_active: true }), (c) => decisionLocks(c, id)]
      .map((job) => ({ job, order: Math.random() }))).sort((x, y) => x.order - y.order).map(({ job }) => job);
    const errors = [];
    await Promise.all(storm.map(async (client) => { while (jobs.length) await jobs.pop()(client).catch((error) => errors.push(error)); }));
    // confirm() may meet a source changed in between; nothing else may fail
    assert.deepEqual(errors.filter((error) => !/PAYROLL_ACCOUNTING_SOURCE_CHANGED/.test(error.message)).map((error) => error.message), []);
    for (const { id } of staff) {
      const names = (await profiles(id)).map((row) => row.accounting_name);
      assert.ok(['Manual', 'Auto,Manual'].includes(names.join()), names.join());
      automatic += names[0] === 'Auto' ? 1 : 0;
      confirmed += await confirmation(id) ? 1 : 0;
    }
  }
  assert.ok(automatic > 0 && confirmed > 0, `automatic ${automatic}, confirmed ${confirmed}`);
});

test('accounting confirmation and payment: whichever is first is kept, and neither is changed by the profile', async () => {
  const confirmed = await employee(), later = await employee();
  assert.equal((await race((client) => confirm(client, confirmed.id), (client) => auto(client, confirmed.id))).value.status, 'locked');
  assert.equal((await profiles(confirmed.id)).length, 0);
  const second = await race((client) => auto(client, later.id), (client) => confirm(client, later.id));
  assert.deepEqual([second.held.status, second.value.confirmedCount], ['created', 1], 'the confirmation does not depend on the tax profile');
  // revoking and paying hold the same month gate
  const confirmationId = await confirmation(confirmed.id);
  const revoked = await race((client) => one(client, "select payroll_revoke_accounting_v1($1,$2,'redo',1) r", [MONTH, confirmationId]), (client) => auto(client, confirmed.id));
  assert.equal(revoked.value.status, 'created');
  const paid = await employee(); await confirm(db, paid.id);
  const snapshot = await evidence(db, paid.id);
  snapshot.accountingConfirmation = { id: Number(await confirmation(paid.id)), sourceHash: hash, sourceState: await states(paid.id) };
  const payment = await race((client) => pay(client, paid.id, roster([paid]), { snapshot, amount: amounts.netAmount }), (client) => auto(client, paid.id));
  assert.equal(payment.value.status, 'locked');
  const stored = async () => (await db.query('select * from payroll_employee_payments where user_id=$1', [paid.id])).rows;
  const before = await stored(); assert.equal(before[0].payment_status, 'paid');
  // even without a confirmation row (payments older than the confirmation feature) the paid-month trigger refuses
  await db.query("update payroll_accounting_confirmations set ended_at=now(), end_reason='revoked' where user_id=$1", [paid.id]);
  await assert.rejects(auto(db, paid.id), /PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE/);
  assert.deepEqual([(await profiles(paid.id)).length, await stored()], [0, before]);
});

test('manual profile and double requests: one automatic version at most, manual values never replaced', async () => {
  const first = await employee(), second = await employee(), twice = await employee();
  assert.equal((await race((client) => manual(client, first.id), (client) => auto(client, first.id))).value.status, 'profile_exists');
  assert.deepEqual((await profiles(first.id)).map((row) => row.accounting_name), ['Manual']);
  assert.equal(Number((await race((client) => auto(client, second.id), (client) => manual(client, second.id))).value.revision), 2);
  const again = await race((client) => auto(client, twice.id), (client) => auto(client, twice.id));
  assert.deepEqual([again.held.status, again.value.status, again.value.setting.id, (await profiles(twice.id)).length], ['created', 'existing', again.held.setting.id, 1]);
  // the first one is rolled back: the waiting one creates the profile
  const undone = await employee();
  assert.equal((await race((client) => auto(client, undone.id), (client) => auto(client, undone.id, 1, 'Other'), { end: 'rollback' })).value.status, 'created');
  assert.deepEqual((await profiles(undone.id)).map((row) => row.accounting_name), ['Other']);
});

test('a failure or a lost connection inside the transaction leaves no profile and no lock', async () => {
  const { id } = await employee();
  await db.exec(`create function fail_late() returns trigger language plpgsql as $$ begin raise exception 'late failure'; end $$;
    create constraint trigger fail_late after insert on payroll_tax_setting_versions deferrable initially deferred for each row execute function fail_late();`);
  await assert.rejects(auto(b, id), /late failure/);
  await db.exec('drop trigger fail_late on payroll_tax_setting_versions');
  assert.equal((await profiles(id)).length, 0);
  const lost = await cluster.connect(null); lost.on('error', () => {});
  await lost.query('begin'); assert.equal((await auto(lost, id)).status, 'created');
  await db.query('select pg_terminate_backend($1)', [await one(lost, 'select pg_backend_pid() r')]);
  assert.equal((await auto(b, id)).status, 'created');
  assert.equal((await profiles(id)).length, 1);
});
