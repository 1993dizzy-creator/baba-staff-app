import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { billedFixture } from "./helpers/inventory-billed-amount-fixture.mjs";
import { correct, snapshot } from "./helpers/inventory-safe-correction-fixture.mjs";
import { nativeInventoryPostgres } from "./helpers/native-postgres-lifecycle.mjs";
import { currentNotificationMigration } from "./helpers/notification-fixture.mjs";

const read = name => readFileSync("supabase/migrations/" + name, "utf8");
const final = read("20261206102535_ledger_inventory_projection_work_notifications.sql");
const pos = read("20261204153851_pos_inventory_work_status.sql");
const type = "ledger.inventory_projection_failed";
const rows = async (db, sql, args = []) => (await db.query(sql,args)).rows;
const rpc = async (db, name, ...args) =>
  (await rows(db,`select public.${name}(${args.map((_,i)=>"$"+(i+1)).join(",")}) result`,args))[0].result;
const project = (db,id) => rpc(db,"ledger_project_inventory_purchase_log_v1",id,2);
const work = (db) => rpc(db,"ledger_inventory_work_summary_v1","2026-10-01");
const current = (db,id) => rows(db,"select * from notification_private.inventory_projection_occurrences where source_id=$1",[id]).then(r=>r[0]);
const witness = (db,id) => rows(db,"select * from notification_private.inventory_projection_witnesses where source_id=$1",[id]).then(r=>r[0]);
const workState = (db,id) => rows(db,"select * from notification_private.inventory_projection_work($1)",[id]).then(r=>r[0].state);
const sync = (db,r,event = null) => rpc(db,"ledger_inventory_work_sync_v1",r.source_id,r.generation,event);
const candidates = (db,r=0,e=0) => rpc(db,"ledger_inventory_work_candidates_v1",r,e,null);
const events = db => rows(db,"select id,subject_id,status,recipient_count from notification_private.notifications where type_code=$1 order by id",[type]);
const claim = (db,id) => rpc(db,"notification_push_claim_v1",id,10,90);
const ready = (db,item) => rpc(db,"notification_inventory_projection_push_ready_v1",item.deliveryId,item.claimToken);
const deliveries = (db,id) => rows(db,"select user_id,status from notification_private.push_deliveries where notification_id=$1",[id]);

async function fixture(Database) {
  const db = await billedFixture(Database);
  await db.exec(`alter table users add column full_name text,add column position text,add column part text;
    update users set position=role,part=role;
    insert into users(id,role,is_active,app_login_enabled,name,username,position,part) values
      (8,'master',true,true,'QA Master','qa-master','master','floor'),
      (9,'manager',true,true,'QA Manager','qa-manager','manager','floor'),
      (10,'owner',false,true,'QA Disabled','qa-disabled','owner','office');
    create table attendance_records(id bigint primary key,user_id bigint,work_date date,status text,
      approval_status text,approved_by text,approved_at timestamptz,note text,created_at timestamptz,updated_at timestamptz);
    create function public.attendance_admin_cancel_record_v1(text,bigint,date,bigint,text)
      returns jsonb language sql as $$ select '{"status":"ok"}'::jsonb $$;
  `);
  await db.exec(currentNotificationMigration);
  await db.exec("begin;\n"+pos.slice(pos.indexOf("-- Scope is captured")));
  await db.exec(read("20261204180000_attendance_leave_work_notifications.sql"));
  return db;
}

async function receipt(db,id,date="2026-10-11",partner=10,manualAmount=null) {
  await db.query(`insert into inventory_logs(id,item_id,item_name,category,unit,change_quantity,new_purchase_price,new_supplier,
    business_date,source,reason,purchase_supplier_partner_id,source_actor_user_id,billed_amount_mode,billed_amount)
    values($1,1,'Synthetic same name','Drinks','can',10,20000,case when $3::bigint is null then 'Unmapped Vendor' else 'Won Mart' end,
      $2,'quick_save','purchase',$3,1,case when $4::numeric is not null then 'manual' end,$4)`,[id,date,partner,manualAmount]);
}

async function failProjection(db,id) {
  await db.exec(`create or replace function public.qa_fail_candidate() returns trigger language plpgsql as $$
    begin if new.source_key='inventory-log:${id}' then raise exception 'synthetic fault' using errcode='XX002'; end if; return new; end $$;`);
  const started=performance.now();
  const result = await project(db,id);
  assert.equal(result.status,"failed");
  assert.equal(result.code,"XX002");
  return performance.now()-started;
}

async function policy(db,enabled,pushEnabled=false) {
  const [p] = await rows(db,"select revision from notification_private.policies where type_code=$1",[type]);
  assert.equal((await rpc(db,"notification_policy_update_v1",2,type,p.revision,JSON.stringify({
    enabled,pushEnabled,inAppEnabled:true,rules:{groups:[{}],userIds:[9,10]},
  }))).status,"ok");
}

const failureTrigger = `create function public.qa_fail_candidate() returns trigger language plpgsql as $$
  begin return new; end $$;
  create trigger qa_fail_candidate before insert on ledger_candidates for each row execute function public.qa_fail_candidate();`;

test("FINAL-2: the projector preserves valid exclusions and exposes committed failures after exclusions expire", {
  skip: !process.env.QA_POSTGRES_BIN || !process.env.INVENTORY_WORK_QA_ROOT,
}, async context => {
  const cwd=process.cwd();
  let cluster;
  try {
    process.chdir(process.env.INVENTORY_WORK_QA_ROOT);
    cluster=await nativeInventoryPostgres({testContext:context});
  } finally { process.chdir(cwd); }
  try {
    const db=await fixture(cluster.Database);
    const candidate = async id => (await rows(db,`select to_jsonb(c) record from ledger_candidates c
      where source_key='inventory-log:'||$1::bigint order by id desc limit 1`,[id]))[0].record;
    const exclude = async (id,date="2026-10-12") => {
      await receipt(db,id,date,null);
      assert.equal((await project(db,id)).status,"pending");
      const row=await candidate(id);
      assert.equal((await rpc(db,"ledger_resolve_inventory_candidate_v1",row.id,"dismiss",
        null,null,null,null,null,"Fixture owner exclusion",2)).status,"dismissed");
      return candidate(id);
    };
    const correction = (root,id,price=23000,quantity=0,date="2026-10-12") => db.query(`
      insert into inventory_logs(id,item_id,item_name,category,unit,change_quantity,new_purchase_price,new_supplier,
        business_date,source,reason,purchase_supplier_partner_id,source_actor_user_id,correction_of_inventory_log_id,prev_supplier)
      select $2::bigint,item_id,item_name,category,unit,$4::numeric,$3::numeric,new_supplier,$5::date,'edit_form','purchase',
        purchase_supplier_partner_id,1,id,new_supplier from inventory_logs where id=$1`,[root,id,price,quantity,date]);

    await db.exec(failureTrigger);
    await exclude(630);
    await correction(630,631);
    await failProjection(db,630);
    await db.exec(final);
    await policy(db,true);
    assert.equal(await workState(db,630),"failed");
    assert.equal(await witness(db,630),undefined);
    await failProjection(db,630);
    assert.equal(await witness(db,630),undefined);

    const unchanged=await exclude(600);
    assert.equal((await project(db,600)).code,"DISMISSED_SOURCE");
    assert.equal(await workState(db,600),"clear");
    await db.exec("update inventory_logs set item_name='Display change only' where id=600");
    await failProjection(db,600);
    assert.equal(await workState(db,600),"clear");
    assert.deepEqual(await candidate(600),unchanged);
    assert.equal(await witness(db,600),undefined);

    const superseded=await exclude(610);
    await project(db,610);
    await correction(610,611);
    assert.equal(await workState(db,610),"review");
    assert.equal((await project(db,610)).status,"pending");
    const replacement=await candidate(610);
    assert.notEqual(replacement.id,superseded.id);
    assert.equal(replacement.status,"pending");
    assert.equal(Number(replacement.proposed_amount),230000);
    assert.equal(await workState(db,610),"pending");
    assert.equal(await witness(db,610),undefined);

    const stale=await exclude(620);
    await correction(620,621);
    await failProjection(db,620);
    assert.deepEqual(await candidate(620),stale);
    assert.equal(await workState(db,620),"failed");
    const occurrence=await witness(db,620);
    assert.ok(occurrence?.active);
    assert.equal((await sync(db,occurrence)).status,"created");
    assert.equal((await sync(db,occurrence)).status,"observed");
    assert.ok((await work(db)).groups.failed.targets.some(target=>target.rootId===620));

    const cancellation=await correct(db,await snapshot(db),{quantity:0});
    assert.equal(cancellation.ledgerSync.status,"synced");
    const cancelled=await candidate(100);
    assert.equal(cancelled.dismissal_reason,"Inventory purchase fully cancelled");
    assert.equal(await workState(db,100),"clear");
    const reversal = () => rows(db,"select to_jsonb(t) record from ledger_transactions t where source_type='inventory_purchase_reversal' order by id");
    const reversals=await reversal();
    assert.equal(reversals.length,1);
    await correction(100,1641,20000,1);
    assert.equal(await workState(db,100),"review");
    await failProjection(db,100);
    assert.equal(await workState(db,100),"failed");
    assert.deepEqual(await candidate(100),cancelled);
    assert.deepEqual(await reversal(),reversals);
    assert.ok((await witness(db,100))?.active);

    await exclude(650,"2026-11-12");
    await correction(650,651,24000,0,"2026-11-12");
    await db.exec("insert into ledger_month_closures(month) values ('2026-11-01')");
    assert.equal((await project(db,650)).code,"MONTH_CLOSED");
    assert.equal(await workState(db,650),"protected");
    assert.equal(await witness(db,650),undefined);

    await exclude(660);
    await db.exec("begin");
    await correction(660,661);
    await failProjection(db,660);
    assert.ok((await witness(db,660))?.active);
    await db.exec("rollback");
    assert.equal(await workState(db,660),"clear");
    assert.equal(await witness(db,660),undefined);
    assert.equal((await rows(db,"select id from inventory_logs where id=661")).length,0);
    assert.deepEqual((await events(db)).map(event=>Number(event.subject_id)),[620]);
    await db.close();
  } finally {
    assert.equal((await cluster.stop()).status,"stopped");
  }
});

async function supplierCorrection(db,root,id) {
  await db.query(`insert into inventory_logs(id,item_id,item_name,category,unit,change_quantity,new_purchase_price,new_supplier,
    business_date,source,reason,purchase_supplier_partner_id,source_actor_user_id,correction_of_inventory_log_id,prev_supplier)
    values($1,1,'Supplier edit','Drinks','can',0,20000,'Postpaid','2026-10-11','edit_form','purchase',12,1,$2,'Won Mart')`,
  [id,root]);
}

test("supplier-only corrections, rebooks and partner enrichment match the existing projector economics",async () => {
  const db=await fixture();
  try {
    await db.exec(final);
    await receipt(db,510);
    assert.equal((await project(db,510)).status,"synced");
    assert.equal(await workState(db,510),"clear");
    await supplierCorrection(db,510,511);
    assert.equal((await project(db,511)).code,"PURCHASE_AMOUNT_CONFIRMATION_REQUIRED");
    assert.equal(await workState(db,510),"review");
    const preview=await rpc(db,"ledger_inventory_purchase_repair_preview_v1",511,2);
    const change=preview.candidates.find(row=>Number(row.purchaseLogId)===510)?.supplierChange
      ?? preview.candidates[0].supplierChange;
    const confirmed=await rpc(db,"ledger_resolve_inventory_purchase_correction_v2",511,510,2,
      JSON.stringify({confirmed:true,fingerprint:change.confirmationFingerprint}));
    assert.equal(confirmed.status,"synced");
    assert.equal(await workState(db,510),"clear");
    const [latest]=await rows(db,`select c.source_snapshot, t.party_id, t.status
      from ledger_candidates c join ledger_transactions t on t.id=c.resolved_transaction_id
      where c.source_key='inventory-log:510' order by c.id desc limit 1`);
    assert.equal(latest.source_snapshot.supplier,"Postpaid");
    assert.equal(Number(latest.party_id),12);

    await receipt(db,512,"2026-10-11",null);
    await db.exec("update inventory_logs set new_supplier='Won Mart' where id=512");
    assert.equal((await project(db,512)).status,"synced");
    await db.exec("update inventory_logs set purchase_supplier_partner_id=10,item_name='Display enrichment' where id=512");
    assert.equal(await workState(db,512),"clear");
    await receipt(db,513);
    assert.equal((await project(db,513)).status,"synced");
    await db.exec(`insert into business_partners(id,name,is_active,payment_mode) values(13,'Other identity',true,'postpaid');
      insert into business_partner_ledger_parties values(13,10);
      update inventory_logs set purchase_supplier_partner_id=13 where id=513`);
    assert.equal(await workState(db,513),"review");
    assert.deepEqual(await events(db),[]);
  } finally { await db.close(); }
});

test("a stored failure remains valid after display drift but cannot certify changed supplier economics",async () => {
  const db=await fixture();
  try {
    await db.exec(final);
    await policy(db,true);
    await db.exec(failureTrigger);
    await receipt(db,519);
    await failProjection(db,519);
    const first=await current(db,519);
    await db.exec("update inventory_logs set item_name='Display only',category_vi='Display' where id=519");
    assert.equal(await workState(db,519),"failed");
    await supplierCorrection(db,519,520);
    assert.equal(await workState(db,519),"review");
    assert.notEqual((await sync(db,first)).status,"created");
    assert.deepEqual(await events(db),[]);
  } finally { await db.close(); }
});

test("committed source, real candidates and last recorded projection distinguish B1 work",async () => {
  const db = await fixture();
  try {
    await db.exec(failureTrigger);
    await receipt(db,199);
    await failProjection(db,199);
    // Previous app can still project against the final database. The migration never stamps 199.
    await db.exec(final);
    assert.equal(await current(db,199),undefined);
    assert.equal((await work(db)).groups.failed.count,1);
    await db.exec("delete from inventory_logs where id=199");
    assert.equal((await work(db)).total,0);
    const [defaults] = await rows(db,"select enabled,push_enabled,in_app_enabled from notification_private.policies where type_code=$1",[type]);
    assert.deepEqual(defaults,{enabled:false,push_enabled:false,in_app_enabled:true});

    const historic = [12810,13849,14886,15393,15407,16727];
    for (const id of historic) {
      await receipt(db,id);
      assert.equal((await project(db,id)).status,"synced");
    }
    await db.exec(`update ledger_inventory_projection_status set status='pending',code='RESOLUTION_REQUIRED'
      where inventory_log_id in (${historic.join(",")});
      update inventory_logs set item_name='New display only' where id in (${historic.join(",")});`);
    assert.equal((await work(db)).total,0);
    await db.exec(`alter table business_partner_supplier_aliases add column id bigint;
      insert into business_partner_supplier_aliases(id,normalized_name,status) values(39,'unmapped vendor','pending');
      select setval(pg_get_serial_sequence('ledger_candidates','id'),3284,false)`);
    for (const [id,date] of [[17019,"2026-10-12"],[17020,"2026-11-12"]]) {
      await receipt(db,id,date,null);
      assert.equal((await project(db,id)).status,"pending");
    }
    const summary = await work(db);
    assert.equal(summary.total,2);
    assert.equal(summary.selected,1);
    assert.deepEqual(summary.groups.pending.targets.map(x=>x.rootId),[17019,17020]);
    assert.deepEqual((await rows(db,"select id from ledger_candidates where id in (3284,3285) order by id")).map(x=>Number(x.id)),[3284,3285]);
    assert.deepEqual(await events(db),[]);
    await db.exec("insert into ledger_month_closures(month) values ('2026-11-01')");
    assert.equal((await work(db)).total,1);
    assert.deepEqual((await candidates(db)).items,[]);
    await db.exec("update ledger_candidates set source_key='inventory-log:17099' where source_key='inventory-log:17019'");
    assert.equal((await work(db)).complete,false);
    await db.exec("update ledger_candidates set source_key='inventory-log:17019' where source_key='inventory-log:17099'");

    await receipt(db,17021);
    await failProjection(db,17021);
    assert.equal((await work(db)).groups.failed.count,1);
    const off = await current(db,17021);
    assert.equal(off.context.enabled,false);
    await policy(db,true);
    assert.notEqual((await sync(db,off)).status,"created");
    assert.deepEqual(await events(db),[]);
    await receipt(db,17022);
    await db.exec("begin");
    await failProjection(db,17022);
    assert.ok(await current(db,17022));
    await db.exec("rollback");
    assert.equal(await current(db,17022),undefined);
    assert.equal((await rows(db,"select * from ledger_inventory_projection_status where inventory_log_id=17022")).length,0);

    await failProjection(db,17022);
    const first = await current(db,17022);
    await db.exec("update users set is_active=true where id=10");
    const created = await sync(db,first);
    assert.equal(created.status,"created");
    assert.deepEqual((await rows(db,"select user_id from notification_private.recipients where notification_id=$1 order by user_id",[created.id])).map(r=>Number(r.user_id)),[2,8]);
    assert.equal((await sync(db,first)).status,"observed");
    await failProjection(db,17022);
    assert.equal((await current(db,17022)).generation,first.generation);
    await db.exec("drop trigger qa_fail_candidate on ledger_candidates");
    assert.equal((await project(db,17022)).status,"synced");
    assert.equal((await current(db,17022)).active,false);
    assert.equal((await sync(db,first,created.id)).status,"resolved");
    await db.exec(`insert into inventory_logs(id,item_id,item_name,category,unit,change_quantity,new_purchase_price,new_supplier,
      business_date,source,reason,purchase_supplier_partner_id,source_actor_user_id)
      values(17023,1,'Unlinked','Drinks','can',-1,20000,'Won Mart','2026-10-17','quick_save','purchase',10,1)`);
    assert.equal((await project(db,17023)).code,"PURCHASE_CORRECTION_REFERENCE_REQUIRED");
    const review=await work(db);
    assert.equal(review.groups.review.targets[0].logId,17023);
    await db.exec("update ledger_inventory_projection_status set status='synced',code='NOT_A_PURCHASE' where inventory_log_id=17023");
    assert.equal((await work(db)).groups.review.targets[0].logId,17023);
    const previousTotal=(await work(db)).total;
    await receipt(db,17024,"2026-10-18",10,145000);
    assert.equal((await project(db,17024)).status,"synced");
    const [manual]=await rows(db,"select proposed_amount from ledger_candidates where source_key='inventory-log:17024'");
    assert.equal(Number(manual.proposed_amount),145000);
    await db.exec("update ledger_inventory_projection_status set status='pending' where inventory_log_id=17024");
    assert.equal((await work(db)).total,previousTotal);
    assert.equal((await events(db)).length,1);
    for (const role of ["anon","authenticated"]) {
      await db.exec("set role "+role);
      try { await assert.rejects(work(db),/permission denied/); }
      finally { await db.exec("reset role"); }
    }
  } finally { await db.close(); }
});

test("the ledger policy, both upper scopes and source state guard enqueue, claim and pre-send",async () => {
  const db=await fixture();
  try {
    await db.exec(final);
    await db.exec(failureTrigger);
    await db.exec(`insert into notification_private.push_subscriptions(
      user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
      values(2,1790000000,repeat('A',43),1,'https://fcm.googleapis.com/fcm/send/synthetic-ledger',
        'B'||repeat('A',86),repeat('C',22),now()+interval '2 days')`);
    await policy(db,true,true);
    await receipt(db,970);
    await failProjection(db,970);
    const first=await current(db,970);
    const published=await sync(db,first);
    assert.equal(published.status,"created");
    assert.equal((await deliveries(db,published.id)).length,1);
    const [push]=(await claim(db,published.id)).items;
    assert.equal((await ready(db,push)).send,true);
    await db.exec("update users set role='manager' where id=2");
    assert.equal((await ready(db,push)).send,false);
    await db.exec("update users set role='owner' where id=2");
    await db.exec("drop trigger qa_fail_candidate on ledger_candidates");
    assert.equal((await project(db,970)).status,"synced");
    assert.equal((await ready(db,push)).send,false);

    // A committed failure resolved before claim remains suppressed.
    await db.exec("create trigger qa_fail_candidate before insert on ledger_candidates for each row execute function public.qa_fail_candidate()");
    await receipt(db,971);
    await failProjection(db,971);
    const next=await sync(db,await current(db,971));
    assert.equal((await deliveries(db,next.id)).length,1);
    await db.exec("drop trigger qa_fail_candidate on ledger_candidates");
    await project(db,971);
    assert.deepEqual((await claim(db,next.id)).items,[]);

    // Upper switch changes suppress Push only. Leave the in-app occurrence eligible.
    await db.exec("create trigger qa_fail_candidate before insert on ledger_candidates for each row execute function public.qa_fail_candidate()");
    const setScope=async (scope,on) => {
      const [p]=await rows(db,"select revision from notification_private.push_scopes where code=$1",[scope]);
      assert.equal((await rpc(db,"notification_push_scope_update_v1",2,scope,p.revision,on)).status,"ok");
    };
    for (const [id,scope] of [[972,"ALL"],[973,"LEDGER"]]) {
      await setScope(scope,false);
      await receipt(db,id);
      await failProjection(db,id);
      await setScope(scope,true);
      const event=await sync(db,await current(db,id));
      assert.equal(event.status,"created");
      assert.deepEqual(await deliveries(db,event.id),[]);
    }
    await receipt(db,974);
    await failProjection(db,974);
    await policy(db,false,false);
    await policy(db,true,true);
    assert.equal((await sync(db,await current(db,974))).status,"disabled");
  } finally { await db.close(); }
});

test("the existing v3 writer rolls back the source, cash, audit and B1 occurrence together",async () => {
  const db=await fixture();
  try {
    await db.exec(final);
    await policy(db,true);
    const before = await snapshot(db);
    const accounting = () => rows(db,`select
      (select count(*) from inventory_logs) logs,(select count(*) from ledger_audit_logs) audits,
      (select count(*) from ledger_payables) payables,(select count(*) from ledger_transactions) transactions,
      (select count(*) from notification_private.inventory_projection_occurrences) occurrences`);
    const counts=await accounting();
    await db.exec(`create function public.qa_fail_rebook() returns trigger language plpgsql as $$
      begin if new.source_type='inventory_purchase_rebook' then raise exception 'synthetic rebook failure'; end if; return new; end $$;
      create trigger qa_fail_rebook before insert on ledger_transactions for each row execute function public.qa_fail_rebook()`);
    await assert.rejects(correct(db,before,{quantity:9,purchase_price:21000}),/INVENTORY_LEDGER_ATOMIC_FAILED/);
    assert.deepEqual(await snapshot(db),before);
    assert.deepEqual(await accounting(),counts);
    assert.deepEqual(await events(db),[]);
  } finally { await db.close(); }
});

test("native PostgreSQL serializes writers and preserves a generation across contention",{
  skip: !process.env.QA_POSTGRES_BIN || !process.env.INVENTORY_WORK_QA_ROOT,
},async context => {
  const cwd=process.cwd();
  let cluster;
  try {
    process.chdir(process.env.INVENTORY_WORK_QA_ROOT);
    cluster=await nativeInventoryPostgres({testContext:context});
  } finally { process.chdir(cwd); }
  try {
    const db=await fixture(cluster.Database);
    const second=await cluster.connect(db.name);
    await receipt(db,978);
    const baselineStart=performance.now();
    assert.equal((await project(db,978)).status,"synced");
    const beforeWriterMs=performance.now()-baselineStart;
    await db.exec(failureTrigger);
    await receipt(db,977);
    const beforeFailureMs=await failProjection(db,977);
    await db.exec(final);
    await receipt(db,979);
    const finalStart=performance.now();
    assert.equal((await project(db,979)).status,"synced");
    const afterWriterMs=performance.now()-finalStart;
    await policy(db,true);
    await receipt(db,980);
    await db.exec("begin");
    const afterFailureMs=await failProjection(db,980);
    const first=await current(db,980);
    assert.equal((await sync(second,first)).status,"busy");
    await db.exec("commit");
    const outcomes=await Promise.all([sync(db,first),sync(second,first)]);
    assert.equal(outcomes.filter(result=>result.status==="created").length,1);
    assert.equal((await events(db)).length,1);
    const firstEvent=(await events(db))[0];
    await db.exec("drop trigger qa_fail_candidate on ledger_candidates");
    await db.exec("begin");
    assert.equal((await project(db,980)).status,"synced");
    assert.equal((await sync(second,first,firstEvent.id)).status,"busy");
    await db.exec("commit");
    assert.equal((await sync(second,first,firstEvent.id)).status,"resolved");
    assert.equal((await current(db,980)).active,false);
    for(const id of [981,982,983]) {
      await receipt(db,id);
    }
    await db.exec("create trigger qa_fail_candidate before insert on ledger_candidates for each row execute function public.qa_fail_candidate()");
    for(const id of [981,982,983]) await failProjection(db,id);
    await second.query("begin; select inventory_ledger_private.lock_sources(array['inventory-log:981','inventory-log:982'])");
    const firstBatch=await candidates(db);
    assert.deepEqual(firstBatch.items.map(item=>item.source_id),[981,982]);
    for (const item of firstBatch.items) assert.equal((await sync(db,item)).status,"busy");
    const next=await candidates(db,firstBatch.afterRoot,firstBatch.afterEvent);
    assert.deepEqual(next.items.map(item=>item.source_id),[983]);
    assert.equal((await sync(db,next.items[0])).status,"created");
    await second.query("commit");
    await receipt(db,984,"2026-10-12",null);
    await failProjection(db,984);
    const previous=await current(db,984);
    const previousEvent=await sync(db,previous);
    assert.equal(previousEvent.status,"created");
    await db.exec("drop trigger qa_fail_candidate on ledger_candidates");
    assert.equal((await project(db,984)).status,"pending");
    await db.exec(`insert into inventory_logs(id,item_id,item_name,category,unit,change_quantity,new_purchase_price,new_supplier,
      business_date,source,reason,purchase_supplier_partner_id,source_actor_user_id,correction_of_inventory_log_id)
      values(985,1,'Correction','Drinks','can',-1,20000,'Unmapped Vendor','2026-11-01','edit_form','purchase',null,1,984);
      create trigger qa_fail_candidate before insert on ledger_candidates for each row execute function public.qa_fail_candidate()`);
    await failProjection(db,984);
    const recurrent=await current(db,984);
    assert.notEqual(recurrent.generation,previous.generation);
    assert.equal((await sync(db,recurrent)).status,"busy");
    assert.equal((await sync(second,previous,previousEvent.id)).status,"resolved");
    const recurrentEvent=await sync(db,recurrent);
    assert.equal(recurrentEvent.status,"created");
    assert.equal((await sync(second,previous,previousEvent.id)).status,"obsolete");
    assert.equal((await current(db,984)).active,true);
    const [reviewCandidate]=await rows(db,"select id from ledger_candidates where source_key='inventory-log:984' and status='pending'");
    await db.exec("begin");
    assert.equal((await rpc(db,"ledger_resolve_inventory_candidate_v1",reviewCandidate.id,"dismiss",null,null,null,null,null,"Synthetic exclusion",2)).status,"dismissed");
    assert.equal((await sync(second,recurrent,recurrentEvent.id)).status,"busy");
    await db.exec("commit");
    assert.equal((await sync(second,recurrent,recurrentEvent.id)).status,"resolved");

    await db.exec(`insert into inventory_logs(id,item_id,reason,change_quantity,new_purchase_price,business_date)
      select 30000+n,1,'purchase',1,20000,'2026-09-01' from generate_series(1,2800) n;
      insert into ledger_inventory_projection_status(inventory_log_id,status,code)
      select 30000+n,'synced','PROJECTED' from generate_series(1,2800) n;
      analyze inventory_logs; analyze ledger_inventory_projection_status; analyze ledger_candidates;`);
    const baselineSql="select p.inventory_log_id from ledger_inventory_projection_status p join inventory_logs l on l.id=p.inventory_log_id where p.status in ('failed','review_required') and l.business_date>='2026-10-01' and l.business_date<'2026-11-01'";
    const summarySql=final.split("create function public.ledger_inventory_work_summary_v1")[1]
      .split("as $$")[1].split("$$;")[0].replaceAll("p_month","date '2026-10-01'");
    for (const [mode,sql] of [["legacySeed",baselineSql],["workSummary",summarySql]]) {
      const [p]=await rows(db,"explain (analyze,buffers,format json) "+sql);
      console.log(JSON.stringify({mode,returnedBytes:Buffer.byteLength(JSON.stringify(await rows(db,sql))),
        beforeWriterMs,afterWriterMs,beforeFailureMs,afterFailureMs,plan:p["QUERY PLAN"][0]}));
    }
    if (process.env.INVENTORY_WORK_REFERENCE_MIGRATION) {
      const reference=readFileSync(process.env.INVENTORY_WORK_REFERENCE_MIGRATION,"utf8");
      const definition=reference.split("create function notification_private.inventory_projection_work(p_root bigint)")[1]
        .split("create function public.ledger_inventory_work_summary_v1")[0];
      await db.exec("create function notification_private.inventory_projection_work_reference(p_root bigint)"+definition);
      const comparisons=[
        { mode:"B1", sql:summarySql.replace("inventory_projection_work(","inventory_projection_work_reference("), samples:[] },
        { mode:"B1-FINAL", sql:summarySql, samples:[] },
      ];
      for (let sample=0; sample<8; sample++) {
        for (const entry of comparisons) {
          const [p]=await rows(db,"explain (analyze,buffers,format json) "+entry.sql);
          if (sample>0) entry.samples.push(p["QUERY PLAN"][0]);
        }
      }
      for (const { mode,sql,samples } of comparisons) {
        const sorted=samples.sort((a,b)=>a["Execution Time"]-b["Execution Time"]);
        console.log(JSON.stringify({ comparison:mode, executionMs:sorted.map(x=>x["Execution Time"]),
          returnedBytes:Buffer.byteLength(JSON.stringify(await rows(db,sql))), medianPlan:sorted[3] }));
      }
    }

    await db.exec(`create function qa_materialization_failure() returns trigger language plpgsql as $$
      begin if new.source_id in (990,991) then raise exception 'synthetic materialization failure'; end if; return new; end $$;
      create trigger qa_materialization_failure before insert on notification_private.inventory_projection_occurrences
      for each row execute function qa_materialization_failure()`);
    await receipt(db,990,"2026-10-12",null);
    await failProjection(db,990);
    const observed=await witness(db,990);
    assert.equal(await current(db,990),undefined);
    assert.equal(observed.context.enabled,true);
    const auditCount=() => rows(db,"select count(*) n from ledger_audit_logs where entity_type='inventory_log' and entity_id=990");
    const beforeRetry=await auditCount();
    await failProjection(db,990);
    assert.deepEqual(await auditCount(),beforeRetry);
    assert.equal((await witness(db,990)).generation,observed.generation);
    const picked=(await rpc(second,"ledger_inventory_work_candidates_v1",0,0,990)).items[0];
    assert.equal(picked.generation,observed.generation);
    await db.exec("drop trigger qa_materialization_failure on notification_private.inventory_projection_occurrences");
    assert.equal((await sync(second,picked)).status,"created");
    assert.equal((await current(db,990)).generation,observed.generation);
    await db.exec(`create trigger qa_materialization_failure before insert on notification_private.inventory_projection_occurrences
      for each row execute function qa_materialization_failure()`);

    await policy(db,false);
    await receipt(db,991);
    await failProjection(db,991);
    const off=await witness(db,991);
    assert.equal(off.context.enabled,false);
    assert.equal(await current(db,991),undefined);
    await db.exec("drop trigger qa_materialization_failure on notification_private.inventory_projection_occurrences");
    await policy(db,true);
    assert.deepEqual((await rpc(second,"ledger_inventory_work_candidates_v1",0,0,991)).items,[]);
    assert.equal((await sync(second,off)).status,"observed");

    await receipt(db,992,"2026-10-12",null);
    await failProjection(db,992);
    const lockRace=await current(db,992);
    const lockRaceEvent=await sync(db,lockRace);
    assert.equal(lockRaceEvent.status,"created");
    await second.query("begin; select source_id from notification_private.inventory_projection_occurrences where source_id=992 for update");
    await db.exec("drop trigger qa_fail_candidate on ledger_candidates");
    assert.equal((await project(db,992)).status,"pending");
    assert.equal((await witness(db,992)).active,false);
    assert.equal((await current(db,992)).active,true);
    await second.query("commit");
    await db.exec(`insert into inventory_logs(id,item_id,item_name,category,unit,change_quantity,new_purchase_price,new_supplier,
      business_date,source,reason,purchase_supplier_partner_id,source_actor_user_id,correction_of_inventory_log_id)
      values(993,1,'Correction','Drinks','can',-1,20000,'Unmapped Vendor','2026-11-01','edit_form','purchase',null,1,992);
      create trigger qa_fail_candidate before insert on ledger_candidates for each row execute function public.qa_fail_candidate()`);
    await failProjection(db,992);
    const nextGeneration=await witness(db,992);
    assert.notEqual(nextGeneration.generation,lockRace.generation);
    // An old result selected before resolution cannot apply to the new generation.
    assert.equal((await sync(second,lockRace,lockRaceEvent.id)).status,"resolved");
    assert.equal((await sync(db,nextGeneration)).status,"created");
    assert.equal((await witness(db,992)).generation,nextGeneration.generation);

    await db.exec(`create function qa_witness_failure() returns trigger language plpgsql as $$
      begin if new.source_id=994 then raise exception 'synthetic witness failure'; end if; return new; end $$;
      create trigger qa_witness_failure before insert on notification_private.inventory_projection_witnesses
      for each row execute function qa_witness_failure()`);
    await receipt(db,994);
    await failProjection(db,994);
    assert.equal(await workState(db,994),"failed");
    assert.equal(await witness(db,994),undefined);
    await db.exec("drop trigger qa_witness_failure on notification_private.inventory_projection_witnesses");
    await failProjection(db,994);
    assert.deepEqual((await rpc(second,"ledger_inventory_work_candidates_v1",0,0,994)).items,[]);
    assert.equal(await witness(db,994),undefined);
    await db.close();
  } finally {
    assert.equal((await cluster.stop()).status,"stopped");
  }
});
