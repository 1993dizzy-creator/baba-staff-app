import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fixedManualKeyMatches, manualEntryMatches } from '../lib/ledger/manual-entry-verification.ts';
import { payablePaymentOccurredAt } from '../lib/common/business-time.ts';
import { database } from './helpers/inventory-ledger-fixture.mjs';

const expense = {
  sourceKey: 'sheet-entry:file-id:tab-id:2026-09-02:receipt-801',
  type: 'expense', occurredAt: '2026-09-02T18:22:49+07:00', businessDate: '2026-09-02',
  amount: 800, recognitionMonth: '2026-09-01', categoryId: 4, businessPartnerId: 10, partyId: 10,
  fromAccountId: 1, toAccountId: null, memo: 'Supplier expense', reason: '',
};

test('fixed manual identities retain source provenance independently of amount and sheet position', () => {
  assert.equal(fixedManualKeyMatches(expense), true);
  assert.equal(fixedManualKeyMatches({ ...expense, amount: 801, sheetRow: 5 }), true);
  assert.equal(fixedManualKeyMatches({ ...expense, businessDate: '2026-09-03' }), false);
  assert.equal(fixedManualKeyMatches({ ...expense, sourceKey: '800' }), false);
  assert.equal(fixedManualKeyMatches({ ...expense, sourceKey: 'faf92192-b41c-4115-9a86-50a0b1dfd46c' }), false);
  const pos = { ...expense, type: 'balance_adjustment', sourceKey: 'pos-balance:2026-09-02:1:daily-close' };
  assert.equal(fixedManualKeyMatches(pos), true);
  assert.equal(fixedManualKeyMatches({ ...pos, fromAccountId: 3 }), false);
  assert.equal(payablePaymentOccurredAt('2026-09-02', '18:22:49'), expense.occurredAt);
  assert.equal(payablePaymentOccurredAt('2026-09-02', ''), '2026-09-02T12:00:00+07:00');
  assert.equal(payablePaymentOccurredAt('2026-02-30', ''), null);
  assert.equal(payablePaymentOccurredAt('2026-09-02', '18:22:60'), null);
});

test('existing RPC retains one voucher, one movement and one audit per fixed manual key and honors both month guards', async () => {
  const db = await database();
  try {
    const sql = readFileSync('supabase/migrations/20261031070537_meal_adjustment_original_business_date.sql', 'utf8');
    await db.exec(sql.slice(sql.indexOf('create or replace function public.ledger_create_manual_transaction_v1('), sql.lastIndexOf('commit;')));
    const run = async entry => (await db.query(
      'select ledger_create_manual_transaction_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) as result',
      [entry.type, entry.occurredAt, entry.recognitionMonth, entry.amount, entry.categoryId, entry.partyId,
        entry.fromAccountId, entry.toAccountId, entry.memo, entry.reason, 2, entry.sourceKey],
    )).rows[0].result;
    const pair = await Promise.all([run(expense), run(expense)]);
    assert.deepEqual(pair.map(result => result.status).sort(), ['created', 'duplicate_source']);
    assert.equal((await run({ ...expense, amount: 200 })).status, 'duplicate_source');
    const { rows: [transaction] } = await db.query(`
      select t.*, t.occurred_at::text, t.business_date::text, t.recognition_month::text,
        (select json_agg(m) from ledger_movements m where m.transaction_id=t.id) as movements
      from ledger_transactions t where source_type='manual' and source_key=$1`, [expense.sourceKey]);
    const { rows: audits } = await db.query("select id,reason,actor_user_id,created_at from ledger_audit_logs where entity_type='transaction' and entity_id=$1 and action='created'", [transaction.id]);
    assert.equal(audits.length, 1);
    const status = { transaction, audit: audits[0], closedMonths: [], hasCorrection: false };
    assert.equal(manualEntryMatches(expense, status), true);
    for (const changed of [
      { occurredAt: '2026-09-02T18:22:00+07:00' }, { amount: 801 }, { fromAccountId: 3 }, { type: 'income' },
      { recognitionMonth: '2026-10-01' }, { categoryId: 8 }, { partyId: 11 }, { memo: 'changed' }, { reason: 'different' },
    ]) assert.equal(manualEntryMatches({ ...expense, ...changed }, status), false);
    assert.equal(manualEntryMatches(expense, { ...status, transaction: null }), false);
    assert.equal(manualEntryMatches(expense, { ...status, transaction: { ...transaction, status: 'cancelled' } }), false);
    assert.equal(manualEntryMatches(expense, { ...status, hasCorrection: true }), false);
    assert.equal(manualEntryMatches(expense, { ...status, audit: null }), false);
    await db.exec("insert into ledger_month_closures(month) values('2026-08-01')");
    await assert.rejects(run({ ...expense, recognitionMonth: '2026-08-01', sourceKey: 'closed-recognition' }), /LEDGER_MONTH_CLOSED/);
    await assert.rejects(run({ ...expense, type: 'balance_adjustment', recognitionMonth: null, categoryId: null, partyId: null,
      occurredAt: '2026-09-01T02:59:59+07:00', reason: 'POS delta', sourceKey: 'pos-balance:2026-08-31:1:daily-close' }),
    /LEDGER_MONTH_CLOSED/);
    assert.equal((await db.query("select count(*)::int as n from ledger_transactions where source_type='manual'")).rows[0].n, 1);
  } finally { await db.close(); }
});
