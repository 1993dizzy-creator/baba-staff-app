// F-11: fixed sheet-entry income and transfers through the real routes and the real writer, in an isolated database.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import { getBusinessDate } from '../lib/common/business-time.ts';
import { fixedSheetEntryProblem, isPayrollAdvanceManualAction } from '../lib/ledger/manual-entry-policy.ts';
import { manualEntryMatches } from '../lib/ledger/manual-entry-verification.ts';
import { database } from './helpers/inventory-ledger-fixture.mjs';

const require = createRequire(import.meta.url);
const CASH = 101, CHO = 103, CLEARING = 104, CLOSED = 105, OTHER = 106, SALES = 120, POS = 121, SPEND = 122, RETIRED = 123, INTEREST = 124;
const key = (id, day = '2026-12-30') => `sheet-entry:file-id:20261201:${day}:${id}`;
const income = { type: 'income', occurredAt: '2026-12-30T12:00:00+07:00', recognitionMonth: '2026-12-01', amount: 198000, categoryId: SALES,
  partyId: null, businessPartnerId: null, fromAccountId: null, toAccountId: CASH, memo: 'table 1 extra', reason: '', sourceKey: key('income-cash-20-table1') };
const transfer = { ...income, type: 'transfer', recognitionMonth: null, amount: 50000000, categoryId: null, fromAccountId: CASH, toAccountId: CHO,
  memo: 'cash to Cho', sourceKey: key('transfer-cash-to-cho') };
const fixed = body => ({ ...body, businessDate: getBusinessDate(new Date(body.occurredAt)) });
const accounts = [[CASH, 'cash'], [CHO, 'personal_custody'], [CLEARING, 'card_clearing', false], [CLOSED, 'bank', true, false], [OTHER, 'other']]
  .map(([id, type, is_business_fund = true, is_active = true]) => ({ id, type, is_active, is_business_fund }));
const categories = [{ id: SALES, name: '영업수입', kind: 'income' }, { id: POS, name: 'POS 매출', kind: 'income' },
  { id: INTEREST, name: '예금이자', kind: 'income' }, { id: SPEND, name: '전기료', kind: 'expense' }];

const refusals = [
  ['INVALID_ACCOUNTS', 'one account on both sides', transfer, { toAccountId: CASH }],
  ['INVALID_ACCOUNTS', 'inactive transfer account', transfer, { toAccountId: CLOSED }],
  ['INVALID_ACCOUNTS', 'card clearing transfer', transfer, { fromAccountId: CLEARING }],
  ['INVALID_ACCOUNTS', 'missing transfer side', transfer, { fromAccountId: null }],
  ['INVALID_PROFIT_FIELDS', 'transfer with a category', transfer, { categoryId: SALES }],
  ['INVALID_PROFIT_FIELDS', 'transfer with a recognition month', transfer, { recognitionMonth: '2026-12-01' }],
  ['INVALID_PROFIT_FIELDS', 'transfer with a party', transfer, { partyId: 10 }],
  ['INVALID_ACCOUNTS', 'income to card clearing', income, { toAccountId: CLEARING }],
  ['INVALID_ACCOUNTS', 'income to an inactive account', income, { toAccountId: CLOSED }],
  ['INVALID_ACCOUNTS', 'income to an account that is not real money', income, { toAccountId: OTHER }],
  ['INVALID_ACCOUNTS', 'income with an outflow', income, { fromAccountId: CHO }],
  ['INVALID_CATEGORY', 'POS sales', income, { categoryId: POS }],
  ['INVALID_CATEGORY', 'income outside the approved category', income, { categoryId: INTEREST }],
  ['INVALID_CATEGORY', 'expense category', income, { categoryId: SPEND }],
  ['INVALID_CATEGORY', 'retired category', income, { categoryId: RETIRED }],
  ['INVALID_RECOGNITION_MONTH', 'another month', income, { recognitionMonth: '2026-11-01' }],
  ['INVALID_RECOGNITION_MONTH', 'no month', income, { recognitionMonth: null }],
  ['INVALID_AMOUNT', 'zero', income, { amount: 0 }], ['INVALID_AMOUNT', 'negative', transfer, { amount: -1 }],
  ['INVALID_AMOUNT', 'fraction', income, { amount: 1.5 }], ['INVALID_AMOUNT', 'text', income, { amount: '100' }],
  ['INVALID_SOURCE_KEY', 'another business date', income, { sourceKey: key('a', '2026-12-29') }],
  ['INVALID_SOURCE_KEY', 'another case of the prefix', income, { sourceKey: key('a').replace('sheet', 'Sheet') }],
  ['INVALID_SOURCE_KEY', 'padded key', transfer, { sourceKey: ` ${key('a')}` }],
  ['INVALID_SOURCE_KEY', 'before 03:00 belongs to the day before', income, { occurredAt: '2026-12-30T02:59:59+07:00' }],
];

test('the shared check accepts only separate income and transfers between real accounts', () => {
  assert.equal(fixedSheetEntryProblem(fixed(income), accounts, categories), null);
  assert.equal(fixedSheetEntryProblem(fixed(transfer), accounts, categories), null);
  for (const [code, name, base, patch] of refusals) assert.equal(fixedSheetEntryProblem(fixed({ ...base, ...patch }), accounts, categories), code, name);
  assert.equal(fixedSheetEntryProblem(fixed({ ...income, type: 'expense' }), accounts, categories), 'INVALID_PROFIT_FIELDS');
  // 03:00 starts the business day, also across a month.
  const night = { ...income, occurredAt: '2027-01-01T02:59:59+07:00', sourceKey: key('night', '2026-12-31') };
  assert.equal(fixedSheetEntryProblem(fixed(night), accounts, categories), null);
  assert.equal(fixedSheetEntryProblem(fixed({ ...night, occurredAt: '2027-01-01T03:00:00+07:00', sourceKey: key('night', '2027-01-01'), recognitionMonth: '2027-01-01' }), accounts, categories), null);
  assert.equal(fixedSheetEntryProblem(fixed({ ...night, recognitionMonth: '2027-01-01' }), accounts, categories), 'INVALID_RECOGNITION_MONTH');
});

const compile = file => ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

async function app() {
  const db = await database();
  const read = name => readFileSync(`supabase/migrations/${name}.sql`, 'utf8');
  const meal = read('20261031070537_meal_adjustment_original_business_date');
  await db.exec(meal.slice(meal.indexOf('create or replace function public.ledger_create_manual_transaction_v1('), meal.lastIndexOf('commit;')));
  const settle = read('20261225092228_settle_prepaid_purchase_small_difference');
  const guard = settle.slice(settle.indexOf('create function public.ledger_sheet_source_id_v1('));
  await db.exec(guard.slice(0, guard.indexOf('execute function public.ledger_sheet_source_guard_v1();') + 55));
  await db.exec(`insert into ledger_fund_accounts(id,code,type,display_name,is_active,is_business_fund,active_from) values
      (${CASH},'f11_cash','cash','Cash',true,true,'2026-01-01'),(${CHO},'f11_cho','personal_custody','Cho',true,true,'2026-01-01'),
      (${CLEARING},'f11_clearing','card_clearing','Clearing',true,false,'2026-01-01'),(${CLOSED},'f11_closed','bank','Closed',false,true,'2026-01-01');
    update ledger_categories set name = name || ' old' where name in ('영업수입','POS 매출','전기료','예금이자');
    insert into ledger_categories(id,name,kind,is_active) values (${SALES},'영업수입','income',true),(${POS},'POS 매출','income',true),
      (${SPEND},'전기료','expense',true),(${RETIRED},'영업수입 종료','income',false),(${INTEREST},'예금이자','income',true);`);
  const state = { actor: 2, denied: false, rpcs: 0, loseAnswer: false };
  const columns = { ledger_transactions: `id,type,source_type,source_key,occurred_at::text,business_date::text,recognition_month::text,category_id,party_id,amount,status,memo,correction_of_id,economic_effect_sign,
      (select coalesce(json_agg(json_build_object('id',m.id,'fund_account_id',m.fund_account_id,'amount',m.amount)),'[]') from ledger_movements m where m.transaction_id=t.id) as movements`,
    ledger_month_closures: 'month::text,status' };
  const supabaseServer = {
    from(table) {
      const where = [], args = [];
      const run = async () => { try { return { data: (await db.query(`select * from (select ${columns[table] ?? '*'} from ${table} t) q ${where.length ? 'where ' + where.join(' and ') : ''}`, args)).rows, error: null }; } catch (error) { return { data: null, error }; } };
      const query = { select: () => query, limit: () => query,
        eq(name, value) { args.push(String(value)); where.push(`${name}::text = $${args.length}::text`); return query; },
        in(name, values) { args.push(values.map(String)); where.push(`${name}::text = any($${args.length})`); return query; },
        maybeSingle: async () => { const { data, error } = await run(); return { data: data?.[0] ?? null, error }; },
        then: (resolve, reject) => run().then(resolve, reject) };
      return query;
    },
    async rpc(name, p) {
      assert.equal(name, 'ledger_create_manual_transaction_v1'); state.rpcs++;
      try {
        const { rows } = await db.query('select ledger_create_manual_transaction_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) as r', [p.p_type, p.p_occurred_at, p.p_recognition_month,
          p.p_amount, p.p_category_id, p.p_party_id, p.p_from_account_id, p.p_to_account_id, p.p_memo, p.p_reason, p.p_actor_user_id, p.p_source_key]);
        if (state.loseAnswer) { state.loseAnswer = false; return { data: null, error: { code: 'NETWORK', message: 'lost' } }; }
        return { data: rows[0].r, error: null };
      } catch (error) { return { data: null, error: { code: error.code, message: error.message } }; }
    },
  };
  const ledgerJson = (body, status = 200) => Response.json(body, { status });
  const load = file => { const target = { exports: {} };
    new Function('require', 'module', 'exports', 'console', compile(file))(name => name === '@/lib/supabase/server' ? { supabaseServer }
      : name === '@/lib/ledger/server' ? { ledgerJson, requireLedgerActor: async () => state.denied ? { response: ledgerJson({ ok: false, code: 'FORBIDDEN' }, 403) } : { actor: { id: state.actor } } }
      : name === '@/lib/common/business-time' ? { getBusinessDate } : name === '@/lib/ledger/manual-entry-policy' ? { fixedSheetEntryProblem, isPayrollAdvanceManualAction }
      : name.startsWith('@/') ? {} : require(name), target, target.exports, { error() {} }); return target.exports; };
  const write = load('app/api/admin/ledger/route.ts'), status = load('app/api/admin/ledger/manual-status/route.ts');
  return { db, state,
    async post(body) { const response = await write.POST(new Request('http://local/api/admin/ledger', { method: 'POST', body: JSON.stringify(body) })); return { status: response.status, ...await response.json() }; },
    async look(sourceKey) { const response = await status.GET(new Request(`http://local/s?${new URLSearchParams({ sourceKey })}`)); return { status: response.status, ...await response.json() }; },
    async counts() { return (await db.query(`select (select count(*)::int from ledger_transactions where source_type='manual') t,(select count(*)::int from ledger_movements) m,(select count(*)::int from ledger_audit_logs) a`)).rows[0]; },
    async profit() { return Number((await db.query(`select coalesce(sum(case when type='income' then amount when type='expense' then -amount end),0) p from ledger_transactions where recognition_month is not null`)).rows[0].p); },
    async funds() { return Number((await db.query('select coalesce(sum(amount),0) f from ledger_movements')).rows[0].f); } };
}

test('income is one receipt, a transfer is two equal rows without profit, and one key is written once', async () => {
  const a = await app();
  try {
    const created = await a.post(income); assert.equal(created.status, 201);
    assert.deepEqual(await a.counts(), { t: 1, m: 1, a: 1 }); assert.equal(await a.profit(), 198000); assert.equal(await a.funds(), 198000);
    const found = await a.look(income.sourceKey);
    assert.equal(manualEntryMatches(fixed(income), found), true); assert.equal(found.transaction.id, created.result.transactionId); assert.equal(Number(found.audit.actor_user_id), 2);

    const moved = await a.post(transfer); assert.equal(moved.status, 201);
    assert.equal(await a.profit(), 198000, 'profit unchanged'); assert.equal(await a.funds(), 198000, 'total funds unchanged');
    const both = await a.look(transfer.sourceKey); assert.equal(manualEntryMatches(fixed(transfer), both), true);
    assert.deepEqual(both.transaction.movements.map(row => [Number(row.fund_account_id), Number(row.amount)]).sort((x, y) => x[0] - y[0]), [[CASH, -50000000], [CHO, 50000000]]);
    assert.equal(both.transaction.category_id, null); assert.equal(both.transaction.recognition_month, null);

    // A second request, a changed source and another type under the same key all stop at the existing voucher.
    for (const again of [income, { ...income, amount: 1 }, { ...transfer, sourceKey: income.sourceKey }]) {
      const reply = await a.post(again); assert.deepEqual([reply.status, reply.code], [409, 'DUPLICATE_SOURCE']); }
    assert.deepEqual(await a.counts(), { t: 2, m: 3, a: 2 });
    for (const patch of [{ amount: 1 }, { toAccountId: CHO }, { categoryId: INTEREST }, { occurredAt: '2026-12-30T12:00:01+07:00' }, { recognitionMonth: '2026-11-01' }, { memo: 'other' }, { type: 'transfer' }, { fromAccountId: CASH }])
      assert.equal(manualEntryMatches({ ...fixed(income), ...patch }, found), false, JSON.stringify(patch));
    for (const patch of [{ fromAccountId: CHO, toAccountId: CASH }, { toAccountId: CASH }, { amount: 1 }])
      assert.equal(manualEntryMatches({ ...fixed(transfer), ...patch }, both), false, JSON.stringify(patch));
    // Damaged evidence is never accepted: one row missing, unequal rows, no audit, cancelled, corrected.
    const rows = both.transaction.movements, tx = both.transaction;
    for (const bad of [{ transaction: { ...tx, movements: rows.slice(1) } }, { transaction: { ...tx, movements: [rows[0], { ...rows[1], amount: 1 }] } },
      { audit: null }, { transaction: { ...tx, status: 'cancelled' } }, { hasCorrection: true }, { transaction: null }])
      assert.equal(manualEntryMatches(fixed(transfer), { ...both, ...bad }), false);

    const pair = await Promise.all([1, 2].map(() => a.post({ ...income, sourceKey: key('double') })));
    assert.deepEqual(pair.map(reply => reply.status).sort(), [201, 409]);
  } finally { await a.db.close(); }
});

test('refused facts never reach the writer, and closed months, roles and used sources write nothing', async () => {
  const a = await app();
  try {
    const before = await a.counts();
    for (const [code, name, base, patch] of refusals.filter(([, , , patch]) => patch.toAccountId !== OTHER)) {
      const reply = await a.post({ ...base, ...patch }); assert.deepEqual([reply.status, reply.code], [400, code], name); }
    for (const occurredAt of ['2026-12-30T12:00:00', 'x', null]) assert.equal((await a.post({ ...income, occurredAt })).code, 'INVALID_DATE');
    assert.equal(a.state.rpcs, 0);
    a.state.denied = true; assert.equal((await a.post(income)).status, 403); assert.equal((await a.look(income.sourceKey)).status, 403); a.state.denied = false;
    for (const actor of [1, 3]) { a.state.actor = actor; assert.deepEqual([(await a.post(income)).status, (await a.post(transfer)).status], [403, 403]); }
    a.state.actor = 2;
    await a.db.exec("insert into ledger_month_closures(month) values('2026-12-01')");
    for (const body of [income, transfer]) assert.deepEqual([(await a.post(body)).code], ['MONTH_CLOSED']);
    await a.db.exec('delete from ledger_month_closures');
    assert.deepEqual(await a.counts(), before);
    // The sheet entry was already used by a purchase settlement.
    await a.db.query(`insert into ledger_transactions(operation_id,type,occurred_at,business_date,amount,status,source_type,source_key,source_snapshot,created_by,confirmed_by)
      values(gen_random_uuid(),'balance_adjustment',now(),'2026-12-30',1,'confirmed','ledger_correction','f11-used',$1,2,2)`, [{ sheetSourceId: 'file-id:20261201:used' }]);
    assert.equal((await a.post({ ...income, sourceKey: key('used') })).code, 'DUPLICATE_SOURCE');
    assert.deepEqual(await a.counts(), before);
  } finally { await a.db.close(); }
});

test('a lost answer is settled by the lookup, and a cancelled voucher keeps its key', async () => {
  const a = await app();
  try {
    a.state.loseAnswer = true; assert.equal((await a.post(transfer)).status, 500);
    assert.equal(manualEntryMatches(fixed(transfer), await a.look(transfer.sourceKey)), true);
    assert.equal((await a.post(transfer)).status, 409); assert.deepEqual(await a.counts(), { t: 1, m: 2, a: 1 });
    assert.equal((await a.look(key('never'))).transaction, null);
    await a.db.exec("update ledger_transactions set status='cancelled'");
    assert.equal(manualEntryMatches(fixed(transfer), await a.look(transfer.sourceKey)), false);
    assert.equal((await a.post(transfer)).status, 409, 'a cancelled key is not free again');
  } finally { await a.db.close(); }
});

test('ordinary manual entries keep their contract', async () => {
  const a = await app();
  try {
    for (const body of [{ ...income, sourceKey: undefined, categoryId: INTEREST, recognitionMonth: '2026-11-01' }, { ...transfer, sourceKey: undefined },
      { ...income, type: 'expense', categoryId: SPEND, fromAccountId: CASH, toAccountId: null, sourceKey: key('expense-cash-electric') }]) assert.equal((await a.post(body)).status, 201);
  } finally { await a.db.close(); }
});
