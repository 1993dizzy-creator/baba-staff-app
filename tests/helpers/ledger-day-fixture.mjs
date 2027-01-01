// UI-REFINE-01-A: the production notification chain up to the keeping confirmation (20261230110000) with the
// ledger review patches, before or after 20270101162014. Synthetic rows only; isolated PGlite or a throwaway local PostgreSQL.
import { readFileSync } from 'node:fs';
import { setClock } from './daily-work-fixture.mjs';
import { keepingCheckFixture } from './keeping-check-fixture.mjs';
import { LEDGER, call, one, rows } from './manual-check-fixture.mjs';
import { SHEET_REVIEW_SHARE_MIGRATION, agePolicySql } from './work-notification-fixture.mjs';

export const LEDGER_DAY_MIGRATION = readFileSync('supabase/migrations/20270101162014_ledger_review_day_evidence.sql', 'utf8').replaceAll('\r', '');
const AREAS = ['purchase', 'expense', 'income', 'sales', 'card', 'payroll', 'transfer', 'recurring'];

export async function ledgerDayFixture({ Database, migrate = true } = {}) {
  const { db } = await keepingCheckFixture({ Database });
  await setClock(db, null);
  await db.exec(SHEET_REVIEW_SHARE_MIGRATION);
  await db.exec(agePolicySql(LEDGER, '20 days') + "update notification_private.work_runtime set sheet_review_from = now() - interval '20 days'");
  const apply = () => db.exec(LEDGER_DAY_MIGRATION);
  if (migrate) await apply();
  const { d, prev, now } = await one(db, `select ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '29 hours')::date::text d,
    ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '53 hours')::date::text prev, now() now`);
  const at = minutes => new Date(new Date(now).getTime() - minutes * 60_000).toISOString();
  let sequence = 0;
  /** A sheet line without an APP entry. */
  const missing = (name, account, amount, extra = {}) => ({ sourceKey: `sheet2026:tab20261201:${name}`, fingerprint: 'a'.repeat(32), area: 'expense', businessDate: d, status: 'mismatch',
    compared: { amount: { sheet: amount, app: null } }, sheetAccount: account, ...extra });
  const run = (minutes, items, { steps = {}, day = d, areas = AREAS, ...extra } = {}) => ({ runId: `gpt-0600-${String(++sequence).padStart(4, '0')}`, businessDateFrom: day, businessDateTo: day, finishedAt: at(minutes),
    areas: extra.accounts ? [...areas, 'account'] : areas,
    steps: { ...Object.fromEntries(['sheet', 'app', 'pos', 'postCheck'].map(s => [s, { status: 'ok', checkedAt: at(minutes), ref: `evidence:${s}`, count: 5 }])), ...steps },
    items: items.map(i => ({ confirmedAt: at(minutes), ...i })), ...extra });
  const publish = async value => (await one(db, 'select notification_private.ledger_sheet_review_publish($1::jsonb) r', [JSON.stringify(value)])).r;
  const page = (actor, filter = 'open', before = null, limit = 30) => call(db, 'notification_list_v1', actor, filter, before, limit);
  const badge = async actor => (await call(db, 'notification_unread_count_v1', actor)).openCount;
  const check = (actor, target) => call(db, 'notification_manual_check_v1', actor, target.id, target.typeCode, target.checkVersion);
  /** The balance of the real ledger up to d. */
  const balance = async code => Number((await one(db, `select coalesce(sum(m.amount),0) n from ledger_movements m join ledger_transactions t on t.id=m.transaction_id join ledger_fund_accounts f on f.id=m.fund_account_id
    where f.code=$1 and t.status='confirmed' and t.business_date<=$2`, [code, d])).n);
  return { db, d, prev, at, apply, missing, run, publish, page, badge, check, balance, rows: (...a) => rows(db, ...a), one: (...a) => one(db, ...a) };
}
