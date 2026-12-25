// F-9-C on a throwaway native PostgreSQL 17, built from the real migrations. Synthetic employees and money only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { database } from './helpers/inventory-ledger-fixture.mjs';
import { startPushCluster } from './helpers/push-native-pg.mjs';

const read = name => readFileSync(`supabase/migrations/${name}`, 'utf8').replaceAll('\r\n', '\n');
const cut = (text, from, to, extra = 0) => { const a = text.indexOf(from), b = text.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return text.slice(a, b + extra); };
const NEW = '20261225104851_record_sheet_payroll_advance.sql';
const RECORD = 'ledger_record_sheet_payroll_advance_v1', STATUS = 'ledger_sheet_payroll_advance_status_v1';
const TABLES = ['ledger_transactions', 'ledger_movements', 'payroll_monthly_adjustments', 'ledger_audit_logs', 'ledger_payables', 'ledger_payable_allocations'];
const FILE = 'fixture-ledger-file-2026';

test('F-9-C sheet advance on native PostgreSQL', { skip: !process.env.BABA_RESERVATION_PG_BIN }, async t => {
  const cluster = await startPushCluster('f9c', { bare: true });
  try {
    const db = cluster.admin;
    class Adapter { exec(sql) { return db.query(sql); } query(sql, args) { return db.query(sql, args); } }
    await db.query('create role postgres superuser');
    await database(Adapter);
    await db.query(read('202608210004_add_ledger_payable_payments.sql'));
    await db.query(read('20261018105936_add_payable_payment_idempotency_v2.sql'));
    const manualSql = read('20261031070537_meal_adjustment_original_business_date.sql');
    await db.query(cut(manualSql, 'create or replace function public.ledger_create_manual_transaction_v1(', '\ncommit;'));
    // Payroll: the real tables, paid-month trigger, month lock and confirmation table.
    await db.query(`alter table users add column name text, add column full_name text, add column username text,
      add column is_system_account boolean not null default false, add column payroll_eligible_override boolean`);
    await db.query(cut(read('202607300001_add_payroll_compensation_and_adjustment_ledger.sql'), 'create table public.payroll_monthly_adjustments', 'create or replace function public.payroll_create_contract_version_v2'));
    await db.query(read('20260908110641_add_payroll_advance_adjustment.sql'));
    await db.query(read('20260928122112_allow_payroll_sales_menu_incentive_source.sql'));
    const batches = read('202608050001_add_employee_payment_batches.sql');
    await db.query(cut(batches, 'create table public.payroll_payment_batches', 'create table public.payroll_payment_audit_logs'));
    await db.query(cut(batches, 'create function public.payroll_lock_paid_month_adjustments_v1', 'revoke all on function public.payroll_pay_employee_v1'));
    await db.query(cut(read('20261114132205_payroll_selected_employee_payment_safety.sql'), 'create function public.payroll_lock_months_v1', 'end $$;', 7));
    const types = read('202608210009_add_owner_settlements.sql').split('\n').find(line => line.includes('add constraint ledger_transactions_type_check'));
    await db.query(`alter table ledger_transactions drop constraint if exists ledger_transactions_type_check; ${types}`);
    await db.query('create table payroll_accounting_sources(request_id uuid primary key)');
    await db.query(cut(read('20261222144500_payroll_accounting_confirmation.sql'), 'create table public.payroll_accounting_confirmations', '\n);', 3));
    await db.query(read('20260929090000_add_ledger_payroll_advance_payment.sql'));
    await db.query(read('20261225092228_settle_prepaid_purchase_small_difference.sql'));
    const objects = async () => (await db.query(`select oid::regprocedure::text as name, md5(pg_get_functiondef(oid)) as hash from pg_proc where pronamespace='public'::regnamespace and prokind='f'
      union all select tgrelid::regclass||':'||tgname, md5(pg_get_triggerdef(oid)) from pg_trigger where not tgisinternal order by 1`)).rows;
    const before = await objects();
    await db.query(read(NEW));
    const after = await objects();
    assert.equal(after.length, before.length + 7, 'six functions and one trigger');
    for (const row of before) assert.deepEqual(after.find(x => x.name === row.name), row, 'existing objects unchanged');

    await db.query(`update users set name='u'||id, username='u'||id;
      insert into users(id,role,is_active,app_login_enabled,name,full_name,username) values
        (5,'master',true,true,'master','Master','master'),(24,'staff',true,true,'Cô thêm','Nguyễn Thị Thêm','them'),
        (30,'staff',true,true,'giang','Trần Văn Giang','giang1'),(33,'staff',true,true,'giang','Lê Thị Giang','giang2'),
        (40,'staff',false,false,'nghi','Đã Nghỉ','nghi'),(41,'owner',true,true,'chu','Chủ Quán','chu');
      insert into users(id,role,is_active,app_login_enabled,name,username) select n,'staff',true,true,'nv'||n,'nv'||n from generate_series(100,160) n;
      insert into ledger_month_closures(month,status) values('2026-11-01','closed');
      insert into ledger_categories(id,name,kind) values(34,'F9C','expense') on conflict (id) do update set kind='expense',is_active=true;`);

    const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
    const one = async (sql, args) => (await rows(sql, args))[0];
    let entry = 0, employee = 100;
    const word = () => [...String(++entry)].map(n => 'abcdefghij'[n]).join('');
    const nextEmployee = () => employee++;
    const sourceOf = (date, id, file = FILE) => `sheet-entry:${file}:${date.slice(0, 7).replace('-', '')}01:${date}:${id}`;
    // Every request names its own sheet entry and its own cell. Employee nvN is called nvN in the sheet.
    const base = (user, extra = {}) => {
      const date = extra.date ?? '2026-12-20', id = `expense-ung-luong-${word()}`;
      return { key: randomUUID(), user, name: `nv${user}`, amount: 1500000, at: `${date}T12:00:00+07:00`, account: 1, month: `${date.slice(0, 7)}-01`,
        sheet: `12월!G${1000 + entry}`, source: sourceOf(date, id), confirmed: true, separate: [], memo: null, actor: 2, ...extra };
    };
    const call = async (name, b, client = db) => (await client.query(`select ${name}($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) as r`,
      [b.key, b.user, b.name, b.amount, b.at, b.account, b.month, b.sheet, b.source, b.confirmed, b.separate, b.memo, b.actor])).rows[0].r;
    const record = (b, client) => call(RECORD, b, client), status = (b, client) => call(STATUS, b, client);
    const ordinary = async (b, client = db) => (await client.query('select ledger_create_payroll_advance_payment_v1($1,$2,$3,$4,$5,$6,$7) as r', [b.key, b.user, b.amount, b.at, b.account, b.memo, b.actor])).rows[0].r;
    const cancel = async id => (await one("select ledger_cancel_payroll_advance_payment_v1($1,'fixture',2) as r", [id])).r;
    const snapshot = async () => { const all = {}; for (const table of TABLES) all[table] = await rows(`select * from ${table} order by id`); return all; };
    const refused = async (b, expected) => { const s = await snapshot(), r = await record(b); assert.equal(r.status, expected, JSON.stringify(r)); assert.deepEqual(await snapshot(), s, `${expected} writes nothing`); return r; };
    const cash = async (id = 1) => Number((await one('select coalesce(sum(amount),0) v from ledger_movements where fund_account_id=$1', [id])).v);
    const count = async user => (await one(`select (select count(*)::int from payroll_monthly_adjustments where user_id=$1 and cancelled_at is null) a,
      (select count(*)::int from ledger_transactions where type='payroll_payment' and source_type='manual' and source_snapshot->>'userId'=$1::text) t`, [user]));
    // Runs a change inside a transaction that is always rolled back.
    const damaged = async (sql, check) => { await db.query('begin'); try { await db.query(sql); await check(); } finally { await db.query('rollback'); } };

    await t.test('Thêm shape: one payment, one movement, one active adjustment, both audits, no expense', async () => { // locale C here: lower() folds ASCII only
      const cash0 = await cash(), bank0 = await cash(2);
      const b = base(24, { name: ' cô  Thêm ', date: '2026-12-24' }), r = await record(b);
      assert.equal(r.status, 'created');
      const tx = await one('select * from ledger_transactions where id=$1', [r.transactionId]);
      assert.deepEqual([tx.type, tx.status, tx.category_id, tx.recognition_month, Number(tx.amount)], ['payroll_payment', 'confirmed', null, null, 1500000]);
      assert.equal(await cash() - cash0, -1500000); assert.equal(await cash(2), bank0);
      const adjustment = await one("select user_id::int u, payroll_month::text m, kind, amount::int a, business_date::text d, cancelled_at c from payroll_monthly_adjustments where id=$1", [r.payrollAdjustmentId]);
      assert.deepEqual(adjustment, { u: 24, m: '2026-12-01', kind: 'advance', a: 1500000, d: '2026-12-24', c: null });
      assert.deepEqual((await rows("select action from ledger_audit_logs where entity_id=$1 order by id", [r.transactionId])).map(x => x.action), ['payroll_advance_payment_created', 'payroll_advance_sheet_source_recorded']);
      assert.equal((await status(b)).status, 'completed');
      const s = await snapshot();
      for (let i = 0; i < 3; i++) { const again = await record(b); assert.deepEqual([again.status, again.transactionId], ['duplicate', r.transactionId]); }
      assert.deepEqual(await snapshot(), s, 'a completed request repeated writes nothing');
      // Same key with any other content, or another actor, is refused.
      for (const change of [{ amount: 1600000 }, { account: 2 }, { name: 'them' }, { sheet: '12월!G2' }, { memo: 'x' }, { separate: [1] }, { actor: 5 }, { source: sourceOf('2026-12-24', 'expense-other-word') }])
        await refused({ ...b, ...change }, 'request_conflict');
    });

    await t.test('one sheet entry is one advance, whatever key, date, cell, amount or employee is given', async () => {
      const user = nextEmployee(), b = base(user), r = await record(b); assert.equal(r.status, 'created');
      const id = b.source.split(':')[4];
      await refused({ ...b, key: randomUUID() }, 'sheet_source_used');
      await refused({ ...b, key: randomUUID(), separate: [r.transactionId] }, 'sheet_source_used');
      await refused({ ...base(user, { date: '2026-12-21' }), source: sourceOf('2026-12-21', id) }, 'sheet_source_used');
      const other = nextEmployee(); await refused({ ...base(other), amount: 900000, source: b.source }, 'sheet_source_used');
      await refused({ ...base(user), amount: 900000, sheet: ` 12월!$G$${b.sheet.split('!G')[1]} ` }, 'sheet_source_used');
      // Cancelled advances keep their source.
      assert.equal((await cancel(r.transactionId)).status, 'cancelled');
      await refused({ ...b, key: randomUUID() }, 'sheet_source_used');
      await refused(b, 'advance_cancelled'); assert.equal((await status(b)).status, 'cancelled');
    });

    await t.test('separate real advances are distinguished; an unsourced look-alike is held until named', async () => {
      const user = nextEmployee(), first = await record(base(user)), second = await record(base(user));
      assert.deepEqual([first.status, second.status], ['created', 'created'], 'same employee, day and amount from two sheet entries');
      assert.deepEqual(await count(user), { a: 2, t: 2 });
      // #6516 shape: recorded by the ordinary path, so without a sheet source.
      const other = nextEmployee(), old = await ordinary(base(other)); assert.equal(old.status, 'created');
      const b = base(other, { date: '2026-12-22' }), held = await refused(b, 'possible_duplicate');
      assert.deepEqual(held.candidates, [{ transactionId: old.transactionId, payrollAdjustmentId: old.payrollAdjustmentId }]);
      await refused({ ...b, separate: [first.transactionId] }, 'possible_duplicate');
      assert.equal((await record({ ...b, separate: [old.transactionId] })).status, 'created');
      assert.equal((await record(base(other, { amount: 700000 }))).status, 'created', 'another amount needs no confirmation');
      assert.equal((await record(base(other, { date: '2026-10-05', sheet: '10월!G5' }))).status, 'created', 'another month needs no confirmation');
    });

    await t.test('a one-sided or cancelled look-alike cannot be named away', async () => {
      const oneSided = nextEmployee();
      await db.query("insert into payroll_monthly_adjustments(user_id,payroll_month,kind,category,amount,business_date,reason,created_by) values($1,'2026-12-01','advance','advance',1500000,'2026-12-03','old',2)", [oneSided]);
      await refused(base(oneSided), 'partial_record_found');
      await refused(base(oneSided, { amount: 800000, date: '2026-12-03' }), 'partial_record_found');
      assert.equal((await record(base(oneSided, { amount: 800000 }))).status, 'created', 'an unrelated advance is not blocked');
      const payment = nextEmployee();
      await db.query(`insert into ledger_transactions(operation_id,type,occurred_at,business_date,amount,status,source_type,source_key,memo,created_by,confirmed_by)
        values(gen_random_uuid(),'payroll_payment','2026-12-04T05:00:00Z','2026-12-04',1500000,'confirmed','manual',$1,'old',2,2)`, [`payroll-advance-payment:2026-12-04:user:${payment}`]);
      await refused(base(payment), 'partial_record_found');
      const cancelled = nextEmployee(), old = await ordinary(base(cancelled)); await cancel(old.transactionId);
      await refused(base(cancelled, { separate: [old.transactionId] }), 'cancelled_advance_found');
    });

    await t.test('manual entries, F-9-B settlements and advances exclude each other by sheet entry', async () => {
      const manual = async (b, client = db) => (await client.query('select ledger_create_manual_transaction_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) as r',
        ['expense', b.at, b.month, b.amount, 34, null, 1, null, 'fixture', 'sheet', 2, b.source])).rows[0].r;
      const user = nextEmployee(), b = base(user), made = await manual(b); assert.equal(made.status, 'created', JSON.stringify(made));
      await refused(b, 'sheet_source_used');
      const c = base(user); assert.equal((await record(c)).status, 'created');
      const s = await snapshot(); assert.deepEqual(await manual(c), { status: 'duplicate_source' }); assert.deepEqual(await snapshot(), s);
      // A settlement row naming the same entry is refused in both orders.
      const settlement = source => [`insert into ledger_transactions(operation_id,type,business_date,occurred_at,amount,status,source_type,source_key,source_snapshot,source_fingerprint,source_synced_at,created_by,confirmed_by)
        values(gen_random_uuid(),'balance_adjustment','2026-12-20','2026-12-20T05:00:00Z',1000,'confirmed','ledger_correction',$1,jsonb_build_object('sheetSourceId',ledger_sheet_source_id_v1($2::text)),'f',now(),2,2)`, [randomUUID(), source]];
      await assert.rejects(db.query(...settlement(c.source)), { code: '23505', message: 'LEDGER_SHEET_SOURCE_USED' });
      const d = base(user); await db.query(...settlement(d.source)); await refused(d, 'sheet_source_used');
      // Races: exactly one of the two paths wins, every time.
      const x = await cluster.connect('service_role'), y = await cluster.connect('service_role'); const wins = { advance: 0, manual: 0 };
      for (let i = 0; i < 12; i++) {
        const race = base(nextEmployee()), order = i % 2 ? [() => record(race, x), () => manual(race, y)] : [() => manual(race, y), () => record(race, x)];
        const results = await Promise.all(order.map(run => run())), created = results.filter(r => r.status === 'created');
        assert.equal(created.length, 1, JSON.stringify(results)); wins[created[0].payrollAdjustmentId ? 'advance' : 'manual']++;
      }
      // Both orders, fixed: the second path waits for the first transaction and then sees it.
      for (const advanceFirst of [true, false]) {
        const race = base(nextEmployee()); await x.query('begin');
        assert.equal((await (advanceFirst ? record(race, x) : manual(race, x))).status, 'created');
        const second = advanceFirst ? manual(race, y) : record(race, y); await new Promise(resolve => setTimeout(resolve, 200)); await x.query('commit');
        assert.equal((await second).status, advanceFirst ? 'duplicate_source' : 'sheet_source_used');
      }
      t.diagnostic(`manual race winners ${JSON.stringify(wins)}`);
    });

    await t.test('concurrency: same key, same source, and an ordinary advance of the same amount', async () => {
      const clients = []; for (let i = 0; i < 6; i++) clients.push(await cluster.connect('service_role'));
      const same = base(nextEmployee()), replies = await Promise.all(clients.map(c => record(same, c)));
      assert.deepEqual(replies.map(r => r.status).sort(), ['created', ...Array(5).fill('duplicate')]); assert.deepEqual(await count(same.user), { a: 1, t: 1 });
      const shared = base(nextEmployee()), keys = await Promise.all(clients.map(c => record({ ...shared, key: randomUUID() }, c)));
      assert.deepEqual(keys.map(r => r.status).sort(), ['created', ...Array(5).fill('sheet_source_used')]); assert.deepEqual(await count(shared.user), { a: 1, t: 1 });
      // The ordinary path commits first while this one waits for the month: it is seen, not duplicated.
      const race = base(nextEmployee()), holder = clients[0];
      await holder.query('begin'); assert.equal((await ordinary({ ...race, key: randomUUID() }, holder)).status, 'created');
      const waiting = record(race, clients[1]); await new Promise(resolve => setTimeout(resolve, 200)); await holder.query('commit');
      assert.equal((await waiting).status, 'possible_duplicate'); assert.deepEqual(await count(race.user), { a: 1, t: 1 });
      // The same key on both paths is one advance and never reported as a proven sheet advance.
      const key = base(nextEmployee()); assert.equal((await ordinary(key)).status, 'created');
      await refused(key, 'request_conflict'); assert.deepEqual(await status(key), { status: 'unconfirmed', resendable: false });
      const mine = base(nextEmployee()); await record(mine); assert.equal((await ordinary(mine)).status, 'duplicate'); assert.deepEqual(await count(mine.user), { a: 1, t: 1 });
    });

    await t.test('completed is reported only while every piece of evidence agrees', async () => {
      const b = base(nextEmployee()), r = await record(b), tx = r.transactionId, adj = r.payrollAdjustmentId;
      const damage = [
        `delete from ledger_movements where transaction_id=${tx}`,
        `update ledger_movements set amount=amount-1 where transaction_id=${tx}`,
        `update ledger_movements set fund_account_id=2 where transaction_id=${tx}`,
        `insert into ledger_movements(transaction_id,fund_account_id,amount) values(${tx},2,-1)`,
        `delete from ledger_audit_logs where entity_id=${tx} and action='payroll_advance_payment_created'`,
        `delete from ledger_audit_logs where entity_id=${tx} and action='payroll_advance_sheet_source_recorded'`,
        `update ledger_audit_logs set after_snapshot=after_snapshot-'sheetRequest' where entity_id=${tx}`,
        `update payroll_monthly_adjustments set amount=amount+1 where id=${adj}`,
        `update payroll_monthly_adjustments set user_id=24 where id=${adj}`,
        `update payroll_monthly_adjustments set payroll_month='2026-10-01',business_date='2026-10-20' where id=${adj}`,
        `update payroll_monthly_adjustments set cancelled_at=now(),cancelled_by=2,cancellation_reason='x' where id=${adj}`,
        `delete from payroll_monthly_adjustments where id=${adj}`,
        `update ledger_transactions set status='cancelled' where id=${tx}`,
        `update ledger_transactions set amount=amount+1 where id=${tx}`,
        `update ledger_transactions set occurred_at=occurred_at+interval '1 minute' where id=${tx}`,
        `update ledger_transactions set source_snapshot=source_snapshot-'sheetSourceId' where id=${tx}`,
        `update ledger_transactions set source_snapshot=jsonb_set(source_snapshot,'{sheetRequest,amount}','"x"') where id=${tx}`,
      ];
      for (const sql of damage) await damaged(sql, async () => {
        assert.deepEqual(await status(b), { status: 'unconfirmed', resendable: false }, sql);
        const s = await snapshot(), answer = (await record(b)).status;
        assert.ok(['evidence_mismatch', 'request_conflict'].includes(answer), `${sql}: ${answer}`); assert.deepEqual(await snapshot(), s);
      });
      assert.equal((await status(b)).status, 'completed');
      assert.deepEqual(await status({ ...b, amount: 1 }), { status: 'unconfirmed', resendable: false });
      assert.equal((await status({ ...b, actor: 1 })).status, 'forbidden');
      // Read-only, and a key without any trace may be sent again.
      await db.query('begin read only'); const known = await status(b), unknown = await status({ ...b, key: randomUUID() }); await db.query('rollback');
      assert.equal(known.status, 'completed'); assert.deepEqual(unknown, { status: 'unconfirmed', resendable: true });
    });

    await t.test('employee, amount, account, permission, confirmation and source are checked', async () => {
      const user = nextEmployee();
      for (const [change, expected] of [
        [{ name: 'Cô thêm' }, 'employee_mismatch'], [{ name: 'T25122601' }, 'employee_mismatch'], [{ user: 9999 }, 'employee_not_found'], [{ user: 40, name: 'nghi' }, 'employee_not_found'],
        [{ user: 30, name: 'giang' }, 'employee_ambiguous'], [{ name: 'giang' }, 'employee_mismatch'], [{ user: 41, name: 'chu' }, 'employee_not_payroll_eligible'],
        [{ amount: 0 }, 'invalid_input'], [{ amount: -5 }, 'invalid_input'], [{ amount: 1.5 }, 'invalid_input'], [{ amount: 'NaN' }, 'invalid_input'],
        [{ account: 999 }, 'invalid_accounts'], [{ actor: 1 }, 'forbidden'], [{ actor: 3 }, 'forbidden'], [{ confirmed: false }, 'confirmation_required'], [{ confirmed: null }, 'confirmation_required'],
        [{ source: sourceOf('2026-12-20', 'row-394') }, 'sheet_source_unclear'], [{ source: 'sheet-recon:x' }, 'sheet_source_unclear'], [{ sheet: '12월' }, 'sheet_source_unclear'],
        [{ source: sourceOf('2026-12-19', 'expense-ung-luong-zz') }, 'sheet_source_mismatch'],
        [{ source: `sheet-entry:${FILE}:20261101:2026-12-20:expense-ung-luong-zz` }, 'sheet_source_mismatch'], [{ month: '2026-11-01' }, 'payroll_month_mismatch'],
      ]) await refused(base(user, change), expected);
      assert.equal((await record(base(30, { name: 'Trần Văn Giang' }))).status, 'created', 'the full name settles a shared display name');
      const future = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10); await refused(base(user, { date: future }), 'business_date_mismatch');
    });

    await t.test('03:00 business day, month end, month close, paid and confirmed payroll', async () => {
      const user = nextEmployee();
      const late = base(user, { date: '2026-12-10', at: '2026-12-11T02:59:59+07:00' }), early = base(user, { date: '2026-12-11', at: '2026-12-11T03:00:00+07:00', amount: 100000 });
      assert.equal((await record(late)).businessDate, '2026-12-10'); assert.equal((await record(early)).businessDate, '2026-12-11');
      const monthEnd = base(user, { date: '2026-10-31', at: '2026-11-01T02:30:00+07:00', sheet: '10월!G31' });
      assert.equal((await record(monthEnd)).status, 'created', 'an after-midnight payment stays in October');
      assert.equal((await one("select payroll_month::text m from payroll_monthly_adjustments where source_key=$1", ['ledger-payroll-advance:' + monthEnd.key])).m, '2026-10-01');
      await refused(base(user, { date: '2026-11-01', at: '2026-11-01T03:00:00+07:00', sheet: '11월!G1' }), 'month_closed');
      await refused(base(user, { date: '2026-12-01', at: '2026-12-01T02:59:00+07:00' }), 'sheet_source_mismatch');
      const paid = nextEmployee();
      const batch = await one("insert into payroll_payment_batches(payroll_month,status,target_employee_count,engine_version,common_settings_snapshot,started_by) values('2026-12-01','paying',2,'x','{}',2) returning id");
      await db.query(`insert into payroll_employee_payments(payroll_batch_id,user_id,employee_name,employee_snapshot,payment_status,calculation_snapshot,calculation_hash,calculated_net_amount,actual_paid_amount,difference_amount,employee_insurance_amount,employer_insurance_amount,payment_date,paid_by,paid_at)
        values($1,$2,'x','{}','paid','{}','h',5,5,0,0,0,'2026-12-24',2,now())`, [batch.id, paid]);
      await refused(base(paid), 'payroll_locked');
      const confirmed = nextEmployee(), request = randomUUID(); await db.query('insert into payroll_accounting_sources values($1)', [request]);
      await db.query(`insert into payroll_accounting_confirmations(request_id,payroll_month,user_id,basis,source_ref,app_source_hash,app_amounts,employee_insurance_amount,employer_insurance_amount,employee_pit_amount,company_pit_amount,net_amount,confirmed_by)
        values($1,'2026-12-01',$2,'statement','x',repeat('a',64),'{}',0,0,0,0,0,2)`, [request, confirmed]);
      await refused(base(confirmed), 'payroll_confirmed');
      await db.query("update payroll_accounting_confirmations set ended_at=now(),ended_by=2,end_reason='revoked' where user_id=$1", [confirmed]);
      assert.equal((await record(base(confirmed))).status, 'created');
      // Closing the month after a commit does not hide the outcome.
      await damaged("insert into ledger_month_closures(month,status) values('2026-12-01','closed')", async () => {
        assert.equal((await record(late)).status, 'duplicate'); assert.equal((await status(late)).status, 'completed'); assert.equal((await record(base(user))).status, 'month_closed');
      });
    });

    await t.test('a failure at any step rolls everything back; the same key then succeeds', async () => {
      await db.query("create function f9c_fail() returns trigger language plpgsql as $$begin raise exception 'boom';end$$");
      for (const [table, when] of [['payroll_monthly_adjustments', ''], ['ledger_transactions', ''], ['ledger_movements', ''], ['ledger_audit_logs', "when (new.action='payroll_advance_payment_created')"], ['ledger_audit_logs', "when (new.action='payroll_advance_sheet_source_recorded')"]]) {
        const b = base(nextEmployee()), s = await snapshot();
        await db.query(`create trigger f9c_fail before insert on ${table} for each row ${when} execute function f9c_fail()`);
        await assert.rejects(record(b), /boom/); await db.query(`drop trigger f9c_fail on ${table}`);
        assert.deepEqual(await snapshot(), s); assert.deepEqual(await status(b), { status: 'unconfirmed', resendable: true });
        assert.equal((await record(b)).status, 'created');
      }
      // A write that succeeds but does not prove itself is rolled back too.
      await db.query("create function f9c_shift() returns trigger language plpgsql as $$begin new.amount:=new.amount-1;return new;end$$; create trigger f9c_shift before insert on ledger_movements for each row execute function f9c_shift()");
      const s = await snapshot(); await assert.rejects(record(base(nextEmployee())), /SHEET_PAYROLL_ADVANCE_NOT_PROVEN/); await db.query('drop trigger f9c_shift on ledger_movements'); assert.deepEqual(await snapshot(), s);
    });

    await t.test('the existing advance and cancel paths keep working; only service_role may execute', async () => {
      const b = base(nextEmployee()), r = await ordinary(b); assert.equal(r.status, 'created'); assert.equal((await ordinary(b)).status, 'duplicate');
      const cash0 = await cash(); assert.equal((await cancel(r.transactionId)).status, 'cancelled'); assert.equal(await cash() - cash0, 1500000);
      const granted = await rows(`select p.proname n, r.rolname r from pg_proc p cross join (values('anon'),('authenticated'),('service_role')) r(rolname)
        where p.proname in ('${RECORD}','${STATUS}','ledger_sheet_payroll_advance_payload_v1','ledger_payroll_advance_pair_v1','ledger_sheet_payroll_advance_state_v1','ledger_sheet_advance_guard_v1')
          and has_function_privilege(r.rolname, p.oid, 'execute') order by 1`);
      assert.deepEqual(granted, [{ n: RECORD, r: 'service_role' }, { n: STATUS, r: 'service_role' }]);
      const client = await cluster.connect('service_role'); assert.equal((await record(base(nextEmployee()), client)).status, 'created');
    });
  } finally { await cluster.stop(); }
});
