import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { dailyWorkFixture, setClock } from './helpers/daily-work-fixture.mjs';
import { BASE, MERGED, RECEIPT_EVIDENCE } from './helpers/pos-open-orders-native-fixture.mjs';
import { rpc, startPushCluster } from './helpers/push-native-pg.mjs';
import { original, hardening, input } from './helpers/reservation-hardening-fixture.mjs';
import { createZaloInboxPersist } from '../lib/reservations/zalo-inbox-store.ts';

const migration = name => readFileSync('supabase/migrations/' + name + '.sql', 'utf8');
const phaseD = migration('20261229072038_reservation_work_notifications');
const NEW = 'reservations.zalo_registered', TODAY = 'reservations.due_today', REVIEW = 'reservations.inbox_review';
const types = [NEW, TODAY, REVIEW];
const at = (time, day = '2028-06-10') => day + 'T' + time + ':00+07:00';
const privateText = 'SYNTHETIC-PRIVATE';
const data = (id, extra = {}) => ({
  status: 'received', chat_id: 'offline-group', message_id: id, event_name: 'message.text.received',
  chat_type: 'GROUP', message_text: '신규 예약 부탁드립니다', raw_payload: { text: privateText },
  payload_sha256: 'a'.repeat(64), message_at: at('02:57'), ...extra,
});

async function install(admin) {
  await admin.query('create role postgres superuser nologin');
  await dailyWorkFixture({ Database: class {
    exec(sql) { return admin.query(sql); }
    query(sql,params) { return admin.query(sql,params); }
  }, clock: false });
  await admin.query(`
    create schema extensions;
    alter table public.pos_sales_receipts add column if not exists branch_id text, add column if not exists total_amount numeric,
      add column if not exists discount_amount numeric, add column if not exists raw_json jsonb, add column if not exists ref_id text,
      add column if not exists is_modified boolean, add column if not exists synced_at timestamptz,
      add column if not exists inventory_deduction_auto_eligible_at timestamptz;
    create table public.pos_sales_sync_runs(id bigint primary key, source text, branch_id text, business_date date,
      status text, source_complete boolean, error_message text, started_at timestamptz, finished_at timestamptz, request_params jsonb);
    create schema table_operations_private;
    create table table_operations_private.catalog(table_id uuid primary key, table_name text, branch_id text);
  `);
  await admin.query(original);
  await admin.query(hardening);
  const reliable = migration('20261102113150_pos_reliable_cukcuk_ingestion');
  for (const sql of [BASE, RECEIPT_EVIDENCE, MERGED,
    reliable.split('create table pos_ingest_private.snapshots')[0],
    reliable.match(/create function public\.pos_ingest_claim[\s\S]+?\$\$;/)[0],
    migration('20261119080000_pos_open_orders_vanished_quarantine'),
    migration('20261119144531_pos_open_orders_last_verified_table'),
    migration('20261125123044_pos_open_orders_merge_links'),
    migration('20261223171323_pos_open_orders_merge_retry'),
    migration('20261125134901_tables_merge_link_evidence').match(/create function table_operations_private\.merge_link_receipt_v1[\s\S]+?\$\$;/)[0],
    ...[
      '20261224133143_reservation_duration_and_overlap_review', '20261224133508_reservation_pos_reconciliation',
      '20261224144027_reservation_pos_completion_revalidation', '20261225081902_reservation_pos_partial_scope',
      '20261225164439_reservation_auto_registration', '20261225164607_reservation_replace_tables',
      '20261225171554_reservation_auto_safety_fix', '20261225174328_reservation_auto_table_capacity',
      '20261228122904_reservation_inbox_summary',
    ].map(migration)]) await admin.query(sql);
}

const clockSql = String.raw`
create table public.qa_clock(at timestamptz); insert into public.qa_clock values (null);
create function public.qa_now() returns timestamptz language sql stable security definer
as 'select coalesce(at,pg_catalog.now()) from public.qa_clock';
alter table notification_private.work_marks alter column marked_at set default public.qa_now();
alter table notification_private.notifications alter column first_observed_at set default public.qa_now(), alter column last_observed_at set default public.qa_now();
alter table notification_private.policy_audit alter column changed_at set default public.qa_now();
alter table reservation_private.reservations alter column created_at set default public.qa_now();
alter table reservation_private.reservation_events alter column created_at set default public.qa_now();
alter table reservation_private.inbox alter column received_at set default public.qa_now();
do $clock$ declare f record; begin
  for f in select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname in ('notification_private','reservation_private') or n.nspname = 'public' and p.proname ~ '^(notification|reservation)_')
      and p.prokind = 'f' and p.prosrc ~ '\m(now|clock_timestamp)\(\)' loop
    execute regexp_replace(pg_get_functiondef(f.oid),'\m(now|clock_timestamp)\(\)','public.qa_now()','g');
  end loop;
end $clock$;`;

test('Phase D isolated PostgreSQL: contracts, work lifecycle, concurrent delivery and cost', async t => {
  const cluster = await startPushCluster('reservation-phase-d', { bare: true });
  t.after(() => cluster.stop());
  const db = cluster.admin;
  await install(db);
  await db.query("update public.users set part='hall' where id=9; update public.users set part='bar' where id=12;");
  const service = await cluster.connect();
  const other = await cluster.connect();
  const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
  const contract = () => rows(`select p.oid::regprocedure::text signature,p.proacl,p.prosecdef,p.proargnames,p.prorettype::text
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'
    and p.proname ~ '^(notification|reservation)_' order by 1`);
  const originalContract = await contract();
  const raw = (entry, client = service) => rpc(client, 'reservation_inbox_ingest_v1', [JSON.stringify(entry)]);
  const auto = (entry, visit, client = service, candidate = {}) => rpc(client, 'reservation_zalo_ingest_auto_v2', [
    JSON.stringify({ ...entry, notification_review_intent: 'new' }),
    JSON.stringify({ customerName: privateText, reservedAt: visit, partySize: 4, tableNames: [], bar: false, ...candidate }),
    at('01:00'), null,
  ]);
  const add = async (visit, extra = {}) => {
    const saved = await rpc(service, 'reservation_create_v1', [
      9, JSON.stringify(input({ reservedAt: visit, requestKey: randomUUID(), ...extra })),
    ]);
    assert.equal(saved.status,'ok');
    return saved.reservation;
  };
  const byInbox = async id => (await rows('select id::int,status from reservation_private.reservations where source_inbox_id=$1',[id]))[0];
  const sweep = (limit = 20, requested = null) => rpc(service,'notification_work_candidates_v1',[limit,true,requested,null]);
  const sync = (type,id,client = service) => rpc(client,'notification_work_sync_v1',[type,id]);
  const event = (type,id) => rows(`select id::int,status,body_ko,body_vi,href,occurred_at from notification_private.notifications
    where type_code=$1 and subject_id=$2 order by id`,[type,String(id)]);
  const recipients = async id => (await rows('select user_id::int from notification_private.recipients where notification_id=$1 order by user_id',[id])).map(row=>row.user_id);
  const openCards = async user => (await rpc(service,'notification_list_v1',[user,'open',null,50])).items.map(n=>n.id);
  const setPolicy = (type, enabled, app, push, since = at('01:00')) => db.query(`update notification_private.policies
    set enabled=$2,in_app_enabled=$3,push_enabled=$4,updated_at=$5,revision=revision+1 where type_code=$1`,[type,enabled,app,push,since]);
  const timings = async fn => {
    const result = [];
    for (let i=0; i<15; i+=1) { const start=performance.now(); await fn(); result.push(performance.now()-start); }
    return Number(result.sort((a,b)=>a-b)[7].toFixed(3));
  };
  const oldWorkMs = await timings(() => sweep());
  assert.equal((await sweep(20,types)).status,'invalid_input');
  const oldSource = await raw(data('old-with-new-app-field',{notification_review_intent:'new'}));
  assert.equal(oldSource.status,'stored');
  const firstVisit = await add(at('02:50'));
  const futureLegacy = await add(at('18:00'));
  assert.ok(firstVisit && futureLegacy);
  await db.query(phaseD);
  assert.deepEqual(await contract(),originalContract);
  const newOffMs = await timings(() => sweep());
  const flags = await rows(`select enabled,in_app_enabled,push_enabled from notification_private.policies where type_code=any($1)`,[types]);
  assert.deepEqual(flags,types.map(()=>({ enabled:false,in_app_enabled:false,push_enabled:false })));
  assert.deepEqual((await sweep()).items,[]);
  assert.deepEqual((await rows("select relrowsecurity from pg_class where oid='notification_private.reservation_work_scan'::regclass"))[0],{relrowsecurity:true});
  for (const role of ['anon','authenticated','service_role']) {
    assert.deepEqual((await rows(`select has_function_privilege($1,'notification_private.reservation_work_eval(text,bigint)','execute') r,
      has_table_privilege($1,'notification_private.reservation_work_scan','select') s`,[role]))[0],{r:false,s:false});
  }

  await db.query(clockSql);
  await setClock(db,at('02:59'));
  await db.query("update notification_private.work_runtime set installed_at='2020-01-01'; update notification_private.push_scopes set push_enabled=true, updated_at='2028-06-09';");
  for (const type of types) await setPolicy(type,true,true,type!==TODAY);

  await t.test('02:59/03:00 boundary, 03:17 seed, actual visit date and same-day return', async () => {
    assert.equal((await sweep()).items.some(x=>x.type===TODAY && x.subject===firstVisit.id),true);
    assert.equal((await sync(TODAY,firstVisit.id)).results.find(x=>x.type===TODAY).status,'created');
    const [early] = await event(TODAY,firstVisit.id);
    assert.match(early.body_ko,/2028-06-10 02:50/);
    assert.ok((await openCards(2)).includes(early.id));
    await setClock(db,at('03:00'));
    assert.ok(!(await openCards(2)).includes(early.id),'the previous day cannot reappear before the rollover sweep');
    await sweep();
    await sync(TODAY,firstVisit.id);
    assert.equal((await event(TODAY,firstVisit.id))[0].status,'resolved');
    await setClock(db,at('03:17'));
    assert.equal((await sweep()).items.some(x=>x.type===TODAY && x.subject===futureLegacy.id),true);
    await sync(TODAY,futureLegacy.id);
    const [daily] = await event(TODAY,futureLegacy.id);
    const expected = (await rpc(service,'notification_policy_list_v1',[2])).types.find(type=>type.code===TODAY).matchedUserIds;
    assert.deepEqual(await recipients(daily.id),expected);
    const move = visit => rpc(service,'reservation_update_v1',[9,futureLegacy.id,visit.version,JSON.stringify({reservedAt:visit.at})]);
    const moved = await move({version:futureLegacy.version,at:at('18:00','2028-06-11')});
    assert.equal(moved.status,'ok');
    await sync(TODAY,futureLegacy.id);
    assert.equal((await event(TODAY,futureLegacy.id))[0].status,'resolved');
    assert.equal((await move({version:moved.reservation.version,at:at('18:10')})).status,'ok');
    await sync(TODAY,futureLegacy.id);
    assert.deepEqual((await event(TODAY,futureLegacy.id)).map(e=>[e.id,e.status]),[[daily.id,'open']]);
  });

  await t.test('concurrent auto delivery, per-recipient daily suppression, status, source recheck, no PII', async () => {
    await setClock(db,at('04:00'));
    await db.query(`update notification_private.policies set rules='{"groups":[],"userIds":[2,10,11,12]}' where type_code=$1`,[NEW]);
    const entry = data('auto',{message_at:at('03:59')});
    const unassignable = {tableNames:['3']};
    const deliveries = await Promise.all([auto(entry,at('21:00'),service,unassignable),auto(entry,at('21:00'),other,unassignable)]);
    assert.deepEqual(deliveries.map(d=>d.status).sort(),['duplicate','stored']);
    const id = deliveries[0].inboxId;
    const reservation = await byInbox(id);
    assert.equal(reservation.status,'pending');
    await Promise.all([sync(NEW,reservation.id),sync(TODAY,reservation.id,other)]);
    await sync(TODAY,reservation.id);
    await sync(REVIEW,id);
    const [n] = await event(NEW,reservation.id);
    const [d] = await event(TODAY,reservation.id);
    assert.deepEqual(await recipients(n.id),[2]);
    assert.ok((await recipients(d.id)).includes(9));
    assert.ok((await recipients(d.id)).includes(2));
    assert.ok(!(await openCards(2)).includes(d.id));
    assert.ok((await openCards(9)).includes(d.id));
    assert.match(n.body_ko,/21:00 · 4명\n미배정 · 확인 대기/);
    assert.match(n.body_vi,/Chưa xếp bàn · Chờ xác nhận/);
    assert.doesNotMatch(JSON.stringify(n),/SYNTHETIC-PRIVATE|offline-group/);
    assert.equal((await event(REVIEW,id)).length,0);
    const before = await rpc(service,'notification_unread_count_v1',[2]);
    assert.equal((await rpc(service,'notification_mark_read_v1',[2,n.id])).status,'ok');
    const after = await rpc(service,'notification_unread_count_v1',[2]);
    assert.equal(after.openCount,before.openCount);
    assert.equal(after.unreadCount,before.unreadCount-1);
    const current = async item => (await rows(`select notification_private.work_push_current(n.type_code,n.dedupe_key,n.subject_id,n.occurred_at) send
      from notification_private.notifications n where n.id=$1`,[item.id]))[0].send;
    assert.equal(await current(n),true);
    assert.equal(await current(d),false);
    assert.equal((await rpc(service,'reservation_transition_v1',[9,reservation.id,1,'cancelled','offline cancellation'])).status,'ok');
    assert.equal(await current(n),false);
    await sync(NEW,reservation.id);
    assert.equal((await event(NEW,reservation.id))[0].status,'resolved');
    assert.equal((await event(TODAY,reservation.id))[0].status,'resolved');
    assert.equal((await rpc(service,'notification_unread_count_v1',[2])).openCount,before.openCount-1);
    await auto(entry,at('21:15'));
    await sync(NEW,reservation.id);
    assert.equal((await event(NEW,reservation.id)).length,1);
  });

  await t.test('inbox classification, duplicate stays open, manual links and dismissal close, failed auto is isolated', async () => {
    await setClock(db,at('04:15'));
    let callback = 0;
    const persist = createZaloInboxPersist(async () => ({ rpc: async (_name,args) => ({data:await raw(args.p_entry),error:null}) }),
      undefined,undefined,() => { callback+=1; throw Error('isolated after-response failed'); });
    const first = await persist(data('needs-review',{message_at:at('04:14')}));
    assert.equal(first.status,'stored');
    assert.equal(callback,1);
    await sync(REVIEW,first.inboxId);
    assert.equal((await event(REVIEW,first.inboxId))[0].status,'open');
    assert.equal((await persist(data('needs-review',{message_at:at('04:14')}))).status,'duplicate');
    assert.equal(callback,1);
    await sync(REVIEW,first.inboxId);
    assert.equal((await event(REVIEW,first.inboxId))[0].status,'open');
    const linked = await add(at('23:00'),{sourceInboxId:first.inboxId});
    await sync(REVIEW,first.inboxId);
    await sync(TODAY,linked.id);
    assert.equal((await event(REVIEW,first.inboxId))[0].status,'resolved');
    assert.equal((await event(NEW,linked.id)).length,0);
    assert.equal((await event(TODAY,linked.id)).length,1);

    const invalid = await auto(data('failed-auto',{message_at:at('04:14')}),at('23:00'),service,{partySize:999});
    assert.equal(await byInbox(invalid.inboxId),undefined);
    await sync(REVIEW,invalid.inboxId);
    assert.equal((await event(REVIEW,invalid.inboxId))[0].status,'open');
    await rpc(service,'reservation_inbox_dismiss_v1',[9,invalid.inboxId,'handled']);
    await sync(REVIEW,invalid.inboxId);
    assert.equal((await event(REVIEW,invalid.inboxId))[0].status,'resolved');

    for (const [label, message, reviewed] of [
      ['change','예약 변경 부탁드립니다',true],['cancel','예약 취소 부탁드립니다',true],
      ['inquiry','Can we book a table?',false],['general','Thanks for today',false],
      ['multiple','신규 예약 두 건 부탁드립니다',false],['repeated','중복 예약입니다',false],
    ]) {
      const {inboxId} = await persist(data(label,{message_text:message,message_at:at('04:14')}));
      await sync(REVIEW,inboxId);
      assert.equal((await event(REVIEW,inboxId)).length,Number(reviewed),label);
      assert.equal(await byInbox(inboxId),undefined,label);
    }
    await sync(REVIEW,oldSource.inboxId);
    assert.equal((await event(REVIEW,oldSource.inboxId)).length,0);
  });

  await t.test('new OFF falls back to daily delivery, future registration expires at rollover', async () => {
    await setClock(db,at('04:20'));
    await setPolicy(NEW,false,false,false);
    const entry = await auto(data('new-off',{message_at:at('04:19')}),at('23:15'));
    const off = await byInbox(entry.inboxId);
    await sync(TODAY,off.id);
    assert.equal((await event(NEW,off.id)).length,0);
    assert.equal((await recipients((await event(TODAY,off.id))[0].id)).includes(2),true);
    await setPolicy(NEW,true,true,true,at('04:20'));
    await setClock(db,at('04:22'));
    const saved = await auto(data('future',{message_at:at('04:21')}),at('21:00','2028-06-11'));
    const upcoming = await byInbox(saved.inboxId);
    await sync(NEW,upcoming.id);
    assert.equal((await event(NEW,upcoming.id)).length,1);
    assert.equal((await event(TODAY,upcoming.id)).length,0);
    await setClock(db,at('03:17','2028-06-11'));
    await sweep();
    await sync(TODAY,upcoming.id);
    assert.equal((await event(NEW,upcoming.id))[0].status,'resolved');
    assert.equal((await event(TODAY,upcoming.id))[0].status,'open');
  });

  await t.test('arrival, completion, no-show and inbox privacy removal close the existing cards', async () => {
    const day = '2028-06-11';
    await setClock(db,at('04:00',day));
    const arrive = await add(at('12:00',day));
    const absent = await add(at('13:00',day));
    const transition = async (r,status) => {
      const result = await rpc(service,'reservation_transition_v1',[9,r.id,r.version,status,null]);
      assert.equal(result.status,'ok');
      return result.reservation;
    };
    for (const [reservation, status] of [[arrive,'arrived'],[absent,'no_show']]) {
      const confirmed = await transition(reservation,'confirmed');
      await sync(TODAY,confirmed.id);
      assert.match((await event(TODAY,confirmed.id))[0].body_ko,/확정/);
      const finished = await transition(confirmed,status);
      await sync(TODAY,finished.id);
      if (status==='arrived') await transition(finished,'completed');
      await sync(TODAY,finished.id);
      assert.deepEqual((await event(TODAY,finished.id)).map(n=>n.status),['resolved']);
    }
    const hidden = await raw(data('privacy-purge',{notification_review_intent:'cancel',message_at:at('03:59',day)}));
    await sync(REVIEW,hidden.inboxId);
    await db.query(`update reservation_private.inbox set pii_purged_at=public.qa_now(),chat_id=null,message_id=null,
      sender_id=null,sender_name=null,message_text=null,raw_payload=null,raw_body=null where id=$1`,[hidden.inboxId]);
    await sync(REVIEW,hidden.inboxId);
    assert.equal((await event(REVIEW,hidden.inboxId))[0].status,'resolved');
  });

  await t.test('shared Push queue guards duplicate claims, source, SALES, ALL and device preferences', async () => {
    const day = '2028-06-11';
    await setClock(db,at('04:02',day));
    const device = ['d'.repeat(43),1,'n'.repeat(22),1000,1001];
    const session = [2,1_790_000_000,at('04:02','2028-07-01')];
    const sub = await rpc(service,'notification_push_subscribe_v1',[
      ...session,'https://fcm.googleapis.com/fcm/send/reservation-fixture','B'+'A'.repeat(86),'C'.repeat(22),'ko',null,...device,
    ]);
    assert.equal(sub.status,'ok');
    const review = async (id, minute) => {
      await setClock(db,at(minute,day));
      const delivery = await raw(data(id,{message_at:at(minute,day),notification_review_intent:'change'}));
      await sync(REVIEW,delivery.inboxId);
      const [n] = await event(REVIEW,delivery.inboxId);
      await db.query('update notification_private.push_deliveries set next_attempt_at=public.qa_now() where notification_id=$1',[n.id]);
      return { ...n, inboxId:delivery.inboxId };
    };
    const claim = async (id, client=service) => (await rpc(client,'notification_push_claim_v1',[id,20,90])).items;
    const ready = async delivery => (await rpc(service,'notification_push_device_preference_ready_v1',
      [delivery.deliveryId,delivery.claimToken])).send;
    const n = await review('push-claim','04:03');
    const claimed = (await Promise.all([claim(n.id),claim(n.id,other)])).flat();
    assert.equal(claimed.length,1);
    assert.equal(await ready(claimed[0]),true);
    await db.query("update notification_private.push_scopes set push_enabled=false where code='SALES'");
    assert.equal(await ready(claimed[0]),false);
    const paused = await review('sales-off','04:04');
    assert.equal((await claim(paused.id)).length,0);
    await db.query("update notification_private.push_scopes set push_enabled=true where code='SALES'");
    const d = await review('preference','04:05');
    const [deviceClaim] = await claim(d.id);
    assert.ok(deviceClaim);
    const pref = on => rpc(service,'notification_push_device_preferences_v1',[...session,...device,REVIEW,on]);
    assert.equal((await pref(false)).status,'ok');
    assert.equal(await ready(deviceClaim),false);
    assert.equal((await pref(true)).status,'ok');
    const source = await review('before-send-dismiss','04:08');
    const [sourceClaim] = await claim(source.id);
    assert.ok(sourceClaim);
    await rpc(service,'reservation_inbox_dismiss_v1',[9,source.inboxId,'offline']);
    assert.equal(await ready(sourceClaim),false);
    const global = await review('before-send-global','04:09');
    const [globalClaim] = await claim(global.id);
    assert.ok(globalClaim);
    await db.query("update notification_private.push_scopes set push_enabled=false where code='ALL'");
    assert.equal(await ready(globalClaim),false);
    assert.equal((await event(REVIEW,global.inboxId))[0].status,'open');
    await db.query("update notification_private.push_scopes set push_enabled=true where code='ALL'");
    const policy = await review('before-send-policy','04:10');
    const [policyClaim] = await claim(policy.id);
    assert.ok(policyClaim);
    await setPolicy(REVIEW,false,false,false,at('04:10',day));
    assert.equal(await ready(policyClaim),false);
  });

  await t.test('FIX-01-A: mark lock failures preserve writes and the existing sweep replays the exact facts', async () => {
    const day = '2028-06-12';
    const lock = await cluster.connect(null);
    await setClock(db,at('10:01',day));
    for (const type of types) await setPolicy(type,true,true,type!==TODAY,at('10:00',day));
    await sweep(); // The seed has run before the affected writes.
    const blocked = async fn => {
      await lock.query('begin');
      try {
        await lock.query('lock table notification_private.work_marks in access exclusive mode');
        return await fn();
      } finally { await lock.query('rollback'); }
    };
    const recover = async (type,id) => {
      for (let round=0; round<6; round+=1) {
        const items = (await sweep()).items.filter(item=>types.includes(item.type));
        for (const item of items) {
          const result = await sync(item.type,item.subject);
          assert.equal(result.status,'ok');
          assert.ok(result.results.every(entry=>!['retry','unknown'].includes(entry.status)));
          if (item.subject===id && (type===REVIEW ? item.type===REVIEW : [NEW,TODAY].includes(item.type))) return;
        }
      }
      assert.fail(`Existing sweeps did not recover ${type}:${id}`);
    };
    const readEvidence = () => rows(`select type_code,subject_id::int,edge,review_intent from
      notification_private.reservation_work_recovery order by id`);
    // Defer three different source operations at the actual relation lock, including the automatic
    // create event, a same-day manual booking and a classified review with its original intent.
    const [saved,manual,review] = await blocked(async () => [
      await auto(data('recover-auto',{message_at:at('10:01',day)}),at('19:30',day),service,{tableNames:['3']}),
      await add(at('20:00',day)),
      await raw(data('recover-review',{message_at:at('10:01',day),notification_review_intent:'change'})),
    ]);
    assert.equal(saved.status,'stored');
    assert.equal(review.status,'stored');
    const automatic = await byInbox(saved.inboxId);
    assert.equal(automatic.status,'pending');
    const evidence = await readEvidence();
    assert.ok(evidence.some(e=>e.type_code===NEW && e.subject_id===automatic.id && e.edge==='open'));
    assert.ok(evidence.some(e=>e.type_code===TODAY && e.subject_id===manual.id && e.edge==='open'));
    assert.ok(evidence.some(e=>e.type_code===REVIEW && e.subject_id===review.inboxId && e.review_intent==='change'));
    assert.equal((await rows(`select changes->>'notificationReviewIntent' intent from reservation_private.reservation_events
      where inbox_id=$1 and event_type='inbox_received'`,[review.inboxId]))[0].intent,'change');
    await setClock(db,at('10:02',day));
    await recover(NEW,automatic.id);
    await recover(TODAY,manual.id);
    await recover(REVIEW,review.inboxId);
    for (const [type,id] of [[NEW,automatic.id],[TODAY,manual.id],[REVIEW,review.inboxId]]) {
      assert.deepEqual((await event(type,id)).map(n=>n.status),['open']);
      await sync(type,id);
      assert.equal((await event(type,id)).length,1);
    }
    for (const [type,id] of [[NEW,automatic.id],[REVIEW,review.inboxId]]) {
      const [n] = await event(type,id);
      assert.equal(n.occurred_at.toISOString(),new Date(at('10:01',day)).toISOString());
      assert.equal((await rows('select count(*)::int n from notification_private.push_deliveries where notification_id=$1',[n.id]))[0].n,1);
    }
    assert.equal((await event(REVIEW,saved.inboxId)).length,0);
    const stale = await raw(data('recover-predates-activation',{
      message_at:at('09:59',day),notification_review_intent:'change',
    }));
    await sync(REVIEW,stale.inboxId);
    assert.deepEqual(await event(REVIEW,stale.inboxId),[]);
    const [updated,dismissed] = await blocked(async () => [
      await rpc(service,'reservation_update_v1',[9,manual.id,manual.version,JSON.stringify({partySize:6})]),
      await rpc(service,'reservation_inbox_dismiss_v1',[9,review.inboxId,'offline']),
    ]);
    assert.equal(updated.status,'ok');
    assert.equal(dismissed.status,'ok');
    await recover(TODAY,manual.id);
    assert.match((await event(TODAY,manual.id))[0].body_ko,/6명/);
    await recover(REVIEW,review.inboxId);
    assert.deepEqual((await event(REVIEW,review.inboxId)).map(n=>n.status),['resolved']);
    const cancellation = await blocked(()=>rpc(service,'reservation_transition_v1',[9,automatic.id,1,'cancelled','offline']));
    assert.equal(cancellation.status,'ok');
    await recover(NEW,automatic.id);
    for (const type of [NEW,TODAY]) assert.deepEqual((await event(type,automatic.id)).map(n=>n.status),['resolved']);
    assert.deepEqual(await readEvidence(),[]);
    t.diagnostic('ACCESS EXCLUSIVE on work_marks: auto/manual/Inbox writes committed, deferred facts replayed and cleared.');
  });

  await t.test('FIX-01-B: new occurrence failure backs off for both types, then commits before per-user fallback', async () => {
    const day = '2028-06-12';
    await setClock(db,at('11:02',day));
    await setPolicy(NEW,true,true,true,at('11:01',day));
    const {inboxId} = await auto(data('retry-before-daily',{message_at:at('11:02',day)}),at('21:00',day),service,{tableNames:['3']});
    const booking = await byInbox(inboxId);
    const [{definition}] = await rows(`select pg_get_functiondef('notification_private.reservation_work_eval(text,bigint)'::regprocedure) definition`);
    const injected = definition.replace("  state := 'clear';",`  if p_type = 'reservations.zalo_registered'
      and current_setting('qa.reservation_unknown',true) = 'on' then
      state := 'unknown'; return next; return;
    end if;
    state := 'clear';`);
    assert.notEqual(injected,definition);
    await db.query(injected);
    try {
      await service.query("set qa.reservation_unknown='on'");
      const undecided = await sync(TODAY,booking.id);
      assert.deepEqual(undecided.results.map(r=>[r.type,r.status]),[[NEW,'unknown']]);
      assert.deepEqual(await event(TODAY,booking.id),[]);
    } finally {
      await service.query('reset qa.reservation_unknown');
      await db.query(definition);
    }
    const lock = await cluster.connect(null);
    await lock.query('begin');
    try {
      await lock.query('select 1 from notification_private.policies where type_code=$1 for update',[NEW]);
      const failed = await sync(TODAY,booking.id);
      assert.deepEqual(failed.results.map(r=>[r.type,r.status]),[[NEW,'retry']]);
    } finally { await lock.query('rollback'); }
    assert.deepEqual(await event(NEW,booking.id),[]);
    assert.deepEqual(await event(TODAY,booking.id),[]);
    assert.ok(!(await sweep(20,[NEW,TODAY])).items.some(item=>item.subject===booking.id));
    await setClock(db,at('11:04',day));
    assert.ok((await sweep(20,[NEW,TODAY])).items.some(item=>item.subject===booking.id));
    const decision = await sync(NEW,booking.id);
    assert.deepEqual(decision.results.map(r=>[r.type,r.status]),[[NEW,'created'],[TODAY,'created']]);
    const [n] = await event(NEW,booking.id);
    const [d] = await event(TODAY,booking.id);
    assert.ok((await openCards(2)).includes(n.id));
    assert.ok(!(await openCards(2)).includes(d.id));
    assert.ok((await openCards(9)).includes(d.id));
    await setPolicy(NEW,false,false,false,at('11:04',day));
    await setClock(db,at('11:05',day));
    const next = await auto(data('retry-policy-disabled',{message_at:at('11:05',day)}),at('21:15',day),service,{tableNames:['3']});
    const off = await byInbox(next.inboxId);
    await sync(TODAY,off.id);
    assert.deepEqual(await event(NEW,off.id),[]);
    assert.ok((await openCards(2)).includes((await event(TODAY,off.id))[0].id));
  });

  await t.test('FIX-01-C: live APP coverage switches independently without a new card, scan or Push', async () => {
    const day = '2028-06-12';
    const booking = await byInbox((await rows("select id::int from reservation_private.inbox where message_id='retry-before-daily'"))[0].id);
    const [n] = await event(NEW,booking.id);
    const [d] = await event(TODAY,booking.id);
    const readIds = async user => (await openCards(user)).filter(id=>id===n.id || id===d.id);
    assert.deepEqual(await readIds(2),[d.id]); // Type OFF since the preceding scenario.
    assert.deepEqual(await readIds(9),[d.id]);
    assert.deepEqual(await readIds(12),[]);
    const start = (await rpc(service,'notification_unread_count_v1',[2])).openCount;
    assert.equal((await rpc(service,'notification_mark_read_v1',[2,d.id])).status,'ok');
    await setPolicy(NEW,true,true,true,at('11:05',day));
    assert.deepEqual(await readIds(2),[n.id]);
    assert.deepEqual(await readIds(9),[d.id]);
    assert.equal((await rpc(service,'notification_unread_count_v1',[2])).openCount,start);
    assert.equal((await rpc(service,'notification_mark_read_v1',[2,d.id])).status,'not_found');
    assert.equal((await rpc(service,'notification_push_open_v1',[2,d.id])).status,'not_found');
    await setPolicy(NEW,true,false,true,at('11:05',day));
    assert.deepEqual(await readIds(2),[d.id]);
    assert.ok((await rows('select read_at from notification_private.recipients where user_id=2 and notification_id=$1',[d.id]))[0].read_at);
    const move = async (version,date) => (await rpc(service,'reservation_update_v1',[
      9,booking.id,version,JSON.stringify({reservedAt:at('21:30',date)}),
    ])).reservation;
    const moved = await move(1,'2028-06-13');
    await sync(TODAY,booking.id);
    assert.deepEqual(await readIds(2),[]);
    await move(moved.version,day);
    await sync(TODAY,booking.id);
    assert.deepEqual(await readIds(2),[d.id]);
    await setPolicy(NEW,true,true,true,at('11:05',day));
    assert.deepEqual(await readIds(2),[n.id]);
    await db.query("update notification_private.policies set rules='{\"groups\":[],\"userIds\":[8]}' where type_code=$1",[NEW]);
    assert.deepEqual(await readIds(2),[d.id]);
    await db.query("update notification_private.policies set rules='{\"groups\":[],\"userIds\":[2]}' where type_code=$1",[NEW]);
    assert.deepEqual(await readIds(2),[n.id]);
    assert.deepEqual((await event(TODAY,booking.id)).map(item=>item.id),[d.id]);
    assert.deepEqual((await event(NEW,booking.id)).map(item=>item.id),[n.id]);
    assert.equal((await rows('select count(*)::int n from notification_private.push_deliveries where notification_id=$1',[d.id]))[0].n,0);
  });

  await t.test('FIX-02: closure keeps hidden unread daily cards out of history and preserves displayed cards', async () => {
    const day = '2028-06-14';
    const list = async (user,filter) => (await rpc(service,'notification_list_v1',[user,filter,null,50])).items.map(n=>n.id);
    const counts = user => rpc(service,'notification_unread_count_v1',[user]);
    const newPolicy = async (enabled, userIds) => {
      const [{revision}] = await rows('select revision from notification_private.policies where type_code=$1',[NEW]);
      const result = await rpc(service,'notification_policy_update_v1',[2,NEW,revision,
        JSON.stringify({enabled,inAppEnabled:enabled,pushEnabled:false,rules:{groups:[],userIds}})]);
      assert.equal(result.status,'ok');
    };
    await setClock(db,at('11:00',day));
    await setPolicy(TODAY,true,true,false,at('10:59',day));
    await newPolicy(true,[2,8]);
    await setClock(db,at('11:01',day));
    const saved = await auto(data('fix02-closed-hidden',{message_at:at('11:01',day)}),at('19:00',day),service,{tableNames:['3']});
    const visit = await byInbox(saved.inboxId);
    await sync(TODAY,visit.id);
    const [n] = await event(NEW,visit.id), [d] = await event(TODAY,visit.id);
    assert.ok((await list(2,'unread')).includes(n.id));
    for (const filter of ['all','open','unread','resolved']) assert.ok(!(await list(2,filter)).includes(d.id),filter);
    assert.ok((await list(9,'open')).includes(d.id));
    assert.equal((await rpc(service,'notification_mark_read_v1',[9,d.id])).status,'ok');
    const readAt = async user => (await rows('select read_at from notification_private.recipients where user_id=$1 and notification_id=$2',[user,d.id]))[0].read_at;
    const originalRead = await readAt(9);
    assert.ok(originalRead);
    // An earlier eligible fallback period for just one user survives as unread history.
    await setClock(db,at('11:02',day));
    await newPolicy(true,[2]);
    assert.ok((await list(8,'unread')).includes(d.id));
    await setClock(db,at('11:03',day));
    await newPolicy(true,[2,8]);
    assert.ok(!(await list(8,'open')).includes(d.id));
    const before = await counts(2);
    await setClock(db,at('11:04',day));
    assert.equal((await rpc(service,'reservation_transition_v1',[9,visit.id,1,'cancelled','offline'])).status,'ok');
    await sync(TODAY,visit.id);
    assert.deepEqual((await event(TODAY,visit.id)).map(row=>[row.id,row.status]),[[d.id,'resolved']]);
    assert.ok((await list(2,'resolved')).includes(n.id));
    for (const filter of ['all','unread','resolved']) assert.ok(!(await list(2,filter)).includes(d.id),filter);
    const after = await counts(2);
    assert.equal(after.unreadCount,before.unreadCount);
    assert.equal(after.openCount,before.openCount-1);
    assert.ok((await list(8,'unread')).includes(d.id));
    assert.ok((await list(9,'resolved')).includes(d.id));
    assert.ok(!(await list(9,'unread')).includes(d.id));
    assert.deepEqual(await readAt(9),originalRead);
    assert.equal(await readAt(2),null);
    assert.equal((await rpc(service,'notification_mark_read_v1',[2,d.id])).status,'not_found');
    assert.equal((await rpc(service,'notification_push_open_v1',[2,d.id])).status,'not_found');

    await setClock(db,at('11:05',day));
    await newPolicy(false,[2,8]);
    assert.ok(!(await list(2,'resolved')).includes(d.id),'later policy changes cannot unhide a closed shadow card');
    const off = await auto(data('fix02-off-fallback',{message_at:at('11:05',day)}),at('20:00',day),service,{tableNames:['3']});
    const fallback = await byInbox(off.inboxId);
    await sync(TODAY,fallback.id);
    assert.deepEqual(await event(NEW,fallback.id),[]);
    const [fallbackCard] = await event(TODAY,fallback.id);
    assert.ok((await list(2,'unread')).includes(fallbackCard.id));
    assert.equal((await rpc(service,'reservation_transition_v1',[9,fallback.id,1,'cancelled','offline'])).status,'ok');
    await sync(TODAY,fallback.id);
    await newPolicy(true,[2,8]);
    assert.ok((await list(2,'resolved')).includes(fallbackCard.id));
    assert.ok((await list(2,'unread')).includes(fallbackCard.id));
  });

  const newOnMs = await timings(() => sweep());
  await db.query(`insert into reservation_private.reservations(customer_name,party_size,created_by,updated_by,reserved_at,business_date)
    select 'synthetic archive', 1, 9, 9, '2027-01-01 12:00+07'::timestamptz - (i || ' minutes')::interval, '2027-01-01'
    from generate_series(1,20000) i; analyze reservation_private.reservations;`);
  const [{ 'QUERY PLAN': plan }] = await rows(`explain (analyze,buffers,format json) select r.id
    from reservation_private.reservations r where r.business_date = '2028-06-12'
      and r.status in ('pending','confirmed') and r.pii_purged_at is null`);
  assert.match(JSON.stringify(plan),/reservations_business_date_idx/);
  await db.query(`insert into notification_private.work_marks(type_code,subject_id,edge)
    select 'inventory.low_stock', 10000+i,'change' from generate_series(1,24) i;
    insert into notification_private.work_marks(type_code,subject_id,edge)
    select 'reservations.inbox_review', 30000+i,'change' from generate_series(1,24) i;`);
  const busy = (await sweep()).items;
  assert.equal(busy.length,20);
  assert.ok(busy.filter(x => x.type.startsWith('reservations.')).length <= 4);
  assert.ok(busy.filter(x => x.type === 'inventory.low_stock').length >= 16);
  t.diagnostic(JSON.stringify({ medianMs: { before:oldWorkMs,installedOff:newOffMs,enabledSteady:newOnMs },
    repetitions:15, currentDayProbe:plan, loadedCandidates:busy.length }));
});
