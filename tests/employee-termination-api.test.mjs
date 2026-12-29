// BABA-NOTIFICATION-11-B3-C-RETIRE-SAFE-FIX-01, -FIX-02: the real PATCH handler of /api/admin/users with an in-memory database
// boundary, and the real payroll calculation before and after a termination. No environment and no remote client.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { runInThisContext } from 'node:vm';
import ts from 'typescript';

const external = createRequire(import.meta.url);
function loader(stubs = new Map()) {
  const cache = new Map();
  return function load(file) {
    const path = resolve(file); if (cache.has(path)) return cache.get(path).exports;
    const loaded = { exports: {} }; cache.set(path, loaded);
    const code = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const local = (name) => {
      if (stubs.has(name)) return stubs.get(name);
      if (name === 'server-only') return {};
      if (name === '@/lib/supabase/server') return { supabaseServer: new Proxy({}, { get() { throw new Error('no remote access'); } }) };
      if (!name.startsWith('.') && !name.startsWith('@/')) return external(name);
      let child = name.startsWith('@/') ? resolve(name.slice(2)) : resolve(dirname(path), name);
      if (!existsSync(child)) child += '.ts';
      return load(child);
    };
    runInThisContext(`(function(require,module,exports){${code}\n})`, { filename: path })(local, loaded, loaded.exports);
    return loaded.exports;
  };
}

const TODAY = '2026-11-10', V11 = 'employee_update_profile_and_level_v11', V4 = 'employee_rehire_with_level_policy_v4';
function api({ target: extra = {}, actor = { ok: true, actor: { id: 1, username: 'owner' } }, answers = [] } = {}) {
  const target = { id: 5, username: 'fixture', name: 'QA', role: 'staff', part: 'hall', position: 'old label', hire_date: '2025-11-02', termination_date: null, is_active: true, is_system_account: false,
    work_start_time: '16:00', work_end_time: '01:00', level_program_enabled: true, level_base_date_override: null, level_base_mode: 'hire_month', ...extra };
  const calls = [], version = { id: 1, enabled: true, effectiveFrom: '2025-12-01', effectiveTo: null, baseDate: '2025-11-01', baseDateMode: 'hire_month', revision: 3 };
  const db = {
    from() { return { select() { return this; }, eq(_key, id) { this.id = id; return this; }, async maybeSingle() { return { data: Number(this.id) === 5 ? target : null, error: null }; } }; },
    async rpc(name, args) {
      calls.push({ name, args });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      if (answer) return { data: null, error: answer };
      const values = { ...args.p_updates }; delete values.termination_context;
      return { data: { ...target, ...values }, error: null };
    },
  };
  const stubs = new Map([
    ['next/server', { NextResponse: { json: (value, init) => Response.json(value, init) } }],
    ['@/lib/supabase/server', { supabaseServer: db }],
    ['@/lib/auth/server-auth', { requireRole: async (roles) => { assert.deepEqual(roles, ['owner', 'master']); return actor; } }],
    ['@/lib/employee-level/server', { loadEmployeeLevelProgramVersions: async () => new Map([[5, version]]), getEmployeeLevelInfo: () => ({ eligible: true, level: 0 }), applyEmployeeLevelProgramVersion: (user) => user, withEmployeeLevelInfo: (user) => ({ ...user, levelInfo: {} }) }],
    ['@/lib/payroll/meal-allowance-eligibility-server', { loadMealAllowanceEligibilityAt: async () => new Map() }],
  ]);
  const load = loader(stubs);
  stubs.set('@/lib/employment/termination-policy', { ...load('lib/employment/termination-policy.ts'), getVietnamDateKey: () => TODAY });
  const { PATCH } = load('app/api/admin/users/route.ts');
  const send = async (body) => { const response = await PATCH(new Request('http://fixture/api/admin/users', { method: 'PATCH', body: JSON.stringify({ id: 5, lang: 'ko', ...body }) })); return { status: response.status, body: await response.json() }; };
  const seen = { hireDate: target.hire_date, terminationDate: target.termination_date, isActive: target.is_active, role: target.role };
  return { calls, send, seen, terminate: (more = {}) => send({ action: 'terminate', confirmed: true, terminationDate: '2026-11-09', terminationReason: ' moved ', terminationExpected: seen, ...more }) };
}
const failure = (message, details) => ({ message, details });
const quiet = async (run) => { const kept = console.error; console.error = () => {}; try { return await run(); } finally { console.error = kept; } };

test('a termination sends the last day, the access and what was seen, and nothing else about the employee', async () => {
  const { terminate, calls } = api();
  // Whatever else a caller adds is ignored: only the calendar's own fields are read.
  const { status, body } = await terminate({ updates: { role: 'owner', name: 'X', hire_date: '2020-01-01' }, levelProgramEnabled: false, levelBaseDateMode: 'override', levelEffectiveFrom: '2026-12-01', levelPolicyEdit: true });
  assert.equal(status, 200); assert.equal(body.user.termination_date, '2026-11-09'); assert.equal(body.user.is_active, false); assert.equal('password' in body.user, false);
  assert.equal(calls.length, 1); assert.equal(calls[0].name, V11);
  assert.deepEqual(calls[0].args.p_updates, { termination_date: '2026-11-09', is_active: false,
    termination_context: { expectedHireDate: '2025-11-02', expectedTerminationDate: null, expectedIsActive: true, expectedRole: 'staff', source: 'attendance_calendar', reason: 'moved' } });
  const { p_effective_from, p_change_reason, p_actor_id, p_actor_username, p_level_program_enabled, p_base_date_mode } = calls[0].args;
  assert.deepEqual({ p_effective_from, p_change_reason, p_actor_id, p_actor_username, p_level_program_enabled, p_base_date_mode },
    { p_effective_from: null, p_change_reason: null, p_actor_id: 1, p_actor_username: 'owner', p_level_program_enabled: true, p_base_date_mode: 'hire_month' });
});

test('no login, no permission, another employee, a changed employment and wrong dates never reach the database function', async () => {
  for (const [status, code] of [[401, 'UNAUTHENTICATED'], [403, 'FORBIDDEN']]) {
    const { terminate, calls } = api({ actor: { ok: false, status, code } });
    assert.equal((await terminate()).status, status); assert.equal(calls.length, 0);
  }
  const { terminate, calls, seen } = api();
  assert.equal((await terminate({ id: 6 })).status, 404);
  for (const value of [undefined, {}, { ...seen, hireDate: '2025-11-03' }, { ...seen, terminationDate: '2026-11-01' }, { ...seen, isActive: false }, { ...seen, role: 'leader' }, { hireDate: seen.hireDate, terminationDate: null }]) {
    const { status, body } = await terminate({ terminationExpected: value });
    assert.deepEqual([status, body.code], [409, 'TERMINATION_STALE'], JSON.stringify(value));
  }
  for (const value of [{ confirmed: false }, { confirmed: 'true' }, { terminationDate: null }, { terminationDate: '2026-02-30' }]) assert.equal((await terminate(value)).status, 400, JSON.stringify(value));
  // The route decides "after today" with the real clock.
  for (const value of ['2099-01-01', '2025-11-01']) assert.equal((await terminate({ terminationDate: value })).status, 400, value);
  assert.equal(calls.length, 0);
  // Somebody else already ended it, with the same date: this request does not claim that it saved.
  const ended = api({ target: { termination_date: '2026-11-09', is_active: false } });
  assert.deepEqual((await ended.terminate()).body.code, 'TERMINATION_STALE');
  assert.deepEqual((await ended.terminate({ terminationExpected: { hireDate: '2025-11-02', terminationDate: null, isActive: true, role: 'staff' } })).body.code, 'TERMINATION_STALE');
  assert.equal(ended.calls.length, 0);
  // The accounts without the button on the calendar.
  for (const target of [{ role: 'owner' }, { role: 'master' }, { is_system_account: true }]) {
    const other = api({ target }), { status, body } = await other.terminate();
    assert.deepEqual([status, body.code, other.calls.length], [403, 'TERMINATION_NOT_ALLOWED', 0]);
  }
});

test('every refusal of the database is explained in both languages, and nothing is repeated but a proven busy month', async () => {
  const answers = [['TERMINATION_STALE', 409], ['TERMINATION_PAYROLL_LOCKED', 409, '2026-10'], ['TERMINATION_OPEN_ATTENDANCE', 409, '2026-11-08'], ['TERMINATION_ATTENDANCE_AFTER', 409, '2026-11-10'],
    ['TERMINATION_DATE_IN_FUTURE', 400], ['TERMINATION_DATE_BEFORE_HIRE_DATE', 400], ['TERMINATION_NOT_ALLOWED', 403]];
  for (const [code, status, detail] of answers) {
    const texts = [];
    for (const lang of ['ko', 'vi']) {
      const { terminate, calls } = api({ answers: [failure(code, detail)] }), result = await terminate({ lang });
      assert.deepEqual([result.status, result.body.code, calls.length], [status, code, 1]);
      if (detail) assert.ok(result.body.error.includes(detail)); assert.ok(!result.body.error.includes('{'));
      texts.push(result.body.error);
    }
    assert.notEqual(texts[0], texts[1]);
  }
  // The database without the migration refuses the unknown field: 503, nothing saved, not tried again.
  const old = api({ answers: [failure('INVALID_EMPLOYEE_UPDATE_KEY')] }), refused = await old.terminate();
  assert.deepEqual([refused.status, refused.body.code, old.calls.length], [503, 'TERMINATION_NOT_READY', 1]);
  // Busy is a refusal of the database itself: three tries at most, each the same request.
  const busy = failure('TERMINATION_BUSY'), twice = api({ answers: [busy, busy] }), always = api({ answers: [busy, busy, busy, busy] });
  assert.equal((await twice.terminate()).status, 200); assert.equal(twice.calls.length, 3);
  assert.deepEqual(twice.calls[0], twice.calls[2]);
  assert.deepEqual([(await always.terminate()).body.code, always.calls.length], ['TERMINATION_BUSY', 3]);
  // A lost answer is not a refusal: one try, and an answer without a code, which the screen reads as unknown.
  for (const lost of [failure('fetch failed'), new Error('socket closed')]) {
    const { terminate, calls } = api({ answers: [lost] }), result = await quiet(() => terminate());
    assert.deepEqual([result.status, result.body.code, calls.length], [500, undefined, 1]);
  }
});

test('employee management: the same check for a changed date, and an unchanged date is not sent at all', async () => {
  const updates = { name: 'Edited', hire_date: '2025-11-02', termination_date: null, work_start_time: '16:00', work_end_time: '01:00' };
  const profile = { updates, levelProgramEnabled: true, levelBaseDateMode: 'hire_month', levelBaseDateOverride: null };
  const plain = api(); assert.equal((await plain.send(profile)).status, 200);
  assert.deepEqual(['termination_date' in plain.calls[0].args.p_updates, 'termination_context' in plain.calls[0].args.p_updates, 'is_active' in plain.calls[0].args.p_updates, plain.calls[0].args.p_updates.name], [false, false, false, 'Edited']);
  const ending = { ...profile, updates: { ...updates, termination_date: '2026-11-09' } };
  const missing = api(); assert.equal((await missing.send(ending)).body.code, 'TERMINATION_STALE'); assert.equal(missing.calls.length, 0);
  const saved = api(); assert.equal((await saved.send({ ...ending, terminationExpected: saved.seen, terminationReason: 'x' })).status, 200);
  assert.equal(saved.calls[0].args.p_updates.termination_context.source, 'employee_management'); assert.equal(saved.calls[0].args.p_updates.is_active, false);
  const locked = api({ answers: [failure('TERMINATION_PAYROLL_LOCKED', '2026-10')] });
  assert.deepEqual((await locked.send({ ...ending, terminationExpected: locked.seen })).body.code, 'TERMINATION_PAYROLL_LOCKED');
  // Cancellation keeps its own rule and passes the same check.
  const gone = api({ target: { termination_date: '2026-11-05', is_active: false } });
  const undo = { ...profile, action: 'cancel_termination', updates: { ...updates, is_active: true }, terminationExpected: gone.seen };
  assert.equal((await gone.send({ ...undo, terminationExpected: { ...gone.seen, terminationDate: '2026-11-04' } })).body.code, 'TERMINATION_STALE');
  assert.equal((await gone.send({ ...undo, updates: { ...undo.updates, hire_date: '2026-11-06' } })).status === 200, false);
  assert.equal(gone.calls.length, 0);
  assert.equal((await gone.send(undo)).status, 200); assert.deepEqual([gone.calls[0].args.p_updates.termination_date, gone.calls[0].args.p_updates.is_active], [null, true]);
});

test('rehire keeps its request and explains the new refusals', async () => {
  const body = { action: 'rehire', rehireDate: '2026-11-10', levelProgramEnabled: false, confirmPreviousPayrollCompleted: true }, target = { termination_date: '2026-11-05', is_active: false };
  const plain = api({ target }); assert.equal((await plain.send(body)).status, 200);
  assert.deepEqual([plain.calls.length, plain.calls[0].name, plain.calls[0].args.p_rehire_date], [1, V4, '2026-11-10']);
  const unconfirmed = api({ target }); assert.equal((await unconfirmed.send({ ...body, confirmPreviousPayrollCompleted: false })).status, 400); assert.equal(unconfirmed.calls.length, 0);
  for (const [code, status, detail] of [['REHIRE_DATE_NOT_AFTER_TERMINATION', 400], ['REHIRE_PREVIOUS_PAYROLL_UNPAID', 409, '2026-10'], ['TERMINATION_PAYROLL_LOCKED', 409, '2026-10'], ['TERMINATION_BUSY', 409]]) {
    const { send, calls } = api({ target, answers: [failure(code, detail)] }), result = await send(body);
    assert.deepEqual([result.status, result.body.code, calls.length], [status, code, 1]);
  }
  const other = api({ target, answers: [failure('REHIRE_NOT_ALLOWED')] }); assert.equal((await quiet(() => other.send(body))).status, 500);
});

test('employee management explains a hire date that would replace a rehire, with or without a changed last day', async () => {
  const updates = { name: 'Edited', hire_date: '2025-11-10', termination_date: null, work_start_time: '16:00', work_end_time: '01:00' }, texts = [];
  for (const lang of ['ko', 'vi']) {
    const { send, calls } = api({ answers: [failure('REHIRE_REQUIRED')] }), result = await send({ updates, levelProgramEnabled: true, levelBaseDateMode: 'hire_month', levelBaseDateOverride: null, lang });
    assert.deepEqual([result.status, result.body.code, calls.length], [400, 'REHIRE_REQUIRED', 1]); texts.push(result.body.error);
  }
  assert.notEqual(texts[0], texts[1]);
  // Another failure of a save without a changed last day is answered as before.
  const other = api({ answers: [failure('TERMINATION_BUSY')] }), result = await quiet(() => other.send({ updates, levelProgramEnabled: true, levelBaseDateMode: 'hire_month', levelBaseDateOverride: null }));
  assert.deepEqual([result.status, other.calls.length], [500, 1]);
});

test('attendance: clearing or cancelling a check-out after the last day answers with the existing explanation', async () => {
  const record = { id: 12, user_id: 5, work_date: '2026-09-10', status: 'done', check_in_at: '2026-09-10T09:00:00Z', check_out_at: '2026-09-10T18:00:00Z', late_minutes: 0, early_leave_minutes: 0, work_minutes: 540, note: null, approval_status: 'approved', updated_at: '2026-09-10T18:00:00Z' };
  const requests = { update_record: { attendance_id: 12, clear_check_out: true }, cancel_check_out: {} };
  for (const [action, more] of Object.entries(requests)) for (const message of ['ATTENDANCE_OPEN_AFTER_TERMINATION', 'fetch failed']) for (const lang of ['ko', 'vi']) {
    const writes = [], audits = [], error = { message };
    const db = { rpc: async (name, args) => { writes.push([name, args.p_action]); return { data: null, error }; }, from(table) {
      let patch; const answer = () => patch ? { data: null, error } : { data: table === 'users' ? { id: 5, role: 'staff', attendance_tracking_enabled: true } : table === 'attendance_records' ? record : [], error: null };
      const query = new Proxy({}, { get: (_, key) => key === 'then' ? (done) => Promise.resolve(answer()).then(done) : key === 'update' ? (value) => { patch = value; writes.push([table, value.check_out_at]); return query; } : key === 'single' || key === 'maybeSingle' ? async () => answer() : () => query });
      return query;
    } };
    const { POST } = loader(new Map([['next/server', { NextResponse: { json: (value, init) => Response.json(value, init) }, after() {} }], ['@/lib/supabase/server', { supabaseServer: db }],
      ['@/lib/attendance/server-api', { requireAttendanceActor: async () => ({ ok: true, actor: { id: 1, role: 'owner' } }) }], ['@/lib/attendance/audit-log', { recordAttendanceAuditLog: async (row) => audits.push(row) }],
      ['@/lib/attendance/policy-resolution-adapter', { resolveAttendanceRecordPolicy: async () => ({ status: 'working', lateMinutes: 0, earlyLeaveMinutes: 0 }) }],
      ['@/lib/notifications/work', { scheduleWorkNotificationSweep() {}, syncWorkSubject: async () => {} }], ['@/lib/notifications/leave-pending', { scheduleLeaveNotification() {} }]]))('app/api/attendance/admin/route.ts');
    const response = await quiet(() => POST(new Request('http://fixture/api/attendance/admin', { method: 'POST', body: JSON.stringify({ action, user_id: 5, work_date: '2026-09-10', lang, ...more }) }))), body = await response.json();
    assert.deepEqual(writes, [action === 'update_record' ? ['attendance_records', null] : ['attendance_admin_cancel_record_v1', 'cancel_check_out']]); assert.equal(audits.length, 0);
    if (message === 'fetch failed') assert.deepEqual([response.status, body.code === 'ATTENDANCE_OPEN_AFTER_TERMINATION'], [500, false]);
    else assert.deepEqual([response.status, body.code, body.message], [409, message, lang === 'vi' ? 'Nhân viên đã nghỉ việc. Vui lòng nhập cả giờ ra.' : '퇴사 처리된 직원입니다. 퇴근시간까지 함께 입력해주세요.']);
  }
});

// What the accounting confirmation is compared with before a payment: the real calculation of a month that is already over.
const load = loader(), { calculatePayrollBatch } = load('lib/payroll/monthly-run.ts'), { buildPayrollOverviewEmployee } = load('lib/payroll/overview.ts');
const { payrollAccountingSourceHash } = load('lib/payroll/accounting-server.ts');
const contract = (basis, from = '2026-01-01') => ({ id: 10, userId: 1, payType: 'monthly', calculationBasis: basis, baseSalary: 8000000, fixedRaiseAmount: 0, standardWorkdays: 26, standardMinutesPerDay: 480, timeBlockMinutes: 1, roundingMode: 'none',
  lateAdjustmentMode: 'separate', earlyLeaveAdjustmentMode: 'separate', overtimeMode: 'ignore', paidLeaveMode: 'unpaid', effectiveFrom: from, effectiveTo: null, revision: 1 });
function october({ basis, hire, termination = null, firstMonth = false, level = true }) {
  const user = { id: 1, name: 'Fixture', full_name: null, username: 'fixture', is_active: termination === null, role: 'staff', part: 'kitchen', position: null, birth_date: null, hire_date: hire, termination_date: termination,
    is_system_account: false, payroll_eligible_override: null, level_program_enabled: level, level_base_date_override: null, level_base_mode: level ? 'hire_month' : null };
  const contracts = [contract(basis, firstMonth ? '2026-10-01' : undefined)]; // the first contract begins with the month
  const dates = Array.from({ length: 31 }, (_, index) => `2026-10-${String(index + 1).padStart(2, '0')}`);
  const attendance = dates.slice(19).map((date, index) => ({ id: index + 1, user_id: 1, status: 'present', work_date: date, check_in_at: `${date}T02:00:00Z`, check_out_at: `${date}T10:00:00Z`, late_minutes: 0, early_leave_minutes: 0, work_minutes: 480, approval_status: null }));
  const [raw] = calculatePayrollBatch({ month: '2026-10', dates, users: [user], contracts, attendance,
    schedules: [{ id: 1, userId: 1, startTime: '09:00', endTime: '17:00', unpaidBreakMinutes: 0, effectiveFrom: '2026-01-01', effectiveTo: null, revision: 1, changeReason: null }],
    settingsByDate: new Map(dates.map((date) => [date, { revision: 1, lateGraceMinutes: 0, earlyLeaveGraceMinutes: 0 }])), extraWorkSettingsByDate: new Map(), holidayPremiumByDate: new Map(), decisionsByAttendanceId: new Map(), lateNormalizedRecordIds: new Set(),
    insuranceVersionsByUser: new Map(), insuranceGlobal: { employeeRateBp: 1050, employerRateBp: 2150, directorEnabled: false, directorUserId: null, directorBaseAmount: 0, directorRateBp: 0, directorEmployeeRateBp: 0, settingsUpdatedAt: null },
    penaltySettings: { lateMajorThresholdMinutes: 20, lateMinorPenaltyMinutes: 60, lateMajorPenaltyRateBp: 5000, unauthorizedAbsencePenaltyDays: 2 },
    firstMonthPolicies: firstMonth ? new Map([[1, { userId: 1, policyVersion: 'fixed-calendar-v1', hireDate: hire, firstContractId: 10, status: 'active', rehired: false }]]) : new Map() });
  const employee = buildPayrollOverviewEmployee({ employee: raw, user, contracts, period: { month: '2026-10', asOfDate: '2026-10-31', levelAsOfDate: '2026-10-31', future: false } });
  return { hash: payrollAccountingSourceHash(employee, raw), amount: employee.amounts.preInsurancePayoutAmount };
}

test('a later termination keeps a confirmed month confirmed, except for the calendar-day pay of the first month', () => {
  for (const basis of ['fixed_monthly', 'day', 'minute']) for (const level of [true, false]) {
    const employed = october({ basis, hire: '2026-02-10', level });
    assert.ok(employed.amount > 0);
    for (const termination of ['2026-10-31', '2026-11-09']) assert.deepEqual(october({ basis, hire: '2026-02-10', termination, level }), employed, `${basis} ${termination}: same amount, same confirmation`);
    assert.notEqual(october({ basis, hire: '2026-02-10', termination: '2026-10-25', level }).hash, employed.hash, 'a last day inside the month is what the guard refuses');
  }
  // Its stored evidence names the termination date: the amount is the same, but the confirmation is asked for again.
  const first = october({ basis: 'fixed_monthly', hire: '2026-10-16', firstMonth: true, level: false });
  assert.equal(first.amount, Math.round(8000000 * 16 / 31));
  for (const termination of ['2026-10-31', '2026-11-09']) {
    const ended = october({ basis: 'fixed_monthly', hire: '2026-10-16', termination, firstMonth: true, level: false });
    assert.equal(ended.amount, first.amount); assert.notEqual(ended.hash, first.hash);
  }
});
