import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp, createDatabase, settingVersion } from './helpers/request-read-fixture.mjs';
import { attendanceBonusProgressIcon, shouldShowAttendancePerfectScoreBadge } from '../lib/payroll/attendance-bonus.ts';
import { payrollApplicabilityIcons } from '../lib/payroll/applicability-icons.ts';

const SETTINGS = 'store_setting_versions', EARLY = 'attendance_early_leave_contexts_v1';
const plain = value => JSON.parse(JSON.stringify(value, (_, item) => item instanceof Map ? [...item] : item));
const addDay = date => new Date(Date.parse(`${date}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
const VERSIONS = () => [
  settingVersion(1, '2026-07-01', { late: 5, early: 10 }),
  settingVersion(2, '2026-11-10', { late: 0, early: 0, closed: [1] }),
  settingVersion(3, '2026-11-20', { late: 15, early: 30, close: '02:00' }),
  settingVersion(4, '2026-11-20', { late: 8, early: 20, close: '02:00' }), // same date: higher id wins
  settingVersion(5, '2026-11-25', { late: 99, state: 'cancelled' }),
  settingVersion(6, '2026-12-20', { late: 60, early: 60, closed: [0, 1, 2] }), // scheduled for later
];

// Early checkouts (45 raw minutes): odd ids are already decided, even ids still need a review.
const contextsOf = (attendance, start, end, userId) => attendance.filter(row => row.check_out_at && row.work_date >= start && row.work_date <= end && (userId === null || row.user_id === userId)).map(row => {
  const raw = row.early_leave_minutes; const selection = raw > 10 && row.id % 2 ? (row.id % 3 ? 'use_raw' : 'use_effective') : null;
  return { id: row.id, user_id: row.user_id, work_date: row.work_date, rawEarlyLeaveMinutes: raw, earlyLeaveGraceMinutes: 10, effectiveEarlyLeaveMinutes: Math.max(0, raw - 10),
    normalCheckoutThresholdAt: `${row.work_date}T18:00:00+00:00`, earlyLeaveSelection: selection, earlyLeaveReviewRequired: raw > 10 && selection === null };
});

function fixture({ now, versions = VERSIONS(), earlyLeaveContexts, root, stubs, ...options }) {
  const people = [[1, 'monthly', 'minute', 9000000], [2, 'monthly', 'fixed_monthly', 12000000], [3, 'hourly', 'minute', 30000], [4, 'monthly', 'minute', 8000000]];
  const attendance = []; let id = 0;
  for (let date = '2026-10-01'; date <= '2026-12-12'; date = addDay(date)) for (const [userId] of people) {
    if (userId === 4 && date > '2026-11-15') continue;
    const kind = (Number(date.slice(8)) + userId) % 9; if (kind === 8) continue;
    const late = kind === 3 ? 12 : 0, early = kind === 5 ? 45 : 0;
    attendance.push({ id: ++id, user_id: userId, status: kind === 6 ? 'leave' : 'done', work_date: date, approval_status: kind === 6 ? 'approved' : null, note: null, updated_at: 'x',
      check_in_at: kind === 6 ? null : `${date}T09:${String(late).padStart(2, '0')}:00Z`, check_out_at: kind === 6 ? null : new Date(Date.parse(`${date}T18:00:00Z`) - early * 6e4).toISOString(),
      late_minutes: late, early_leave_minutes: early, work_minutes: kind === 6 ? 0 : 540 - late - early });
  }
  const tables = {
    users: people.map(([userId]) => ({ id: userId, name: `QA ${userId}`, full_name: null, username: `qa${userId}`, is_active: userId !== 4, role: 'staff', part: 'bar', position: null, birth_date: null,
      hire_date: '2026-08-01', termination_date: userId === 4 ? '2026-11-15' : null, is_system_account: false, payroll_eligible_override: null, level_program_enabled: false, level_base_date_override: null, level_base_mode: null, attendance_tracking_enabled: true })),
    attendance_records: attendance, attendance_record_manual_overrides: [{ attendance_record_id: 3, override_metric: 'late', override_action: 'normalize', revoked_at: null }],
    payroll_contract_versions: people.map(([userId, payType, basis, salary]) => ({ id: userId, user_id: userId, pay_type: payType, calculation_basis: basis, base_salary: salary, fixed_raise_amount: 0, standard_workdays: 26, standard_minutes_per_day: 540, time_block_minutes: 1, rounding_mode: 'none', late_adjustment_mode: 'separate', early_leave_adjustment_mode: 'separate', overtime_mode: 'ignore', paid_leave_mode: 'unpaid', effective_from: '2026-08-01', effective_to: null, revision: 1 })),
    employee_work_schedule_versions: people.map(([userId]) => ({ id: userId, user_id: userId, start_time: '16:00:00', end_time: '01:00:00', unpaid_break_minutes: 0, effective_from: '2026-08-01', effective_to: null, revision: 1, change_reason: null })),
    [SETTINGS]: versions,
    // Single-day group = automatic 200%; of the two-day group only the selected day pays a premium.
    store_holidays: [['2026-11-05', 'ONE', null], ['2026-11-12', 'PAIR', 2], ['2026-11-13', 'PAIR', null], ['2026-12-03', 'DEC', null]].map(([date, group, multiplier], index) => ({ id: index + 1, calendar_year: 2026, holiday_date: date, holiday_code: `H${index}`,
      name_ko: 'QA', name_vi: 'QA', holiday_group: group, is_paid_holiday: true, is_employer_selected: false, store_holiday_operation_policies: multiplier ? { internal_pay_multiplier: multiplier } : null })),
    employee_level_program_versions: [], payroll_part_time_extra_work_decisions: [],
    payroll_insurance_setting_versions: [{ id: 1, user_id: 1, is_enrolled: true, insurance_base_amount: 5000000, effective_month: '2026-08-01', revision: 1, created_by: 1, created_at: 'x', note: null }],
    payroll_settings: [{ id: 1, employee_insurance_rate_bp: 1050, employer_insurance_rate_bp: 2150, director_insurance_enabled: false, director_insurance_user_id: null, director_insurance_base_amount: 0, director_insurance_rate_bp: 0, director_employee_insurance_rate_bp: 0, late_major_threshold_minutes: 20, late_minor_penalty_minutes: 60, late_major_penalty_rate_bp: 5000, unauthorized_absence_penalty_days: 2, updated_at: 'x' }],
    payroll_monthly_adjustments: [{ id: 1, user_id: 1, kind: 'addition', category: 'bonus', amount: 100000, business_date: '2026-11-05', reason: 'qa', note: null, source_type: 'manual', source_key: null, created_at: 'x', cancelled_at: null, cancelled_by: null, cancellation_reason: null, payroll_month: '2026-11-01' }],
    payroll_tax_policy_versions: [{ id: 1, effective_month: '2026-08-01', personal_deduction_amount: 5000000, dependent_deduction_amount: 1000000, brackets: [{ lowerBoundAmount: 0, upperBoundAmount: null, rateBp: 500 }], revision: 1, created_by: 1, created_at: 'x', note: null }],
    payroll_tax_setting_versions: people.map(([userId]) => ({ id: userId, user_id: userId, effective_month: '2026-08-01', tax_mode: 'progressive', dependent_count: 0, burden_mode: 'employee', accounting_name: 'QA', insurance_deduction_mode: 'actual', manual_insurance_deduction_amount: 0, revision: 1, created_by: 1, created_at: 'x', note: null })),
    payroll_attendance_bonus_policy_versions: [{ id: 1, effective_month: '2026-08-01', minimum_actual_workdays: 1, allowed_late_count: 31, allowed_early_leave_count: 31, bonus_amount: 300000, revision: 1 }],
    payroll_attendance_bonus_eligibility_versions: people.map(([userId]) => ({ id: userId, user_id: userId, is_eligible: true, effective_month: '2026-08-01', revision: 1 })),
  };
  const db = createDatabase({ tables, rpc: {
    // Cutoff 03:00 in UTC+7.
    store_business_date_for_timestamp_v1: ({ p_timestamp }) => new Date(Date.parse(p_timestamp) + 4 * 36e5).toISOString().slice(0, 10),
    [EARLY]: earlyLeaveContexts ?? (({ p_start, p_end, p_user_id }) => contextsOf(attendance, p_start, p_end, p_user_id)), payroll_first_month_policies_v1: () => [],
  }, ...options });
  const load = createApp({ db, root, stubs, now: () => now });
  return { db, tables, load, overview: (month, opts) => load('lib/payroll/overview-server.ts').loadPayrollOverview(month, opts) };
}
const NOW = '2026-12-13T20:00:00+07:00';

async function assertSameAsIndependentLoaders(options, month, userId) {
  const shared = fixture(options); const overview = await shared.overview(month, userId === undefined ? undefined : { userId });
  const alone = fixture(options); const runs = alone.load('lib/payroll/monthly-run.ts'); const standings = alone.load('lib/attendance/monthly-standing-server.ts');
  const period = await runs.resolvePayrollOverviewPeriod(month); assert.deepEqual(plain(overview.period), plain(period));
  const snapshot = await runs.loadPayrollMonthSnapshot(month, { calculationEndDate: period.calculationEndDate, userId });
  const standing = await standings.loadMonthlyAttendanceStandings(month, { period, userId });
  const withoutBonus = plain(overview.snapshot); withoutBonus.employees.forEach(employee => { employee.items = employee.items.filter(item => item.category !== 'attendance_bonus'); });
  assert.deepEqual(withoutBonus, plain(snapshot));
  for (const employee of overview.employees) assert.deepEqual(plain(employee.attendanceStanding), plain(standing.standings.get(employee.userId) ?? null));
  // The shared request is byte-for-byte the request both loaders would have sent.
  const request = ({ db }) => db.calls.filter(call => call.name === SETTINGS).map(({ columns, filters, orders }) => ({ columns, filters, orders: orders.map(order => order) }));
  const [mine] = request(shared), theirs = request(alone);
  for (const other of theirs) assert.deepEqual(mine, other);
  const contexts = ({ db }) => db.calls.filter(call => call.name === EARLY).map(call => call.args);
  for (const other of contexts(alone)) assert.deepEqual(contexts(shared)[0], other);
  return { overview, shared: shared.db.count(SETTINGS), alone: alone.db.count(SETTINGS), sharedEarly: contexts(shared).length, aloneEarly: contexts(alone).length };
}

for (const [label, month, now, userId, expected] of [
  ['current month, all staff', '2026-12', NOW, undefined, 1], ['past month with revisions changing mid-month, all staff', '2026-11', NOW, undefined, 1],
  ['past month on one revision', '2026-10', NOW, undefined, 1], ['past month, one employee', '2026-11', NOW, 1, 1], ['current month, one employee', '2026-12', NOW, 3, 1],
  ['month before the early-leave review policy', '2026-08', NOW, undefined, 1],
  ['future month', '2027-01', NOW, undefined, 0], ['first business day: nothing to calculate', '2026-12', '2026-12-01T20:00:00+07:00', undefined, 0],
  ['second business day', '2026-12', '2026-12-02T20:00:00+07:00', undefined, 1],
]) test(`${label}: settings history read ${expected}x, early-leave contexts shared, results equal the independent loaders`, async () => {
  const result = await assertSameAsIndependentLoaders({ now }, month, userId);
  assert.equal(result.shared, expected); assert.equal(result.alone, expected * 2);
  // The early-leave review policy starts 2026-09-01; the loader itself still decides that.
  const early = month < '2026-09' ? 0 : expected; assert.deepEqual([result.sharedEarly, result.aloneEarly], [early, early * 2]);
  if (expected) assert.ok(result.overview.employees.length > 0 && result.overview.snapshot.sourceSnapshot.storeSettingRevisions.length > 0);
});

test('revision selection: cancelled and later versions are excluded, and the higher id wins on the same effective date', async () => {
  const { overview } = await assertSameAsIndependentLoaders({ now: NOW }, '2026-11');
  assert.deepEqual([...overview.snapshot.sourceSnapshot.storeSettingRevisions], [1, 2, 4]);
});

test('empty settings and a missing attendance policy keep their existing results', async () => {
  assert.deepEqual([...(await assertSameAsIndependentLoaders({ now: NOW, versions: [] }, '2026-11')).overview.snapshot.sourceSnapshot.storeSettingRevisions], []);
  await assertSameAsIndependentLoaders({ now: NOW, versions: [settingVersion(1, '2026-07-01', { policy: false })] }, '2026-11');
});

test('the fixture really contains undecided and decided early leaves and holiday premiums', async () => {
  const { overview } = await assertSameAsIndependentLoaders({ now: NOW }, '2026-11');
  const employees = overview.snapshot.employees; const items = employees.flatMap(employee => employee.items);
  assert.ok(employees.flatMap(employee => employee.reviews).some(review => review.warningCode === 'EARLY_LEAVE_REVIEW_REQUIRED'));
  assert.ok(items.some(item => item.category === 'early_leave_deduction' && item.amount > 0));
  const premiums = items.filter(item => item.category === 'holiday_work_premium');
  assert.deepEqual([...new Set(premiums.map(item => item.businessDate))].sort(), ['2026-11-05', '2026-11-12']); assert.ok(premiums.every(item => item.amount > 0));
});

test('no early-leave contexts: still one read and the existing results', async () => {
  const result = await assertSameAsIndependentLoaders({ now: NOW, earlyLeaveContexts: () => [] }, '2026-11');
  assert.deepEqual([result.sharedEarly, result.aloneEarly], [1, 2]);
});

test('a failed early-leave read fails the overview with the existing error, once, with no unhandled rejection', async () => {
  const unhandled = []; const listen = error => unhandled.push(error); process.on('unhandledRejection', listen);
  try {
    const f = fixture({ now: NOW, fail: call => call.name === EARLY ? { code: '57014', message: 'timeout' } : null });
    await assert.rejects(f.overview('2026-11'), /^Error: EARLY_LEAVE_REVIEW_READ_FAILED:57014$/);
    await new Promise(done => setTimeout(done, 20));
    assert.equal(f.db.count(EARLY), 1); assert.deepEqual(unhandled, []);
  } finally { process.off('unhandledRejection', listen); }
});

test('shared early-leave contexts are separate copies, and any different argument reads directly', async () => {
  const f = fixture({ now: NOW }); const { loadEarlyLeaveReviewContexts: read } = f.load('lib/attendance/early-leave-review-server.ts');
  const range = ['2026-11-01', '2026-11-30']; const shared = { start: range[0], end: range[1], userId: undefined, promise: read(...range) };
  const [a, b] = await Promise.all([read(...range, undefined, shared), read(...range, undefined, shared)]);
  assert.equal(f.db.count(EARLY), 1); const original = plain(b); const [id] = a.keys(); assert.ok(Object.values(b.get(id)).every(value => value === null || typeof value !== 'object'));
  a.get(id).earlyLeaveReviewRequired = 'changed'; a.delete([...a.keys()][1]); assert.deepEqual(plain(b), original); assert.deepEqual(plain(await shared.promise), original);
  for (const args of [['2026-11-02', range[1]], [range[0], '2026-11-29'], [...range, 1]]) { const before = f.db.count(EARLY); await read(...args, ...(args.length === 2 ? [undefined] : []), shared); assert.equal(f.db.count(EARLY), before + 1); }
});

test('staffCurrent and independent loader calls keep their own early-leave read', async () => {
  const f = fixture({ now: NOW }); const { loadMonthlyAttendanceStandings } = f.load('lib/attendance/monthly-standing-server.ts');
  const foreign = { start: '2026-12-01', end: '2026-12-12', userId: undefined, promise: Promise.reject(new Error('must not be used')) }; foreign.promise.catch(() => {});
  await loadMonthlyAttendanceStandings('2026-12', { staffCurrent: true, earlyLeaveContextsRead: foreign });
  await loadMonthlyAttendanceStandings('2026-12'); await loadMonthlyAttendanceStandings('2026-12', { userId: 1, earlyLeaveContextsRead: foreign });
  assert.deepEqual(f.db.calls.filter(call => call.name === EARLY).map(call => [call.args.p_end, call.args.p_user_id]), [['2026-12-13', null], ['2026-12-12', null], ['2026-12-12', 1]]);
});

test('a failed settings read fails the overview as before, once, with no unhandled rejection', async () => {
  const unhandled = []; const listen = error => unhandled.push(error); process.on('unhandledRejection', listen);
  try {
    const f = fixture({ now: NOW, fail: call => call.name === SETTINGS ? { code: '57014', message: 'timeout' } : null });
    await assert.rejects(f.overview('2026-11'), /PAYROLL_MONTH_SNAPSHOT_READ_FAILED|MONTHLY_ATTENDANCE_STANDING_READ_FAILED/);
    await new Promise(done => setTimeout(done, 20));
    assert.equal(f.db.count(SETTINGS), 1); assert.deepEqual(unhandled, []);
  } finally { process.off('unhandledRejection', listen); }
});

test('both consumers stay parallel: all loader reads start before the settings read finishes', async () => {
  let finished = false; const startedAfter = [];
  const f = fixture({ now: NOW, latency: call => { if (finished && !['payroll_attendance_bonus_policy_versions', 'payroll_attendance_bonus_eligibility_versions', 'payroll_first_month_policies_v1', 'attendance_record_manual_overrides'].includes(call.name)) startedAfter.push(call.name);
    if (call.name !== SETTINGS) return 0; setTimeout(() => { finished = true; }, 25); return 30; } });
  await f.overview('2026-11'); assert.deepEqual(startedAfter, []);
});

test('a loader whose last calculation date differs ignores the shared read and queries its own range', async () => {
  const f = fixture({ now: NOW }); const { loadMonthlyAttendanceStandings } = f.load('lib/attendance/monthly-standing-server.ts');
  const poisoned = { lastDate: '2026-12-12', promise: Promise.resolve({ data: null, error: { message: 'must not be used' } }) };
  const staff = await loadMonthlyAttendanceStandings('2026-12', { staffCurrent: true, settingTimelineRead: poisoned });
  assert.equal(staff.asOfDate, '2026-12-13'); assert.deepEqual(f.db.calls.find(call => call.name === SETTINGS).filters, ['state.eq.active', 'effective_from_business_date.lte.2026-12-13']);
  await assert.rejects(loadMonthlyAttendanceStandings('2026-12', { settingTimelineRead: poisoned }), /MONTHLY_ATTENDANCE_STANDING_READ_FAILED/);
});

test('03:00 Vietnam boundary at the month turn moves the calculation range and the settings range together', async () => {
  for (const [time, month, last] of [['2026-12-01T02:59:59', '2026-11', '2026-11-29'], ['2026-12-01T03:00:00', '2026-11', '2026-11-30'], ['2026-12-01T03:00:01', '2026-11', '2026-11-30'],
    ['2026-12-02T02:59:59', '2026-12', null], ['2026-12-02T03:00:00', '2026-12', '2026-12-01'], ['2026-12-02T03:00:01', '2026-12', '2026-12-01']]) {
    const now = `${time}+07:00`; const f = fixture({ now }); const { period } = await f.overview(month);
    assert.equal(period.calculationEndDate, last, time);
    assert.deepEqual(f.db.calls.filter(call => call.name === SETTINGS).map(call => call.filters[1]), last ? [`effective_from_business_date.lte.${last}`] : []);
    await assertSameAsIndependentLoaders({ now }, month);
  }
});

/** What the five screens show for employee 1, from the real routes and loader. Days not named in `worked` are approved leave. */
async function bonusIcons({ now, month = '2026-12', worked, last = 31, minimum = 26, eligible = true, user = {}, late = [] }) {
  const f = fixture({ now, versions: [settingVersion(1, '2026-07-01', { late: 0, early: 0 })], earlyLeaveContexts: () => [],
    stubs: { '@/lib/attendance/server-api': { requireAttendanceActor: async () => ({ ok: true, actor: { id: 1 } }), attendanceJson: (body, status = 200) => ({ body, status }) } } });
  const policy = f.tables.payroll_attendance_bonus_policy_versions[0]; Object.assign(policy, { minimum_actual_workdays: minimum, allowed_late_count: 0, allowed_early_leave_count: 0 });
  f.tables.payroll_attendance_bonus_eligibility_versions[0].is_eligible = eligible; Object.assign(f.tables.users[0], user);
  f.tables.attendance_records.splice(0, Infinity, ...Array.from({ length: last }, (_, index) => {
    const date = `${month}-${String(index + 1).padStart(2, '0')}`, work = worked.includes(index + 1), minutes = late.includes(index + 1) ? 12 : 0;
    return { id: index + 1, user_id: 1, status: work ? 'done' : 'leave', work_date: date, approval_status: work ? null : 'approved', note: null, updated_at: 'x', check_in_at: work ? `${date}T09:${String(minutes).padStart(2, '0')}:00Z` : null,
      check_out_at: work ? `${date}T18:00:00Z` : null, late_minutes: minutes, early_leave_minutes: 0, work_minutes: work ? 540 - minutes : 0 };
  }));
  const get = async (route, query) => { const { body } = await f.load(`app/api/attendance/${route}/route.ts`).GET({ url: `http://localhost/?month=${month}${query}` }); assert.equal(body.ok, true); return body.summaries ? body.summaries.find(row => row.userId === 1) : body; };
  const admin = await get('monthly-summary', ''), today = await get('monthly-summary', '&scope=staff_current'), self = await get('payroll-summary', ''), overview = await f.overview(month);
  const employee = overview.employees.find(row => row.userId === 1), show = row => shouldShowAttendancePerfectScoreBadge(row.attendanceBonusEligible, row.perfectAttendanceCurrent);
  const payroll = payrollApplicabilityIcons({ employee, month, future: overview.period.future, monthClosed: month < now.slice(0, 7), attendanceBonusEligible: overview.attendanceBonusEligibleUserIds.includes(1), mealAllowanceEligible: false, lang: 'ko' });
  return { admin: attendanceBonusProgressIcon(admin.attendanceBonusEligible, admin.perfectAttendanceCurrent), leave: show(admin), today: show(today), self: show(self), payroll: payroll.some(icon => icon.key === 'attendance'),
    paid: employee.automaticIncentives.filter(item => item.category === 'attendance_bonus').map(item => item.amount), standing: Object.keys(employee.attendanceStanding).sort() };
}
const range = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);
const SHOWN = { admin: 'perfect', leave: true, today: true, self: true, payroll: true }, HIDDEN = { admin: null, leave: false, today: false, self: false, payroll: false };
const eve = day => `2026-12-${String(day).padStart(2, '0')}T20:00:00+07:00`; // the evening of a business day that is still open

for (const [label, input, expected, paid = []] of [
  ['2 days worked, 29 on leave', { now: eve(30), worked: [1, 2] }, HIDDEN],
  ['the minimum can still be reached', { now: eve(13), worked: range(1, 12), last: 12 }, SHOWN],
  ['exactly the minimum when every day left is worked', { now: eve(13), worked: range(6, 12), last: 12 }, SHOWN],
  ['one day short even when every day left is worked', { now: eve(13), worked: range(7, 12), last: 12 }, HIDDEN],
  ['today already checked out is not counted twice: exact', { now: eve(13), worked: range(6, 13), last: 13 }, SHOWN],
  ['today already checked out is not counted twice: one short', { now: eve(13), worked: range(7, 13), last: 13 }, HIDDEN],
  ['02:59 still belongs to the open day', { now: '2026-12-14T02:59:59+07:00', worked: range(6, 12), last: 12 }, SHOWN],
  ['the minimum is the policy, not 26', { now: eve(30), worked: [1, 2], minimum: 4 }, SHOWN],
  ['a known last day leaves too few days', { now: eve(13), worked: range(1, 12), last: 12, user: { termination_date: '2026-12-25' } }, HIDDEN],
  ['not a target', { now: eve(13), worked: range(1, 12), last: 12, eligible: false }, HIDDEN],
  ['a late day keeps the eligible mark of the admin list as before', { now: eve(13), worked: range(1, 12), last: 12, late: [5] }, { ...HIDDEN, admin: 'eligible' }],
  ['a finished month that met the conditions', { now: '2027-01-05T20:00:00+07:00', worked: range(1, 26) }, SHOWN, [300000]],
  ['a finished month one day short', { now: '2027-01-05T20:00:00+07:00', worked: range(1, 25) }, HIDDEN],
]) test(`attendance bonus icon on the five screens: ${label}`, async () => {
  const { paid: amounts, standing, ...icons } = await bonusIcons(input);
  assert.deepEqual(icons, expected); assert.deepEqual(amounts, paid);
  // The standing is part of the payment snapshot and its hash: nothing may be added to it.
  assert.deepEqual(standing, ['actualWorkDays', 'blockingCount', 'blockingReasons', 'earlyLeaveCount', 'lateCount', 'perfectAttendanceCurrent', 'unauthorizedAbsenceCount']);
});

test('attendance bonus icon: a future month shows none on the month screens', async () => {
  const icons = await bonusIcons({ now: '2026-11-13T20:00:00+07:00', worked: [], last: 0 });
  assert.deepEqual([icons.leave, icons.self, icons.payroll, icons.admin], [false, false, false, 'eligible']);
});
