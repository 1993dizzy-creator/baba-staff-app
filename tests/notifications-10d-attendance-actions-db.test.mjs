// BABA-NOTIFICATION-10D: the real attendance admin route on an isolated PGlite with the real early-leave
// decision RPC, triggers and notification synchronization. Synthetic staff and rows only, no production DB.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { runInThisContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';
import { U } from './helpers/notification-fixture.mjs';
import { WORK_MIGRATION, workChainBefore, agePolicySql } from './helpers/work-notification-fixture.mjs';

const EARLY = 'attendance.early_leave_review';
const MISSING = 'attendance.missing_checkout';
const read = file => readFileSync('supabase/migrations/' + file, 'utf8');
const early = read('20261001061230_add_early_leave_admin_selection.sql');
const ident = name => { assert.match(name, /^[a-z_0-9]+$/); return `"${name}"`; };

/** The PostgREST calls the route makes, run as service_role would see them (timestamps keep microseconds). */
function client(db, hooks) {
  const from = table => {
    let verb = 'select', values = null, order = '', range = '';
    const where = [], args = [];
    const arg = value => { args.push(value); return `$${args.length}`; };
    const run = async mode => {
      if (hooks.failRead?.(table, where)) return { data: null, error: { code: '57014', message: 'timeout' } };
      hooks.queries.push(`${verb}:${table}`);
      if (verb === 'update') await hooks.beforeUpdate?.(table);
      const filter = where.length ? ` where ${where.join(' and ')}` : '';
      try {
        let sql;
        if (verb === 'insert') {
          const keys = Object.keys(values);
          sql = `insert into public.${ident(table)} as t(${keys.map(ident).join(',')}) values(${keys.map(k =>
            arg(values[k] && typeof values[k] === 'object' ? JSON.stringify(values[k]) : values[k])).join(',')}) returning to_jsonb(t) r`;
        } else if (verb === 'update') {
          sql = `update public.${ident(table)} t set ${Object.entries(values).map(([k, v]) => `${ident(k)}=${arg(v)}`).join(',')}${filter} returning to_jsonb(t) r`;
        } else sql = `select to_jsonb(t) r from public.${ident(table)} t${filter}${order}${range}`;
        const data = (await db.query(sql, args)).rows.map(row => row.r);
        return { data: mode ? data[0] ?? null : data, error: null };
      } catch (error) { return { data: null, error: { code: error.code, message: error.message } }; }
    };
    // The paid lock filters on its joined batch month.
    const col = k => k === 'payroll_payment_batches.payroll_month'
      ? '(select b.payroll_month from public.payroll_payment_batches b where b.id = t.payroll_batch_id)' : `t.${ident(k)}`;
    const add = text => { where.push(text); return api; };
    const api = {
      select() { return api; },
      update(next) { verb = 'update'; values = next; return api; },
      insert(next) { verb = 'insert'; values = next; return api; },
      eq: (k, v) => add(`${col(k)} = ${arg(v)}`), neq: (k, v) => add(`t.${ident(k)} <> ${arg(v)}`),
      is: k => add(`t.${ident(k)} is null`), not: k => add(`t.${ident(k)} is not null`),
      lte: (k, v) => add(`t.${ident(k)} <= ${arg(v)}`), in: (k, v) => add(`t.${ident(k)}::text = any(${arg(v.map(String))}::text[])`),
      or(text) { const [, k, v] = /^(\w+)\.is\.null,\w+\.gt\.(.+)$/.exec(text); return add(`(t.${ident(k)} is null or t.${ident(k)} > ${arg(v)})`); },
      order(k) { order = ` order by t.${ident(k)}`; return api; },
      range(a, b) { range = ` limit ${b - a + 1} offset ${a}`; return api; }, limit: () => run(),
      maybeSingle: () => run('one'), single: () => run('one'),
      then: (ok, bad) => run().then(ok, bad),
    };
    return api;
  };
  const rpc = (fn, params) => {
    hooks.queries.push(`rpc:${fn}`);
    const result = (async () => {
      if (hooks.rpcFail?.has(fn)) return { data: null, error: { code: '57014', message: 'timeout' } };
      if (fn === 'store_get_settings_overview_v1') return { data: { current: hooks.setting(params.p_business_date) }, error: null };
      const keys = Object.keys(params);
      await db.exec('set role service_role');
      try {
        const sql = `select to_jsonb(public.${ident(fn)}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')})) r`;
        return { data: (await db.query(sql, keys.map(k => params[k]))).rows[0].r, error: null };
      } catch (error) { return { data: null, error: { code: error.code, message: error.message } }; }
      finally { await db.exec('reset role'); }
    })();
    result.abortSignal = () => result;
    return result;
  };
  return { from, rpc };
}

const external = createRequire(import.meta.url);
function load(file, stubs, cache = new Map()) {
  const path = resolve(file);
  if (cache.has(path)) return cache.get(path).exports;
  const loaded = { exports: {} }; cache.set(path, loaded);
  const code = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const localRequire = name => {
    if (stubs.has(name)) return stubs.get(name);
    if (name === 'server-only') return {};
    if (!name.startsWith('.') && !name.startsWith('@/')) return external(name);
    let child = name.startsWith('@/') ? resolve(name.slice(2)) : resolve(dirname(path), name);
    if (!existsSync(child)) child += '.ts';
    return load(child, stubs, cache);
  };
  runInThisContext(`(function(require,module,exports){${code}\n})`, { filename: path })(localRequire, loaded, loaded.exports);
  return loaded.exports;
}

async function setup() {
  const db = new PGlite();
  for (const sql of workChainBefore) await db.exec(sql);
  await db.exec(WORK_MIGRATION);
  await db.exec(`
    alter table public.attendance_records add column late_minutes integer, add column early_leave_minutes integer, add column work_minutes integer,
      add column note text, add column approval_status text, add column approved_by bigint, add column approved_at timestamptz,
      add column is_staff_direct_leave boolean default false, add column created_at timestamptz default now(), add column leave_state_version text;
    alter table public.attendance_record_manual_overrides add column actor_user_id bigint, add column revoked_by bigint, add column revoke_reason text;
    create unique index on public.attendance_record_manual_overrides(attendance_record_id,override_metric) where revoked_at is null;
    alter table public.users add column work_start_time text, add column attendance_tracking_enabled boolean default true, add column is_system_account boolean default false;
    update public.users set work_start_time='16:00', work_end_time='01:00';
    alter table public.employee_work_schedule_versions add column start_time time;
    alter table public.payroll_employee_payments add column payroll_batch_id bigint, add column payment_status text;
    create table public.payroll_payment_batches(id bigint primary key, payroll_month date);
    create table public.attendance_record_audit_logs(id bigint generated always as identity, attendance_record_id bigint, source_attendance_record_id bigint,
      target_user_id bigint, work_date date, action text, actor_user_id bigint, before_snapshot jsonb, after_snapshot jsonb, reason text);
    insert into public.store_setting_versions values(1,'03:00','2026-09-01','active');
    insert into public.store_attendance_policies values(1,60);
    insert into public.store_business_hours select 1,n,false,'01:00' from generate_series(0,6) n;
    insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,effective_from) values
      (1,${U.staffBar},'16:00','01:00','2026-09-01'),(2,${U.staffHall},'16:00','23:00','2026-09-01'),
      (3,${U.leaderBar},'16:00','01:00','2026-09-01'),(4,${U.leaderHall},'18:00','01:00','2026-09-01');`);
  // The rest of the applied decision migration: list, decision RPC and both record triggers.
  await db.exec(early.slice(early.indexOf('create function public.attendance_early_leave_contexts_v1'), early.indexOf('-- Reject a stale payment')));
  await db.exec('grant all on all tables in schema public to service_role; grant usage on all sequences in schema public to service_role;');
  for (const type of [EARLY, MISSING]) {
    await db.exec(`update notification_private.policies set enabled=true where type_code='${type}'`);
    await db.exec(agePolicySql(type, '9 days'));
  }
  const hooks = { queries: [], role: 'owner', actorId: U.owner, sweeps: 0, setting: date => ({
    id: 1, timezone: 'Asia/Ho_Chi_Minh', businessDayCutoffTime: '03:00', effectiveFromBusinessDate: '2026-09-01', revision: 1, state: 'active',
    attendancePolicy: { lateGraceMinutes: 0, earlyLeaveGraceMinutes: hooks.grace ?? 60, missingCheckoutGraceMinutes: 60 },
    hours: Array.from({ length: 7 }, (_, weekday) => ({ weekday, isClosed: false, openTime: '16:00', closeTime: '01:00' })), date }) };
  const supabaseServer = client(db, hooks);
  const pushStub = { dispatchPushDeliveries: async () => {}, PUSH_LIMITS: { roundWorstMs: 22000 } };
  const stubs = new Map([
    ['next/server', { NextResponse: { json: (value, init) => Response.json(value, init) }, after: () => { hooks.sweeps += 1; } }],
    ['@/lib/supabase/server', { supabaseServer }], ['./push/server.ts', pushStub],
    ['@/lib/notifications/leave-pending', { scheduleLeaveNotification() {} }],
    ['@/lib/attendance/server-api', { requireAttendanceActor: async () => ({ ok: true, actor: { id: hooks.actorId, role: hooks.role } }),
      attendanceAuthFailure: () => Response.json({ ok: false }, { status: 401 }) }],
  ]);
  const route = load('app/api/attendance/admin/route.ts', stubs);
  const get = async () => (await route.GET(new Request('http://localhost/api/attendance/admin'))).json();
  const post = async body => { const response = await route.POST(new Request('http://localhost/api/attendance/admin',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })); return { status: response.status, ...(await response.json()) }; };
  const one = async (sql, args = []) => (await db.query(sql, args)).rows[0];
  const day = (await one("select (((now() at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours')::date - 2)::text d")).d;
  const next = (await one('select ($1::date + 1)::text d', [day])).d;
  const add = async (user, out, date = day) => Number((await one(`insert into public.attendance_records(user_id,work_date,status,check_in_at,check_out_at,late_minutes,early_leave_minutes,updated_at)
    values($1,$2,$3,($2::date + time '16:00') at time zone 'Asia/Ho_Chi_Minh',$4,0,0,now() - interval '1 minute') returning id`,
  [user, date, out ? 'done' : 'working', out])).id);
  const record = id => one('select *, to_char(check_out_at at time zone \'Asia/Ho_Chi_Minh\',\'YYYY-MM-DD HH24:MI\') out_local from public.attendance_records where id=$1', [id]);
  const rpc = async (fn, params) => (await supabaseServer.rpc(fn, params)).data;
  const sync = (type, id) => rpc('notification_work_sync_v1', { p_type: type, p_subject: id });
  const openCount = async () => (await rpc('notification_unread_count_v1', { p_actor_user_id: U.owner })).openCount;
  const cards = async filter => (await rpc('notification_list_v1', { p_actor_user_id: U.owner, p_filter: filter, p_before_id: null, p_limit: 30 })).items;
  const audits = async id => (await db.query('select action,actor_user_id::int actor,reason from public.attendance_record_audit_logs where attendance_record_id=$1 order by id', [id])).rows;
  return { db, hooks, get, post, add, record, sync, openCount, cards, audits, day, next };
}
const at = (date, time) => `${date}T${time}:00+07:00`;
const seenEarly = r => ({ version: r.sourceVersion, storeAverageCheckOutAt: r.storeAverageCheckOutAt, storeCheckOutCount: r.storeCheckOutCount,
  storeOpenCount: r.storeOpenCount, userId: r.user_id, workDate: r.work_date, checkOutAt: r.actualCheckOutAt, rawMinutes: r.rawEarlyLeaveMinutes, effectiveMinutes: r.effectiveEarlyLeaveMinutes });
const seenMissing = r => ({ version: r.updated_at, userId: r.user_id, workDate: r.work_date, checkInAt: r.check_in_at, checkOutAt: r.auto_close_at });
const decide = (r, selection, expected = seenEarly(r)) => ({ action: 'resolve_early_leave', attendance_id: r.id, selection, expected });
const correct = (r, expected = seenMissing(r)) => ({ action: 'auto_close_missing_checkout', attendance_id: r.id, user_id: r.user_id, work_date: r.work_date, expected });

test('early leave: card values, both decisions equal the attendance screen, resolved badge and audit', async () => {
  const s = await setup();
  // 23:00 with an end of 01:00 and 60 minutes allowed: 120 raw, 60 effective.
  const a = await s.add(U.staffBar, at(s.day, '23:00'));
  const b = await s.add(U.leaderBar, at(s.day, '23:00'));
  await s.add(U.leaderHall, at(s.next, '01:00'));          // another schedule, after midnight
  await s.add(U.staffHall, at(s.day, '22:30'));            // contract end 23:00: 30 minutes, within the allowance
  await s.sync(EARLY, a); await s.sync(EARLY, b);
  assert.equal(await s.openCount(), 2);

  const data = await s.get();
  assert.deepEqual(data.earlyLeaveReviewRecords.map(r => r.id).sort(), [a, b].sort(), 'the 23:00 contract is not a review');
  const card = data.earlyLeaveReviewRecords.find(r => r.id === a);
  assert.deepEqual([card.rawEarlyLeaveMinutes, card.effectiveEarlyLeaveMinutes], [120, 60]);
  // Everyone: 23:00, 23:00, 01:00, 22:30 -> 23:22:30 -> 23:23; the existing peer average (same schedule, others) stays 23:00.
  assert.equal(Date.parse(card.storeAverageCheckOutAt), Date.parse(at(s.day, '23:23')));
  assert.equal(Date.parse(card.peerAverageCheckOutAt), Date.parse(at(s.day, '23:00')));
  assert.deepEqual([card.storeCheckOutCount, card.storeOpenCount], [4, 0]);

  // Notification center (with the seen values) and the attendance screen (without) save the same result.
  assert.equal((await s.post(decide(card, 'use_raw'))).ok, true);
  const screen = await s.post({ action: 'resolve_early_leave', attendance_id: b, selection: 'use_raw' });
  assert.equal(screen.ok, true);
  const [ra, rb] = [await s.record(a), await s.record(b)];
  for (const key of ['status', 'early_leave_minutes', 'late_minutes', 'out_local']) assert.deepEqual(ra[key], rb[key], key);
  assert.equal(ra.early_leave_minutes, 120);
  assert.deepEqual(await s.audits(a), [{ action: 'normalize_early_leave', actor: U.owner, reason: 'use_raw' }]);
  assert.deepEqual(await s.audits(a), await s.audits(b));
  // The handled card is resolved before the answer; the screen's one by the sweep it already schedules.
  assert.deepEqual((await s.cards('open')).map(c => c.subjectId), [String(b)]);
  assert.equal(await s.openCount(), 1);
  assert.ok(s.hooks.sweeps >= 1); // a second write joins the run already scheduled
  await s.sync(EARLY, b);
  assert.equal(await s.openCount(), 0);
  // Stored texts are untouched.
  assert.deepEqual((await s.cards('resolved')).map(c => c.titleKo), ['조퇴 검토', '조퇴 검토']);
  assert.equal((await s.get()).earlyLeaveReviewRecords.length, 0, 'the existing banner source is empty too');
  // Twice: refused, nothing written again.
  const again = await s.post(decide(card, 'use_effective'));
  assert.deepEqual([again.status, again.code], [409, 'REVIEW_CHANGED']);
  assert.equal((await s.record(a)).early_leave_minutes, 120);
  assert.equal((await s.audits(a)).length, 1);

  // A corrected check-out reopens the work as a new notification, decided with use_effective.
  await s.db.query("update public.attendance_records set check_out_at=$2,updated_at=now() where id=$1", [a, at(s.day, '22:00')]);
  await s.sync(EARLY, a);
  assert.equal(await s.openCount(), 1);
  const reopened = (await s.get()).earlyLeaveReviewRecords[0];
  assert.deepEqual([reopened.rawEarlyLeaveMinutes, reopened.effectiveEarlyLeaveMinutes], [180, 120]);
  assert.equal((await s.post(decide(reopened, 'use_effective'))).ok, true);
  assert.equal((await s.record(a)).early_leave_minutes, 120);
  assert.equal(await s.openCount(), 0);
});

test('early leave: allowance boundary, early store close and an unfinished average', async () => {
  const s = await setup();
  const within = await s.add(U.staffBar, at(s.next, '00:00'));   // exactly 60 minutes
  const over = await s.add(U.leaderBar, at(s.day, '23:59'));     // 61 minutes
  await s.add(U.leaderHall, null);
  let [card, ...rest] = (await s.get()).earlyLeaveReviewRecords;
  assert.deepEqual([card.id, rest.length, card.rawEarlyLeaveMinutes, card.effectiveEarlyLeaveMinutes], [over, 0, 61, 1]);
  assert.deepEqual([card.storeCheckOutCount, card.storeOpenCount], [2, 1]);
  assert.equal(Date.parse(card.storeAverageCheckOutAt), Date.parse(at(s.next, '00:00')), '00:00 and 23:59 average across midnight');
  // The store closed at 00:30 that day: the seen minutes are old, so nothing is saved.
  await s.db.query("insert into public.store_business_day_overrides values($1,'00:30','active')", [s.day]);
  assert.equal((await s.get()).earlyLeaveReviewRecords.length, 0);
  const stale = await s.post(decide(card, 'use_raw'));
  assert.deepEqual([stale.status, stale.code], [409, 'REVIEW_CHANGED']);
  assert.equal((await s.record(over)).early_leave_minutes, 0);
  assert.equal((await s.audits(over)).length, 0);
  assert.ok(within);
});

test('missing check-out: planned time per contract and store close, same result as the attendance screen', async () => {
  const s = await setup();
  const a = await s.add(U.staffBar, null);
  const b = await s.add(U.staffHall, null);   // contract end 23:00
  const c = await s.add(U.leaderBar, null);
  for (const id of [a, b, c]) await s.sync(MISSING, id);
  assert.equal(await s.openCount(), 3);
  let open = (await s.get()).unresolvedOpenRecords;
  const planned = id => Date.parse(open.find(r => r.id === id).auto_close_at);
  assert.equal(planned(a), Date.parse(at(s.next, '01:00')));
  assert.equal(planned(b), Date.parse(at(s.day, '23:00')), 'not a fixed 01:00');
  assert.equal((await s.post(correct(open.find(r => r.id === b)))).ok, true);
  assert.equal((await s.record(b)).out_local, `${s.day} 23:00`);
  assert.deepEqual(await s.audits(b), [{ action: 'auto_close', actor: U.owner, reason: null }]);
  assert.equal(await s.openCount(), 2);

  // Early close at 00:30: the seen 01:00 is refused, the new planned time is accepted.
  await s.db.query("insert into public.store_business_day_overrides values($1,'00:30','active')", [s.day]);
  const old = await s.post(correct(open.find(r => r.id === a)));
  assert.deepEqual([old.status, old.code], [409, 'REVIEW_CHANGED']);
  assert.equal((await s.record(a)).check_out_at, null);
  open = (await s.get()).unresolvedOpenRecords;
  assert.equal(planned(a), Date.parse(at(s.next, '00:30')));
  assert.equal((await s.post(correct(open.find(r => r.id === a)))).ok, true);
  const { expected, ...screen } = correct(open.find(r => r.id === c));
  assert.ok(expected);
  assert.equal((await s.post(screen)).ok, true);
  const [ra, rc] = [await s.record(a), await s.record(c)];
  for (const key of ['status', 'out_local', 'early_leave_minutes', 'late_minutes', 'work_minutes', 'approval_status']) assert.deepEqual(ra[key], rc[key], key);
  // Already corrected: refused, not overwritten, one audit entry.
  const again = await s.post(correct(open.find(r => r.id === a)));
  assert.equal(again.status, 409);
  assert.equal((await s.audits(a)).length, 1);
});

test('concurrent, forged and unauthorized requests save nothing', async () => {
  const s = await setup();
  const m = await s.add(U.staffBar, null);
  const e = await s.add(U.leaderBar, at(s.day, '23:00'));
  await s.sync(MISSING, m); await s.sync(EARLY, e);
  const data = await s.get();
  const open = data.unresolvedOpenRecords[0], card = data.earlyLeaveReviewRecords[0];
  const untouched = async () => {
    assert.equal((await s.record(m)).check_out_at, null);
    assert.equal((await s.record(e)).early_leave_minutes, 0);
    assert.deepEqual([(await s.audits(m)).length, (await s.audits(e)).length, await s.openCount()], [0, 0, 2]);
  };
  // Another employee, day, time, minutes, or a malformed expectation.
  for (const patch of [{ version: null }, { version: '2026-12-01T00:00:00+00:00' }, { storeAverageCheckOutAt: null }, { storeCheckOutCount: 9 }, { storeOpenCount: 0 }, { userId: U.staffHall }, { workDate: s.next }, { checkOutAt: at(s.day, '22:59') }, { rawMinutes: 0 }, { effectiveMinutes: '60' }]) {
    assert.equal((await s.post(decide(card, 'use_raw', { ...seenEarly(card), ...patch }))).code, 'REVIEW_CHANGED', JSON.stringify(patch));
  }
  for (const expected of [null, 'x', {}, { ...seenMissing(open), version: undefined }, { ...seenMissing(open), checkInAt: null }, { ...seenMissing(open), checkOutAt: at(s.next, '02:00') }]) {
    assert.equal((await s.post(correct(open, expected))).code, 'REVIEW_CHANGED', JSON.stringify(expected));
  }
  assert.equal((await s.post({ ...correct(open), user_id: U.staffHall })).status, 404);
  assert.equal((await s.post(decide(card, 'average'))).code, 'INVALID_SELECTION');
  for (const role of ['staff', 'leader', 'manager']) {
    s.hooks.role = role;
    assert.equal((await s.post(decide(card, 'use_raw'))).status, 403, role);
    assert.equal((await s.post(correct(open))).status, 403, role);
  }
  // Paid payroll of the month locks both actions.
  await s.db.query("insert into public.payroll_payment_batches values(1,date_trunc('month',$1::date))", [s.day]);
  await s.db.exec(`insert into public.payroll_employee_payments(user_id,payroll_batch_id,payment_status) values(${U.staffBar},1,'paid'),(${U.leaderBar},1,'paid')`);
  s.hooks.role = 'owner';
  assert.equal((await s.post(decide(card, 'use_raw'))).code, 'PAYROLL_PAID_LOCKED');
  assert.equal((await s.post(correct(open))).code, 'PAYROLL_PAID_LOCKED');
  await s.db.exec('delete from public.payroll_employee_payments');
  // A forged session role is still refused by the decision RPC itself.
  s.hooks.role = 'owner'; s.hooks.actorId = U.staffBar;
  assert.equal((await s.post(decide(card, 'use_raw'))).status, 403);
  s.hooks.actorId = U.owner;
  await untouched();

  // Another administrator corrects the open record between this request's read and its write.
  s.hooks.beforeUpdate = async table => { if (table === 'attendance_records') { s.hooks.beforeUpdate = null;
    await s.db.query('update public.attendance_records set late_minutes=15,updated_at=now() where id=$1', [m]); } };
  assert.equal((await s.post(correct(open))).status, 409);
  assert.deepEqual([(await s.record(m)).check_out_at, (await s.record(m)).late_minutes], [null, 15]);
  assert.equal(await s.openCount(), 2);

  // Two administrators at the same time: exactly one decision and one audit entry each.
  const both = await Promise.all([s.post(decide(card, 'use_raw')), s.post(decide(card, 'use_effective'))]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
  // The record changed after the card was shown (another administrator's edit): the old card is refused, the new one works.
  assert.equal((await s.post(correct(open))).code, 'REVIEW_CHANGED');
  const [fresh] = (await s.get()).unresolvedOpenRecords;
  const closing = await Promise.all([s.post(correct(fresh)), s.post(correct(fresh))]);
  assert.deepEqual(closing.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual([(await s.audits(m)).length, (await s.audits(e)).length, await s.openCount()], [1, 1, 0]);
});

test('a failed notification sync never fails the saved change; request count does not grow with cards', async () => {
  const s = await setup();
  const id = await s.add(U.staffBar, at(s.day, '23:00'));
  await s.sync(EARLY, id);
  const [card] = (await s.get()).earlyLeaveReviewRecords;
  s.hooks.rpcFail = new Set(['notification_work_sync_v1']);
  assert.equal((await s.post(decide(card, 'use_raw'))).ok, true);
  assert.equal(await s.openCount(), 1, 'still open: resolved only by the DB decision');
  s.hooks.rpcFail = null;
  await s.sync(EARLY, id);
  assert.equal(await s.openCount(), 0);

  const cost = async () => { s.hooks.queries.length = 0; await s.get(); return s.hooks.queries.length; };
  await s.add(U.leaderBar, at(s.day, '23:00'));
  const single = await cost();
  await s.add(U.leaderHall, at(s.day, '22:00'));
  await s.add(U.staffHall, at(s.day, '20:00'));
  assert.equal((await s.get()).earlyLeaveReviewRecords.length, 3);
  assert.equal(await cost(), single);
});

test('10D-FIX: a changed reference or source version refuses the decision; the latest card is accepted', async () => {
  const s = await setup();
  const id = await s.add(U.staffBar, at(s.day, '23:00'));
  const other = await s.add(U.leaderBar, null);
  const third = await s.add(U.leaderHall, at(s.next, '01:00'));
  await s.sync(EARLY, id);
  const card = async () => (await s.get()).earlyLeaveReviewRecords.find(r => r.id === id);
  const write = (sql, args) => s.db.query(`update public.attendance_records set ${sql},updated_at=clock_timestamp() where id=$1`, args);
  const refused = async (seen, label) => {
    const answer = await s.post(decide(seen, 'use_raw'));
    assert.deepEqual([answer.status, answer.code], [409, 'REVIEW_CHANGED'], label);
    assert.deepEqual([(await s.record(id)).early_leave_minutes, (await s.audits(id)).length, await s.openCount()], [0, 0, 1], label);
  };
  let seen = await card();
  assert.deepEqual([seen.storeCheckOutCount, seen.storeOpenCount], [2, 1]);

  // Another employee checks out: at the current average (only the counts move), then corrected (only the average moves).
  await write('check_out_at=$2', [other, seen.storeAverageCheckOutAt]);
  await refused(seen, 'counts');
  const counted = await card();
  assert.deepEqual([counted.storeAverageCheckOutAt, counted.storeCheckOutCount, counted.storeOpenCount], [seen.storeAverageCheckOutAt, 3, 0]);
  await write('check_out_at=$2', [other, at(s.day, '22:00')]);
  await refused(counted, 'average');
  // A check-out cancelled: the day is open again.
  seen = await card();
  await write('check_out_at=null', [third]);
  await refused(seen, 'reopened');

  // The reviewed record itself: a note, then the same time written again. Times and minutes are equal, the version is not.
  for (const change of ["note='x'", 'check_out_at=check_out_at']) {
    seen = await card();
    await write(change, [id]);
    await refused(seen, change);
    const now = await card();
    assert.deepEqual([now.rawEarlyLeaveMinutes, now.actualCheckOutAt, now.storeAverageCheckOutAt], [seen.rawEarlyLeaveMinutes, seen.actualCheckOutAt, seen.storeAverageCheckOutAt]);
  }

  // The reference cannot be read: refused as such, nothing saved.
  seen = await card();
  s.hooks.failRead = (table, where) => table === 'attendance_records' && where.length === 1 && where[0].includes('"work_date"');
  const unread = await s.post(decide(seen, 'use_raw'));
  assert.deepEqual([unread.status, unread.code], [503, 'REVIEW_UNAVAILABLE']);
  assert.deepEqual([(await s.record(id)).early_leave_minutes, (await s.audits(id)).length, await s.openCount()], [0, 0, 1]);
  // The attendance screen (no seen values) does not need the reference and works as before.
  s.hooks.failRead = null;

  // An employee without a check-out never blocks by itself: the latest card is accepted with the existing minutes.
  assert.ok(seen.storeOpenCount > 0);
  assert.equal((await s.post(decide(seen, 'use_effective'))).ok, true);
  assert.deepEqual([(await s.record(id)).early_leave_minutes, (await s.audits(id)).length, await s.openCount()], [60, 1, 0]);

  // Missing check-out: the version is enough to refuse, the reference of the day is not part of it.
  const open = (await s.get()).unresolvedOpenRecords.find(r => r.id === third);
  await write("note='y'", [third]);
  assert.equal((await s.post(correct(open))).code, 'REVIEW_CHANGED');
  assert.equal((await s.record(third)).check_out_at, null);
  const latest = (await s.get()).unresolvedOpenRecords.find(r => r.id === third);
  await write('check_out_at=$2', [other, at(s.day, '22:30')]);
  assert.equal((await s.post(correct(latest))).ok, true);
});
