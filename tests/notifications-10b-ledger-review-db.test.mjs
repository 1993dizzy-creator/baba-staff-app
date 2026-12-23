// BABA-NOTIFICATION-10B: supervised ledger comparison runs (20261223111500, on hold) as the second source of
// ledger.inventory_purchase_review, on the production migration order with the real inventory, ledger and
// notification functions (isolated PGlite, synthetic rows only).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { refineFixture } from './helpers/work-refine-fixture.mjs';
import { RETIRE_PENDING_MIGRATION, SHEET_REVIEW_MIGRATION, agePolicySql } from './helpers/work-notification-fixture.mjs';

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
    'inventory_logs', 'inventory', 'ledger_inventory_projection_status', 'ledger_fund_accounts', 'business_partners', 'users']) {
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

/** Dates and times relative to the database clock: d = the last finished business day, prev = the one before. */
async function clock(db) {
  const { d, prev, now } = await one(db, `select ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '27 hours')::date::text d,
    ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '51 hours')::date::text prev, now() now`);
  const base = new Date(now).getTime();
  return { d, prev, at: minutes => new Date(base - minutes * 60_000).toISOString() };
}
let sequence = 0;
const okSteps = (c, minutes) => Object.fromEntries(['sheet', 'app', 'pos', 'postCheck'].map(s => [s, { status: 'ok', checkedAt: c.at(minutes), ref: `evidence:${s}`, count: 5 }]));
const run = (c, minutes, items, { steps = {}, ...extra } = {}) => ({ runId: `gpt-0600-${String(++sequence).padStart(4, '0')}`, businessDateFrom: c.d, businessDateTo: c.d,
  finishedAt: c.at(minutes), areas: AREAS, steps: { ...okSteps(c, minutes), ...steps }, items: items.map(i => ({ confirmedAt: c.at(minutes), ...i })), ...extra });
const key = name => `sheet2026:tab20261201:${name}`;
const mismatch = (c, area, compared, extra = {}) => ({ sourceKey: key(`${area}-case`), fingerprint: FP, area, businessDate: c.d, status: 'mismatch', compared, ...extra });
const tx = id => ({ relation: { kind: 'ledger_transaction', id } });
const core = (c, amount, extra = {}) => ({ amount: { sheet: amount, app: amount }, account: { sheet: 'store_cash', app: 'store_cash' },
  businessDate: { sheet: c.d, app: c.d }, ...extra });
const matched = (c, area, compared, id, extra = {}) => ({ sourceKey: key(`${area}-case`), fingerprint: FP, area, businessDate: c.d, status: 'matched', compared, ...tx(id), ...extra });

/** Purchase 720 (booked, supplier Won Mart) and one confirmed entry per other area. */
const TX = { expense: 9101, income: 9102, sales: 9103, card: 9104, payroll: 9105, transfer: 9106, recurring: 9107 };
async function fixture({ enabled = true, push = false } = {}) {
  const db = await refineFixture();
  await db.exec(RETIRE_PENDING_MIGRATION);
  await db.exec(SHEET_REVIEW_MIGRATION);
  await db.exec(`insert into inventory_logs(id,item_id,item_name,item_name_vi,category,unit,change_quantity,new_purchase_price,new_supplier,business_date,source,reason,purchase_supplier_partner_id,source_actor_user_id)
    values (720,1,'QA 맥주','QA Bia','Drinks','can',10,20000,'Won Mart','2026-12-22','quick_save','purchase',10,1)`);
  await call(db, 'ledger_project_inventory_purchase_log_v1', 720, OWNER);
  // The ledger fixture predates the production rule for sales and recognition entries.
  await db.exec(`alter table ledger_transactions drop constraint ledger_transaction_recognition_policy;
    alter table ledger_transactions add constraint ledger_transaction_recognition_policy check (
      (type in ('income','expense','sales','expense_recognition')) = (recognition_month is not null and category_id is not null));
    set session_replication_role = replica;
    insert into ledger_fund_accounts(code,display_name) select * from (values ('store_cash','매장 현금'),('baba_corporate_bank','BABA 법인계좌'),('cho_personal_custody','개인(Cho)')) v(c,n)
      where not exists (select 1 from ledger_fund_accounts f where f.code = v.c);
    insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,amount,status,source_type,source_key,created_by,confirmed_by,recognition_month,category_id,created_at) overriding system value values
      ${[['expense', 'expense', 'manual'], ['income', 'income', 'manual'], ['sales', 'sales', 'pos_sales_daily_payment'], ['card', 'card_settlement_deposit', 'card_settlement_deposit'],
    ['payroll', 'payroll_payment', 'payroll_payment_group'], ['transfer', 'transfer', 'manual'], ['recurring', 'expense_recognition', 'recurring_expense']]
    .map(([area, type, source]) => `(${TX[area]},gen_random_uuid(),'${type}',now(),'2026-12-22',350000,'confirmed','${source}','qa:${area}',1,1,${['expense', 'income', 'sales', 'expense_recognition'].includes(type) ? "'2026-12-01',1" : 'null,null'},now()-interval '3 days')`).join(',')};
    insert into ledger_movements(transaction_id,fund_account_id,amount) select ${TX.expense},id,-350000 from ledger_fund_accounts where code='store_cash';
    set session_replication_role = origin;`);
  if (enabled) await policy(db, { push });
  if (enabled) await db.exec(agePolicySql(REVIEW, '20 days'));
  await db.exec(`update notification_private.push_scopes set updated_at = now() - interval '20 days';
    update notification_private.work_runtime set sheet_review_from = now() - interval '20 days';`);
  return db;
}
const scenario = (name, options, body) => test(name, async t => { const db = await fixture(options); try { await body(db, await clock(db), t); } finally { await db.close(); } });

scenario('every ledger area: one notification each, KO/VI text, verified link, owner/master; business rows and policies unchanged', {}, async (db, c) => {
  const before = await untouched(db);
  const month = c.d.slice(0, 7);
  const cases = [
    [mismatch(c, 'expense', { amount: { sheet: 2200000, app: null } }), '일반 운영경비 미반영\n시트 2,200,000₫ / APP 미확인', 'Chi phí vận hành · Chưa ghi sổ\nSheet 2,200,000₫ / APP chưa xác định', `month=${month}`],
    [mismatch(c, 'income', { amount: { sheet: 90000, app: null } }), '기타 수입 미반영\n시트 90,000₫ / APP 미확인', 'Thu khác · Chưa ghi sổ\nSheet 90,000₫ / APP chưa xác định', `month=${month}`],
    [mismatch(c, 'purchase', { amount: { sheet: 2500000, app: 2300000 } }, { relation: { kind: 'inventory_log', id: 720 } }),
      'Won Mart · 금액 불일치\n시트 2,500,000₫ / APP 2,300,000₫ · 차액 +200,000₫', 'Won Mart · Lệch số tiền\nSheet 2,500,000₫ / APP 2,300,000₫ · Lệch +200,000₫', 'month=2026-12&inventoryLogId=720&sourceKey=inventory-log%3A720'],
    [mismatch(c, 'sales', { amount: { sheet: 4894000, app: 4894800 } }, tx(TX.sales)), 'POS 매출·수금 금액 불일치\n시트 4,894,000₫ / APP 4,894,800₫ · 차액 -800₫', 'Doanh thu POS · Lệch số tiền\nSheet 4,894,000₫ / APP 4,894,800₫ · Lệch -800₫', `month=2026-12&transactionId=${TX.sales}`],
    [mismatch(c, 'card', { amount: { sheet: 4256375, app: 4256375 }, allocation: { sheet: 4256375, app: 4000000 } }, tx(TX.card)), '카드 입금·정산 배분 불일치\n시트 4,256,375₫ / APP 4,000,000₫', 'Tiền thẻ · Lệch phân bổ\nSheet 4,256,375₫ / APP 4,000,000₫', `month=2026-12&transactionId=${TX.card}`],
    [mismatch(c, 'payroll', { amount: { sheet: 350000, app: 350000 }, paymentStatus: { sheet: 'paid', app: 'unpaid' }, account: { sheet: 'baba_corporate_bank', app: 'store_cash' } }, tx(TX.payroll)),
      '급여 지급 지급 상태·계좌 불일치\n시트 지급 350,000₫ / APP 미지급', 'Trả lương · Lệch trạng thái trả tiền, tài khoản\nSheet đã trả 350,000₫ / APP chưa trả', `month=2026-12&transactionId=${TX.payroll}`],
    [mismatch(c, 'transfer', { amount: { sheet: 350000, app: 350000 }, account: { sheet: 'store_cash>baba_corporate_bank', app: 'store_cash>cho_personal_custody' } }, tx(TX.transfer)), null, null, `month=2026-12&transactionId=${TX.transfer}`],
    [mismatch(c, 'recurring', { amount: { sheet: 350000, app: 350000 }, businessDate: { sheet: '2026-12-01', app: '2026-11-30' } }, tx(TX.recurring)), '정기비용 귀속일 불일치\n시트 12/01 / APP 11/30 · 350,000₫', 'Chi phí định kỳ · Lệch ngày ghi sổ\nSheet 01/12 / APP 30/11 · 350,000₫', `month=2026-12&transactionId=${TX.recurring}`],
    [mismatch(c, 'expense', { amount: { sheet: 350000, app: 700000 }, postings: { sheet: 1, app: 2 } }, { ...tx(TX.expense), sourceKey: key('twice') }), '일반 운영경비 중복 기표 의심\n시트 350,000₫ / APP 700,000₫ · 차액 -350,000₫', 'Chi phí vận hành · Nghi ghi sổ trùng\nSheet 350,000₫ / APP 700,000₫ · Lệch -350,000₫', `month=2026-12&transactionId=${TX.expense}`],
    [mismatch(c, 'expense', { amount: { sheet: null, app: 350000 } }, { ...tx(TX.expense), sourceKey: key('only-in-app') }), '일반 운영경비 시트 내역 미확인\n시트 미확인 / APP 350,000₫', 'Chi phí vận hành · Không thấy trong sheet\nSheet chưa xác định / APP 350,000₫', `month=2026-12&transactionId=${TX.expense}`],
    [mismatch(c, 'expense', { amount: { sheet: 350000, app: 350000 }, postings: { sheet: 2, app: 1 } }, { ...tx(TX.expense), sourceKey: key('one-of-two') }), '일반 운영경비 일부 미반영\n시트 2건 / APP 1건', 'Chi phí vận hành · Ghi sổ thiếu một phần\nSheet 2 bút toán / APP 1 bút toán', `month=2026-12&transactionId=${TX.expense}`],
  ];
  assert.deepEqual(statuses(await publish(db, run(c, 30, cases.map(x => x[0])))), cases.map(() => 'created'));
  const list = await events(db);
  assert.equal(list.length, cases.length);
  cases.forEach(([, ko, vi, link], i) => {
    assert.deepEqual([list[i].title_ko, list[i].title_vi, list[i].subject_type, list[i].users], ['장부 검토 필요', 'Cần kiểm tra sổ sách', 'ledger_sheet_review', [OWNER, MASTER]]);
    if (ko) assert.deepEqual([list[i].body_ko, list[i].body_vi], [`${c.d} · ${ko}`, `${c.d} · ${vi}`]);
    assert.equal(list[i].href, `/admin/ledger/entries?${link}`);
  });
  assert.match(list[6].body_ko, /^\S+ · 자금 이동 계좌 불일치\n시트 .+→.+ \/ APP .+→.+ · 350,000₫$/);
  assert.equal((await call(db, 'notification_unread_count_v1', MANAGER)).openCount, 0);
  assert.deepEqual(await untouched(db), before);
});

scenario('repeat, update, resolution of every compared field, recurrence', {}, async (db, c) => {
  const compared = { amount: { sheet: 350000, app: 300000 }, paymentStatus: { sheet: 'paid', app: 'unpaid' } };
  const first = run(c, 50, [mismatch(c, 'expense', compared, tx(TX.expense))]);
  assert.deepEqual(statuses(await publish(db, first)), ['created']);
  assert.equal((await publish(db, first)).status, 'duplicate');
  assert.equal((await publish(db, { ...first, items: [] })).status, 'conflict');
  assert.equal((await events(db))[0].seen, 1);
  // The amount now agrees, the account does not: the same notification; the payment status keeps its last value.
  assert.deepEqual(statuses(await publish(db, run(c, 45, [mismatch(c, 'expense', { amount: { sheet: 350000, app: 350000 }, account: { sheet: 'store_cash', app: 'baba_corporate_bank' } }, tx(TX.expense))]))), ['observed']);
  let [event] = await events(db);
  assert.match(event.body_ko, /일반 운영경비 지급 상태·계좌 불일치\n시트 지급 350,000₫ \/ APP 미지급$/);
  // Absent from a run, late older run, amount alone, missing field: stays open.
  assert.deepEqual(statuses(await publish(db, run(c, 40, []))), []);
  assert.deepEqual(statuses(await publish(db, run(c, 47, [matched(c, 'expense', core(c, 350000, { paymentStatus: { sheet: 'paid', app: 'paid' } }), TX.expense)]))), ['stale']);
  assert.deepEqual((await publish(db, run(c, 39, [matched(c, 'expense', { amount: { sheet: 350000, app: 350000 } }, TX.expense)]))).errors, [{ index: 0, reason: 'match_unproven' }]);
  assert.deepEqual((await publish(db, run(c, 39, [matched(c, 'expense', core(c, 350000, { paymentStatus: { sheet: 'paid', app: 'unpaid' } }), TX.expense)]))).errors, [{ index: 0, reason: 'match_unproven' }]);
  assert.deepEqual(statuses(await publish(db, run(c, 38, [matched(c, 'expense', core(c, 350000), TX.expense)]))), ['unproven'], 'payment status was not confirmed');
  assert.equal((await events(db))[0].status, 'open');
  const whole = core(c, 350000, { paymentStatus: { sheet: 'paid', app: 'paid' } });
  assert.deepEqual(statuses(await publish(db, run(c, 37, [matched(c, 'expense', whole, TX.expense)]))), ['resolved']);
  assert.deepEqual(statuses(await publish(db, run(c, 36, [matched(c, 'expense', whole, TX.expense)]))), ['already_matched']);
  assert.deepEqual(statuses(await publish(db, run(c, 35, [matched(c, 'expense', whole, TX.expense, { sourceKey: key('never-seen') })]))), ['unknown_case']);
  assert.deepEqual(statuses(await publish(db, run(c, 34, [mismatch(c, 'expense', { amount: { sheet: 350000, app: null } })]))), ['created']);
  assert.deepEqual((await events(db)).map(e => [e.status, e.resolution_reason, e.dedupe_key.split(':')[2]]), [['resolved', 'sheet_match_confirmed', '1'], ['open', null, '2']]);
  // Gone on both sides: needs evidence, and an entry still in force is not gone.
  const gone = { sourceKey: key('expense-case'), fingerprint: FP, area: 'expense', businessDate: c.d, status: 'matched', compared: { amount: { sheet: null, app: null } } };
  assert.deepEqual((await publish(db, run(c, 33, [gone]))).errors, [{ index: 0, reason: 'removal_unproven' }]);
  assert.deepEqual((await publish(db, run(c, 33, [{ ...gone, removedRef: 'sheet2026:rev-88', ...tx(TX.expense) }]))).errors, [{ index: 0, reason: 'removal_unproven' }]);
  assert.deepEqual(statuses(await publish(db, run(c, 32, [{ ...gone, removedRef: 'sheet2026:rev-88' }]))), ['resolved']);
});

scenario('normal states and unverifiable items are refused as a whole; nothing changes', {}, async (db, c) => {
  assert.deepEqual(statuses(await publish(db, run(c, 50, [mismatch(c, 'expense', { amount: { sheet: 350000, app: null } })]))), ['created']);
  const state = async () => JSON.stringify([await events(db), await rows(db, 'select * from notification_private.ledger_sheet_review_cases'), await rows(db, 'select run_id from notification_private.ledger_sheet_review_runs')]);
  const before = await state(), amount = { sheet: 350000, app: 350000 };
  const bad = [
    // Grouped, partial and deferred payments whose two sides agree.
    ['no_difference', { compared: { amount, postings: { sheet: 5, app: 5 } }, ...tx(TX.expense) }],
    ['no_difference', { compared: { amount, paymentStatus: { sheet: 'partial', app: 'partial' } }, ...tx(TX.expense) }],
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
    ['attempted_at', { compared: { posting: { app: 'failed' } } }], ['change', { change: { kind: 'sheet', changedAt: c.at(60) } }], ['change', { change: { kind: 'ledger_transaction', id: TX.expense } }],
  ];
  for (const [reason, extra] of bad) assert.deepEqual((await publish(db, run(c, 10, [mismatch(c, 'expense', { amount: { sheet: 350000, app: null } }, extra)]))).errors, [{ index: 0, reason }], JSON.stringify(extra));
  // Row and cell positions are not an identity (12/23 report: G350, K345, I356).
  for (const sourceKey of ['K345', 'sheet2026:tab20261201:K345', 'sheet2026:tab20261201:G350:v1', 'sheet2026:tab20261201:row345', 'sheet2026:december:345', 'account:store_cash']) {
    assert.deepEqual((await publish(db, run(c, 10, [mismatch(c, 'expense', { amount: { sheet: 1, app: null } }, { sourceKey })]))).errors, [{ index: 0, reason: 'source_key' }], sourceKey);
  }
  // Keys already in use elsewhere are taken as they are.
  for (const sourceKey of ['sheet-recon:2026-12-21:choice-fb:bank:3684960:v1', 'sheet-recon:2026-12-21:pos-cash:800:balance-v1', 'ledger-transaction:6448', '13f97e69-a72d-4414-89f5-9b965e55d41e']) {
    assert.ok((await one(db, 'select notification_private.ledger_sheet_review_item($1::jsonb,$2::date,$2::date,$3::timestamptz) r',
      [JSON.stringify(mismatch(c, 'expense', { amount: { sheet: 1, app: null } }, { sourceKey, confirmedAt: c.at(9) })), c.d, c.at(9)])).r.key, sourceKey);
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
  assert.deepEqual(statuses(await publish(db, run(c, 60, [mismatch(c, 'expense', { amount: { sheet: 350000, app: null } })]))), ['created']);
  const good = matched(c, 'expense', core(c, 350000), TX.expense), money = mismatch(c, 'income', { amount: { sheet: 1000, app: null } });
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
  // An automatic posting that failed or stayed unanswered: also from an incomplete run, one case with the difference itself.
  const posting = (state, minutes, extra = {}) => mismatch(c, 'card', { posting: { app: state }, ...extra }, { attemptedAt: c.at(minutes + 1), sourceKey: key('card-deposit') });
  assert.deepEqual(statuses(await publish(db, run(c, 40, [posting('unknown', 40)], { steps: { postCheck: undefined } }))), ['created']);
  assert.match((await events(db)).at(-1).body_ko, /카드 입금·정산 제출 결과 미확정\n자동 기표: 결과 미확정$/);
  assert.deepEqual(statuses(await publish(db, run(c, 38, [posting('failed', 38, { amount: { sheet: 350000, app: null } })]))), ['observed']);
  assert.match((await events(db)).at(-1).body_ko, /카드 입금·정산 자동 기표 실패 · 미반영\n시트 350,000₫ \/ APP 미확인$/);
  assert.deepEqual(statuses(await publish(db, run(c, 37, [matched(c, 'card', core(c, 350000), TX.card, { sourceKey: key('card-deposit') })]))), ['unproven']);
  assert.deepEqual(statuses(await publish(db, run(c, 36, [matched(c, 'card', core(c, 350000, { posting: { app: 'done' } }), TX.card, { sourceKey: key('card-deposit') })]))), ['resolved']);
});

scenario('account balances: only the unexplained part, one case per account; a zero balance never closes a transaction', {}, async (db, c) => {
  const account = (minutes, list, items = []) => run(c, minutes, items, { areas: [...AREAS, 'account'], accounts: list });
  const cash = (sheet, app, explained, extra = {}) => ({ code: 'store_cash', sheet, app, explained, ...extra });
  const repair = mismatch(c, 'expense', { amount: { sheet: 2200000, app: null } });
  // Fully explained by the listed transaction: no second notification.
  assert.deepEqual(statuses(await publish(db, account(50, [cash(69690866, 71890866, -2200000)], [repair]))), ['created']);
  assert.equal((await publish(db, account(49, [cash(1, 2, -1)]))).reason, 'accounts_explained');
  assert.equal((await publish(db, account(49, []))).reason, 'accounts');
  assert.deepEqual(statuses(await publish(db, account(48, [cash(1000, 200, 0)]))), ['held'], 'unknown since when');
  const residual = await publish(db, account(47, [cash(1000, 200, 0, { balancedThrough: c.prev })]));
  assert.deepEqual(residual.results, [{ key: 'account:store_cash', status: 'created' }]);
  const event = (await events(db)).at(-1);
  assert.match(event.body_ko, /^\S+ · .+ · 차액 원인 미확인\n시트 1,000₫ \/ APP 200₫ · 미확인 차액 \+800₫$/);
  assert.equal(event.body_vi, `${c.d} · Tiền mặt · Chưa rõ nguyên nhân lệch\nSheet 1,000₫ / APP 200₫ · Lệch chưa rõ +800₫`);
  assert.deepEqual(statuses(await publish(db, account(46, [cash(1000, 300, 0)]))), ['observed']);
  assert.deepEqual(statuses(await publish(db, account(45, [cash(1000, 1000, 0)]))), ['resolved']);
  assert.deepEqual((await events(db)).map(e => e.status), ['open', 'resolved']);
});

scenario('never retroactive: OFF, switched ON later, before the start; a proven later change and a recurrence are new', { enabled: false }, async (db, c) => {
  const unposted = { amount: { sheet: 350000, app: null } }, item = (name, extra) => mismatch(c, 'expense', unposted, { sourceKey: key(name), ...extra });
  assert.deepEqual(statuses(await publish(db, run(c, 60, [item('known-while-off')]))), ['disabled']);
  await policy(db); // ON now, after the business day
  assert.deepEqual(statuses(await publish(db, run(c, 55, [item('known-while-off'), item('first-seen-late')]))), ['disabled', 'disabled']);
  assert.deepEqual(await events(db), []);
  await db.exec(agePolicySql(REVIEW, '50 minutes'));
  // Change claims: the record's own creation time; a sheet change only after a complete run had covered that day.
  assert.deepEqual(statuses(await publish(db, run(c, 45, [mismatch(c, 'expense', { amount: { sheet: 1, app: 350000 } }, { ...tx(TX.expense), sourceKey: key('old-entry'), change: { kind: 'ledger_transaction', id: TX.expense } })]))), ['held']);
  const change = minutes => ({ change: { kind: 'sheet', changedAt: c.at(minutes), ref: 'sheet2026:rev-91' } });
  assert.deepEqual(statuses(await publish(db, run(c, 44, [item('sheet-edit', change(46))]))), ['held'], 'no complete run before the change');
  assert.equal((await one(db, "select count(*)::int n from notification_private.ledger_sheet_review_cases where source_key like '%sheet-edit'")).n, 0);
  assert.deepEqual(statuses(await publish(db, run(c, 40, [item('sheet-edit', change(42))]))), ['created']);
  await db.exec(`set session_replication_role = replica; update ledger_transactions set created_at = now() - interval '41 minutes' where id = ${TX.expense}; set session_replication_role = origin;`);
  assert.deepEqual(statuses(await publish(db, run(c, 39, [mismatch(c, 'expense', { amount: { sheet: 1, app: 350000 } }, { ...tx(TX.expense), sourceKey: key('old-entry'), change: { kind: 'ledger_transaction', id: TX.expense } })]))), ['created']);
  // The silent baseline ends silently; the next difference is a recurrence.
  assert.deepEqual(statuses(await publish(db, run(c, 38, [matched(c, 'expense', core(c, 350000), TX.expense, { sourceKey: key('known-while-off') })]))), ['resolved']);
  assert.equal((await events(db)).length, 2);
  assert.deepEqual(statuses(await publish(db, run(c, 37, [item('known-while-off')]))), ['created']);
  // A posting attempt after the start is new work of its own; one before it is not.
  const failed = (name, minutes) => mismatch(c, 'expense', { posting: { app: 'failed' } }, { sourceKey: key(name), attemptedAt: c.at(minutes) });
  assert.deepEqual(statuses(await publish(db, run(c, 36, [failed('posted-late', 40), failed('posted-early', 58)]))), ['created', 'disabled']);
  await db.exec(`${agePolicySql(REVIEW, '20 days')} update notification_private.work_runtime set sheet_review_from = now();`);
  assert.deepEqual(statuses(await publish(db, run(c, 20, [item('before-start')]))), ['disabled']);
});

scenario('the same problem already notified elsewhere is not sent twice; another cause stays separate', {}, async (db, c) => {
  const purchase = (compared, extra) => mismatch(c, 'purchase', compared, { relation: { kind: 'inventory_log', id: 720 }, ...extra });
  const amount = { amount: { sheet: 2500000, app: 200000 } }, account = { account: { sheet: 'store_cash', app: 'baba_corporate_bank' } };
  await db.exec('update inventory_logs set change_quantity = 0 where id = 720'); // internal review state
  assert.equal((await call(db, 'notification_work_sync_v1', REVIEW, 720)).results[0].status, 'created');
  const internal = (await events(db))[0];
  assert.deepEqual([internal.title_ko, internal.body_ko.split('\n')[0]], ['입고 장부 검토 필요', 'QA 맥주 · 2026-12-22 · 입고 원본 불일치'], 'stored text of the internal check is kept');
  assert.deepEqual(statuses(await publish(db, run(c, 50, [purchase(amount), purchase(account, { sourceKey: key('other-cause') }), purchase({ ...amount, ...account }, { sourceKey: key('both') })]))), ['covered', 'created', 'created']);
  await call(db, 'notification_work_sync_v1', REVIEW, 720);
  assert.equal((await events(db)).filter(e => e.status === 'open').length, 3, 'the internal check never touches the others');
  await db.exec("update inventory_logs set reason = 'adjust' where id = 720");
  assert.equal((await call(db, 'notification_work_sync_v1', REVIEW, 720)).results[0].status, 'resolved');
  await db.exec("update inventory_logs set reason = 'purchase', change_quantity = 10 where id = 720");
  assert.deepEqual(statuses(await publish(db, run(c, 45, [purchase(amount)]))), ['created'], 'still different after the internal one ended');
  // Booking failure and supplier payment notifications of this very purchase.
  const covered = async compared => (await one(db, 'select notification_private.ledger_sheet_review_covered(720,$1::jsonb) r', [JSON.stringify(compared)])).r;
  const unpaid = { paymentStatus: { sheet: 'paid', app: 'unpaid' } }, unposted = { amount: { sheet: 1, app: null } };
  assert.deepEqual([await covered(unposted), await covered(unpaid)], [false, false]);
  const { id } = await one(db, `insert into notification_private.notifications(type_code,domain,severity,dedupe_key,title_ko,title_vi,subject_type,subject_id,policy_revision)
    values ('partner.supplier_payment_unconfirmed','partner','normal','work:77:1','x','x','supplier','77',1),('ledger.inventory_projection_failed','ledger','warning','qa-failure','x','x','inventory_purchase','720',1) returning id`);
  await db.query(`insert into notification_private.work_subjects(type_code,subject_id,generation,active,occurred_at,state,policy_revision,notification_id) values ('partner.supplier_payment_unconfirmed',77,1,true,now(),'created',1,$1)`, [id]);
  await db.exec('insert into notification_private.supplier_payment_items(inventory_log_id,party_id,generation,fact_at,decided_at) values (720,77,1,now(),now())');
  assert.deepEqual([await covered(unposted), await covered(unpaid), await covered({ ...unpaid, ...account })], [true, true, false]);
});

scenario('no application role can publish or read; push follows policy, round and one hour; OFF creates nothing', { push: true }, async (db, c) => {
  const objects = await rows(db, `select p.oid::regprocedure::text f from pg_proc p join pg_namespace n on n.oid=p.pronamespace where p.proname like 'ledger_sheet_review%'`);
  assert.equal(objects.length, 11);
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
  const item = name => mismatch(c, 'expense', { amount: { sheet: 350000, app: null } }, { sourceKey: key(name) });
  assert.deepEqual(statuses(await publish(db, run(c, 90, [item('late-publish')]))), ['created']);
  assert.equal(await queued(), 0, 'published over an hour after the run: in-app only');
  assert.deepEqual(statuses(await publish(db, run(c, 30, [item('in-time')]))), ['created']);
  assert.deepEqual(statuses(await publish(db, run(c, 25, [item('in-time')]))), ['observed']);
  assert.equal(await queued(), 1, 'no second push for the same case');
  const [claim] = (await call(db, 'notification_push_claim_v1', null, 10, 90)).items;
  const ready = () => call(db, 'notification_push_device_preference_ready_v1', claim.deliveryId, claim.claimToken);
  assert.equal((await ready()).send, true);
  assert.deepEqual(statuses(await publish(db, run(c, 20, [matched(c, 'expense', core(c, 350000), TX.expense, { sourceKey: key('in-time') })]))), ['resolved']);
  assert.equal((await ready()).send, false, 'resolved between claim and send');
  await policy(db, { enabled: false });
  assert.deepEqual(statuses(await publish(db, run(c, 10, [item('while-off')]))), ['disabled']);
  assert.equal(await queued(), 1);
  assert.equal((await events(db)).length, 2);
});

scenario('a failure in the middle of a run leaves nothing behind; the same run can be sent again', {}, async (db, c) => {
  const definition = (await one(db, "select pg_get_functiondef('public.notification_upsert_v2(text,text,jsonb,timestamptz)'::regprocedure) d")).d;
  const both = run(c, 30, [mismatch(c, 'expense', { amount: { sheet: 1000, app: null } }), mismatch(c, 'income', { amount: { sheet: 2000, app: null } })]);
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
  assert.deepEqual(statuses(await publish(db, shift(example, 30))), ['created']);
  const [event] = await events(db);
  assert.equal(event.body_ko, `${c.d} · 일반 운영경비 미반영\n시트 2,200,000₫ / APP 미확인`);
  const next = shift(example, 20);
  next.runId += '-next'; next.accounts = [{ code: 'store_cash', sheet: 69690866, app: 69690866, explained: 0 }];
  next.items = [{ ...next.items[0], ...shift(resolution, 20), relation: { kind: 'ledger_transaction', id: TX.expense } }];
  assert.deepEqual(statuses(await publish(db, next)), ['resolved']);
});
