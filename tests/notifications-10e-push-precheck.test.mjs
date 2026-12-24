// BABA-NOTIFICATION-10E: the check right before a send. A slow or lost answer is asked once more before anything
// has been sent, never after an answer; the round keeps its bound; the first failure code stays readable; the
// existing crons give waiting retries one turn. Fake transport only, nothing leaves the process.
import assert from 'node:assert/strict';
import test from 'node:test';
import { extraWorkFixture, load, client } from './helpers/extra-work-notification-fixture.mjs';

const TOKEN = '11111111-1111-4111-8111-111111111111';
function sender(answers, { type = 'ledger.inventory_purchase_review', send = async () => ({ statusCode: 201, headers: {} }) } = {}) {
  const calls = [], sent = [], reports = [], logs = []; let check = 0;
  const supabaseServer = { rpc: (name, args) => ({ abortSignal: signal => new Promise((resolve, reject) => {
    calls.push(name);
    if (name === 'notification_push_claim_v1') return resolve({ data: { status: 'ok', skipped: 0, items: calls.filter(c => c === name).length > 1 ? [] : [{ deliveryId: 1, claimToken: TOKEN, notificationId: 13, typeCode: type,
      endpoint: 'https://fcm.googleapis.com/fcm/send/x', p256dh: 'p', auth: 'a', lang: 'ko', severity: 'warning', openCount: 1, checkDevicePreference: true, expiresAt: new Date(Date.now() + 3_000_000).toISOString() }] }, error: null });
    if (name === 'notification_push_report_v1') { reports.push(args); return resolve({ data: { status: 'ok' }, error: null }); }
    const answer = answers[check++]; const timer = setTimeout(() => resolve(answer.error ? { data: null, error: answer.error } : { data: { send: answer.send }, error: null }), answer.ms ?? 0);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })); });
  }) }) };
  const push = load('lib/notifications/push/server.ts', new Map([['next/server', { after() {} }], ['@/lib/supabase/server', { supabaseServer }],
    ['./config.ts', { getPushConfig: () => ({ ok: true, subject: 'mailto:qa@example.com', publicKey: 'k', privateKey: 'k' }) }],
    ['web-push', { default: { sendNotification: async (...args) => { sent.push(args); return send(); } } }]]));
  return { push, calls, sent, reports, logs, checks: () => check };
}
const quiet = t => { for (const level of ['info', 'warn', 'error']) t.mock.method(console, level, () => {}); };

test('a slow first answer (longer than the old 600 ms) is sent once, without a waiting retry', async t => {
  quiet(t);
  const s = sender([{ ms: 1_000, send: true }]);
  const result = await s.push.dispatchPushDeliveries({ notificationId: 13 });
  assert.deepEqual([result.accepted, result.retry, s.checks(), s.sent.length, s.reports[0].p_outcome], [1, 0, 1, 1, 'accepted']);
});

test('no answer: asked once more, one send; twice no answer: nothing sent, retry with the reason', async t => {
  quiet(t);
  const once = sender([{ error: { code: '08006' } }, { send: true }]);
  assert.deepEqual([(await once.push.dispatchPushDeliveries({ notificationId: 13 })).accepted, once.checks(), once.sent.length], [1, 2, 1]);
  const twice = sender([{ ms: 5_000, send: true }, { ms: 5_000, send: true }]); const started = Date.now();
  const result = await twice.push.dispatchPushDeliveries({ notificationId: 13 });
  assert.deepEqual([result.retry, twice.checks(), twice.sent.length, result.errors], [1, 2, 0, { device_preference_unverified: 1 }]);
  assert.ok(Date.now() - started < 3_500, 'two checks stay within 3 s');
  assert.deepEqual([twice.reports[0].p_outcome, twice.reports[0].p_error_code], ['retry', 'device_preference_unverified']);
});

test('an answer is final: "do not send" is never asked again, and a failed send is never repeated here', async t => {
  quiet(t);
  const refused = sender([{ send: false }, { send: true }]);
  const no = await refused.push.dispatchPushDeliveries({ notificationId: 13 });
  assert.deepEqual([no.failed, refused.checks(), refused.sent.length], [1, 1, 0]);
  const failing = sender([{ send: true }, { send: true }], { send: async () => { throw Object.assign(new Error('x'), { statusCode: 503, headers: {} }); } });
  const result = await failing.push.dispatchPushDeliveries({ notificationId: 13 });
  assert.deepEqual([result.retry, failing.sent.length], [1, 1]);
  assert.ok(Object.keys(result.errors).every(code => /^[a-z][a-z0-9_]{0,59}$/.test(code)), 'codes only');
});

test('the check and the send share one 12 s bound; the round limit is unchanged', async t => {
  quiet(t);
  const { PUSH_LIMITS } = sender([]).push;
  assert.ok(PUSH_LIMITS.checkTimeoutMs * PUSH_LIMITS.checkAttempts + 1_000 < PUSH_LIMITS.sendDeadlineMs);
  assert.deepEqual([PUSH_LIMITS.sendDeadlineMs, PUSH_LIMITS.roundWorstMs, PUSH_LIMITS.leaseSeconds >= 22], [12_000, 22_000, true]);
});

test('existing crons: one recovery round after the work, only with time left; write runs never', async () => {
  const run = async (force, budgetMs) => {
    const dispatched = [];
    const { runWorkNotifications } = load('lib/notifications/work.ts', new Map([['next/server', { after() {} }], ['@/lib/supabase/server', { supabaseServer: { rpc: () => ({ abortSignal: async () => ({ data: { status: 'ok', items: [], again: false }, error: null }) }) } }],
      ['./push/server.ts', { PUSH_LIMITS: { roundWorstMs: 22_000 }, dispatchPushDeliveries: async o => { dispatched.push(o.notificationId); } }]]));
    await runWorkNotifications({ force, types: force ? null : ['inventory.low_stock'], deadlineAt: Date.now() + budgetMs, state: { rerun: false } }); return dispatched;
  };
  assert.deepEqual([await run(true, 60_000), await run(true, 21_000), await run(false, 60_000)], [[null], [], []]);
});

test('database: extra work is pushed only while it is still undecided; the first failure survives retries, expiry and success', async () => {
  const db = await extraWorkFixture(); const hooks = { queries: [] }; const api = client(db, hooks); const TYPE = 'payroll.extra_work_review';
  const one = async (sql, args = []) => (await db.query(sql, args)).rows[0];
  const call = async (name, params) => { const { data, error } = await api.rpc(name, params); assert.equal(error, null, JSON.stringify(error)); return data; };
  await db.exec(`insert into public.users(id,role,is_active,name,username,hire_date) values(301,'staff',true,'QA','qa301','2026-09-20');
    insert into public.payroll_contract_versions(id,user_id,pay_type,base_salary,effective_from) values(301,301,'hourly',35000,'2026-01-01');
    insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,effective_from) values(301,301,'18:00','23:00','2026-01-01');
    update notification_private.policies set enabled=true,push_enabled=true,updated_at=now()-interval '9 days' where type_code='${TYPE}';
    update notification_private.push_scopes set push_enabled=true,updated_at=now()-interval '9 days'; update notification_private.work_runtime set installed_at=now()-interval '10 days';`);
  const hash = 'b'.repeat(43);
  await db.exec(`insert into notification_private.push_devices(device_hash,user_id,generation,nonce,issued_ms,session_iat) values('${hash}',2,1,'${'n'.repeat(22)}',1000,1790000000);
    insert into notification_private.push_subscriptions(user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
      values(2,1790000000,'${hash}',1,'https://fcm.googleapis.com/fcm/send/qa','B${'A'.repeat(86)}','${'C'.repeat(22)}',now()+interval '9 days');
    insert into public.attendance_records(id,user_id,work_date,status,check_in_at,check_out_at)
      select 1,301,d,'done',(d+time '18:00') at time zone 'Asia/Ho_Chi_Minh',(d+time '23:45') at time zone 'Asia/Ho_Chi_Minh' from (select ((now() at time zone 'Asia/Ho_Chi_Minh')-interval '3 hours')::date-1 d) x;`);
  const made = (await call('notification_work_sync_v1', { p_type: TYPE, p_subject: 1 })).results[0]; assert.equal(made.status, 'created', JSON.stringify(made));
  const id = Number(made.id);
  const claim = async () => { await db.query('update notification_private.push_deliveries set next_attempt_at=now() where notification_id=$1 and status=$2', [id, 'pending']);
    return (await call('notification_push_claim_v1', { p_notification_id: id, p_limit: 5, p_lease_seconds: 90 })).items; };
  const report = (item, outcome, code, http = null) => call('notification_push_report_v1', { p_delivery_id: item.deliveryId, p_claim_token: item.claimToken, p_outcome: outcome, p_http_status: http, p_retry_after_seconds: null, p_error_code: code });
  const row = () => one('select status,last_error last,first_error first,first_error_at is not null at from notification_private.push_deliveries where notification_id=$1', [id]);
  let [item] = await claim(); assert.ok(item, 'queued'); assert.equal(item.typeCode, TYPE);
  for (const fn of ['notification_work_push_ready_v1', 'notification_push_device_preference_ready_v1']) assert.deepEqual(await call(fn, { p_delivery_id: item.deliveryId, p_claim_token: item.claimToken }), { send: true }, fn);
  await report(item, 'retry', 'device_preference_unverified'); assert.deepEqual(await row(), { status: 'pending', last: 'device_preference_unverified', first: 'device_preference_unverified', at: true });
  [item] = await claim(); await report(item, 'retry', 'network_error'); assert.deepEqual([(await row()).last, (await row()).first], ['network_error', 'device_preference_unverified']);
  // The 12/24 case: the waiting retry expires; its first reason is still there.
  await db.query(`update notification_private.push_deliveries set expires_at=now()-interval '1 second',next_attempt_at=now() where notification_id=$1`, [id]);
  await call('notification_push_claim_v1', { p_notification_id: id, p_limit: 5, p_lease_seconds: 90 });
  assert.deepEqual(await row(), { status: 'expired', last: 'ttl_expired', first: 'device_preference_unverified', at: true });
  // Decided on the payroll screen while claimed: the last check refuses the send.
  await db.query(`update notification_private.push_deliveries set status='pending',attempt_count=0,finished_at=null,expires_at=now()+interval '30 minutes',next_attempt_at=now() where notification_id=$1`, [id]);
  [item] = await claim(); await db.exec('update public.attendance_records set check_out_at=check_out_at-interval \'20 minutes\'');
  assert.deepEqual(await call('notification_push_device_preference_ready_v1', { p_delivery_id: item.deliveryId, p_claim_token: item.claimToken }), { send: false });
  await report(item, 'accepted', null, 201); assert.deepEqual([(await row()).status, (await row()).first], ['accepted', 'device_preference_unverified']);
});
