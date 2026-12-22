import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { fixtureSql } from './helpers/ledger-manual-edit-native-fixture.mjs';

const read = file => readFileSync(`supabase/migrations/${file}.sql`, 'utf8');
const manual = read('20261031070537_meal_adjustment_original_business_date');
const posClose = read('20260912105916_add_pos_business_day_closures');
const guard = read('20261222092716_guard_fixed_pos_cash_adjustment');
const date = day => `2026-12-${String(day).padStart(2, '0')}`;
const time = day => `${date(day)}T18:22:49+07:00`;
const key = day => `pos-balance:${date(day)}:1:daily-close`;

async function install(db) {
  await db.query(fixtureSql);
  await db.query(`alter table ledger_transactions alter column amount type numeric(16,3);
    alter table ledger_movements alter column amount type numeric(16,3);
    alter table ledger_fund_accounts add column type text;
    update ledger_fund_accounts set type = case when id = 1 then 'cash' else 'bank' end;
    create table pos_sales_sync_runs(id bigint primary key);`);
  await db.query(posClose.slice(posClose.indexOf('create table public.pos_sales_business_day_closures'),
    posClose.indexOf('create schema pos_sales_close_private')));
  await db.query(`insert into pos_sales_business_day_closures(business_date,revision,close_method,closed_by,source_fingerprint,source_snapshot)
    select day::date,1,'manual',1,repeat('0',64),'{}' from generate_series('2026-12-02'::date,'2026-12-23'::date,'1 day') day;`);
  await db.query(manual.slice(manual.indexOf('create or replace function public.ledger_create_manual_transaction_v1('), manual.lastIndexOf('commit;')));
  await db.query(guard);
}

async function run(db, day, amount, { at = time(day), from = 1, to = null, sourceKey = key(day), actor = 1 } = {}) {
  return (await db.query('select ledger_create_fixed_pos_cash_adjustment_v1($1,$2,$3,$4,$5,$6,$7,$8) as result',
    [at, amount, from, to, 'POS evidence', 'Verified residual', actor, sourceKey])).rows[0].result.status;
}
async function legacy(db, day, amount, sourceKey = `sheet-recon:${date(day)}:pos-cash:${amount}:balance-v1`) {
  return (await db.query(`select ledger_create_manual_transaction_v1('balance_adjustment',$1,null,$2,null,null,1,null,'legacy','original',1,$3) as result`,
    [time(day), amount, sourceKey])).rows[0].result.status;
}

test('fixed POS is capped per daily cash aggregate and includes absolute legacy adjustments', async () => {
  const pglite = new PGlite();
  const db = { query: (sql, args) => args ? pglite.query(sql, args) : pglite.exec(sql).then(results => results.at(-1)) };
  try {
    await install(db);
    assert.equal(await run(db, 2, 1000), 'created');
    assert.equal(await run(db, 2, 1), 'duplicate_source');
    assert.equal(await run(db, 3, 1001), 'pos_cash_daily_limit');
    assert.equal(await run(db, 4, 20, { from: 2 }), 'invalid_pos_cash_adjustment');
    assert.equal(await run(db, 4, 20, { from: 1, to: 1 }), 'invalid_pos_cash_adjustment');
    assert.equal(await run(db, 4, 20.5), 'invalid_pos_cash_adjustment');
    assert.equal(await run(db, 4, 20, { sourceKey: key(4).replace('daily-close', 'other-scope') }), 'invalid_pos_cash_adjustment');
    assert.equal(await run(db, 4, 20, { at: `${date(4)}T02:59:59+07:00` }), 'invalid_pos_cash_adjustment');
    assert.equal(await run(db, 4, 20, { actor: 2 }), 'forbidden');
    assert.equal(await run(db, 24, 20), 'pos_cash_close_missing');
    assert.equal(await legacy(db, 21, 800), 'created');
    const { rows: [original] } = await db.query(`
      select t.amount::text as voucher, m.amount::text as movement
      from ledger_transactions t join ledger_movements m on t.id=m.transaction_id
      where t.source_key='sheet-recon:2026-12-21:pos-cash:800:balance-v1'`);
    assert.deepEqual(original, { voucher: '800.000', movement: '-800.000' });
    assert.equal(await run(db, 21, 201, { from: null, to: 1 }), 'pos_cash_daily_limit');
    assert.equal(await run(db, 21, 200, { from: null, to: 1 }), 'created');
    assert.equal(await run(db, 21, 1), 'duplicate_source');
    for (const [day, keyAmount] of [[6, '800'], [7, '800.001']]) {
      const legacyKey = `sheet-recon:${date(day)}:pos-cash:${keyAmount}:balance-v1`;
      assert.equal(await legacy(db, day, 800, legacyKey), 'created');
      // Give both rows the same fractional value so a movement mismatch cannot mask the key check.
      await db.query(`with changed as (update ledger_transactions set amount=800.001 where source_key=$1 returning id)
        update ledger_movements set amount=-800.001 where transaction_id=(select id from changed)`, [legacyKey]);
      assert.equal(await run(db, day, 199), 'pos_cash_history_unclear');
    }
    assert.equal(await legacy(db, 22, 50, null), 'created', 'unchanged general manual path');
    assert.equal(await run(db, 22, 10), 'pos_cash_history_unclear');
    assert.equal(await legacy(db, 23, 30), 'created');
    await db.query("delete from ledger_audit_logs where entity_id = (select id from ledger_transactions where source_key = 'sheet-recon:2026-12-23:pos-cash:30:balance-v1') and entity_type = 'transaction'");
    assert.equal(await run(db, 23, 10), 'pos_cash_history_unclear');
    const { rows } = await db.query(`
      select sum(abs(m.amount)) as absolute_total, sum(m.amount) as net_total, count(*)::int as movements
      from ledger_transactions t join ledger_movements m on t.id=m.transaction_id
      where t.business_date='2026-12-21' and t.type='balance_adjustment'`);
    assert.deepEqual(rows[0], { absolute_total: '1000.000', net_total: '-600.000', movements: 2 });
    await db.query("insert into ledger_month_closures(month,status) values('2026-12-01','closed')");
    assert.equal(await run(db, 5, 20), 'month_closed');
    const signature = 'public.ledger_create_fixed_pos_cash_adjustment_v1(timestamptz,numeric,bigint,bigint,text,text,bigint,text)';
    for (const [role, permitted] of [['anon', false], ['authenticated', false], ['service_role', true]]) {
      const { rows: [{ allowed }] } = await db.query("select has_function_privilege($1,$2,'EXECUTE') as allowed", [role, signature]);
      assert.equal(allowed, permitted);
    }
  } finally { await pglite.close(); }
});

const nativePort = Number(process.env.BABA_POS_CASH_ISOLATED_PORT);
test('independent PostgreSQL connections serialize competing cash adjustments', { skip: !nativePort }, async () => {
  const options = { host: '127.0.0.1', port: nativePort, user: 'postgres', database: 'postgres' };
  const first = new pg.Client(options), second = new pg.Client(options);
  try {
    await Promise.all([first.connect(), second.connect()]);
    const { rows: [{ path }] } = await first.query("select current_setting('data_directory') as path");
    assert.match(path.replaceAll('\\', '/'), /\/\.local\/baba-dot-01e-f-followup\/pgdata$/i);
    await install(first);
    await first.query('begin');
    assert.equal(await run(first, 10, 600), 'created');
    const competing = run(second, 10, 600, { from: null, to: 1 });
    try {
      let waiting = false;
      for (let attempt = 0; attempt < 40 && !waiting; attempt++) {
        const { rows: [row] } = await first.query("select wait_event from pg_stat_activity where pid=$1", [second.processID]);
        waiting = row?.wait_event === 'advisory';
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(waiting, true, 'second connection waits for the first transaction');
    } finally {
      await first.query('commit');
      assert.equal(await competing, 'duplicate_source');
    }
    const { rows: [totals] } = await first.query(`
      select count(*)::int as vouchers, sum(abs(m.amount))::text as amount
      from ledger_transactions t join ledger_movements m on t.id=m.transaction_id where t.source_key=$1`, [key(10)]);
    assert.deepEqual(totals, { vouchers: 1, amount: '600.000' });
  } finally { await Promise.allSettled([first.end(), second.end()]); }
});
