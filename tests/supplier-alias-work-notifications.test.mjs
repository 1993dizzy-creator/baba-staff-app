import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { billedFixture } from "./helpers/inventory-billed-amount-fixture.mjs";
import { nativeInventoryPostgres } from "./helpers/native-postgres-lifecycle.mjs";
import { currentNotificationMigration } from "./helpers/notification-fixture.mjs";

const read = name => readFileSync("supabase/migrations/" + name, "utf8");
const migration = read("20261206120638_supplier_alias_work_notifications.sql");
const type = "partner.supplier_registration_pending";
const rows = async (db, sql, params = []) => (await db.query(sql,params)).rows;
const one = async (db,sql,params) => (await rows(db,sql,params))[0];
const rpc = async (db, fn, ...args) => (await one(db,
  `select public.${fn}(${args.map((_,i)=>"$"+(i+1)).join(",")}) result`,args)).result;

async function fixture(Database) {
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

const resolve = (db,name, actor=1) => rpc(db,"business_partner_resolve_inventory_supplier_v1",name,null,actor);
const review = (db,alias,action,partner=null,actor=2) => rpc(db,"business_partner_review_supplier_alias_v4",
  alias,action,partner,null,null,null,null,null,null,null,null,null,null,null,actor,null);
const aliasId = async (db,name) => Number((await resolve(db,name)).supplierAliasId);
const state = (db,id) => one(db,"select * from notification_private.supplier_alias_work where alias_id=$1",[id]);
const event = (db,id) => one(db,"select * from notification_private.notifications where type_code=$1 and subject_id=$2 order by id desc limit 1",[type,String(id)]);
const candidates = (db,id=null,afterAlias=0,afterEvent=0) =>
  rpc(db,"supplier_alias_notification_candidates_v1",afterAlias,afterEvent,id);
const sync = (db,id,generation,eventId=null) => rpc(db,"supplier_alias_notification_sync_v1",id,generation,eventId);
const recordPurchase = (db,name,log,reason="purchase",partner=null) => db.query(`insert into inventory_logs(
  id,item_id,item_name,unit,change_quantity,new_purchase_price,new_supplier,purchase_supplier_partner_id,business_date,source,reason)
  values($1,1,'QA','can',1,20000,$2,$3,'2026-10-11','quick_save',$4)`,[log,name,partner,reason]);
const policy = async (db,enabled,push=false,rules={groups:[{}],userIds:[]}) => {
  const before=await one(db,"select revision from notification_private.policies where type_code=$1",[type]);
  return rpc(db,"notification_policy_update_v1",2,type,before.revision,
    JSON.stringify({enabled,inAppEnabled:true,pushEnabled:push,rules}));
};
const canon = alias => `supplier-alias:${alias.alias_id}:${alias.generation}`;

test("B2 actual partner writers, receipt evidence, policy continuity and every database Push gate",async () => {
  const db=await fixture();
  try {
    await db.exec(migration);
    // The installed legacy seed is pending without a post-install lifecycle audit.
    const historic=Number((await one(db,"select id from business_partner_supplier_aliases where normalized_name='won mart'")).id);
    assert.equal(await state(db,historic),undefined);
    const initial=await one(db,"select enabled,in_app_enabled,push_enabled from notification_private.policies where type_code=$1",[type]);
    assert.deepEqual(initial,{enabled:false,in_app_enabled:true,push_enabled:false});
    assert.equal((await policy(db,true,true)).status,"invalid_input");
    await assert.rejects(db.query("update notification_private.policies set push_enabled=true where type_code=$1",[type]),{code:"23514"});
    assert.equal((await policy(db,true)).status,"ok");

    const unused=await aliasId(db,"QA Vendor A");
    const first=await state(db,unused);
    assert.equal(first.occurred_at,null);
    assert.deepEqual((await candidates(db,unused)).items,[]);
    await db.exec("begin");
    await recordPurchase(db,"QA Vendor A",501);
    await db.exec("rollback");
    assert.equal((await state(db,unused)).occurred_at,null);
    await recordPurchase(db,"QA Vendor A",502,"stock_check");
    await recordPurchase(db,"QA Vendor A",503,"purchase",10);
    assert.equal((await state(db,unused)).occurred_at,null);
    await recordPurchase(db,"QA Vendor A",504);
    const observed=await state(db,unused);
    assert.equal(observed.generation,first.generation);
    assert.equal(Number(observed.log_id),504);
    assert.equal((await rpc(db,"notification_upsert_v2",type,canon(observed),JSON.stringify({
      subjectId:String(unused),titleKo:"Fake",titleVi:"Fake",
    }),observed.occurred_at)).status,"obsolete");
    await recordPurchase(db,"QA Vendor A",505);
    assert.deepEqual((await state(db,unused)).occurred_at,observed.occurred_at);

    await db.exec(`insert into notification_private.push_subscriptions(
      user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
      values(2,1790000000,repeat('A',43),1,'https://fcm.googleapis.com/fcm/send/synthetic-supplier',
        'B'||repeat('A',86),repeat('C',22),now()+interval '2 days')`);
    // Even a mapping, active device, and a policy temporarily corrupted in this test cannot enqueue B2.
    await db.exec("insert into notification_private.type_push_areas values ('partner.supplier_registration_pending','PARTNER',true)");
    await db.exec("alter table notification_private.policies drop constraint supplier_alias_work_no_push; update notification_private.policies set push_enabled=true where type_code='partner.supplier_registration_pending'");
    const created=await sync(db,unused,observed.generation);
    assert.equal(created.status,"created");
    await db.exec("update notification_private.policies set push_enabled=false where type_code='partner.supplier_registration_pending'; alter table notification_private.policies add constraint supplier_alias_work_no_push check(type_code<>'partner.supplier_registration_pending' or not push_enabled)");
    const sent=await event(db,unused);
    assert.match(sent.href,/^\/admin\/partners\/candidates\/[0-9]+$/);
    assert.equal(sent.domain,"partner");
    assert.equal((await sync(db,unused,observed.generation)).status,"obsolete");
    assert.equal((await rows(db,"select id from notification_private.push_deliveries")).length,0);
    const recips=await rows(db,"select user_id from notification_private.recipients where notification_id=$1 order by user_id",[sent.id]);
    assert.deepEqual(recips.map(x=>Number(x.user_id)),[2,8]);
    assert.deepEqual((await rpc(db,"notification_list_v1",9,"all",null,30)).items,[]);
    assert.equal((await rpc(db,"notification_list_v1",1,"all",null,30)).items.length,0);
    for (const actor of [10,11]) assert.equal((await rpc(db,"notification_list_v1",actor,"all",null,30)).status,"forbidden");
    await db.query(`insert into notification_private.push_deliveries(notification_id,subscription_id,user_id,expires_at,scope_all_generation,scope_area_code,scope_area_generation)
      select $1,id,2,now()+interval '10 minutes',0,'PARTNER',0 from notification_private.push_subscriptions where user_id=2`,[sent.id]);
    assert.deepEqual((await rpc(db,"notification_push_claim_v1",sent.id,10,90)).items,[]);
    assert.equal((await one(db,"select last_error from notification_private.push_deliveries where notification_id=$1",[sent.id])).last_error,"not_allowed");
    assert.equal((await rpc(db,"notification_resolve_v1",sent.id,type,canon(observed),"supplier_alias_no_longer_pending",null)).status,"obsolete");
    await rpc(db,"notification_mark_all_read_v1",2,sent.id);
    assert.equal((await event(db,unused)).status,"open");

    assert.equal((await review(db,unused,"ignore",null,9)).status,"forbidden");
    assert.equal((await review(db,unused,"ignore")).status,"reviewed");
    assert.equal((await review(db,unused,"reopen")).status,"reviewed");
    const reopened=await state(db,unused);
    assert.notEqual(reopened.generation,observed.generation);
    assert.ok(reopened.occurred_at);
    assert.equal(reopened.log_id,null);
    assert.equal((await sync(db,unused,reopened.generation)).status,"busy");
    assert.equal((await candidates(db,unused)).items[0].event_id,Number(sent.id));
    assert.equal((await sync(db,unused,observed.generation,sent.id)).status,"resolved");
    assert.equal((await sync(db,unused,reopened.generation)).status,"created");
    assert.equal((await sync(db,unused,observed.generation,sent.id)).status,"already_resolved");
    const reopenedEvent=await event(db,unused);
    assert.equal(reopenedEvent.status,"open");
    assert.equal((await review(db,unused,"link_existing",10)).status,"reviewed");
    assert.equal((await sync(db,unused,reopened.generation,reopenedEvent.id)).status,"resolved");

    const archived=await aliasId(db,"QA Vendor Archived");
    const old=(await state(db,archived)).generation;
    assert.equal((await rpc(db,"business_partner_archive_supplier_alias_v1",archived,2)).status,"archived");
    assert.equal((await state(db,archived)).active,false);
    assert.equal(await aliasId(db,"QA Vendor Archived"),archived);
    assert.notEqual((await state(db,archived)).generation,old);
    assert.equal((await state(db,archived)).occurred_at,null);
    await db.exec("begin");
    await recordPurchase(db,"QA Vendor Archived",506);
    await db.exec("rollback");
    assert.deepEqual((await candidates(db,archived)).items,[]);
    await recordPurchase(db,"QA Vendor Archived",507);
    assert.equal((await sync(db,archived,(await state(db,archived)).generation)).status,"created");

    assert.equal((await policy(db,false)).status,"ok");
    const blocked=await aliasId(db,"QA Vendor Off");
    await recordPurchase(db,"QA Vendor Off",508);
    assert.equal((await state(db,blocked)).context.eligible,false);
    await policy(db,true);
    await recordPurchase(db,"QA Vendor Off",509);
    assert.equal((await sync(db,blocked,(await state(db,blocked)).generation)).status,"obsolete");
    const late=await aliasId(db,"QA Vendor Late");
    await recordPurchase(db,"QA Vendor Late",510);
    await policy(db,false);
    await policy(db,true);
    assert.equal((await sync(db,late,(await state(db,late)).generation)).status,"disabled");
    assert.equal(await event(db,late),undefined);

    const pending=await aliasId(db,"QA Snapshot Recipients");
    await recordPurchase(db,"QA Snapshot Recipients",511);
    await db.exec("update users set is_active=true where id=10");
    await policy(db,true,false,{groups:[{}],userIds:[10]});
    const saved=await sync(db,pending,(await state(db,pending)).generation);
    assert.equal(saved.status,"created");
    assert.deepEqual((await rows(db,"select user_id from notification_private.recipients where notification_id=$1 order by user_id",[saved.id])).map(x=>Number(x.user_id)),[2,8]);

    const legacy=await aliasId(db,"QA Legacy Reopen");
    assert.equal((await review(db,legacy,"ignore")).status,"reviewed");
    assert.equal((await rpc(db,"business_partner_review_supplier_alias_v1",
      legacy,"reopen",null,null,null,null,null,null,null,null,2)).status,"reviewed");
    assert.equal((await state(db,legacy)).active,false);
    assert.deepEqual((await candidates(db,legacy)).items,[]);

    for (const role of ["anon","authenticated"]) {
      await db.exec("set role "+role);
      try { await assert.rejects(candidates(db),/permission denied/); }
      finally { await db.exec("reset role"); }
    }
  } finally { await db.close(); }
});

test("native B2 concurrent resolver, first-use recovery and rollback use real PostgreSQL sessions",{
  skip: !process.env.QA_POSTGRES_BIN || !process.env.SUPPLIER_WORK_QA_ROOT,
},async context => {
  const cwd=process.cwd();
  let cluster;
  try { process.chdir(process.env.SUPPLIER_WORK_QA_ROOT); cluster=await nativeInventoryPostgres({testContext:context}); }
  finally { process.chdir(cwd); }
  try {
    const db=await fixture(cluster.Database);
    const peer=await cluster.connect(db.name);
    await db.exec("create sequence qa_supplier_inventory_ids start 2000; alter table inventory alter column id set default nextval('qa_supplier_inventory_ids')");
    await db.exec(read("20261030170000_inventory_create_with_receipt.sql"));
    const createReceipt=async name=>rpc(db,"inventory_create_with_receipt_v1",JSON.stringify({
      item_name:name+" item",supplier:name,supplier_partner_id:null,part:"bar",category:"Drinks",unit:"can",quantity:1,purchase_price:20000,code:name,
    }),"purchase","2026-10-11",1);
    await aliasId(db,"QA Before Install");
    const startBefore=performance.now();
    assert.equal((await createReceipt("QA Before Install")).status,"ok");
    const beforeMs=performance.now()-startBefore;
    await db.exec(migration);
    await policy(db,true);
    const real=await aliasId(db,"QA Atomic Create");
    await db.exec("begin");
    assert.equal((await createReceipt("QA Atomic Create")).status,"ok");
    await db.exec("set constraints all immediate");
    assert.ok((await state(db,real)).occurred_at);
    await db.exec("rollback");
    assert.equal((await state(db,real)).occurred_at,null);
    const startAfter=performance.now();
    const created=await createReceipt("QA Atomic Create");
    assert.equal(created.status,"ok");
    const afterMs=performance.now()-startAfter;
    assert.equal(Number((await state(db,real)).log_id),Number(created.inventoryLogId));
    assert.equal((await rpc(db,"business_partner_archive_supplier_alias_v1",real,2)).status,"candidate_in_use");
    assert.equal((await sync(db,real,(await state(db,real)).generation)).status,"created");
    const update=await aliasId(db,"QA Atomic Update");
    const saved=await rpc(db,"inventory_update_with_audit_v1",created.item.id,JSON.stringify(created.item),
      JSON.stringify({quantity:2,supplier:"QA Atomic Update",supplier_partner_id:null}),"2026-10-11",1,"purchase","quick_save","2026-10-11");
    assert.equal(saved.status,"ok");
    assert.equal(Number((await state(db,update)).log_id),Number(saved.inventoryLogId));

    const planSql=migration.split("returns jsonb language sql stable security definer set search_path=pg_catalog,public as $$")[1]
      .split("$$;")[0].replaceAll("p_after_alias","0").replaceAll("p_after_event","0").replaceAll("p_alias","null::bigint");
    const [plan]=await rows(db,"explain (analyze,buffers,format json) "+planSql);
    console.log(JSON.stringify({test:"supplier_work_cost",beforeMs,afterMs,foregroundWriterCalls:[1,1],
      candidatesBytes:Buffer.byteLength(JSON.stringify(await candidates(db))),plan:plan["QUERY PLAN"][0]}));
    await db.exec("begin");
    const first=await aliasId(db,"QA Concurrent Vendor");
    const racing=aliasId(peer,"QA Concurrent Vendor");
    const pid=(await one(db,"select pg_backend_pid() pid")).pid;
    let waiting=false;
    for (let i=0;i<100;i++) {
      if ((await one(db,"select exists(select 1 from pg_stat_activity where $1::int=any(pg_blocking_pids(pid))) waiting",[pid])).waiting) {
        waiting=true; break;
      }
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.equal(waiting,true);
    await db.exec("commit");
    assert.equal(await racing,first);
    const gen=(await state(db,first)).generation;
    await peer.query("begin; select alias_id from notification_private.supplier_alias_work where active for update");
    await recordPurchase(db,"QA Concurrent Vendor",520);
    assert.equal((await state(db,first)).occurred_at,null);
    assert.equal((await one(db,"select count(*) n from notification_private.supplier_alias_use_proof where alias_id=$1",[first])).n,"1");
    await peer.query("commit");
    const resumed=(await candidates(peer,first)).items[0];
    assert.equal(resumed.generation,Number(gen));
    const both=await Promise.all([sync(db,first,gen),sync(peer,first,gen)]);
    assert.equal(both.filter(x=>x.status==="created").length,1);
    assert.equal(Number((await state(db,first)).log_id),520);
    const current=(await event(db,first)).id;

    await db.exec("begin");
    assert.equal((await review(db,first,"ignore")).status,"reviewed");
    assert.equal((await sync(peer,first,gen,current)).status,"busy");
    await db.exec("commit");
    assert.equal((await sync(peer,first,gen,current)).status,"resolved");
    await db.close();
  } finally { assert.equal((await cluster.stop()).status,"stopped"); }
});
