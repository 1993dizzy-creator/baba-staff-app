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
const { getPayrollCalculatedNetAmount, buildPayrollPartTotals } = load('lib/payroll/payroll-dashboard.ts');
const { payrollAppExpectedAmounts, payrollAccountingSourceHash, resolvePayrollAccounting } = load('lib/payroll/accounting-server.ts');
const { getPayrollAccountingBlock, getPayrollPayableNet, parsePayrollAccountingRequest } = load('lib/payroll/accounting.ts');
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
  const app = payrollAppExpectedAmounts(employee);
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
  const view = (row, state = 'available') => resolvePayrollAccounting(employee, source, { state, byUser: new Map(row ? [[1, { ...stored, ...row }]] : []) });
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
test('run ledger evidence exists only for payments made from a confirmation', () => {
  assert.equal(paymentAccountingEvidence({ employee: {} }), null);
  assert.deepEqual(paymentAccountingEvidence({ accountingConfirmation: { netAmount: 10, app: { netAmount: null } } }), { appNet: null, confirmedNet: 10 });
});
test('the request parser accepts an explicit 0 and rejects blank', () => {
  const row = { userId: 1, sourceHash: 'a'.repeat(64), basis: 'statement', sourceRef: 'r', approvalReference: '', differenceReason: '',
    employeeInsuranceAmount: 0, employerInsuranceAmount: 0, employeePitAmount: 0, companyPitAmount: 0, netAmount: 0 };
  const body = { requestId: '00000000-0000-4000-8000-000000000000', month: '2026-11', sourceId: 's', sourceVersion: '1', sourceFingerprint: '', directorInsuranceAmount: 0, employees: [row] };
  assert.equal(parsePayrollAccountingRequest(body).employees[0].employeePitAmount, 0);
  for (const value of ['', null, undefined, '0', -1, 1.5]) assert.equal(parsePayrollAccountingRequest({ ...body, employees: [{ ...row, employeePitAmount: value }] }), null);
});
