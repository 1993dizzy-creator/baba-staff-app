import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createApp, createDatabase, settingsOverviewRpc, settingVersion } from './helpers/request-read-fixture.mjs';

const OVERVIEW = 'store_get_settings_overview_v1', OVERRIDES = 'store_business_day_overrides', SCHEDULES = 'employee_work_schedule_versions';
const DAYS = ['2026-12-01', '2026-12-04', '2026-12-05', '2026-12-08', '2026-12-10'];
const override = (id, date, close) => ({ id, business_date: date, actual_close_time: close, reason: null, state: 'active', created_by: 1, created_at: 'x', updated_by: null, updated_at: null, cancelled_by: null, cancelled_at: null });

function fixture({ size = 10, dates = DAYS, now = '2026-12-13T20:00:00+07:00', root, ...options } = {}) {
  const tables = {
    // ids 1..n; #2 is deactivated, #3 has left, #4 has no users row at all (orphan).
    users: Array.from({ length: size }, (_, i) => ({ id: i + 1, username: `u${i + 1}`, name: `QA ${i + 1}`, is_active: i !== 1 && i !== 2,
      termination_date: i === 2 ? '2026-12-02' : null, work_start_time: '16:00:00', work_end_time: i % 2 ? '23:00:00' : '01:00:00' })).filter(user => user.id !== 4),
    attendance_records: Array.from({ length: size }, (_, i) => ({ id: 100 + i, user_id: i + 1, work_date: dates[i % dates.length], check_in_at: `${dates[i % dates.length]}T09:0${i % 10}:00Z`, check_out_at: null })),
    employee_work_schedule_versions: Array.from({ length: size }, (_, i) => ({ id: i + 1, user_id: i + 1, start_time: '16:00:00', end_time: `${20 + i % 4}:${i % 2 ? '30' : '00'}:00`, effective_from: '2026-11-01', effective_to: null })).filter((_, i) => i % 5 !== 4),
    store_setting_versions: [settingVersion(1, '2026-11-01'), settingVersion(2, '2026-12-05', { early: 25, missing: 90, close: '02:00' })],
    store_business_day_overrides: [override(1, DAYS[1], '22:15:00'), { ...override(2, DAYS[2], '21:00:00'), state: 'cancelled' }],
    store_attendance_policies: [1, 2].map(id => ({ setting_version_id: id, late_grace_minutes: 7, early_leave_grace_minutes: 13, missing_checkout_grace_minutes: 45 })),
  };
  const db = createDatabase({ tables, rpc: { [OVERVIEW]: settingsOverviewRpc(tables), attendance_early_leave_contexts_v1: () => [] }, ...options });
  const clock = { now };
  const load = createApp({ db, root, now: () => clock.now, stubs: {
    '@/lib/attendance/server-api': { requireAttendanceActor: async () => ({ ok: true, actor: { id: 99, role: 'owner' } }), attendanceAuthFailure: () => { throw new Error('unexpected'); } },
    '@/lib/notifications/leave-pending': { scheduleLeaveNotification() {} },
  } });
  return { db, tables, clock, load, get: () => load('app/api/attendance/admin/route.ts').GET(new Request('https://qa.invalid/api/attendance/admin')) };
}

// The unshared per-employee path (still used by every write route) is the reference result.
async function reference(options) {
  const f = fixture(options);
  const { resolveAttendanceRecordPolicy } = f.load('lib/attendance/policy-resolution-adapter.ts');
  const { getAdminMissingCheckoutReviewAt, isAdminMissingCheckoutReviewAvailable } = f.load('lib/attendance/policy-engine.ts');
  const { getAttendanceWorkDate } = f.load('lib/attendance/time.ts');
  const rows = [];
  for (const record of f.tables.attendance_records.filter(row => row.work_date <= getAttendanceWorkDate()).sort((a, b) => a.work_date < b.work_date ? -1 : a.work_date > b.work_date ? 1 : 0)) {
    const user = f.tables.users.find(row => row.id === record.user_id) ?? null;
    const policy = await resolveAttendanceRecordPolicy({ userId: record.user_id, workDate: record.work_date, fallbackScheduledStartTime: user?.work_start_time ?? null,
      fallbackScheduledEndTime: user?.work_end_time ?? null, checkInAt: record.check_in_at, checkOutAt: null, now: new Date(f.clock.now).toISOString() });
    if (isAdminMissingCheckoutReviewAvailable({ checkInAt: record.check_in_at, checkOutAt: null, effectiveStoreCloseAt: policy.effectiveStoreCloseAt, now: new Date(f.clock.now) }))
      rows.push({ id: record.id, auto: policy.normalCheckoutThresholdAt, review: getAdminMissingCheckoutReviewAt(policy.effectiveStoreCloseAt), active: user?.is_active ?? null });
  }
  return rows;
}
const simplify = response => response.body.unresolvedOpenRecords.map(row => ({ id: row.id, auto: row.auto_close_at, review: row.admin_review_at, active: row.user?.is_active ?? null }));
async function quiet(run) { const warn = console.warn, seen = []; console.warn = (...args) => seen.push(args[0]); try { return { value: await run(), seen }; } finally { console.warn = warn; } }

for (const [size, dates] of [[0, DAYS], [1, DAYS], [5, DAYS], [5, DAYS.slice(1, 2)], [10, DAYS.slice(0, 3)], [10, DAYS], [18, DAYS], [18, DAYS.slice(2, 3)]]) {
  test(`${size} open records over ${new Set(dates).size} date(s): settings run once per date, close overrides and schedules once per employee, same result`, async () => {
    const f = fixture({ size, dates }); const response = await f.get();
    const days = Math.min(size, dates.length);
    assert.equal(response.status, 200);
    assert.deepEqual([f.db.count(OVERVIEW), f.db.count(OVERRIDES), f.db.count(SCHEDULES), f.db.count('store_attendance_policies')], [days, size, size, 0]);
    assert.deepEqual(new Set(f.db.calls.filter(call => call.name === OVERVIEW).map(call => call.args.p_business_date)), new Set(dates.slice(0, days)));
    assert.deepEqual(simplify(response), await reference({ size, dates }));
    assert.equal(response.body.unresolvedOpenRecords.length, size);
  });
}

test('each date keeps its own revision, hours and real close override; a cancelled override is ignored', async () => {
  const f = fixture({ size: 5 }); const byId = new Map(simplify(await f.get()).map(row => [row.id, row]));
  const review = id => byId.get(id).review;
  assert.equal(new Date(review(100)).toISOString(), '2026-12-01T18:30:00.000Z'); // revision 1, close 01:00
  assert.equal(new Date(review(101)).toISOString(), '2026-12-04T15:45:00.000Z'); // override 22:15
  assert.equal(new Date(review(102)).toISOString(), '2026-12-05T19:30:00.000Z'); // revision 2, close 02:00
});

test('an override read failure stays with the employee who hit it; everyone else already has their own read', async () => {
  const date = DAYS.slice(1, 2);
  const f = fixture({ size: 5, dates: date, fail: call => call.name === OVERRIDES && call.nth === 1 ? { code: '57014', message: 'timeout' } : null });
  const { value: response, seen } = await quiet(f.get);
  assert.equal(response.status, 200);
  assert.deepEqual(seen, ['[BUSINESS_DAY_OVERRIDE_UNAVAILABLE]']);
  assert.equal(f.db.count(OVERRIDES), 5);
  assert.equal(f.db.count(OVERVIEW), 1);
  const reviews = simplify(response).map(row => new Date(row.review).toISOString());
  assert.deepEqual(reviews, ['2026-12-04T18:30:00.000Z', ...Array(4).fill('2026-12-04T15:45:00.000Z')]);
});

for (const [label, dates, slow] of [
  ['the first read only', DAYS.slice(1, 2), call => call.nth === 1], ['every read', DAYS.slice(1, 2), () => true],
  ['every read over five dates', DAYS, () => true], ['one date out of three', DAYS.slice(0, 3), call => call.filters.includes(`business_date.eq.${DAYS[1]}`)],
]) test(`override timeout on ${label}: no per-employee read ever waits for another one to finish`, async () => {
  const perEmployee = [OVERRIDES, SCHEDULES]; let finished = 0; const startedLate = []; const hit = call => call.name === OVERRIDES && slow(call);
  const f = fixture({ size: 18, dates, fail: call => hit(call) ? { code: '57014', message: 'timeout' } : null, latency: call => {
    if (perEmployee.includes(call.name) && finished) startedLate.push(call.name);
    if (!hit(call)) return 0; setTimeout(() => { finished++; }, 30); return 35; } });
  const { value: response, seen } = await quiet(f.get);
  assert.equal(response.status, 200); assert.ok(finished > 0); assert.deepEqual(startedLate, []);
  assert.deepEqual([f.db.count(OVERRIDES), f.db.count(SCHEDULES), f.db.count(OVERVIEW)], [18, 18, dates.length]);
  assert.equal(seen.length, finished);
});

test('a persistent override failure falls back exactly like the unshared path without extra retries', async () => {
  const options = { size: 10, fail: call => call.name === OVERRIDES ? { code: '57014', message: 'timeout' } : null };
  const f = fixture(options); const { value: response, seen } = await quiet(f.get);
  assert.equal(response.status, 200); assert.equal(f.db.count(OVERRIDES), 10); assert.equal(seen.length, 10);
  assert.deepEqual(simplify(response), (await quiet(() => reference(options))).value);
});

test('a settings failure or timeout on any date still fails the whole list with the same 500, without retrying', async () => {
  for (const error of [{ code: 'XX000', message: 'boom' }, { code: '57014', message: 'canceling statement due to statement timeout' }]) {
    const f = fixture({ size: 10, fail: call => call.name === OVERVIEW && call.args.p_business_date === DAYS[3] ? error : null });
    const response = await f.get();
    assert.equal(response.status, 500); assert.equal(response.body.ok, false); assert.equal(f.db.count(OVERVIEW), 5);
  }
});

test('missing settings use the default settings, and a missing attendance policy keeps its per-employee lookup', async () => {
  const none = fixture({ size: 5 }); none.tables.store_setting_versions.length = 0;
  const response = await none.get(); assert.equal(response.status, 200); assert.equal(none.db.count(OVERVIEW), 5); assert.equal(none.db.count('store_attendance_policies'), 0);
  const partial = fixture({ size: 10 }); partial.tables.store_setting_versions.forEach(row => { row.store_attendance_policies = null; });
  assert.equal((await partial.get()).status, 200);
  assert.deepEqual([partial.db.count(OVERVIEW), partial.db.count('store_attendance_policies')], [5, 10]);
});

test('nothing is shared between concurrent requests, and the next request sees changed settings', async () => {
  const f = fixture({ size: 6, dates: DAYS.slice(4) });
  const [a, b] = await Promise.all([f.get(), f.get()]);
  assert.deepEqual(a, b); assert.equal(f.db.count(OVERVIEW), 2); assert.equal(f.db.count(OVERRIDES), 12);
  f.tables.store_setting_versions.push(settingVersion(3, DAYS[4], { close: '23:00' }));
  const changed = await f.get();
  assert.notEqual(simplify(changed)[0].review, simplify(a)[0].review);
  f.tables.store_business_day_overrides.push(override(9, DAYS[4], '21:30:00'));
  assert.equal(new Date(simplify(await f.get())[0].review).toISOString(), '2026-12-10T15:00:00.000Z');
});

test('03:00 Vietnam boundary and month turn: candidates and times equal the unshared path', async () => {
  const dates = ['2026-11-29', '2026-11-30', '2026-12-01'];
  const seen = {};
  for (const time of ['02:59:59', '03:00:00', '03:00:01']) {
    const options = { size: 9, dates, now: `2026-12-01T${time}+07:00` };
    const f = fixture(options); const rows = simplify(await f.get());
    assert.deepEqual(rows, await reference(options));
    seen[time] = f.db.calls.filter(call => call.name === OVERVIEW).map(call => call.args.p_business_date);
  }
  assert.deepEqual(seen, { '02:59:59': dates.slice(0, 2), '03:00:00': dates, '03:00:01': dates });
});

test('only the admin GET list passes the shared reads; every write path and the other routes read directly', () => {
  const admin = readFileSync('app/api/attendance/admin/route.ts', 'utf8'); const post = admin.indexOf('export async function POST');
  assert.equal((admin.match(/createAttendancePolicyDateReads\(\)/g) ?? []).length, 1);
  assert.ok(admin.indexOf('createAttendancePolicyDateReads()') > admin.indexOf('export async function GET') && admin.lastIndexOf('dateReads') < post);
  for (const route of ['check-in', 'check-out', 'records']) assert.doesNotMatch(readFileSync(`app/api/attendance/${route}/route.ts`, 'utf8'), /dateReads|DateReads/);
  // The reader may only be created by a caller, never held at module level.
  assert.doesNotMatch(readFileSync('lib/attendance/policy-resolution-adapter.ts', 'utf8'), /^(?:const|let|var) /m);
});
