import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { install, read, definition, newEmployee, evidence, roster, pay, cancel, closeMonth, state, MONTH, PAY_DATE } from './helpers/payroll-batch-safety-fixture.mjs';

const split = '20261116163616_payroll_2026_10_special_settlement.sql';
const migration = read('supabase/migrations/20261222144500_payroll_accounting_confirmation.sql');
const amount = 4129032, sourceHash = 'a'.repeat(64);
const document = { sourceId: 'sheet-1', sourceVersion: 'rev-7', sourceFingerprint: '', directorInsuranceAmount: 0 };
const amounts = { employeeInsuranceAmount: 100000, employerInsuranceAmount: 200000, employeePitAmount: 29032, companyPitAmount: 5000, netAmount: 4000000 };

async function setup({ before, db = new PGlite({ extensions: { btree_gist } }) } = {}) {
  await install(db);
  const shared = read('supabase/migrations/' + split);
  await db.exec(shared.slice(shared.indexOf('create table public.payroll_employee_payment_allocations'), shared.indexOf('create table public.payroll_special_settlement_requests')));
  for (const name of ['payroll_refresh_payment_tax_totals_v1', 'ledger_project_payroll_payment_group_v1', 'payroll_cancel_employee_payment_v3']) await db.exec(definition(split, name));
  await db.exec(read('supabase/migrations/20261217155405_payroll_bulk_payment.sql'));
  const kept = await before?.(db);
  const snapshot = await state(db);
  await db.exec(migration);
  assert.deepEqual(await state(db), snapshot, 'the migration changes no existing row');
  return { db, kept };
}
const row = (user, extra = {}) => ({ userId: user.id, basis: 'statement', sourceRef: user.name, approvalReference: '', appSourceHash: sourceHash,
  app: { preInsurancePayoutAmount: amount, advanceAmount: 0, employeeInsuranceAmount: 90000, employerInsuranceAmount: 180000, employeePitAmount: null, companyPitAmount: null, netAmount: null },
  ...amounts, differenceReason: '', ...extra });
const confirm = (db, rows, { source = document, id = randomUUID(), hash = 'b'.repeat(64), month = MONTH, actor = 1 } = {}) =>
  db.query('select payroll_confirm_accounting_v1($1,$2,$3,$4,$5,$6) r', [id, hash, month, JSON.stringify(source), JSON.stringify(rows), actor]).then(result => result.rows[0].r);
const active = (db, id) => db.query('select * from payroll_accounting_confirmations where user_id=$1 and ended_at is null', [id]).then(result => result.rows[0]);
async function confirmedSnapshot(db, id, values = amounts, patch = {}) {
  const snapshot = await evidence(db, id);
  Object.assign(snapshot.employee.amounts, { employeeInsuranceDeductionAmount: values.employeeInsuranceAmount, employerInsuranceAmount: values.employerInsuranceAmount });
  Object.assign(snapshot.employee.tax, { employeePitDeductionAmount: values.employeePitAmount, companyPitAmount: values.companyPitAmount });
  snapshot.accountingConfirmation = { id: Number((await active(db, id))?.id ?? 0), sourceHash, ...patch };
  return snapshot;
}
const payConfirmed = async (db, user, users, options = {}) => pay(db, user.id, roster(users), { snapshot: await confirmedSnapshot(db, user.id), amount: amounts.netAmount, ...options });

test('unconfirmed employees cannot be paid individually or in bulk, and nothing is written', async () => {
  const { db } = await setup();
  try {
    const a = await newEmployee(db, 'raw-a');
    await assert.rejects(pay(db, a.id, roster([a])), /PAYROLL_ACCOUNTING_NOT_CONFIRMED/);
    const payment = { userId: a.id, calculationSnapshot: await evidence(db, a.id), calculationHash: sourceHash, calculatedNetAmount: amount,
      actualPaidAmount: amount, differenceReason: '', allocations: [{ paymentDate: PAY_DATE, fundAccountId: 1, amount }] };
    await assert.rejects(db.query("select payroll_pay_bulk_v1($1,$2,$3,'[]',1,'fixture','{}',0,$4,$5)",
      [MONTH, JSON.stringify(roster([a])), JSON.stringify([payment]), randomUUID(), 'b'.repeat(64)]), /PAYROLL_ACCOUNTING_NOT_CONFIRMED/);
    assert.equal((await state(db)).payroll_payment_batches.length, 0);
  } finally { await db.close(); }
});

test('confirmed amounts, not the APP estimate, reach the batch totals, company cost and ledger', async () => {
  const { db } = await setup();
  try {
    const a = await newEmployee(db, 'ok-a'), b = await newEmployee(db, 'ok-b');
    const source = { ...document, directorInsuranceAmount: 700000 };
    assert.equal((await confirm(db, [row(a), row(b)], { source })).confirmedCount, 2);
    const payOne = async (user, { values, patch, net = amounts.netAmount, actual = net, reason = null, director = 700000 } = {}) =>
      db.query(`select payroll_pay_employee_v3($1,$2,$3,$4,'h',$5,$6,$7,$8,1,1,'monthly-payroll-v12','{}',$9) r`,
        [MONTH, JSON.stringify(roster([a, b])), user.id, JSON.stringify(await confirmedSnapshot(db, user.id, values, patch)), net, actual, reason, PAY_DATE, director]);
    // The stored snapshot must equal the confirmation: other amounts, IDs or another director total are refused.
    await assert.rejects(payOne(a, { values: { ...amounts, employeePitAmount: 0 } }), /PAYROLL_ACCOUNTING_MISMATCH/);
    await assert.rejects(payOne(a, { patch: { id: 999 } }), /PAYROLL_ACCOUNTING_MISMATCH/);
    await assert.rejects(payOne(a, { patch: { sourceHash: 'c'.repeat(64) } }), /PAYROLL_ACCOUNTING_MISMATCH/);
    await assert.rejects(payOne(a, { net: amount }), /PAYROLL_ACCOUNTING_MISMATCH/);
    await assert.rejects(payOne(a, { director: 0 }), /PAYROLL_ACCOUNTING_MISMATCH/);
    // Actual paid differs from the confirmed net: both are kept, with the reason.
    await payOne(a, { actual: 4000100, reason: 'rounded transfer' });
    await payOne(b);
    const saved = await state(db), batch = saved.payroll_payment_batches[0];
    assert.equal(batch.status, 'completed');
    assert.deepEqual([batch.employee_insurance_total, batch.employer_insurance_total, batch.employee_pit_total, batch.company_pit_total, batch.actual_paid_total, batch.difference_total].map(Number),
      [200000, 400000, 58064, 10000, 8000100, 100]);
    assert.equal(Number(batch.actual_company_cost_total), 8000100 + 200000 + 400000 + 58064 + 10000 + 700000);
    assert.ok(saved.ledger_transactions.some(item => item.source_type === 'payroll_completed_batch'));
    const paid = saved.payroll_employee_payments.find(item => Number(item.user_id) === Number(a.id));
    assert.deepEqual([paid.calculated_net_amount, paid.actual_paid_amount, paid.difference_amount].map(Number), [4000000, 4000100, 100]);
    const stored = await active(db, a.id);
    assert.equal(Number(stored.paid_payment_id), Number(paid.id));
    assert.equal(stored.app_amounts.netAmount, null, 'an undetermined APP tax is stored as null, not 0');
    await assert.rejects(confirm(db, [row(a)], { source }), /PAYROLL_BATCH_COMPLETED/);
  } finally { await db.close(); }
});

test('cancellation ends the confirmation, and paying again requires a new one', async () => {
  const { db } = await setup();
  try {
    const a = await newEmployee(db, 'again-a'), b = await newEmployee(db, 'again-b');
    await confirm(db, [row(a)]);
    await payConfirmed(db, a, [a, b]);
    const used = await active(db, a.id);
    await assert.rejects(confirm(db, [row(a)]), /PAYROLL_EMPLOYEE_ALREADY_PAID/);
    await assert.rejects(db.query('select payroll_revoke_accounting_v1($1,$2,$3,1)', [MONTH, used.id, 'late']), /PAYROLL_EMPLOYEE_ALREADY_PAID/);
    await cancel(db, a.id);
    const ended = (await db.query('select * from payroll_accounting_confirmations where id=$1', [used.id])).rows[0];
    assert.equal(ended.end_reason, 'payment_cancelled');
    assert.ok(ended.paid_payment_id, 'the evidence of the cancelled payment stays');
    await assert.rejects(payConfirmed(db, a, [a, b]), /PAYROLL_ACCOUNTING_NOT_CONFIRMED/);
    await confirm(db, [row(a)]);
    await payConfirmed(db, a, [a, b]);
    assert.notEqual((await active(db, a.id)).id, used.id);
  } finally { await db.close(); }
});

test('blank, unexplained, unmapped or duplicate values are refused; an explicit 0 is a confirmed amount', async () => {
  const { db } = await setup();
  try {
    const a = await newEmployee(db, 'zero-a'), b = await newEmployee(db, 'zero-b');
    for (const key of Object.keys(amounts)) await assert.rejects(confirm(db, [row(a, { [key]: null })]), /PAYROLL_ACCOUNTING_INVALID/, key);
    for (const bad of [{ sourceRef: ' ' }, { basis: 'exception' }, { appSourceHash: 'x' }, { employeePitAmount: -1 }, { basis: 'other' }]) {
      await assert.rejects(confirm(db, [row(a, bad)]), /PAYROLL_ACCOUNTING_INVALID/, JSON.stringify(bad));
    }
    await assert.rejects(confirm(db, [row(a)], { source: { ...document, sourceVersion: '' } }), /PAYROLL_ACCOUNTING_INVALID/);
    await assert.rejects(confirm(db, [row(a)], { source: { ...document, directorInsuranceAmount: null } }), /PAYROLL_ACCOUNTING_INVALID/);
    await assert.rejects(confirm(db, [row(a, { netAmount: 4000001 })]), /PAYROLL_ACCOUNTING_REASON_REQUIRED/);
    await assert.rejects(confirm(db, [row(a), row(a)]), /PAYROLL_ACCOUNTING_INVALID/);
    await assert.rejects(confirm(db, [row(a), row(b, { sourceRef: 'ZERO-A' })]), /PAYROLL_ACCOUNTING_SOURCE_REF_DUPLICATE/);
    await assert.rejects(confirm(db, [row(a)], { month: '2026-10-01' }), /PAYROLL_SPECIAL_SETTLEMENT_COMPLETED/);
    await assert.rejects(confirm(db, [row(a)], { month: '2999-01-01' }), /PAYROLL_MONTH_NOT_CLOSED/);
    await assert.rejects(confirm(db, [row(a)], { actor: Number(b.id) }), /./, 'staff cannot confirm');
    assert.equal(Number((await db.query('select count(*) n from payroll_accounting_sources')).rows[0].n), 0, 'a refused request leaves nothing');
    const zero = { employeeInsuranceAmount: 0, employerInsuranceAmount: 0, employeePitAmount: 0, companyPitAmount: 0, netAmount: amount };
    await confirm(db, [row(a, { ...zero, basis: 'exception', sourceRef: '', approvalReference: 'Owner 12-10' })], { source: { directorInsuranceAmount: 0 } });
    await pay(db, a.id, roster([a, b]), { snapshot: await confirmedSnapshot(db, a.id, zero) });
    assert.equal(Number((await active(db, a.id)).employee_pit_amount), 0);
  } finally { await db.close(); }
});

test('retries replay, replacements keep history, and one month keeps one director amount', async () => {
  const { db } = await setup();
  try {
    const a = await newEmployee(db, 'rep-a'), b = await newEmployee(db, 'rep-b'), id = randomUUID();
    const first = await confirm(db, [row(a)], { id });
    assert.deepEqual(await confirm(db, [row(a)], { id }), first);
    await assert.rejects(confirm(db, [row(a)], { id, hash: 'd'.repeat(64) }), /PAYROLL_ACCOUNTING_REQUEST_CONFLICT/);
    assert.equal(Number((await db.query('select count(*) n from payroll_accounting_confirmations')).rows[0].n), 1);
    await assert.rejects(confirm(db, [row(b)], { source: { ...document, directorInsuranceAmount: 5 } }), /PAYROLL_ACCOUNTING_DIRECTOR_CONFLICT/);
    await confirm(db, [row(a, { netAmount: 3999999, differenceReason: 'statement rounding' })]);
    assert.deepEqual((await db.query('select end_reason from payroll_accounting_confirmations order by id')).rows.map(item => item.end_reason), ['replaced', null]);
    const current = await active(db, a.id);
    await assert.rejects(db.query('select payroll_revoke_accounting_v1($1,$2,$3,1)', [MONTH, current.id, ' ']), /PAYROLL_ACCOUNTING_INVALID/);
    await db.query('select payroll_revoke_accounting_v1($1,$2,$3,1)', [MONTH, current.id, 'wrong file']);
    await assert.rejects(payConfirmed(db, a, [a, b]), /PAYROLL_ACCOUNTING_NOT_CONFIRMED/);
    await assert.rejects(db.query('select payroll_revoke_accounting_v1($1,$2,$3,1)', [MONTH, current.id, 'twice']), /PAYROLL_ACCOUNTING_NOT_CONFIRMED/);
  } finally { await db.close(); }
});

test('payments made before the migration stay untouched while the same batch continues, and can be cancelled', async () => {
  const paidBefore = prefix => async db => {
    const a = await newEmployee(db, prefix + '-a'), b = await newEmployee(db, prefix + '-b');
    await pay(db, a.id, roster([a, b]));
    return [a, b];
  };
  const find = (saved, user) => saved.payroll_employee_payments.find(item => Number(item.user_id) === Number(user.id));
  const { db, kept: [a, b] } = await setup({ before: paidBefore('old') });
  try {
    const before = find(await state(db), a);
    await confirm(db, [row(b)]);
    await payConfirmed(db, b, [a, b]);
    const saved = await state(db);
    assert.deepEqual(find(saved, a).calculation_snapshot, before.calculation_snapshot);
    assert.equal(find(saved, a).actual_paid_amount, before.actual_paid_amount);
    assert.equal(saved.payroll_payment_batches[0].status, 'completed');
  } finally { await db.close(); }
  const legacy = await setup({ before: paidBefore('undo') });
  try {
    await cancel(legacy.db, legacy.kept[0].id);
    assert.equal(find(await state(legacy.db), legacy.kept[0]).payment_status, 'unpaid');
  } finally { await legacy.db.close(); }
});

test('a closed ledger month does not block confirming, and API roles cannot write the tables', async () => {
  const { db } = await setup();
  try {
    const a = await newEmployee(db, 'role-a');
    await closeMonth(db);
    await confirm(db, [row(a)]);
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const allowed = async (kind, name, privilege) => (await db.query(`select has_${kind}_privilege($1,$2,$3) ok`, [role, name, privilege])).rows[0].ok;
      for (const table of ['payroll_accounting_sources', 'payroll_accounting_confirmations']) {
        for (const privilege of ['insert', 'update', 'delete']) assert.equal(await allowed('table', table, privilege), false, `${role} ${table} ${privilege}`);
        assert.equal(await allowed('table', table, 'select'), role === 'service_role');
      }
      for (const signature of ['payroll_confirm_accounting_v1(uuid,text,date,jsonb,jsonb,bigint)', 'payroll_revoke_accounting_v1(date,bigint,text,bigint)']) {
        assert.equal(await allowed('function', signature, 'execute'), role === 'service_role');
      }
    }
  } finally { await db.close(); }
});

test('real sessions: a payment waits for a concurrent revocation and then fails; duplicate confirmations keep one row', {
  skip: !process.env.BABA_PAYROLL_BULK_PG_PORT,
}, async () => {
  const { default: pg } = await import('pg');
  const connect = () => new pg.Client({ host: '127.0.0.1', port: Number(process.env.BABA_PAYROLL_BULK_PG_PORT), user: 'postgres', database: 'payroll_bulk_isolated' });
  const first = connect(), second = connect();
  try {
    await Promise.all([first.connect(), second.connect()]);
    const db = { exec: sql => first.query(sql), query: (...args) => first.query(...args) };
    await setup({ db });
    const a = await newEmployee(db, 'real-a'), b = await newEmployee(db, 'real-b');
    a.id = Number(a.id); b.id = Number(b.id);
    const id = randomUUID();
    const [one, two] = await Promise.all([confirm(first, [row(a)], { id }), confirm(second, [row(a)], { id })]);
    assert.deepEqual(one, two);
    assert.equal(Number((await db.query('select count(*) n from payroll_accounting_confirmations')).rows[0].n), 1);
    const current = await active(db, a.id), snapshot = await confirmedSnapshot(db, a.id);
    await first.query('begin');
    await first.query('select payroll_revoke_accounting_v1($1,$2,$3,1)', [MONTH, current.id, 'race']);
    let settled = false;
    const paying = pay(second, a.id, roster([a, b]), { snapshot, amount: amounts.netAmount }).then(() => 'paid', error => error.message).finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(settled, false, 'the payment waits on the month lock');
    await first.query('commit');
    assert.match(await paying, /PAYROLL_ACCOUNTING_NOT_CONFIRMED/);
    assert.equal((await state(db)).payroll_payment_batches.length, 0);
  } finally { await Promise.allSettled([first.end(), second.end()]); }
});
