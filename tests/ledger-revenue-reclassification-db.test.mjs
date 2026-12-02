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
const sheetEligibility = read('20261202150447_ledger_revenue_sheet_pos_reconciliation_eligibility.sql');
const legacyRow106Eligibility = read('20261202162501_ledger_revenue_legacy_sheet_settlement_eligibility.sql');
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

const novemberSources = [
  { id: 5390, amount: -376_800, date: '2026-11-13', account: 1, sourceKey: 'sheet-recon:2026-11:pos-1113-cash:v1',
    memo: '11/13 POS 현금 차액 — BAR3 및 8번 테이블' },
  { id: 5391, amount: 624_800, date: '2026-11-13', account: 3, sourceKey: 'sheet-recon:2026-11:pos-1113-cho:v1',
    memo: '11/13 BAR3 Cho 결제 차액' },
  { id: 5392, amount: 396_000, date: '2026-11-18', account: 1, sourceKey: 'sheet-recon:2026-11:pos-1118-cash:v1',
    memo: '11/18 1번 테이블 현금 추가 수납 — 시트 301행' },
  { id: 5393, amount: 582_400, date: '2026-11-20', account: 1, sourceKey: 'sheet-recon:2026-11:pos-1120-cash:v1',
    memo: '11/20 마감 POS 현금 차액' },
  { id: 5396, amount: -748_100, date: '2026-11-23', account: 1, sourceKey: 'sheet-recon:2026-11:pos-1123-cash:v1',
    memo: '11/23 POS 현금 차액 — 시트 402~404행' },
  { id: 5397, amount: 2_156_200, date: '2026-11-23', account: 3, sourceKey: 'sheet-recon:2026-11:pos-1123-cho:v1',
    memo: '11/23 Cho 수납 차액 — 시트 403~405행' },
  { id: 5426, amount: 13_000_000, date: '2026-11-24', type: 'income', account: 3, memo: 'blue label và balentine 21 5tr+8tr' },
  { id: 5465, amount: 627_000, date: '2026-11-27', type: 'income', account: 1,
    memo: '11/27 영업분 14번 테이블 별도 현금 추가금 · 11월 장부 G456 · 실제 수납 시각 미확인(23:59 장부 기입 시각)' },
];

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

function recordSheetCreation(db, id) {
  return db.query(`insert into ledger_audit_logs(actor_user_id, action, entity_type, entity_id, after_snapshot, reason)
    select created_by, 'created', 'transaction', id, to_jsonb(t), 'Verified sheet reconciliation'
    from ledger_transactions t where id = $1`, [id]);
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
  for (const row of novemberSources) {
    await seed(db, { displaySnapshot: {}, ...row });
    if (row.sourceKey) await recordSheetCreation(db, row.id);
  }
  await db.exec(`insert into pos_sales_receipts(id,ref_no,business_date,payment_status,is_canceled,final_amount)
    values (8850,'2601007510','2026-11-13',3,false,null), (8867,'2601007527','2026-11-13',3,false,null),
      (9009,'2601007667','2026-11-20',3,false,null), (9069,'2601007727','2026-11-23',3,false,null),
      (9070,'2601007728','2026-11-23',3,false,null)`);
  const before = await facts(db);
  const legacyHash = (await preflight(db, '2026-11-01')).preflightHash;
  await db.exec(formal);
  assert.deepEqual(await facts(db), before);
  assert.equal((await preflight(db, '2026-11-01')).preflightHash, legacyHash);
  assert.equal((await preflight(db, '2026-11-01')).revenueReclassDigest, '');

  await t.test('formal follow-up enables only matching sheet settlement anchors and debit legs', async () => {
    for (const row of novemberSources.filter(row => row.sourceKey)) {
      const rejected = await detail(db, row.id);
      assert.equal(rejected.eligible, false, `old anchor #${row.id}`);
      assert.equal(rejected.linkedEligible, false, `old linked leg #${row.id}`);
    }
    const privateGrants = async () => (await db.query(`select oid, proacl::text
      from pg_proc where pronamespace = 'ledger_revenue_private'::regnamespace
      and proname in ('known_pos_reference','source_blocker','valid_evidence') order by proname`)).rows;
    const originalGrants = await privateGrants();
    await db.exec(sheetEligibility);
    assert.deepEqual(await privateGrants(), originalGrants);
    for (const row of novemberSources) {
      const accepted = await detail(db, row.id);
      assert.equal(accepted.eligible, row.amount > 0, `anchor #${row.id}`);
      assert.equal(accepted.linkedEligible, row.amount < 0, `linked leg #${row.id}`);
    }
    assert.deepEqual(await facts(db), before);
    assert.equal((await preflight(db, '2026-11-01')).preflightHash, legacyHash);
  });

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

    const exact = { ...raw, evidence: '11월 장부 I403–I405 Cho 별도 판매수납 1,309,100₫',
      linked: [{ ...debit, salesAmount: 99_000, salesEvidence: '11월 장부 G402 2번 테이블 별도 현금 판매 99,000₫' }] };
    assert.equal((await apply(db, { ...exact, evidence: '#9070' })).status, 'known_pos_reference');
    assert.equal((await apply(db, { ...exact, evidence: '2601007728' })).status, 'known_pos_reference');
    assert.equal((await apply(db, { ...exact, evidence: 'sheet-recon:2026-11:pos-1123-cho:v1' })).status, 'invalid_input');
    assert.equal((await apply(db, { ...exact, linked: [{ ...exact.linked[0], salesEvidence: 'Existing receipt #9069' }] })).status,
      'known_pos_reference');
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
      await apply(db, await payload(db, 5392, { salesAmount: 396_000, evidence: '11월 장부 301행 1번 테이블 현금 추가수납 396,000₫' })),
      await apply(db, await payload(db, 5397, { salesAmount: 1_408_100, paymentSwitchAmount: 847_100,
        evidence: '11월 장부 I403–I405 Cho 별도 판매수납 1,309,100₫',
        linked: [await linked(db, 5396, { salesAmount: 99_000, salesEvidence: '11월 장부 G402 2번 테이블 별도 현금 판매 99,000₫' })] })),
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

  await t.test('unrelated sheet rows, mismatched provenance and protected transactions remain ineligible', async () => {
    const blocked = [
      { id: 5615, amount: 2_000, date: '2026-11-26', type: 'income', account: 1,
        sourceKey: 'sheet-audit:2026-11-26:phuong:5428:settlement-discount:2000:v1',
        memo: 'Phương · giảm trừ khi thanh toán 2.000₫ (#5428), không thu tiền mới' },
      // Synthetic negative controls for the other excluded source families.
      { id: 6110, amount: -100_000, type: 'payroll_payment', account: 1, sourceKey: 'payroll-advance:control' },
      { id: 6111, amount: 300_000, type: 'investment' },
      { id: 6112, amount: 300_000, type: 'card_settlement_deposit' },
      { id: 6113, amount: -100_000, type: 'payable_payment', account: 1 },
      { id: 6114, amount: 100_000, account: 1, sourceKey: 'sheet-recon:2026-11:gas-1123-cash:v1' },
      { id: 6115, amount: 100_000, account: 1, sourceKey: 'anything-else' },
      { id: 6116, amount: 100_000, account: 1, sourceKey: 'sheet-recon:2026-11:pos-1122-cash:v1' },
      { id: 6117, amount: 100_000, account: 3, sourceKey: 'sheet-recon:2026-11:pos-1121-cash:v1', date: '2026-11-21', blocker: 'invalid_movements' },
      { id: 6118, amount: 100_000, account: 1, sourceKey: 'sheet-recon:2026-11:pos-1123-cash:v2' },
      { id: 6119, amount: 100_000, account: 1, sourceKey: 'sheet-recon:2026-11:pos-1125-cash:v1', date: '2026-11-25',
        sourceSnapshot: { importedExpense: true } },
      { id: 6120, amount: 100_000, account: 1, sourceKey: 'sheet-recon:2026-11:pos-1126-cash:v1', date: '2026-11-26',
        displaySnapshot: { titleOverride: 'Expense' } },
      { id: 6121, amount: 100_000, account: 1, sourceKey: 'sheet-recon:2026-11:pos-1127-cash:v1', date: '2026-11-27', blocker: 'linked_transaction' },
      { id: 6122, amount: 100_000, account: 1, sourceKey: 'sheet-recon:2026-11:pos-1128-cash:v1', date: '2026-11-28', type: 'income' },
      { id: 6123, amount: 100_000, account: 1, sourceKey: 'pos:2026-11-25:cash', date: '2026-11-25',
        type: 'sales', category: 'POS 매출', sourceType: 'pos_sales_daily_payment', blocker: 'known_pos_reference' },
      { id: 6125, amount: 100_000, account: 1, sourceKey: 'sheet-recon:2026-11:pos-1130-cash:v1', date: '2026-11-30' },
    ];
    for (const row of blocked) await seed(db, { displaySnapshot: {}, ...row });
    await db.exec("insert into ledger_payables(id,original_amount,status,expense_transaction_id) values (2,100000,'unpaid',6121)");
    const existing = await projection(db);
    const original = await facts(db);
    for (const row of blocked) {
      const expected = row.blocker ?? 'unsupported_transaction';
      const checked = await detail(db, row.id);
      assert.equal(checked.eligible, false, `anchor #${row.id}`);
      assert.equal(checked.linkedEligible, false, `linked leg #${row.id}`);
      assert.equal(checked.blocker, expected, `detail #${row.id}`);
      assert.equal((await apply(db, await payload(db, row.id))).status, checked.blocker, `apply #${row.id}`);
    }
    assert.deepEqual(await projection(db), existing);
    assert.deepEqual(await facts(db), original);
  });

  await t.test('November row 106 activates only the audited residual and preserves the original POS and cash transfer', async () => {
    const date = '2026-11-06';
    const sourceKey = 'sheet:2026-11:row106:cho-net-adjustment:1917600';
    await seed(db, { id: 4870, amount: 1_382_400, date, type: 'transfer', account: 3, displaySnapshot: {},
      sourceKey: 'sheet:2026-11:row106:cash-to-cho:1382400',
      memo: '2026-11-06 시트 11월!G106 현금 -1,382,400₫ / I106 Cho +3,300,000₫ 중 원 POS 13번 테이블 현금결제분 1,382,400₫을 Cho 계좌로 재분류. 원 POS 영수증 2601007389, 금액은 보존. 실제 이체시각 미상으로 정오 회계기표.' });
    await seed(db, { id: 4871, amount: 1_917_600, date, account: 3, displaySnapshot: {}, sourceKey,
      memo: '2026-11-06 시트 I106 Cho +3,300,000₫ 중 현금→Cho 계좌 경로 정정 1,382,400₫ 제외한 순증가 1,917,600₫. 테이블13 정산 수정 건. 원 POS 영수증 2601007389의 현금 1,382,400₫ 유지. 별도 추가 POS 영수증/수입 증빙 미확인.' });
    await db.exec(`insert into ledger_movements(transaction_id,fund_account_id,amount) values (4870,1,-1382400);
      insert into ledger_audit_logs(id,actor_user_id,action,entity_type,entity_id,after_snapshot,reason)
      select case when id=4870 then 8663 else 8664 end, created_by, 'created', 'transaction', id, to_jsonb(t),
        case when id=4870 then '오너 요청 시트 11월 106행 자금 경로 정정. 기존 POS 현금매출 전표 #4204의 금액은 변경하지 않음. 잔여 Cho 증가 1,917,600₫은 별도 비손익 정산차액으로 관리.'
        else '시트 정본 11월 106행 잔여 Cho 순유입 +1,917,600₫을 비손익 수기 정산조정으로 잠정 인식. 추가 매출 여부는 별도 영수증 대조 후 결정; 원본 POS 매출·급여·시트 금액 변경 금지.' end
      from ledger_transactions t where id in (4870,4871);
      insert into pos_sales_receipts(id,ref_no,business_date,payment_status,is_canceled,final_amount)
        values (8726,'2601007389','2026-11-06',3,false,1382400);
      insert into pos_sales_receipt_payments(id,receipt_id,business_date,payment_type,payment_name,amount)
        values (8726,8726,'2026-11-06',1,'Tiền mặt',1382400);`);
    const original = await facts(db);
    const baseline = await projection(db);
    const originalPos = await one(db, `select
      (select to_jsonb(r) from pos_sales_receipts r where id=8726) receipt,
      (select to_jsonb(p) from pos_sales_receipt_payments p where id=8726) payment`);
    const previous = await detail(db, 4871);
    assert.equal(previous.eligible, false);
    assert.ok(['unsupported_transaction', 'known_pos_reference'].includes(previous.blocker));
    const blockerGrants = (await one(db, `select oid, proacl::text from pg_proc
      where oid='ledger_revenue_private.source_blocker(public.ledger_transactions,boolean)'::regprocedure`));
    await db.exec(legacyRow106Eligibility);
    assert.deepEqual(await one(db, `select oid, proacl::text from pg_proc
      where oid='ledger_revenue_private.source_blocker(public.ledger_transactions,boolean)'::regprocedure`), blockerGrants);
    assert.deepEqual(await facts(db), original);

    const eligible = await detail(db, 4871);
    assert.equal(eligible.eligible, true);
    assert.equal(eligible.linkedEligible, false);
    assert.equal((await detail(db, 4870)).eligible, false);
    assert.equal((await detail(db, 4870)).linkedEligible, false);
    const request = await payload(db, 4871, { salesAmount: 1_917_600,
      evidence: '11월 정본 G106 / I106, 13번 테이블 별도 Cho 순수납 1,917,600₫, Owner 확인' });
    for (const evidence of ['#8726', '2601007389']) {
      assert.equal((await apply(db, { ...request, evidence })).status, 'known_pos_reference');
    }
    assert.equal((await apply(db, { ...request, evidence: sourceKey })).status, 'invalid_input');
    assert.equal((await apply(db, { ...request, salesAmount: 1_917_601 })).status, 'allocation_exceeds_gross');
    assert.equal((await apply(db, request, randomUUID(), 3)).status, 'forbidden');

    const badSources = [
      "update ledger_transactions set source_key='sheet:2026-11:row107:cho-net-adjustment:1917600' where id=4871",
      "update ledger_audit_logs set after_snapshot=jsonb_set(after_snapshot,'{amount}','1917599') where id=8664",
      "delete from ledger_audit_logs where id=8663",
      "update ledger_transactions set status='cancelled' where id=4870",
      "update ledger_movements set fund_account_id=2 where transaction_id=4871",
      "update ledger_movements set amount=-1382399 where transaction_id=4870 and amount<0",
      "update pos_sales_receipts set is_canceled=true where id=8726",
      "update pos_sales_receipt_payments set payment_name='Chuyển khoản' where id=8726",
    ];
    for (const mutation of badSources) {
      await db.exec('begin');
      try {
        await db.exec(mutation);
        assert.equal((await detail(db, 4871)).eligible, false, mutation);
        assert.ok(['unsupported_transaction', 'known_pos_reference'].includes(
          (await apply(db, await payload(db, 4871, { evidence: request.evidence }))).status), mutation);
      } finally { await db.exec('rollback'); }
    }

    const id = randomUUID();
    const applied = await apply(db, request, id);
    assert.equal(applied.status, 'applied');
    assert.deepEqual(await apply(db, request, id), { ...applied, replayed: true });
    assert.equal((await apply(db, request)).status, 'already_active');
    assert.deepEqual([applied.salesAmount, applied.paymentSwitchAmount, applied.remainingAmount, applied.originalType],
      [1_917_600, 0, 0, 'balance_adjustment']);
    const withResidual = await projection(db);
    const baselineRevenue = aggregateEffectiveRevenue('2026-11', baseline);
    const reclassified = aggregateEffectiveRevenue('2026-11', withResidual);
    assert.equal(reclassified.reclassifiedSales - baselineRevenue.reclassifiedSales, 1_917_600);
    assert.equal(reclassified.reclassifiedFundSales - baselineRevenue.reclassifiedFundSales, 1_917_600);
    assert.equal(reclassified.otherIncomeReduction, baselineRevenue.otherIncomeReduction);
    assert.deepEqual(await facts(db), original);
    assert.equal((await reverse(db, 4871, applied.reclassificationId)).status, 'reversed');
    assert.deepEqual(await projection(db), baseline);
    assert.deepEqual(await facts(db), original);
    assert.deepEqual(await one(db, `select
      (select to_jsonb(r) from pos_sales_receipts r where id=8726) receipt,
      (select to_jsonb(p) from pos_sales_receipt_payments p where id=8726) payment`), originalPos);
  });

  await t.test('a POS reference in the settlement memo cannot be reused as separate sale evidence', async () => {
    const date = '2026-11-29';
    await db.exec(`insert into pos_sales_receipts(id,ref_no,business_date,payment_status,is_canceled,final_amount)
      values (9015,'EXISTING-RECEIPT-29','2026-11-29',3,false,75000)`);
    await seed(db, { id: 6124, amount: 100_000, date, account: 1, displaySnapshot: {},
      sourceKey: 'sheet-recon:2026-11:pos-1129-cash:v1', memo: 'Payment route was reconciled for EXISTING-RECEIPT-29' });
    await recordSheetCreation(db, 6124);
    assert.equal((await detail(db, 6124)).eligible, true);
    const request = await payload(db, 6124, { salesAmount: 25_000 });
    assert.equal((await apply(db, { ...request, evidence: 'EXISTING-RECEIPT-29' })).status, 'known_pos_reference');
    const applied = await apply(db, { ...request, evidence: 'Independent cash sale receipt on reconciliation sheet row 901' });
    assert.equal(applied.status, 'applied');
    assert.equal((await reverse(db, 6124, applied.reclassificationId)).status, 'reversed');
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
