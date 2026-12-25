// F-9-B on a throwaway local PostgreSQL cluster (tests/helpers/push-native-pg.mjs). Isolated data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { database } from './helpers/inventory-ledger-fixture.mjs';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { calculatePayableBalances, calculatePurchaseSettlement, computePaidExpenseTotal } from '../lib/ledger/payables.ts';

const read = name => readFileSync(`supabase/migrations/${name}`, 'utf8');
const NAME = 'ledger_settle_purchase_difference_v1', STATUS = 'ledger_purchase_difference_settlement_status_v1';
const TABLES = ['ledger_transactions', 'ledger_movements', 'ledger_payable_allocations', 'ledger_payables', 'ledger_audit_logs'];

test('F-9-B settlement on native PostgreSQL', { skip: !process.env.BABA_RESERVATION_PG_BIN }, async t => {
  const cluster = await startPushCluster('f9b', { bare: true });
  try {
    const db = cluster.admin;
    class Adapter { exec(sql) { return db.query(sql); } query(sql, args) { return db.query(sql, args); } }
    await db.query('create role postgres superuser');
    await database(Adapter);
    await db.query(read('202608210004_add_ledger_payable_payments.sql'));
    await db.query(read('20261018105936_add_payable_payment_idempotency_v2.sql'));
    const month = read('202608210008_add_ledger_month_close_corrections.sql');
    const guard = month.slice(month.indexOf('create or replace function public.ledger_payable_allocation_month_guard_v1'), month.indexOf('create or replace function public.ledger_card_reconciliation_month_guard_v1'));
    const triggered = (await db.query("select 1 from pg_trigger where tgname='ledger_payable_allocations_month_guard'")).rows.length;
    await db.query(triggered ? guard.slice(0, guard.indexOf('create trigger')) : guard);
    await db.query(read('20261106120000_add_supplier_prepayments.sql')); // the live allocation month guard
    const manualSql = read('20261031070537_meal_adjustment_original_business_date.sql'); // the live manual entry function
    await db.query(manualSql.slice(manualSql.indexOf('create or replace function public.ledger_create_manual_transaction_v1('), manualSql.lastIndexOf('commit;')));
    const functions = async () => (await db.query("select oid::regprocedure::text as name, md5(pg_get_functiondef(oid)) as hash from pg_proc where pronamespace='public'::regnamespace and prokind='f' order by 1")).rows;
    const before = await functions();
    await db.query(read('20261225092228_settle_prepaid_purchase_small_difference.sql'));
    const after = await functions();
    assert.equal(after.length, before.length + 6, 'six new functions');
    for (const row of before) assert.deepEqual(after.find(x => x.name === row.name), row, 'existing functions unchanged');
    await db.query(`insert into ledger_parties(id,name,type) values(27,'An Liên','supplier'),(28,'An Liên','supplier');
      insert into ledger_categories(id,name,kind) values(34,'F9B 과일','expense') on conflict (id) do update set kind='expense',is_active=true;
      insert into ledger_month_closures(month,status) values('2026-11-01','closed')`);

    const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
    const one = async (sql, args) => (await rows(sql, args))[0];
    let day = 0;
    // A fresh purchase day per case, from December 1.
    const nextDay = () => `2026-12-${String(++day).padStart(2, '0')}`;
    let october = 0; const octoberDay = () => `2026-10-${String(++october).padStart(2, '0')}`; // open in this fixture
    async function receipt(date, amount, { party = 27, category = 34, snapshot = { paymentVerification: 'pending' }, due = null } = {}) {
      const tx = await one(`insert into ledger_transactions(operation_id,type,occurred_at,business_date,recognition_month,amount,category_id,party_id,status,source_type,source_key,source_snapshot,source_fingerprint,source_synced_at,created_by,confirmed_by)
        values(gen_random_uuid(),'expense',$1::date+time '05:00',$1::date,date_trunc('month',$1::date)::date,$2,$3,$4,'confirmed','inventory_purchase_candidate',$5,$6,'fp',now(),2,2) returning id`,
        [date, amount, category, party, 'candidate:' + randomUUID(), snapshot]);
      return Number((await one("insert into ledger_payables(expense_transaction_id,party_id,original_amount,status,due_date) values($1,$2,$3,'unpaid',$4) returning id", [tx.id, party, amount, due])).id);
    }
    // Every request names its own sheet entry (a word, never a row number) and its own cell.
    const FILE = 'fixture-ledger-file-2026';
    let entry = 0; const word = () => [...String(++entry)].map(n => 'abcdefghij'[n]).join('');
    const sourceOf = b => 'source' in b ? b.source : `sheet-entry:${FILE}:${b.date.slice(0, 7).replace('-', '')}01:${b.date}:expense-an-lien-${b.word}`;
    const base = (date, payableIds, originalAmount, paidAmount, extra = {}) => ({ key: randomUUID(), party: 27, date, payableIds, originalAmount, paidAmount,
      account: 1, at: `${date}T12:00:00+07:00`, payment: null, basis: 'prepaid', word: word(), sheet: `12월!G${1000 + entry}`, confirmed: true, actor: 2, ...extra });
    const args = b => [b.key, b.party, b.date, b.payableIds, b.originalAmount, b.paidAmount, b.account, b.at, b.payment, b.basis, b.sheet, sourceOf(b), b.confirmed, b.actor];
    const call = async (name, b, client = db) => (await client.query(`select ${name}($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) as r`, args(b))).rows[0].r;
    const settle = (b, client) => call(NAME, b, client), status = (b, client) => call(STATUS, b, client);
    const pay = async (ids, amounts, date, client = db) => (await client.query('select ledger_pay_payables_v2($1,27,1,$2,$3,$4::jsonb,$5,2) as r',
      [randomUUID(), `${date}T12:00:00+07:00`, amounts.reduce((a, b) => a + b, 0), JSON.stringify(ids.map((payableId, i) => ({ payableId, allocatedAmount: amounts[i] }))), 'ordinary'])).rows[0].r;
    const snapshot = async () => { const all = {}; for (const table of TABLES) all[table] = await rows(`select * from ${table} order by id`); return all; };
    const refused = async (b, expected) => { const s = await snapshot(); assert.equal((await settle(b)).status, expected); assert.deepEqual(await snapshot(), s, `${expected} writes nothing`); };
    const cash = async () => Number((await one('select coalesce(sum(amount),0) as v from ledger_movements where fund_account_id=1')).v);
    const paidState = async ids => (await rows('select status from ledger_payables where id = any($1) order by id', [ids])).map(r => r.status);
    const allocationsOf = async ids => (await rows(`select a.payable_id, a.allocated_amount, to_jsonb(p) || jsonb_build_object('movements', coalesce((select jsonb_agg(jsonb_build_object('amount',m.amount)) from ledger_movements m where m.transaction_id=p.id),'[]')) as payment
      from ledger_payable_allocations a join ledger_transactions p on p.id=a.payment_transaction_id where a.payable_id = any($1)`, [ids])).map(a => ({ ...a, payable_id: Number(a.payable_id) }));

    await t.test('351,000 received / 350,000 paid: one payment, one noncash 1,000, balance 0, existing readers agree', async () => {
      const date = nextDay(), ids = []; for (const amount of [80000, 69000, 42000, 160000]) ids.push(await receipt(date, amount));
      const cash0 = await cash(), originals = await rows('select id,original_amount from ledger_payables where id=any($1) order by id', [ids]);
      const b = base(date, ids, 351000, 350000), r = await settle(b);
      assert.equal(r.status, 'settled'); assert.equal(r.differenceAmount, 1000); assert.equal(r.remainingAmount, 0);
      const cut = r.payables.filter(x => x.writeoffAmount > 0); assert.equal(r.payables.length, 4); assert.equal(cut.length, 1);
      assert.equal(await cash() - cash0, -350000, 'only the real payment leaves the account');
      assert.deepEqual(await paidState(ids), ['paid', 'paid', 'paid', 'paid']);
      assert.deepEqual(await rows('select id,original_amount from ledger_payables where id=any($1) order by id', [ids]), originals);
      const w = await one('select * from ledger_transactions where id=$1', [cut[0].writeoffTransactionId]);
      // Same row shape as the approved #6520.
      assert.deepEqual([w.type, w.source_type, w.source_key, w.economic_effect_sign, Number(w.amount), Number(w.category_id)], ['expense', 'ledger_correction', `payable-small-diff:2026-12:${ids[3]}`, -1, 1000, 34]);
      assert.equal((await rows('select 1 from ledger_movements where transaction_id=$1', [w.id])).length, 0);
      // The confirmation and the sheet evidence are kept in the request, the writeoff and its audit.
      const audit = await one("select after_snapshot from ledger_audit_logs where entity_id=$1 and action='payable_small_difference_settled'", [w.id]);
      const stored = await one('select request_payload from ledger_payable_payment_requests where request_id=$1', [b.key]);
      for (const kept of [w.source_snapshot, audit.after_snapshot, stored.request_payload]) assert.deepEqual([kept.paymentConfirmed, kept.sheetSourceKey, kept.sheetReference], [true, sourceOf(b), b.sheet]);
      assert.deepEqual([w.source_snapshot.paymentConfirmedBy, w.source_snapshot.sheetFileId, w.source_snapshot.sheetTabId, w.source_snapshot.sheetFiscalYear], [2, FILE, '20261201', 2026]);
      assert.equal((await rows("select 1 from ledger_audit_logs where entity_id = any($1) and action in ('payable_payment_created','payable_small_difference_settled')", [[w.id, r.paymentTransactionId]])).length, 2);

      const allocations = await allocationsOf(ids);
      const sources = (await rows('select p.*, to_jsonb(t) as expense from ledger_payables p join ledger_transactions t on t.id=p.expense_transaction_id where p.id=any($1) order by p.id', [ids])).map(p => ({ ...p, id: Number(p.id), party_id: Number(p.party_id) }));
      const settlementOf = p => calculatePurchaseSettlement(p.original_amount, allocations.filter(a => a.payable_id === p.id), { payableId: p.id, transactionId: p.expense.id });
      const s = settlementOf(sources[3]);
      assert.deepEqual([s.originalAmount, s.cashPaidAmount, s.adjustmentAmount, s.remainingAmount, s.status], [160000, 159000, -1000, 0, 'paid']);
      const balances = calculatePayableBalances(sources, allocations, '2026-12');
      assert.equal(balances.totalOutstanding, 0);
      assert.deepEqual(balances.summary, { openingOutstanding: 0, periodPurchases: 350000, periodPayments: 350000, closingOutstanding: 0 });
      const roots = sources.map(p => { const x = settlementOf(p);
        return { id: p.expense.id, amount: Number(p.original_amount), economicEffectSign: 1, sourceType: 'inventory_purchase_candidate', correctionOfId: null, payableStatus: 'paid', allocatedAmount: x.cashPaidAmount, corrections: x.adjustments.map(a => ({ amount: -a.amount, economicEffectSign: -1 })) }; });
      assert.equal(computePaidExpenseTotal(roots), 350000, 'recognized expense equals the cash paid');

      const s0 = await snapshot(); assert.deepEqual(await settle(b), { ...r, replayed: true }); assert.deepEqual(await snapshot(), s0, 'replay writes nothing');
      assert.equal((await status(b)).status, 'completed');
      await db.query("insert into users values(5,'master',true,true) on conflict do nothing");
      for (const change of [{ paidAmount: 349000 }, { account: 2 }, { sheet: '12월!G386' }, { word: 'other' }, { basis: 'same_day_final' }, { payableIds: ids.slice(1) }, { actor: 5 }]) {
        assert.equal((await settle({ ...b, ...change })).status, 'idempotency_conflict'); assert.equal((await status({ ...b, ...change })).status, 'unconfirmed');
      }
      await refused({ ...b, key: randomUUID() }, 'already_settled');
      assert.equal((await pay([ids[3]], [1000], date)).status, 'invalid_allocation', 'ordinary payment cannot pay it again');
      // A later receipt the same day cannot use the allowance a second time.
      const late = await receipt(date, 50000); await refused(base(date, [late], 50000, 49000), 'already_settled');
    });

    await t.test('the explicit payment confirmation is required by the database', async () => {
      const date = octoberDay(), id = await receipt(date, 100000), b = base(date, [id], 100000, 99000);
      for (const confirmed of [false, null]) { await refused({ ...b, confirmed }, 'confirmation_required'); assert.equal((await rows('select 1 from ledger_payable_payment_requests where request_id=$1', [b.key])).length, 0); }
      assert.equal((await settle(b)).status, 'settled');
    });

    await t.test('one sheet source settles once, whatever request id or business day is given', async () => {
      const date = octoberDay(), b = base(date, [await receipt(date, 100000)], 100000, 99000); assert.equal((await settle(b)).status, 'settled');
      const later = octoberDay(), id = await receipt(later, 100000), ok = base(later, [id], 100000, 99000), again = extra => ({ ...ok, key: randomUUID(), ...extra });
      const key = (entryId, tab = '20261001', file = FILE) => `sheet-entry:${file}:${tab}:${later}:${entryId}`;
      await refused(again({ word: b.word }), 'sheet_source_used'); // the same entry, now on another row and day
      for (const sheet of [b.sheet, b.sheet.toLowerCase(), `'10월'! $G$${b.sheet.split('G')[1]}`]) await refused(again({ sheet }), 'sheet_source_used');
      await refused(again({ source: sourceOf(b) }), 'sheet_source_mismatch'); // the key names another day
      for (const tab of ['20261201', '20251001']) await refused(again({ source: key('expense-an-lien-new', tab) }), 'sheet_source_mismatch');
      for (const entryId of ['row-385', 'expense-g385', 'expense-row385', '12345678', 'Fruit-Lien', 'abc']) await refused(again({ source: key(entryId) }), 'sheet_source_unclear');
      for (const extra of [{ source: 'sheet2026:G385' }, { source: key('expense-an-lien-new', '20261001', 'short') }, { sheet: '10월' }, { sheet: 'G385' }, { sheet: '10월!G385:G386' }]) await refused(again(extra), 'sheet_source_unclear');
      for (const source of [null, ' ']) await refused(again({ source }), 'invalid_input');
      // Already booked by the fixed manual entry path under the same identity.
      const booked = again({ word: 'booked' });
      await db.query(`insert into ledger_transactions(operation_id,type,occurred_at,business_date,recognition_month,amount,category_id,status,source_type,source_key,created_by,confirmed_by)
        values(gen_random_uuid(),'expense',$1::date+time '05:00',$1::date,'2026-10-01',1,34,'confirmed','manual',$2,2,2)`, [later, sourceOf(booked)]);
      await refused(booked, 'sheet_source_used');
      assert.equal((await settle(ok)).status, 'settled', 'another entry of the same tab');
      // The same source for two days at the same time: exactly one settles.
      const shared = word(), clients = [await cluster.connect('service_role'), await cluster.connect('service_role')], requests = [];
      for (const d of [octoberDay(), octoberDay()]) requests.push(base(d, [await receipt(d, 100000)], 100000, 99000, { word: shared }));
      const results = await Promise.all(requests.map((x, i) => settle(x, clients[i])));
      assert.deepEqual(results.map(x => x.status).sort(), ['settled', 'sheet_source_used']);
    });

    await t.test('a sheet entry is booked by the manual path or by a settlement, never by both', async () => {
      const manual = async (key, { date, type = 'expense', amount = 99000, actor = 2, from = 1, to = null } = {}, client = db) => (await client.query(
        'select ledger_create_manual_transaction_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) as r',
        [type, `${date}T12:00:00+07:00`, type === 'expense' ? '2026-10-01' : null, amount, type === 'expense' ? 34 : null, type === 'expense' ? 27 : null, from, to, 'fruit', 'sheet', actor, key])).rows[0].r;
      const blocked = async (key, options) => { const s = await snapshot(); assert.deepEqual(await manual(key, options), { status: 'duplicate_source' }); assert.deepEqual(await snapshot(), s, 'no voucher, movement or audit'); };
      const withId = (b, date) => sourceOf(b).replace(b.date, date);
      const other = octoberDay();
      for (const existing of [false, true]) {
        // Manual entry first: the settlement is refused, on that day and on another one.
        const date = octoberDay(), id = await receipt(date, 100000); let b = base(date, [id], 100000, 99000);
        if (existing) b = { ...b, payment: (await pay([id], [99000], date)).paymentTransactionId, at: null };
        for (const keyDate of [date, other]) {
          const taken = { ...b, key: randomUUID(), word: word() }, created = await manual(withId(taken, keyDate), { date: keyDate });
          assert.equal(created.status, 'created'); assert.deepEqual(Object.keys(created).sort(), ['businessDate', 'operationId', 'status', 'transactionId']);
          await refused(taken, 'sheet_source_used');
          assert.equal((await manual(withId(taken, keyDate), { date: keyDate })).status, 'duplicate_source', 'the existing unique key still answers');
          if (keyDate === date) { // A cancelled manual entry holds nothing.
            await db.query('begin'); await db.query("update ledger_transactions set status='cancelled' where id=$1", [created.transactionId]);
            assert.equal((await settle({ ...taken, key: randomUUID() })).status, 'settled'); await db.query('rollback');
          }
        }
        // Settlement first: the manual entry is refused under any date, spacing or letter case.
        const r = await settle(b); assert.equal(r.status, 'settled'); assert.equal(r.paymentCreated, !existing);
        await blocked(sourceOf(b), { date }); await blocked(` ${sourceOf(b)} `, { date }); await blocked(withId(b, other), { date: other });
        await blocked(sourceOf(b).replace('expense-an', 'Expense-An'), { date }); await blocked(sourceOf(b), { date, type: 'balance_adjustment' });
        assert.equal((await settle(b)).replayed, true); assert.equal((await status(b)).status, 'completed');
        // Everything else about manual entries is as before.
        assert.equal((await manual(sourceOf(b), { date, actor: 3 })).status, 'forbidden');
        const different = [`sheet-entry:${FILE}:20261001:${date}:expense-electricity-${word()}`, sourceOf(b).replace(':20261001:', ':20260901:'), sourceOf(b).replace(FILE, 'another-ledger-file-2025'), `sheet-recon:${date}:${word()}`, null, null];
        for (const key of different) {
          const made = await manual(key, { date, amount: 800 }); assert.equal(made.status, 'created', String(key));
          const row = await one("select t.source_key, (select json_agg(m.amount) from ledger_movements m where m.transaction_id=t.id) as moved, (select count(*)::int from ledger_audit_logs where entity_type='transaction' and entity_id=t.id and action='created') as audits from ledger_transactions t where id=$1", [made.transactionId]);
          assert.deepEqual(row, { source_key: key, moved: [-800], audits: 1 });
        }
        assert.equal((await manual(null, { date, type: 'transfer', to: 2 })).status, 'created');
      }
      // Both paths at once, five times for a new payment and five for a recorded one: exactly one booking.
      const clients = []; for (let i = 0; i < 6; i++) clients.push(await cluster.connect('service_role'));
      const won = new Set();
      for (let round = 0; round < 10; round++) {
        const date = octoberDay(), id = await receipt(date, 100000), recorded = round % 2 === 1; let b = base(date, [id], 100000, 99000);
        if (recorded) b = { ...b, payment: (await pay([id], [99000], date)).paymentTransactionId, at: null };
        const cash0 = await cash(), moved = (await rows('select 1 from ledger_movements')).length, order = clients.map((_, i) => (i + (round >> 1)) % 2);
        const results = await Promise.all(clients.map((c, i) => order[i] ? manual(sourceOf(b), { date }, c) : settle({ ...b, key: randomUUID() }, c)));
        const ok = results.filter(r => ['created', 'settled'].includes(r.status)); assert.equal(ok.length, 1, JSON.stringify(results)); won.add(ok[0].status);
        for (const r of results) if (r !== ok[0]) assert.ok(['duplicate_source', 'sheet_source_used', 'already_settled'].includes(r.status), r.status);
        const expected = recorded && ok[0].status === 'settled' ? 0 : 1; // a recorded payment is not paid again
        assert.equal((await rows('select 1 from ledger_movements')).length - moved, expected); assert.equal(await cash() - cash0, expected ? -99000 : 0);
        assert.equal(Number((await one("select count(*) as n from ledger_transactions where (source_type='manual' and source_key=$1) or source_snapshot->>'sheetSourceKey'=$1", [sourceOf(b)])).n), 1);
      }
      // Each side waits for the other's uncommitted booking instead of missing it.
      for (const manualFirst of [true, false]) {
        const date = octoberDay(), b = base(date, [await receipt(date, 100000)], 100000, 99000), [holder, waiter] = clients;
        await holder.query('begin'); assert.ok(['created', 'settled'].includes((await (manualFirst ? manual(sourceOf(b), { date }, holder) : settle(b, holder))).status));
        const waiting = manualFirst ? settle(b, waiter) : manual(sourceOf(b), { date }, waiter); let blockedOnLock = false;
        for (let i = 0; i < 100 && !blockedOnLock; i++) { blockedOnLock = !!(await one("select 1 as w from pg_locks where locktype='advisory' and not granted")); if (!blockedOnLock) await new Promise(resolve => setTimeout(resolve, 20)); }
        assert.ok(blockedOnLock); await holder.query('commit');
        assert.equal((await waiting).status, manualFirst ? 'sheet_source_used' : 'duplicate_source');
      }
      t.diagnostic(`winners seen: ${[...won].join(', ')}`);
    });

    await t.test('a repeated request is completed only while every piece of ledger evidence agrees', async () => {
      for (const existing of [false, true]) {
        const date = octoberDay(), a = await receipt(date, 60000), c = await receipt(date, 100000); let b = base(date, [a, c], 160000, 159000);
        if (existing) { const p = await pay([a, c], [60000, 99000], date); b = base(date, [c], 160000, 159000, { payment: p.paymentTransactionId, at: null }); }
        const r = await settle(b); assert.equal(r.status, 'settled'); assert.equal((await status(b)).status, 'completed');
        const payment = r.paymentTransactionId, off = r.payables.find(x => x.payableId === c).writeoffTransactionId;
        const damage = {
          'payment amount': `update ledger_transactions set amount=amount-1 where id=${payment}`,
          'payment cancelled': `update ledger_transactions set status='cancelled' where id=${payment}`,
          'cash movement amount': `update ledger_movements set amount=amount-1 where transaction_id=${payment}`,
          'cash movement account': `update ledger_movements set fund_account_id=2 where transaction_id=${payment}`,
          'cash movement missing': `delete from ledger_movements where transaction_id=${payment}`,
          'payment audit missing': `delete from ledger_audit_logs where entity_id=${payment} and action='payable_payment_created'`,
          'writeoff amount': `update ledger_transactions set amount=amount+1 where id=${off}`,
          'writeoff cancelled': `update ledger_transactions set status='cancelled' where id=${off}`,
          'writeoff source': `update ledger_transactions set source_snapshot=source_snapshot||'{"sheetSourceKey":"x"}' where id=${off}`,
          'writeoff moved cash': `insert into ledger_movements(transaction_id,fund_account_id,amount) values(${off},1,-1000)`,
          'writeoff audit missing': `delete from ledger_audit_logs where entity_id=${off} and action='payable_small_difference_settled'`,
          'writeoff allocation missing': `delete from ledger_payable_allocations where payment_transaction_id=${off}`,
          'allocation of the settled receipt': `update ledger_payable_allocations set allocated_amount=allocated_amount-1 where payment_transaction_id=${payment} and payable_id=${c}`,
          'allocation of the other receipt': `update ledger_payable_allocations set allocated_amount=allocated_amount-1 where payment_transaction_id=${payment} and payable_id=${a}`,
          'other receipt allocation missing': `delete from ledger_payable_allocations where payment_transaction_id=${payment} and payable_id=${a}`,
          'other receipt status': `update ledger_payables set status='partially_paid' where id=${a}`,
          'other receipt amount': `update ledger_payables set original_amount=original_amount+1 where id=${a}`,
          'recorded result': `update ledger_payable_payment_requests set result=result-'payables' where request_id='${b.key}'`,
          'recorded result unreadable': `update ledger_payable_payment_requests set result=result||'{"paymentTransactionId":"x"}' where request_id='${b.key}'`,
          'request missing': `delete from ledger_payable_payment_requests where request_id='${b.key}'`,
        };
        for (const [name, sql] of Object.entries(damage)) {
          await db.query('begin');
          try {
            await db.query('set local session_replication_role=replica'); assert.equal((await db.query(sql)).rowCount, 1, name); await db.query('set local session_replication_role=origin');
            const s = await snapshot();
            assert.deepEqual(await status(b), { status: 'unconfirmed', resendable: false }, name);
            assert.equal((await settle(b)).status, 'settlement_evidence_mismatch', name);
            assert.deepEqual(await snapshot(), s, `${name}: nothing written`);
          } finally { await db.query('rollback'); }
        }
        assert.equal((await settle(b)).replayed, true); assert.equal((await status(b)).status, 'completed');
      }
      // The status read works in a read-only transaction and tells an unknown key apart.
      const date = octoberDay(), b = base(date, [await receipt(date, 100000)], 100000, 99000); await settle(b);
      await db.query('begin read only'); const known = await status(b), unknown = await status({ ...b, key: randomUUID() }); await db.query('rollback');
      assert.equal(known.status, 'completed'); assert.deepEqual(unknown, { status: 'unconfirmed', resendable: true });
    });

    await t.test('existing payment (#6515 shape): only the difference is recorded', async () => {
      const date = nextDay(), ids = []; for (const amount of [80000, 69000, 42000, 160000]) ids.push(await receipt(date, amount));
      const p = await pay(ids, [80000, 69000, 42000, 159000], date), cash0 = await cash(), movements = (await rows('select 1 from ledger_movements')).length;
      const paymentRow = await one('select * from ledger_transactions where id=$1', [p.paymentTransactionId]);
      await refused(base(date, [ids[3]], 1000, 500), 'existing_payment_found');
      const b = base(date, [ids[3]], 351000, 350000, { payment: p.paymentTransactionId, at: null });
      await refused({ ...b, key: randomUUID(), account: 2 }, 'payment_mismatch');
      await refused({ ...b, key: randomUUID(), originalAmount: 350500, paidAmount: 349500 }, 'payment_mismatch');
      await refused({ ...b, key: randomUUID(), originalAmount: 350500 }, 'original_amount_mismatch');
      const r = await settle(b);
      assert.equal(r.status, 'settled'); assert.equal(r.paymentCreated, false); assert.equal(await cash(), cash0);
      assert.equal((await rows('select 1 from ledger_movements')).length, movements);
      assert.deepEqual(await one('select * from ledger_transactions where id=$1', [p.paymentTransactionId]), paymentRow, 'the payment row is untouched');
      assert.deepEqual(await paidState(ids), ['paid', 'paid', 'paid', 'paid']); assert.equal((await status(b)).status, 'completed');
    });

    await t.test('amount limits: 1 and 9,999 settle; 0, 10,000 and overpayment do not', async () => {
      for (const difference of [1, 9999]) { const date = nextDay(), id = await receipt(date, 100000); assert.equal((await settle(base(date, [id], 100000, 100000 - difference))).status, 'settled'); assert.deepEqual(await paidState([id]), ['paid']); }
      const date = nextDay(), id = await receipt(date, 100000), other = await receipt(date, 100000);
      await refused(base(date, [id, other], 200000, 200000), 'no_difference');
      await refused(base(date, [id, other], 200000, 190000), 'difference_limit_exceeded');
      await refused(base(date, [id, other], 200000, 201000), 'overpaid');
      // Splitting 12,000 into two 6,000 requests: each must name every open receipt of the day.
      await refused(base(date, [id], 100000, 94000), 'payables_changed'); await refused(base(date, [other], 100000, 94000), 'payables_changed');
      assert.equal((await pay([id, other], [100000, 100000], date)).status, 'paid', 'no difference: ordinary payment is unchanged');
      const small = nextDay(), a = await receipt(small, 9000), c = await receipt(small, 8000);
      await refused(base(small, [a, c], 17000, 7500), 'difference_exceeds_receipt');
    });

    await t.test('partial payment, other day, other party, credit, category, account, dates and closed month are held', async () => {
      const date = nextDay(), id = await receipt(date, 100000);
      assert.equal((await pay([id], [40000], date)).status, 'paid');
      await refused(base(date, [id], 60000, 59000), 'existing_payment_found'); assert.deepEqual(await paidState([id]), ['partially_paid']);
      // Two payments on one receipt are not one settlement.
      const second = await pay([id], [59000], date); await refused(base(date, [id], 60000, 59000, { payment: second.paymentTransactionId, at: null }), 'payment_mismatch');
      const same = nextDay(), other = await receipt(same, 100000, { party: 28 });
      await refused(base(same, [other], 100000, 99000, { party: 28 }), 'party_not_eligible'); await refused(base(same, [other], 100000, 99000), 'payables_changed');
      for (const options of [{ snapshot: {} }, { category: 4 }, { due: '2026-12-31' }]) { const d = nextDay(), x = await receipt(d, 100000, options); await refused(base(d, [x], 100000, 99000), 'purchase_not_eligible'); }
      const d = nextDay(), x = await receipt(d, 100000), ok = base(d, [x], 100000, 99000);
      await refused({ ...ok, key: randomUUID(), originalAmount: 100500, paidAmount: 99500 }, 'original_amount_mismatch');
      await refused({ ...ok, key: randomUUID(), account: 999 }, 'invalid_account');
      const clearing = await one("select id from ledger_fund_accounts where type='card_clearing' limit 1"); assert.ok(clearing);
      await refused({ ...ok, key: randomUUID(), account: Number(clearing.id) }, 'invalid_account');
      // The business day runs 03:00 to 02:59:59 Vietnam time.
      const next = `2026-12-${String(day + 1).padStart(2, '0')}`;
      await refused({ ...ok, key: randomUUID(), at: `${next}T03:00:00+07:00` }, 'business_date_mismatch'); await refused({ ...ok, key: randomUUID(), at: `${d}T02:59:59+07:00` }, 'business_date_mismatch');
      await refused({ ...ok, key: randomUUID(), date: '2099-01-01', at: '2099-01-01T12:00:00+07:00' }, 'business_date_mismatch');
      await refused({ ...ok, key: randomUUID(), date: '2026-11-20', at: '2026-11-20T12:00:00+07:00' }, 'month_closed');
      for (const bad of [{ basis: 'credit' }, { sheet: '  ' }, { payableIds: [] }, { payableIds: [x, x] }, { at: null }, { payment: 1 }, { paidAmount: 0 }]) await refused({ ...ok, key: randomUUID(), ...bad }, 'invalid_input');
      for (const actor of [1, 3, 99]) await refused({ ...ok, key: randomUUID(), actor }, 'forbidden');
      assert.equal((await settle({ ...ok, at: `${next}T02:59:59+07:00` })).status, 'settled', 'last second of the business day');
      const rejected = { ...ok, key: randomUUID() }; assert.equal((await settle(rejected)).status, 'already_settled');
      assert.deepEqual(await status(rejected), { status: 'rejected', reason: 'already_settled' });
    });

    await t.test('a failure after the payment rolls everything back; the same key then succeeds', async () => {
      const date = nextDay(), id = await receipt(date, 100000), b = base(date, [id], 100000, 99000), s = await snapshot();
      await db.query(`create function f9b_fail() returns trigger language plpgsql as $$begin raise exception 'boom';end$$;
        create trigger f9b_fail before insert on ledger_audit_logs for each row when (new.action='payable_small_difference_settled') execute function f9b_fail()`);
      await assert.rejects(settle(b), /boom/); assert.deepEqual(await snapshot(), s); assert.deepEqual(await status(b), { status: 'unconfirmed', resendable: true });
      await db.query('drop trigger f9b_fail on ledger_audit_logs; drop function f9b_fail()');
      assert.equal((await settle(b)).status, 'settled');
    });

    await t.test('concurrency: same key, different keys, an ordinary payment and a month close', async () => {
      const clients = []; for (let i = 0; i < 8; i++) clients.push(await cluster.connect('service_role'));
      const count = async id => one("select count(*) filter (where t.type='payable_payment')::int as payments, count(*) filter (where t.type='expense')::int as writeoffs, sum(a.allocated_amount)::int as total from ledger_payable_allocations a join ledger_transactions t on t.id=a.payment_transaction_id where a.payable_id=$1", [id]);
      let date = nextDay(), id = await receipt(date, 100000), b = base(date, [id], 100000, 99000);
      let results = await Promise.all(clients.map(c => settle(b, c))); const first = results.filter(r => !r.replayed); assert.equal(first.length, 1); assert.equal(first[0].status, 'settled');
      for (const r of results) if (r !== first[0]) assert.deepEqual(r, { ...first[0], replayed: true });
      assert.deepEqual(await count(id), { payments: 1, writeoffs: 1, total: 100000 });
      date = nextDay(); id = await receipt(date, 100000);
      results = await Promise.all(clients.map(c => settle(base(date, [id], 100000, 99000), c)));
      assert.equal(results.filter(r => r.status === 'settled').length, 1); assert.equal(results.filter(r => r.status === 'already_settled').length, 7); assert.deepEqual(await count(id), { payments: 1, writeoffs: 1, total: 100000 });
      date = nextDay(); id = await receipt(date, 100000);
      results = await Promise.all(clients.map((c, i) => i % 2 ? pay([id], [100000], date, c) : settle(base(date, [id], 100000, 99000), c)));
      assert.equal(results.filter(r => ['settled', 'paid'].includes(r.status)).length, 1); assert.equal((await count(id)).payments, 1); assert.equal((await count(id)).total, 100000);
      // A close holding the month lock finishes first; the waiting settlement then sees a closed month.
      date = nextDay(); id = await receipt(date, 100000); b = base(date, [id], 100000, 99000);
      const closer = await cluster.connect(null); await closer.query('begin'); await closer.query("select pg_advisory_xact_lock(hashtext('ledger_month_close'),hashtext('2026-12-01'))");
      const waiting = settle(b, clients[0]);
      for (let i = 0; i < 100 && !(await one("select 1 as w from pg_locks where locktype='advisory' and not granted")); i++) await new Promise(resolve => setTimeout(resolve, 20));
      await closer.query("insert into ledger_month_closures(month,status) values('2026-12-01','closed')"); await closer.query('commit');
      assert.equal((await waiting).status, 'month_closed'); await db.query("delete from ledger_month_closures where month='2026-12-01'");
      assert.ok(day < 25, 'fixture days stay in the past');
    });

    await t.test('only service_role may execute; the helpers are internal', async () => {
      const rights = await rows(`select p.proname, r.role, has_function_privilege(r.role, p.oid, 'execute') as ok from pg_proc p, unnest(array['anon','authenticated','service_role']) r(role) where p.proname in ('${NAME}','${STATUS}','ledger_purchase_difference_payload_v1','ledger_purchase_difference_state_v1','ledger_sheet_source_id_v1','ledger_sheet_source_guard_v1')`);
      assert.equal(rights.length, 18); for (const r of rights) assert.equal(r.ok, r.role === 'service_role' && [NAME, STATUS].includes(r.proname), `${r.proname} ${r.role}`);
    });
  } finally { await cluster.stop(); }
});
