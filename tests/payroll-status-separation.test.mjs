import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

const external = createRequire(import.meta.url), cache = new Map();
function load(file) {
  const path = resolve(file);
  if (cache.has(path)) return cache.get(path).exports;
  const loaded = { exports: {} };
  cache.set(path, loaded);
  const code = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('require', 'module', 'exports', code)(name => {
    if (name === 'server-only') return {};
    if (name === '@/lib/supabase/server') return { supabaseServer: {} };
    if (!name.startsWith('.') && !name.startsWith('@/')) return external(name);
    const child = name.startsWith('@/') ? resolve(name.slice(2)) : resolve(dirname(path), name);
    return load(existsSync(child) ? child : child + '.ts');
  }, loaded, loaded.exports);
  return loaded.exports;
}
const { buildEmployeeInsuranceSnapshot } = load('lib/payroll/insurance.ts');
const { buildPayrollOverviewEmployee } = load('lib/payroll/overview.ts');
const { buildPayrollOverviewProjectedSummary } = load('lib/payroll/overview-projection.ts');
const { getPayrollCalculatedNetAmount, buildPayrollPartTotals, buildPayrollStatusTotals } = load('lib/payroll/payroll-dashboard.ts');
const { payrollAppExpectedAmounts, payrollAccountingSourceHash, resolvePayrollAccounting } = load('lib/payroll/accounting-server.ts');
const { comparePayrollAccounting, getPayrollAccountingBlock, getPayrollPayableNet, parsePayrollAccountingRequest, supersededByAccountingDocument } = load('lib/payroll/accounting.ts');
const { selectAttendancePayrollSummary } = load('lib/payroll/attendance-self-summary.ts');
const { payrollSourceReadiness } = load('lib/payroll/source-export/readiness.ts');
const { paymentAccountingEvidence } = load('lib/payroll/payment-ledger-view.ts');

const contract = { id: 1, userId: 1, payType: 'monthly', calculationBasis: 'fixed_monthly', baseSalary: 8000000, fixedRaiseAmount: 0, standardWorkdays: 26,
  standardMinutesPerDay: 480, effectiveFrom: '2026-01-01', effectiveTo: null, revision: 1 };
const user = { id: 1, name: 'QA', username: 'qa', role: 'staff', part: 'hall', position: null, hire_date: '2026-01-01', attendance_tracking_enabled: false, is_active: true };
const raw = (reviews = []) => ({ userId: 1, employeeName: 'QA', contractSnapshot: [contract], attendanceSnapshot: { month: '2026-11', days: [] },
  insuranceSnapshot: buildEmployeeInsuranceSnapshot(null, { employeeRateBp: 1050, employerRateBp: 2150, directorEnabled: false, directorUserId: null, directorBaseAmount: 0, directorRateBp: 0, directorEmployeeRateBp: 0, settingsUpdatedAt: null }, 1), recognizedWorkdays: 26, recognizedMinutes: 0,
  lateMinutes: 0, earlyLeaveMinutes: 0, overtimeCandidateMinutes: 0, partTimeExtraWork: [], reviews,
  items: [{ category: 'base_work', direction: 'addition', amount: 8000000, sourceSnapshot: {} }] });
const build = (source = raw()) => buildPayrollOverviewEmployee({ employee: source, user, contracts: [contract],
  period: { month: '2026-11', asOfDate: '2026-11-30', levelAsOfDate: '2026-11-30', future: false } });

test('missing TNCN information no longer stops the APP calculation, and its tax is undetermined rather than 0', () => {
  const employee = build();
  assert.equal(employee.tax.status, 'requires_review');
  assert.equal(employee.calculationStatus, 'calculable');
  assert.equal(employee.warningCodes.some(code => code.includes('TAX')), false);
  assert.ok(employee.tax.warningCodes.length > 0);
  assert.equal(employee.amounts.preInsurancePayoutAmount, 8000000);
  assert.equal(employee.amounts.currentAmount, null);
  assert.equal(getPayrollCalculatedNetAmount(employee), null);
  assert.deepEqual(buildPayrollPartTotals([employee], () => 8000000).netExcluded, ['QA']);
  const app = payrollAppExpectedAmounts(employee, raw());
  assert.deepEqual([app.preInsurancePayoutAmount, app.employeePitAmount, app.companyPitAmount, app.netAmount], [8000000, null, null, null]);
});
test('attendance and contract problems still stop the calculation', () => {
  const review = { reviewLevel: 'blocking', warningCode: 'MISSING_CHECK_OUT', businessDate: '2026-11-03' };
  assert.equal(build(raw([review])).calculationStatus, 'requires_review');
  assert.notEqual(buildPayrollOverviewEmployee({ employee: raw(), user, contracts: [], period: { month: '2026-11', asOfDate: '2026-11-30', levelAsOfDate: '2026-11-30', future: false } }).calculationStatus, 'calculable');
});
test('the projection keeps a TNCN-undetermined employee and reports that the tax is missing', () => {
  const employee = build(), result = buildPayrollOverviewProjectedSummary([employee], 0);
  assert.equal(result.totalPreInsurancePayoutAmount, employee.amounts.contractMonthlyEquivalent);
  assert.equal(result.taxUndeterminedEmployeeCount, 1);
  assert.equal(result.unavailableEmployeeCount, 0);
});
test('tax review is a warning for the accounting hand-over', () => {
  const source = readFileSync('lib/payroll/source-export/readiness.ts', 'utf8');
  assert.equal(typeof payrollSourceReadiness, 'function');
  assert.match(source, /taxRequiresReview\) warningCodes\.push/);
});
test('confirmation states: missing table, read failure, unconfirmed, confirmed, changed source, cancelled and paid', () => {
  const employee = build(), source = raw(), hash = payrollAccountingSourceHash(employee, source);
  const stored = { id: 9, netAmount: 7000000, employeeInsuranceAmount: 0, employerInsuranceAmount: 0, employeePitAmount: 1000000, companyPitAmount: 0, sourceHash: hash, paid: false, ended: false };
  const view = (row, state = 'available') => resolvePayrollAccounting(employee, source, { state, versions: new Map(), byUser: new Map(row ? [[1, { ...stored, ...row }]] : []) });
  for (const [result, status, block, net] of [
    [view(null, 'unavailable'), 'unavailable', 'tax', employee.amounts.netPayoutAmount], [view(null, 'unknown'), 'unknown', 'unknown', employee.amounts.netPayoutAmount],
    [view(null), 'unconfirmed', 'unconfirmed', employee.amounts.netPayoutAmount], [view({}), 'confirmed', null, 7000000],
    [view({ sourceHash: 'x' }), 'recheck', 'recheck', employee.amounts.netPayoutAmount], [view({ paid: true, ended: true }), 'recheck', 'recheck', employee.amounts.netPayoutAmount],
    [view({ paid: true, sourceHash: 'x' }), 'confirmed', null, 7000000],
  ]) {
    assert.equal(result.status, status);
    assert.equal(getPayrollAccountingBlock({ ...employee, accounting: result }), block);
    assert.equal(getPayrollPayableNet({ ...employee, accounting: result }), net);
  }
  for (const [row, reason] of [[{ sourceHash: 'x' }, 'app'], [{ paid: true, ended: true }, 'cancelled'], [{ ended: true, superseded: true }, 'document'], [{}, undefined]]) {
    assert.equal(view(row).recheckReason, reason);
  }
  // Accounting settings do not invalidate a confirmation; payroll sources do.
  assert.equal(payrollAccountingSourceHash({ ...employee, tax: { ...employee.tax, status: 'calculated' } }, { ...source, insuranceSnapshot: { enrolled: true } }), hash);
  assert.notEqual(payrollAccountingSourceHash({ ...employee, amounts: { ...employee.amounts, advanceAmount: 1 } }, source), hash);
  assert.notEqual(payrollAccountingSourceHash(employee, { ...source, contractSnapshot: [{ ...contract, revision: 2 }] }), hash);
});
test('the self screen shows confirmed deductions only when confirmed, and is ready despite tax review', () => {
  const employee = { ...build(), blockingCount: 0 };
  const estimate = selectAttendancePayrollSummary([employee], 1);
  assert.equal(estimate.sourceReadiness.readyForAccounting, true);
  assert.equal(estimate.summary.accountingStatus, 'unavailable');
  assert.equal(estimate.summary.taxStatus, 'requires_review');
  const result = selectAttendancePayrollSummary([employee], 1, { status: 'confirmed', sourceHash: 'x', app: null, confirmation: { employeeInsuranceAmount: 5, employeePitAmount: 6, companyPitAmount: 7 } });
  assert.deepEqual([result.summary.employeeInsuranceDeductionAmount, result.summary.employeePitDeductionAmount, result.summary.companyPitAmount], [5, 6, 7]);
});
test('an unregistered insurance 0 is undetermined; a registered not-enrolled 0 and a confirmed 0 are amounts', () => {
  const global = { employeeRateBp: 1050, employerRateBp: 2150, directorEnabled: true, directorUserId: 7, directorBaseAmount: 1000, directorRateBp: 100, directorEmployeeRateBp: 100, settingsUpdatedAt: null };
  const notEnrolled = { id: 3, userId: 1, isEnrolled: false, insuranceBaseAmount: 0, effectiveMonth: '2026-01-01', revision: 1 };
  const amounts = (setting, userId) => {
    const source = { ...raw(), insuranceSnapshot: buildEmployeeInsuranceSnapshot(setting, global, userId) };
    return payrollAppExpectedAmounts(build(source), source);
  };
  assert.deepEqual([amounts(null, 1).employeeInsuranceAmount, amounts(null, 1).employerInsuranceAmount], [null, null]);
  assert.deepEqual([amounts(notEnrolled, 1).employeeInsuranceAmount, amounts(notEnrolled, 1).employerInsuranceAmount], [0, 0]);
  assert.equal(amounts(null, 7).employeeInsuranceAmount, 0, 'the mapped director is registered in the common settings');
  const employee = { ...build(), blockingCount: 0 }, app = amounts(null, 1);
  const zero = { employeeInsuranceAmount: 0, employeePitAmount: 0, companyPitAmount: 0 };
  assert.equal(selectAttendancePayrollSummary([employee], 1, { status: 'unconfirmed', sourceHash: 'x', app, confirmation: null }).summary.insuranceUndetermined, true);
  assert.equal('insuranceUndetermined' in selectAttendancePayrollSummary([employee], 1, { status: 'confirmed', sourceHash: 'x', app, confirmation: zero }).summary, false);
});
test('closed-month totals keep APP expected, accounting confirmed and actually paid amounts apart', () => {
  const confirmation = { employeeInsuranceAmount: 100, employerInsuranceAmount: 200, employeePitAmount: 30, companyPitAmount: 4, netAmount: 7000, directorInsuranceAmount: 50, app: { advanceAmount: 500 } };
  const app = { employeeInsuranceAmount: null }, status = view => ({ ...build(), accounting: { sourceHash: 'x', app, confirmation: null, ...view } });
  const employees = [
    { ...status({ status: 'confirmed', confirmation }), payment: { payment_status: 'paid', actual_paid_amount: 7100 } },
    status({ status: 'confirmed', confirmation: { ...confirmation, netAmount: 6000 } }), status({ status: 'unconfirmed' }),
    status({ status: 'recheck', confirmation: { ...confirmation, netAmount: 999999 } }),
  ];
  const summary = { totalEmployeeInsuranceDeductionAmount: 1, totalEmployeePitDeductionAmount: 2, totalNetAmount: 3, totalEmployerInsuranceAmount: 4, totalCompanyPitAmount: 5, totalCompanyCostAmount: 60, mealAllowanceAmount: 10 };
  const batch = { paid_employee_count: 1, actual_paid_total: 7100, employee_insurance_total: 100, employer_insurance_total: 200, employee_pit_total: 30, company_pit_total: 4, actual_company_cost_total: 7984 };
  const totals = buildPayrollStatusTotals({ employees, summary, batch });
  assert.deepEqual(totals.expected, { employeeInsurance: 1, employeePit: 2, net: 3, employerInsurance: 4, companyPit: 5, companyCost: 50 });
  assert.deepEqual([totals.confirmedCount, totals.confirmed], [2, { employeeInsurance: 200, employeePit: 60, net: 13000, employerInsurance: 400, companyPit: 8, companyCost: 13000 + 200 + 60 + 1000 + 400 + 8 + 50 }]);
  assert.deepEqual([totals.paidCount, totals.paid], [1, { employeeInsurance: 100, employeePit: 30, net: 7100, employerInsurance: 200, companyPit: 4, companyCost: 7984 }]);
  assert.deepEqual([totals.insuranceUnregistered, totals.taxUndetermined], [3, 3], 'paid employees are settled');
  const none = buildPayrollStatusTotals({ employees: [status({ status: 'unconfirmed' })], summary, batch: null });
  assert.deepEqual([none.confirmed, none.paid], [null, null], 'no confirmation or payment is not a 0 total');
  const part = buildPayrollPartTotals(employees, () => 1);
  assert.deepEqual([part.confirmedCount, part.confirmedTotal, part.paidCount, part.paidTotal], [2, 13000, 1, 7100]);
});
test('the confirmation screen names who a new document version will send back', () => {
  const person = (userId, patch = {}) => ({ ...build(), userId, accounting: { status: 'confirmed', confirmation: { basis: 'statement', sourceId: 'Sheet', sourceVersion: 'v1', sourceFingerprint: null, ...patch } } });
  const people = [person(1), person(2), person(3, { basis: 'exception' }), person(4, { sourceId: 'other' }), person(5, { sourceVersion: 'v2' })];
  const ids = (source, chosen = [1]) => supersededByAccountingDocument(people, { id: '', version: '', fingerprint: '', ...source }, new Set(chosen)).map(item => item.userId);
  assert.deepEqual(ids({ id: ' sheet', version: 'V2' }), [2]);
  assert.deepEqual(ids({ id: 'sheet', version: 'v1' }), [5]);
  assert.deepEqual(ids({ id: 'sheet', version: 'v2', fingerprint: 'f' }), [2, 5]);
  assert.deepEqual(ids({ id: 'sheet' }), []);
});
test('run ledger evidence exists only for payments made from a confirmation', () => {
  assert.equal(paymentAccountingEvidence({ employee: {} }), null);
  assert.deepEqual(paymentAccountingEvidence({ accountingConfirmation: { netAmount: 10, app: { netAmount: null } } }), { appNet: null, confirmedNet: 10 });
});
test('the comparison keeps a matching 0, an undetermined APP value, a missing amount and a real difference apart', () => {
  const app = { preInsurancePayoutAmount: 1000, advanceAmount: 100, employeeInsuranceAmount: 0, employerInsuranceAmount: 20, employeePitAmount: null, companyPitAmount: null, netAmount: null };
  const compare = entered => comparePayrollAccounting(app, { employeeInsuranceAmount: null, employerInsuranceAmount: null, employeePitAmount: null, companyPitAmount: null, netAmount: null, ...entered });
  const states = result => result.items.map(item => item.state);
  assert.deepEqual(states(compare({})), Array(5).fill('missing'));
  assert.equal(compare({}).requiresReason, false);
  const equal = compare({ employeeInsuranceAmount: 0, employerInsuranceAmount: 20, employeePitAmount: 0, companyPitAmount: 0, netAmount: 900 });
  assert.deepEqual([states(equal), equal.residual, equal.requiresReason], [['match', 'match', 'undetermined', 'undetermined', 'undetermined'], 0, false]);
  const company = compare({ employeeInsuranceAmount: 0, employerInsuranceAmount: 0, employeePitAmount: 0, companyPitAmount: 0, netAmount: 900 });
  assert.deepEqual([company.items[1].state, company.items[1].difference, company.residual, company.requiresReason], ['difference', -20, 0, true]);
  const residual = compare({ employeeInsuranceAmount: 0, employerInsuranceAmount: 20, employeePitAmount: 0, companyPitAmount: 0, netAmount: 901 });
  assert.deepEqual([residual.residual, residual.requiresReason], [1, true]);
});
test('the request parser accepts an explicit 0 and rejects blank', () => {
  const row = { userId: 1, sourceHash: 'a'.repeat(64), basis: 'statement', sourceRef: 'r', approvalReference: '', differenceReason: '',
    comparedApp: { preInsurancePayoutAmount: 0, advanceAmount: 0, employeeInsuranceAmount: 0, employerInsuranceAmount: null, employeePitAmount: 0, companyPitAmount: 0, netAmount: 0 },
    employeeInsuranceAmount: 0, employerInsuranceAmount: 0, employeePitAmount: 0, companyPitAmount: 0, netAmount: 0 };
  const body = { requestId: '00000000-0000-4000-8000-000000000000', month: '2026-11', sourceId: 's', sourceVersion: '1', sourceFingerprint: '', directorInsuranceAmount: 0, employees: [row], confirmationBases: ['1:none'] };
  assert.equal(parsePayrollAccountingRequest(body).employees[0].employeePitAmount, 0);
  for (const value of ['', null, undefined, '0', -1, 1.5]) assert.equal(parsePayrollAccountingRequest({ ...body, employees: [{ ...row, employeePitAmount: value }] }), null);
});
