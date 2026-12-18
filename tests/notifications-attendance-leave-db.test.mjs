import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { nativeInventoryPostgres } from "./helpers/native-postgres-lifecycle.mjs";
import { baseSql, currentNotificationMigration, U, payload } from "./helpers/notification-fixture.mjs";

const read = (file) => readFileSync(new URL("../supabase/migrations/" + file, import.meta.url), "utf8");
const finalMigration = read("20261204180000_attendance_leave_work_notifications.sql");
const pos = read("20261204153851_pos_inventory_work_status.sql");
const paidGuard = read("20261001061230_add_early_leave_admin_selection.sql");
const paymentSafety = read("20261114132205_payroll_selected_employee_payment_safety.sql");
const type = "attendance.leave_request_pending";
const schema = `
create table public.attendance_records(
  id bigint generated always as identity primary key, user_id bigint references users(id) not null,
  work_date date not null, status text not null, approval_status text, approved_by text, approved_at timestamptz, note text,
  is_staff_direct_leave boolean default false, check_in_at timestamptz, check_out_at timestamptz,
  work_minutes integer, early_leave_minutes integer, late_minutes integer,
  created_at timestamptz default now(), updated_at timestamptz default now(), unique(user_id,work_date));
create table public.attendance_record_audit_logs(attendance_record_id bigint,source_attendance_record_id bigint,
  target_user_id bigint,work_date date,action text,actor_user_id bigint,before_snapshot jsonb,after_snapshot jsonb,reason text);
create table public.payroll_payment_batches(id bigint primary key,payroll_month date);
create table public.payroll_employee_payments(payroll_batch_id bigint,user_id bigint,payment_status text);
create table public.inventory(id bigint primary key,part text);
insert into inventory values (1,'bar');
grant select,insert,update,delete on public.attendance_records to service_role;
`;
const rows = async (db, sql, args = []) => (await db.query(sql,args)).rows;
const call = async (db, fn, ...args) => {
  await db.query("set role service_role");
  try {
    const parameters = args.map((value,i) => `$${i+1}${value && typeof value === "object" && !(value instanceof Date) ? "::jsonb" : ""}`).join(",");
    return (await rows(db,`select public.${fn}(${parameters}) result`,args.map(value =>
      value instanceof Date ? value.toISOString().slice(0,10) : value && typeof value === "object" ? JSON.stringify(value) : value)))[0].result;
  } finally { await db.query("reset role"); }
};

async function setup(db = new PGlite()) {
  await db.exec(baseSql);
  await db.exec(schema);
  await db.exec(currentNotificationMigration);
  // Exact installed 02B notification functions. The unrelated POS read RPC is covered in 02B.
  await db.exec("begin;\n"+pos.slice(pos.indexOf("-- Scope is captured")));
  await db.exec(read("20260813180226_add_safe_approved_leave_cancellation.sql"));
  await db.exec(paidGuard.slice(paidGuard.indexOf("-- Paid attendance is immutable"),paidGuard.indexOf("revoke all on function public.attendance_early_leave_context_v1")));
  return db;
}
const insert = async (db, date, approval = "pending", extra = false) =>
  (await rows(db,`insert into attendance_records(user_id,work_date,status,approval_status,note,is_staff_direct_leave)
    values (8,$1,'leave',$2,'private synthetic note',$3) returning *`,[date,approval,extra]))[0];
const sync = (db, row) => call(db,"attendance_sync_leave_notification_v1",Number(row.id),row.leave_state_version);
const directUpdate = (db, row, status, guarded = true) => rows(db, `
  update attendance_records set status=$2,approval_status='approved',
    is_staff_direct_leave=($2='leave'),check_in_at=case when $2='working' then now() end
  where id=$1${guarded ? ` and user_id=$3 and work_date=$4 and status=$5
    and approval_status is not distinct from $6 and leave_state_version is not distinct from $7` : ""}
  returning *`, guarded ? [row.id,status,row.user_id,row.work_date,row.status,row.approval_status,row.leave_state_version] : [row.id,status]);
const change = (db,row,action,actor=U.owner) => call(db,"attendance_change_leave_v1",
  Number(row.id),row.leave_state_version,row.approval_status,actor,action);
const policy = async (db, enabled, pushEnabled = true) => {
  const [p] = await rows(db,"select revision from notification_private.policies where type_code=$1",[type]);
  const result = await call(db,"notification_policy_update_v1",U.owner,type,p.revision,{
    enabled,pushEnabled,inAppEnabled:true,rules:{groups:[{}],userIds:[U.managerHall,U.staffBar]},
  });
  assert.equal(result.status,"ok");
};
const scope = async (db, code, on) => {
  const [p] = await rows(db,"select revision from notification_private.push_scopes where code=$1",[code]);
  assert.equal((await call(db,"notification_push_scope_update_v1",U.owner,code,p.revision,on)).status,"ok");
};
const list = (db,user) => call(db,"notification_list_v1",user,"all",null,30);
const claim = (db,id) => call(db,"notification_push_claim_v1",id,10,90);
const ready = (db,delivery) => call(db,"notification_leave_push_ready_v1",delivery.deliveryId,delivery.claimToken);
const queue = (db,id) => rows(db,"select user_id,status from notification_private.push_deliveries where notification_id=$1 order by user_id",[id]);
const addDevice = async (db,id) => db.query(`insert into notification_private.push_subscriptions(
  user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
  values($1::bigint,1790000000,repeat($1::bigint::text,43),1,'https://fcm.googleapis.com/fcm/send/synthetic-'||$1::bigint,
    'B'||repeat('A',86),repeat('C',22),now()+interval '2 days')`,[id]);

test("03 native: direct writers, leave RPCs, payroll contention, migration rollback and recovery cost", {
  skip: !process.env.QA_POSTGRES_BIN || !process.env.LEAVE_QA_ROOT,
}, async (context) => {
  const cwd = process.cwd();
  let cluster;
  try {
    process.chdir(process.env.LEAVE_QA_ROOT);
    cluster = await nativeInventoryPostgres({ testContext: context });
  } finally { process.chdir(cwd); }
  try {
    const db = await setup(new cluster.Database());
    const first = await insert(db,"2026-12-07",null);
    await assert.rejects(rows(db, "select leave_state_version from attendance_records"), { code:"42703" });
    const other = await cluster.connect(db.name);
    const notificationSession = await cluster.connect(db.name);

    await other.query("begin; lock table attendance_records in access share mode");
    const lockStarted = performance.now();
    await assert.rejects(db.exec(finalMigration), { code:"55P03" });
    assert.ok(performance.now() - lockStarted >= 4500);
    await db.exec("rollback");
    await other.query("commit");
    await assert.rejects(db.exec(finalMigration.replace(/commit;\s*$/i,"select 1/0; commit;")), { code:"22012" });
    await db.exec("rollback");
    await assert.rejects(rows(db,"select leave_state_version from attendance_records"), { code:"42703" });
    assert.equal((await rows(db,"select to_regprocedure('public.attendance_sync_leave_notification_v1(bigint,uuid)') fn"))[0].fn,null);
    await db.exec(finalMigration);
    const off = await insert(db,"2026-12-06");
    const offCandidates = await call(db,"attendance_leave_notification_candidates_v1");
    assert.deepEqual(offCandidates.items,[]);
    assert.deepEqual(await rows(db,"select id from notification_private.notifications"),[]);
    assert.ok(off.leave_state_version);
    await policy(db,true);
    const oldWriter = await directUpdate(db,first,"leave",false);
    assert.ok(oldWriter[0].leave_state_version);

    const blocker = await cluster.connect(db.name);
    await db.exec("set statement_timeout='4s'");
    await other.query("set statement_timeout='4s'");
    const dbPid = (await rows(db,"select pg_backend_pid() pid"))[0].pid;
    const otherPid = (await rows(other,"select pg_backend_pid() pid"))[0].pid;
    const waitUntilBlocked = async pid => {
      for (let attempt=0; attempt<100; attempt++) {
        const [row] = await rows(blocker,"select cardinality(pg_blocking_pids($1)) waiting",[pid]);
        if (row.waiting > 0) return;
        await new Promise(resolve => setTimeout(resolve,10));
      }
      assert.fail(`Session ${pid} did not wait on the expected lock`);
    };
    for (const [date, approval, targetStatus, guarded] of [
      ["2026-12-13","pending","leave",true],
      ["2026-12-14","approved","working",false],
    ]) {
      const record = await insert(db,date,approval);
      const event = approval === "pending" ? await sync(db,record) : null;
      await blocker.query("begin; select pg_advisory_xact_lock(82119,8)");
      const rpc = approval === "pending" ? change(db,record,"approve") :
        call(db,"attendance_admin_cancel_leave_v2",record.id,record.leave_state_version,8,date,U.owner,"QA");
      await waitUntilBlocked(dbPid);
      const direct = directUpdate(other,record,targetStatus,guarded);
      await waitUntilBlocked(otherPid);
      await blocker.query("commit");
      assert.equal((await rpc).status,"record_changed");
      const [changed] = await direct;
      assert.equal(changed.status,targetStatus);
      assert.notEqual(changed.leave_state_version,record.leave_state_version);
      if (event) {
        assert.equal(event.status,"created");
        await sync(db,record);
        assert.equal((await rows(db,"select status from notification_private.notifications where id=$1",[event.id]))[0].status,"resolved");
      }
    }

    const replaced = await insert(db,"2026-12-15");
    await db.exec("begin");
    assert.equal((await change(db,replaced,"approve")).status,"ok");
    const [approved] = await rows(db,"select * from attendance_records where id=$1",[replaced.id]);
    const reopened = await change(db,approved,"cancel-approval");
    const staleWriter = directUpdate(other,replaced,"working");
    await waitUntilBlocked(otherPid);
    await db.exec("commit");
    assert.deepEqual(await staleWriter,[]);
    assert.equal((await sync(db,replaced)).status,"obsolete");
    const current = { id: replaced.id, leave_state_version: reopened.record.leave_state_version };
    assert.equal((await sync(db,current)).status,"created");
    assert.equal((await directUpdate(db,{...replaced,...current},"working")).length,1);
    await sync(db,current);

    const cancelled = await insert(db,"2026-12-16");
    await db.exec("begin");
    assert.equal((await change(db,cancelled,"cancel-request")).status,"ok");
    const cancelledWriter = directUpdate(other,cancelled,"leave");
    await waitUntilBlocked(otherPid);
    await db.exec("commit");
    assert.deepEqual(await cancelledWriter,[]);

    const paid = await insert(db,"2027-01-03");
    await db.exec(paymentSafety.slice(paymentSafety.indexOf("create function public.payroll_lock_months_v1"),paymentSafety.indexOf("do $safety$")));
    await blocker.query(`begin; select public.payroll_lock_months_v1(array[date '2027-01-01',date '2027-02-01']);
      select pg_advisory_xact_lock(82119,8);
      insert into payroll_payment_batches values(501,'2027-01-01');
      insert into payroll_employee_payments values(501,8,'paid');`);
    const paidWriter = assert.rejects(directUpdate(other,paid,"working"), {
      code:"55000",message:"PAYROLL_ATTENDANCE_LOCKED_FOR_PAID_EMPLOYEE",
    });
    await waitUntilBlocked(otherPid);
    await blocker.query("commit");
    await paidWriter;
    assert.equal((await rows(db,"select leave_state_version from attendance_records where id=$1",[paid.id]))[0].leave_state_version,paid.leave_state_version);
    await sync(db,paid);

    {
      for (const [date, winner, loser, loserActor] of [
        ["2026-12-08","approve","cancel",U.staffBar],
        ["2026-12-09","cancel","approve",U.owner],
        ["2026-12-10","approve","cancel-request",U.owner],
        ["2026-12-11","approve","approve",U.master],
      ]) {
        const record = await insert(db,date);
        await db.exec("begin");
        try {
          assert.equal((await change(db,record,winner,winner === "cancel" ? U.staffBar : U.owner)).status,"ok");
          const waiting = change(other,record,loser,loserActor);
          try {
            assert.equal((await sync(notificationSession,record)).status,"busy");
          } finally { await db.exec("commit"); }
          assert.equal((await waiting).status,"record_changed");
          assert.equal((await sync(db,record)).status,"obsolete");
        } catch (error) {
          await db.exec("rollback");
          throw error;
        }
      }
      await db.exec(`insert into attendance_records(user_id,work_date,status,approval_status)
        select 8,date '2017-01-01'+n,case when n<=350 then 'leave' else 'done' end,
          case when n<=348 then 'approved' when n=349 then 'pending' end
        from generate_series(1,2803-(select count(*)::integer from attendance_records)) n;
        analyze attendance_records;`);
      for (const [mode, projection, filter, order] of [
        ["before","work_date","approval_status = 'pending'","work_date"],
        ["after","id,work_date","(approval_status = 'pending' or approval_status is null)","work_date,id"],
      ]) {
        const start = performance.now();
        const samples = [];
        const where = " where status='leave' and " + filter;
        const query = `select ${projection} from attendance_records${where} order by ${order} limit 1`;
        const result = await rows(db,query);
        for (let i=0;i<7;i++) {
          const plan = await rows(db,`explain (analyze, format json) select (${query.replace("select "+projection,"select to_jsonb(a)").replace("attendance_records","attendance_records a")}), (select count(*) from attendance_records${where})`);
          samples.push(plan[0]["QUERY PLAN"][0]["Execution Time"]);
        }
        samples.sort((a,b)=>a-b);
        console.log(JSON.stringify({mode,rows:2803,returned:result.length,bytes:Buffer.byteLength(JSON.stringify(result)),
          medianSqlMs:samples[3],fixtureMs:Math.round(performance.now()-start)}));
      }
      const oldest = [
        await insert(db,"2026-12-18"),
        await insert(db,"2026-12-19"),
        await insert(db,"2026-12-20"),
      ];
      const candidates = (afterMissing = 0, afterObsolete = 0) =>
        call(db,"attendance_leave_notification_candidates_v1",afterMissing,afterObsolete);
      const prior = await candidates();
      for (const item of prior.items) await sync(db,{ id: item.id, leave_state_version: item.version });
      const obsolete = [];
      for (const date of ["2026-12-21","2026-12-22","2026-12-23"]) {
        const record = await insert(db,date);
        const event = await sync(db,record);
        assert.equal(event.status,"created");
        assert.equal((await directUpdate(db,record,"working",false)).length,1);
        obsolete.push(record);
      }
      const oldestIds = oldest.slice(0,2).map(row=>row.id);
      const obsoleteIds = obsolete.slice(0,2).map(row=>row.id);
      await other.query("begin");
      await rows(other,"select id from attendance_records where id=any($1::bigint[]) for update",[[...oldestIds,...obsoleteIds]]);
      const batch = await candidates();
      assert.deepEqual(batch.items.map(row=>row.id).sort((a,b)=>a-b),[...oldestIds,...obsoleteIds].map(Number));
      for (const row of [...oldest.slice(0,2),...obsolete.slice(0,2)]) assert.equal((await sync(db,row)).status,"busy");
      const next = await candidates(batch.afterMissing,batch.afterObsolete);
      assert.deepEqual(next.items.map(row=>row.id).sort((a,b)=>a-b),[Number(oldest[2].id),Number(obsolete[2].id)]);
      assert.equal((await sync(db,oldest[2])).status,"created");
      assert.equal((await sync(db,obsolete[2])).status,"resolved");
      const sql = finalMigration.split("create function public.attendance_leave_notification_candidates_v1(")[1]
        .split("as $$")[1].split("$$;")[0].replaceAll("p_after_missing","0").replaceAll("p_after_obsolete","0");
      const [plan] = await rows(db,"explain (analyze, buffers, format json) "+sql);
      console.log(JSON.stringify({ recoveryReturned: batch.items.length, recoveryPlan: plan["QUERY PLAN"][0] }));
      await other.query("commit");
    }
    await db.close();
  } finally {
    const result = await cluster.stop();
    assert.equal(result.status, "stopped");
  }
});

test("03 DB-first: unstamped old rows, approved direct leave, paid lock and original audited cancellation", async () => {
  const db = await setup();
  try {
    const old = await insert(db,"2026-12-08",null);
    const before = await rows(db,"select id,status,approval_status,updated_at from attendance_records");
    const savedPolicy = await rows(db,"select * from notification_private.policies order by type_code");
    const savedScopes = await rows(db,"select * from notification_private.push_scopes order by code");
    await db.exec(finalMigration);
    assert.deepEqual(await rows(db,"select id,status,approval_status,updated_at from attendance_records"),before);
    assert.deepEqual(await rows(db,"select * from notification_private.policies order by type_code"),savedPolicy);
    assert.deepEqual(await rows(db,"select * from notification_private.push_scopes order by code"),savedScopes);
    assert.deepEqual((await call(db,"attendance_leave_notification_candidates_v1")).items,[]);
    assert.equal((await rows(db,"select leave_state_version from attendance_records where id=$1",[old.id]))[0].leave_state_version,null);
    for (const role of ["anon","authenticated"]) {
      await db.exec(`set role ${role}`);
      try { await assert.rejects(db.query("select attendance_leave_notification_candidates_v1()"),/permission denied/); }
      finally { await db.exec("reset role"); }
    }
    const oldApprove = await change(db,{...old,leave_state_version:null},"approve");
    assert.equal(oldApprove.status,"ok");
    assert.equal(oldApprove.record.leave_pending_since,undefined);
    const direct = await insert(db,"2026-12-09","approved",true);
    assert.equal(direct.leave_pending_since,null);
    assert.equal((await sync(db,direct)).status,"obsolete");
    await db.exec("insert into payroll_payment_batches values(1,'2026-12-01'); insert into payroll_employee_payments values(1,8,'paid');");
    await assert.rejects(change(db,direct,"cancel",U.staffBar),/PAYROLL_ATTENDANCE_LOCKED_FOR_PAID_EMPLOYEE/);
    assert.equal((await call(db,"attendance_admin_cancel_leave_v2",direct.id,direct.leave_state_version,
      8,direct.work_date,U.owner,"synthetic audit")).status,"payroll_paid_locked");
    await db.exec("delete from payroll_employee_payments");
    assert.equal((await call(db,"attendance_admin_cancel_leave_v2",direct.id,oldApprove.record.leave_state_version,
      8,direct.work_date,U.owner,"synthetic audit")).status,"record_changed");
    assert.equal((await call(db,"attendance_admin_cancel_leave_v2",direct.id,direct.leave_state_version,
      8,direct.work_date,U.owner,"synthetic audit")).status,"ok");
    assert.equal((await rows(db,"select action from attendance_record_audit_logs"))[0].action,"cancel_leave");
    assert.equal((await rows(db,"select * from notification_private.notifications")).length,0);
  } finally { await db.close(); }
});

test("03 source and occurrences: duplicate submission, approved/cancel races, repeat, old delayed tasks and recovery", async () => {
  const db = await setup();
  try {
    await db.exec(finalMigration);
    const off = await insert(db,"2026-12-10");
    assert.equal((await sync(db,off)).status,"disabled");
    await policy(db,true);
    assert.equal((await sync(db,off)).status,"disabled");
    await addDevice(db,U.owner);
    await addDevice(db,U.managerHall);
    const first = await insert(db,"2026-12-11");
    await assert.rejects(insert(db,"2026-12-11"),/duplicate key/);
    const event = await sync(db,first);
    assert.equal(event.status,"created");
    assert.deepEqual(await sync(db,first),{status:"observed",id:event.id});
    assert.equal((await list(db,U.managerHall)).items.length,0);
    assert.equal((await list(db,U.staffBar)).items.length,0);
    const item = (await list(db,U.owner)).items[0];
    assert.equal(item.href,`/attendance/leave?date=2026-12-11&recordId=${first.id}`);
    assert.doesNotMatch(item.bodyKo,/private/);
    await call(db,"notification_mark_all_read_v1",U.owner,event.id);
    assert.equal((await rows(db,"select approval_status from attendance_records where id=$1",[first.id]))[0].approval_status,"pending");
    assert.deepEqual((await queue(db,event.id)).map(row => Number(row.user_id)),[U.owner]);
    const deliveries = await claim(db,event.id);
    assert.equal(deliveries.items.length,1);
    assert.deepEqual(await ready(db,deliveries.items[0]),{send:true});
    for (const actor of [U.managerHall,U.leaderBar,U.staffBar]) {
      assert.equal((await change(db,first,"approve",actor)).status,"forbidden");
    }
    assert.equal((await change(db,first,"cancel",U.staffHall)).status,"forbidden");
    const approved = await change(db,first,"approve",U.master);
    assert.equal(approved.status,"ok");
    assert.deepEqual(await ready(db,deliveries.items[0]),{send:false});
    assert.equal((await change(db,first,"approve")).status,"record_changed");
    assert.equal((await change(db,first,"cancel",U.staffBar)).status,"record_changed");
    assert.equal((await change(db,first,"cancel-request")).status,"record_changed");
    const reopened = await change(db,approved.record,"cancel-approval");
    assert.notEqual(reopened.record.leave_state_version,first.leave_state_version);
    assert.equal((await change(db,first,"approve")).status,"record_changed");
    assert.equal((await change(db,approved.record,"cancel-approval")).status,"record_changed");
    const next = await sync(db,reopened.record);
    assert.equal(next.status,"created");
    assert.notEqual(next.id,event.id);
    assert.match((await list(db,U.owner)).items[0].titleKo,/재확인/);
    const discovered = (await call(db,"attendance_leave_notification_candidates_v1")).items;
    assert.ok(discovered.some(row => row.version === first.leave_state_version));
    assert.equal((await sync(db,first)).status,"resolved");
    assert.equal((await sync(db,first)).status,"obsolete");
    assert.equal((await list(db,U.owner)).items[0].status,"open");

    assert.equal((await change(db,reopened.record,"cancel",U.staffBar)).status,"ok");
    assert.equal((await change(db,reopened.record,"approve")).status,"record_changed");
    assert.equal((await claim(db,next.id)).items.length,0);
    assert.equal((await sync(db,reopened.record)).status,"resolved");
    const requestAgain = await insert(db,"2026-12-11",null);
    assert.notEqual(requestAgain.id,first.id);
    assert.equal((await sync(db,requestAgain)).status,"created");
    assert.equal((await change(db,requestAgain,"cancel-request")).status,"ok");
    assert.equal((await sync(db,requestAgain)).status,"resolved");
    const pending = await insert(db,"2026-12-12");
    assert.ok((await call(db,"attendance_leave_notification_candidates_v1")).items.some(row => row.id === pending.id));
    // Edits and normalization do not create another occurrence.
    await db.query("update attendance_records set note='changed',approval_status=null where id=$1",[pending.id]);
    assert.equal((await rows(db,"select leave_state_version from attendance_records where id=$1",[pending.id]))[0].leave_state_version,pending.leave_state_version);
  } finally { await db.close(); }
});

test("03 actual Push guards: channel histories, scopes, stale claims, source requirement and unchanged POS scope", async () => {
  const db = await setup();
  try {
    await db.exec(finalMigration);
    await db.exec(read("20261218101720_notification_push_device_preferences.sql"));
    await addDevice(db,U.owner);
    const hash = String(U.owner).repeat(43);
    const nonce = "n".repeat(22);
    await db.query(`insert into notification_private.push_devices(device_hash,issued_ms,generation,nonce,user_id,session_iat)
      values($1,1000,1,$2,$3,1790000000)`,[hash,nonce,U.owner]);
    await policy(db,true,false);
    const channelOff = await insert(db,"2026-12-15");
    await policy(db,true,true);
    assert.deepEqual(await queue(db,(await sync(db,channelOff)).id),[]);
    const beforeToggle = await insert(db,"2026-12-16");
    await policy(db,true,false);
    await policy(db,true,true);
    assert.deepEqual(await queue(db,(await sync(db,beforeToggle)).id),[]);
    const typeOff = await insert(db,"2026-12-17");
    await policy(db,false);
    await policy(db,true);
    assert.equal((await sync(db,typeOff)).status,"disabled");
    const hold = await insert(db,"2026-12-22");
    const notify = await sync(db,hold);
    const live = (await claim(db,notify.id)).items[0];
    assert.ok(live);
    await policy(db,true,false);
    await policy(db,true,true);
    assert.deepEqual(await ready(db,live),{send:false});
    const active = await insert(db,"2026-12-23");
    const activeEvent = await sync(db,active);
    const activeClaim = (await claim(db,activeEvent.id)).items[0];
    assert.ok(activeClaim);
    assert.equal(activeClaim.checkDevicePreference,true);
    const combined = () => call(db,"notification_push_device_preference_ready_v1",activeClaim.deliveryId,activeClaim.claimToken);
    assert.deepEqual(await combined(),{send:true});
    await db.exec("update users set role='staff' where id=1");
    assert.deepEqual(await ready(db,activeClaim),{send:false});
    assert.deepEqual(await combined(),{send:false});
    await db.exec("update users set role='owner' where id=1");
    for (const enabled of [false,true]) {
      const [saved] = await rows(db,`select notification_push_device_preferences_v1(
        $1,1790000000,now()+interval '1 day',$2,1,$3,1000,1,$4,$5) result`,[U.owner,hash,nonce,type,enabled]);
      assert.equal(saved.result.status,"ok");
      assert.deepEqual(await combined(),{send:false});
    }
    await db.query("delete from notification_private.push_device_preferences where user_id=$1",[U.owner]);
    for (const [code,day] of [["ALL",18],["ATT",20]]) {
      await scope(db,code,false);
      const whileOff = await insert(db,`2026-12-${day}`);
      await scope(db,code,true);
      assert.deepEqual(await queue(db,(await sync(db,whileOff)).id),[]);
      const beforeOff = await insert(db,`2026-12-${day+1}`);
      await scope(db,code,false);
      await scope(db,code,true);
      assert.deepEqual(await queue(db,(await sync(db,beforeOff)).id),[]);
    }
    const unverified = await call(db,"notification_upsert_v2",type,"legacy:unverified",payload(),null);
    assert.deepEqual(await queue(db,unverified.id),[]);
    await db.exec(`update notification_private.policies set enabled=true,in_app_enabled=true, rules='{"groups":[{}]}' where type_code='inventory.pos_deduction_pending'`);
    const posEvent = await call(db,"notification_upsert_v2","inventory.pos_deduction_pending","receipt:42:stock",
      payload({inventoryTargets:[{id:1,part:"bar"}],href:"/admin/sales/receipts?receiptId=42"}),null);
    const bar = (await list(db,U.leaderBar)).items.find(row=>row.id===posEvent.id);
    assert.equal(bar.href,"/admin/sales/monthly#pos-inventory-work");
    assert.equal((await list(db,U.leaderKitchen)).items.some(row=>row.id===posEvent.id),false);
  } finally { await db.close(); }
});
