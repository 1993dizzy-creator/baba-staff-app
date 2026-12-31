// BABA-NOTIFICATION-10E: the notification migrations in production order plus the real extra-work decision
// tables and RPCs, and the PostgREST-like client the payroll loader and route run on. Synthetic staff and rows
// only; isolated PGlite or a throwaway local PostgreSQL, never a production DB.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { runInThisContext } from 'node:vm';
import ts from 'typescript';
import { refineFixture } from './work-refine-fixture.mjs';
import { LEDGER_SOURCE_TABLES, RETIRE_PENDING_MIGRATION, SHEET_REVIEW_MIGRATION, SHEET_REVIEW_NET_MIGRATION } from './work-notification-fixture.mjs';

const read = file => readFileSync('supabase/migrations/' + file, 'utf8').replaceAll('\r', '');
export const EXTRA_WORK_MIGRATION = read('20261224065000_payroll_extra_work_review_notification.sql');
export const FIRST_ERROR_MIGRATION = read('20261224065500_notification_push_first_error.sql');
export const PRECISION_MIGRATION = read('20261225111647_extra_work_candidate_rate_precision.sql');
const firstMonth = read('20261114124930_new_fixed_employee_first_month_proration.sql');
const settings = read('202607190001_create_store_settings_foundation.sql');
const fn = name => settings.match(new RegExp(`create or replace function public\\.${name}\\([\\s\\S]*?\\$\\$;`))[0];

/** precise: with the 11-B2-SAVE-FIX migration. The database runs with production's extra_float_digits (0). */
export async function extraWorkFixture({ Database, migrate = true, precise = migrate } = {}) {
  const db = await refineFixture({ Database });
  await db.exec(LEDGER_SOURCE_TABLES.replaceAll('create table public.', 'create table if not exists public.'));
  await db.exec(RETIRE_PENDING_MIGRATION); await db.exec(SHEET_REVIEW_MIGRATION); await db.exec(SHEET_REVIEW_NET_MIGRATION);
  await db.exec(`
    alter table public.users add column if not exists is_system_account boolean not null default false, add column if not exists payroll_eligible_override boolean,
      add column if not exists hire_date date, add column if not exists termination_date date, add column if not exists birth_date date,
      add column if not exists level_program_enabled boolean, add column if not exists level_base_date_override date, add column if not exists level_base_mode text;
    alter table public.attendance_records add column if not exists late_minutes integer default 0, add column if not exists early_leave_minutes integer default 0,
      add column if not exists work_minutes integer default 0;
    alter table public.store_setting_versions add column revision bigint default 1, add column created_at timestamptz default '2026-01-01',
      add column timezone text default 'Asia/Ho_Chi_Minh';
    alter table public.store_attendance_policies add column late_grace_minutes integer default 0;
    alter table public.store_business_hours add column open_time time;
    alter table public.employee_work_schedule_versions add column start_time time, add column unpaid_break_minutes integer default 0,
      add column revision bigint default 1, add column change_reason text, add column created_at timestamptz default '2026-01-01', add primary key(id);
    create table public.payroll_contract_versions(id bigint primary key, user_id bigint, pay_type text, calculation_basis text default 'minute', base_salary numeric,
      fixed_raise_amount numeric default 0, standard_workdays numeric default 26, standard_minutes_per_day integer default 600, time_block_minutes integer default 1,
      rounding_mode text default 'none', late_adjustment_mode text default 'none', early_leave_adjustment_mode text default 'none', overtime_mode text default 'none',
      paid_leave_mode text default 'none', effective_from date, effective_to date, revision bigint default 1, created_at timestamptz default '2026-01-01');
    create table public.employee_level_program_versions(id bigint primary key, user_id bigint, enabled boolean, effective_from date, effective_to date, base_date date,
      base_date_mode text, salary_raise_enabled boolean not null default true, revision bigint, change_reason text default 'x', created_by bigint,
      created_by_username text default 'x', created_at timestamptz default '2026-01-01');
    create table public.payroll_payment_batches(id bigint primary key, payroll_month date);
    drop table if exists public.payroll_employee_payments cascade;
    create table public.payroll_employee_payments(id bigint primary key, payroll_batch_id bigint references public.payroll_payment_batches(id),
      user_id bigint, payment_status text, calculation_snapshot jsonb);
    create table public.payroll_insurance_setting_versions(id bigint, user_id bigint, is_enrolled boolean, insurance_base_amount numeric, effective_month date,
      revision bigint, created_by bigint, created_at timestamptz, note text);
    create table public.payroll_settings(id smallint, employee_insurance_rate_bp int, employer_insurance_rate_bp int, director_insurance_enabled boolean, director_insurance_user_id bigint,
      director_insurance_base_amount numeric, director_insurance_rate_bp int, director_employee_insurance_rate_bp int, late_major_threshold_minutes int, late_minor_penalty_minutes int,
      late_major_penalty_rate_bp int, unauthorized_absence_penalty_days int, updated_at timestamptz);
    insert into public.payroll_settings values(1,0,0,false,null,0,0,0,30,30,5000,2,now());
    insert into public.store_setting_versions(id,business_day_cutoff_time,effective_from_business_date,state,revision) values(31,'03:00','2026-01-01','active',5);
    insert into public.store_attendance_policies(setting_version_id,early_leave_grace_minutes,late_grace_minutes) values(31,60,0);
    insert into public.store_business_hours(setting_version_id,weekday,is_closed,open_time,close_time) select 31,n,false,'16:00','01:00' from generate_series(0,6) n;`);
  // The real first-month policy table and read function (the payment and contract functions around them are not needed here).
  await db.exec(`create table if not exists public.employee_level_audit_logs(id bigint generated always as identity primary key, user_id bigint, action text, created_at timestamptz default now());
    ${firstMonth.match(/create table public\.payroll_first_month_policies \([\s\S]*?\n\);/)[0]}
    ${firstMonth.match(/create function public\.payroll_first_month_policies_v1\([\s\S]*?\$\$;/)[0]}
    grant execute on function public.payroll_first_month_policies_v1(bigint[]) to service_role;`);
  await db.exec(fn('store_business_date_v1')); await db.exec(fn('store_business_date_for_timestamp_v1'));
  for (const name of ['20260909064418_add_part_time_extra_work_decisions', '20260909064505_tighten_part_time_extra_work_privileges',
    '20260909064732_add_part_time_extra_work_decision_rpcs', '20260912070744_fix_extra_work_after_schedule_compatibility',
    '20260912075601_fix_extra_work_decision_rpc_after_schedule', '20261110134802_hourly_level_extra_work_rate']) await db.exec(read(`${name}.sql`));
  await db.exec('alter role service_role bypassrls; grant select on all tables in schema public to service_role; grant update on public.attendance_records to service_role');
  if (migrate) { await db.exec(EXTRA_WORK_MIGRATION); await db.exec(FIRST_ERROR_MIGRATION); }
  if (precise) await db.exec(PRECISION_MIGRATION);
  // The database default for every later connection, and this one.
  await db.exec(`do $$ begin execute format('alter database %I set extra_float_digits = 0',current_database()); end $$; set extra_float_digits = 0`);
  return db;
}

const ident = name => { assert.match(name, /^[a-z_0-9]+$/); return `"${name}"`; };
const EMBED = {
  store_setting_versions: `|| jsonb_build_object('store_attendance_policies',(select to_jsonb(p) from public.store_attendance_policies p where p.setting_version_id=t.id),
    'store_business_hours',(select coalesce(jsonb_agg(to_jsonb(h)),'[]') from public.store_business_hours h where h.setting_version_id=t.id))`,
};

/** The PostgREST reads and RPC calls the payroll code makes. hooks.queries records every one; hooks.delay(name) may hold one back. */
export function client(db, hooks) {
  const from = table => {
    const where = [], args = [], orders = []; let range = '';
    const arg = value => { args.push(value); return `$${args.length}`; };
    const run = async single => {
      hooks.queries.push(table);
      await hooks.delay?.(table);
      if (hooks.failRead?.has(table)) return { data: null, error: { code: '57014', message: 'timeout' } };
      const data = (await db.query(`select to_jsonb(t) ${EMBED[table] ?? ''} r from public.${ident(table)} t${where.length ? ` where ${where.join(' and ')}` : ''}${
        orders.length ? ` order by ${orders.join(',')}` : ''}${range}`, args)).rows.map(row => row.r);
      hooks.rowsRead = (hooks.rowsRead ?? 0) + data.length;
      return { data: single ? data[0] ?? null : data, error: null };
    };
    const col = k => k === 'payroll_payment_batches.payroll_month'
      ? '(select b.payroll_month from public.payroll_payment_batches b where b.id = t.payroll_batch_id)' : `t.${ident(k)}`;
    const add = text => { where.push(text); return api; };
    const api = {
      select: () => api, eq: (k, v) => add(`${col(k)}::text = ${arg(String(v))}::text`),
      is: (k, v) => add(`${col(k)} is ${v === null ? 'null' : v}`),
      lt: (k, v) => add(`${col(k)} < ${arg(v)}`), lte: (k, v) => add(`${col(k)} <= ${arg(v)}`), gte: (k, v) => add(`${col(k)} >= ${arg(v)}`), gt: (k, v) => add(`${col(k)} > ${arg(v)}`),
      in: (k, v) => add(`${col(k)}::text = any(${arg(v.map(String))}::text[])`),
      or(text) { const [, k, v] = /^(\w+)\.is\.null,\w+\.gt\.(.+)$/.exec(text); return add(`(${col(k)} is null or ${col(k)} > ${arg(v)})`); },
      order(k, o) { orders.push(`${col(k)} ${o?.ascending === false ? 'desc' : 'asc'}`); return api; },
      range(a, b) { range = ` limit ${b - a + 1} offset ${a}`; return api; }, limit(n) { range = ` limit ${n}`; return api; },
      maybeSingle: () => run(true), single: () => run(true), then: (ok, bad) => run(false).then(ok, bad),
    };
    return api;
  };
  const rpc = (name, params) => {
    hooks.queries.push(`rpc:${name}`);
    const result = (async () => {
      await hooks.delay?.(`rpc:${name}`);
      const override = await hooks.rpc?.(name, params); if (override) return override;
      if (name === 'attendance_early_leave_contexts_v1') return { data: [], error: null };
      const keys = Object.keys(params);
      await db.exec('set role service_role');
      try {
        const values = keys.map(k => params[k] && typeof params[k] === 'object' && !Array.isArray(params[k]) ? JSON.stringify(params[k]) : params[k]);
        return { data: (await db.query(`select to_jsonb(public.${ident(name)}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')})) r`, values)).rows[0].r, error: null };
      } catch (error) { return { data: null, error: { code: error.code, message: error.message } }; }
      finally { await db.exec('reset role'); }
    })();
    result.abortSignal = () => result;
    return result;
  };
  return { from, rpc };
}

const external = createRequire(import.meta.url);
/** Loads a source file with its real imports; only the given modules are replaced. */
export function load(file, stubs, cache = new Map(), source) {
  const path = resolve(file);
  if (cache.has(path)) return cache.get(path).exports;
  const loaded = { exports: {} }; cache.set(path, loaded);
  const code = ts.transpileModule(source ?? readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const localRequire = name => {
    if (stubs.has(name)) return stubs.get(name);
    if (name === 'server-only') return {};
    if (!name.startsWith('.') && !name.startsWith('@/')) return external(name);
    let child = name.startsWith('@/') ? resolve(name.slice(2)) : resolve(dirname(path), name);
    if (!existsSync(child)) child = existsSync(`${child}.ts`) ? `${child}.ts` : `${child}.tsx`;
    return load(child, stubs, cache);
  };
  runInThisContext(`(function(require,module,exports){${code}\n})`, { filename: path })(localRequire, loaded, loaded.exports);
  return loaded.exports;
}

/** The real route, loaders and work sync on the fixture; only auth, the push sender and Next are replaced. */
export function payrollApi(db) {
  const hooks = { queries: [], role: 'owner', actorId: 2, sweeps: 0, rpc: null, failRead: null };
  const supabaseServer = client(db, hooks);
  const stubs = new Map([
    ['next/server', { NextResponse: { json: (value, init) => Response.json(value, init) }, after: run => { hooks.sweeps += 1; hooks.after?.push(run); } }],
    ['@/lib/supabase/server', { supabaseServer }],
    ['./push/server.ts', { dispatchPushDeliveries: async () => {}, PUSH_LIMITS: { roundWorstMs: 22000 } }],
    ['@/lib/auth/server-auth', { getAuthenticatedActor: async () => ({ ok: true, actor: { id: hooks.actorId, role: hooks.role } }) }],
    ['@/lib/store-settings/holidays-server', { loadPayrollHolidayPremiumPoliciesForMonth: async () => { hooks.queries.push('store_holidays'); await hooks.delay?.('store_holidays'); return hooks.holidays ?? []; } }],
  ]);
  // The whole payroll overview (tax, bonus, payments) is not under test: its extra work is this same snapshot.
  stubs.set('@/lib/payroll/overview-server', { loadPayrollOverview: async month => ({ employees: (await monthly.loadPayrollMonthSnapshot(month,
    { calculationEndDate: (await monthly.resolvePayrollOverviewPeriod(month)).calculationEndDate })).employees }) });
  const cache = new Map();
  const route = load('app/api/admin/payroll/part-time-extra-work/route.ts', stubs, cache);
  const monthly = load('lib/payroll/monthly-run.ts', stubs, cache);
  const reviews = load('lib/payroll/extra-work-review-server.ts', stubs, cache);
  const url = 'http://localhost/api/admin/payroll/part-time-extra-work';
  const answer = async response => ({ http: response.status, ...(await response.json()) });
  return {
    hooks, supabaseServer, monthly, reviews, route,
    get: async query => answer(await route.GET(new Request(`${url}?${query}`))),
    post: async body => answer(await route.POST(new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))),
    cancel: async body => answer(await route.DELETE(new Request(url, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))),
  };
}
