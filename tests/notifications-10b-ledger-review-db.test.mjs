// BABA-NOTIFICATION-10B: supervised ledger comparison runs (20261223111500, on hold) as the second source of
// ledger.inventory_purchase_review, on the production migration order with the real inventory, ledger and
// notification functions (isolated PGlite, synthetic rows only).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { refineFixture } from './helpers/work-refine-fixture.mjs';
import { LEDGER_SOURCE_TABLES, RETIRE_PENDING_MIGRATION, SHEET_REVIEW_MIGRATION, SHEET_REVIEW_NET_MIGRATION, SHEET_REVIEW_SHARE_MIGRATION, agePolicySql } from './helpers/work-notification-fixture.mjs';

const REVIEW = 'ledger.inventory_purchase_review';
const OWNER = 2, MASTER = 8, MANAGER = 9;
const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
const one = async (db, sql, args) => (await rows(db, sql, args))[0];
async function call(db, fn, ...args) {
  await db.exec('set role service_role');
  try {
    const params = args.map((v, i) => `$${i + 1}${v && typeof v === 'object' ? '::jsonb' : ''}`).join(',');
    return (await db.query(`select public.${fn}(${params}) r`, args.map(v => v && typeof v === 'object' ? JSON.stringify(v) : v))).rows[0].r;
  } finally { await db.exec('reset role'); }
}
const policy = async (db, { enabled = true, push = false } = {}) => {
  const p = await one(db, 'select revision,rules from notification_private.policies where type_code=$1', [REVIEW]);
  assert.equal((await call(db, 'notification_policy_update_v1', OWNER, REVIEW, p.revision, { enabled, inAppEnabled: true, pushEnabled: push, rules: p.rules })).status, 'ok');
};
const events = db => rows(db, `select n.id::int id,n.subject_type,n.status,n.title_ko,n.title_vi,n.body_ko,n.body_vi,n.href,n.dedupe_key,n.resolution_reason,
  n.observation_count seen,(select array_agg(r.user_id::int order by r.user_id) from notification_private.recipients r where r.notification_id=n.id) users
  from notification_private.notifications n where n.type_code=$1 order by n.id`, [REVIEW]);
/** Every business and audit row the publisher must never touch. */
const untouched = async db => {
  const out = {};
  for (const table of ['ledger_transactions', 'ledger_movements', 'ledger_payables', 'ledger_payable_allocations', 'ledger_candidates', 'ledger_audit_logs',
    'inventory_logs', 'inventory', 'ledger_card_reconciliations', 'ledger_payable_payment_requests', 'ledger_inventory_projection_status', 'ledger_fund_accounts', 'business_partners', 'users']) {
    out[table] = (await one(db, `select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) h from public.${table} t`)).h;
  }
  out.policies = (await one(db, "select md5(string_agg(t::text,'|' order by t::text)) h from notification_private.policies t")).h;
  out.audit = (await one(db, 'select count(*)::int n from notification_private.policy_audit')).n;
  return out;
};
const publish = async (db, run) => (await one(db, 'select notification_private.ledger_sheet_review_publish($1::jsonb) r', [JSON.stringify(run)])).r;
const statuses = result => { assert.equal(result.status, 'ok', JSON.stringify(result)); return result.results.map(r => r.status); };
const FP = 'a'.repeat(32);
const AREAS = ['purchase', 'expense', 'income', 'sales', 'card', 'payroll', 'transfer', 'recurring'];

/** Dates and times relative to the database clock: d = the last business day finished two hours ago or more (runs here are up to 95 minutes old), prev = the one before. */
async function clock(db) {
  const { d, prev, now } = await one(db, `select ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '29 hours')::date::text d,
    ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '53 hours')::date::text prev, now() now`);
  const base = new Date(now).getTime();
  return { d, prev, at: minutes => new Date(base - minutes * 60_000).toISOString() };
}
let sequence = 0;
const okSteps = (c, minutes) => Object.fromEntries(['sheet', 'app', 'pos', 'postCheck'].map(s => [s, { status: 'ok', checkedAt: c.at(minutes), ref: `evidence:${s}`, count: 5 }]));
const run = (c, minutes, items, { steps = {}, ...extra } = {}) => ({ runId: `gpt-0600-${String(++sequence).padStart(4, '0')}`, businessDateFrom: c.d, businessDateTo: c.d,
  finishedAt: c.at(minutes), areas: AREAS, steps: { ...okSteps(c, minutes), ...steps }, items: items.map(i => ({ confirmedAt: c.at(minutes), ...i })), ...extra });
const reasons = result => { statuses(result); return result.results.map(r => [r.status, r.reason ?? null]); };
const key = name => `sheet2026:tab20261201:${name}`;
const mismatch = (c, area, compared, extra = {}) => ({ sourceKey: key(`${area}-case`), fingerprint: FP, area, businessDate: c.d, status: 'mismatch', compared, ...extra });
const tx = id => ({ relation: { kind: 'ledger_transaction', id } });
const core = (c, amount, extra = {}) => ({ amount: { sheet: amount, app: amount }, account: { sheet: 'store_cash', app: 'store_cash' },
  businessDate: { sheet: c.d, app: c.d }, ...extra });
const CASH = { sheetAccount: 'store_cash' }, md = d => `${d.slice(5, 7)}/${d.slice(8)}`, dm = d => `${d.slice(8)}/${d.slice(5, 7)}`;
const matched = (c, area, compared, id, extra = {}) => ({ sourceKey: key(`${area}-case`), fingerprint: FP, area, businessDate: c.d, status: 'matched', compared, ...tx(id), ...extra });

/** One ledger row as the application writes it: accounts = { code: movement }. */
const entry = (db, id, { type = 'expense', source = 'manual', sourceKey = `qa:${id}`, amount = 350000, sign = 1, of = null, date, accounts = {}, ago = '0', status = 'confirmed', category = 4 }) => db.exec(`
  set session_replication_role = replica;
  insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,amount,economic_effect_sign,correction_of_id,status,source_type,source_key,created_by,confirmed_by,recognition_month,category_id,created_at) overriding system value
    values (${id},gen_random_uuid(),'${type}',now(),'${date}',${amount},${sign},${of},'${status}','${source}','${sourceKey}',1,1,
      ${['expense', 'income', 'sales', 'expense_recognition'].includes(type) ? `date_trunc('month','${date}'::date),${category}` : 'null,null'},now()-interval '${ago} minutes');
  ${Object.entries(accounts).map(([code, value]) => `insert into ledger_movements(transaction_id,fund_account_id,amount) select ${id},id,${value} from ledger_fund_accounts where code='${code}';`).join('')}
  set session_replication_role = origin;`);
const cancel = (db, id) => db.exec(`set session_replication_role = replica; update ledger_transactions set status='cancelled' where id=${id}; set session_replication_role = origin;`);
const payment = async (db, id, { payables, account = 'store_cash', ...rest }) => {
  const amount = Object.values(payables).reduce((a, b) => a + b, 0);
  await entry(db, id, { type: 'payable_payment', amount, accounts: { [account]: -amount }, ...rest });
  await db.exec(`set session_replication_role = replica;
    insert into ledger_payable_allocations(payable_id,payment_transaction_id,allocated_amount) values ${Object.entries(payables).map(([p, a]) => `(${p},${id},${a})`).join(',')};
    update ledger_payables p set status = case when x.paid = p.original_amount then 'paid' else 'partially_paid' end
      from (select payable_id,sum(allocated_amount) paid from ledger_payable_allocations group by 1) x where x.payable_id = p.id;
    set session_replication_role = origin;`);
};

/** Purchases 720 / 721 (Won Mart, booked 200,000 / 300,000, unpaid) and confirmed entries of every other area. */
const TX = { expense: 9101, income: 9102, sales: 9103, card: 9104, payroll: 9105, transfer: 9106, recurring: 9107, twice: 9108, twice2: 9109, only: 9110, half: 9111 };
async function fixture({ enabled = true, push = false, net = true, share = net } = {}) {
  const db = await refineFixture();
  await db.exec(RETIRE_PENDING_MIGRATION);
  // The ledger fixture predates the production rule for sales and recognition entries.
  await db.exec(`${LEDGER_SOURCE_TABLES}
    alter table ledger_transactions drop constraint ledger_transaction_recognition_policy;
    alter table ledger_transactions add constraint ledger_transaction_recognition_policy check (
      (type in ('income','expense','sales','expense_recognition')) = (recognition_month is not null and category_id is not null));`);
  await db.exec(SHEET_REVIEW_MIGRATION);
  if (net) await db.exec(SHEET_REVIEW_NET_MIGRATION);
  if (share) await db.exec(SHEET_REVIEW_SHARE_MIGRATION);
  const { d, prev } = await clock(db);
  await db.exec(`insert into inventory_logs(id,item_id,item_name,item_name_vi,category,unit,change_quantity,new_purchase_price,new_supplier,business_date,source,reason,purchase_supplier_partner_id,source_actor_user_id)
    values (720,1,'QA 맥주','QA Bia','Drinks','can',10,20000,'Won Mart','${d}','quick_save','purchase',10,1),(721,1,'QA 맥주','QA Bia','Drinks','can',15,20000,'Won Mart','${d}','quick_save','purchase',10,1)`);
  for (const id of [720, 721]) await call(db, 'ledger_project_inventory_purchase_log_v1', id, OWNER);
  const old = { date: d, ago: 4320 };
  await entry(db, TX.expense, { ...old, accounts: { store_cash: -350000 } });
  await entry(db, TX.income, { ...old, type: 'income', amount: 90000, category: 1, accounts: { store_cash: 90000 } });
  await entry(db, TX.sales, { ...old, type: 'sales', source: 'pos_sales_daily_payment', amount: 4894800, category: 1, accounts: { store_cash: 4894800 } });
  await entry(db, TX.card, { ...old, type: 'card_settlement_deposit', source: 'card_settlement_deposit', amount: 4256375, accounts: { card_clearing: -4256375, baba_corporate_bank: 4256375 } });
  await db.exec(`insert into ledger_card_reconciliations(deposit_transaction_id,deposit_date,destination_fund_account_id,deposit_amount,matched_gross_amount,status) values (${TX.card},'${d}',2,4256375,4000000,'partial')`);
  await entry(db, TX.payroll, { ...old, type: 'payroll_payment', source: 'payroll_payment_group', amount: 360000, accounts: { store_cash: -360000 } });
  await entry(db, TX.transfer, { ...old, type: 'transfer', amount: 370000, accounts: { store_cash: -370000, cho_personal_custody: 370000 } });
  await entry(db, TX.recurring, { ...old, type: 'expense_recognition', source: 'recurring_expense', amount: 380000, date: prev, category: 3 });
  for (const id of [TX.twice, TX.twice2]) await entry(db, id, { ...old, amount: 390000, accounts: { baba_corporate_bank: -390000 } });
  await entry(db, TX.only, { ...old, amount: 120000, accounts: { store_cash: -120000 } });
  await entry(db, TX.half, { ...old, amount: 150000, accounts: { store_cash: -150000 } });
  if (enabled) await policy(db, { push });
  if (enabled) await db.exec(agePolicySql(REVIEW, '20 days'));
  await db.exec(`update notification_private.push_scopes set updated_at = now() - interval '20 days';
    update notification_private.work_runtime set sheet_review_from = now() - interval '20 days';`);
  return db;
}
const purchase = async (db, id) => one(db, `select c.resolved_transaction_id::int tx,p.id::int payable from ledger_candidates c join ledger_payables p on p.expense_transaction_id=c.resolved_transaction_id where c.source_key='inventory-log:'||$1`, [id]);
const scenario = (name, options, body) => test(name, async t => { const db = await fixture(options); try { await body(db, await clock(db), t); } finally { await db.close(); } });

scenario('every ledger area: one notification each, KO/VI text, verified link, owner/master; business rows and policies unchanged', {}, async (db, c) => {
  const before = await untouched(db);
  const month = c.d.slice(0, 7);
  const cases = [
    [mismatch(c, 'expense', { amount: { sheet: 2200000, app: null } }, CASH), '일반 운영경비 미반영\n시트 2,200,000₫ / APP 미확인', 'Chi phí vận hành · Chưa ghi sổ\nSheet 2,200,000₫ / APP chưa xác định', `month=${month}`],
    [mismatch(c, 'income', { amount: { sheet: 70000, app: null } }, CASH), '기타 수입 미반영\n시트 70,000₫ / APP 미확인', 'Thu khác · Chưa ghi sổ\nSheet 70,000₫ / APP chưa xác định', `month=${month}`],
    [mismatch(c, 'purchase', { amount: { sheet: 2500000, app: 200000 } }, { relation: { kind: 'inventory_log', id: 720 } }),
      'Won Mart · 금액 불일치\n시트 2,500,000₫ / APP 200,000₫ · 차액 +2,300,000₫', 'Won Mart · Lệch số tiền\nSheet 2,500,000₫ / APP 200,000₫ · Lệch +2,300,000₫', `month=${month}&inventoryLogId=720&sourceKey=inventory-log%3A720`],
    [mismatch(c, 'purchase', { amount: { sheet: 300000, app: 300000 }, paymentStatus: { sheet: 'paid', app: 'unpaid' } }, { relation: { kind: 'inventory_log', id: 721 }, sourceKey: key('paid-in-sheet') }),
      'Won Mart · 지급 상태 불일치\n시트 지급 300,000₫ / APP 미지급', 'Won Mart · Lệch trạng thái trả tiền\nSheet đã trả 300,000₫ / APP chưa trả', `month=${month}&inventoryLogId=721&sourceKey=inventory-log%3A721`],
    [mismatch(c, 'sales', { amount: { sheet: 4894000, app: 4894800 } }, tx(TX.sales)), 'POS 매출·수금 금액 불일치\n시트 4,894,000₫ / APP 4,894,800₫ · 차액 -800₫', 'Doanh thu POS · Lệch số tiền\nSheet 4,894,000₫ / APP 4,894,800₫ · Lệch -800₫', `month=${month}&transactionId=${TX.sales}`],
    [mismatch(c, 'card', { amount: { sheet: 4256375, app: 4256375 }, allocation: { sheet: 4256375, app: 4000000 } }, tx(TX.card)), '카드 입금·정산 배분 불일치\n시트 4,256,375₫ / APP 4,000,000₫', 'Tiền thẻ · Lệch phân bổ\nSheet 4,256,375₫ / APP 4,000,000₫', `month=${month}&transactionId=${TX.card}`],
    [mismatch(c, 'payroll', { amount: { sheet: 360000, app: 360000 }, account: { sheet: 'baba_corporate_bank', app: 'store_cash' } }, tx(TX.payroll)), null, null, `month=${month}&transactionId=${TX.payroll}`],
    [mismatch(c, 'transfer', { amount: { sheet: 370000, app: 370000 }, account: { sheet: 'store_cash>baba_corporate_bank', app: 'store_cash>cho_personal_custody' } }, tx(TX.transfer)), null, null, `month=${month}&transactionId=${TX.transfer}`],
    [mismatch(c, 'recurring', { amount: { sheet: 380000, app: 380000 }, businessDate: { sheet: c.d, app: c.prev } }, tx(TX.recurring)), `정기비용 귀속일 불일치\n시트 ${md(c.d)} / APP ${md(c.prev)} · 380,000₫`, `Chi phí định kỳ · Lệch ngày ghi sổ\nSheet ${dm(c.d)} / APP ${dm(c.prev)} · 380,000₫`, `month=${c.prev.slice(0, 7)}&transactionId=${TX.recurring}`],
    [mismatch(c, 'expense', { amount: { sheet: 390000, app: 780000 }, postings: { sheet: 1, app: 2 } }, { relation: { kind: 'ledger_transaction', id: TX.twice, also: [TX.twice2] }, sourceKey: key('twice') }), '일반 운영경비 중복 기표 의심\n시트 390,000₫ / APP 780,000₫ · 차액 -390,000₫', 'Chi phí vận hành · Nghi ghi sổ trùng\nSheet 390,000₫ / APP 780,000₫ · Lệch -390,000₫', `month=${month}&transactionId=${TX.twice}`],
    [mismatch(c, 'expense', { amount: { sheet: null, app: 120000 } }, { ...tx(TX.only), sourceKey: key('only-in-app') }), '일반 운영경비 시트 내역 미확인\n시트 미확인 / APP 120,000₫', 'Chi phí vận hành · Không thấy trong sheet\nSheet chưa xác định / APP 120,000₫', `month=${month}&transactionId=${TX.only}`],
    [mismatch(c, 'expense', { amount: { sheet: 300000, app: 150000 }, postings: { sheet: 2, app: 1 } }, { ...tx(TX.half), sourceKey: key('one-of-two') }), '일반 운영경비 일부 미반영\n시트 300,000₫ / APP 150,000₫ · 차액 +150,000₫', 'Chi phí vận hành · Ghi sổ thiếu một phần\nSheet 300,000₫ / APP 150,000₫ · Lệch +150,000₫', `month=${month}&transactionId=${TX.half}`],
  ];
  assert.deepEqual(statuses(await publish(db, run(c, 30, cases.map(x => x[0])))), cases.map(() => 'created'));
  const list = await events(db);
  assert.equal(list.length, cases.length);
  cases.forEach(([, ko, vi, link], i) => {
    assert.deepEqual([list[i].title_ko, list[i].title_vi, list[i].subject_type, list[i].users], ['장부 검토 필요', 'Cần kiểm tra sổ sách', 'ledger_sheet_review', [OWNER, MASTER]]);
    if (ko) assert.deepEqual([list[i].body_ko, list[i].body_vi], [`${c.d} · ${ko}`, `${c.d} · ${vi}`]);
    assert.equal(list[i].href, `/admin/ledger/entries?${link}`);
  });
  assert.match(list[6].body_ko, /^\S+ · 급여 지급 계좌 불일치\n시트 BABA 법인계좌 \/ APP 매장 현금 · 360,000₫$/);
  assert.match(list[7].body_ko, /^\S+ · 자금 이동 계좌 불일치\n시트 .+→.+ \/ APP .+→.+ · 370,000₫$/);
  assert.equal((await call(db, 'notification_unread_count_v1', MANAGER)).openCount, 0);
  assert.deepEqual(await untouched(db), before);
});

scenario('repeat, update, resolution of every compared field, recurrence', {}, async (db, c) => {
  const { tx: booking, payable } = await purchase(db, 720);
  const rel = { relation: { kind: 'inventory_log', id: 720 } };
  const first = run(c, 50, [mismatch(c, 'purchase', { amount: { sheet: 250000, app: 200000 }, paymentStatus: { sheet: 'paid', app: 'unpaid' } }, rel)]);
  assert.deepEqual(statuses(await publish(db, first)), ['created']);
  assert.equal((await publish(db, first)).status, 'duplicate');
  assert.equal((await publish(db, { ...first, items: [] })).status, 'conflict');
  assert.equal((await events(db))[0].seen, 1);
  // The booking is corrected by +50,000: the amount agrees, the payment status keeps its last value. Same notification.
  await entry(db, 9301, { source: 'ledger_correction', of: booking, amount: 50000, date: c.d });
  assert.deepEqual(statuses(await publish(db, run(c, 45, [mismatch(c, 'purchase', { amount: { sheet: 250000, app: 250000 }, allocation: { sheet: 250000, app: 0 } }, rel)]))), ['observed']);
  assert.match((await events(db))[0].body_ko, /Won Mart · 지급 상태·배분 불일치\n시트 지급 250,000₫ \/ APP 미지급$/);
  await db.exec(`set session_replication_role = replica; update ledger_payables set original_amount = 250000 where id = ${payable}; set session_replication_role = origin;`);
  await payment(db, 9302, { payables: { [payable]: 250000 }, date: c.d });
  // Absent from a run, late older run, amount alone, missing field: stays open.
  const paid = { paymentStatus: { sheet: 'paid', app: 'paid' } }, allocated = { allocation: { sheet: 250000, app: 250000 } };
  const good = compared => ({ ...matched(c, 'purchase', compared, booking), ...rel });
  assert.deepEqual(statuses(await publish(db, run(c, 40, []))), []);
  assert.deepEqual(statuses(await publish(db, run(c, 47, [good(core(c, 250000, { ...paid, ...allocated }))]))), ['stale']);
  assert.deepEqual((await publish(db, run(c, 39, [good({ amount: { sheet: 250000, app: 250000 } })]))).errors, [{ index: 0, reason: 'match_unproven' }]);
  assert.deepEqual(statuses(await publish(db, run(c, 38, [good(core(c, 250000, paid))]))), ['unproven'], 'the allocation was not confirmed');
  assert.equal((await events(db))[0].status, 'open');
  const whole = good(core(c, 250000, { ...paid, ...allocated }));
  assert.deepEqual(statuses(await publish(db, run(c, 37, [whole]))), ['resolved']);
  assert.deepEqual(statuses(await publish(db, run(c, 36, [whole]))), ['already_matched']);
  assert.deepEqual(statuses(await publish(db, run(c, 35, [matched(c, 'expense', core(c, 350000), TX.expense, { sourceKey: key('never-seen') })]))), ['unknown_case']);
  // The payment is cancelled in the ledger: a new round.
  await cancel(db, 9302);
  await db.exec(`set session_replication_role = replica; update ledger_payables set status = 'unpaid' where id = ${payable}; set session_replication_role = origin;`);
  assert.deepEqual(statuses(await publish(db, run(c, 34, [mismatch(c, 'purchase', { amount: { sheet: 250000, app: 250000 }, paymentStatus: { sheet: 'paid', app: 'unpaid' } }, rel)]))), ['created']);
  assert.deepEqual((await events(db)).map(e => [e.status, e.resolution_reason, e.dedupe_key.split(':')[2]]), [['resolved', 'sheet_match_confirmed', '1'], ['open', null, '2']]);
});

scenario('normal states and unverifiable items are refused as a whole; nothing changes', {}, async (db, c) => {
  assert.deepEqual(statuses(await publish(db, run(c, 50, [mismatch(c, 'expense', { amount: { sheet: 350000, app: null } }, CASH)]))), ['created']);
  const state = async () => JSON.stringify([await events(db), await rows(db, 'select * from notification_private.ledger_sheet_review_cases'), await rows(db, 'select run_id from notification_private.ledger_sheet_review_runs')]);
  const before = await state(), amount = { sheet: 350000, app: 350000 };
  const bad = [
    // Grouped, partial and deferred payments whose two sides agree.
    ['no_difference', { compared: { amount: { sheet: 780000, app: 780000 }, postings: { sheet: 2, app: 2 } }, relation: { kind: 'ledger_transaction', id: TX.twice, also: [TX.twice2] }, sheetAccount: 'baba_corporate_bank' }],
    ['no_difference', { compared: { amount, paymentStatus: { sheet: 'paid', app: 'paid' } }, ...tx(TX.expense) }],
    ['compared_paymentStatus', { compared: { paymentStatus: { sheet: 'unpaid', app: 'unpaid' } } }],
    ['app_entry', { area: 'purchase', compared: { amount: { sheet: null, app: 200000 } }, relation: { kind: 'inventory_log', id: 720 } }], // unpaid purchase, not in the cash sheet
    ['status', { status: 'hold' }],
    // Unknown is null, never 0; an APP amount names its object; the object fits the area.
    ['compared_amount', { compared: { amount: { sheet: 350000, app: 0 } } }], ['compared_amount', { compared: { amount: { sheet: '350000', app: null } } }],
    ['relation', { compared: { amount: { sheet: 350000, app: 1 } } }], ['relation', tx(999999)], ['relation', { relation: { kind: 'user', id: 1 } }],
    ['relation_area', tx(TX.payroll)], ['relation_area', tx(TX.card)], ['relation_area', { relation: { kind: 'inventory_log', id: 720 } }],
    ['compared_account', { compared: { account: { sheet: 'store_cash', app: 'my_wallet' } } }], ['compared_businessDate', { compared: { businessDate: { sheet: '2026-02-31', app: c.d } } }],
    ['compared_note', { compared: { note: { sheet: 'a', app: 'b' } } }], ['compared', { compared: {} }], ['compared', { compared: { amount: 5 } }],
    ['item_shape', { memo: 'account 0123456789' }], ['fingerprint', { fingerprint: 'x' }], ['area', { area: 'account' }],
    ['outside_scope', { businessDate: c.prev }], ['business_date', { businessDate: '2026-02-31' }],
    ['not_confirmed', { confirmedAt: undefined }], ['not_confirmed', { confirmedAt: c.at(5) }],
    ['sheet_account', { sheetAccount: undefined }], ['sheet_account', { sheetAccount: 'my_wallet' }], ['sheet_account', { sheetAccount: 'store_cash>card_clearing' }],
    ['relation', { relation: { kind: 'ledger_transaction', id: TX.twice, also: [TX.twice] } }], ['relation', { relation: { kind: 'inventory_log', id: 720, also: [721] } }], ['change', { change: { kind: 'sheet', changedAt: c.at(60) } }], ['change', { change: { kind: 'ledger_transaction', id: TX.expense } }],
  ];
  for (const [reason, extra] of bad) assert.deepEqual((await publish(db, run(c, 10, [mismatch(c, 'expense', { amount: { sheet: 350000, app: null } }, { ...CASH, ...extra })]))).errors, [{ index: 0, reason }], JSON.stringify(extra));
  // Row and cell positions are not an identity (12/23 report: G350, K345, I356).
  for (const sourceKey of ['K345', 'sheet2026:tab20261201:K345', 'sheet2026:tab20261201:G350:v1', 'sheet2026:tab20261201:row345', 'sheet2026:december:345', 'account:store_cash']) {
    assert.deepEqual((await publish(db, run(c, 10, [mismatch(c, 'expense', { amount: { sheet: 1, app: null } }, { ...CASH, sourceKey })]))).errors, [{ index: 0, reason: 'source_key' }], sourceKey);
  }
  // Keys already in use elsewhere are taken as they are.
  for (const sourceKey of ['sheet-recon:2026-12-21:choice-fb:bank:3684960:v1', 'sheet-recon:2026-12-21:pos-cash:800:balance-v1', 'ledger-transaction:6448', '13f97e69-a72d-4414-89f5-9b965e55d41e']) {
    assert.ok((await one(db, 'select notification_private.ledger_sheet_review_item($1::jsonb,$2::date,$2::date,$3::timestamptz) r',
      [JSON.stringify(mismatch(c, 'expense', { amount: { sheet: 1, app: null } }, { ...CASH, sourceKey, confirmedAt: c.at(9) })), c.d, c.at(9)])).r.key, sourceKey);
  }
  const good = matched(c, 'expense', core(c, 350000), TX.expense);
  assert.deepEqual((await publish(db, run(c, 10, [good, good]))).errors, [{ index: 1, reason: 'source_key_repeated' }], 'the valid one is not applied either');
  assert.deepEqual((await publish(db, run(c, 10, [good], { areas: ['card'] }))).errors, [{ index: 0, reason: 'outside_scope' }], 'an area that was not compared');
  // The run itself.
  const { today } = await one(db, "select ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date::text today");
  assert.deepEqual(await publish(db, run(c, 10, [good], { businessDateTo: today })), { status: 'incomplete', missing: ['business_day'] });
  assert.equal((await publish(db, run(c, -60, [good]))).status, 'invalid_input', 'finished in the future');
  for (const broken of [{ note: 'x' }, { areas: ['bar'] }, { steps: { dot: { status: 'failed' } } }, { steps: { sheet: true } }, { steps: { sheet: { status: 'ok', checkedAt: c.at(10) } } },
    { steps: { sheet: { status: 'ok', checkedAt: c.at(10), ref: 'evidence:sheet', count: 0 } } }, { steps: { pos: { status: 'failed', checkedAt: c.at(10), reason: 'timeout', attempts: 1 } } },
    { steps: { postCheck: { status: 'ok', checkedAt: c.at(20), ref: 'evidence:post', count: 1 } } }, { accounts: ['x'], areas: [...AREAS, 'account'] }]) {
    assert.equal((await publish(db, run(c, 10, [], broken))).status, 'invalid_input', JSON.stringify(broken));
  }
  for (const text of ['Báo cáo: chênh lệch 3 mục', [], null]) assert.equal((await publish(db, text)).status, 'invalid_input', 'a written report is not a run');
  assert.equal(await state(), before);
});

scenario('incomplete runs: never a money conclusion; confirmed failures are notified, extended and resolved over the whole period', {}, async (db, c) => {
  assert.deepEqual(statuses(await publish(db, run(c, 60, [mismatch(c, 'expense', { amount: { sheet: 350000, app: null } }, CASH)]))), ['created']);
  const good = matched(c, 'expense', core(c, 350000), TX.expense), money = mismatch(c, 'income', { amount: { sheet: 1000, app: null } }, CASH);
  const failed = (minutes, reason = 'timeout') => ({ status: 'failed', checkedAt: c.at(minutes), reason, attempts: 2 });
  for (const step of ['sheet', 'app', 'pos', 'postCheck']) for (const value of [undefined, { status: 'not_run' }, failed(55)]) for (const item of [good, money]) {
    assert.deepEqual(await publish(db, run(c, 55, [item], { steps: { [step]: value } })), { status: 'incomplete', missing: [step] });
  }
  assert.equal((await publish(db, run(c, 55, [], { steps: { app: undefined }, areas: ['account'], accounts: [{ code: 'store_cash', sheet: 1, app: 2, explained: 0 }] }))).status, 'incomplete');
  // POS is needed only where it is compared.
  assert.deepEqual(statuses(await publish(db, run(c, 54, [money], { steps: { pos: undefined }, areas: ['income'] }))), ['created']);
  // Not run / Dot report not reachable: silence.
  assert.deepEqual(statuses(await publish(db, run(c, 53, [], { steps: { sheet: { status: 'not_run' }, postCheck: undefined } }))), []);
  // The sheet was not closed on the earlier day, and could not be read on the next one: one case.
  const early = { businessDateFrom: c.prev, businessDateTo: c.prev };
  assert.deepEqual(await publish(db, run(c, 52, [], { ...early, steps: { sheet: { status: 'not_finished', checkedAt: c.at(52) }, postCheck: undefined } })).then(statuses), ['created']);
  let event = (await events(db)).at(-1);
  assert.deepEqual([event.body_ko, event.body_vi, event.href], [`${c.prev} · 장부 검산 미완료\n미완료 단계: 회계시트 정리`, `${c.prev} · Chưa đối chiếu xong sổ\nBước chưa xong: chốt sheet kế toán`, `/admin/ledger/entries?month=${c.prev.slice(0, 7)}`]);
  assert.deepEqual(statuses(await publish(db, run(c, 50, [], { steps: { sheet: failed(50), postCheck: undefined } }))), ['observed']);
  event = (await events(db)).at(-1);
  assert.equal(event.body_ko, `${c.d} · 장부 검산 미완료\n실패 단계: 회계시트 조회 · 응답 시간 초과`);
  assert.equal(event.body_vi, `${c.d} · Chưa đối chiếu xong sổ\nBước lỗi: Đọc sheet kế toán · quá thời gian`);
  // Success for the last day only is not a recovery of both.
  assert.deepEqual(statuses(await publish(db, run(c, 45, []))), ['unproven']);
  assert.equal((await events(db)).at(-1).status, 'open');
  assert.deepEqual(statuses(await publish(db, run(c, 44, [], { businessDateFrom: c.prev }))), ['resolved']);
  assert.deepEqual((await events(db)).map(e => e.status), ['open', 'open', 'resolved'], 'the money cases were never touched');
  assert.deepEqual(statuses(await publish(db, run(c, 48, [], { steps: { sheet: failed(48), postCheck: undefined } }))), ['stale'], 'an old failure arriving after the recovery');
  assert.deepEqual(statuses(await publish(db, run(c, 48, [], { steps: { app: failed(48), postCheck: undefined } }))), ['stale'], 'also one that was never a case');
});

scenario('automatic posting: a real request or recorded execution is needed; an incomplete run adds to a case, never replaces it', {}, async (db, c) => {
  const late = { steps: { postCheck: undefined } }, REQUEST = '5ef66ec6-3963-4c1a-be28-c91cf970c90b';
  const posting = (state, compared = {}, extra = {}) => mismatch(c, 'expense', { posting: { app: state }, ...compared }, { sourceKey: key('auto-expense'), attempt: { at: c.at(60), requestId: REQUEST }, ...extra });
  for (const attempt of [undefined, {}, { at: c.at(60) }, { at: c.at(60), requestId: 'failed' }, { at: c.at(60), requestId: null }, { at: c.at(60), ref: '' }, { requestId: REQUEST }, { at: c.at(1), requestId: REQUEST }, { at: c.at(60), requestId: REQUEST, note: 'x' }]) {
    assert.deepEqual((await publish(db, run(c, 50, [posting('failed', {}, { attempt })], late))).errors, [{ index: 0, reason: 'attempt' }], JSON.stringify(attempt));
  }
  // The request did lead to an entry, or the related entry is booked: not a failure.
  assert.deepEqual(reasons(await publish(db, run(c, 50, [posting('failed', {}, { attempt: { at: c.at(60), requestId: `qa-request-key-${TX.expense}` } }), posting('failed', {}, { ...tx(TX.expense), sourceKey: key('booked') })], late)))[1], ['held', 'attempt_succeeded']);
  assert.equal((await events(db)).length, 1, 'only the request the ledger does not know');
  const [{ id }] = await events(db);
  assert.match((await events(db))[0].body_ko, /일반 운영경비 자동 기표 실패\n자동 기표: 실패$/);
  const CASE = () => one(db, "select * from notification_private.ledger_sheet_review_cases where source_key like '%:auto-expense'");
  await entry(db, 9401, { sourceKey: 'sheet-recon:qa:request-9401', amount: 777000, date: c.d, accounts: { store_cash: -777000 }, ago: 4000 });
  assert.deepEqual(reasons(await publish(db, run(c, 49, [posting('unknown', {}, { attempt: { at: c.at(60), requestId: 'sheet-recon:qa:request-9401' } })], late))), [['held', 'attempt_succeeded']]);
  // A complete run: the difference joins the same case.
  assert.deepEqual(statuses(await publish(db, run(c, 45, [posting('failed', { amount: { sheet: 350000, app: null } }, CASH)]))), ['observed']);
  assert.match((await events(db))[0].body_ko, /일반 운영경비 자동 기표 실패 · 미반영\n시트 350,000₫ \/ APP 미확인$/);
  const before = await CASE();
  // Later, incomplete: only the state of the posting changes, whatever else the item says.
  assert.deepEqual(statuses(await publish(db, run(c, 44, [posting('unknown', {}, { fingerprint: 'b'.repeat(32), attempt: { at: c.at(46), ref: 'workflow:run-20261222-7' } })], late))), ['observed']);
  const after = await CASE();
  for (const column of ['area', 'date_from', 'date_to', 'root_log_id', 'fingerprint', 'relation', 'party_name', 'sheet_account', 'entries', 'linked', 'confirmed_at', 'opened_at', 'generation', 'notification_id']) assert.deepEqual(after[column], before[column], column);
  assert.deepEqual(after.compared, { ...before.compared, posting: { sheet: 'done', app: 'unknown' } });
  assert.deepEqual(after.attempt, { at: c.at(46), ref: 'workflow:run-20261222-7' });
  // Done = an entry in force; without the posting itself confirmed the case stays.
  await entry(db, 9402, { date: c.d, amount: 351000, accounts: { store_cash: -351000 } });
  await entry(db, 9403, { date: c.d, sourceKey: key('auto-expense'), accounts: { store_cash: -350000 } });
  const own = (compared, extra) => matched(c, 'expense', compared, 9403, { sourceKey: key('auto-expense'), ...extra });
  assert.deepEqual(statuses(await publish(db, run(c, 40, [own(core(c, 350000))]))), ['unproven']);
  assert.deepEqual(reasons(await publish(db, run(c, 39, [own({ amount: { sheet: null, app: null }, posting: { app: 'done' } }, { relation: undefined, removedRef: 'sheet2026:rev-90' })]))), [['held', 'app_value_amount']]);
  assert.deepEqual(statuses(await publish(db, run(c, 38, [own(core(c, 350000, { posting: { app: 'done' } }))]))), ['resolved']);
  assert.deepEqual((await events(db)).map(e => [e.id, e.status]), [[id, 'resolved']]);
});

scenario('stated APP values are read again from the official rows; what they do not support is held, nothing changes', {}, async (db, c) => {
  const { tx: booking, payable } = await purchase(db, 720), { tx: booking2, payable: payable2 } = await purchase(db, 721);
  const amount = { sheet: 1000, app: 350000 }, log = { relation: { kind: 'inventory_log', id: 720 } };
  await entry(db, 9201, { date: c.prev, amount: 410000, accounts: { store_cash: -410000 }, ago: 4000 });
  const before = await untouched(db);
  const hold = [
    ['app_value_amount', 'expense', { amount: { sheet: 1000, app: 350001 } }, tx(TX.expense)],
    ['app_value_amount', 'expense', { amount: { sheet: 350000, app: null } }, { ...tx(TX.expense), ...CASH }],
    ['app_value_amount', 'expense', { amount: { sheet: 350000, app: null } }, { ...CASH, sourceKey: 'sheet-recon:qa:known-key-01' }],
    ['app_value_amount', 'purchase', { amount: { sheet: 200000, app: null } }, { ...log, ...CASH }],
    ['app_value_account', 'expense', { amount: { sheet: 350000, app: 350000 }, account: { sheet: 'store_cash', app: 'baba_corporate_bank' } }, tx(TX.expense)],
    ['app_undeclared_account', 'expense', { amount }, { ...tx(TX.expense), sheetAccount: 'baba_corporate_bank' }],
    ['app_value_businessDate', 'expense', { amount, businessDate: { sheet: c.d, app: c.prev } }, tx(TX.expense)],
    ['app_undeclared_businessDate', 'expense', { amount: { sheet: 1000, app: 410000 } }, tx(9201)],
    ['app_value_paymentStatus', 'purchase', { amount: { sheet: 200000, app: 200000 }, paymentStatus: { sheet: 'partial', app: 'paid' } }, log],
    ['app_value_allocation', 'card', { amount: { sheet: 4256375, app: 4256375 }, allocation: { sheet: 4256375, app: 1 } }, tx(TX.card)],
    ['app_unverified_allocation', 'expense', { amount, allocation: { sheet: 1, app: 2 } }, tx(TX.expense)],
    ['app_value_postings', 'expense', { amount, postings: { sheet: 1, app: 2 } }, tx(TX.expense)],
    // An unpaid purchase has no payment account or day; two entries with two accounts have no single one.
    ['app_unverified_account', 'purchase', { amount: { sheet: 1, app: 200000 }, account: { sheet: 'store_cash', app: 'baba_corporate_bank' } }, log],
    ['app_unverified_account', 'expense', { amount: { sheet: 1, app: 740000 }, account: { sheet: 'store_cash', app: 'baba_corporate_bank' } }, { relation: { kind: 'ledger_transaction', id: TX.expense, also: [TX.twice] } }],
  ];
  await entry(db, 9202, { date: c.d, amount: 5000, sourceKey: 'sheet-recon:qa:known-key-01', accounts: { store_cash: -5000 }, ago: 4000 });
  let minute = 60;
  for (const [reason, area, compared, extra] of hold) assert.deepEqual(reasons(await publish(db, run(c, --minute, [mismatch(c, area, compared, extra)]))), [['held', reason]], JSON.stringify([compared, extra]));
  assert.equal((await one(db, 'select count(*)::int n from notification_private.ledger_sheet_review_cases')).n, 0);
  assert.deepEqual(await events(db), []);
  assert.notEqual((await untouched(db)).ledger_transactions, before.ledger_transactions);
  // One payment for two purchases, one of them only partly: each line through its payable, or the payment as a whole.
  await payment(db, 9203, { payables: { [payable]: 200000, [payable2]: 100000 }, date: c.d, ago: 4000 });
  const facts = async (kind, ...ids) => (await one(db, 'select notification_private.ledger_sheet_review_facts($1,$2::bigint[]) r', [kind, ids])).r;
  const pick = ({ amount, account, businessDate, paymentStatus, allocation, postings, effects }) => ({ amount, account, businessDate, paymentStatus, allocation, postings, effects });
  const base = { account: 'store_cash', businessDate: c.d, postings: 1 };
  assert.deepEqual(pick(await facts('payable', payable)), { ...base, amount: 200000, paymentStatus: 'paid', allocation: 200000, effects: { store_cash: -200000 } });
  assert.deepEqual(pick(await facts('inventory_log', 721)), { ...base, amount: 300000, paymentStatus: 'partial', allocation: 100000, effects: { store_cash: -100000 } });
  assert.deepEqual(pick(await facts('ledger_transaction', 9203)), { ...base, amount: 300000, paymentStatus: 'partial', allocation: 300000, effects: { store_cash: -300000 } });
  // Paid from two accounts: no single account. Correction and reversal: net value, then nothing in force.
  await payment(db, 9204, { payables: { [payable2]: 200000 }, account: 'baba_corporate_bank', date: c.d, ago: 4000 });
  assert.deepEqual(pick(await facts('ledger_transaction', booking2)), { ...base, account: null, amount: 300000, paymentStatus: 'paid', allocation: 300000, effects: { store_cash: -100000, baba_corporate_bank: -200000 } });
  await entry(db, 9205, { source: 'ledger_correction', of: TX.expense, amount: 30000, date: c.d, accounts: { store_cash: -30000 } });
  assert.deepEqual(pick(await facts('ledger_transaction', TX.expense)), { ...base, amount: 380000, paymentStatus: 'paid', allocation: null, effects: { store_cash: -380000 } });
  assert.equal((await facts('ledger_transaction', 9205)).amount, 380000, 'a correction leads to the whole entry');
  await entry(db, 9206, { source: 'ledger_correction', of: TX.expense, amount: 380000, sign: -1, date: c.d, accounts: { store_cash: 380000 } });
  assert.deepEqual([(await facts('ledger_transaction', TX.expense)).entries, (await facts('ledger_transaction', TX.expense)).amount], [[], null]);
  assert.equal(await facts('ledger_transaction', TX.only, 999999), null);
  // The normal grouped payment is accepted as a match (and was never a case); a real difference is notified.
  assert.deepEqual(statuses(await publish(db, run(c, 40, [matched(c, 'purchase', core(c, 300000, { paymentStatus: { sheet: 'partial', app: 'partial' } }), 9203)]))), ['held'], 'both purchases are paid by now');
  assert.deepEqual(statuses(await publish(db, run(c, 39, [matched(c, 'purchase', core(c, 300000, { paymentStatus: { sheet: 'paid', app: 'paid' }, allocation: { sheet: 300000, app: 300000 } }), 9203)]))), ['unknown_case']);
  assert.deepEqual(statuses(await publish(db, run(c, 38, [mismatch(c, 'purchase', { amount: { sheet: 310000, app: 300000 } }, tx(9203))]))), ['created']);
  assert.ok(booking);
});

scenario('a case is only closed by its own transaction: other entry, same amount, other day, omitted relation, unproven sheet change', {}, async (db, c) => {
  let minute = 60;
  const send = async (...items) => reasons(await publish(db, run(c, --minute, items)));
  const only = (list, extra = {}) => ({ sourceKey: key(list), ...extra });
  const gone = (name, extra = {}) => ({ sourceKey: key(name), fingerprint: FP, area: 'expense', businessDate: c.d, status: 'matched', compared: { amount: { sheet: null, app: null } }, removedRef: 'sheet2026:rev-88', ...extra });
  // wrong = booked with another amount (entry 9101); unposted = nothing in the APP.
  assert.deepEqual(await send(mismatch(c, 'expense', { amount: { sheet: 355000, app: 350000 } }, { ...tx(TX.expense), ...only('wrong') }),
    mismatch(c, 'expense', { amount: { sheet: 120000, app: null } }, { ...CASH, ...only('unposted') })), [['created', null], ['created', null]]);
  const state = async () => JSON.stringify([(await events(db)).map(e => [e.status, e.body_ko]), await rows(db, 'select source_key,relation,entries,fingerprint,compared,active from notification_private.ledger_sheet_review_cases order by id')]);
  const before = await state();
  await entry(db, 9501, { date: c.d, amount: 355000, accounts: { store_cash: -355000 } });
  await entry(db, 9502, { date: c.prev, amount: 120000, accounts: { store_cash: -120000 } });
  await entry(db, 9503, { date: c.d, amount: 120000, accounts: { baba_corporate_bank: -120000 } });
  await entry(db, 9504, { date: c.d, amount: 350000, accounts: { store_cash: -350000 }, type: 'payroll_payment', source: 'payroll_payment_group' });
  assert.deepEqual(await send(matched(c, 'expense', core(c, 355000), 9501, only('wrong'))), [['unproven', 'entry_in_force']], 'another entry with the right amount');
  assert.deepEqual(await send(matched(c, 'expense', core(c, 350000), TX.expense, only('wrong'))), [['unproven', 'sheet_change_unproven']], 'the sheet value just changed');
  assert.deepEqual(await send(gone('wrong')), [['unproven', 'entry_in_force']], 'relation left out');
  assert.deepEqual(await send(gone('wrong', tx(TX.expense))), [['held', 'app_value_amount']]);
  assert.deepEqual(await send(mismatch(c, 'expense', { amount: { sheet: 355000, app: null } }, { ...CASH, ...only('wrong') })), [['held', 'entry_in_force']], 'nor is the known entry forgotten');
  assert.deepEqual(await send(mismatch(c, 'expense', { amount: { sheet: 1, app: 355000 } }, { ...tx(9501), ...only('wrong') })), [['held', 'entry_in_force']]);
  assert.deepEqual(await send(matched(c, 'expense', core(c, 120000), TX.only, only('unposted'))), [['unproven', 'entry_unlinked']], 'booked before: another transaction');
  assert.deepEqual(await send(matched(c, 'expense', { ...core(c, 120000), businessDate: { sheet: c.prev, app: c.prev } }, 9502, only('unposted'))), [['unproven', 'sheet_change_unproven']], 'other business day');
  assert.deepEqual(await send(matched(c, 'expense', { ...core(c, 120000), account: { sheet: 'baba_corporate_bank', app: 'baba_corporate_bank' } }, 9503, only('unposted'))), [['unproven', 'sheet_change_unproven']], 'other account');
  assert.deepEqual((await publish(db, run(c, --minute, [matched(c, 'expense', core(c, 350000), 9504, only('unposted'))]))).errors, [{ index: 0, reason: 'relation_area' }]);
  assert.deepEqual(await send(matched(c, 'income', core(c, 90000), TX.income, only('unposted'))), [['unproven', 'area_changed']]);
  // Two entries just like it: the ledger cannot tell which one it is.
  await cancel(db, TX.only);
  for (const id of [9505, 9506]) await entry(db, id, { date: c.d, amount: 120000, accounts: { store_cash: -120000 } });
  assert.deepEqual(await send(matched(c, 'expense', core(c, 120000), 9505, only('unposted'))), [['unproven', 'entry_ambiguous']]);
  assert.equal(await state(), before, 'nothing above changed a case');
  await cancel(db, 9506);
  assert.deepEqual(await send(matched(c, 'expense', core(c, 120000), 9505, only('unposted'))), [['resolved', null]], 'booked afterwards with every value');
  assert.deepEqual(await send(mismatch(c, 'expense', { amount: { sheet: 99, app: 120000 } }, { ...tx(9505), ...only('second-line') })), [['held', 'entry_in_use']]);
  // Corrected, replaced, cancelled in the ledger.
  await entry(db, 9507, { source: 'ledger_correction', of: TX.expense, amount: 5000, date: c.d, accounts: { store_cash: -5000 } });
  assert.deepEqual(await send(matched(c, 'expense', core(c, 355000), TX.expense, only('wrong'))), [['resolved', null]]);
  assert.deepEqual(await send(mismatch(c, 'expense', { amount: { sheet: null, app: 150000 } }, { ...tx(TX.half), ...only('extra') }), mismatch(c, 'expense', { amount: { sheet: 391000, app: 390000 } }, { ...tx(TX.twice), ...only('replaced') })), [['created', null], ['created', null]]);
  assert.deepEqual(await send(gone('extra')), [['unproven', 'entry_in_force']]);
  await cancel(db, TX.half); await cancel(db, TX.twice);
  await entry(db, 9508, { date: c.d, amount: 391000, accounts: { baba_corporate_bank: -391000 } });
  const bank = { ...core(c, 391000), account: { sheet: 'baba_corporate_bank', app: 'baba_corporate_bank' } };
  assert.deepEqual(await send(gone('extra'), matched(c, 'expense', bank, 9508, only('replaced'))), [['resolved', null], ['resolved', null]]);
  // A sheet edit made after the last confirmation, with its revision.
  assert.deepEqual(await send(mismatch(c, 'income', { amount: { sheet: 95000, app: 90000 } }, { ...tx(TX.income), ...only('typo') })), [['created', null]]);
  const fixed = at => matched(c, 'income', core(c, 90000), TX.income, { ...only('typo'), change: { kind: 'sheet', changedAt: c.at(at), ref: 'sheet2026:rev-95' } });
  const opened = minute;
  assert.deepEqual(await send(fixed(opened + 5)), [['unproven', 'sheet_change_unproven']], 'an edit from before');
  minute -= 2;
  assert.deepEqual(await send(fixed(opened - 1)), [['resolved', null]]);
  // An unbooked purchase does not turn into another purchase.
  await db.exec(`insert into inventory_logs(id,item_id,item_name,category,unit,change_quantity,new_purchase_price,new_supplier,business_date,source,reason,purchase_supplier_partner_id,source_actor_user_id)
    values (722,1,'QA 맥주','Drinks','can',4,20000,'Won Mart','${c.d}','quick_save','purchase',10,1),(723,1,'QA 맥주','Drinks','can',4,20000,'Won Mart','${c.d}','quick_save','purchase',10,1)`);
  const unbooked = id => mismatch(c, 'purchase', { amount: { sheet: 80000, app: null } }, { ...CASH, relation: { kind: 'inventory_log', id }, ...only('unbooked') });
  assert.deepEqual(await send(unbooked(722)), [['created', null]]);
  assert.deepEqual(await send(unbooked(723)), [['held', 'purchase_changed']]);
});

scenario('account balances: the explained part is derived from this run\'s transactions, by account, sign and sum', {}, async (db, c) => {
  const balance = async code => Number((await one(db, "select coalesce(sum(m.amount),0) b from ledger_movements m join ledger_transactions t on t.id=m.transaction_id join ledger_fund_accounts f on f.id=m.fund_account_id where f.code=$1 and t.status='confirmed' and t.business_date<=$2", [code, c.d])).b);
  const cash = await balance('store_cash'), bank = await balance('baba_corporate_bank');
  let minute = 60;
  const send = async (list, items = []) => publish(db, run(c, --minute, items, { areas: [...AREAS, 'account'], accounts: list }));
  const line = (code, app, explained, sheet, extra = {}) => ({ code, sheet, app, explained, ...extra });
  const last = async (...args) => { const x = reasons(await send(...args)); return x.at(-1); };
  const since = { balancedThrough: c.prev };
  const repair = mismatch(c, 'expense', { amount: { sheet: 2200000, app: null } }, CASH);
  // Fully explained by the listed transaction: no second notification.
  assert.deepEqual(statuses(await send([line('store_cash', cash, -2200000, cash - 2200000)], [repair])), ['created']);
  for (const [why, args, reason] of [
    ['no transaction', [[line('store_cash', cash, -2200000, cash - 2200000, since)]], 'explained'],
    ['another account', [[line('baba_corporate_bank', bank, -2200000, bank - 2200000, since)], [repair]], 'explained'],
    ['wrong sign', [[line('store_cash', cash, 2200000, cash + 2200000, since)], [repair]], 'explained'],
    ['wrong sum', [[line('store_cash', cash, -2200001, cash - 2200001, since)], [repair]], 'explained'],
    ['left out', [[line('store_cash', cash, 0, cash, since)], [repair]], 'explained'],
    ['not the ledger balance', [[line('store_cash', cash - 5, 0, cash - 5, since)]], 'app_balance'],
    ['an item without amounts', [[line('store_cash', cash, 0, cash, since)], [mismatch(c, 'card', { allocation: { sheet: 4256375, app: 4000000 } }, tx(TX.card))]], 'effect_unknown'],
    ['a held item', [[line('store_cash', cash, 0, cash, since)], [mismatch(c, 'income', { amount: { sheet: 1, app: 2 } }, tx(TX.income))]], 'effect_unknown'],
    ['an item that is not its case', [[line('store_cash', cash, -2230000, cash - 2230000, since)], [mismatch(c, 'expense', { amount: { sheet: 2230000, app: null } }, CASH)]], 'effect_unknown'],
    ['one entry used twice', [[line('store_cash', cash, 0, cash, since)], ['a', 'b'].map(k => mismatch(c, 'expense', { amount: { sheet: 1, app: 120000 } }, { ...tx(TX.only), sourceKey: key(`entry-twice-${k}`) }))], 'effect_unknown'],
  ]) assert.deepEqual(await last(...args), ['held', reason], why);
  assert.equal((await rows(db, "select 1 from notification_private.ledger_sheet_review_cases where kind='account'")).length, 0, 'no conclusion either way');
  assert.equal((await send([])).reason, 'accounts');
  // Wrong account: out of one, into the other. Wrong amount: only the difference.
  const swapped = mismatch(c, 'payroll', { amount: { sheet: 360000, app: 360000 }, account: { sheet: 'baba_corporate_bank', app: 'store_cash' } }, tx(TX.payroll));
  const short = mismatch(c, 'sales', { amount: { sheet: 4894000, app: 4894800 } }, { ...tx(TX.sales), ...CASH });
  assert.deepEqual(statuses(await send([line('store_cash', cash, 359200, cash + 359200), line('baba_corporate_bank', bank, -360000, bank - 360000)], [swapped, short])), ['created', 'created']);
  // The unexplained rest: one case per account, on top of what is explained.
  const already = (await events(db)).length;
  assert.deepEqual(await last([line('store_cash', cash, 0, cash + 800)]), ['held', 'occurrence_unproven'], 'unknown since when');
  assert.deepEqual(await last([line('store_cash', cash, 359200, cash + 360000, since)], [swapped, short]), ['created', null]);
  const event = (await events(db)).at(-1), n = value => value.toLocaleString('en-US');
  assert.equal(event.body_ko, `${c.d} · 매장 현금 · 차액 원인 미확인\n시트 ${n(cash + 360000)}₫ / APP ${n(cash)}₫ · 미확인 차액 +800₫`);
  assert.equal(event.body_vi, `${c.d} · Tiền mặt · Chưa rõ nguyên nhân lệch\nSheet ${n(cash + 360000)}₫ / APP ${n(cash)}₫ · Lệch chưa rõ +800₫`);
  assert.deepEqual(await last([line('store_cash', cash, 0, cash + 700)]), ['observed', null]);
  assert.deepEqual(await last([line('store_cash', cash, 700, cash + 700)]), ['held', 'explained'], 'not explained away');
  assert.equal((await events(db)).at(-1).status, 'open');
  assert.deepEqual(await last([line('store_cash', cash, 0, cash)]), ['resolved', null]);
  assert.deepEqual((await events(db)).map(e => e.status), [...Array(already).fill('open'), 'resolved'], 'a zero balance closes no transaction');
});

scenario('account balances: a purchase debt counts with the money really paid, never with its principal', {}, async (db, c) => {
  await db.exec(`insert into inventory_logs(id,item_id,item_name,category,unit,change_quantity,new_purchase_price,new_supplier,business_date,source,reason,purchase_supplier_partner_id,source_actor_user_id)
    values (724,1,'QA 맥주','Drinks','can',2,18000,'Won Mart','${c.d}','quick_save','purchase',10,1)`);
  await call(db, 'ledger_project_inventory_purchase_log_v1', 724, OWNER);
  const partly = await purchase(db, 724), whole = await purchase(db, 720), open = await purchase(db, 721);
  // The structure of a real partial payment: principal 36,000, paid 27,000 in cash.
  await payment(db, 9801, { payables: { [partly.payable]: 27000 }, date: c.d });
  const balance = async code => Number((await one(db, "select coalesce(sum(m.amount),0) b from ledger_movements m join ledger_transactions t on t.id=m.transaction_id join ledger_fund_accounts f on f.id=m.fund_account_id where f.code=$1 and t.status='confirmed' and t.business_date<=$2", [code, c.d])).b);
  const effect = async (id, compared, extra = {}) => (await one(db, 'select notification_private.ledger_sheet_review_item($1::jsonb,$2::date,$2::date,$3::timestamptz) r',
    [JSON.stringify(mismatch(c, 'purchase', compared, { relation: { kind: 'payable', id }, confirmedAt: c.at(9), ...CASH, ...extra })), c.d, c.at(9)])).r.effect;
  const both = v => ({ sheet: v, app: v }), partial = { amount: both(36000), paymentStatus: both('partial') };
  const due = { ...partial, allocation: { sheet: 30000, app: 27000 } };
  for (const relation of [{ kind: 'payable', id: partly.payable }, { kind: 'inventory_log', id: 724 }, { kind: 'ledger_transaction', id: partly.tx }]) {
    assert.deepEqual(await effect(partly.payable, due, { relation }), { store_cash: -3000 }, relation.kind);
  }
  // The payment entry itself: its amount is the money.
  assert.deepEqual(await effect(0, { amount: { sheet: 30000, app: 27000 }, paymentStatus: both('partial') }, tx(9801)), { store_cash: -3000 });
  // Paid in full in the sheet; paid from another account.
  assert.deepEqual(await effect(partly.payable, { amount: both(36000), paymentStatus: { sheet: 'paid', app: 'partial' } }), { store_cash: -9000 });
  assert.deepEqual(await effect(partly.payable, { ...due, account: { sheet: 'baba_corporate_bank', app: 'store_cash' } }, { sheetAccount: undefined }), { store_cash: 27000, baba_corporate_bank: -30000 });
  assert.deepEqual(await effect(partly.payable, { amount: { sheet: null, app: 36000 } }), { store_cash: 27000 }, 'not in the sheet at all');
  // Unpaid in the APP: all of it, or the stated part.
  const unpaid = { amount: both(300000), paymentStatus: { sheet: 'paid', app: 'unpaid' } };
  assert.deepEqual(await effect(open.payable, unpaid), { store_cash: -300000 });
  assert.deepEqual(await effect(open.payable, { amount: both(300000), paymentStatus: { sheet: 'partial', app: 'unpaid' }, allocation: { sheet: 100000, app: 0 } }), { store_cash: -100000 });
  // What the sheet paid, or from where, is not known.
  for (const [compared, extra] of [
    [{ amount: { sheet: 40000, app: 36000 } }], [{ ...partial, amount: { sheet: 40000, app: 36000 } }], [due, { sheetAccount: undefined }],
    [{ ...due, paymentStatus: { sheet: 'paid', app: 'partial' } }], [{ ...due, allocation: { sheet: 36000, app: 27000 } }], [{ ...due, allocation: { sheet: 0, app: 27000 } }],
    [{ amount: both(36000), allocation: { sheet: 40000, app: 27000 } }], [{ amount: { sheet: null, app: 36000 }, allocation: { sheet: 30000, app: 27000 } }],
  ]) assert.equal(await effect(partly.payable, compared, extra), undefined, JSON.stringify(compared));

  // In a run: exactly -3,000 explains the balance; the principal or the 9,000 still open does not.
  let minute = 60;
  const cash = await balance('store_cash');
  const send = async (explained, compared, balanceNow = cash, extra = {}) => reasons(await publish(db, run(c, --minute, [mismatch(c, 'purchase', compared, { relation: { kind: 'payable', id: partly.payable }, ...CASH, ...extra })],
    { areas: [...AREAS, 'account'], accounts: [{ code: 'store_cash', sheet: balanceNow + explained, app: balanceNow, explained, balancedThrough: c.prev }] })));
  assert.deepEqual(await send(-3000, due), [['created', null]]);
  for (const wrong of [-9000, -36000, -30000, 3000, 0]) assert.deepEqual((await send(wrong, due)).at(-1), ['held', 'explained'], String(wrong));
  assert.deepEqual((await send(-3000, { amount: both(36000), paymentStatus: { sheet: 'paid', app: 'partial' } })).at(-1), ['held', 'effect_unknown'], 'the sheet status changed without a sheet change');
  assert.deepEqual((await send(-3000, due, cash, { sheetAccount: undefined })).at(-1), ['held', 'effect_unknown']);
  // One payment for two purchases, each line with its own part.
  await payment(db, 9802, { payables: { [whole.payable]: 200000, [open.payable]: 100000 }, date: c.d });
  assert.deepEqual(await effect(whole.payable, { amount: both(200000), paymentStatus: { sheet: 'partial', app: 'paid' }, allocation: { sheet: 150000, app: 200000 } }), { store_cash: 50000 });
  assert.deepEqual(await effect(open.payable, { amount: both(300000), paymentStatus: both('partial'), allocation: { sheet: 110000, app: 100000 } }), { store_cash: -10000 });
  // A payment after the period, and an allocation that moved no money: not decided.
  await payment(db, 9803, { payables: { [open.payable]: 50000 }, date: new Date(Date.parse(c.d) + 86400000).toISOString().slice(0, 10) });
  assert.equal(await effect(open.payable, { amount: both(300000), paymentStatus: both('partial'), allocation: { sheet: 160000, app: 150000 } }), undefined);
  await entry(db, 9804, { source: 'ledger_correction', amount: 1000, sign: -1, date: c.d });
  await db.exec(`insert into ledger_payable_allocations(payable_id,payment_transaction_id,allocated_amount) values (${partly.payable},9804,1000)`);
  assert.equal(await effect(partly.payable, { ...due, allocation: { sheet: 30000, app: 28000 } }), undefined, 'non-cash allocation');
  await cancel(db, 9804);
  // Direct money on top of a debt.
  await entry(db, 9805, { source: 'ledger_correction', of: partly.tx, amount: 500, date: c.d, accounts: { store_cash: -500 } });
  assert.equal(await effect(partly.payable, { ...due, amount: both(36500) }), undefined, 'mixed');
});

scenario('never retroactive: OFF, switched ON later, before the start; a proven later change and a recurrence are new', { enabled: false }, async (db, c) => {
  const unposted = { amount: { sheet: 350000, app: null } }, item = (name, extra) => mismatch(c, 'expense', unposted, { ...CASH, sourceKey: key(name), ...extra });
  assert.deepEqual(statuses(await publish(db, run(c, 60, [item('known-while-off')]))), ['disabled']);
  await policy(db); // ON now, after the business day
  assert.deepEqual(statuses(await publish(db, run(c, 55, [item('known-while-off'), item('first-seen-late')]))), ['disabled', 'disabled']);
  assert.deepEqual(await events(db), []);
  await db.exec(agePolicySql(REVIEW, '50 minutes'));
  // Change claims: the record's own creation time; a sheet change only after a complete run had covered that day.
  assert.deepEqual(statuses(await publish(db, run(c, 45, [mismatch(c, 'expense', { amount: { sheet: 1, app: 120000 } }, { ...tx(TX.only), sourceKey: key('old-entry'), change: { kind: 'ledger_transaction', id: TX.only } })]))), ['held']);
  const change = minutes => ({ change: { kind: 'sheet', changedAt: c.at(minutes), ref: 'sheet2026:rev-91' } });
  assert.deepEqual(statuses(await publish(db, run(c, 44, [item('sheet-edit', change(46))]))), ['held'], 'no complete run before the change');
  assert.equal((await one(db, "select count(*)::int n from notification_private.ledger_sheet_review_cases where source_key like '%sheet-edit'")).n, 0);
  assert.deepEqual(statuses(await publish(db, run(c, 40, [item('sheet-edit', change(42))]))), ['created']);
  await db.exec(`set session_replication_role = replica; update ledger_transactions set created_at = now() - interval '41 minutes' where id = ${TX.only}; set session_replication_role = origin;`);
  assert.deepEqual(statuses(await publish(db, run(c, 39, [mismatch(c, 'expense', { amount: { sheet: 1, app: 120000 } }, { ...tx(TX.only), sourceKey: key('old-entry'), change: { kind: 'ledger_transaction', id: TX.only } })]))), ['created']);
  // The silent baseline ends silently; the next difference is a recurrence.
  await entry(db, 9601, { date: c.d, sourceKey: key('known-while-off'), accounts: { store_cash: -350000 } });
  assert.deepEqual(statuses(await publish(db, run(c, 38, [matched(c, 'expense', core(c, 350000), 9601, { sourceKey: key('known-while-off') })]))), ['resolved']);
  await cancel(db, 9601);
  assert.equal((await events(db)).length, 2);
  assert.deepEqual(statuses(await publish(db, run(c, 37, [item('known-while-off')]))), ['created']);
  // A posting attempt after the start is new work of its own; one before it is not.
  const failed = (name, minutes) => mismatch(c, 'expense', { posting: { app: 'failed' } }, { sourceKey: key(name), attempt: { at: c.at(minutes), ref: `workflow:run-${name}` } });
  assert.deepEqual(statuses(await publish(db, run(c, 36, [failed('posted-late', 40), failed('posted-early', 58)]))), ['created', 'disabled']);
  await db.exec(`${agePolicySql(REVIEW, '20 days')} update notification_private.work_runtime set sheet_review_from = now();`);
  assert.deepEqual(statuses(await publish(db, run(c, 20, [item('before-start')]))), ['disabled']);
});

scenario('only a proven identical cause is not sent twice; the same purchase alone is no reason', {}, async (db, c) => {
  const of = (id, compared, name) => mismatch(c, 'purchase', compared, { relation: { kind: 'inventory_log', id }, sourceKey: key(name) });
  const booked = sheet => ({ amount: { sheet, app: 200000 } });
  // The purchase record says 250,000 and the ledger still 200,000: the internal source check is open.
  await db.exec("alter table inventory_logs disable trigger user; update inventory_logs set new_purchase_price = 25000 where id = 720; alter table inventory_logs enable trigger user;");
  assert.equal((await call(db, 'notification_work_sync_v1', REVIEW, 720)).results[0].status, 'created');
  const internal = (await events(db))[0];
  assert.deepEqual([internal.title_ko, internal.body_ko.split('\n')[0]], ['입고 장부 검토 필요', `QA 맥주 · ${c.d} · 입고 원본 불일치`], 'stored text of the internal check is kept');
  assert.deepEqual(statuses(await publish(db, run(c, 50, [of(720, booked(250000), 'same')]))), ['covered'], 'the sheet agrees with the purchase record');
  // The sheet has a third amount, or something else is wrong as well: its own notification.
  const covered = async (id, compared) => (await one(db, 'select notification_private.ledger_sheet_review_covered($1,$2::jsonb) r', [id, JSON.stringify(compared)])).r;
  assert.deepEqual([await covered(720, booked(250000)), await covered(720, booked(260000)), await covered(720, { ...booked(250000), account: { sheet: 'store_cash', app: 'card_clearing' } }), await covered(721, booked(250000)), await covered(null, booked(250000))], [true, false, false, false, false]);
  assert.deepEqual(statuses(await publish(db, run(c, 48, [of(720, booked(260000), 'third-amount')]))), ['created']);
  await call(db, 'notification_work_sync_v1', REVIEW, 720);
  assert.equal((await events(db)).filter(e => e.status === 'open').length, 2, 'the internal check never touches the other');
  // Booking failure: covered only while that failure is the current state of this purchase.
  const unposted = sheet => ({ amount: { sheet, app: null } });
  await db.exec("insert into notification_private.notifications(type_code,domain,severity,dedupe_key,title_ko,title_vi,subject_type,subject_id,policy_revision) values ('ledger.inventory_projection_failed','ledger','warning','qa-failure','x','x','inventory_purchase','721',1)");
  assert.equal(await covered(721, unposted(300000)), false, 'an open notification alone proves nothing');
  const projection = (await one(db, "select pg_get_functiondef('notification_private.inventory_projection_work(bigint)'::regprocedure) d")).d;
  await db.exec("create or replace function notification_private.inventory_projection_work(p_root bigint) returns table(state text,focus_id bigint,focus_date date,failure_audit_id bigint) language sql stable as $$ select 'failed',p_root,null::date,null::bigint $$");
  assert.deepEqual([await covered(721, unposted(300000)), await covered(721, unposted(300001))], [true, false]);
  await db.exec(projection);
  // Supplier payment of this very purchase: same amount, only the payment is missing.
  const unpaid = { amount: { sheet: 300000, app: 300000 }, paymentStatus: { sheet: 'paid', app: 'unpaid' } };
  assert.equal(await covered(721, unpaid), false);
  const { id } = await one(db, `insert into notification_private.notifications(type_code,domain,severity,dedupe_key,title_ko,title_vi,subject_type,subject_id,policy_revision)
    values ('partner.supplier_payment_unconfirmed','partner','normal','work:77:1','x','x','supplier','77',1) returning id`);
  await db.query(`insert into notification_private.work_subjects(type_code,subject_id,generation,active,occurred_at,state,policy_revision,notification_id) values ('partner.supplier_payment_unconfirmed',77,1,true,now(),'created',1,$1)`, [id]);
  await db.exec('insert into notification_private.supplier_payment_items(inventory_log_id,party_id,generation,fact_at,decided_at) values (721,77,1,now(),now())');
  assert.deepEqual([await covered(721, unpaid), await covered(721, { paymentStatus: unpaid.paymentStatus }), await covered(721, { ...unpaid, amount: { sheet: 1, app: 300000 } }),
    await covered(721, { ...unpaid, account: { sheet: 'store_cash', app: 'card_clearing' } }), await covered(720, unpaid)], [true, false, false, false, false]);
});

scenario('no application role can publish or read; push follows policy, round and one hour; OFF creates nothing', { push: true }, async (db, c) => {
  const objects = await rows(db, `select p.oid::regprocedure::text f from pg_proc p join pg_namespace n on n.oid=p.pronamespace where p.proname like 'ledger_sheet_review%'`);
  assert.equal(objects.length, 15);
  for (const role of ['anon', 'authenticated', 'service_role']) {
    for (const { f } of objects) assert.equal((await one(db, "select has_function_privilege($1,$2::regprocedure,'execute') p", [role, f])).p, false, `${role} ${f}`);
    await db.exec(`set role ${role}`);
    await assert.rejects(db.query("select notification_private.ledger_sheet_review_publish('{}'::jsonb)"), /permission denied/, role);
    for (const table of ['runs', 'cases']) await assert.rejects(db.query(`select * from notification_private.ledger_sheet_review_${table}`), /permission denied/, role);
    await db.exec('reset role');
  }
  assert.ok(objects.every(x => x.f.startsWith('notification_private.')), 'no API surface');
  assert.deepEqual(await rows(db, "select relname from pg_class where relname in ('ledger_sheet_review_runs','ledger_sheet_review_cases') and not relrowsecurity"), []);
  await db.exec(`insert into notification_private.push_devices(device_hash,user_id,generation,nonce,issued_ms,session_iat) values (repeat('1',43),${OWNER},1,repeat('n',22),1000,1790000000);
    insert into notification_private.push_subscriptions(user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
    values (${OWNER},1790000000,repeat('1',43),1,'https://fcm.googleapis.com/fcm/send/10b','B${'A'.repeat(86)}','${'C'.repeat(22)}',now()+interval '2 days')`);
  const queued = async () => (await one(db, 'select count(*)::int n from notification_private.push_deliveries')).n;
  const item = name => mismatch(c, 'expense', { amount: { sheet: 350000, app: null } }, { ...CASH, sourceKey: key(name) });
  assert.deepEqual(statuses(await publish(db, run(c, 90, [item('late-publish')]))), ['created']);
  assert.equal(await queued(), 0, 'published over an hour after the run: in-app only');
  assert.deepEqual(statuses(await publish(db, run(c, 30, [item('in-time')]))), ['created']);
  assert.deepEqual(statuses(await publish(db, run(c, 25, [item('in-time')]))), ['observed']);
  assert.equal(await queued(), 1, 'no second push for the same case');
  const [claim] = (await call(db, 'notification_push_claim_v1', null, 10, 90)).items;
  const ready = () => call(db, 'notification_push_device_preference_ready_v1', claim.deliveryId, claim.claimToken);
  assert.equal((await ready()).send, true);
  await entry(db, 9701, { date: c.d, sourceKey: key('in-time'), accounts: { store_cash: -350000 } });
  assert.deepEqual(statuses(await publish(db, run(c, 20, [matched(c, 'expense', core(c, 350000), 9701, { sourceKey: key('in-time') })]))), ['resolved']);
  assert.equal((await ready()).send, false, 'resolved between claim and send');
  await policy(db, { enabled: false });
  assert.deepEqual(statuses(await publish(db, run(c, 10, [item('while-off')]))), ['disabled']);
  assert.equal(await queued(), 1);
  assert.equal((await events(db)).length, 2);
});

scenario('a failure in the middle of a run leaves nothing behind; the same run can be sent again', {}, async (db, c) => {
  const definition = (await one(db, "select pg_get_functiondef('public.notification_upsert_v2(text,text,jsonb,timestamptz)'::regprocedure) d")).d;
  const both = run(c, 30, [mismatch(c, 'expense', { amount: { sheet: 1000, app: null } }, CASH), mismatch(c, 'income', { amount: { sheet: 2000, app: null } }, CASH)]);
  await db.exec(definition.replace(/begin\n/, "begin\n  if p_payload->>'bodyKo' like '%2,000%' then return '{\"status\":\"busy\"}'::jsonb; end if;\n"));
  assert.equal((await publish(db, both)).status, 'busy');
  for (const table of ['ledger_sheet_review_runs', 'ledger_sheet_review_cases', 'notifications']) assert.equal((await one(db, `select count(*)::int n from notification_private.${table}`)).n, 0, table);
  await db.exec(definition);
  assert.deepEqual(statuses(await publish(db, both)), ['created', 'created']);
});

scenario('the documented example is accepted as written (12/22 repair cost), and its resolution', {}, async (db, c) => {
  const [example, resolution] = [...readFileSync('docs/notification-10b-ledger-review-contract.md', 'utf8').matchAll(/```json\n([\s\S]*?)```/g)].map(m => JSON.parse(m[1]));
  // Same content on this database's calendar.
  const shift = (value, minutes) => JSON.parse(JSON.stringify(value).replace(/"20\d\d-\d\d-\d\dT[^"]+"/g, `"${c.at(minutes)}"`).replaceAll('2026-12-22', c.d));
  // The documented balances, on this database's rows.
  const cash = Number((await one(db, "select sum(m.amount) b from ledger_movements m join ledger_transactions t on t.id=m.transaction_id where m.fund_account_id=1 and t.status='confirmed' and t.business_date<=$1", [c.d])).b);
  const [account] = example.accounts;
  assert.equal(account.sheet, account.app + account.explained);
  const first = shift(example, 30);
  first.accounts = [{ ...account, app: cash, sheet: cash + account.explained }];
  assert.deepEqual(statuses(await publish(db, first)), ['created']);
  const [event] = await events(db);
  assert.equal(event.body_ko, `${c.d} · 일반 운영경비 미반영\n시트 2,200,000₫ / APP 미확인`);
  await entry(db, resolution.relation.id, { date: c.d, amount: 2200000, accounts: { store_cash: -2200000 } });
  const next = shift(example, 20);
  next.runId += '-next'; next.accounts = [{ code: 'store_cash', sheet: cash - 2200000, app: cash - 2200000, explained: 0 }];
  const { sheetAccount, ...known } = next.items[0];
  assert.equal(sheetAccount, 'store_cash');
  next.items = [{ ...known, ...shift(resolution, 20) }];
  assert.deepEqual(statuses(await publish(db, next)), ['resolved']);
});

/** Production entries of notifications #43 (case 9) and #49 (case 12), on this database's calendar. */
const SHEET = 'sheet-entry:1BRT2ul07GftjqVPwcIf35o3LDJ6RjPIdWL_YeiRqDx4:20261201';
const POS_LINES = {
  43: { pos: 6623, name: 'cash', account: 'store_cash', app: 1809400, sheet: 2044600, also: [6686, 6687, 6689] },
  49: { pos: 6652, name: 'other', account: 'cho_personal_custody', app: 2514000, sheet: 2820000, also: [6690, 6691] },
};
const manual = (db, c, id, type, name, amount, accounts, extra = {}) => entry(db, id, { type, amount, accounts, date: c.d, category: 1, sourceKey: `${SHEET}:${c.d}:${name}`, ...extra });
const openLine = async (db, c, line, minutes = 90) => {
  const { pos, name, account, app } = line;
  await entry(db, pos, { type: 'sales', source: 'pos_sales_daily_payment', sourceKey: `pos:${c.d}:${name}`, amount: app, category: 1, accounts: { [account]: app }, date: c.d, ago: 4320 });
  assert.deepEqual(statuses(await publish(db, run(c, minutes, [netItem(c, line, { status: 'mismatch', also: [], app })]))), ['created']);
};
const netItem = (c, line, { status = 'matched', also = line.also, app = line.sheet, sheet = line.sheet, account = line.account, date = c.d, ...extra } = {}) => ({
  sourceKey: `pos:${c.d}:${line.name}`, fingerprint: FP, area: 'sales', businessDate: c.d, status,
  relation: { kind: 'ledger_transaction', id: line.pos, ...(also.length ? { also } : {}) },
  compared: { amount: { sheet, app }, account: { sheet: account, app: account }, businessDate: { sheet: date, app: date } }, ...extra });
const supplements = async (db, c) => {
  await cancel(db, TX.income); // the fixture's own 90,000 cash income would be a twin of 6686
  await manual(db, c, 6686, 'income', 'income-cash-20-sap-den', 90000, { store_cash: 90000 });
  await manual(db, c, 6687, 'transfer', 'custody-bar4-receipt-9747-cash-to-cho', 217800, { store_cash: -217800, cho_personal_custody: 217800 });
  await manual(db, c, 6689, 'income', 'income-cash-20-table18-receipt-9740-extra', 363000, { store_cash: 363000 });
  await manual(db, c, 6690, 'income', 'income-cho-20-ga-xao-phomai-mang-ve', 320000, { cho_personal_custody: 320000 });
  await manual(db, c, 6691, 'balance_adjustment', 'balance-cho-table1-receipt-9762-actual-settlement', 14000, { cho_personal_custody: -14000 });
};
const REFUSED = [{ index: 0, reason: 'relation_area' }];

scenario('net match: #43 (cash 2,044,600) and #49 (Cho 2,820,000) could not be confirmed; now both resolve and nothing else changes', { net: false }, async (db, c) => {
  await openLine(db, c, POS_LINES[43], 95); await openLine(db, c, POS_LINES[49], 94);
  await supplements(db, c);
  const both = minutes => run(c, minutes, [netItem(c, POS_LINES[43]), netItem(c, POS_LINES[49])]);
  assert.deepEqual((await publish(db, both(60))).errors, [0, 1].map(index => ({ index, reason: 'relation_area' })), 'before the migration');
  const acl = () => one(db, "select proacl::text acl,provolatile,prosecdef,proconfig::text cfg,(select count(*)::int from pg_proc x where x.proname like 'ledger_sheet_review%') n from pg_proc where proname='ledger_sheet_review_item'");
  const before = await untouched(db), rights = await acl(), list = await events(db);
  await db.exec(SHEET_REVIEW_NET_MIGRATION);
  assert.deepEqual([await acl(), await events(db), await untouched(db)], [rights, list, before], 'installing it decides nothing');
  await assert.rejects(db.exec(SHEET_REVIEW_NET_MIGRATION), /Unexpected notification baseline/); await db.exec('rollback');
  // An incomplete run still reaches no money conclusion.
  for (const step of ['sheet', 'app', 'pos', 'postCheck']) assert.deepEqual(await publish(db, { ...both(55), steps: { ...okSteps(c, 55), [step]: { status: 'not_run' } } }), { status: 'incomplete', missing: [step] });
  assert.deepEqual(statuses(await publish(db, both(50))), ['resolved', 'resolved']);
  assert.deepEqual((await events(db)).map(e => [e.status, e.resolution_reason]), [['resolved', 'sheet_match_confirmed'], ['resolved', 'sheet_match_confirmed']]);
  assert.deepEqual(await untouched(db), before);
  assert.deepEqual((await rows(db, 'select entries::text e from notification_private.ledger_sheet_review_cases order by id')).map(x => x.e), ['{6623,6686,6687,6689}', '{6652,6690,6691}']);
  // Reported again: accepted. A supplement now belongs to this line and to no other.
  assert.deepEqual(statuses(await publish(db, both(45))), ['already_matched', 'already_matched']);
  assert.deepEqual(reasons(await publish(db, run(c, 44, [mismatch(c, 'income', { amount: { sheet: 1, app: 90000 } }, tx(6686))]))), [['held', 'entry_in_use']]);
  // Undone afterwards: the same case opens again, on the account of the line only, and closes again.
  await cancel(db, 6686);
  const cash = Number((await one(db, "select sum(m.amount) b from ledger_movements m join ledger_transactions t on t.id=m.transaction_id join ledger_fund_accounts f on f.id=m.fund_account_id where f.code='store_cash' and t.status='confirmed' and t.business_date<=$1", [c.d])).b);
  const undone = netItem(c, POS_LINES[43], { status: 'mismatch', also: [6687, 6689], app: 1954600 });
  assert.deepEqual(statuses(await publish(db, run(c, 40, [undone], { areas: [...AREAS, 'account'], accounts: [{ code: 'store_cash', sheet: cash + 90000, app: cash, explained: 90000 }] }))), ['created']);
  assert.match((await events(db)).at(-1).body_ko, /시트 2,044,600₫ \/ APP 1,954,600₫ · 차액 \+90,000₫$/);
  await manual(db, c, 6700, 'income', 'income-cash-20-sap-den-v2', 90000, { store_cash: 90000 });
  assert.deepEqual(statuses(await publish(db, run(c, 35, [netItem(c, POS_LINES[43], { also: [6687, 6689, 6700] })]))), ['resolved']);
});

scenario('net match: 12/23 lines corrected through the existing pos adjustment keys', {}, async (db, c) => {
  await openLine(db, c, POS_LINES[43]);
  await manual(db, c, 6504, 'balance_adjustment', '', 42900, { store_cash: -42900 }, { sourceKey: `sheet-recon:${c.d}:pos-manual-confirmed:receipt:9653:rev2:cash:v1` });
  const change = { change: { kind: 'sheet', changedAt: c.at(70), ref: 'sheet2026:rev-95' } };
  assert.deepEqual(statuses(await publish(db, run(c, 50, [netItem(c, POS_LINES[43], { also: [6504], sheet: 1766500, app: 1766500, ...change })]))), ['resolved']);
});

scenario('net match: anything else stays unresolved', {}, async (db, c) => {
  const line = POS_LINES[43];
  await openLine(db, c, line, 95); await openLine(db, c, POS_LINES[49], 94);
  await supplements(db, c);
  const send = (minutes, item) => publish(db, run(c, minutes, [item], { businessDateFrom: c.prev }));
  const state = async () => JSON.stringify([(await events(db)).map(e => [e.id, e.status, e.seen]), await rows(db, 'select * from notification_private.ledger_sheet_review_cases order by id')]);
  const before = await state();
  let minute = 80;
  const held = async (reason, item) => { assert.deepEqual(reasons(await send(--minute, item)), [reason], JSON.stringify(item)); };
  const refused = async (why, item) => { const r = await send(--minute, item); assert.deepEqual(r.errors, REFUSED, why + JSON.stringify(r)); };
  // Amount.
  await held(['held', 'app_value_amount'], netItem(c, line, { also: [6686, 6689] }));
  await held(['held', 'app_value_amount'], netItem(c, line, { also: [6686, 6687] }));
  await held(['unproven', 'sheet_change_unproven'], netItem(c, line, { also: [6686, 6689], sheet: 2262400, app: 2262400 }));
  assert.deepEqual((await send(--minute, netItem(c, line, { sheet: 2044601 }))).errors, [{ index: 0, reason: 'match_unproven' }]);
  // Account, business day, the POS entry of the case, the area.
  await refused('other account', netItem(c, line, { account: 'cho_personal_custody', sheet: 217800, app: 217800 }));
  await refused('other day stated', { ...netItem(c, line), businessDate: c.prev, sourceKey: `pos:${c.d}:cash` });
  await refused('the supplement first', netItem(c, { ...line, pos: 6686 }, { also: [6623, 6687, 6689] }));
  await refused('the POS entry of another case', netItem(c, { ...line, pos: 6652 }, { also: [6686, 6687, 6689] }));
  await refused('no case', { ...netItem(c, line), sourceKey: `pos:${c.d}:cash-other` });
  await refused('income case', { ...netItem(c, line), area: 'income' });
  await refused('difference with new entries', netItem(c, line, { status: 'mismatch', sheet: 2044600, app: 1954600, also: [6687, 6689] }));
  // Entries that do not belong to it: each replaces 6686 (90,000), so that the sum itself would be right.
  const wrong = [
    ['cho income', 'income', 'income-cho-x', 90000, { cho_personal_custody: 90000 }],
    ['another day', 'income', 'income-cash-a', 90000, { store_cash: 90000 }, { date: c.prev }],
    ['key of another day', 'income', '', 90000, { store_cash: 90000 }, { sourceKey: `${SHEET}:${c.prev}:income-cash-b` }],
    ['no sheet key', 'income', '', 90000, { store_cash: 90000 }, { sourceKey: 'qa-manual-income-9801' }],
    ['not manual', 'income', 'income-cash-c', 90000, { store_cash: 90000 }, { source: 'pos_sales_daily_payment' }],
    ['a real transfer', 'transfer', 'transfer-cho-to-cash-explicit', 90000, { store_cash: 90000, cho_personal_custody: -90000 }],
    ['an expense', 'expense', 'income-cash-d', 90000, { store_cash: 90000 }],
    ['another POS line', 'sales', 'income-cash-e', 90000, { store_cash: 90000 }],
    ['amount and movement differ', 'income', 'income-cash-f', 80000, { store_cash: 90000 }],
    ['split over two accounts', 'income', 'income-cash-g', 90000, { store_cash: 90000, baba_corporate_bank: 5 }],
    ['cancelled', 'income', 'income-cash-h', 90000, { store_cash: 90000 }, { status: 'cancelled' }],
  ];
  let id = 9800;
  for (const [why, type, name, amount, accounts, extra] of wrong) {
    await manual(db, c, ++id, type, name, amount, accounts, extra);
    await refused(why, netItem(c, line, { also: [id, 6687, 6689] }));
  }
  assert.deepEqual((await send(--minute, netItem(c, line, { also: [6686, 6686, 6687, 6689] }))).errors, [{ index: 0, reason: 'relation' }]);
  // Booked before the case, or not the only one like it.
  await manual(db, c, 9820, 'income', 'income-cash-older', 90000, { store_cash: 90000 }, { ago: 4000 });
  await held(['unproven', 'entry_unlinked'], netItem(c, line, { also: [9820, 6687, 6689] }));
  await held(['unproven', 'entry_ambiguous'], netItem(c, line));
  for (const other of [9820, ...Array.from({ length: id - 9800 }, (_, i) => 9801 + i)]) await cancel(db, other);
  // Reversed in the ledger: no longer in force.
  await entry(db, 9830, { type: 'income', source: 'ledger_correction', of: 6686, amount: 90000, sign: -1, category: 1, date: c.d, accounts: { store_cash: -90000 } });
  await refused('reversed', netItem(c, line));
  await cancel(db, 9830);
  assert.equal(await state(), before, 'nothing above changed a case or a notification');
  // One income for two lines of one run: the first keeps it. (A change of receiving account: see the shared custody tests.)
  const second = { pos: 9841, name: 'extra', account: 'store_cash', app: 100000, sheet: 190000, also: [6686] };
  await openLine(db, c, second, 12);
  assert.deepEqual(reasons(await publish(db, run(c, 10, [netItem(c, line), netItem(c, second)]))), [['resolved', null], ['unproven', 'entry_in_use']]);
  assert.deepEqual((await events(db)).map(e => e.status), ['resolved', 'open', 'open']);
});

/** Production entries of notifications #63 (case 22) and #64 (case 23): 6707 moved receipt 9771 from cash to Cho. */
const CASH_LINE = { pos: 6692, name: 'cash', account: 'store_cash', app: 2554600, sheet: 2745200, also: [6707, 6709] };
const CHO_LINE = { pos: 6695, name: 'other', account: 'cho_personal_custody', app: 2078800, sheet: 3031000, also: [6707, 6708] };
const custody = (db, c, id, name) => manual(db, c, id, 'transfer', name, 490200, { store_cash: -490200, cho_personal_custody: 490200 });
const sharedLines = async (db, c) => {
  await openLine(db, c, CASH_LINE, 95); await openLine(db, c, CHO_LINE, 94);
  await custody(db, c, 6707, 'custody-table1-receipt-9771-cash-to-cho');
  await manual(db, c, 6708, 'income', 'income-cho-20-table1-receipt-9771-extra', 462000, { cho_personal_custody: 462000 });
  await manual(db, c, 6709, 'income', 'income-cash-20-table4-receipt-9772-extra', 680800, { store_cash: 680800 });
};
const caseRows = db => rows(db, 'select source_key,active,generation,entries::text e from notification_private.ledger_sheet_review_cases order by id');
const sendAt = async (db, c, minutes, ...items) => reasons(await publish(db, run(c, minutes, items)));
const RESOLVED = ['resolved', null], IN_USE = ['unproven', 'entry_in_use'];

scenario('shared custody: #63 resolved and #64 entry_in_use before; now #64 resolves on its own movement and nothing else changes', { share: false }, async (db, c) => {
  await sharedLines(db, c);
  assert.deepEqual(await sendAt(db, c, 80, netItem(c, CASH_LINE), netItem(c, CHO_LINE)), [RESOLVED, IN_USE]);
  const acl = () => one(db, "select proacl::text acl,provolatile,prosecdef,proconfig::text cfg,(select count(*)::int from pg_proc x where x.proname like 'ledger_sheet_review%') n from pg_proc where proname='ledger_sheet_review_identity'");
  const before = await untouched(db), rights = await acl(), list = await events(db), cases = await caseRows(db);
  await db.exec(SHEET_REVIEW_SHARE_MIGRATION);
  assert.deepEqual([await acl(), await events(db), await untouched(db), await caseRows(db)], [rights, list, before, cases], 'installing it decides nothing');
  await assert.rejects(db.exec(SHEET_REVIEW_SHARE_MIGRATION), /Unexpected notification baseline/); await db.exec('rollback');
  assert.deepEqual(await sendAt(db, c, 70, netItem(c, CHO_LINE)), [RESOLVED]);
  const after = await events(db);
  assert.deepEqual(after.map(e => [e.status, e.resolution_reason]), [['resolved', 'sheet_match_confirmed'], ['resolved', 'sheet_match_confirmed']]);
  assert.deepEqual(after[0], list[0], '#63 is not touched');
  assert.deepEqual((await caseRows(db)).map(x => x.e), ['{6692,6707,6709}', '{6695,6707,6708}']);
  assert.deepEqual(await sendAt(db, c, 60, netItem(c, CHO_LINE), netItem(c, CASH_LINE)), [['already_matched', null], ['already_matched', null]]);
  assert.equal((await events(db)).length, 2);
  assert.deepEqual(await untouched(db), before);
});

for (const [name, order] of [['one run, cash first', [[CASH_LINE, CHO_LINE]]], ['one run, Cho first', [[CHO_LINE, CASH_LINE]]],
  ['two runs, cash first', [[CASH_LINE], [CHO_LINE]]], ['two runs, Cho first', [[CHO_LINE], [CASH_LINE]]]]) {
  scenario(`shared custody: ${name}`, {}, async (db, c) => {
    await sharedLines(db, c);
    let minutes = 80;
    for (const lines of order) assert.deepEqual(await sendAt(db, c, minutes -= 10, ...lines.map(l => netItem(c, l))), lines.map(() => RESOLVED));
    assert.deepEqual((await events(db)).map(e => e.status), ['resolved', 'resolved']);
  });
}

scenario('shared custody: cancelled, both lines open again and close with the entry booked instead', {}, async (db, c) => {
  await sharedLines(db, c);
  assert.deepEqual(await sendAt(db, c, 80, netItem(c, CASH_LINE), netItem(c, CHO_LINE)), [RESOLVED, RESOLVED]);
  await cancel(db, 6707);
  assert.equal((await publish(db, run(c, 75, [netItem(c, CHO_LINE)]))).status, 'invalid_items', 'a cancelled entry confirms nothing');
  assert.deepEqual(await sendAt(db, c, 70, netItem(c, CASH_LINE, { status: 'mismatch', also: [6709], app: 3235400 }),
    netItem(c, CHO_LINE, { status: 'mismatch', also: [6708], app: 2540800 })), [['created', null], ['created', null]]);
  await custody(db, c, 6710, 'custody-table1-receipt-9771-cash-to-cho-v2');
  assert.deepEqual(await sendAt(db, c, 60, netItem(c, CHO_LINE, { also: [6710, 6708] })), [RESOLVED]);
  assert.deepEqual(await sendAt(db, c, 50, netItem(c, CASH_LINE, { also: [6710, 6709] })), [RESOLVED]);
  assert.deepEqual((await caseRows(db)).map(x => [x.active, x.generation, x.e]), [[false, 2, '{6692,6709,6710}'], [false, 2, '{6695,6708,6710}']]);
});

scenario('shared custody: reversed in part, then in full: a line opens again although both hold the entry', {}, async (db, c) => {
  await sharedLines(db, c);
  assert.deepEqual(await sendAt(db, c, 80, netItem(c, CASH_LINE), netItem(c, CHO_LINE)), [RESOLVED, RESOLVED]);
  const reverse = (id, amount) => entry(db, id, { type: 'transfer', source: 'ledger_correction', of: 6707, amount, sign: -1, date: c.d, accounts: { store_cash: amount, cho_personal_custody: -amount } });
  await reverse(6711, 90200);
  await cancel(db, CASH_LINE.pos); // what happened to the other line does not hide this one
  assert.deepEqual(await sendAt(db, c, 70, netItem(c, CHO_LINE, { status: 'mismatch', app: 2940800 })), [['created', null]]);
  await reverse(6712, 400000);
  assert.deepEqual(await sendAt(db, c, 60, netItem(c, CHO_LINE, { status: 'mismatch', also: [6708], app: 2540800 })), [['observed', null]]);
  assert.deepEqual((await caseRows(db)).map(x => x.e), ['{6692,6707,6709}', '{6695,6708}']);
});

scenario('shared custody: a third case, the same account and other areas still find it in use', {}, async (db, c) => {
  await sharedLines(db, c);
  const cash2 = { pos: 9851, name: 'cash-two', account: 'store_cash', app: 600000, sheet: 109800, also: [6707] };
  const cho2 = { pos: 9852, name: 'cho-two', account: 'cho_personal_custody', app: 100000, sheet: 590200, also: [6707] };
  const bank = { pos: 9853, name: 'bank', account: 'baba_corporate_bank', app: 100000, sheet: 590200, also: [6707] };
  await openLine(db, c, cash2, 92); await openLine(db, c, cho2, 91); await openLine(db, c, bank, 90);
  assert.deepEqual(await sendAt(db, c, 80, netItem(c, CASH_LINE)), [RESOLVED]);
  // The cash movement is used once; the Cho movement is still free, and also used once.
  assert.deepEqual(await sendAt(db, c, 78, netItem(c, cash2)), [IN_USE]);
  assert.deepEqual(await sendAt(db, c, 76, netItem(c, CHO_LINE), netItem(c, cho2)), [RESOLVED, IN_USE]);
  assert.deepEqual(await sendAt(db, c, 74, netItem(c, cash2)), [IN_USE]);
  assert.deepEqual((await publish(db, run(c, 72, [netItem(c, bank)]))).errors, REFUSED);
  assert.deepEqual(await sendAt(db, c, 70, mismatch(c, 'transfer', { amount: { sheet: 1, app: 490200 } }, tx(6707))), [['held', 'entry_in_use']]);
  // The other supplements stay with one line.
  assert.deepEqual(await sendAt(db, c, 68, netItem(c, { ...cash2, sheet: 1280800, also: [6709] }, { change: { kind: 'sheet', changedAt: c.at(69), ref: 'sheet2026:rev-97' } })), [IN_USE]);
  assert.deepEqual((await caseRows(db)).map(x => x.active), [false, false, true, true, true]);
});

scenario('shared custody: held by a transfer case first, no POS line can take it', {}, async (db, c) => {
  await sharedLines(db, c);
  assert.deepEqual(await sendAt(db, c, 80, mismatch(c, 'transfer', { amount: { sheet: 1, app: 490200 } }, tx(6707))), [['created', null]]);
  assert.deepEqual(await sendAt(db, c, 70, netItem(c, CASH_LINE), netItem(c, CHO_LINE)), [IN_USE, IN_USE]);
});

scenario('shared custody: a false or incomplete statement changes nothing', {}, async (db, c) => {
  await sharedLines(db, c);
  assert.deepEqual(await sendAt(db, c, 80, netItem(c, CASH_LINE)), [RESOLVED]);
  const before = JSON.stringify([await events(db), await caseRows(db)]);
  assert.deepEqual(await sendAt(db, c, 78, netItem(c, CHO_LINE, { also: [6707] })), [['held', 'app_value_amount']]);
  assert.deepEqual((await publish(db, run(c, 76, [netItem(c, CHO_LINE, { status: 'mismatch', sheet: 3031001 })]))).errors, REFUSED);
  assert.equal((await publish(db, run(c, 74, [netItem(c, CHO_LINE)], { steps: { pos: { status: 'not_run' } } }))).status, 'incomplete');
  assert.equal(JSON.stringify([await events(db), await caseRows(db)]), before);
});

/** The identity function itself, past the item checks that refuse most of these first. */
scenario('shared custody: identity verifies the ledger and the recorded cases, not the item', {}, async (db, c) => {
  await sharedLines(db, c);
  assert.deepEqual(await sendAt(db, c, 80, netItem(c, CASH_LINE)), [RESOLVED]);
  const good = { key: `pos:${c.d}:other`, area: 'sales', from: c.d, to: c.d, status: 'matched', sheetAccount: 'cho_personal_custody',
    entries: [6695, 6707, 6708], linked: [], compared: netItem(c, CHO_LINE).compared };
  const identity = async (o = {}, key = good.key) => (await one(db, `select notification_private.ledger_sheet_review_identity(
    (select x from notification_private.ledger_sheet_review_cases x where x.source_key=$1),$2::jsonb) r`, [key, JSON.stringify({ ...good, ...o })])).r;
  assert.equal(await identity(), null);
  assert.equal(await identity({}, 'no-such-case'), 'entry_in_use');
  for (const o of [{ status: 'mismatch' }, { area: 'transfer' }, { from: c.prev }, { sheetAccount: 'store_cash' }, { linked: [6707] },
    { entries: [6695, 6708], linked: [6707] }, { entries: [6695, 6707, 6708, 6709] }]) assert.equal(await identity(o), 'entry_in_use', JSON.stringify(o));
  // Each change alone makes it an ordinary entry again; undone by the rollback.
  const cases = 'update notification_private.ledger_sheet_review_cases set';
  const mine = `where source_key='pos:${c.d}:other'`, other = `where source_key='pos:${c.d}:cash'`;
  const fund = code => `(select id from ledger_fund_accounts where code='${code}')`;
  const move = (code, value) => `update ledger_movements set amount=${value} where transaction_id=6707 and fund_account_id=${fund(code)}`;
  const set = (id, change) => `update ledger_transactions set ${change} where id=${id}`;
  const broken = {
    'closed case': `${cases} active=false ${mine}`,
    'other area': `${cases} area='income' ${other}`,
    'other day': `${cases} date_from='${c.prev}' ${other}`,
    'same account': `${cases} sheet_account='cho_personal_custody' ${other}`,
    'account not in the transfer': `${cases} sheet_account='baba_corporate_bank' ${other}`,
    'other case without its POS entry': `${cases} entries='{6707,6709}' ${other}`,
    'case without its POS entry': `${cases} entries='{}' ${mine}`,
    'POS entry cancelled': set(6692, "status='cancelled'"),
    'POS entry not from POS': set(6692, "source_type='manual'"),
    'POS entry of another day': set(6692, `business_date='${c.prev}'`),
    'POS entry on another account': `update ledger_movements set fund_account_id=${fund('baba_corporate_bank')} where transaction_id=6692`,
    'a real transfer': set(6707, `source_key='${SHEET}:${c.d}:transfer-cash-to-cho'`),
    'key of another day': set(6707, `source_key='${SHEET}:${c.prev}:custody-x'`),
    'key without the sheet': set(6707, "source_key='custody-x'"),
    'not manual': set(6707, "source_type='pos_sales_daily_payment'"),
    'not a transfer': set(6707, "type='balance_adjustment'"),
    'transfer of another day': set(6707, `business_date='${c.prev}'`),
    'transfer cancelled': set(6707, "status='cancelled'"),
    'different amounts': move('store_cash', -490100),
    'not the amount of the entry': `${move('store_cash', -490100)};${move('cho_personal_custody', 490100)}`,
    'same sign': move('store_cash', 490200),
    'one movement only': 'delete from ledger_movements where transaction_id=6707 and amount<0',
    'three accounts': `insert into ledger_movements(transaction_id,fund_account_id,amount) values (6707,${fund('baba_corporate_bank')},5)`,
  };
  for (const [why, sql] of Object.entries(broken)) {
    await db.exec(`begin; set local session_replication_role = replica; ${sql};`);
    try { assert.equal(await identity(), 'entry_in_use', why); } finally { await db.exec('rollback'); }
  }
  assert.equal(await identity(), null);
});
