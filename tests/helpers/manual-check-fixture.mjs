// BABA-NOTIFICATION-10E-UI: the whole notification chain in production order (up to 20261224065500), with two POS sales
// differences and one POS shortage written by the real publisher and writer RPC, before or after the 10E-UI migration.
// Synthetic staff and rows only; isolated PGlite or a throwaway local PostgreSQL, never a production DB.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extraWorkFixture } from './extra-work-notification-fixture.mjs';
import { agePolicySql } from './work-notification-fixture.mjs';

export const MANUAL_CHECK_MIGRATION = readFileSync('supabase/migrations/20261224084452_notification_manual_check.sql', 'utf8').replaceAll('\r', '');
export const LEDGER = 'ledger.inventory_purchase_review', POS = 'inventory.pos_deduction_pending';
export const OWNER = 2, MASTER = 8, MANAGER = 9;
export const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
export const one = async (db, sql, args) => (await rows(db, sql, args))[0];
export async function call(db, fn, ...args) {
  await db.exec('set role service_role');
  try {
    const params = args.map((v, i) => `$${i + 1}${v && typeof v === 'object' ? '::jsonb' : ''}`).join(',');
    return (await db.query(`select public.${fn}(${params}) r`, args.map(v => v && typeof v === 'object' ? JSON.stringify(v) : v))).rows[0].r;
  } finally { await db.exec('reset role'); }
}
const AREAS = ['purchase', 'expense', 'income', 'sales', 'card', 'payroll', 'transfer', 'recurring'];
const TX = { cash: 9201, cho: 9202 };

export async function manualCheckFixture({ Database, migrate = true, policies = true } = {}) {
  const db = await extraWorkFixture({ Database });
  await db.exec(readFileSync('supabase/migrations/20261201170428_notification_pos_shortage_recovery_v1.sql', 'utf8').replaceAll('\r', '').match(/create function notification_private\.policy_enabled_throughout[\s\S]*?\n\$\$;/)[0]);
  await db.exec(readFileSync('supabase/migrations/20261202092131_notification_occurrence_state_v2.sql', 'utf8').split('drop function')[0]);
  await db.exec(`alter table public.pos_sales_receipts add column if not exists table_name text,add column if not exists raw_json jsonb,add column if not exists synced_at timestamptz,add column if not exists created_at timestamptz;
    insert into public.pos_sales_receipts(id,table_name,ref_no,business_date) values (9612,'BAR9','2601008260','2026-12-21'),(9613,null,'2601008261','2026-12-21'),(9614,'  ','2601008262','2026-12-21');
    update public.pos_sales_receipts set raw_json=jsonb_build_object('TableName',table_name),synced_at=now()-interval '3 hours 1 second',created_at=now()-interval '3 hours' where id in (9612,9613,9614);
    alter table ledger_transactions drop constraint ledger_transaction_recognition_policy;
    update public.ledger_fund_accounts set display_name = '개인(Cho)' where code = 'cho_personal_custody';
    update public.ledger_fund_accounts set display_name = '매장 현금' where code = 'store_cash';`);
  const { d, now } = await one(db, "select ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '27 hours')::date::text d, now() now");
  const at = minutes => new Date(new Date(now).getTime() - minutes * 60_000).toISOString();
  await db.exec('set session_replication_role = replica;' + [[TX.cash, 'store_cash', 6182900], [TX.cho, 'cho_personal_custody', 1374400]].map(([id, account, amount]) => `
    insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,amount,economic_effect_sign,status,source_type,source_key,created_by,confirmed_by,recognition_month,category_id,created_at) overriding system value
      values (${id},gen_random_uuid(),'sales',now(),'${d}',${amount},1,'confirmed','pos_sales_daily_payment','qa:${id}',1,1,date_trunc('month','${d}'::date),1,now()-interval '3 days');
    insert into ledger_movements(transaction_id,fund_account_id,amount) select ${id},id,${amount} from ledger_fund_accounts where code='${account}';`).join('') + 'set session_replication_role = origin;');
  if (policies) for (const type of [LEDGER, POS]) {
    const p = await one(db, 'select revision,rules from notification_private.policies where type_code=$1', [type]);
    const rules = type === POS ? { groups: [{ roles: ['owner', 'master', 'manager', 'leader'] }], userIds: [] } : p.rules;
    assert.equal((await call(db, 'notification_policy_update_v1', OWNER, type, p.revision, { enabled: true, inAppEnabled: true, pushEnabled: false, rules })).status, 'ok');
    await db.exec(agePolicySql(type, '20 days'));
  }
  await db.exec("update notification_private.work_runtime set sheet_review_from = now() - interval '20 days'");
  if (migrate) await db.exec(MANUAL_CHECK_MIGRATION);

  let sequence = 0;
  const compared = (account, sheet, app) => ({ amount: { sheet, app }, account: { sheet: account, app: account }, businessDate: { sheet: d, app: d } });
  const item = (name, account, sheet, app, extra = {}) => ({ sourceKey: `pos:${d}:${name}`, fingerprint: 'a'.repeat(32), area: 'sales', businessDate: d,
    status: sheet === app ? 'matched' : 'mismatch', compared: compared(account, sheet, app), relation: { kind: 'ledger_transaction', id: TX[name] }, ...extra });
  const run = (minutes, items, { steps = {}, ...extra } = {}) => ({ runId: `gpt-0600-${String(++sequence).padStart(4, '0')}`, businessDateFrom: d, businessDateTo: d, finishedAt: at(minutes), areas: AREAS,
    steps: { ...Object.fromEntries(['sheet', 'app', 'pos', 'postCheck'].map(s => [s, { status: 'ok', checkedAt: at(minutes), ref: `evidence:${s}`, count: 5 }])), ...steps },
    items: items.map(i => ({ confirmedAt: at(minutes), ...i })), ...extra });
  const publish = async value => (await one(db, 'select notification_private.ledger_sheet_review_publish($1::jsonb) r', [JSON.stringify(value)])).r;
  const shortage = (receiptId, items = [{ table: 'BAR9', itemCount: 1 }, { id: 1, part: 'bar', name: 'Sông Cái Floral Gin', unit: 'Chai', shortage: 0.071 }], body = '') => call(db, 'notification_upsert_v2', POS, `receipt:${receiptId}:stock`, {
    titleKo: '재고 부족으로 POS 영수증 미차감', titleVi: 'Hóa đơn POS chưa trừ kho do thiếu hàng',
    bodyKo: `영업일 2026-12-21 · 영수증 260100${receiptId}${body}\nSông Cái Floral Gin: 필요 0.071 Chai / 현재 0 Chai (부족 0.071 Chai)\n재고를 확인하고 입고 또는 재고차감 확인 화면에서 처리해 주세요.`,
    bodyVi: `Ngày kinh doanh 2026-12-21 · Hóa đơn 260100${receiptId}\nSông Cái Floral Gin: cần 0.071 Chai / tồn 0 Chai (thiếu 0.071 Chai)\nVui lòng kiểm tra tồn kho và xử lý bằng cách nhập hàng hoặc tại màn hình kiểm tra trừ kho.`,
    subjectType: 'pos_receipt', subjectId: String(receiptId), href: `/admin/sales/receipts?receiptId=${receiptId}`, ...(items ? { inventoryTargets: items } : {}) }, null);
  const list = async (actor, filter = 'open', before = null) => (await call(db, 'notification_list_v1', actor, filter, before, 30)).items;
  const badge = async actor => (await call(db, 'notification_unread_count_v1', actor)).openCount;
  const check = (actor, target, version = target.checkVersion, type = target.typeCode) => call(db, 'notification_manual_check_v1', actor, target.id, type, version);
  return { db, d, at, item, run, publish, shortage, list, badge, check };
}
