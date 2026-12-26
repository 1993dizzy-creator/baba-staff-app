// BABA-NOTIFICATION-11-B3-B-FIX-03: payroll_confirm_accounting_v1 compares the confirmation history under the month lock.
// A throwaway local PostgreSQL with the real migrations; every race is a real lock wait between two connections.
// Synthetic staff; never a production DB.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import test, { after, afterEach, before } from 'node:test';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { definition, evidence, install, newEmployee, pay, read, roster, state, MONTH } from './helpers/payroll-batch-safety-fixture.mjs';

const GUARD = read('supabase/migrations/' + readdirSync('supabase/migrations').find(name => name.endsWith('_payroll_confirm_accounting_state_guard.sql')));
const SOURCES = read('tests/payroll-accounting-confirmation-db.test.mjs').split('const sources = `')[1].split('`;')[0];
const hash = 'a'.repeat(64), amounts = { employeeInsuranceAmount: 0, employerInsuranceAmount: 0, employeePitAmount: 0, companyPitAmount: 0, netAmount: 4129032 };
const other = { netAmount: 4000000, differenceReason: 'other content' }, changed = /PAYROLL_ACCOUNTING_CONFIRMATION_CHANGED/;

let cluster, db, a, b, storm, counter = 0, before26;
const one = async (client, sql, params) => (await client.query(sql, params)).rows[0].r;
const employee = async () => { const user = await newEmployee(db, `guard-${++counter}`); return { ...user, id: Number(user.id) }; };
const states = ids => one(db, 'select payroll_source_states_v1($1,$2) r', [MONTH, ids]);
const doc = (id, version = 'v1') => ({ sourceId: id, sourceVersion: version, sourceFingerprint: '', directorInsuranceAmount: 0 });
/** args of one confirmation; the source state is read before any lock, as the server does */
async function request(users, bases, { source = doc('exception'), id = randomUUID(), content = {}, requestHash = hash, statement = false } = {}) {
  const state = await states(users.map(user => user.id));
  return [id, requestHash, MONTH, JSON.stringify(source), JSON.stringify(users.map(user => ({ userId: user.id, basis: statement ? 'statement' : 'exception', sourceRef: statement ? `row ${user.id}` : '',
    approvalReference: statement ? '' : 'fixture', appSourceHash: hash, sourceState: state[user.id], app: { preInsurancePayoutAmount: 4129032, advanceAmount: 0 }, ...amounts, ...content }))), 1, bases && JSON.stringify(bases)];
}
const confirm = (client, args) => one(client, 'select payroll_confirm_accounting_v1($1,$2,$3,$4,$5,$6,$7) r', args);
const revoke = (client, id) => one(client, "select payroll_revoke_accounting_v1($1,$2,'race',1) r", [MONTH, id]);
const history = async () => (await db.query('select * from payroll_accounting_confirmations order by id')).rows;
const sources = async () => (await db.query('select * from payroll_accounting_sources order by seq')).rows;
const latest = async user => (await db.query('select * from payroll_accounting_confirmations where user_id=$1 order by id desc limit 1', [user.id])).rows[0];
const base = async user => { const row = await latest(user); return row ? `${user.id}:${row.id}:${row.end_reason ?? (row.paid_payment_id ? 'paid' : 'active')}` : `${user.id}:none`; };
const store = async (user, options) => { await confirm(db, await request([user], [await base(user)], options)); return latest(user); };

/** first runs in an open transaction on A; second must be seen waiting for A before A ends. */
async function race(first, second, end = 'commit') {
  await a.query('begin'); await first(a);
  const [pidA, pidB] = await Promise.all([a, b].map(client => one(client, 'select pg_backend_pid() r')));
  const pending = second(b).then(value => ({ value }), error => ({ error: error.message }));
  let blocked = false;
  for (let i = 0; i < 400 && !blocked; i++) {
    blocked = (await one(db, 'select pg_blocking_pids($1) r', [pidB])).includes(pidA);
    if (!blocked) await new Promise(resolve => setTimeout(resolve, 5));
  }
  await a.query(end);
  const result = await pending;
  assert.ok(blocked, 'the second call really waits for the first');
  return result;
}
/** nothing at all was written by a refused call */
async function unchanged(call, pattern) {
  const kept = [await history(), await sources(), await state(db)];
  await assert.rejects(call(), pattern);
  assert.deepEqual([await history(), await sources(), await state(db)], kept);
}

before(async () => {
  cluster = await startPushCluster('accounting-guard', { bare: true });
  db = { query: (sql, params) => cluster.admin.query(sql, params), exec: sql => cluster.admin.query(sql) };
  await db.exec('create role postgres superuser');
  await install(db);
  const split = '20261116163616_payroll_2026_10_special_settlement.sql', shared = read('supabase/migrations/' + split);
  await db.exec(shared.slice(shared.indexOf('create table public.payroll_employee_payment_allocations'), shared.indexOf('create table public.payroll_special_settlement_requests')));
  for (const name of ['payroll_refresh_payment_tax_totals_v1', 'ledger_project_payroll_payment_group_v1', 'payroll_cancel_employee_payment_v3']) await db.exec(definition(split, name));
  await db.exec(read('supabase/migrations/20261217155405_payroll_bulk_payment.sql'));
  await db.exec(SOURCES);
  await db.exec(read('supabase/migrations/20261222144500_payroll_accounting_confirmation.sql'));
  // Before the guard: the old function works, and the new application's call does not exist, so it saves nothing.
  const user = await employee(), args = await request([user], [`${user.id}:none`]);
  await assert.rejects(confirm(db, args), error => error.code === '42883');
  assert.equal((await history()).length, 0);
  const result = await one(db, 'select payroll_confirm_accounting_v1($1,$2,$3,$4,$5,$6) r', args.slice(0, 6));
  before26 = { user, args, result, rows: await history(), sources: await sources(), state: await state(db) };
  await db.exec(GUARD);
  [a, b, ...storm] = await Promise.all(Array.from({ length: 10 }, () => cluster.connect(null)));
  for (const client of [a, b, ...storm]) await client.query("set statement_timeout='15s'; set deadlock_timeout='100ms'");
}, { timeout: 60000 });
after(async () => { await cluster?.stop(); });
afterEach(async () => {
  for (const client of [a, b]) await client.query('rollback');
  await db.query('select pg_stat_force_next_flush()'); await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(Number(await one(db, 'select deadlocks r from pg_stat_database where datname=current_database()')), 0, 'no deadlock');
});

test('the migration keeps every row and right, and the previous application can only read stored results back', async () => {
  assert.deepEqual([await history(), await sources(), await state(db)], [before26.rows, before26.sources, before26.state]);
  const { rows } = await db.query("select pg_get_function_identity_arguments(oid) args, prosecdef, proconfig, provolatile, has_function_privilege('service_role',oid,'execute') service, has_function_privilege('anon',oid,'execute') anon, has_function_privilege('authenticated',oid,'execute') signed from pg_proc where proname='payroll_confirm_accounting_v1'");
  assert.equal(rows.length, 1, 'no second overload');
  assert.deepEqual({ ...rows[0], args: rows[0].args.split(', ').length }, { args: 7, prosecdef: true, proconfig: ['search_path=pg_catalog, public'], provolatile: 'v', service: true, anon: false, signed: false });
  for (const table of ['payroll_accounting_confirmations', 'payroll_accounting_sources']) for (const right of ['insert', 'update', 'delete']) {
    assert.equal(await one(db, `select has_table_privilege('service_role','${table}','${right}') r`), false);
  }
  const old = args => one(db, 'select payroll_confirm_accounting_v1($1,$2,$3,$4,$5,$6) r', args.slice(0, 6));
  assert.deepEqual(await old(before26.args), before26.result, 'a result stored before the migration');
  const user = await employee();
  await unchanged(async () => old(await request([user], null)), /PAYROLL_ACCOUNTING_REFRESH_REQUIRED/);
  for (const bases of [{}, [1], ['x'], [`${user.id}:none; drop`], [`${user.id}`]]) await unchanged(async () => confirm(db, await request([user], bases)), /PAYROLL_ACCOUNTING_INVALID/);
  await unchanged(async () => confirm(db, await request([user], [])), changed);
  await unchanged(async () => one(db, 'select payroll_confirm_accounting_v1($1,$2,$3,$4,$5,$6,$7) r', (await request([user], [`${user.id}:none`])).with(5, 999)), /PAYROLL_/);
});

test('two different requests at once: one is stored, the other is refused, whichever comes first', async () => {
  for (const swap of [false, true]) {
    const user = await employee(), requests = [await request([user], [`${user.id}:none`]), await request([user], [`${user.id}:none`], { content: other })];
    if (swap) requests.reverse();
    const result = await race(client => confirm(client, requests[0]), client => confirm(client, requests[1]));
    assert.match(result.error, changed);
    assert.deepEqual([(await latest(user)).request_id, (await history()).filter(row => Number(row.user_id) === user.id).length], [requests[0][0], 1]);
  }
  // The first one rolls back: the second is not refused for something that never happened.
  const user = await employee(), kept = await request([user], [`${user.id}:none`], { content: other }), lost = await request([user], [`${user.id}:none`]);
  assert.ok((await race(client => confirm(client, lost), client => confirm(client, kept), 'rollback')).value);
  assert.equal((await latest(user)).request_id, kept[0]);
  // Ten connections at once, first with nothing confirmed and then all replacing the same confirmation.
  for (let round = 0; round < 5; round++) {
    const target = await employee();
    for (let step = 0; step < 2; step++) {
      const seen = await base(target), calls = await Promise.all([a, b, ...storm].map(() => request([target], [seen])));
      const results = await Promise.allSettled([a, b, ...storm].map((client, index) => confirm(client, calls[index])));
      assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
      assert.ok(results.filter(item => item.status === 'rejected').every(item => changed.test(item.reason.message)));
    }
    assert.deepEqual((await history()).filter(row => Number(row.user_id) === target.id).map(row => row.end_reason), ['replaced', null]);
  }
});

test('an older request that arrives after a newer one, or after a revocation, changes nothing', async () => {
  const user = await employee(), old = await request([user], [`${user.id}:none`]);
  const newer = await store(user, { content: other });
  await unchanged(() => confirm(db, old), changed);
  await revoke(db, newer.id);
  await unchanged(() => confirm(db, old), changed);
  assert.equal(await base(user), `${user.id}:${newer.id}:revoked`);
  await store(user);
  // The revocation is still open while the request arrives, and the other way round.
  const active = await latest(user), replacing = await request([user], [await base(user)], { content: other });
  assert.match((await race(client => revoke(client, active.id), client => confirm(client, replacing))).error, changed);
  const again = await store(user), next = await request([user], [await base(user)], { content: other });
  assert.match((await race(client => confirm(client, next), client => revoke(client, again.id))).error, /PAYROLL_ACCOUNTING_NOT_CONFIRMED/);
  assert.deepEqual([(await latest(user)).request_id, (await latest(user)).ended_at], [next[0], null]);
});

test('a new document version ends only the confirmations its sender saw, or nothing is saved', async () => {
  const [x, y, z] = [await employee(), await employee(), await employee()], source = version => doc('sheet-guard', version), statement = true;
  await store(x, { source: source('v1'), statement }); await store(y, { source: source('v1'), statement });
  const seen = [await base(x), await base(y)], v2 = () => request([x], seen, { source: source('v2'), statement });
  // z was confirmed from the old version meanwhile and is not named.
  await store(z, { source: source('v1'), statement });
  await unchanged(async () => confirm(db, await v2()), changed);
  await revoke(db, (await latest(z)).id);
  // y is replaced or revoked while the new version waits for the lock.
  const replaceY = await request([y], [await base(y)], { source: source('v1'), statement, content: other }), first = await v2();
  assert.match((await race(client => confirm(client, replaceY), client => confirm(client, first))).error, changed);
  assert.deepEqual([(await latest(x)).ended_at, (await latest(y)).request_id], [null, replaceY[0]]);
  const newY = await latest(y), second = await request([x], [await base(x), await base(y)], { source: source('v2'), statement });
  assert.match((await race(client => revoke(client, newY.id), client => confirm(client, second))).error, changed);
  await store(y, { source: source('v1'), statement });
  // Seen as it is: y is sent back, and a late save of y from the old version is refused.
  const lateY = await request([y], [await base(y)], { source: source('v1'), statement, content: other }), third = await request([x], [await base(x), await base(y)], { source: source('v2'), statement });
  const result = await race(client => confirm(client, third), client => confirm(client, lateY));
  assert.match(result.error, changed);
  assert.deepEqual([(await latest(y)).end_reason, (await latest(x)).request_id], ['source_superseded', third[0]]);
  await unchanged(async () => confirm(db, await request([y], [await base(y)], { source: source('v1'), statement })), /PAYROLL_ACCOUNTING_SOURCE_OUTDATED/);
  // Several employees in one request: one changed employee refuses all of them.
  await store(y, { source: source('v2'), statement });
  const pair = await request([x, y], [await base(x), await base(y)], { source: source('v2'), statement });
  await revoke(db, (await latest(y)).id);
  await unchanged(() => confirm(db, pair), changed);
});

test('the same request twice at once, and after a lost answer, is one confirmation with one result', async () => {
  const user = await employee(), args = await request([user], [`${user.id}:none`]);
  const [first, second] = await Promise.all([confirm(a, args), confirm(b, args)]);
  assert.deepEqual(first, second);
  const waiting = await request([user], [await base(user)], { content: other });
  assert.equal((await race(client => confirm(client, waiting), client => confirm(client, waiting))).value.requestId, waiting[0]);
  const rows = (await history()).filter(row => Number(row.user_id) === user.id);
  assert.deepEqual(rows.map(row => row.end_reason), ['replaced', null]);
  // Read back after the state moved on, also by a caller without the new argument; other content or person is refused.
  await revoke(db, rows[1].id);
  const kept = await history();
  assert.deepEqual([await confirm(db, args), await confirm(db, args.with(6, null))], [first, first]);
  await assert.rejects(confirm(db, args.with(1, 'b'.repeat(64))), /PAYROLL_ACCOUNTING_REQUEST_CONFLICT/);
  assert.deepEqual(await history(), kept);
});

test('payment, cancellation and confirmation cannot overtake each other', async () => {
  const people = [await employee(), await employee(), await employee(), await employee()], [p, q, r] = people;
  const snapshot = async user => {
    const value = await evidence(db, user.id), row = await latest(user);
    return { ...value, accountingConfirmation: { id: Number(row.id), sourceHash: row.app_source_hash, sourceState: (await states([user.id]))[user.id] } };
  };
  const payNow = (client, user, value) => pay(client, user.id, roster(people), { snapshot: value });
  for (const user of [p, q, r]) await store(user);
  // The payment commits first: the waiting replacement is refused and the paid row stays.
  const replaceP = await request([p], [await base(p)], { content: other }), paidP = await snapshot(p);
  assert.match((await race(client => payNow(client, p, paidP), client => confirm(client, replaceP))).error, /PAYROLL_EMPLOYEE_ALREADY_PAID/);
  assert.ok((await latest(p)).paid_payment_id);
  // The replacement commits first: the payment of the old confirmation is refused.
  const replaceQ = await request([q], [await base(q)], { content: other }), paidQ = await snapshot(q);
  assert.match((await race(client => confirm(client, replaceQ), client => payNow(client, q, paidQ))).error, /PAYROLL_ACCOUNTING_MISMATCH/);
  assert.equal((await latest(q)).paid_payment_id, null);
  // A cancellation in progress: a request prepared before it is refused; one that saw it is stored.
  const batch = (await state(db)).payroll_payment_batches[0].id, cancel = (client, user) => client.query("select payroll_cancel_employee_payment_v3($1,$2,'race',1)", [batch, user.id]);
  const beforeCancel = await request([p], [await base(p)]);
  assert.match((await race(client => cancel(client, p), client => confirm(client, beforeCancel))).error, changed);
  assert.equal(await base(p), `${p.id}:${(await latest(p)).id}:payment_cancelled`);
  // Before the payment, paid and cancelled: an old request does not come back to life.
  await unchanged(() => confirm(db, replaceP), changed);
  await store(p);
  // A confirmation that waits for a cancellation that is rolled back finds the payment.
  await payNow(db, r, await snapshot(r));
  const replaceR = await request([r], [await base(r)]);
  assert.match((await race(client => cancel(client, r), client => confirm(client, replaceR), 'rollback')).error, /PAYROLL_EMPLOYEE_ALREADY_PAID/);
  // A paid confirmation read from an old document version is neither named nor ended.
  const kept = await latest(r);
  await store(q, { source: doc('exception', 'v2') });
  assert.deepEqual(await latest(r), kept);
});
