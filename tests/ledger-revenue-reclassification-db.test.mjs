import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { initializePosCloseDatabase } from './helpers/pos-business-day-close-fixture.mjs';
import { nativeInventoryPostgres } from './helpers/inventory-native-postgres.mjs';
import { aggregateEffectiveRevenue } from '../lib/ledger/effective-revenue.ts';
import { calculateMonthCloseOperatingSummary } from '../lib/ledger/month-close-operating.ts';

const read = name => readFileSync(`supabase/migrations/${name}`, 'utf8').replace(/^\uFEFF/, '');
const formal = readFileSync('supabase/migrations/20261202125159_ledger_revenue_reclassification.sql', 'utf8');
const one = async (db, sql, args = []) => (await db.query(sql, args)).rows[0];
const call = async (db, name, args) => (await one(db,
  `select public.${name}(${args.map((_, i) => `$${i + 1}`).join(',')}) result`, args)).result;
const detail = (db, id, actor = 1) => call(db, 'ledger_revenue_reclass_detail_v1', [actor, id]);
const apply = (db, payload, request = randomUUID(), actor = 1) =>
  call(db, 'ledger_revenue_reclass_apply_v1', [actor, request, payload]);
const reverse = (db, id, target, request = randomUUID(), reason = 'Evidence corrected') =>
  call(db, 'ledger_revenue_reclass_reverse_v1', [1, request, id, target, reason]);
const projection = (db, from = '2026-11-01', to = '2026-11-30') =>
  call(db, 'ledger_revenue_reclass_projection_v1', [from, to]);
const preflight = (db, month) => call(db, 'ledger_close_preflight_v1', [month, 1]);
const close = (db, month, hash) => call(db, 'ledger_close_month_v1', [month, hash, {}, {}, 'a'.repeat(64), 1]);
const facts = (db) => one(db, `select
  (select jsonb_agg(to_jsonb(t) order by id) from ledger_transactions t) transactions,
  (select jsonb_agg(to_jsonb(m) order by id) from ledger_movements m) movements`);

async function install(db) {
  await initializePosCloseDatabase(db);
  await db.exec(`alter table pos_sales_receipts add column ref_id text;
    alter table ledger_fund_accounts add column is_business_fund boolean not null default true;
    alter table ledger_transactions add column economic_effect_sign smallint not null default 1,
      add column display_snapshot jsonb not null default '{}';
    alter table ledger_candidates add column updated_at timestamptz default now(),
      add column resolved_transaction_id bigint references ledger_transactions(id);
    create table ledger_payables(id bigint primary key, original_amount numeric, status text, party_id bigint,
      expense_transaction_id bigint references ledger_transactions(id));
    create table ledger_payable_allocations(payable_id bigint, payment_transaction_id bigint references ledger_transactions(id), allocated_amount numeric);
    create table ledger_recurring_expense_plans(id bigint primary key, is_active boolean,effective_from date,effective_to date);
    create table ledger_reserve_plans(id bigint primary key,is_active boolean,target_amount numeric);
    create table ledger_reserve_entries(reserve_plan_id bigint,entry_type text,amount numeric,occurred_at timestamptz);
    create table ledger_card_fee_closures(id bigint primary key,updated_at timestamptz,fee_month date,status text,fee_amount numeric);
    create table ledger_card_fee_allocation_lines(closure_id bigint,pos_card_transaction_id bigint,allocated_fee_amount numeric);
    create function public.ledger_card_sale_consumed_v1(bigint) returns numeric language sql as $$select 0::numeric$$;
    create function public.ledger_owner_payable_anchor_adjustment_v1(date) returns numeric language sql as $$select 0::numeric$$;
    drop table ledger_month_closures;`);
  const month = read('202608210008_add_ledger_month_close_corrections.sql');
  await db.exec(month.slice(0, month.indexOf('alter table public.ledger_transactions')));
  const reopen = read('20260916161512_add_ledger_month_reopen.sql');
  await db.exec(reopen.slice(0, reopen.indexOf('-- Keep the current profit-capacity contract')));
  const payroll = read('20261114132205_payroll_selected_employee_payment_safety.sql');
  const lock = payroll.indexOf('create function public.payroll_lock_months_v1');
  await db.exec(payroll.slice(lock, payroll.indexOf('\ndo $safety$', lock)));
  const closePatch = payroll.indexOf("v_definition:=replace(pg_get_functiondef('public.ledger_close_month_v1");
  const closePatchStart = payroll.lastIndexOf('do $safety$', closePatch);
  await db.exec(payroll.slice(closePatchStart, payroll.indexOf('$safety$;', closePatch) + '$safety$;'.length));
  const owner = read('202608210009_add_owner_settlements.sql');
  const actor = owner.indexOf('create or replace function public.ledger_owner_role_v1');
  await db.exec(owner.slice(actor, owner.indexOf('\n', actor)));
  await db.exec(read('20261029100000_manual_transaction_update_cancel.sql'));
  await db.exec(read('20261002062405_fix_preflight_inactive_recurring_plans.sql'));
  const removePayroll = read('20261003090000_close_ledger_before_payroll_payment.sql');
  const preflightPatch = removePayroll.indexOf('do $preflight_payroll$');
  await db.exec(removePayroll.slice(preflightPatch, removePayroll.indexOf('$preflight_payroll$;', preflightPatch) + '$preflight_payroll$;'.length));
  await db.exec(read('20261104165206_fix_ledger_close_preflight_valid_manual_payable_20261104.sql'));
  const coca = read('20261119071107_coca_cola_owner_payable_balance_anchor.sql');
  const cocaPatch = coca.indexOf('do $anchor_preflight$');
  await db.exec(coca.slice(cocaPatch, coca.indexOf('end $anchor_preflight$;', cocaPatch) + 'end $anchor_preflight$;'.length));
}

async function seed(db, { id, amount, date = '2026-11-23', type = 'balance_adjustment', account = 3,
  category = '기타 수입', recognition = date.slice(0, 7) + '-01', memo = 'Manual statement entry',
  sourceType = 'manual', sourceKey = null, sourceSnapshot = {}, displaySnapshot = { titleOverride: 'Bank statement receipt' },
  status = 'confirmed' }) {
  await db.query(`insert into ledger_transactions(id, operation_id, type, occurred_at, business_date, recognition_month,
    amount, category_id, status, source_type, source_key, source_snapshot, display_snapshot, memo, created_by, confirmed_by,
    source_fingerprint, source_synced_at)
    values ($1, gen_random_uuid(), $2, $3::date + time '12:00', $3, case when $2 in ('income','sales','expense') then $4::date end,
    abs($5::numeric), case when $2 in ('income','sales','expense') then (select id from ledger_categories where name=$6) end,
    $7, $8, $9, $10, $11, $12, 1, 1,
    case when $8 <> 'manual' then md5($1::bigint::text) end, case when $8 <> 'manual' then now() end)`,
    [id, type, date, recognition, amount, category, status, sourceType,
    sourceKey, sourceSnapshot, displaySnapshot, memo]);
  await db.query('insert into ledger_movements(transaction_id, fund_account_id, amount) values ($1,$2,$3)', [id, account, amount]);
  return id;
}

async function payload(db, id, options = {}) {
  const source = await detail(db, id);
  return { transactionId: id, expectedVersion: source.version, businessDate: source.businessDate,
    salesAmount: 100, paymentSwitchAmount: 0, evidence: `Statement item ${id}`, reason: 'Verified sale', linked: [], ...options };
}

async function linked(db, id, options = {}) {
  return { transactionId: id, expectedVersion: (await detail(db, id)).version, ...options };
}

async function waitForPid(db, waiter, blocker) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if ((await one(db, 'select $2::int = any(pg_blocking_pids($1)) waiting', [waiter.processID, blocker.processID])).waiting) return;
    await delay(20);
  }
  assert.fail('Expected the second PostgreSQL session to wait on the first one');
}

test('BABA revenue reclassification in isolated native PostgreSQL', {
  skip: !process.env.QA_POSTGRES_BIN && 'No local PostgreSQL configured', timeout: 180_000,
}, async t => {
  const runtime = await nativeInventoryPostgres({ testContext: t });
  t.diagnostic(runtime.version);
  const db = new runtime.Database();
  await install(db);
  for (const row of [
    { id: 5396, amount: -748_100, account: 1 },
    { id: 5397, amount: 2_156_200 },
    { id: 5390, amount: -376_800, date: '2026-11-13', account: 1 },
    { id: 5391, amount: 624_800, date: '2026-11-13' },
    { id: 5392, amount: 396_000, date: '2026-11-18', account: 1 },
    { id: 5393, amount: 582_400, date: '2026-11-20', account: 1 },
    { id: 5426, amount: 13_000_000, date: '2026-11-24', type: 'income' },
    { id: 5465, amount: 627_000, date: '2026-11-27', type: 'income' },
  ]) await seed(db, row);
  const before = await facts(db);
  const legacyHash = (await preflight(db, '2026-11-01')).preflightHash;
  await db.exec(formal);
  assert.deepEqual(await facts(db), before);
  assert.equal((await preflight(db, '2026-11-01')).preflightHash, legacyHash);
  assert.equal((await preflight(db, '2026-11-01')).revenueReclassDigest, '');

  let applied23;
  let applied13;
  await t.test('11/23 evidence, exact reconstructed switch and 11/13 residual', async () => {
    const debit = await linked(db, 5396);
    assert.equal((await detail(db, 5396)).linkedEligible, true);
    const raw = await payload(db, 5397, { salesAmount: 1_408_100, paymentSwitchAmount: 847_100, linked: [debit] });
    const tooLarge = await apply(db, raw);
    assert.equal(tooLarge.status, 'allocation_exceeds_gross');
    assert.equal(tooLarge.anchorSalesAmount + tooLarge.paymentSwitchAmount - tooLarge.grossAmount, 99_000);
    assert.equal((await apply(db, { ...raw, linked: [{ ...debit, salesAmount: 99_000 }] })).status, 'linked_evidence_required');
    assert.equal((await apply(db, { ...raw, linked: [debit, debit] })).status, 'duplicate_transaction');

    const exact = { ...raw, linked: [{ ...debit, salesAmount: 99_000, salesEvidence: 'Signed cash sale slip 23-A' }] };
    const id = randomUUID();
    applied23 = await apply(db, exact, id);
    assert.equal(applied23.status, 'applied');
    assert.deepEqual(await apply(db, exact, id), { ...applied23, replayed: true });
    assert.equal((await apply(db, { ...exact, reason: 'Different request' }, id)).status, 'request_conflict');
    assert.equal((await apply(db, exact)).status, 'already_active');
    assert.deepEqual([applied23.salesAmount, applied23.anchorSalesAmount, applied23.linkedSalesAmount,
      applied23.linkedOutflowAmount, applied23.remainingAmount, applied23.reconciliationDifference],
    [1_408_100, 1_309_100, 99_000, 748_100, 0, 0]);
    assert.deepEqual(applied23.linked.map(({ transactionId, debitAmount, salesAmount, accountId, paymentSwitchAmount }) =>
      [transactionId, debitAmount, salesAmount, accountId, paymentSwitchAmount]), [[5396, 748_100, 99_000, 1, 847_100]]);
    assert.equal((await detail(db, 5396)).history[0].canReverse, false);
    assert.equal((await detail(db, 5397)).history[0].canReverse, true);
    assert.equal((await apply(db, await payload(db, 5391, { salesAmount: 242_000,
      paymentSwitchAmount: 382_800, linked: [debit] }))).status, 'already_active');

    applied13 = await apply(db, await payload(db, 5391, { salesAmount: 242_000, paymentSwitchAmount: 382_800,
      linked: [await linked(db, 5390)] }));
    assert.equal(applied13.status, 'applied');
    assert.deepEqual([applied13.remainingAmount, applied13.reconciliationDifference], [0, 6_000]);
    assert.deepEqual((await projection(db)).map(row => row.id), [applied23.reclassificationId, applied13.reclassificationId]);
    assert.deepEqual(await facts(db), before);
  });

  await t.test('preflight changes and read-only late POS matches; immutable reversal restores projection', async () => {
    const active = await preflight(db, '2026-11-01');
    assert.equal(active.revenueReclassDigest, `${applied23.reclassificationId},${applied13.reclassificationId}`);
    assert.notEqual(active.preflightHash, legacyHash);
    await db.exec(`insert into pos_sales_receipts(id,ref_no,ref_id,business_date,payment_status,is_canceled,final_amount)
      values (23,'RECEIPT-23','99488ab9-dde9-4513-95bf-fbc4d56b0520','2026-11-23',3,false,99000),
      (24,'CANCELLED-23',null,'2026-11-23',3,true,99000),(25,'OTHER-DAY',null,'2026-11-24',3,false,99000)`);
    assert.deepEqual((await detail(db, 5397)).possiblePosDuplicates.map(row => [row.receiptId, row.transactionId]), [[23, 5396]]);
    const late = await preflight(db, '2026-11-01');
    assert.notEqual(late.preflightHash, active.preflightHash);
    assert.ok(late.warnings.some(row => row.code === 'REVENUE_RECLASS_POSSIBLE_POS_DUPLICATE'));
    assert.equal(late.canClose, active.canClose);
    assert.equal((await reverse(db, 5396, applied23.reclassificationId)).status, 'not_found');
    await assert.rejects(db.query("update ledger_revenue_private.events set data='{}'"), /IMMUTABLE_EVENT/);
    await assert.rejects(db.query('delete from ledger_revenue_private.events'), /IMMUTABLE_EVENT/);
    await assert.rejects(db.query('truncate ledger_revenue_private.events cascade'), /IMMUTABLE_EVENT/);
    const id = randomUUID();
    const reversed = await reverse(db, 5397, applied23.reclassificationId, id);
    assert.equal(reversed.status, 'reversed');
    assert.deepEqual(await reverse(db, 5397, applied23.reclassificationId, id), { ...reversed, replayed: true });
    assert.equal((await reverse(db, 5397, applied23.reclassificationId)).status, 'already_reversed');
    assert.equal((await detail(db, 5397)).history[0].reversalReason, 'Evidence corrected');
    assert.deepEqual((await projection(db)).map(row => row.id), [applied13.reclassificationId]);
    assert.equal((await reverse(db, 5391, applied13.reclassificationId)).status, 'reversed');
    const after = await preflight(db, '2026-11-01');
    assert.equal(after.revenueReclassDigest, '');
    assert.notEqual(after.preflightHash, legacyHash, 'apply + reverse still invalidates an earlier snapshot');
    assert.deepEqual(await facts(db), before);
    assert.equal((await one(db, "select count(*)::int n from ledger_audit_logs where entity_type='revenue_reclassification'")).n, 4);
  });

  await t.test('November close reconciles the same original sales, income and expense before, after and after reversal', async st => {
    for (const row of [
      { id: 6001, amount: 770_062_420, type: 'sales', date: '2026-11-21', category: 'POS 매출',
        account: 1, sourceType: 'pos_sales_daily_payment', sourceKey: 'pos:2026-11-21:cash' },
      { id: 6002, amount: 294_711, type: 'income', date: '2026-11-21', account: 1 },
      { id: 6003, amount: -443_975_716, type: 'expense', date: '2026-11-21', category: '기타 비용', account: 1 },
    ]) await seed(db, row);
    await db.exec(`insert into pos_sales_receipts(id,ref_no,business_date,payment_status,is_canceled,final_amount)
      values (20,'SEPARATE-BAR-20','2026-11-20',3,false,572400)`);
    const state = await facts(db);
    const archived = await preflight(db, '2026-11-01');
    async function readOperating() {
      const recognized = (await db.query(`select t.type, t.amount, t.economic_effect_sign,
        t.source_type, t.source_key, jsonb_build_object('name', c.name) category
        from ledger_transactions t join ledger_categories c on c.id = t.category_id
        where t.recognition_month = '2026-11-01' and t.status = 'confirmed' order by t.id`)).rows;
      const effective = aggregateEffectiveRevenue('2026-11', await projection(db));
      const { operatingResult } = calculateMonthCloseOperatingSummary('2026-11', recognized, [], effective);
      return {
        ...operatingResult, totalIncome: operatingResult.revenue + operatingResult.otherIncome,
        otherIncomeReclassified: effective.otherIncomeReduction, balanceReceiptsReclassified: effective.reclassifiedFundSales,
      };
    }
    const baseline = await readOperating();
    assert.deepEqual(baseline, {
      revenue: 770_062_420, otherIncome: 13_921_711, totalIncome: 783_984_131, expense: 443_975_716,
      operatingProfit: 326_086_704, incomeInclusiveProfit: 340_008_415, otherIncomeReclassified: 0, balanceReceiptsReclassified: 0,
    });
    assert.equal((await apply(db, await payload(db, 5393, { salesAmount: -1 }))).status, 'invalid_input');
    const bar = await apply(db, await payload(db, 5393, { salesAmount: 572_400, evidence: 'Separate BAR3 evidence' }));
    assert.equal(bar.status, 'applied');
    assert.deepEqual([bar.salesAmount, bar.paymentSwitchAmount, bar.remainingAmount, bar.reconciliationDifference],
      [572_400, 0, 10_000, 10_000]);
    assert.deepEqual((await detail(db, 5393)).possiblePosDuplicates.map(row => row.receiptId), [20]);
    const receipts = [bar,
      await apply(db, await payload(db, 5391, { salesAmount: 242_000, paymentSwitchAmount: 382_800, linked: [await linked(db, 5390)] })),
      await apply(db, await payload(db, 5392, { salesAmount: 396_000 })),
      await apply(db, await payload(db, 5397, { salesAmount: 1_408_100, paymentSwitchAmount: 847_100,
        linked: [await linked(db, 5396, { salesAmount: 99_000, salesEvidence: 'Signed cash sale slip 23-A' })] })),
      await apply(db, await payload(db, 5426, { salesAmount: 13_000_000 })),
      await apply(db, await payload(db, 5465, { salesAmount: 627_000 }))];
    assert.ok(receipts.every(row => row.status === 'applied'));
    assert.deepEqual((await projection(db)).filter(row => row.originalType === 'income')
      .map(row => [row.transactionId, row.salesAmount, row.sourceRecognitionMonth]),
      [[5426, 13_000_000, '2026-11-01'], [5465, 627_000, '2026-11-01']]);
    const applied = await readOperating();
    assert.deepEqual(applied, {
      revenue: 786_307_920, otherIncome: 294_711, totalIncome: 786_602_631, expense: 443_975_716,
      operatingProfit: 342_332_204, incomeInclusiveProfit: 342_626_915,
      otherIncomeReclassified: 13_627_000, balanceReceiptsReclassified: 2_618_500,
    });
    assert.equal(applied.revenue - baseline.revenue, 16_245_500);
    assert.equal(applied.totalIncome - baseline.totalIncome, 2_618_500);
    assert.equal(applied.incomeInclusiveProfit - baseline.incomeInclusiveProfit, 2_618_500);
    assert.deepEqual(await facts(db), state);
    for (const row of receipts) {
      assert.equal((await reverse(db, row.transactionId, row.reclassificationId)).status, 'reversed');
    }
    const reverted = await preflight(db, '2026-11-01');
    assert.equal(reverted.revenueReclassDigest, archived.revenueReclassDigest);
    assert.notEqual(reverted.preflightHash, archived.preflightHash);
    assert.deepEqual(await facts(db), state);
    const reversed = await readOperating();
    assert.deepEqual(reversed, baseline);
    st.diagnostic(JSON.stringify({ baseline, applied, reversed }));
  });

  await t.test('permissions, sources, same-month settlement dates, stale movement versions and evidence claims', async () => {
    await seed(db, { id: 5400, amount: 900, type: 'income' });
    await seed(db, { id: 5401, amount: 900, type: 'income', recognition: '2026-10-01' });
    await seed(db, { id: 5402, amount: 900, sourceSnapshot: { ownerCapital: true } });
    await seed(db, { id: 5403, amount: 900, memo: 'Recorded via RECEIPT-23' });
    await seed(db, { id: 5404, amount: 900, sourceKey: 'sheet-adjustment:special' });
    await seed(db, { id: 5405, amount: 900, sourceKey: randomUUID() });
    await seed(db, { id: 5406, amount: -400, account: 3 });
    await seed(db, { id: 5407, amount: -700, account: 1 });
    await seed(db, { id: 5408, amount: 1_200, date: '2026-10-23' });
    await seed(db, { id: 5409, amount: 1_200, status: 'cancelled' });
    await seed(db, { id: 5410, amount: 1_200, account: 4 });
    await seed(db, { id: 5411, amount: 1_200 });
    await db.exec("insert into ledger_payables(id,original_amount,status,expense_transaction_id) values (1,1200,'unpaid',5411)");

    assert.equal((await detail(db, 5400, 3)).status, 'forbidden');
    assert.equal((await detail(db, 9999)).status, 'not_found');
    assert.equal((await apply(db, await payload(db, 5400), randomUUID(), 4)).status, 'forbidden');
    assert.equal((await detail(db, 5401)).blocker, 'unsupported_transaction');
    assert.equal((await detail(db, 5402)).blocker, 'special_transaction');
    assert.equal((await detail(db, 5403)).blocker, 'known_pos_reference');
    assert.equal((await detail(db, 5404)).blocker, 'unsupported_transaction');
    assert.equal((await detail(db, 5409)).eligible, false);
    assert.equal((await detail(db, 5410)).blocker, 'invalid_movements');
    assert.equal((await detail(db, 5411)).blocker, 'linked_transaction');

    const stamp = (await one(db, 'select updated_at::text value from ledger_transactions where id=5405')).value;
    const stale = await payload(db, 5405);
    await db.exec('update ledger_movements set fund_account_id=2 where transaction_id=5405');
    assert.equal((await one(db, 'select updated_at::text value from ledger_transactions where id=5405')).value, stamp);
    assert.equal((await apply(db, stale)).status, 'stale');
    await db.exec('update ledger_movements set fund_account_id=3 where transaction_id=5405');
    assert.equal((await apply(db, await payload(db, 5405, { evidence: 'RECEIPT-23' }))).status, 'known_pos_reference');
    assert.equal((await apply(db, await payload(db, 5405, { paymentSwitchAmount: 400,
      linked: [await linked(db, 5406)] }))).status, 'same_switch_account');
    assert.equal((await apply(db, await payload(db, 5405, { paymentSwitchAmount: 500,
      linked: [await linked(db, 5407)] }))).status, 'linked_switch_exceeds_allocation');
    assert.equal((await apply(db, await payload(db, 5400, { paymentSwitchAmount: 500,
      linked: [await linked(db, 5407)] }))).status, 'income_sales_only');

    const differentDay = await apply(db, await payload(db, 5400, { businessDate: '2026-11-24', evidence: ' Separate   Bar Receipt ' }));
    assert.equal(differentDay.status, 'applied');
    assert.equal(differentDay.targetType, 'sales');
    assert.equal(differentDay.sourceRecognitionMonth, '2026-11-01');
    assert.equal(differentDay.originalBusinessDate, '2026-11-23');
    assert.equal(differentDay.remainingAmount, 800);
    assert.deepEqual((await projection(db, '2026-11-24', '2026-11-24')).map(row => row.transactionId), [5400]);
    assert.equal((await apply(db, await payload(db, 5405, { evidence: 'separate bar RECEIPT' }))).status, 'duplicate_evidence');
    assert.equal((await apply(db, await payload(db, 5408, { businessDate: '2026-11-01' }))).status, 'business_date_mismatch');

    const grants = (await db.query(`select proname, has_function_privilege('anon',oid,'execute') anon,
      has_function_privilege('authenticated',oid,'execute') auth,
      has_function_privilege('service_role',oid,'execute') svc from pg_proc
      where pronamespace='public'::regnamespace and proname like 'ledger_revenue_reclass_%'`)).rows;
    assert.equal(grants.length, 4);
    assert.ok(grants.every(row => !row.anon && !row.auth && row.svc));
    await db.exec('set role service_role');
    try {
      assert.equal((await detail(db, 5400, 2)).status, 'ok');
      assert.equal((await projection(db)).length, 1);
      await assert.rejects(db.query('select * from ledger_revenue_private.events'), /permission denied/);
    } finally { await db.exec('reset role'); }
  });

  await t.test('native concurrent apply, legacy writer and close share the required gates', async () => {
    const first = await runtime.connect(db.name);
    const second = await runtime.connect(db.name);
    try {
      await seed(db, { id: 5500, amount: 900, type: 'income', date: '2026-09-23' });
      await seed(db, { id: 5501, amount: 900, type: 'income', date: '2026-09-23' });
      const oneAllocation = await payload(db, 5500);
      await first.query('begin');
      const won = await apply(first, oneAllocation);
      assert.equal(won.status, 'applied');
      const concurrent = apply(second, oneAllocation);
      await waitForPid(db, second, first);
      await first.query('commit');
      assert.equal((await concurrent).status, 'already_active');

      await assert.rejects(db.query('update ledger_movements set amount=800 where transaction_id=5500'),
        /LEDGER_REVENUE_RECLASS_ACTIVE_SOURCE/);
      await assert.rejects(db.query("update ledger_transactions set memo='changed' where id=5500"),
        /LEDGER_REVENUE_RECLASS_ACTIVE_SOURCE/);
      const ts = (await one(db, 'select updated_at::text value from ledger_transactions where id=5500')).value;
      await assert.rejects(call(db, 'ledger_cancel_manual_transaction_v1', [5500, ts, 'No bypass', 1]),
        /LEDGER_REVENUE_RECLASS_ACTIVE_SOURCE/);
      await assert.rejects(call(db, 'ledger_update_manual_transaction_v2', [5500, ts, { amount: 800 }, 'No bypass', 1]),
        /LEDGER_REVENUE_RECLASS_ACTIVE_SOURCE/);

      const next = await payload(db, 5501);
      await first.query('begin');
      const v = (await one(first, 'select updated_at::text value from ledger_transactions where id=5501')).value;
      assert.equal((await call(first, 'ledger_update_manual_transaction_v2', [5501, v, { amount: 850 }, 'Legacy wins', 1])).status, 'updated');
      const waitsForLegacy = apply(second, next);
      await waitForPid(db, second, first);
      await first.query('commit');
      assert.equal((await waitsForLegacy).status, 'stale');

      const prior = await preflight(db, '2026-09-01');
      const newAllocation = await payload(db, 5501);
      await first.query('begin');
      const applied = await apply(first, newAllocation);
      assert.equal(applied.status, 'applied');
      const concurrentClose = close(second, '2026-09-01', prior.preflightHash);
      await waitForPid(db, second, first);
      await first.query('commit');
      assert.equal((await concurrentClose).status, 'preflight_stale');

      const approved = await preflight(db, '2026-09-01');
      assert.equal((await close(db, '2026-09-01', approved.preflightHash)).status, 'closed');
      assert.equal((await reverse(db, 5501, applied.reclassificationId)).status, 'month_closed');
      assert.equal((await call(db, 'ledger_reopen_month_v1', ['2026-09-01', 'Audit preview', 1])).status, 'reopened');
      assert.equal((await reverse(db, 5501, applied.reclassificationId)).status, 'month_closed');
      assert.equal((await apply(db, newAllocation)).status, 'month_closed');
      assert.equal((await detail(db, 5501)).history[0].canReverse, false);
      assert.equal((await one(db, 'select count(*)::int n from ledger_month_closure_history')).n, 1);

      await seed(db, { id: 5502, amount: 900, date: '2026-10-25' });
      const closeFirstPayload = await payload(db, 5502);
      // Review/reclose September before closing the next month.
      const reclose = await preflight(db, '2026-09-01');
      assert.equal((await close(db, '2026-09-01', reclose.preflightHash)).revision, 2);
      const october = await preflight(db, '2026-10-01');
      await first.query('begin');
      assert.equal((await close(first, '2026-10-01', october.preflightHash)).status, 'closed');
      const closeFirst = apply(second, closeFirstPayload);
      await waitForPid(db, second, first);
      await first.query('commit');
      assert.equal((await closeFirst).status, 'month_closed');
    } finally {
      await Promise.allSettled([first.end(), second.end()]);
    }
  });

  await t.test('an audit failure rolls back the event and claims; reverse makes evidence available', async () => {
    await seed(db, { id: 5600, amount: 500 });
    await seed(db, { id: 5601, amount: 600 });
    const request = randomUUID();
    const input = await payload(db, 5600, { evidence: 'Correctable reference 5600' });
    await db.exec(`create function public.fail_reclass_audit() returns trigger language plpgsql as $$
      begin raise exception 'Injected audit failure'; end $$;
      create trigger fail_reclass_audit before insert on public.ledger_audit_logs
      for each row when (new.action = 'revenue_reclassification_applied') execute function public.fail_reclass_audit();`);
    await assert.rejects(apply(db, input, request), /Injected audit failure/);
    assert.equal((await detail(db, 5600)).eligible, true);
    assert.deepEqual((await detail(db, 5600)).history, []);
    await db.exec('drop trigger fail_reclass_audit on public.ledger_audit_logs; drop function public.fail_reclass_audit()');
    const saved = await apply(db, input, request);
    assert.equal(saved.status, 'applied');
    const replacement = await payload(db, 5601, { evidence: 'correctable REFERENCE 5600' });
    assert.equal((await apply(db, replacement)).status, 'duplicate_evidence');
    assert.equal((await reverse(db, 5600, saved.reclassificationId)).status, 'reversed');
    assert.equal((await apply(db, replacement)).status, 'applied');
    await db.close();
  });
});
