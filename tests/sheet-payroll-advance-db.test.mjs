// F-9-C on a throwaway native PostgreSQL 17, built from the real migrations. Synthetic employees and money only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { database } from './helpers/inventory-ledger-fixture.mjs';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { sheetMonthError } from '../lib/ledger/sheet-payroll-advance.ts';

const read = name => readFileSync(`supabase/migrations/${name}`, 'utf8').replaceAll('\r\n', '\n');
const cut = (text, from, to, extra = 0) => { const a = text.indexOf(from), b = text.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return text.slice(a, b + extra); };
const NEW = '20261225104851_record_sheet_payroll_advance.sql';
const RECORD = 'ledger_record_sheet_payroll_advance_v1', STATUS = 'ledger_sheet_payroll_advance_status_v1';
const TABLES = ['ledger_transactions', 'ledger_movements', 'payroll_monthly_adjustments', 'ledger_audit_logs', 'ledger_payables', 'ledger_payable_allocations'];
const FILE = 'fixture-ledger-file-2026';
// [sheet name, tab id, expected answer for 2026-12]
const DATED = '20261201', PLAIN = '1234567';
const MONTH_CASES = [
  ...['12월', ' 12 월 ', "'12월'", 'T12', 't.12', 'Tháng 12', 'THANG 12', '2026-12', '2026.12', '12/2026', '202612', '20261201', '2026년 12월', '26년 12월', '장부 12월', '2026-12-24'].flatMap(name => [[name, DATED, null], [name, PLAIN, null]]),
  ...['11월', 'T11', 'Tháng 1', '2026-11', '2025-12', '2025년 12월', '25년12월', '11/2026', '202601', '1월'].flatMap(name => [[name, DATED, 'mismatch'], [name, PLAIN, 'mismatch']]),
  ...['11월 12월', '11~12월', '11월-12월', '13월', '0월', 'T13', '2025/2026 12월', '121월'].flatMap(name => [[name, DATED, 'unclear'], [name, PLAIN, 'unclear']]),
  ['장부', DATED, null], ['장부', PLAIN, 'unclear'], ['Sheet', PLAIN, 'unclear'], ['2026', PLAIN, 'unclear'],
];

test('F-9-C sheet advance on native PostgreSQL', { skip: !process.env.BABA_RESERVATION_PG_BIN }, async t => {
  const cluster = await startPushCluster('f9c', { bare: true });
  try {
    const db = cluster.admin;
    class Adapter { exec(sql) { return db.query(sql); } query(sql, args) { return db.query(sql, args); } }
    await db.query('create role postgres superuser');
    await database(Adapter);
    await db.query(read('202608210004_add_ledger_payable_payments.sql'));
    await db.query(read('20261018105936_add_payable_payment_idempotency_v2.sql'));
    const month = read('202608210008_add_ledger_month_close_corrections.sql');
    const guard = cut(month, 'create or replace function public.ledger_payable_allocation_month_guard_v1', 'create or replace function public.ledger_card_reconciliation_m');
    const triggered = (await db.query("select 1 from pg_trigger where tgname='ledger_payable_allocations_month_guard'")).rows.length;
    await db.query(triggered ? guard.slice(0, guard.indexOf('create trigger')) : guard);
    await db.query(read('20261106120000_add_supplier_prepayments.sql'));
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
    assert.equal(after.length, before.length + 10, 'nine functions and one trigger');
    for (const row of before) assert.deepEqual(after.find(x => x.name === row.name), row, 'existing objects unchanged');

    await db.query(`update users set name='u'||id, username='u'||id;
      insert into users(id,role,is_active,app_login_enabled,name,full_name,username) values
        (5,'master',true,true,'master','Master','master'),(24,'staff',true,true,'Cô thêm','Nguyễn Thị Thêm','them'),
        (30,'staff',true,true,'giang','Trần Văn Giang','giang1'),(33,'staff',true,true,'giang','Lê Thị Giang','giang2'),
        (40,'staff',false,false,'nghi','Đã Nghỉ','nghi'),(41,'owner',true,true,'chu','Chủ Quán','chu');
      insert into users(id,role,is_active,app_login_enabled,name,username) select n,'staff',true,true,'nv'||n,'nv'||n from generate_series(100,260) n;
      insert into ledger_month_closures(month,status) values('2026-11-01','closed');
      insert into ledger_parties(id,name,type) values(27,'An Liên','supplier') on conflict (id) do nothing;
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
    const plain = async (b, separate = [], client = db) => (await client.query('select ledger_create_payroll_advance_payment_v2($1,$2,$3,$4,$5,$6,$7,$8) as r', [b.key, b.user, b.amount, b.at, b.account, b.memo, b.actor, separate])).rows[0].r;
    const plainRefused = async (b, expected, separate) => { const s = await snapshot(), r = await plain(b, separate); assert.equal(r.status, expected, JSON.stringify(r)); assert.deepEqual(await snapshot(), s, `${expected} writes nothing`); return r; };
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
      const future = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10); await refused(base(user, { date: future, sheet: `${Number(future.slice(5, 7))}월!G1` }), 'business_date_mismatch');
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

    await t.test('FIX-01: the ordinary form and the sheet path protect each other in both orders', async () => {
      const user = nextEmployee(), sheet = base(user), first = await record(sheet); assert.equal(first.status, 'created');
      const again = base(user, { date: '2026-12-22' });
      const held = await plainRefused(again, 'possible_duplicate');
      assert.deepEqual(held.candidates, [{ transactionId: first.transactionId, payrollAdjustmentId: first.payrollAdjustmentId }]);
      await plainRefused(again, 'possible_duplicate', [999999]);
      // Another amount, month or employee is not a candidate.
      for (const other of [base(user, { amount: 1400000 }), base(user, { date: '2026-10-06' }), base(nextEmployee())]) assert.equal((await plain(other)).status, 'created');
      // Named as a different payment: recorded, with the names kept in an audit.
      const second = await plain(again, [first.transactionId]); assert.equal(second.status, 'created');
      assert.deepEqual((await one("select after_snapshot->'separateTransactionIds' v from ledger_audit_logs where entity_id=$1 and action='payroll_advance_confirmed_separate'", [second.transactionId])).v, [Number(first.transactionId)]);
      assert.equal((await plain(again)).status, 'duplicate'); assert.equal((await status(sheet)).status, 'completed');
      // Two ordinary advances are treated as before.
      const usual = nextEmployee(); for (let i = 0; i < 2; i++) assert.equal((await plain(base(usual))).status, 'created');
      // Ordinary first, then the sheet: held in the other direction as well.
      const reverse = nextEmployee(), old = await plain(base(reverse)); await refused(base(reverse), 'possible_duplicate');
      assert.equal((await record(base(reverse, { separate: [old.transactionId] }))).status, 'created');
      // A cancelled sheet advance no longer blocks a payment that a person enters.
      const gone = nextEmployee(), g = base(gone), made = await record(g); await cancel(made.transactionId);
      await plainRefused(g, 'advance_cancelled'); assert.equal((await plain(base(gone))).status, 'created');
      // The ordinary refusals of v1 come through unchanged.
      for (const [change, expected] of [[{ actor: 1 }, 'forbidden'], [{ key: 'x' }, 'invalid_request_id'], [{ amount: 0 }, 'invalid_amount'], [{ at: null }, 'invalid_date'], [{ user: 9999 }, 'employee_not_found'],
        [{ account: 999 }, 'invalid_accounts'], [{ user: 41 }, 'employee_not_payroll_eligible'], [{ at: '2026-11-03T12:00:00+07:00' }, 'month_closed']]) await plainRefused({ ...base(gone), ...change }, expected);
      // The same key on the ordinary form: done only while the ledger proves it.
      const same = base(nextEmployee()), r = await record(same); assert.deepEqual([(await plain(same)).status, (await plain(same)).transactionId], ['duplicate', r.transactionId]);
      await plainRefused({ ...same, amount: 5 }, 'request_conflict');
      for (const sql of [`delete from ledger_movements where transaction_id=${r.transactionId}`, `delete from ledger_audit_logs where entity_id=${r.transactionId}`, `update ledger_movements set amount=amount-1 where transaction_id=${r.transactionId}`,
        `update payroll_monthly_adjustments set amount=amount+1 where id=${r.payrollAdjustmentId}`, `delete from payroll_monthly_adjustments where id=${r.payrollAdjustmentId}`,
        `delete from payroll_monthly_adjustments where id=${r.payrollAdjustmentId};delete from ledger_movements where transaction_id=${r.transactionId};delete from ledger_transactions where id=${r.transactionId}`])
        await damaged(sql, async () => { await plainRefused(same, 'evidence_mismatch'); await plainRefused(base(same.user), 'partial_record_found', [r.transactionId]); });
    });

    await t.test('FIX-01: both paths at the same moment record one advance', async () => {
      const x = await cluster.connect('service_role'), y = await cluster.connect('service_role'); const wins = { sheet: 0, ordinary: 0 };
      for (let i = 0; i < 16; i++) {
        const user = nextEmployee(), s = base(user), o = base(user);
        const runs = [() => record(s, x), () => plain(o, [], y)], replies = await Promise.all((i % 2 ? runs : runs.reverse()).map(run => run()));
        assert.deepEqual(replies.map(r => r.status).sort(), ['created', 'possible_duplicate']); assert.deepEqual(await count(user), { a: 1, t: 1 });
        wins[(await status(s)).status === 'completed' ? 'sheet' : 'ordinary']++;
      }
      // Fixed orders: the second path waits for the first one's commit and then sees it.
      for (const sheetFirst of [true, false]) {
        const user = nextEmployee(), s = base(user), o = base(user); await x.query('begin');
        assert.equal((await (sheetFirst ? record(s, x) : plain(o, [], x))).status, 'created');
        const second = sheetFirst ? plain(o, [], y) : record(s, y); await new Promise(resolve => setTimeout(resolve, 200)); await x.query('commit');
        assert.equal((await second).status, 'possible_duplicate'); assert.deepEqual(await count(user), { a: 1, t: 1 });
      }
      // The same key on both paths at once is one advance.
      const key = base(nextEmployee()), replies = await Promise.all([record(key, x), plain(key, [], y)]);
      assert.equal(replies.filter(r => r.status === 'created').length, 1); assert.deepEqual(await count(key.user), { a: 1, t: 1 });
      t.diagnostic(`ordinary race winners ${JSON.stringify(wins)}`);
    });

    await t.test('FIX-01: every damaged piece of evidence is held, and nothing is written', async () => {
      const b = base(nextEmployee()), r = await record(b), c = base(nextEmployee()), cr = await record(c); await cancel(cr.transactionId);
      const audit = (id, action, change) => `update ledger_audit_logs set ${change} where entity_id=${id} and action='${action}'`;
      const set = (column, path, value) => `${column}=jsonb_set(${column},'{${path}}','${value}')`;
      const created = change => audit(r.transactionId, 'payroll_advance_payment_created', change), sheet = change => audit(r.transactionId, 'payroll_advance_sheet_source_recorded', change);
      const tx = change => `update ledger_transactions set ${change} where id=${r.transactionId}`, adj = change => `update payroll_monthly_adjustments set ${change} where id=${r.payrollAdjustmentId}`;
      const active = [
        ...['sheetFileId', 'sheetTabId', 'sheetCell', 'sheetEntryId', 'sheetSourceId', 'sheetFiscalYear', 'paymentConfirmedBy'].flatMap(key => [tx(set('source_snapshot', key, '"9"')), tx(`source_snapshot=source_snapshot-'${key}'`), sheet(set('after_snapshot', key, '"9"'))]),
        ...['sheetReference', 'sheetSourceKey', 'employeeName', 'userId', 'fromAccountId', 'payrollMonth', 'paymentConfirmed'].flatMap(key => [tx(set('source_snapshot', `sheetRequest,${key}`, '"9"')), sheet(set('after_snapshot', `sheetRequest,${key}`, '"9"'))]),
        ...['userId', 'employee', 'paymentKind', 'payrollMonth', 'payrollAdjustmentId', 'requestId'].map(key => tx(set('source_snapshot', key, '"9"'))),
        ...['requestId', 'transactionId', 'payrollAdjustmentId'].map(key => sheet(set('after_snapshot', key, '9'))), sheet("reason='x'"), sheet('actor_user_id=5'), sheet("entity_id=1"),
        ...['id', 'amount', 'business_date', 'source_key', 'operation_id', 'status', 'created_by', 'category_id', 'payrollAdjustment,id', 'payrollAdjustment,user_id', 'payrollAdjustment,amount', 'payrollAdjustment,payroll_month', 'payrollAdjustment,source_key',
          'source_snapshot,employee', 'source_snapshot,userId'].map(key => created(set('after_snapshot', key, '9'))), created("after_snapshot=jsonb_set(after_snapshot,'{occurred_at}','\"2026-12-20T01:00:00Z\"')"), created('actor_user_id=5'), created('entity_id=1'), created("after_snapshot='{}'"),
        `insert into ledger_audit_logs(actor_user_id,action,entity_type,entity_id,after_snapshot) select actor_user_id,action,entity_type,entity_id,after_snapshot from ledger_audit_logs where entity_id=${r.transactionId}`,
        tx('confirmed_by=5'), tx('created_by=5'), tx("source_key=source_key||'x'"), tx('operation_id=gen_random_uuid()'), tx("economic_effect_sign=-1"), tx("type='transfer'"),
        adj('created_by=5'), adj("kind='penalty',category='late'"), adj("source_key=null"), adj("business_date='2026-12-21'"),
      ];
      const rev = `(select id from ledger_transactions where correction_of_id=${cr.transactionId})`;
      const cancelled = [
        `delete from ledger_movements where transaction_id=${rev}`, `update ledger_movements set fund_account_id=2 where transaction_id=${rev}`, `update ledger_movements set amount=amount-1 where transaction_id=${rev}`,
        `update ledger_transactions set amount=amount+1 where id=${rev}`, `update ledger_transactions set status='cancelled' where id=${rev}`, `update ledger_transactions set source_key='x' where id=${rev}`, `update ledger_transactions set created_by=5 where id=${rev}`,
        ...['originalTransactionId', 'payrollAdjustmentId', 'requestId', 'userId', 'paymentKind', 'cancelReason'].map(key => `update ledger_transactions set ${set('source_snapshot', key, '"9"')} where id=${rev}`),
        `delete from ledger_audit_logs where entity_id=${cr.transactionId} and action='payroll_advance_payment_cancelled'`,
        ...['reversalTransactionId', 'restoredFundAccountId', 'restoredAmount', 'payrollAdjustment,id', 'payrollAdjustment,cancelled_by', 'payrollAdjustment,cancelled_at'].map(key => audit(cr.transactionId, 'payroll_advance_payment_cancelled', set('after_snapshot', key, '9'))),
        audit(cr.transactionId, 'payroll_advance_payment_cancelled', set('before_snapshot', 'transaction,amount', '9')), audit(cr.transactionId, 'payroll_advance_payment_cancelled', set('before_snapshot', 'transaction,source_snapshot,sheetCell', '9')),
        audit(cr.transactionId, 'payroll_advance_payment_cancelled', "reason='x'"), audit(cr.transactionId, 'payroll_advance_payment_cancelled', 'actor_user_id=5'),
        `update payroll_monthly_adjustments set cancelled_at=null,cancelled_by=null,cancellation_reason=null where id=${cr.payrollAdjustmentId}`, `update payroll_monthly_adjustments set cancellation_reason='x' where id=${cr.payrollAdjustmentId}`,
      ];
      assert.equal((await status(b)).status, 'completed'); assert.equal((await status(c)).status, 'cancelled');
      for (const [request, list] of [[b, active], [c, cancelled]]) for (const sql of list) await damaged(sql, async () => {
        const s = await snapshot();
        assert.deepEqual(await status(request), { status: 'unconfirmed', resendable: false }, sql);
        assert.ok(['evidence_mismatch', 'request_conflict'].includes((await record(request)).status), sql); assert.equal((await plain(request)).status, 'evidence_mismatch', sql);
        assert.deepEqual(await snapshot(), s);
      });
      // Only one audit is left of the whole request: still not "never recorded", and its sheet entry stays used.
      for (const keep of ['payroll_advance_payment_created', 'payroll_advance_sheet_source_recorded']) await damaged(
        `delete from ledger_audit_logs where entity_id=${r.transactionId} and action<>'${keep}';delete from payroll_monthly_adjustments where id=${r.payrollAdjustmentId};delete from ledger_movements where transaction_id=${r.transactionId};delete from ledger_transactions where id=${r.transactionId}`, async () => {
          const s = await snapshot(); assert.deepEqual(await status(b), { status: 'unconfirmed', resendable: false }); assert.equal((await record(b)).status, 'evidence_mismatch'); assert.equal((await plain(b)).status, 'evidence_mismatch');
          if (keep === 'payroll_advance_sheet_source_recorded') { assert.equal((await record({ ...b, key: randomUUID() })).status, 'sheet_source_used'); assert.equal((await plain(base(b.user))).status, 'partial_record_found'); }
          assert.deepEqual(await snapshot(), s);
        });
      t.diagnostic(`damage cases ${active.length} active, ${cancelled.length} cancelled, 2 audit-only`);
    });

    await t.test('FIX-01: the real F-9-B settlement and an advance never share a sheet entry or a cell', async () => {
      let day = 0; const nextDay = () => `2026-10-${String(++day).padStart(2, '0')}`;
      const purchase = async date => {
        const tx = await one(`insert into ledger_transactions(operation_id,type,occurred_at,business_date,recognition_month,amount,category_id,party_id,status,source_type,source_key,source_snapshot,source_fingerprint,source_synced_at,created_by,confirmed_by)
          values(gen_random_uuid(),'expense',$1::date+time '05:00',$1::date,'2026-10-01',351000,34,27,'confirmed','inventory_purchase_candidate',$2,'{"paymentVerification":"pending"}','fp',now(),2,2) returning id`, [date, randomUUID()]);
        return Number((await one("insert into ledger_payables(expense_transaction_id,party_id,original_amount,status) values($1,27,351000,'unpaid') returning id", [tx.id])).id);
      };
      const settle = async (date, payable, b, client = db) => (await client.query('select ledger_settle_purchase_difference_v1($1,27,$2,$3,351000,350000,1,$4,null,$5,$6,$7,true,2) as r',
        [randomUUID(), date, [payable], `${date}T12:00:00+07:00`, 'prepaid', b.sheet, b.source])).rows[0].r;
      const october = (date, extra = {}) => { const b = base(nextEmployee(), { date }); return { ...b, sheet: b.sheet.replace('12월', '10월'), ...extra }; };
      const usedError = { code: '23505', message: 'LEDGER_SHEET_SOURCE_USED' };
      const settledNothing = async payable => assert.deepEqual(await one('select (select status from ledger_payables where id=$1) s, (select count(*)::int from ledger_payable_allocations where payable_id=$1) n', [payable]), { s: 'unpaid', n: 0 });
      // Advance first: the same entry id on another day, or another entry id in the same cell.
      const a = october(nextDay()); assert.equal((await record(a)).status, 'created');
      for (const twin of [date => ({ sheet: '10월!G9001', source: a.source.replace(a.at.slice(0, 10), date) }), date => ({ sheet: a.sheet, source: sourceOf(date, 'expense-an-lien-other') }), date => ({ sheet: ` 10월!$G$${a.sheet.split('!G')[1]}`, source: sourceOf(date, 'expense-an-lien-third') })]) {
        const date = nextDay(), payable = await purchase(date), s = await snapshot(), requests = await one('select count(*)::int n from ledger_payable_payment_requests');
        await assert.rejects(settle(date, payable, twin(date)), usedError); assert.deepEqual(await snapshot(), s, 'payment, writeoff, movement and audit are all rolled back');
        assert.deepEqual(await one('select count(*)::int n from ledger_payable_payment_requests'), requests); await settledNothing(payable);
        // The refusal is about the source only: with its own entry the same purchase settles as before.
        assert.equal((await settle(date, payable, october(date))).status, 'settled');
      }
      // Settlement first.
      const date = nextDay(), own = october(date); assert.equal((await settle(date, await purchase(date), own)).status, 'settled');
      const later = nextDay(); await refused(october(date, { source: own.source }), 'sheet_source_used'); await refused(october(later, { source: own.source.replace(date, later) }), 'sheet_source_used'); await refused(october(later, { sheet: own.sheet }), 'sheet_source_used');
      // At the same moment, by entry id and by cell only: exactly one of the two is recorded, without a deadlock.
      const x = await cluster.connect('service_role'), y = await cluster.connect('service_role'); const wins = { advance: 0, settlement: 0 };
      for (let i = 0; i < 14; i++) {
        const when = nextDay(), payable = await purchase(when), b = october(when), other = { sheet: b.sheet, source: i % 2 ? sourceOf(when, `expense-an-lien-${word()}`) : b.source };
        const advanceFirst = i % 4 < 2, held = i >= 10;
        let results;
        if (held) {
          await x.query('begin'); assert.ok(['created', 'settled'].includes((await (advanceFirst ? record(b, x) : settle(when, payable, other, x))).status));
          const second = (advanceFirst ? settle(when, payable, other, y) : record(b, y)).catch(error => error); await new Promise(resolve => setTimeout(resolve, 150)); await x.query('commit');
          results = advanceFirst ? [{ status: 'created' }, await second] : [await second, { status: 'settled' }];
        } else results = await Promise.all([record(b, x).catch(error => error), settle(when, payable, other, y).catch(error => error)]);
        const [advance, settlement] = results, won = advance.status === 'created';
        if (won) { assert.equal(settlement.message, 'LEDGER_SHEET_SOURCE_USED'); await settledNothing(payable); } else { assert.equal(settlement.status, 'settled'); assert.equal(advance.status, 'sheet_source_used'); assert.deepEqual(await count(b.user), { a: 0, t: 0 }); }
        wins[won ? 'advance' : 'settlement']++;
      }
      t.diagnostic(`settlement race winners ${JSON.stringify(wins)}`);
    });

    await t.test('FIX-01: the account on the payment day and the month in the sheet reference', async () => {
      const user = nextEmployee();
      await db.query("insert into ledger_fund_accounts(id,code,type,display_name,is_active,active_from,active_to,is_business_fund) values(900,'f9c_new','bank','x',true,'2026-12-15',null,true),(901,'f9c_old','bank','x',true,'2026-08-01','2026-12-10',true)");
      await refused(base(user, { account: 900, date: '2026-12-14', at: '2026-12-15T02:59:59+07:00' }), 'invalid_accounts'); await refused(base(user, { account: 901, date: '2026-12-11', at: '2026-12-11T03:00:00+07:00' }), 'invalid_accounts');
      assert.equal((await record(base(user, { account: 900, date: '2026-12-15', at: '2026-12-15T03:00:00+07:00' }))).status, 'created'); assert.equal((await record(base(user, { account: 901, date: '2026-12-10', at: '2026-12-11T02:59:59+07:00' }))).status, 'created');
      await refused(base(user, { sheet: '11월!G1' }), 'sheet_source_mismatch'); await refused(base(user, { sheet: '11~12월!G1' }), 'sheet_source_unclear');
      // Database and APP answer alike for every notation.
      for (const [name, tab, expected] of MONTH_CASES) {
        const inDatabase = (await one('select ledger_sheet_month_check_v1($1,$2,$3) v', [`${name}!G1`, tab, '2026-12-01'])).v;
        assert.equal(inDatabase, expected, `${name} ${tab}`); assert.equal(sheetMonthError(`${name}!G1`, tab, '2026-12-01'), expected && `SHEET_SOURCE_${expected.toUpperCase()}`, `${name} ${tab}`);
      }
    });

    await t.test('the existing advance and cancel paths keep working; only service_role may execute', async () => {
      const b = base(nextEmployee()), r = await ordinary(b); assert.equal(r.status, 'created'); assert.equal((await ordinary(b)).status, 'duplicate');
      const cash0 = await cash(); assert.equal((await cancel(r.transactionId)).status, 'cancelled'); assert.equal(await cash() - cash0, 1500000);
      const granted = await rows(`select p.proname n, r.rolname r from pg_proc p cross join (values('anon'),('authenticated'),('service_role')) r(rolname)
        where p.proname in ('${RECORD}','${STATUS}','ledger_create_payroll_advance_payment_v2','ledger_sheet_month_check_v1','ledger_sheet_payroll_advance_evidence_v1','ledger_sheet_payroll_advance_payload_v1','ledger_payroll_advance_pair_v1','ledger_sheet_payroll_advance_state_v1','ledger_sheet_advance_guard_v1')
          and has_function_privilege(r.rolname, p.oid, 'execute') order by 1`);
      assert.deepEqual(granted, [{ n: 'ledger_create_payroll_advance_payment_v2', r: 'service_role' }, { n: RECORD, r: 'service_role' }, { n: STATUS, r: 'service_role' }]);
      const client = await cluster.connect('service_role'); assert.equal((await record(base(nextEmployee()), client)).status, 'created');
    });
  } finally { await cluster.stop(); }
});
