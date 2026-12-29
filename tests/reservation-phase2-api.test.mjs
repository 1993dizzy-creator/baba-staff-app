import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadTs, authHarness, nextMock } from './helpers/sales-auth-harness.mjs';
import { fixture, rpc, json, create, ingest, queryRows } from './helpers/reservation-hardening-fixture.mjs';
import * as policy from '../lib/reservations/policy.ts';
import * as dto from '../lib/reservations/dto.ts';
import * as types from '../lib/reservations/types.ts';
import * as time from '../lib/common/business-time.ts';
import * as zalo from '../lib/zalo/webhook-poc.ts';

const order={reservation_list_v1:['p_actor_user_id','p_business_date_from','p_business_date_to','p_statuses'],
  reservation_get_v1:['p_actor_user_id','p_reservation_id','p_reveal_contact'],
  reservation_create_v1:['p_actor_user_id','p_input'],reservation_update_v1:['p_actor_user_id','p_reservation_id','p_expected_version','p_input'],
  reservation_transition_v1:['p_actor_user_id','p_reservation_id','p_expected_version','p_to_status','p_reason'],
  reservation_link_table_v1:['p_actor_user_id','p_reservation_id','p_expected_version','p_table_id'],
  reservation_link_table_review_v1:['p_actor_user_id','p_reservation_id','p_expected_version','p_table_id','p_review_token'],
  reservation_release_table_v1:['p_actor_user_id','p_reservation_id','p_expected_version','p_link_id','p_reason'],
  reservation_inbox_list_v1:['p_actor_user_id','p_statuses','p_business_date_from','p_business_date_to','p_limit'],
  reservation_inbox_get_v1:['p_actor_user_id','p_inbox_id'],reservation_inbox_dismiss_v1:['p_actor_user_id','p_inbox_id','p_note'],
  reservation_inbox_reprocess_v1:['p_actor_user_id','p_inbox_id','p_entry']};
function harness(db) {
  const h=authHarness();const calls=[];let override;
  const api=loadTs('lib/reservations/server-api.ts',{'server-only':{},'next/server':nextMock,'@/lib/auth/server-auth':h.auth,
    '@/lib/pos/cukcuk/open-orders-scope':{openOrdersScope:()=>`${'a'.repeat(64)}:branch-fixture`},
    '@/lib/notifications/work':{scheduleWorkNotificationSweep:()=>{}},
    '@/lib/common/business-time':time,'@/lib/zalo/webhook-poc':zalo,'./policy.ts':policy,'./dto.ts':dto,'./types.ts':types,
    '@/lib/supabase/server':{supabaseServer:{rpc:async(name,args)=>{
      calls.push([name,args]);
      if(override) return override(name,args);
      try { return {data:await rpc(db,name,order[name].map(key=> ['p_input','p_entry'].includes(key) ? json(args[key]) : args[key])),error:null}; }
      catch(e) { return {data:null,error:{code:e.code,message:e.message}}; }
    }}}});
  return {h,calls,setOverride(v){override=v;},request:async(action,{id,query='',body,method}={})=>{
    const req=new Request('https://offline.invalid/api/tables/reservations'+(id?'/'+id:'')+query,
      {method:method??(body===undefined?'GET':'POST'),...(body!==undefined?{body:JSON.stringify(body)}:{})});
    const response=await api.reservationsApi(req,id?{params:Promise.resolve({id:String(id)})}:undefined,action);
    return {response,body:await response.json()};
  }};
}
function login(h,id,role) {h.h.setActor({id,role,is_active:true,app_login_enabled:true});h.h.sign(id);}
const key=n=>`${String(n).padStart(8,'0')}-1111-4111-8111-111111111111`;
const payload=extra=>({customerName:'SYNTHETIC PRIVATE NAME',customerContact:'SYNTHETIC PRIVATE CONTACT',note:'SYNTHETIC PRIVATE NOTE',
  partySize:4,durationMinutes:120,reservedAt:'2026-11-15T19:00:00+07:00',requestKey:key(1),...extra});

test('POS correction on the existing assignment route checks the session and scopes the input', async () => {
  const old = process.env.BABA_SESSION_SECRET;
  process.env.BABA_SESSION_SECRET = 'offline-phase-two-session-secret-32-characters';
  try {
    const h = harness(null);
    const body = { expectedVersion: 2, posAction: 'link', orderId: ' ORDER-A ', actorUserId: 1, scope: 'invalid' };
    login(h, 5, 'staff');
    assert.equal((await h.request('assign', { id: 1, body })).response.status, 403);
    login(h, 4, 'leader');
    assert.equal((await h.request('assign', { id: 1, body: { ...body, tableId: policy.reservationTables[0].id } })).response.status, 400);
    assert.equal(h.calls.length, 0);
    h.setOverride(() => ({ data: { status: 'pos_order_conflict' }, error: null }));
    assert.equal((await h.request('assign', { id: 1, body })).response.status, 409);
    assert.deepEqual(h.calls, [['reservation_pos_link_v1', {
      p_actor_user_id: 4, p_reservation_id: 1, p_expected_version: 2,
      p_scope: `${'a'.repeat(64)}:branch-fixture`, p_action: 'link', p_order_id: 'order-a',
    }]]);
    h.setOverride(() => ({ data: null, error: { code: '40001' } }));
    assert.equal((await h.request('assign', { id: 1, body: { expectedVersion: 2, posAction: 'unlink' } })).response.status, 409);
  } finally {
    if (old === undefined) delete process.env.BABA_SESSION_SECRET;
    else process.env.BABA_SESSION_SECRET = old;
  }
});

test('create supplies the new default on the old DB and only a manager can acknowledge a current overlap',async()=>{
  const old=process.env.BABA_SESSION_SECRET;process.env.BABA_SESSION_SECRET='offline-phase-two-session-secret-32-characters';
  const db=await fixture();
  try {
    const h=harness(db);login(h,4,'leader');
    const first=(await h.request('create',{body:payload({durationMinutes:undefined})})).body.reservation;
    assert.equal(first.durationMinutes,150);
    const tableId=policy.reservationTables[0].id;
    assert.equal((await h.request('assign',{id:first.id,body:{expectedVersion:first.version,tableId}})).response.status,200);
    const second=(await h.request('create',{body:payload({requestKey:key(11)})})).body.reservation;
    const assign={expectedVersion:second.version,tableId};
    assert.equal((await h.request('assign',{id:second.id,body:assign})).body.reviewToken,undefined);
    await db.exec(readFileSync('supabase/migrations/20261224133143_reservation_duration_and_overlap_review.sql','utf8'));
    const conflict=await h.request('assign',{id:second.id,body:assign});
    assert.equal(conflict.response.status,409);
    assert.match(conflict.body.reviewToken,/^[a-f0-9]{64}$/);
    assert.deepEqual(Object.keys(conflict.body.conflicts[0]),['reservationId','status','from','to']);
    login(h,5,'staff');
    assert.equal((await h.request('assign',{id:second.id,body:{...assign,reviewToken:conflict.body.reviewToken}})).response.status,403);
    login(h,4,'leader');
    assert.equal((await h.request('assign',{id:second.id,body:{...assign,reviewToken:conflict.body.reviewToken}})).response.status,200);
  } finally { await db.close(); if(old===undefined)delete process.env.BABA_SESSION_SECRET;else process.env.BABA_SESSION_SECRET=old; }
});

test('all five roles list/detail via signed session; Staff minimum DTO remains safe even if RPC includes unexpected private fields',async()=>{
  const old=process.env.BABA_SESSION_SECRET;process.env.BABA_SESSION_SECRET='offline-phase-two-session-secret-32-characters';
  const db=await fixture();
  try {
    const r=await create(db,payload({requestKey:undefined}));const h=harness(db);
    for(const [id,role] of [[1,'owner'],[2,'master'],[3,'manager'],[4,'leader'],[5,'staff']]) {
      login(h,id,role);
      const beforeHomeRead = h.calls.length;
      const homeList = await h.request('list');
      assert.equal(homeList.response.status,200);
      assert.deepEqual(h.calls.slice(beforeHomeRead), [['reservation_list_v1', {
        p_actor_user_id: id, p_business_date_from: homeList.body.today, p_business_date_to: homeList.body.today, p_statuses: null,
      }]]);
      const list=await h.request('list',{query:'?from=2026-11-15&to=2026-11-15'});
      assert.equal(list.response.status,200,role);assert.equal(list.body.tables.length,27);
      assert.equal(list.body.permissions.manage,role!=='staff');
      const detail=await h.request('detail',{id:r.id});assert.equal(detail.response.status,200);
      if(role==='staff') {
        assert.ok(!JSON.stringify(list.body).includes('SYNTHETIC PRIVATE'));
        assert.ok(!JSON.stringify(detail.body).includes('SYNTHETIC PRIVATE'));
        for(const field of ['customerName','customerContact','note','cancelReason']) assert.ok(!(field in detail.body.reservation));
        assert.equal((await h.request('detail',{id:r.id,query:'?reveal=1'})).response.status,403);
      } else assert.equal(detail.body.reservation.customerName,'SYNTHETIC PRIVATE NAME');
      assert.equal(list.response.headers.get('Cache-Control'),'private, no-store');
    }
    login(h,5,'staff');
    h.setOverride(()=>({data:{status:'ok',reservation:{...r,...payload({}),secret:'SYNTHETIC PRIVATE HIDDEN'},
      events:[{id:1,type:'reservation_updated',fromStatus:'pending',toStatus:'pending',actorUserId:4,createdAt:'2026-11-14T12:00:00Z',changes:{reason:'SYNTHETIC PRIVATE HISTORY'}}],
      tableHistory:[],secret:'SYNTHETIC PRIVATE HIDDEN'},error:null}));
    assert.ok(!JSON.stringify((await h.request('detail',{id:r.id})).body).includes('SYNTHETIC PRIVATE'));
  }finally{await db.close();if(old===undefined)delete process.env.BABA_SESSION_SECRET;else process.env.BABA_SESSION_SECRET=old;}
});

test('unauthenticated, forged, inactive, blocked and unknown roles are rejected before any RPC; Staff cannot mutate or read Inbox',async()=>{
  const old=process.env.BABA_SESSION_SECRET;process.env.BABA_SESSION_SECRET='offline-phase-two-session-secret-32-characters';const db=await fixture();
  try {
    const h=harness(db);
    for(const action of ['list','detail','create','update','transition','assign','release','inboxList','inboxDetail','dismiss','reprocess']) {
      assert.equal((await h.request(action,{id:1})).response.status,401);
    }
    h.h.setToken('forged');assert.equal((await h.request('list')).response.status,401);
    for(const flags of [{is_active:false},{app_login_enabled:false}]) {
      login(h,5,'staff');h.h.setActor(flags);assert.equal((await h.request('list')).response.status,401);
    }
    assert.equal(h.calls.length,0);
    login(h,8,'outsider');assert.equal((await h.request('list')).response.status,403);
    login(h,5,'staff');
    for(const action of ['create','update','transition','assign','release','inboxList','inboxDetail','dismiss','reprocess']) {
      assert.equal((await h.request(action,{id:1,body:{actorUserId:1,role:'owner'}})).response.status,403,action);
    }
    assert.equal(h.calls.length,0);
  }finally{await db.close();if(old===undefined)delete process.env.BABA_SESSION_SECRET;else process.env.BABA_SESSION_SECRET=old;}
});

test('create, edit, reveal audit, transitions and assignment use formal RPCs; request actor ignored, stale and time conflicts return safe 409',async()=>{
  const old=process.env.BABA_SESSION_SECRET;process.env.BABA_SESSION_SECRET='offline-phase-two-session-secret-32-characters';const db=await fixture();
  try {
    const h=harness(db);login(h,4,'leader');
    const made=await h.request('create',{body:payload({p_actor_user_id:1,actorUserId:1,role:'owner'})});
    assert.equal(made.response.status,200);assert.equal(h.calls[0][1].p_actor_user_id,4);
    assert.ok(!('actorUserId' in h.calls[0][1].p_input));assert.ok(!('customerContact' in made.body.reservation));
    const id=made.body.reservation.id;
    assert.equal((await h.request('create',{body:payload({})})).body.duplicateRequest,true);
    assert.equal((await h.request('update',{id,body:{expectedVersion:1,partySize:8}})).response.status,200);
    assert.equal((await h.request('update',{id,body:{expectedVersion:1,partySize:9}})).response.status,409);
    const viewed=await h.request('detail',{id,query:'?reveal=1'});
    assert.equal(viewed.body.reservation.customerContact,'SYNTHETIC PRIVATE CONTACT');
    assert.equal((await queryRows(db,"select count(*)::int n from reservation_private.reservation_events where event_type='contact_viewed'"))[0].n,1);
    const assigned=await h.request('assign',{id,body:{expectedVersion:2,tableId:policy.reservationTables[0].id}});
    assert.equal(assigned.response.status,200);
    const second=await h.request('create',{body:payload({requestKey:key(2)})});
    const clash=await h.request('assign',{id:second.body.reservation.id,body:{expectedVersion:1,tableId:policy.reservationTables[0].id}});
    assert.equal(clash.response.status,409);assert.equal(clash.body.conflictReservationId,id);
    assert.ok(!JSON.stringify(clash.body).includes('SYNTHETIC PRIVATE'));
    assert.equal((await h.request('release',{id,body:{expectedVersion:3,linkId:assigned.body.reservation.tables[0].linkId,reason:'synthetic'}})).response.status,200);
    assert.equal((await h.request('transition',{id,body:{expectedVersion:4,toStatus:'cancelled',reason:'synthetic reason'}})).response.status,200);
  }finally{await db.close();if(old===undefined)delete process.env.BABA_SESSION_SECRET;else process.env.BABA_SESSION_SECRET=old;}
});

test('strict HTTP validation: versions, calendar dates, offset, UUID membership and 93-day ranges',async()=>{
  const old=process.env.BABA_SESSION_SECRET;process.env.BABA_SESSION_SECRET='offline-phase-two-session-secret-32-characters';const db=await fixture();
  try {
    const h=harness(db);login(h,4,'leader');
    for(const body of [payload({partySize:0}),payload({partySize:'2'}),payload({reservedAt:'2026-02-31T19:00:00+07:00'}),
      payload({reservedAt:'2026-11-15T19:00:00'}),payload({requestKey:undefined}),payload({customerName:' '}),payload({note:'x'.repeat(1001)})]) {
      assert.equal((await h.request('create',{body})).response.status,400);
    }
    for(const expectedVersion of [undefined,null,0,-1,1.5,'1']) for(const action of ['update','transition','assign','release']) {
      assert.equal((await h.request(action,{id:1,body:{expectedVersion}})).response.status,400);
    }
    assert.equal((await h.request('assign',{id:1,body:{expectedVersion:1,tableId:'BAR1'}})).response.status,400);
    assert.equal((await h.request('assign',{id:1,body:{expectedVersion:1,tableId:'00000000-0000-0000-0000-000000000000'}})).response.status,400);
    for(const query of ['?from=2026-02-31&to=2026-03-01','?from=2026-11-15&to=2026-11-14','?from=2026-01-01&to=2026-12-31','?status=unknown']) {
      assert.equal((await h.request('list',{query})).response.status,400);
    }
    assert.equal(h.calls.length,0);
    assert.equal(policy.localVisit('2026-11-15','02:59'),'2026-11-15T02:59:00+07:00');
    assert.equal(time.getBusinessDate(new Date(policy.localVisit('2026-11-15','02:59'))),'2026-11-14');
    assert.equal(time.getBusinessDate(new Date(policy.localVisit('2026-11-15','03:00'))),'2026-11-15');
    assert.equal(policy.monthWindow('2026-11').days.length,42);
  }finally{await db.close();if(old===undefined)delete process.env.BABA_SESSION_SECRET;else process.env.BABA_SESSION_SECRET=old;}
});

test('Inbox review, candidate linking and duplicate policy; reprocess trusts server raw only and requires allowlist',async()=>{
  const old=process.env.BABA_SESSION_SECRET,oldAllowed=process.env.ZALO_BOT_WEBHOOK_POC_ALLOWED_GROUP_IDS;
  process.env.BABA_SESSION_SECRET='offline-phase-two-session-secret-32-characters';const db=await fixture();
  try {
    const h=harness(db);login(h,4,'leader');const msg=await ingest(db);
    const list=await h.request('inboxList',{query:'?from=2020-01-01&to=2020-01-02'});assert.equal(list.response.status,200);
    const original=await h.request('inboxDetail',{id:msg.inboxId});
    assert.equal(original.body.item.originalText,'synthetic original');assert.ok(!('rawPayload' in original.body.item));
    assert.equal(original.body.processingHistoryAvailable,false);
    const sourced = await h.request('create',{body:payload({sourceInboxId:msg.inboxId})});
    assert.equal(sourced.response.status,200);
    assert.equal(sourced.body.reservation.source,'zalo');
    assert.ok(!('sourceInboxId' in sourced.body.reservation));
    assert.equal((await h.request('create',{body:payload({requestKey:key(2),sourceInboxId:msg.inboxId})})).body.code,'source_conflict');
    const linked=await h.request('inboxDetail',{id:msg.inboxId});assert.equal(linked.body.linkedReservations.length,1);
    assert.equal(linked.body.linkedReservations[0].reservation.source,'zalo');
    assert.ok(!JSON.stringify(linked.body.linkedReservations).includes('"sourceInboxId"'));
    const reservations = await h.request('list',{query:'?from=2026-11-15&to=2026-11-15'});
    assert.equal(reservations.body.items.find(r=>r.id===sourced.body.reservation.id)?.source,'zalo');
    login(h,5,'staff');
    assert.ok(!('source' in (await h.request('detail',{id:sourced.body.reservation.id})).body.reservation));
    login(h,4,'leader');
    const bad=await ingest(db,{status:'quarantined',quarantine_reason:'unknown_event_shape',chat_id:null,message_id:null,message_text:null,payload_sha256:'b'.repeat(64),raw_payload:{unrecognized:'synthetic'}});
    assert.equal((await h.request('inboxDetail',{id:bad.inboxId})).body.item.originalText,JSON.stringify({unrecognized:'synthetic'}));
    delete process.env.ZALO_BOT_WEBHOOK_POC_ALLOWED_GROUP_IDS;
    assert.equal((await h.request('reprocess',{id:bad.inboxId,body:{rawPayload:payload({})}})).body.code,'allowlist_unset');
    process.env.ZALO_BOT_WEBHOOK_POC_ALLOWED_GROUP_IDS='synthetic-allowed';
    assert.equal((await h.request('reprocess',{id:bad.inboxId,body:{p_entry:{status:'received'}}})).body.item.status,'quarantined');
    assert.equal((await h.request('dismiss',{id:bad.inboxId,body:{note:'synthetic review'}})).body.item.status,'dismissed');
  }finally{await db.close();if(old===undefined)delete process.env.BABA_SESSION_SECRET;else process.env.BABA_SESSION_SECRET=old;
    if(oldAllowed===undefined)delete process.env.ZALO_BOT_WEBHOOK_POC_ALLOWED_GROUP_IDS;else process.env.ZALO_BOT_WEBHOOK_POC_ALLOWED_GROUP_IDS=oldAllowed;}
});

test('Inbox status subset excludes dismissed rows before the 500-item limit', async () => {
  const old = process.env.BABA_SESSION_SECRET;
  process.env.BABA_SESSION_SECRET = 'offline-phase-two-session-secret-32-characters';
  const db = await fixture();
  try {
    const h = harness(db);
    login(h, 4, 'leader');
    await db.exec(`
      insert into reservation_private.inbox(dedupe_key, status, business_date, payload_sha256,
        chat_type, event_name, group_fp, message_fp, quarantine_reason)
      values ('fixture-received','received','2026-12-25',repeat('a',64),'GROUP','message.text.received',repeat('a',16),repeat('b',16),null),
        ('fixture-linked','linked','2026-12-25',repeat('b',64),'GROUP','message.text.received',repeat('a',16),repeat('c',16),null),
        ('fixture-review','quarantined','2026-12-25',repeat('c',64),null,null,null,null,'other_event');
      insert into reservation_private.inbox(dedupe_key, status, business_date, payload_sha256)
        select 'fixture-dismissed-' || n, 'dismissed', '2026-12-25', repeat('d',64) from generate_series(1,501) n;
    `);
    const dates = '?from=2026-12-25&to=2026-12-25';
    const active = await h.request('inboxList', { query: dates + '&status=received,linked,quarantined' });
    assert.equal(active.response.status, 200);
    assert.deepEqual(active.body.items.map(item => item.status), ['quarantined', 'linked', 'received']);
    assert.equal(active.body.truncated, false);
    assert.deepEqual(h.calls.map(([name,args]) => [name,args.p_statuses,args.p_limit]), [
      ['reservation_inbox_list_v1', ['received','linked','quarantined'], 500],
    ]);
    const dismissed = await h.request('inboxList', { query: dates + '&status=dismissed' });
    assert.equal(dismissed.response.status, 200);
    assert.equal(dismissed.body.items.length, 500);
    assert.ok(dismissed.body.items.every(item => item.status === 'dismissed'));
    assert.equal(dismissed.body.truncated, true);
    assert.equal(h.calls.length, 2);
  } finally {
    await db.close();
    if (old === undefined) delete process.env.BABA_SESSION_SECRET;
    else process.env.BABA_SESSION_SECRET = old;
  }
});

test('RPC failures never return database messages, raw payloads or unknown fields',async()=>{
  const old=process.env.BABA_SESSION_SECRET;process.env.BABA_SESSION_SECRET='offline-phase-two-session-secret-32-characters';const db=await fixture();
  try {
    const h=harness(db);login(h,4,'leader');
    h.setOverride(()=>({data:null,error:{code:'XX000',message:'SYNTHETIC PRIVATE DB DETAIL'}}));
    const result=await h.request('list');assert.equal(result.response.status,503);assert.deepEqual(result.body,{ok:false,code:'unavailable'});
  }finally{await db.close();if(old===undefined)delete process.env.BABA_SESSION_SECRET;else process.env.BABA_SESSION_SECRET=old;}
});

test('Inbox lists current reservation facts in one RPC and supports the pre-migration response', async () => {
  const old = process.env.BABA_SESSION_SECRET;
  process.env.BABA_SESSION_SECRET = 'offline-phase-two-session-secret-32-characters';
  const db = await fixture();
  try {
    const h = harness(db);
    const query = '?from=2026-12-25&to=2026-12-25';
    const msg = await ingest(db, { message_at: '2026-12-25T15:28:00+07:00', sender_name: 'Synthetic sender',
      message_text: '신규 예약\n예약자: 김민수\n방문일: 2026-12-26\n방문시간: 20:00\n인원: 2명\nBAR1-2' });
    const read = async () => {
      h.calls.length = 0;
      const result = await h.request('inboxList', { query });
      assert.equal(result.response.status, 200);
      assert.deepEqual(h.calls.map(([name]) => name), ['reservation_inbox_list_v1']);
      for (const key of ['messageText', 'originalText', 'senderName', 'customerContact', 'reviewNote', 'note', 'rawPayload']) {
        assert.ok(!JSON.stringify(result.body).includes(`"${key}"`));
      }
      return result.body.items.find(item => item.id === msg.inboxId);
    };
    login(h, 4, 'leader');
    assert.deepEqual((await read()).candidateSummary, {
      customerName: '김민수', visitDate: '2026-12-26', visitTime: '20:00', partySize: 2, requestedTables: ['BAR1', 'BAR2'],
    });
    for (const prefix of ['예약 문의?', '예약 변경', '예약 취소', '일반 대화']) {
      assert.equal(dto.inboxListDto({ id: 10, status: 'received',
        messageText: `${prefix}\n예약자: 김민수, 2026-12-26 20:00 2명` }).candidateSummary, undefined);
    }
    assert.equal(dto.inboxListDto({ id: 11, status: 'quarantined',
      messageText: '신규 예약\n예약자: 김민수, 2026-12-26 20:00 2명' }).candidateSummary, undefined);
    const booking = await create(db, payload({ sourceInboxId: msg.inboxId }));
    const id = booking.id;
    assert.equal((await read()).reservationSummary, undefined);
    const legacyDetail = await h.request('inboxDetail', { id: msg.inboxId });
    assert.equal(legacyDetail.body.linkedReservations[0].reservation.id, id);

    await db.exec(readFileSync('supabase/migrations/20261228122904_reservation_inbox_summary.sql', 'utf8'));
    assert.equal((await read()).candidateSummary, undefined);
    assert.deepEqual((await read()).reservationSummary.tableIds, []);
    const edited = (await h.request('update', { id, method: 'PATCH', body: {
      expectedVersion: booking.version, customerName: 'Synthetic changed name', partySize: 5, reservedAt: '2026-12-27T02:59:00+07:00',
    } })).body.reservation;
    const tableId = policy.reservationTables.find(t => t.name === '4').id;
    const assigned = (await h.request('assign', { id, body: { expectedVersion: edited.version, tableId } })).body.reservation;
    assert.deepEqual((await read()).reservationSummary, {
      customerName: edited.customerName, reservedAt: edited.reservedAt, businessDate: '2026-12-26',
      partySize: 5, status: assigned.status, tableIds: [tableId],
    });
    const released = await h.request('release', { id, body: {
      expectedVersion: assigned.version, linkId: assigned.tables[0].linkId, reason: 'synthetic release',
    } });
    assert.equal(released.response.status, 200);
    assert.deepEqual((await read()).reservationSummary.tableIds, []);
    const nextTable = policy.reservationTables.find(t => t.name === '5').id;
    assert.equal((await h.request('assign', { id, body: {
      expectedVersion: released.body.reservation.version, tableId: nextTable,
    } })).response.status, 200);
    assert.deepEqual((await read()).reservationSummary.tableIds, [nextTable]);
    await db.query('update reservation_private.reservations set pii_purged_at = now() where id = $1', [id]);
    assert.deepEqual((await read()).reservationSummary, { piiPurged: true });
    const purgedReservation = await h.request('inboxDetail', { id: msg.inboxId });
    assert.deepEqual(purgedReservation.body.item.reservationSummary, { piiPurged: true });
    assert.equal(purgedReservation.body.item.originalText, undefined);
    assert.deepEqual(purgedReservation.body.linkedReservations, []);
    await db.exec(readFileSync('supabase/migrations/20261224070639_reservation_pii_retention_30_60_90.sql', 'utf8'));
    await db.query("update reservation_private.inbox set received_at = now() - interval '31 days' where id = $1", [msg.inboxId]);
    assert.equal((await rpc(db, 'reservation_purge_expired_pii_v1', [1, null, false])).inboxCount, 1);
    assert.equal((await read()).reservationSummary, undefined);
    h.calls.length = 0;
    const purged = await h.request('inboxDetail', { id: msg.inboxId });
    assert.equal(purged.body.item.originalText, undefined);
    assert.deepEqual(purged.body.linkedReservations, []);
    assert.deepEqual(h.calls.map(([name]) => name), ['reservation_inbox_get_v1']);
    login(h, 5, 'staff');
    h.calls.length = 0;
    assert.equal((await h.request('inboxList', { query })).response.status, 403);
    assert.equal(h.calls.length, 0);
    login(h, 4, 'leader');
    h.setOverride(name => ({ error: null, data: name === 'reservation_inbox_get_v1'
      ? { status: 'ok', item: { id: msg.inboxId, status: 'linked', reservationIds: [id] } }
      : { status: 'not_found' } }));
    h.calls.length = 0;
    const missing = await h.request('inboxDetail', { id: msg.inboxId });
    assert.equal(missing.response.status, 200);
    assert.deepEqual(missing.body.linkedReservations, []);
    assert.deepEqual(h.calls.map(([name]) => name), ['reservation_inbox_get_v1', 'reservation_get_v1']);
    h.setOverride(name => ({ error: null, data: name === 'reservation_inbox_get_v1'
      ? { status: 'ok', item: { id: msg.inboxId, status: 'linked', reservationIds: [id] } }
      : { status: 'ok', reservation: { ...edited, tables: [{ linkId: 1, tableId: 'unknown' }] } } }));
    const unmapped = await h.request('inboxDetail', { id: msg.inboxId });
    assert.equal(unmapped.body.linkedTablesIncomplete, true);
    assert.deepEqual(unmapped.body.linkedReservations[0].reservation.tables, []);
  } finally {
    await db.close();
    if (old === undefined) delete process.env.BABA_SESSION_SECRET;
    else process.env.BABA_SESSION_SECRET = old;
  }
});
