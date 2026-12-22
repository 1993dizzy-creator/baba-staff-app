// Real supplier alias writers, inventory receipts and ledger tables (synthetic rows only), with the common
// notification chain up to 20261206102535: the state right before the supplier alias work migration.
import { readFileSync } from "node:fs";
import { billedFixture } from "./inventory-billed-amount-fixture.mjs";
import { currentNotificationMigration } from "./notification-fixture.mjs";

const read = name => readFileSync("supabase/migrations/" + name, "utf8");

export async function supplierAliasFixture(Database) {
  const db=await billedFixture(Database);
  await db.exec(`alter table users add column full_name text,add column position text,add column part text;
    update users set position=role,part=role;
    insert into users(id,role,is_active,app_login_enabled,name,username,position,part) values
      (8,'master',true,true,'QA Master','qa-master','master','floor'),
      (9,'manager',true,true,'QA Manager','qa-manager','manager','floor'),
      (10,'owner',false,true,'QA Disabled','qa-disabled','owner','office'),
      (11,'master',true,false,'QA No login','qa-closed','master','office'),
      (12,'leader',true,true,'QA Leader','qa-leader','leader','floor');
    create table attendance_records(id bigint primary key,user_id bigint,work_date date,status text,
      approval_status text,approved_by text,approved_at timestamptz,note text,created_at timestamptz,updated_at timestamptz);
    create function public.attendance_admin_cancel_record_v1(text,bigint,date,bigint,text)
      returns jsonb language sql as $$ select '{"status":"ok"}'::jsonb $$;
    drop table business_partner_supplier_aliases;
    alter table business_partners add column settlement_mode text,add column settlement_rule text,
      add column settlement_days integer[],add column partner_subtype_id bigint,add column phone text,
      add column contact_name text,add column memo text;
    create table business_partner_audit_logs(business_partner_id bigint,actor_user_id bigint,action text,after_snapshot jsonb);
    create function business_partner_subtype_is_eligible_v1(bigint,text,bigint default null)
      returns boolean language sql as $$select true$$;`);
  const original=read("202608220002_add_inventory_supplier_candidates.sql");
  await db.exec(original.slice(0,original.indexOf("alter table public.inventory")));
  await db.exec(original.slice(original.indexOf("create index inventory_supplier_partner_id_idx"),original.indexOf("create function public.business_partner_resolve_inventory_supplier_v1")));
  await db.exec(read("202608230002_add_supplier_alias_candidate_archive.sql"));
  await db.exec(read("202608220003_fix_supplier_alias_ignore_behavior.sql"));
  const review=read("20261103095812_support_partner_settlement_schedule.sql");
  const start=review.indexOf("create function public.business_partner_review_supplier_alias_v4(");
  await db.exec(review.slice(start));
  await db.exec(currentNotificationMigration);
  const pos=read("20261204153851_pos_inventory_work_status.sql");
  await db.exec("begin;\n"+pos.slice(pos.indexOf("-- Scope is captured")));
  await db.exec(read("20261204180000_attendance_leave_work_notifications.sql"));
  await db.exec(read("20261206102535_ledger_inventory_projection_work_notifications.sql"));
  return db;
}
