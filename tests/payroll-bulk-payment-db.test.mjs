import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { install, read, definition, newEmployee, evidence, roster, pay, cancel, closeMonth, state, MONTH, PAY_DATE } from './helpers/payroll-batch-safety-fixture.mjs';

const splitMigration = '20261116163616_payroll_2026_10_special_settlement.sql';
const bulkMigration = 'supabase/migrations/20261217155405_payroll_bulk_payment.sql';
const amount = 4129032;
const nextDate = '2026-10-03';
const allocation = (amount, paymentDate = PAY_DATE, fundAccountId = 1) => ({ paymentDate, fundAccountId, amount });
const residual = (amount, paymentDate = PAY_DATE, fundAccountId = 1) => ({
  ...allocation(amount, paymentDate, fundAccountId), reason: 'Bank rounding fixture',
});

async function setup(db = new PGlite({ extensions: { btree_gist } })) {
  await install(db);
  const shared = read('supabase/migrations/' + splitMigration);
  await db.exec(shared.slice(shared.indexOf('create table public.payroll_employee_payment_allocations'), shared.indexOf('create table public.payroll_special_settlement_requests')));
  for (const name of ['payroll_refresh_payment_tax_totals_v1', 'ledger_project_payroll_payment_group_v1', 'payroll_cancel_employee_payment_v3']) {
    await db.exec(definition(splitMigration, name));
  }
  const before = await state(db);
  await db.exec(read(bulkMigration));
  assert.deepEqual(await state(db), before, 'the migration preserves all preexisting rows');
  return db;
}

async function payment(db, user, actual = amount, allocations = [allocation(actual)]) {
  return { userId: user.id, calculationSnapshot: await evidence(db, user.id), calculationHash: 'a'.repeat(64),
    calculatedNetAmount: amount, actualPaidAmount: actual, differenceReason: actual !== amount ? 'Statement amount' : '', allocations };
}

const bulk = (db, targets, payments, { residuals = [], actor = 1, id = randomUUID(), hash = 'b'.repeat(64), month = MONTH } = {}) =>
  db.query("select payroll_pay_bulk_v1($1,$2,$3,$4,$5,'fixture-engine','{}',0,$6,$7) r",
    [month, JSON.stringify(targets), JSON.stringify(payments), JSON.stringify(residuals), actor, id, hash]).then(result => result.rows[0].r);

async function saved(db) {
  return { ...await state(db), ...Object.fromEntries(await Promise.all(
    ['payroll_employee_payment_allocations', 'payroll_payment_group_residuals', 'payroll_bulk_payment_requests', 'ledger_month_closures']
      .map(async table => [table, (await db.query(`select * from ${table} order by 1`)).rows]),
  )) };
}

const groups = result => result.ledgerPaymentGroups.map(group => [group.status, Number(group.amount)]);
const movementSum = snapshot => snapshot.ledger_movements.reduce((sum, row) => sum + Number(row.amount), 0);

test('all employees paid in a single group, one ledger booking and one company cost, receipt idempotency', async () => {
  const db = await setup();
  try {
    const a = await newEmployee(db, 'all-a'), b = await newEmployee(db, 'all-b');
    const payments = [await payment(db, a), await payment(db, b, amount + 20)];
    const id = randomUUID();
    const result = await bulk(db, roster([a, b]), payments, { id, residuals: [residual(1)] });
    assert.equal(result.status, 'completed');
    assert.equal(result.paidCount, 2);
    assert.deepEqual(groups(result), [['created', 2 * amount + 21]]);
    const after = await saved(db);
    assert.equal(after.ledger_transactions.filter(t => t.source_type === 'payroll_payment_group').length, 1);
    assert.equal(after.ledger_transactions.filter(t => t.source_type === 'payroll_payment_group_reversal').length, 0);
    assert.equal(after.ledger_transactions.filter(t => t.source_type === 'payroll_completed_batch').length, 1);
    assert.equal(after.payroll_payment_audit_logs.filter(audit => audit.action === 'batch_completed').length, 1);
    assert.equal(Number(after.payroll_payment_audit_logs.find(audit => audit.action === 'batch_completed').after_snapshot.actual_company_cost_total), 2 * amount + 21);
    assert.equal(Number(after.payroll_payment_batches[0].actual_company_cost_total), 2 * amount + 21);
    assert.equal(Number(after.payroll_payment_batches[0].actual_paid_total), 2 * amount + 20);
    assert.equal(movementSum(after), -(2 * amount + 21));
    assert.equal(after.payroll_employee_payments[1].difference_reason, 'Statement amount');
    assert.deepEqual(after.payroll_bulk_payment_requests[0].result, result, 'committed receipt available even after completed batch');
    assert.deepEqual(await bulk(db, roster([a, b]), payments, { id, residuals: [residual(1)] }), result);
    await assert.rejects(bulk(db, roster([a, b]), payments, { id, hash:'c'.repeat(64) }), /PAYROLL_BULK_REQUEST_CONFLICT/);
    await assert.rejects(bulk(db, roster([a,b]), payments), /PAYROLL_BATCH_COMPLETED/);
    await assert.rejects(cancel(db, a.id), /PAYROLL_BATCH_COMPLETED/);
    assert.deepEqual(await saved(db), after);
  } finally { await db.close(); }
});

test('partial roster, split in full over accounts and dates, additional group leaves original residual and cancel handles allocations', async () => {
  const db = await setup();
  try {
    const a = await newEmployee(db, 'split-a'), b = await newEmployee(db, 'split-b'), c = await newEmployee(db, 'split-c');
    const targets = roster([a,b,c]);
    const first = await bulk(db, targets, [await payment(db, a, amount,
      [allocation(1000000), allocation(amount-1000000,nextDate,2)])], { residuals:[residual(1)] });
    assert.equal(first.status, 'paying');
    assert.deepEqual(groups(first), [['created',1000001],['created',amount-1000000]]);
    const before = await saved(db);
    assert.equal(before.payroll_employee_payments.filter(row => row.payment_status === 'unpaid').length, 2);
    assert.equal(before.payroll_employee_payment_allocations.length, 2);
    await assert.rejects(bulk(db, targets, [await payment(db,b)], {residuals:[residual(1)]}), /PAYROLL_BULK_RESIDUAL_EXISTS/);
    assert.deepEqual(await saved(db),before);
    const second = await bulk(db, targets, [await payment(db,b)]);
    assert.deepEqual(groups(second), [['rebooked',amount+1000001]]);
    assert.deepEqual((await saved(db)).payroll_payment_group_residuals,before.payroll_payment_group_residuals);
    assert.equal((await cancel(db,a.id)).ledgerPaymentGroups.length,2);
    const cancelled = await saved(db);
    assert.ok(cancelled.payroll_employee_payment_allocations.every(row => row.status === 'cancelled'));
    assert.equal(movementSum(cancelled), -(amount+1));
    assert.equal(Number(cancelled.payroll_payment_batches[0].actual_company_cost_total), amount+1);
    assert.deepEqual(cancelled.payroll_payment_group_residuals,before.payroll_payment_group_residuals);
    assert.equal((await pay(db,c.id,targets)).status, 'paying', 'legacy unsplit payment still works');
    assert.equal((await pay(db,a.id,targets)).status, 'completed', 'cancelled allocations do not shadow later payment');
    assert.equal((await saved(db)).ledger_transactions.filter(t=>t.source_type==='payroll_completed_batch').length,1);
  } finally { await db.close(); }
});

test('last paid employee cannot leave a positive residual in one leg of a split payment', async () => {
  const db = await setup();
  try {
    const a=await newEmployee(db,'orphan-a'), b=await newEmployee(db,'orphan-b'), c=await newEmployee(db,'orphan-c');
    const targets=roster([a,b,c]);
    await bulk(db,targets,[
      await payment(db,a,amount,[allocation(1000000),allocation(amount-1000000,nextDate,2)]),
      await payment(db,b),
    ],{residuals:[residual(1,nextDate,2)]});
    await closeMonth(db);
    const before=await saved(db);
    assert.equal(movementSum(before),-(2*amount+1));
    assert.equal(Number(before.payroll_payment_batches[0].actual_company_cost_total),2*amount+1);
    await assert.rejects(cancel(db,a.id),/PAYROLL_CANCEL_RESIDUAL_CONFLICT/);
    assert.deepEqual(await saved(db),before, 'both split legs and the existing closed snapshot stay intact');
  } finally { await db.close(); }
});

for (const rounding of [-500,-501]) {
  test(`cancellation rejects ${rounding+500 === 0 ? 'zero' : 'negative'} group withdrawal when a paid employee remains`, async () => {
    const db=await setup();
    try {
      const a=await newEmployee(db,'negative-a'), b=await newEmployee(db,'negative-b'), c=await newEmployee(db,'negative-c');
      const targets=roster([a,b,c]);
      const original=await bulk(db,targets,[await payment(db,a),await payment(db,b,500)],{residuals:[residual(rounding)]});
      assert.deepEqual(groups(original),[['created',amount+500+rounding]]);
      const before=await saved(db);
      await assert.rejects(cancel(db,a.id),/PAYROLL_CANCEL_RESIDUAL_CONFLICT/);
      assert.deepEqual(await saved(db),before);
      const cancelled=await cancel(db,b.id);
      assert.deepEqual(groups(cancelled),[['rebooked',amount+rounding]]);
      const after=await saved(db);
      assert.equal(movementSum(after),-(amount+rounding));
      assert.equal(Number(after.payroll_payment_batches[0].actual_company_cost_total),amount+rounding);
      assert.deepEqual(after.payroll_payment_group_residuals,before.payroll_payment_group_residuals);
    } finally { await db.close(); }
  });
}

test('validation, leg failure and second ledger projection failure roll back the whole request', async () => {
  const db = await setup();
  try {
    const a = await newEmployee(db,'rollback-a'), b = await newEmployee(db,'rollback-b');
    const targets = roster([a,b]);
    const payments = [await payment(db,a), await payment(db,b,amount,[allocation(amount,nextDate,2)])];
    const before = await saved(db);
    await assert.rejects(bulk(db,targets,payments,{actor:a.id}), /PAYROLL_FORBIDDEN/);
    await assert.rejects(bulk(db,targets,payments,{month:'2026-10-01'}), /PAYROLL_SPECIAL_SETTLEMENT_COMPLETED/);
    await assert.rejects(bulk(db,targets,[payments[0], {...payments[1],allocations:[allocation(amount-1)]}]), /PAYROLL_INVALID_PAYMENT_REQUEST/);
    await assert.rejects(bulk(db,targets,payments,{residuals:[residual(1001)]}), /PAYROLL_INVALID_PAYMENT_REQUEST/);
    await assert.rejects(bulk(db,roster([a,b],b.id),payments), /PAYROLL_BATCH_PREFLIGHT_FAILED/);
    await assert.rejects(bulk(db,targets,[payments[0], {...payments[1],calculationSnapshot:{employee:{userId:b.id}}}]), /FIRST_MONTH_POLICY_REVIEW_REQUIRED/);
    assert.deepEqual(await saved(db),before);
    await db.exec(`create function fail_second_group_fixture() returns trigger language plpgsql as $$
      begin if new.source_type='payroll_payment_group' and new.business_date='2026-10-03' then
        raise exception 'FIXTURE_SECOND_PROJECTION_FAILED'; end if;return new;end $$;
      create trigger reject_second_group before insert on ledger_transactions for each row execute function fail_second_group_fixture();`);
    await assert.rejects(bulk(db,targets,payments), /FIXTURE_SECOND_PROJECTION_FAILED/);
    assert.deepEqual(await saved(db),before);
    await db.exec('drop trigger reject_second_group on ledger_transactions; delete from ledger_categories');
    await assert.rejects(bulk(db,targets,payments), /PAYROLL_COMPANY_COST_SYNC_FAILED/);
    assert.deepEqual(await saved(db),before);
    await closeMonth(db,'2026-09-01');
    const closed = await saved(db);
    await assert.rejects(bulk(db,targets,payments), /PAYROLL_LEDGER_PROJECTION_FAILED:month_closed/);
    assert.deepEqual(await saved(db),closed);
  } finally { await db.close(); }
});


test('November paid history and residual are preserved when a request targets its closed cash month', async () => {
  const db = await setup();
  try {
    await db.exec(`insert into users(id,username,password,name,role,hire_date)
      select 201+n,'nov-'||n,'fixture','Fixture '||n,'staff','2025-01-01' from generate_series(0,17) n;
      insert into payroll_payment_batches(id,payroll_month,status,target_employee_count,paid_employee_count,
        calculated_net_total,actual_paid_total,actual_company_cost_total,engine_version,common_settings_snapshot,started_by)
      values(5,'2026-11-01','paying',18,17,162738482,162738482,162738483,'fixture','{}',1);
      insert into payroll_employee_payments(id,payroll_batch_id,user_id,employee_name,employee_snapshot,payment_status,
        calculation_snapshot,calculation_hash,calculated_net_amount,actual_paid_amount,difference_amount,
        employee_insurance_amount,employer_insurance_amount,payment_date,fund_account_id,paid_by,paid_at)
      select 69+n,5,201+n,'Fixture '||n,'{}','paid','{}','legacy',a,a,0,0,0,'2026-11-28',1,1,now()
      from generate_series(0,16) n cross join lateral (select case when n=16 then 2738482 else 10000000 end a) amounts;
      insert into payroll_employee_payments(id,payroll_batch_id,user_id,employee_name,employee_snapshot,payment_status)
      values(86,5,218,'Sỹ','{}','unpaid');
      insert into payroll_payment_group_residuals(payroll_batch_id,payment_date,fund_account_id,amount,reason,request_key,created_by)
      values(5,'2026-11-28',1,1,'Existing rounding evidence','fixture',1);
      insert into payroll_payment_audit_logs(payroll_batch_id,action,actor_user_id,after_snapshot)
      values(5,'batch_started',1,'{"fixture":"audit"}');`);
    await db.query("select ledger_project_payroll_payment_group_v1('2026-11-01','2026-11-28',1,1)");
    await db.exec("select setval(pg_get_serial_sequence('ledger_month_closures','id'),3)");
    assert.equal((await closeMonth(db,'2026-11-01')).status,'closed');
    const before = await saved(db);
    const originals = (await db.query("select * from ledger_month_closures where month='2026-11-01'")).rows;
    const targets = roster(Array.from({length:18}, (_, n) => ({ id:201+n, name:'Fixture '+n })));
    const request = { userId:218, calculatedNetAmount:3000000, actualPaidAmount:3000000, differenceReason:'',
      calculationHash:'a'.repeat(64), calculationSnapshot:{employee:{userId:218}}, allocations:[allocation(3000000,'2026-11-28')] };
    await assert.rejects(bulk(db,targets,[request],{month:'2026-11-01'}),/PAYROLL_LEDGER_PROJECTION_FAILED:month_closed/);
    assert.deepEqual(await saved(db),before);
    assert.deepEqual((await db.query("select * from ledger_month_closures where month='2026-11-01'")).rows,originals);
    assert.equal(before.payroll_employee_payments.find(row=>Number(row.id)===86).payment_status,'unpaid');
    assert.equal(movementSum(before),-162738483);
  } finally { await db.close(); }
});

test('concurrent bulk retries and legacy v3 compete on the same PostgreSQL gates', {
  skip: !process.env.BABA_PAYROLL_BULK_PG_PORT,
}, async () => {
  const { default: pg } = await import('pg');
  const port = Number(process.env.BABA_PAYROLL_BULK_PG_PORT);
  const connect = () => new pg.Client({host:'127.0.0.1',port,user:'postgres',database:'payroll_bulk_isolated'});
  const first = connect(), retry = connect(), individual = connect(), monitor = connect();
  try {
    await Promise.all([first.connect(),retry.connect(),individual.connect(),monitor.connect()]);
    const db = { exec: sql=>first.query(sql), query:(...args)=>first.query(...args) };
    await setup(db);
    const [a,b,c] = [await newEmployee(db,'concurrent-a'),await newEmployee(db,'concurrent-b'),await newEmployee(db,'concurrent-c')];
    // pg returns bigint columns as strings; the API's roster always uses numeric IDs.
    for (const employee of [a,b,c]) employee.id = Number(employee.id);
    const targets = roster([a,b,c]), payments = [await payment(db,a),await payment(db,b)];
    const snapshot = await evidence(db,b.id);
    const id = randomUUID();
    await first.query('begin');
    const result = await bulk(db,targets,payments,{id});
    const pending = bulk(retry,targets,payments,{id});
    const competing = pay(individual,b.id,targets,{snapshot}).then(() => 'unexpected success', error => error.message);
    try {
      let blocked;
      for (let i=0;i<40;i++) {
        blocked = (await monitor.query('select $1 = any(pg_blocking_pids($2)) retry, $1 = any(pg_blocking_pids($3)) individual',
          [first.processID,retry.processID,individual.processID])).rows[0];
        if (blocked.retry && blocked.individual) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.deepEqual(blocked,{retry:true,individual:true});
      await first.query('commit');
      assert.deepEqual(await pending,result);
      assert.match(await competing,/PAYROLL_EMPLOYEE_ALREADY_PAID/);
      const after = await saved(db);
      assert.equal(after.payroll_bulk_payment_requests.length,1);
      assert.equal(after.payroll_payment_audit_logs.filter(audit=>audit.action==='employee_paid').length,2);
      assert.equal(after.ledger_transactions.filter(t=>t.source_type==='payroll_payment_group').length,1);
    } finally {
      await first.query('rollback');
      await Promise.allSettled([pending,competing]);
    }
  } finally {
    await Promise.allSettled([first.end(),retry.end(),individual.end(),monitor.end()]);
  }
});
