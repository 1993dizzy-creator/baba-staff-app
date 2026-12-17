import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { database, call, balance, autoDeposit, legacyDeposit } from './helpers/card-fee-fixture.mjs';

const read = name => readFileSync(`supabase/migrations/${name}.sql`, 'utf8');
const migration = '20261217132213_ledger_manual_card_sales_and_fifo_replay';
const verification = (db, id, evidence, verified = true, actor = 1) =>
  call(db, 'ledger_verify_manual_card_sale_v1', [id, evidence, verified, 'Merchant batch reviewed', actor]);
const replay = (db, token = null, amount = 42893058, date = '2026-12-07') =>
  call(db, 'ledger_replay_card_deposit_fifo_v1', [`${date}T12:00:00+07:00`, amount, 'Statement deposit', 'Missing bank deposit', token, 1]);
const rows = async (db, sql, args) => (await db.query(sql, args)).rows;
const pair = lines => lines.map(line => [Number(line.transactionId), Number(line.allocatedAmount)]);
const closedMonth = async (db, month) =>
  db.query("insert into ledger_month_closures(month,summary_snapshot) values($1,'{}')", [month]);

async function installBaseline(db) {
  await db.exec(read('20261001193526_auto_finalize_closed_month_card_fees'));
  await db.exec(`alter table ledger_month_closures add constraint ledger_month_closures_status_check check(status='closed');
    alter table ledger_month_closures add column closed_at timestamptz default now(),add column closed_by bigint default 1,
    add column preflight_snapshot jsonb default '{}',add column summary_snapshot jsonb default '{}',
    add column snapshot_hash text default repeat('0',64),add column warning_snapshot jsonb default '[]';
    alter table ledger_transactions add column display_snapshot jsonb default '{}';
    alter table pos_sales_receipts add column ref_id text;
    create schema ledger_revenue_private;
    insert into ledger_categories(id,kind,name) values(20,'income','영업수입');`);
  await db.exec(read('20261029100000_manual_transaction_update_cancel'));
  await db.exec(read('20261107084849_card_fee_provisional_guard'));
  await db.exec(read('20261108100000_card_fee_actual_deposit_settlement'));
  await db.exec(read('20261002062405_fix_preflight_inactive_recurring_plans'));
  const revenue = read('20261202125159_ledger_revenue_reclassification');
  await db.exec(revenue.slice(revenue.indexOf('create function ledger_revenue_private.normalized_evidence'),
    revenue.indexOf('create function ledger_revenue_private.closed_month')));
}

async function sale(db, id, date, amount, source = 'pos_sales_daily_payment', account = 'card_clearing', category = 20) {
  await db.query(`insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,recognition_month,
    amount,category_id,status,source_type,source_key,created_by,confirmed_by,source_fingerprint,source_synced_at)
    values($1,gen_random_uuid(),case when $4='manual' then 'income' else 'sales' end,$2::date,$2,
      date_trunc('month',$2::date)::date,$3,$5,'confirmed',$4,
      case when $4='manual' then null else 'pos:'||$2::date::text||':card' end,1,1,
      case when $4<>'manual' then md5($2::text) end,case when $4<>'manual' then now() end)`, [id,date,amount,source,category]);
  await db.query(`insert into ledger_movements(transaction_id,fund_account_id,amount)
    select $1,id,$2 from ledger_fund_accounts where code=$3`, [id,amount,account]);
}

async function financialState(db) {
  return (await rows(db, `select
    (select jsonb_agg(to_jsonb(t) order by id) from ledger_transactions t) transactions,
    (select jsonb_agg(to_jsonb(t) order by id) from ledger_movements t) movements,
    (select jsonb_agg(to_jsonb(t) order by id) from ledger_card_reconciliations t) reconciliations,
    (select jsonb_agg(to_jsonb(t) order by id) from ledger_card_reconciliation_lines t) lines,
    (select jsonb_agg(to_jsonb(t) order by id) from ledger_card_fee_closures t) fees,
    (select jsonb_agg(to_jsonb(t) order by id) from ledger_card_fee_allocation_lines t) fee_lines,
    (select jsonb_agg(to_jsonb(t) order by id) from ledger_month_closures t) months,
    (select jsonb_agg(to_jsonb(t) order by id) from ledger_audit_logs t) audits`))[0];
}
const cancel = (db, id) => call(db, 'ledger_cancel_card_reconciliation_v1', [id, 'Bank reference correction', 1]);

test('December FIFO preserves vouchers and protected October/November accounting', async () => {
  const db = await database();
  try {
    await installBaseline(db);
    await sale(db, 4020, '2026-10-06', 6000000);
    assert.equal((await autoDeposit(db, 300888, '2026-10-20')).status, 'created');
    await db.exec(`insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,recognition_month,
      amount,category_id,status,source_type,source_key,created_by,confirmed_by)
      values(4119,gen_random_uuid(),'expense','2026-10-30','2026-10-30','2026-10-01',5699112,
      (select id from ledger_categories where kind='expense' and name='카드 정산 차액'),
      'confirmed','manual','card-fee-estimate:2026-10:full',1,1);
      insert into ledger_movements(transaction_id,fund_account_id,amount)
      select 4119,id,-5699112 from ledger_fund_accounts where code='card_clearing';`);
    await closedMonth(db, '2026-10-01');

    await sale(db, 5109, '2026-11-05', 1000000);
    assert.equal((await autoDeposit(db, 950000, '2026-11-27')).status, 'created');
    assert.equal((await call(db, 'ledger_confirm_card_fee_month_v1', ['2026-11-01','November fee',1])).status, 'confirmed');
    await closedMonth(db, '2026-11-01');

    for (const [id,date,amount,source] of [
      [5655,'2026-12-02',15238458], [5691,'2026-12-03',2073800],
      [6167,'2026-12-04',14681200,'manual'], [5721,'2026-12-05',7097600], [5743,'2026-12-06',7000000],
      [6168,'2026-12-14',11550000,'manual'], [6020,'2026-12-15',5000000], [6037,'2026-12-16',9168200],
    ]) await sale(db,id,date,amount,source);
    await db.exec("select setval(pg_get_serial_sequence('ledger_card_reconciliations','id'),99)");
    for (const [day,amount] of [[8,500000],[9,700000],[10,600000],[12,900000],[14,6000000],[15,4300000],[16,4597345]]) {
      assert.equal((await autoDeposit(db, amount, `2026-12-${String(day).padStart(2,'0')}`)).status, 'created');
    }
    const preInstall = await financialState(db);
    await db.exec(read(migration));
    assert.deepEqual(await financialState(db), preInstall, 'migration never changes accounting rows');
    assert.equal((await verification(db,6167,'terminal batch A')).status, 'verified');
    assert.equal((await verification(db,6168,'terminal batch B')).status, 'verified');
    const before = await financialState(db);
    const clearing = await balance(db, 'card_clearing');
    const bank = await balance(db, 'baba_corporate_bank');
    assert.equal((await autoDeposit(db,42893058,'2026-12-07')).status, 'card_fifo_preview_required');
    const preview = await replay(db);
    assert.equal(preview.status, 'preview', JSON.stringify(preview));
    assert.deepEqual(pair(preview.changes[0].after), [[5655,15238458],[5691,2073800],[6167,14681200],[5721,7097600],[5743,3802000]]);
    assert.deepEqual(preview.changes.slice(1).map(change => change.reconciliationId), [100,101,102,103,104,105,106]);
    assert.deepEqual(await financialState(db), before, 'preview has no effects');
    assert.equal((await replay(db, '0'.repeat(64))).status, 'stale_card_fifo_preview');
    assert.deepEqual(await financialState(db), before);

    // The ordinary writer fails after replacement lines have been staged. The outer call must undo all writes.
    await db.exec(`create function reject_deposit_fixture() returns trigger language plpgsql as $$
      begin
        if new.type='card_settlement_deposit' then raise check_violation using message='fixture failure'; end if;
        return new;
      end $$;
      create trigger reject_deposit_fixture before insert on ledger_transactions for each row execute function reject_deposit_fixture();`);
    assert.equal((await replay(db, preview.previewToken)).status, 'invalid_input');
    assert.deepEqual(await financialState(db), before);
    await db.exec('drop trigger reject_deposit_fixture on ledger_transactions');
    const applied = await replay(db,preview.previewToken);
    assert.equal(applied.status, 'created', JSON.stringify(applied));
    assert.deepEqual(pair(applied.allocations), pair(preview.changes[0].after));
    assert.equal(await balance(db, 'card_clearing'), clearing - 42893058);
    assert.equal(await balance(db, 'baba_corporate_bank'), bank + 42893058);
    const outstanding = await rows(db, `select id::int, (amount-ledger_card_sale_consumed_v1(id))::int outstanding
      from ledger_card_sales_v1 where business_date between '2026-12-01' and '2026-12-16' and amount>ledger_card_sale_consumed_v1(id) order by business_date,id`);
    assert.deepEqual(outstanding, [{ id:6020, outstanding:2150655 }, { id:6037, outstanding:9168200 }]);
    const after = await financialState(db);
    for (const key of ['fees','fee_lines','months']) assert.deepEqual(after[key],before[key]);
    for (const key of ['transactions','movements','reconciliations','audits']) {
      const preexistingIds = new Set(before[key].map(row => row.id));
      assert.deepEqual(after[key].filter(row => preexistingIds.has(row.id)), before[key]);
    }
    for (const change of preview.changes.slice(1)) {
      const audit = after.audits.find(row => row.action === 'card_fifo_reallocated' && row.entity_id === change.reconciliationId);
      assert.deepEqual(audit.before_snapshot.lines, before.lines.filter(line => line.reconciliation_id === change.reconciliationId));
    }
    assert.equal((await replay(db,preview.previewToken)).status, 'already_applied');
    assert.equal((await autoDeposit(db,42893058,'2026-12-07')).status, 'duplicate_card_deposit');
    assert.equal((await cancel(db, applied.reconciliationId)).status, 'card_fifo_later_deposits');
    assert.equal((await verification(db, 6167, null, false)).status, 'card_sale_allocated');
    assert.deepEqual(await financialState(db),after);
  } finally { await db.close(); }
});

test('eligibility, source duplicates, ordinary FIFO, cancellation, corrections and month protection', async () => {
  const db = await database();
  try {
    await installBaseline(db);
    await db.exec(read(migration));
    await sale(db,6167,'2026-12-04',10000,'manual');
    await sale(db,6168,'2026-12-14',12000,'manual');
    await sale(db,6169,'2026-12-04',9000,'manual','baba_corporate_bank');
    await sale(db,6170,'2026-12-04',10000,'manual','card_clearing', (await rows(db,"select id from ledger_categories where kind='income' and id<>20 limit 1"))[0].id);
    await sale(db,6171,'2026-12-03',7000);
    await sale(db,6172,'2026-12-03',3000,'manual');
    await sale(db,6173,'2026-12-14',6500,'manual');
    await db.exec(`update ledger_transactions set source_snapshot='{"payments":[{"paymentAmount":3000}]}' where id=6171`);
    assert.equal((await verification(db, 6167, 'terminal 1', true, 2)).status, 'forbidden');
    assert.equal((await verification(db, 6169, 'terminal 2')).status, 'invalid_card_movement');
    assert.equal((await verification(db, 6170, 'terminal 3')).status, 'ineligible_manual_card_sale');
    assert.equal((await verification(db, 6171, 'terminal 4')).status, 'ineligible_manual_card_sale');
    assert.equal((await verification(db, 6172, 'terminal 6')).status, 'possible_pos_duplicate');
    assert.equal((await verification(db, 6167, 'POS#100')).status, 'possible_pos_duplicate');
    assert.equal((await verification(db, 6167, 'Terminal 1')).status, 'verified');
    assert.equal((await verification(db, 6167, ' terminal  1 ')).status, 'already_verified');
    assert.equal((await verification(db, 6168, 'terminal 1')).status, 'duplicate_card_evidence');
    assert.equal((await verification(db, 6168, 'terminal 5')).status, 'verified');
    assert.equal((await verification(db, 6173, 'terminal 7')).status, 'verified');
    assert.equal((await verification(db, 6173, null, false)).status, 'withdrawn');
    const unused = (await rows(db,'select updated_at from ledger_transactions where id=6173'))[0];
    assert.equal((await call(db,'ledger_cancel_manual_transaction_v1',[6173,unused.updated_at,'record corrected',1])).status, 'cancelled');
    assert.equal((await verification(db, 6173, 'terminal 7')).status, 'ineligible_manual_card_sale');
    assert.equal((await autoDeposit(db, 18000, '2026-12-05')).status, 'insufficient_unsettled_card_sales');
    const result = await autoDeposit(db, 9000, '2026-12-05');
    assert.deepEqual(pair(result.allocations), [[6171,7000],[6167,2000]]);
    assert.equal((await autoDeposit(db, 9000, '2026-12-05')).status, 'duplicate_card_deposit');
    const tx = (await rows(db,'select updated_at from ledger_transactions where id=6167'))[0];
    assert.equal((await call(db,'ledger_cancel_manual_transaction_v1',[6167,tx.updated_at,'cancel',1])).status, 'linked_transaction');
    await assert.rejects(db.exec('update ledger_transactions set amount=9000 where id=6167'), /MANUAL_CARD_SALE_VERIFIED/);
    await assert.rejects(db.exec('update ledger_movements set amount=9000 where transaction_id=6167'), /MANUAL_CARD_SALE_VERIFIED/);
    await assert.rejects(db.exec(`insert into ledger_transactions(operation_id,type,occurred_at,business_date,amount,status,
      source_type,correction_of_id,created_by,confirmed_by) values(gen_random_uuid(),'correction',now(),'2026-12-16',1000,
      'confirmed','manual',6167,1,1)`), /MANUAL_CARD_SALE_VERIFIED/);
    assert.equal((await cancel(db,result.reconciliationId)).status, 'cancelled');
    assert.equal((await verification(db,6167,null,false)).status, 'withdrawn');
    assert.equal((await autoDeposit(db, 7001, '2026-12-05')).status, 'insufficient_unsettled_card_sales');

    const old = await legacyDeposit(db, 1000, '2026-12-16');
    const rec = Number(old.reconciliationId);
    assert.equal((await call(db,'ledger_match_card_reconciliation_v1',[rec,JSON.stringify([{transactionId:6168,allocatedGrossAmount:500}]),false,1])).status, 'partial');
    assert.equal((await replay(db,null,1000)).status, 'legacy_unallocated_deposits');
    assert.equal((await cancel(db,rec)).status, 'cancelled');
    assert.equal((await autoDeposit(db, 6000, '2026-12-16')).status, 'created');
    await closedMonth(db,'2026-12-01');
    assert.equal((await replay(db,null,1000)).status, 'month_closed');
    assert.equal((await verification(db,6168,null,false)).status, 'protected_card_month');
    const grants = await rows(db,`select has_function_privilege('authenticated','ledger_replay_card_deposit_fifo_v1(timestamptz,numeric,text,text,text,bigint)','EXECUTE') auth,
      has_function_privilege('service_role','ledger_replay_card_deposit_fifo_v1(timestamptz,numeric,text,text,text,bigint)','EXECUTE') service`);
    assert.deepEqual(grants, [{ auth:false, service:true }]);
  } finally { await db.close(); }
});


test('manual-only card month supports explicit fee settlement and protects the paid principal', async () => {
  const db = await database();
  try {
    await installBaseline(db);
    await db.exec(read(migration));
    await sale(db,6180,'2026-09-17',10000,'manual');
    assert.equal((await verification(db,6180,'merchant september')).status, 'verified');
    const receipt = await autoDeposit(db,9500,'2026-10-01');
    assert.deepEqual(pair(receipt.allocations), [[6180,9500]]);
    await closedMonth(db,'2026-09-01');
    const feeArgs = ['2026-09-01',true,500,'Statement checked',1];
    assert.equal((await call(db,'ledger_complete_card_month_v1',feeArgs)).status, 'confirmed');
    assert.equal((await call(db,'ledger_complete_card_month_v1',feeArgs)).status, 'already_confirmed');
    assert.equal((await cancel(db, receipt.reconciliationId)).status,'protected_card_month');
    assert.deepEqual(await rows(db,`select pos_card_transaction_id::int id, allocated_fee_amount::int amount
      from ledger_card_fee_allocation_lines`), [{ id:6180, amount:500 }]);
    assert.equal(await balance(db,'card_clearing'),0);
  } finally { await db.close(); }
});

test('replay checks dated clearing movements even when the current balance is sufficient', async () => {
  const db = await database();
  try {
    await installBaseline(db);
    await sale(db, 5655, '2026-12-02', 20000);
    await db.exec(`with expense as (
      insert into ledger_transactions(operation_id,type,occurred_at,business_date,recognition_month,
        amount,category_id,status,source_type,created_by,confirmed_by)
      values(gen_random_uuid(),'expense','2026-12-07','2026-12-07','2026-12-01',18000,
        (select min(id) from ledger_categories where kind='expense' and name<>'카드 정산 차액'),'confirmed','manual',1,1)
      returning id
    ) insert into ledger_movements(transaction_id,fund_account_id,amount)
      select expense.id,f.id,-18000 from expense cross join ledger_fund_accounts f where f.code='card_clearing';`);
    await sale(db, 6020, '2026-12-15', 50000);
    assert.equal((await autoDeposit(db, 1000, '2026-12-16')).status, 'created');
    await db.exec(read(migration));
    assert.ok(await balance(db,'card_clearing') > 10000);
    assert.equal((await replay(db,null,10000)).status,'insufficient_historical_card_pending');
  } finally { await db.close(); }
});

test('native PostgreSQL serializes competing applies and keeps one bank deposit', {
  skip: !process.env.BABA_CARD_REPLAY_NATIVE_PORT,
}, async () => {
  const { default: pg } = await import('pg');
  const port = Number(process.env.BABA_CARD_REPLAY_NATIVE_PORT);
  const connect = () => new pg.Client({ host:'127.0.0.1', port, user:'postgres', database:'ledger_card_01_isolated' });
  const first = connect();
  const second = connect();
  const monitor = connect();
  try {
    await Promise.all([first.connect(), second.connect(), monitor.connect()]);
    await database({connection: {
      exec: sql => first.query(sql),
      query: (...args) => first.query(...args),
      close: () => first.end(),
    }});
    const db = { exec: sql => first.query(sql), query: (...args) => first.query(...args) };
    await installBaseline(db);
    await db.exec(read(migration));
    await sale(db,5655,'2026-12-02',55000000);
    assert.equal((await autoDeposit(db,10000000,'2026-12-08')).status, 'created');
    const preview = await replay(db);
    assert.equal(preview.status, 'preview');
    await first.query('begin');
    assert.equal((await replay(db,preview.previewToken)).status,'created');
    const competing = replay(second,preview.previewToken);
    try {
      const pid = second.processID;
      let blocked = false;
      for (let i = 0; i < 30 && !blocked; i++) {
        blocked = (await rows(monitor,'select $1 = any(pg_blocking_pids($2)) blocked',[first.processID,pid]))[0].blocked;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(blocked,true,'second session waits on the first transaction');
      await first.query('commit');
      assert.equal((await competing).status, 'already_applied');
      assert.equal((await rows(db,"select count(*)::int n from ledger_card_reconciliations where deposit_date='2026-12-07'"))[0].n,1);
      assert.equal(await balance(db,'baba_corporate_bank'),52893058);
    } finally {
      await first.query('rollback');
      await competing;
    }
  } finally {
    await Promise.allSettled([first.end(),second.end(),monitor.end()]);
  }
});
