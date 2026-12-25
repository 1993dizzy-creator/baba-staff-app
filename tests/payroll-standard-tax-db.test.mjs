// BABA-NOTIFICATION-11-B3-A: the real tax-settings route against a throwaway local PostgreSQL with the real tax
// migration (constraints, paid lock, version RPC, grants) and the real first-profile migration. Synthetic staff only; never
// a production DB. The real contract, accounting, payment and rehire writers are in payroll-standard-tax-concurrency.test.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { load } from './helpers/extra-work-notification-fixture.mjs';
import { definition } from './helpers/payroll-batch-safety-fixture.mjs';
import { standardTaxNote } from '../lib/payroll/standard-tax.ts';
import { selectInsuranceSetting } from '../lib/payroll/insurance.ts';
import { calculateEmployeePit } from '../lib/payroll/tax.ts';

pg.types.setTypeParser(1082, (value) => value);
const FIRST_PROFILE = readFileSync('supabase/migrations/20261225171624_payroll_standard_tax_first_profile.sql', 'utf8');
let cluster, admin, pool = [], actor = { id: 1, role: 'owner' }, calls = [], failNext = null, POST, GET;

// PostgREST-like client: every request is its own transaction on its own service_role connection.
async function run(sql, params) {
  const client = pool.pop() ?? await cluster.connect('service_role');
  try { return { data: (await client.query(sql, params)).rows, error: null }; }
  catch (error) { return { data: null, error: { message: error.message, code: error.code } }; }
  finally { pool.push(client); }
}
function from(table) {
  const where = [], params = [], order = []; let fields = '*', limit = '', one = null, row = null;
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', '$' + params.length)); return api; };
  const api = {
    select: (list) => { fields = list; return api; }, insert: (value) => { row = value; return api; },
    eq: (key, value) => add(`${key} = ?`, value), gte: (key, value) => add(`${key} >= ?`, value),
    is: (key) => { where.push(`${key} is null`); return api; },
    order: (key, { ascending }) => { order.push(`${key} ${ascending ? 'asc' : 'desc'}`); return api; },
    limit: (n) => { limit = ` limit ${n}`; return api; },
    maybeSingle: () => { one = true; return api; }, single: () => { one = true; return api; },
    then(resolve, reject) {
      calls.push(`${row ? 'insert' : 'select'} ${table}`);
      const keys = row && Object.keys(row);
      return run(row
        ? `insert into public.${table}(${keys}) values(${keys.map((_, i) => '$' + (i + 1))}) returning ${fields}`
        : `select ${fields} from public.${table}${where.length ? ' where ' + where.join(' and ') : ''}${order.length ? ' order by ' + order : ''}${limit}`,
      row ? Object.values(row) : params)
        .then((result) => one && result.data ? { ...result, data: result.data[0] ?? null } : result)
        .then(resolve, reject);
    },
  };
  return api;
}
const rpc = async (name, args) => {
  calls.push(`rpc ${name}`);
  const keys = Object.keys(args);
  const { data, error } = await run(`select public.${name}(${keys.map((key, i) => `${key} => $${i + 1}`)}) r`, Object.values(args));
  if (failNext === 'lost') { failNext = null; return { data: null, error: { message: 'connection lost', code: '' } }; }
  return { data: data?.[0].r ?? null, error };
};

before(async () => {
  cluster = await startPushCluster('standard-tax', { bare: true }); admin = cluster.admin;
  await admin.query(`
    create role postgres superuser; create role anon; create role authenticated; create role service_role bypassrls;
    create table public.users(id bigint primary key, name text, full_name text, username text, role text, is_active boolean not null default true,
      is_system_account boolean not null default false, hire_date date, termination_date date);
    create table public.payroll_contract_versions(id bigint generated always as identity primary key, user_id bigint, calculation_basis text, effective_from date, effective_to date);
    create table public.payroll_insurance_setting_versions(id bigint generated always as identity primary key, user_id bigint, is_enrolled boolean, effective_month date, revision bigint);
    create table public.payroll_accounting_confirmations(id bigint generated always as identity primary key, user_id bigint, payroll_month date, ended_at timestamptz);
    create table public.payroll_payment_batches(id bigint primary key, payroll_month date not null, actual_company_cost_total bigint not null default 0,
      director_insurance_amount bigint not null default 0, updated_at timestamptz not null default now());
    create table public.payroll_employee_payments(payroll_batch_id bigint not null, user_id bigint not null, payment_status text not null, calculation_snapshot jsonb,
      actual_paid_amount bigint, employee_insurance_amount bigint, employer_insurance_amount bigint);
    create table public.employee_level_audit_logs(id bigint generated always as identity primary key, user_id bigint, action text);
    ${definition('202607270002_create_payroll_runs.sql', 'payroll_assert_actor_v2')}
    ${definition('20261114132205_payroll_selected_employee_payment_safety.sql', 'payroll_lock_months_v1')}
    create function public.payroll_pay_employee_v1(date,jsonb,bigint,jsonb,text,bigint,bigint,text,date,bigint,text,jsonb,bigint) returns jsonb language sql as $$ select '{}'::jsonb $$;
    create function public.payroll_cancel_employee_payment_v1(bigint,bigint,text,bigint) returns jsonb language sql as $$ select '{}'::jsonb $$;
    grant select on all tables in schema public to service_role;
    insert into public.users(id,name,username,role,hire_date) values(1,'Owner','owner','owner','2025-01-01');`);
  await admin.query(readFileSync('supabase/migrations/20260908115312_add_payroll_tax_versions.sql', 'utf8'));
  pool = await Promise.all(Array.from({ length: 6 }, () => cluster.connect('service_role')));
  const canManage = (role) => ['owner', 'master'].includes(role);
  const json = (body, status = 200) => Response.json(body, { status });
  ({ POST, GET } = load('app/api/admin/payroll/tax-settings/route.ts', new Map(Object.entries({
    '@/lib/supabase/server': { supabaseServer: { from, rpc } },
    '@/lib/payroll/server': { payrollJson: json, requirePayrollActor: async () => canManage(actor?.role)
      ? { actor, response: null } : { actor: null, response: json({ ok: false, code: actor ? 'FORBIDDEN' : 'UNAUTHORIZED' }, actor ? 403 : 401) } },
  }))));
});
after(async () => { await cluster?.stop(); });

// The new app on a DB without the migration: nothing is written, the rest of the route is untouched. Runs first.
test('before the migration: the standard request is refused as unavailable while reads and manual saves work', async () => {
  const id = await employee();
  const refused = await standard(id);
  assert.deepEqual([refused.status, refused.code, (await rows(id)).length], [503, 'STANDARD_TAX_UNAVAILABLE', 0]);
  assert.equal((await (await GET(new Request(`http://local.test/api?userId=${id}`))).json()).ok, true);
  assert.equal((await manual(id)).setting.revision, 1);
  const shape = async () => (await admin.query(`select p.oid::regprocedure::text name, md5(p.prosrc) body, p.proacl::text acl from pg_proc p where pronamespace='public'::regnamespace
    union all select conrelid::regclass || conname, pg_get_constraintdef(oid), null from pg_constraint where connamespace='public'::regnamespace
    union all select relname, relacl::text, relrowsecurity::text from pg_class where relnamespace='public'::regnamespace
    union all select tgname, pg_get_triggerdef(oid), null from pg_trigger where not tgisinternal order by 1`)).rows;
  const old = await shape(), saved = await rows(id);
  await admin.query(FIRST_PROFILE);
  const added = (await shape()).filter((item) => !old.some((before) => JSON.stringify(before) === JSON.stringify(item)));
  assert.equal((await shape()).length, old.length + 1);
  assert.deepEqual(added.map((item) => [item.name.split('(')[0], item.acl]), [['payroll_create_standard_tax_setting_v1', '{baba_test=X/baba_test,service_role=X/baba_test}']]);
  assert.deepEqual(await rows(id), saved);
});

const confirmed = { residentConfirmed: true, contractTermConfirmed: true, employeeBearsConfirmed: true, insurance: 'not_enrolled', dependentCount: 0, accountingName: 'Nguyễn Văn Kiểm Thử' };
const send = async (body) => { const r = await POST(new Request('http://local.test/api', { method: 'POST', body: JSON.stringify(body) })); return { status: r.status, ...(await r.json()) }; };
const standard = (userId, extra = {}, body = {}) => send({ userId, standard: { ...confirmed, ...extra }, ...body });
const manual = (userId, extra = {}) => send({ userId, effectiveMonth: '2026-12', taxMode: 'resident_progressive', dependentCount: 2, burdenMode: 'company_bears', accountingName: 'Manual', insuranceDeductionMode: 'none', note: 'manual', ...extra });
const rows = async (userId) => (await admin.query('select * from public.payroll_tax_setting_versions where user_id=$1 order by revision', [userId])).rows;
let nextId = 100;
async function employee({ role = 'staff', active = true, hire = '2026-12-20', left = null, system = false, contracts = [['minute', '2026-12-20', null]] } = {}) {
  const id = nextId++;
  // every synthetic employee has the same name: only the ID may decide.
  await admin.query('insert into public.users(id,name,username,role,is_active,is_system_account,hire_date,termination_date) values($1,$2,$3,$4,$5,$6,$7,$8)', [id, 'giang', 'u' + id, role, active, system, hire, left]);
  for (const [basis, start, end] of contracts) await admin.query('insert into public.payroll_contract_versions(user_id,calculation_basis,effective_from,effective_to) values($1,$2,$3,$4)', [id, basis, start, end]);
  return id;
}
const policy = { id: 1, effectiveMonth: '2026-01-01', personalDeductionAmount: 15_500_000, dependentDeductionAmount: 6_200_000, revision: 1, createdBy: 1, createdAt: '', note: null,
  brackets: [[0, 10e6, 500], [10e6, 30e6, 1000], [30e6, 60e6, 2000], [60e6, 100e6, 3000], [100e6, null, 3500]].map(([lowerBoundAmount, upperBoundAmount, rateBp]) => ({ lowerBoundAmount, upperBoundAmount, rateBp })) };
const pit = (profile, taxableCompensationAmount) => calculateEmployeePit({ taxableCompensationAmount, employeeInsuranceDeductionAmount: 0, policy, profile });

test('confirmed new employee: the first profile starts in the contract month and the existing engine calculates as for a manual profile', async () => {
  const id = await employee();
  calls = [];
  const saved = await standard(id);
  assert.deepEqual([saved.status, saved.created, saved.setting.effectiveMonth, saved.setting.revision, saved.setting.createdBy], [201, true, '2026-12-01', 1, 1]);
  assert.match(saved.setting.note, /세무 거주자 · 근로계약 3개월 이상 · 세금 직원 부담 · 보험 미가입\(적용월 기준\) · 부양가족 0명/);
  assert.equal(saved.setting.note, standardTaxNote(confirmed), 'the DB writes the note the screens compare with');
  assert.deepEqual(calls, ['rpc payroll_create_standard_tax_setting_v1']);
  const twin = await employee();
  const byHand = await manual(twin, { dependentCount: 0, burdenMode: 'employee_deducted', accountingName: confirmed.accountingName, insuranceDeductionMode: 'payroll' });
  for (const pay of [0, 8_000_000, 15_500_000, 15_500_010, 30_000_000, 120_000_000]) {
    const auto = pit(saved.setting, pay), hand = pit(byHand.setting, pay);
    assert.equal(auto.status, 'calculated');
    const amounts = (tax) => Object.fromEntries(Object.entries(tax).filter(([, value]) => value === null || typeof value !== 'object').filter(([key]) => key !== 'taxProfileId'));
    assert.deepEqual(amounts(auto), amounts(hand));
  }
  assert.equal(pit(saved.setting, 30_000_000).employeePitDeductionAmount, 950_000);
  // a fixed-pay contract is stored from the 1st of the hire month
  const fixed = await employee({ contracts: [['fixed_monthly', '2026-12-01', null]] });
  assert.equal((await standard(fixed)).status, 201);
});

test('missing or guessed facts never create a profile: the employee stays "requires review", not 0₫', async () => {
  const id = await employee();
  for (const extra of [{ residentConfirmed: false }, { contractTermConfirmed: undefined }, { employeeBearsConfirmed: 'true' }, { insurance: '' }, { insurance: null }, { dependentCount: null }, { dependentCount: '0' }, { dependentCount: -1 }, { accountingName: '  ' }]) {
    const answer = await standard(id, extra);
    assert.deepEqual([answer.status, answer.code], [400, 'STANDARD_TAX_NOT_CONFIRMED'], JSON.stringify(extra));
  }
  // the plain confirmation cannot be replaced by the manual fields
  assert.equal((await send({ userId: id, standard: null, taxMode: 'not_applicable', dependentCount: 0, burdenMode: 'employee_deducted', insuranceDeductionMode: 'none', effectiveMonth: '2026-12' })).status, 400);
  assert.equal((await rows(id)).length, 0);
  assert.deepEqual([pit(null, 30_000_000).status, pit(null, 30_000_000).warningCodes], ['requires_review', ['TAX_PROFILE_REQUIRES_REVIEW']]);
});

test('manual, future and not-applicable profiles are never replaced or added to', async () => {
  for (const extra of [{}, { effectiveMonth: '2027-06' }, { taxMode: 'not_applicable', dependentCount: 0, burdenMode: 'employee_deducted', insuranceDeductionMode: 'none' }]) {
    const id = await employee();
    assert.equal((await manual(id, extra)).status, 201);
    const saved = await rows(id);
    assert.deepEqual([(await standard(id)).code], ['STANDARD_TAX_PROFILE_EXISTS']);
    assert.deepEqual(await rows(id), saved);
  }
});

test('leavers, rehires, changed contracts, owners and employees without a contract stay for a manual check', async () => {
  const cases = [
    [{ contracts: [] }, 'STANDARD_TAX_CONTRACT_REQUIRED'],
    [{ contracts: [['minute', '2026-12-20', '2027-01-01'], ['minute', '2027-01-01', null]] }],
    [{ contracts: [['minute', '2026-12-20', '2027-01-01']] }],
    [{ active: false, left: '2026-12-22' }], [{ left: '2027-01-31' }], [{ role: 'owner' }], [{ role: 'master' }], [{ hire: null }],
    [{ hire: '2026-12-28' }], // rehired in the contract month: the stored contract belongs to the earlier employment
    [{ hire: '2027-01-05', contracts: [['fixed_monthly', '2026-12-01', null]] }],
    [{ rehired: true, contracts: [['fixed_monthly', '2026-12-01', null]] }],
    [{ system: true }, 'USER_NOT_FOUND'],
  ];
  for (const [setup, code = 'STANDARD_TAX_MANUAL_REQUIRED'] of cases) {
    const id = await employee(setup);
    if (setup.rehired) await admin.query("insert into public.employee_level_audit_logs(user_id,action) values($1,'level_reset_on_rehire')", [id]);
    assert.equal((await standard(id)).code, code, JSON.stringify(setup));
    assert.equal((await rows(id)).length, 0);
  }
});

test('the insurance answer must agree with the stored insurance setting', async () => {
  const id = await employee();
  assert.equal((await standard(id, { insurance: 'enrolled' })).code, 'STANDARD_TAX_INSURANCE_MISMATCH');
  // no setting is stored: only an explicit "not enrolled" passes, an open question never does
  for (const insurance of [undefined, null, '']) assert.equal((await standard(id, { insurance })).code, 'STANDARD_TAX_NOT_CONFIRMED');
  assert.equal((await rows(id)).length, 0);
  assert.equal((await standard(id)).status, 201);
  // [stored versions as enrolled/month/revision, the state in the contract month 2026-12]
  for (const [versions, enrolled] of [
    [[[true, '2027-01-01', 1]], false],
    [[[false, '2026-12-01', 1], [true, '2027-01-01', 2]], false],
    [[[true, '2026-12-01', 1], [false, '2027-01-01', 2]], true],
    [[[true, '2026-11-01', 1], [false, '2027-01-01', 2]], true],
    [[[true, '2026-12-01', 1], [false, '2026-12-01', 2]], false],
    [[[false, '2026-12-01', 1], [true, '2026-12-01', 2]], true],
    // a later revision of an earlier month does not replace the version of this month
    [[[true, '2026-12-01', 1], [false, '2026-11-01', 2]], true],
  ]) {
    const user = await employee(), answers = { true: 'enrolled', false: 'not_enrolled' }, label = JSON.stringify(versions);
    for (const [on, month, revision] of versions) await admin.query('insert into public.payroll_insurance_setting_versions(user_id,is_enrolled,effective_month,revision) values($1,$2,$3,$4)', [user, on, month, revision]);
    // the same choice as payroll makes
    assert.equal(selectInsuranceSetting(versions.map(([isEnrolled, effectiveMonth, revision]) => ({ isEnrolled, effectiveMonth, revision })), '2026-12')?.isEnrolled ?? false, enrolled, label);
    assert.equal((await standard(user, { insurance: answers[!enrolled] })).code, 'STANDARD_TAX_INSURANCE_MISMATCH', label);
    assert.equal((await rows(user)).length, 0);
    assert.equal((await standard(user, { insurance: answers[enrolled] })).setting.insuranceDeductionMode, 'payroll', label);
  }
});

test('retries, double requests and a lost answer keep one version', async () => {
  const id = await employee();
  const answers = await Promise.all(Array.from({ length: 6 }, () => standard(id)));
  assert.deepEqual(answers.map((a) => a.status).sort(), [200, 200, 200, 200, 200, 201]);
  assert.equal((await rows(id)).length, 1);
  assert.equal((await standard(id, { dependentCount: 1 })).code, 'STANDARD_TAX_PROFILE_EXISTS');
  // equal values in another month are not this setting; nor is it any more once a manual version follows
  const moved = await employee(); await admin.query("insert into public.payroll_tax_setting_versions(user_id,effective_month,tax_mode,dependent_count,burden_mode,accounting_name,insurance_deduction_mode,manual_insurance_deduction_amount,revision,created_by,note) values($1,'2026-11-01','resident_progressive',0,'employee_deducted',$2,'payroll',0,1,1,$3)", [moved, confirmed.accountingName, standardTaxNote(confirmed)]);
  assert.equal((await standard(moved)).code, 'STANDARD_TAX_PROFILE_EXISTS');
  await manual(id); assert.equal((await standard(id)).code, 'STANDARD_TAX_PROFILE_EXISTS');
  assert.equal((await rows(id)).length, 2);
  const lost = await employee(); failNext = 'lost';
  assert.deepEqual([(await standard(lost)).code], ['STANDARD_TAX_SAVE_FAILED']);
  const again = await standard(lost);
  assert.deepEqual([again.status, again.created, (await rows(lost)).length], [200, false, 1]);
});

test('a manual save and the automatic one at the same time: the manual values always stay in force', async () => {
  const writer = await cluster.connect('service_role');
  const v1 = "select public.payroll_create_tax_setting_version_v1($1,'2026-12-01','resident_progressive',2,'company_bears','Manual','none',0,1,'manual')";
  const waiting = async () => { for (let i = 0; i < 200; i++) {
    if ((await admin.query("select 1 from pg_locks where locktype='advisory' and not granted")).rowCount) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  } assert.fail('no wait on the employee lock'); };
  // manual first (uncommitted): the automatic insert waits on the same employee lock, then is refused
  const first = await employee();
  await writer.query('begin'); await writer.query(v1, [first]);
  const automatic = standard(first); await waiting(); await writer.query('commit');
  assert.equal((await automatic).code, 'STANDARD_TAX_PROFILE_EXISTS');
  assert.deepEqual((await rows(first)).map((r) => r.accounting_name), ['Manual']);
  // automatic first (uncommitted): the manual save waits, then becomes the next version as today
  const second = await employee();
  await writer.query('begin');
  await writer.query("select public.payroll_create_standard_tax_setting_v1($1,true,true,true,false,0,'Auto',1)", [second]);
  const byHand = manual(second); await waiting(); await writer.query('commit');
  assert.equal((await byHand).setting.revision, 2);
  assert.deepEqual((await rows(second)).map((r) => r.accounting_name), ['Auto', 'Manual']);
});

test('permissions: only owner/master, the actor comes from the session, and stored versions stay append-only', async () => {
  const id = await employee();
  for (const [who, status] of [[{ id: 9, role: 'staff' }, 403], [{ id: 9, role: 'manager' }, 403], [null, 401]]) {
    actor = who; calls = [];
    assert.equal((await standard(id)).status, status); assert.deepEqual(calls, []);
  }
  actor = { id: 1, role: 'owner' };
  const saved = await standard(id, { effectiveMonth: '2020-01', taxMode: 'not_applicable' }, { actorUserId: 9, createdBy: 9, effectiveMonth: '2020-01', revision: 7 });
  assert.deepEqual([saved.setting.createdBy, saved.setting.effectiveMonth, saved.setting.taxMode, saved.setting.revision], [1, '2026-12-01', 'resident_progressive', 1]);
  const rpcSql = "select public.payroll_create_standard_tax_setting_v1($1,true,true,true,false,0,'A',$2)";
  // the DB checks the actor again: a forged or inactive actor is refused inside the function
  await admin.query("insert into public.users(id,username,role,is_active) values(8,'off','owner',false),(9,'staff','staff',true),(10,'master','master',true)");
  const other = await employee();
  for (const forged of [8, 9, 12345, null]) assert.equal((await run(rpcSql, [other, forged])).error.code, '42501');
  for (const args of ['null,true,true,false,0', 'true,false,true,false,0', 'true,true,null,false,0', 'true,true,true,null,0', 'true,true,true,false,null', 'true,true,true,false,1001']) {
    assert.match((await run(`select public.payroll_create_standard_tax_setting_v1(${other},${args},'A',1)`)).error.message, /STANDARD_TAX_NOT_CONFIRMED/);
  }
  for (const name of ["' '", 'null', "repeat('a',201)"]) assert.match((await run(`select public.payroll_create_standard_tax_setting_v1(${other},true,true,true,false,0,${name},1)`)).error.message, /STANDARD_TAX_NOT_CONFIRMED/);
  assert.equal((await rows(other)).length, 0);
  assert.equal((await run(rpcSql, [other, 10])).data[0].payroll_create_standard_tax_setting_v1.status, 'created');
  for (const role of ['anon', 'authenticated']) {
    const client = await cluster.connect(role);
    await assert.rejects(client.query(rpcSql, [id, 1]), /permission denied for function/);
    await assert.rejects(client.query("insert into public.payroll_tax_setting_versions(user_id,effective_month,tax_mode,revision,created_by) values($1,'2026-12-01','not_applicable',9,1)", [id]), /permission denied/);
  }
  for (const sql of ['update public.payroll_tax_setting_versions set dependent_count=9', 'delete from public.payroll_tax_setting_versions']) {
    assert.match((await run(sql)).error.message, /permission denied/);
  }
});

test('paid or accounting-confirmed months refuse the profile and keep payments as they are', async () => {
  const paid = await employee(), confirmedId = await employee(), revoked = await employee();
  await admin.query("insert into public.payroll_payment_batches(id,payroll_month) values(5,'2027-01-01')");
  await admin.query("insert into public.payroll_employee_payments values(5,$1,'paid','{\"x\":1}',100,0,0)", [paid]);
  await admin.query("insert into public.payroll_accounting_confirmations(user_id,payroll_month,ended_at) values($1,'2026-12-01',null),($2,'2026-12-01',now())", [confirmedId, revoked]);
  const before = (await admin.query('select * from public.payroll_employee_payments')).rows;
  for (const id of [paid, confirmedId]) {
    assert.deepEqual([(await standard(id)).code, (await rows(id)).length], ['PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE', 0]);
  }
  // a request that was saved before the month was paid is still reported as saved
  assert.equal((await standard(revoked)).status, 201);
  await admin.query("insert into public.payroll_employee_payments values(5,$1,'paid','{}',1,0,0)", [revoked]); before.push(...(await admin.query('select * from public.payroll_employee_payments where user_id=$1', [revoked])).rows);
  assert.deepEqual([(await standard(revoked)).created, (await rows(revoked)).length], [false, 1]);
  assert.deepEqual((await admin.query('select * from public.payroll_employee_payments')).rows, before);
});

test('reading never writes, and the manual save keeps its single call', async () => {
  const id = await employee();
  calls = [];
  const read = await (await GET(new Request(`http://local.test/api?userId=${id}&month=2026-12`))).json();
  assert.deepEqual([read.current, read.history, calls], [null, [], ['select users', 'select payroll_tax_setting_versions']]);
  calls = []; await manual(id);
  assert.deepEqual(calls, ['rpc payroll_create_tax_setting_version_v1']);
});
