// BABA-NOTIFICATION-09-EXPANSION-REFINE: the notification migrations in their production order on the real
// supplier alias / inventory / ledger tables: alias work -> device preferences -> open count -> work
// expansion -> refine. Tables only other work types read are minimal stand-ins. Synthetic rows only.
import { readFileSync } from 'node:fs';
import { supplierAliasFixture } from './supplier-alias-fixture.mjs';
import { openCountMigration } from './notification-fixture.mjs';
import { REFINE_MIGRATION, WORK_MIGRATION } from './work-notification-fixture.mjs';

const read = file => readFileSync('supabase/migrations/' + file, 'utf8');
const earlyLeave = read('20261001061230_add_early_leave_admin_selection.sql');

export async function refineFixture({ Database, refine = true } = {}) {
  const db = await supplierAliasFixture(Database);
  await db.exec(read('20261206120638_supplier_alias_work_notifications.sql'));
  await db.exec(read('20261218101720_notification_push_device_preferences.sql'));
  await db.exec(openCountMigration);
  // The ledger fixture predates the payment and prepayment transaction types.
  await db.exec(`
    alter table public.ledger_transactions drop constraint ledger_transactions_type_check;
    alter table public.users add column if not exists work_end_time text;
    alter table public.attendance_records add column if not exists check_in_at timestamptz, add column if not exists check_out_at timestamptz;
    create table public.attendance_record_manual_overrides(id bigint generated always as identity primary key,
      attendance_record_id bigint not null, override_metric text not null, override_action text not null,
      created_at timestamptz default now(), revoked_at timestamptz, decision_threshold_at timestamptz, decision_grace_minutes integer);
    create table public.store_setting_versions(id bigint primary key, business_day_cutoff_time time, effective_from_business_date date, state text);
    create table public.store_attendance_policies(setting_version_id bigint, early_leave_grace_minutes integer);
    create table public.store_business_hours(setting_version_id bigint, weekday smallint, is_closed boolean, close_time time);
    create table public.store_business_day_overrides(business_date date, actual_close_time time, state text);
    create table public.employee_work_schedule_versions(id bigint, user_id bigint, end_time time, effective_from date, effective_to date);
    create table if not exists public.pos_sales_receipts(id bigint primary key);
    alter table public.pos_sales_receipts add column if not exists source text, add column if not exists payment_status integer,
      add column if not exists is_canceled boolean, add column if not exists status_changed_at timestamptz,
      add column if not exists ref_date timestamptz, add column if not exists business_date date,
      add column if not exists ref_no text, add column if not exists final_amount numeric, add column if not exists updated_at timestamptz;`);
  await db.exec(earlyLeave.slice(earlyLeave.indexOf('create function public.attendance_early_leave_context_v1'),
    earlyLeave.indexOf('create function public.attendance_early_leave_contexts_v1')));
  await db.exec(WORK_MIGRATION);
  if (refine) await db.exec(REFINE_MIGRATION);
  return db;
}
