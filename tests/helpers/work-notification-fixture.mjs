// BABA-NOTIFICATION-09-EXPANSION test chain, shared by the PGlite suite and the native PostgreSQL
// contention suite: 01-A + 01-B + 04A, the supplier partner domain, the POS 02B notification functions,
// device preferences, 09-STATUS open count, the real early-leave context function, a projection stand-in,
// then the work migration. Synthetic staff and business rows only; no production DB.
import { readFileSync } from 'node:fs';
import { baseSql, currentNotificationMigration, openCountMigration } from './notification-fixture.mjs';

const read = file => readFileSync(new URL('../../supabase/migrations/' + file, import.meta.url), 'utf8');
export const WORK_MIGRATION_FILE = '20261221150929_notification_work_expansion.sql';
export const WORK_MIGRATION = read(WORK_MIGRATION_FILE);
/** 09-EXPANSION-REFINE, on top of the applied chain. */
export const REFINE_MIGRATION_FILE = '20261222083500_notification_partner_push_supplier_payment_groups.sql';
export const REFINE_MIGRATION = read(REFINE_MIGRATION_FILE);
/** 10A, on top of 09-EXPANSION-REFINE: purchase_pending retired, then the ledger comparison source (10B, on hold). */
export const RETIRE_PENDING_MIGRATION = read('20261223110500_retire_inventory_purchase_pending_notification.sql');
export const SHEET_REVIEW_MIGRATION = read('20261223111500_ledger_sheet_review_notifications.sql');
/** 10B-LEDGER-MATCH-FIX-01: a POS line corrected with entries of other types, by its net movement. */
export const SHEET_REVIEW_NET_MIGRATION = read('20261229202246_ledger_sheet_review_net_match.sql');
/** 10B-LEDGER-MATCH-FIX-02: a change of receiving account shared by the POS lines of its two accounts. */
export const SHEET_REVIEW_SHARE_MIGRATION = read('20261230064200_ledger_sheet_review_custody_share.sql');
/** Ledger tables the comparison source verifies against and the ledger test fixture lacks: their real definitions. */
const tableOf = (file, table) => read(file).replaceAll('\r', '').match(new RegExp(`create table public\\.${table} ?\\([\\s\\S]*?\\n\\);`))[0];
export const LEDGER_SOURCE_TABLES = [['202608210006_add_ledger_card_settlements.sql', 'ledger_card_reconciliations'],
  ['202608210007_add_recurring_reserves_bep.sql', 'ledger_recurring_expense_plans'],
  ['20261018105936_add_payable_payment_idempotency_v2.sql', 'ledger_payable_payment_requests']].map(x => tableOf(...x)).join('\n');
export const WORK_TYPES = ['attendance.early_leave_review', 'attendance.missing_checkout', 'ledger.inventory_purchase_pending',
  'ledger.inventory_purchase_review', 'inventory.low_stock', 'sales.pos_unpaid_long', 'partner.supplier_payment_unconfirmed'];

const pos = read('20261204153851_pos_inventory_work_status.sql');
const earlyLeave = read('20261001061230_add_early_leave_admin_selection.sql');
const supplier = read('20261206120638_supplier_alias_work_notifications.sql');

export const workSchema = `
alter table public.users add column work_end_time text;
update public.users set work_end_time = '23:00';
create table public.attendance_records(id bigint generated always as identity primary key, user_id bigint not null,
  work_date date not null, status text not null, check_in_at timestamptz, check_out_at timestamptz,
  updated_at timestamptz default now(), unique(user_id, work_date));
create table public.attendance_record_manual_overrides(id bigint generated always as identity primary key,
  attendance_record_id bigint not null, override_metric text not null, override_action text not null,
  created_at timestamptz default now(), revoked_at timestamptz, decision_threshold_at timestamptz, decision_grace_minutes integer);
create table public.store_setting_versions(id bigint primary key, business_day_cutoff_time time, effective_from_business_date date, state text);
create table public.store_attendance_policies(setting_version_id bigint, early_leave_grace_minutes integer);
create table public.store_business_hours(setting_version_id bigint, weekday smallint, is_closed boolean, close_time time);
create table public.store_business_day_overrides(business_date date, actual_close_time time, state text);
create table public.employee_work_schedule_versions(id bigint, user_id bigint, end_time time, effective_from date, effective_to date);
create table public.inventory(id bigint primary key, item_name text, item_name_vi text, part text, unit text,
  quantity numeric, low_stock_threshold numeric, low_stock_enabled boolean, is_active boolean, note text);
create table public.pos_sales_receipts(id bigint primary key, source text, payment_status integer, is_canceled boolean,
  status_changed_at timestamptz, ref_date timestamptz, business_date date, ref_no text, final_amount numeric, updated_at timestamptz);
create table public.pos_sales_business_day_close_checks(id bigint generated always as identity, business_date date,
  closure_id bigint, detail_snapshot jsonb);
create table public.inventory_logs(id bigint primary key, created_at timestamptz default now(), item_name text, item_name_vi text,
  business_date date, correction_of_inventory_log_id bigint, reason text, source text, change_quantity numeric);
create table public.ledger_candidates(id bigint generated always as identity, source_type text, source_key text,
  status text, created_at timestamptz default now(), updated_at timestamptz default now());
create table public.ledger_inventory_projection_status(inventory_log_id bigint primary key, status text, code text,
  updated_at timestamptz default now());
create table public.ledger_parties(id bigint primary key, name text);
create table public.ledger_transactions(id bigint primary key, status text, source_type text, source_snapshot jsonb, business_date date,
  party_id bigint, correction_of_id bigint);
create table public.business_partner_ledger_parties(business_partner_id bigint primary key, ledger_party_id bigint unique);
create table public.ledger_payables(id bigint primary key, expense_transaction_id bigint, party_id bigint,
  original_amount numeric, status text, created_at timestamptz default now(), updated_at timestamptz default now());
create table public.ledger_payable_allocations(id bigint generated always as identity, payable_id bigint,
  payment_transaction_id bigint, allocated_amount numeric);
create table public.payroll_employee_payments(id bigint generated always as identity primary key, user_id bigint, amount numeric);
-- Stand-in for notification_private.inventory_projection_work (20261206102535, unchanged).
create table public.test_projection(root bigint primary key, state text, focus_date date);
`;

export const projectionStub = `
create function notification_private.inventory_projection_work(p_root bigint)
returns table(state text, focus_id bigint, focus_date date, failure_audit_id bigint)
language plpgsql stable set search_path = pg_catalog, public as $$
begin
  select coalesce(t.state,'unknown'), p_root, t.focus_date, null into state, focus_id, focus_date, failure_audit_id
  from (select 1) one left join public.test_projection t on t.root = p_root;
  return next;
end $$;`;

/** The chain before the work migration, in order (each item one exec / simple query). */
export const workChainBefore = [
  baseSql,
  workSchema,
  currentNotificationMigration,
  // Installed by 20261206120638 (supplier alias): the partner domain and its owner/master ceiling.
  supplier.slice(supplier.indexOf('alter table notification_private.types'), supplier.indexOf('alter table notification_private.policies')),
  'begin;\n' + pos.slice(pos.indexOf('-- Scope is captured')),
  read('20261218101720_notification_push_device_preferences.sql'),
  openCountMigration,
  earlyLeave.slice(earlyLeave.indexOf('create function public.attendance_early_leave_context_v1'),
    earlyLeave.indexOf('create function public.attendance_early_leave_contexts_v1')),
  projectionStub,
];

/**
 * Test clock: the install and the policy ON moment are moved into the past, so business facts written
 * by a test "now" are after both (a real install happens before the work it notifies).
 */
export const agePolicySql = (type, interval = '1 day') => `
  update notification_private.work_runtime set installed_at = least(installed_at, now() - interval '10 days');
  update notification_private.policies set updated_at = now() - interval '${interval}' where type_code = '${type}';`;
