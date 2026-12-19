import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const read = path => readFileSync(path, 'utf8');
const migrations = 'supabase/migrations/';
const reserve = read(migrations + '20261219093858_legacy_retire_reserve_write_rpcs_v1.sql');
const payroll = read(migrations + '20261219093900_legacy_retire_payroll_contract_create_v1_v5.sql');
const reserveRestore = read('docs/sql/legacy-cleanup-02e-reserve-rpc-restore.sql');
const payrollRestore = read('docs/sql/legacy-cleanup-02e-payroll-rpc-restore.sql');
const entry = 'public.ledger_create_reserve_entry_v1(bigint,text,numeric,timestamptz,text,bigint)';
const targets = [
  'ledger_confirm_reserve_schedule_v1', 'ledger_create_reserve_entry_v1',
  'ledger_create_reserve_plan_v1', 'ledger_update_reserve_plan_v1',
  'payroll_create_contract_version_v1', 'payroll_create_contract_version_v5',
];
const protectedDefinitions = {
  '202608270001_link_reserve_plans_to_fund_accounts.sql': [
    'ledger_create_reserve_plan_v2', 'ledger_update_reserve_plan_v2', 'ledger_validate_reserve_fund_account_v1',
  ],
  '202608280001_add_reserve_recurring_allocation.sql': ['ledger_set_reserve_recurring_v1', 'ledger_skip_reserve_schedule_v1'],
  '20261028140100_reserve_allocation_kinds_v2.sql': [
    'ledger_confirm_reserve_schedule_v2', 'ledger_create_reserve_entry_v2',
    'ledger_generate_reserve_schedule_v2', 'ledger_reserve_insert_entry_v2',
  ],
  '202607270002_create_payroll_runs.sql': ['payroll_assert_actor_v2'],
  '202607300001_add_payroll_compensation_and_adjustment_ledger.sql': ['payroll_create_contract_version_v2'],
  '202608010003_add_fixed_monthly_payroll_basis.sql': ['payroll_create_contract_version_v3'],
  '202608070003_fix_fixed_monthly_contract_delegate.sql': [
    'payroll_create_contract_version_v6', 'payroll_correct_latest_unused_contract_v4',
  ],
  '20260909231222_fix_contract_correction_payment_snapshot.sql': ['payroll_correct_latest_unused_contract_core_v2'],
  '20261114124930_new_fixed_employee_first_month_proration.sql': ['payroll_link_first_month_contract_v1'],
};

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  // Load the real definitions without running their function bodies or earlier migration DML.
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create schema ops;
    create table protected_rows(domain text primary key, record jsonb);
    insert into protected_rows values
      ('reserve','{"amount":500000,"state":"pending"}'), ('payroll','{"state":"paid"}'),
      ('close','{"month":"2026-11-01"}'), ('audit','{"id":11}'),
      ('2027','{"prepared":true}');
    set check_function_bodies = off;`);
  for (const [file, names] of Object.entries(protectedDefinitions)) {
    const sql = read(migrations + file);
    for (const name of names) {
      const definition = sql.match(new RegExp('create (?:or replace )?function public\\.' + name + '\\([\\s\\S]*?\\$\\$;', 'i'));
      assert.ok(definition, name);
      await db.exec(definition[0]);
    }
  }
  await db.exec(reserveRestore);
  await db.exec(payrollRestore);
  return db;
}

async function catalog(db) {
  return (await db.query(`select p.proname, pg_get_functiondef(p.oid) definition,
    p.proowner::regrole::text owner, p.proacl::text acl, obj_description(p.oid,'pg_proc') comment
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
    order by p.proname`)).rows;
}

async function rejectsMigration(db, sql, expected) {
  const before = await catalog(db);
  await assert.rejects(db.exec(sql), expected);
  await db.exec('rollback');
  assert.deepEqual(await catalog(db), before);
}

test('independent reserve and payroll drops preserve current RPCs and data, and restore exact definitions and grants', async t => {
  const db = await fixture(t);
  const before = await catalog(db);
  const data = (await db.query('select * from protected_rows order by domain')).rows;
  await db.exec(reserve);
  assert.deepEqual(await catalog(db), before.filter(row => !targets.slice(0, 4).includes(row.proname)));
  await db.exec(payroll);
  assert.deepEqual(await catalog(db), before.filter(row => !targets.includes(row.proname)));
  assert.deepEqual([...reserve.matchAll(/drop function public\.(\w+)\(/g)].map(match => match[1]),
    targets.slice(0, 4));
  assert.deepEqual((await db.query('select * from protected_rows order by domain')).rows, data);

  await db.exec(payrollRestore);
  await db.exec(reserveRestore);
  assert.deepEqual(await catalog(db), before);
  assert.deepEqual((await db.query('select * from protected_rows order by domain')).rows, data);
  await rejectsMigration(db, reserveRestore, /LC02E_RESTORE_ALREADY_PRESENT/);
  await rejectsMigration(db, payrollRestore, /LC02E_RESTORE_ALREADY_PRESENT/);
});

test('preflight leaves both groups intact when a dependency, external body reference or grant is introduced', async t => {
  const db = await fixture(t);
  await db.exec(`create view ops.reserve_probe as select public.ledger_create_reserve_entry_v1(
    null::bigint,null::text,null::numeric,null::timestamptz,null::text,null::bigint) as result`);
  await rejectsMigration(db, reserve, /LC02E_TARGET_DEPENDENCY/);
  await db.exec('drop view ops.reserve_probe');
  await db.exec(`create function ops.legacy_wrapper() returns jsonb language plpgsql as $$
    begin return public.LEDGER_CONFIRM_RESERVE_SCHEDULE_V1(1::bigint,1::bigint); end $$`);
  await rejectsMigration(db, reserve, /LC02E_TARGET_REFERENCED/);
  await db.exec('drop function ops.legacy_wrapper()');
  await db.exec(`grant execute on function ${entry} to authenticated`);
  await rejectsMigration(db, reserve, /LC02E_TARGET_METADATA_CHANGED/);
  await db.exec(`revoke execute on function ${entry} from authenticated`);
  await db.exec('alter function public.payroll_create_contract_version_v5(bigint,text,numeric,numeric,numeric,date,bigint,text) security invoker');
  await rejectsMigration(db, payroll, /LC02E_TARGET_METADATA_CHANGED/);
});

test('a missing live writer or an unreviewed overload blocks the corresponding group', async t => {
  const db = await fixture(t);
  await db.exec('create function public.ledger_create_reserve_plan_v1() returns void language sql as $$ select $$');
  await rejectsMigration(db, reserve, /LC02E_UNEXPECTED_OVERLOAD/);
  await db.exec('drop function public.payroll_link_first_month_contract_v1(bigint,numeric,numeric,numeric,date,bigint)');
  await rejectsMigration(db, payroll, /LC02E_KEEP_MISSING/);
});

test('a postflight change to a current writer rolls back all earlier drops in the same transaction', async t => {
  const db = await fixture(t);
  const postflight = '\n  if exists (select 1 from pg_proc where pronamespace = \'public\'::regnamespace';
  const position = reserve.lastIndexOf(postflight);
  assert.ok(position > reserve.lastIndexOf('drop function'));
  const altered = reserve.slice(0, position) +
    '\n  alter function public.ledger_confirm_reserve_schedule_v2(bigint,bigint) security invoker;\n' +
    reserve.slice(position);
  await rejectsMigration(db, altered, /LC02E_POST_OTHER_FUNCTIONS_CHANGED/);
});
