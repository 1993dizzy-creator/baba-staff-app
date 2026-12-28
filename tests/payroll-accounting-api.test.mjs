import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import ts from 'typescript';

// The real routes, preflight, snapshot and accounting helpers over an in-memory database.
const external = createRequire(import.meta.url), cache = new Map();
let current;
const response = (body, status = 200) => new Response(JSON.stringify(body), { status });
const db = {
  from(table) {
    current.reads.push(table);
    const filters = [];
    const rows = () => table === 'payroll_accounting_confirmations' ? current.accounting : table === 'payroll_employee_payments' ? current.members : [];
    const query = {
      select() { return query; }, or() { return query; }, order() { return query; }, async limit() { return { data: [], error: null }; },
      eq(key, value) { filters.push([key, value]); return query; },
      async maybeSingle() {
        if (table === 'payroll_accounting_sources') return current.tableError ? { data: null, error: current.tableError }
          : { data: current.receipts.find(row => filters.every(([key, value]) => row[key] === value)) ?? null, error: null };
        return { data: table === 'payroll_payment_batches' ? current.batch : null, error: null };
      },
      then(done, failed) {
        const result = table === 'payroll_accounting_confirmations' && current.tableError ? { data: null, error: current.tableError }
          : { data: rows().filter(row => filters.every(([key, value]) => key === 'payroll_month' || row[key] === value)), error: null };
        return Promise.resolve(result).then(done, failed);
      },
    };
    return query;
  },
  async rpc(name, args) {
    if (name === 'payroll_source_states_v1') {
      current.order.push('state');
      return current.tableError ? { data: null, error: { code: 'PGRST202', message: name } } : { data: Object.fromEntries(args.p_user_ids.map(id => [id, 'state-' + id])), error: null };
    }
    current.calls.push({ name, args }); return current.rpcError ? { data: null, error: current.rpcError } : { data: { status: 'paying' }, error: null };
  },
};
const stubs = new Map([
  ['server-only', {}],
  ['@/lib/supabase/server', { supabaseServer: db }],
  ['@/lib/payroll/monthly-run', { validPayrollMonth: value => /^\d{4}-\d{2}$/.test(value ?? '') ? value : null }],
  ['@/lib/payroll/overview-server', { loadPayrollOverview: async (month, options) => { options?.onSnapshotReady?.({ snapshot: { context: { users: [] }, employees: [] }, period: {} }); current.overviews++; current.order.push('calculate'); return current.byMonth?.[month] ?? current.overview; } }],
  ['@/lib/payroll/meal-allowance-server', { loadMealAllowanceCostSummary: async () => ({ currentAmount: 0, projectedAmount: 0, eligibleUserIds: [], policyMissing: false }) }],
  ['@/lib/payroll/server', { requirePayrollActor: async () => current.denied ? { response: response({ ok: false }, 403) } : { actor: { id: current.actor ?? 1 }, response: null }, payrollJson: response }],
]);
function load(file) {
  const path = resolve(file);
  if (cache.has(path)) return cache.get(path).exports;
  const loaded = { exports: {} };
  cache.set(path, loaded);
  const code = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('require', 'module', 'exports', code)(name => {
    if (stubs.has(name)) return stubs.get(name);
    if (!name.startsWith('.') && !name.startsWith('@/')) return external(name);
    const child = name.startsWith('@/') ? resolve(name.slice(2)) : resolve(dirname(path), name);
    return load(existsSync(child) ? child : child + '.ts');
  }, loaded, loaded.exports);
  return loaded.exports;
}
const accounting = load('app/api/admin/payroll/accounting/route.ts');
const single = load('app/api/admin/payroll/payments/route.ts');
const bulk = load('app/api/admin/payroll/payments/bulk/route.ts');
const { buildEmployeePaymentSnapshot, payrollPaymentSnapshotHash } = load('lib/payroll/payment-snapshot.ts');
const { payrollAccountingSourceHash, payrollAppExpectedAmounts, loadPayrollAccounting, resolvePayrollAccounting } = load('lib/payroll/accounting-server.ts');

const { calculatePayrollBatch, payrollMonthDates } = load('lib/payroll/monthly-run.ts');
const { buildPayrollOverviewEmployee } = load('lib/payroll/overview.ts');

const pre = 4000000;
function fixture({ taxReview = true } = {}) {
  const contracts = [10, 20].map(id => ({ id, userId: id, effectiveFrom: '2026-08-01', effectiveTo: null, revision: 1 }));
  const employees = contracts.map(contract => ({
    userId: contract.userId, name: 'QA ' + contract.userId, part: 'hall', position: 'staff', contract, levelInfo: { level: 1 },
    calculationStatus: 'calculable', blockingCount: 0,
    tax: { status: taxReview ? 'requires_review' : 'calculated', warningCodes: taxReview ? ['TAX_PROFILE_REQUIRES_REVIEW'] : [], employeePitDeductionAmount: 0, companyPitAmount: 0 },
    amounts: { preInsurancePayoutAmount: pre, employeeInsuranceDeductionAmount: 100000, employerInsuranceAmount: 200000, advanceAmount: 500000,
      employeePitDeductionAmount: 0, companyPitAmount: 0, currentAmount: taxReview ? null : 3400000, netPayoutAmount: 3400000 },
    adjustments: [], automaticPenalties: [],
  }));
  const rawByUser = new Map(contracts.map(contract => [contract.userId, { contractSnapshot: [contract], attendanceSnapshot: { calculationDate: '2026-08-31', days: 26 },
    items: [], reviews: [], insuranceSnapshot: { settingVersionId: contract.id, isDirectorInsuranceMapped: false }, partTimeExtraWork: [] }]));
  return current = { batch: null, members: [], accounting: [], receipts: [], reads: [], calls: [], order: [], overviews: 0, tableError: null, rpcError: null,
    overview: { employees, rawByUser, period: { asOfDate: '2026-08-31' }, snapshot: { context: { contracts }, sourceSnapshot: { engineVersion: 'monthly-payroll-v12' } }, directorInsuranceAmount: 2700000 } };
}
const employee = id => current.overview.employees.find(row => row.userId === id);
const sourceHash = id => payrollAccountingSourceHash(employee(id), current.overview.rawByUser.get(id));
const confirmed = { employeeInsuranceAmount: 110000, employerInsuranceAmount: 210000, employeePitAmount: 90000, companyPitAmount: 0, netAmount: 3300000 };
const store = (id, extra = {}) => current.accounting.push({
  id: 700 + id, user_id: id, basis: 'statement', source_ref: 'row ' + id, approval_reference: null, app_source_hash: sourceHash(id),
  app_amounts: { preInsurancePayoutAmount: pre, advanceAmount: 500000, employeeInsuranceAmount: 100000, employerInsuranceAmount: 200000, employeePitAmount: null, companyPitAmount: null, netAmount: null },
  employee_insurance_amount: 110000, employer_insurance_amount: 210000, employee_pit_amount: 90000, company_pit_amount: 0, net_amount: 3300000,
  difference_reason: null, confirmed_by: 1, confirmed_at: '2026-09-05T00:00:00Z', paid_payment_id: null, ended_at: null,
  source: { source_id: 'sheet', source_version: 'v1', source_fingerprint: null, director_insurance_amount: 2650000 }, ...extra,
});
const hashOf = async id => {
  const view = resolvePayrollAccounting(employee(id), current.overview.rawByUser.get(id), await loadPayrollAccounting('2026-08'));
  return payrollPaymentSnapshotHash(buildEmployeePaymentSnapshot(employee(id), current.overview.rawByUser.get(id), current.overview.snapshot.sourceSnapshot, view.status === 'confirmed' ? view.confirmation : null));
};
const send = (route, method, body) => route[method](new Request('http://local.test/', { method, body: JSON.stringify(body) }));
const pay = async (id, extra = {}) => send(single, 'POST', { month: '2026-08', userId: id, fundAccountId: 1, actualPaidAmount: 3300000, paymentDate: '2026-09-10', calculationHash: await hashOf(id), ...extra });
const payBulk = async (id, extra = {}) => send(bulk, 'POST', { requestId: randomUUID(), month: '2026-08', residuals: [], payments: [{ userId: id, amountBasis: 'statement', calculationHash: await hashOf(id),
  actualPaidAmount: 3300000, differenceReason: '', allocations: [{ paymentDate: '2026-09-10', fundAccountId: 1, amount: 3300000 }], ...extra }] });
const codes = async result => (await result.json()).employees?.flatMap(row => row.reasonCodes ?? row.failureCodes ?? []) ?? [];

for (const [kind, payWith] of [['individual', pay], ['bulk', payBulk]]) {
  test(`${kind}: a TNCN-review employee is paid from the confirmed amounts, with APP values kept apart`, async () => {
    fixture(); store(10);
    const result = await payWith(10);
    assert.equal(result.status, 200, JSON.stringify(await result.clone().json()));
    assert.equal(current.calls.length, 1);
    assert.equal(current.overviews, 1, 'one payroll calculation');
    assert.equal(current.reads.filter(table => table === 'payroll_accounting_confirmations').length, 2, 'one read for the route, one for this test hash');
    const { args } = current.calls[0];
    assert.equal(args.p_director_insurance_amount, 2650000);
    const snapshot = args.p_calculation_snapshot ?? args.p_payments[0].calculationSnapshot;
    assert.equal(args.p_calculated_net_amount ?? args.p_payments[0].calculatedNetAmount, 3300000);
    assert.deepEqual([snapshot.employee.amounts.employeeInsuranceDeductionAmount, snapshot.employee.amounts.employerInsuranceAmount,
      snapshot.employee.tax.employeePitDeductionAmount, snapshot.employee.tax.companyPitAmount, snapshot.employee.amounts.advanceAmount], [110000, 210000, 90000, 0, 500000]);
    assert.equal(snapshot.accountingConfirmation.id, 710);
    // The source state is read before the calculation and sent for the database to compare.
    assert.deepEqual(current.order, ['state', 'calculate']);
    assert.equal(snapshot.accountingConfirmation.sourceState, 'state-10');
    assert.equal(snapshot.accountingConfirmation.app.netAmount, null);
    assert.equal(snapshot.accountingConfirmation.app.employeeInsuranceAmount, 100000);
    const targets = args.p_targets;
    assert.deepEqual([targets[0].isPayable, targets[1].isPayable], [true, false], 'the other unconfirmed employee does not block this one');
    assert.deepEqual(targets[1].failureCodes, ['ACCOUNTING_UNCONFIRMED']);
  });
  test(`${kind}: unconfirmed, changed, cancelled, unreadable and really broken payrolls are refused before any write`, async () => {
    for (const [name, prepare, code] of [
      ['unconfirmed', () => {}, 'ACCOUNTING_UNCONFIRMED'],
      ['attendance changed', () => { store(10); current.overview.rawByUser.get(10).attendanceSnapshot.days = 25; }, 'ACCOUNTING_RECHECK_REQUIRED'],
      ['advance changed', () => { store(10); employee(10).amounts.advanceAmount = 0; }, 'ACCOUNTING_RECHECK_REQUIRED'],
      ['payment cancelled', () => store(10, { paid_payment_id: 5, ended_at: '2026-09-11T00:00:00Z' }), 'ACCOUNTING_RECHECK_REQUIRED'],
      ['newer document version', () => store(10, { ended_at: '2026-09-11T00:00:00Z', end_reason: 'source_superseded' }), 'ACCOUNTING_RECHECK_REQUIRED'],
      ['read failure', () => { store(10); current.tableError = { code: '57014', message: 'canceling statement' }; }, 'ACCOUNTING_STATUS_UNKNOWN'],
      ['contract missing', () => { store(10); employee(10).contract = null; }, 'MISSING_CONTRACT'],
      ['attendance blocking', () => { store(10); employee(10).calculationStatus = 'requires_review'; employee(10).blockingCount = 1;
        current.overview.rawByUser.get(10).reviews = [{ reviewLevel: 'blocking', warningCode: 'MISSING_CHECK_OUT' }]; }, 'MISSING_CHECK_OUT'],
    ]) {
      fixture(); prepare();
      const result = await payWith(10, { accounting: { status: 'confirmed' } });
      assert.equal(result.status, 409, name);
      assert.ok((await codes(result)).includes(code), name);
      assert.deepEqual(current.calls, [], name);
    }
  });
  test(`${kind}: before the migration the previous rule stays`, async () => {
    const missing = { code: 'PGRST205', message: "Could not find the table 'public.payroll_accounting_confirmations' in the schema cache" };
    fixture(); current.tableError = missing;
    const refused = await payWith(10);
    assert.equal(refused.status, 409);
    assert.ok((await codes(refused)).includes('TAX_REQUIRES_REVIEW'));
    fixture({ taxReview: false }); current.tableError = missing;
    const allocations = [{ paymentDate: '2026-09-10', fundAccountId: 1, amount: 3400000 }];
    assert.equal((await payWith(10, { actualPaidAmount: 3400000, ...(kind === 'bulk' ? { allocations } : {}) })).status, 200);
    const args = current.calls[0].args;
    assert.equal(args.p_director_insurance_amount, 2700000);
    assert.equal('accountingConfirmation' in (args.p_calculation_snapshot ?? args.p_payments[0].calculationSnapshot), false);
  });
}

test('actual paid differing from the confirmed net needs a reason, and a stale client hash is refused', async () => {
  fixture(); store(10);
  assert.equal((await (await pay(10, { actualPaidAmount: 3300001 })).json()).code, 'PAYROLL_PAYMENT_REASON_REQUIRED');
  const oldHash = await hashOf(10);
  current.accounting[0].net_amount = 3200000;
  assert.equal((await (await pay(10, { calculationHash: oldHash })).json()).code, 'PAYROLL_CALCULATION_STALE');
  assert.deepEqual(current.calls, []);
  current.rpcError = { code: '55000', message: 'PAYROLL_ACCOUNTING_MISMATCH' };
  assert.equal((await (await pay(10, { actualPaidAmount: 3200000 })).json()).code, 'PAYROLL_ACCOUNTING_STALE');
});

const appOf = id => payrollAppExpectedAmounts(employee(id), current.overview.rawByUser.get(id));
const input = (id, extra = {}) => ({ userId: id, sourceHash: sourceHash(id), basis: 'statement', sourceRef: 'row ' + id, approvalReference: '', differenceReason: 'statement rate', comparedApp: appOf(id), ...confirmed, ...extra });
const request = (rows, extra = {}) => ({ requestId: randomUUID(), month: '2026-08', sourceId: 'sheet', sourceVersion: 'v1', sourceFingerprint: '', directorInsuranceAmount: 2650000, employees: rows,
  confirmationBases: rows.map(row => baseOf(row.userId)).sort(), ...extra });
const baseOf = id => { const row = current.accounting.find(item => item.user_id === id); return row ? `${id}:${row.id}:active` : `${id}:none`; };
test('confirming records server-side APP values with undetermined tax as null, never the client copy', async () => {
  fixture();
  const result = await send(accounting, 'POST', request([input(20), input(10, { app: { preInsurancePayoutAmount: 1 } })]));
  assert.equal(result.status, 200, JSON.stringify(await result.clone().json()));
  const { name, args } = current.calls[0];
  assert.equal(name, 'payroll_confirm_accounting_v1');
  assert.deepEqual(args.p_rows.map(row => row.userId), [10, 20]);
  assert.deepEqual(args.p_rows.map(row => row.sourceState), ['state-10', 'state-20']);
  assert.deepEqual(current.order, ['state', 'calculate']);
  assert.deepEqual(args.p_rows[0].app, { preInsurancePayoutAmount: pre, advanceAmount: 500000, employeeInsuranceAmount: 100000, employerInsuranceAmount: 200000, employeePitAmount: null, companyPitAmount: null, netAmount: null });
  assert.equal(current.overviews, 1);
});
test('an unregistered insurance is recorded as undetermined, while a registered or typed 0 stays 0', async () => {
  fixture({ taxReview: false });
  for (const id of [10, 20]) Object.assign(employee(id).amounts, { employeeInsuranceDeductionAmount: 0, employerInsuranceAmount: 0, currentAmount: 3500000, netPayoutAmount: 3500000 });
  current.overview.rawByUser.get(10).insuranceSnapshot.settingVersionId = null;
  const zero = { employeeInsuranceAmount: 0, employerInsuranceAmount: 0, employeePitAmount: 0, companyPitAmount: 0, netAmount: 3500000 };
  assert.equal((await send(accounting, 'POST', request([input(10, zero), input(20, zero)]))).status, 200);
  const [unregistered, registered] = current.calls[0].args.p_rows;
  assert.deepEqual([unregistered.app.employeeInsuranceAmount, unregistered.app.employerInsuranceAmount, unregistered.app.netAmount, unregistered.app.employeePitAmount], [null, null, null, 0]);
  assert.deepEqual([registered.app.employeeInsuranceAmount, registered.app.employerInsuranceAmount, registered.app.netAmount], [0, 0, 3500000]);
  assert.deepEqual([unregistered.employeeInsuranceAmount, unregistered.netAmount], [0, 3500000], 'the typed 0 is the confirmed amount');
  // A tax that deducts payroll insurance is unknown together with it.
  employee(10).tax.insuranceDeductionMode = 'payroll';
  await send(accounting, 'POST', request([input(10, zero)]));
  assert.equal(current.calls[1].args.p_rows[0].app.employeePitAmount, null);
});
test('a source change found by the database is reported as a change, not a failure', async () => {
  fixture(); store(10);
  current.rpcError = { code: '55000', message: 'PAYROLL_ACCOUNTING_SOURCE_CHANGED' };
  assert.equal((await (await pay(10)).json()).code, 'PAYROLL_ACCOUNTING_STALE');
  assert.equal((await (await payBulk(10)).json()).code, 'PAYROLL_ACCOUNTING_STALE');
  assert.equal((await (await send(accounting, 'POST', request([input(10)]))).json()).code, 'PAYROLL_ACCOUNTING_SOURCE_CHANGED');
  current.rpcError = { code: '55000', message: 'PAYROLL_ACCOUNTING_SOURCE_OUTDATED' };
  assert.equal((await (await send(accounting, 'POST', request([input(10)]))).json()).code, 'PAYROLL_ACCOUNTING_SOURCE_OUTDATED');
});
test('confirming refuses missing amounts, changed sources, unexplained differences, uncalculated and unknown employees', async () => {
  fixture();
  for (const bad of [{ employeePitAmount: null }, { employeePitAmount: '' }, { netAmount: '3300000' }, { netAmount: undefined }, { sourceRef: ' ' }, { basis: 'exception' }]) {
    assert.equal((await send(accounting, 'POST', request([input(10, bad)]))).status, 400, JSON.stringify(bad));
  }
  assert.equal((await send(accounting, 'POST', request([input(10)], { sourceVersion: '' }))).status, 400);
  assert.equal((await send(accounting, 'POST', request([input(10), input(20, { sourceRef: 'ROW 10' })]))).status, 400);
  assert.equal(current.overviews, 0);
  const code = async body => (await (await send(accounting, 'POST', body)).json()).code;
  assert.equal(await code(request([input(10, { sourceHash: 'a'.repeat(64) })])), 'PAYROLL_ACCOUNTING_SOURCE_CHANGED');
  assert.equal(await code(request([input(10, { netAmount: 3300001, differenceReason: '' })])), 'PAYROLL_ACCOUNTING_REASON_REQUIRED');
  assert.equal(await code(request([{ ...input(10), userId: 99 }])), 'PAYROLL_ACCOUNTING_CALCULATION_REQUIRED');
  employee(10).calculationStatus = 'requires_review';
  assert.equal(await code(request([input(10)])), 'PAYROLL_ACCOUNTING_CALCULATION_REQUIRED');
  assert.equal(await code(request([input(20)], { month: '2999-01' })), 'PAYROLL_MONTH_NOT_CLOSED');
  assert.deepEqual(current.calls, []);
});
test('any real difference needs a reason on the server too, company-only ones included', async () => {
  const exact = { employeeInsuranceAmount: 100000, employerInsuranceAmount: 200000, employeePitAmount: 0, companyPitAmount: 0, netAmount: 3400000, differenceReason: '' };
  const code = async (patch, taxReview = false) => {
    fixture({ taxReview });
    const result = await (await send(accounting, 'POST', request([input(10, { ...exact, ...patch })]))).json();
    assert.equal(current.calls.length, result.ok ? 1 : 0);
    if (result.ok) assert.equal('comparedApp' in current.calls[0].args.p_rows[0], false);
    return result.ok ? 'ok' : result.code;
  };
  assert.equal(await code({}), 'ok');
  for (const patch of [{ employerInsuranceAmount: 200001 }, { companyPitAmount: 1 }, { employeeInsuranceAmount: 90000, netAmount: 3410000 }, { employeePitAmount: 5, netAmount: 3399995 }, { netAmount: 3400001 }]) {
    assert.equal(await code(patch), 'PAYROLL_ACCOUNTING_REASON_REQUIRED', JSON.stringify(patch));
    assert.equal(await code({ ...patch, differenceReason: '  ' }), 'PAYROLL_ACCOUNTING_REASON_REQUIRED');
    assert.equal(await code({ ...patch, differenceReason: 'statement' }), 'ok');
    assert.equal(await code({ ...patch, basis: 'exception', approvalReference: 'approval 1' }), 'PAYROLL_ACCOUNTING_REASON_REQUIRED');
  }
  // An undetermined APP tax is not a difference, but the net must still add up.
  assert.equal(await code({ employeePitAmount: 90000, companyPitAmount: 7, netAmount: 3310000 }, true), 'ok');
  assert.equal(await code({ employeePitAmount: 90000, netAmount: 3400000 }, true), 'PAYROLL_ACCOUNTING_REASON_REQUIRED');
});
test('a comparison made with older insurance or TNCN values, or another employee, is refused', async () => {
  fixture();
  const code = async rows => (await (await send(accounting, 'POST', request(rows))).json()).code;
  const seen = input(10), hash = sourceHash(10);
  // The settings are not part of the source hash, so only the compared amounts can tell.
  employee(10).amounts.employerInsuranceAmount = 250000;
  assert.equal(sourceHash(10), hash);
  assert.equal(await code([seen]), 'PAYROLL_ACCOUNTING_COMPARISON_CHANGED');
  fixture();
  const undetermined = input(10);
  employee(10).tax.status = 'calculated';
  assert.equal(await code([undetermined]), 'PAYROLL_ACCOUNTING_COMPARISON_CHANGED', 'undetermined is not the same as 0');
  assert.equal(await code([input(10, { comparedApp: { ...appOf(10), netAmount: 1 } })]), 'PAYROLL_ACCOUNTING_COMPARISON_CHANGED');
  assert.equal(await code([input(10, { sourceHash: sourceHash(20), comparedApp: appOf(20) })]), 'PAYROLL_ACCOUNTING_SOURCE_CHANGED');
  for (const comparedApp of [null, {}, { ...appOf(10), netAmount: '1' }, { ...appOf(10), advanceAmount: null }]) {
    assert.equal(await code([input(10, { comparedApp })]), 'INVALID_ACCOUNTING_CONFIRMATION');
  }
  assert.deepEqual(current.calls, []);
});
// A request stored by the page before comparedApp existed. The hash was produced by the code of 05d0a8d3.
const legacyRow = (userId, extra) => ({ userId, sourceHash: 'a'.repeat(64), basis: 'statement', sourceRef: ' row ' + userId, approvalReference: '', differenceReason: ' old page ', ...confirmed, ...extra });
const legacyBody = () => ({ requestId: 'ABCDEF01-2345-4789-8ABC-DEF012345678', month: '2026-08', sourceId: 'sheet ', sourceVersion: 'v1', sourceFingerprint: '', directorInsuranceAmount: 2650000,
  employees: [legacyRow(20), legacyRow(10, { basis: 'exception', sourceRef: '', approvalReference: 'approval 1' })] });
const legacyHash = '6413b543a4214640f4ab191e0f12374120b620c51a79f74708209e533c70747e';
test('a request stored before the deployment is read back once by the same content, ID and person only', async () => {
  const stored = { confirmedCount: 2, supersededCount: 0 };
  const post = async (body, patch = {}, receipt = {}) => {
    fixture(); Object.assign(current, patch);
    current.receipts.push({ request_id: legacyBody().requestId.toLowerCase(), request_hash: legacyHash, confirmed_by: 1, result: stored, ...receipt });
    const result = await send(accounting, 'POST', body), value = await result.json();
    assert.deepEqual([current.calls, current.overviews, current.order], [[], 0, []], 'nothing is calculated or written');
    return [result.status, value.ok ? value.result : value.code];
  };
  assert.deepEqual(await post(legacyBody()), [200, stored]);
  assert.deepEqual(await post({ ...legacyBody(), employees: legacyBody().employees.reverse() }), [200, stored]);
  const conflict = [409, 'PAYROLL_ACCOUNTING_REQUEST_CONFLICT'];
  assert.deepEqual(await post(legacyBody(), { actor: 2 }), conflict);
  assert.deepEqual(await post({ ...legacyBody(), directorInsuranceAmount: 1 }), conflict);
  assert.deepEqual(await post({ ...legacyBody(), employees: [legacyRow(20, { netAmount: 1 }), legacyBody().employees[1]] }), conflict);
  assert.deepEqual(await post(legacyBody(), {}, { request_hash: 'c'.repeat(64) }), conflict);
  assert.deepEqual(await post({ ...legacyBody(), requestId: randomUUID() }), [409, 'PAYROLL_ACCOUNTING_REFRESH_REQUIRED']);
  // Half old, half new, or an empty comparison is not an old request.
  for (const comparedApp of [null, {}, { netAmount: 1 }]) {
    assert.deepEqual(await post({ ...legacyBody(), employees: [legacyRow(20, { comparedApp }), legacyBody().employees[1]] }), [400, 'INVALID_ACCOUNTING_CONFIRMATION']);
  }
});
test('a new confirmation without the compared values never reaches the calculation, valid or not', async () => {
  fixture();
  const { comparedApp, ...row } = input(10);
  assert.ok(comparedApp);
  const { confirmationBases, ...old } = request([row]);
  assert.ok(confirmationBases);
  assert.equal((await (await send(accounting, 'POST', old)).json()).code, 'PAYROLL_ACCOUNTING_REFRESH_REQUIRED');
  const { confirmationBases: dropped, ...noBases } = request([input(10)]);
  assert.ok(dropped);
  for (const body of [request([row]), noBases, { ...noBases, confirmationBases: null }, { ...noBases, confirmationBases: ['10'] }]) {
    assert.equal((await (await send(accounting, 'POST', body)).json()).code, 'INVALID_ACCOUNTING_CONFIRMATION');
  }
  assert.equal((await (await send(accounting, 'POST', request([input(10), { ...row, userId: 20, sourceRef: 'row 20' }]))).json()).code, 'INVALID_ACCOUNTING_CONFIRMATION');
  assert.equal((await send(accounting, 'POST', request([input(10, { approvalReference: 'approval 1' })]))).status, 400, 'a statement carries no exception approval');
  assert.deepEqual([current.calls, current.overviews], [[], 0]);
});
test('a late request never replaces or sends back a confirmation its sender did not see', async () => {
  const code = async body => { const result = await (await send(accounting, 'POST', body)).json(); return result.ok ? 'ok' : result.code; };
  const changed = 'PAYROLL_ACCOUNTING_CONFIRMATION_CHANGED';
  // Sent while nothing was confirmed; another request, by this or another administrator, was stored first.
  fixture(); const late = request([input(10)]);
  store(10);
  assert.equal(await code(late), changed);
  assert.equal(await code(request([input(10)])), 'ok', 'a replacement that was looked at is still possible');
  // The confirmation that was seen has been replaced, ended or revoked since.
  for (const change of [row => { row.id = 999; }, row => { row.ended_at = '2026-09-11T00:00:00Z'; row.end_reason = 'source_superseded'; }, row => { row.ended_at = '2026-09-11T00:00:00Z'; row.end_reason = 'revoked'; }, () => { current.accounting = []; }]) {
    fixture(); store(10); const seen = request([input(10)]);
    change(current.accounting[0]);
    assert.equal(await code(seen), changed);
    assert.deepEqual(current.calls, []);
  }
  // Never confirmed is not the same as confirmed and revoked, although both are shown as unconfirmed.
  fixture(); const never = request([input(10)]);
  store(10, { ended_at: '2026-09-11T00:00:00Z', end_reason: 'revoked' });
  const view = resolvePayrollAccounting(employee(10), current.overview.rawByUser.get(10), await loadPayrollAccounting('2026-08'));
  assert.deepEqual([view.status, view.confirmation, view.version], ['unconfirmed', null, '710:revoked']);
  assert.equal(await code(never), changed);
  assert.equal(await code(request([input(10)], { confirmationBases: ['10:710:revoked'] })), 'ok');
  assert.deepEqual(current.calls[0].args.p_confirmation_bases, ['10:710:revoked'], 'the database gets the same list to compare under its lock');
  // Another document version would send employee 20 back: only when the sender was told so.
  fixture(); store(20);
  assert.equal(await code(request([input(10)], { sourceVersion: 'v2' })), changed);
  assert.equal(await code(request([input(10)], { sourceVersion: 'v2', confirmationBases: ['10:none', '20:720:active'] })), 'ok');
  current.accounting[0].paid_payment_id = 5;
  assert.equal(await code(request([input(10)], { sourceVersion: 'v2' })), 'ok', 'a paid confirmation is never sent back');
  // One stored while the payroll was being calculated is seen too.
  fixture(); const during = request([input(10)]), overview = current.overview;
  Object.defineProperty(current, 'overview', { get() { if (!current.accounting.length) { Object.defineProperty(current, 'overview', { value: overview }); store(10); } return overview; }, configurable: true });
  assert.equal(await code(during), changed);
});
test('a confirmation that needs a recheck anyway, or left the list, is still named to the database', async () => {
  fixture(); store(20);
  current.overview.rawByUser.get(20).attendanceSnapshot.days = 25;
  const code = async body => { const result = await (await send(accounting, 'POST', body)).json(); return result.ok ? 'ok' : result.code; };
  assert.equal(await code(request([input(10)], { sourceVersion: 'v2' })), 'PAYROLL_ACCOUNTING_CONFIRMATION_CHANGED');
  assert.equal(await code(request([input(10)], { sourceVersion: 'v2', confirmationBases: ['10:none', '20:720:active'] })), 'ok');
  fixture(); store(20); current.overview.employees.pop();
  assert.equal(await code(request([input(10)], { sourceVersion: 'v2' })), 'ok');
  assert.deepEqual(current.calls[0].args.p_confirmation_bases, ['10:none', '20:720:active']);
});
test('a database without the state check saves nothing, and its refusals are not failures', async () => {
  for (const [rpcError, code] of [
    [{ code: 'PGRST202', message: 'Could not find the function public.payroll_confirm_accounting_v1(p_actor_user_id, p_confirmation_bases, ...)' }, 'PAYROLL_ACCOUNTING_UNAVAILABLE'],
    [{ code: '55000', message: 'PAYROLL_ACCOUNTING_CONFIRMATION_CHANGED' }, 'PAYROLL_ACCOUNTING_CONFIRMATION_CHANGED'],
  ]) {
    fixture(); current.rpcError = rpcError;
    const result = await send(accounting, 'POST', request([input(10)]));
    assert.deepEqual([result.status, (await result.json()).code], [409, code]);
  }
});
test('checking a sent request only reads, and "not found" is not reported as "not saved"', async () => {
  const check = async (body, patch = {}) => {
    fixture(); const full = request([input(10)], { requestId: 'abcdef01-2345-4789-8abc-def012345678' });
    await send(accounting, 'POST', full);
    const receipt = { request_id: full.requestId, request_hash: current.calls[0].args.p_request_hash, confirmed_by: 1, result: { confirmedCount: 1 } };
    Object.assign(current, { calls: [], reads: [], order: [], overviews: 0, receipts: [receipt] }, patch);
    const result = await send(accounting, 'POST', { checkOnly: true, ...body(full) }), value = await result.json();
    assert.deepEqual([current.calls, current.order, current.overviews], [[], [], 0], 'nothing is calculated or saved');
    assert.ok(current.reads.length <= 1);
    return [result.status, value.ok ? value.result : value.code];
  };
  const id = full => ({ requestId: full.requestId.toUpperCase() }), saved = [200, { confirmedCount: 1 }], conflict = [409, 'PAYROLL_ACCOUNTING_REQUEST_CONFLICT'];
  assert.deepEqual(await check(full => full), saved);
  assert.deepEqual(await check(id), saved);
  assert.deepEqual(await check(full => full, { receipts: [] }), [404, 'PAYROLL_ACCOUNTING_RESULT_NOT_FOUND']);
  assert.deepEqual(await check(id, { receipts: [] }), [404, 'PAYROLL_ACCOUNTING_RESULT_NOT_FOUND']);
  assert.deepEqual(await check(full => ({ ...full, directorInsuranceAmount: 1 })), conflict);
  assert.deepEqual(await check(id, { actor: 2 }), conflict);
  assert.deepEqual(await check(id, { denied: true }), [403, undefined]);
  assert.deepEqual(await check(id, { tableError: { code: '57014', message: 'x' } }), [500, 'PAYROLL_ACCOUNTING_CHECK_FAILED']);
  for (const bad of [() => ({}), () => ({ requestId: 'x' }), full => ({ ...full, employees: [] }), full => ({ ...full, checkOnly: 'true' })]) {
    assert.deepEqual(await check(bad), [400, 'INVALID_ACCOUNTING_CONFIRMATION']);
  }
});
test('one closed month is never confirmed with the source hash of another', async () => {
  // The real engine for an employee whose pay is the same in both months.
  const contract = { id: 10, userId: 10, payType: 'monthly', calculationBasis: 'fixed_monthly', baseSalary: 8000000, fixedRaiseAmount: 0, standardWorkdays: 26, standardMinutesPerDay: 480, timeBlockMinutes: 1, roundingMode: 'none',
    lateAdjustmentMode: 'ignore', earlyLeaveAdjustmentMode: 'ignore', overtimeMode: 'requires_approval', paidLeaveMode: 'unpaid', effectiveFrom: '2026-01-01', effectiveTo: null, revision: 1 };
  const user = { id: 10, name: 'QA', username: 'qa', role: 'staff', part: 'hall', position: null, payroll_eligible_override: null, is_system_account: false, hire_date: '2026-01-01', termination_date: null, attendance_tracking_enabled: false, is_active: true };
  const month = (value, asOfDate) => {
    const [raw] = calculatePayrollBatch({ month: value, dates: payrollMonthDates(value), users: [user], attendance: [], lateNormalizedRecordIds: new Set(), contracts: [contract], schedules: [], settingsByDate: new Map(), extraWorkSettingsByDate: new Map(),
      holidayPremiumByDate: new Map(), decisionsByAttendanceId: new Map(), insuranceVersionsByUser: new Map(), penaltySettings: {},
      insuranceGlobal: { employeeRateBp: 1050, employerRateBp: 2150, directorEnabled: false, directorUserId: null, directorBaseAmount: 0, directorRateBp: 0, directorEmployeeRateBp: 0, settingsUpdatedAt: null } });
    const calculated = buildPayrollOverviewEmployee({ employee: raw, user, contracts: [contract], period: { month: value, asOfDate, levelAsOfDate: asOfDate, future: false } });
    return { employees: [calculated], rawByUser: new Map([[10, raw]]), hash: payrollAccountingSourceHash(calculated, raw), app: payrollAppExpectedAmounts(calculated, raw) };
  };
  const august = month('2026-08', '2026-08-31'), september = month('2026-09', '2026-09-30');
  assert.ok(august.app.preInsurancePayoutAmount > 0);
  assert.deepEqual(august.app, september.app, 'the amounts alone cannot tell the months apart');
  fixture(); current.byMonth = { '2026-08': august, '2026-09': september };
  const row = source => ({ userId: 10, sourceHash: source.hash, basis: 'statement', sourceRef: 'row 10', approvalReference: '', differenceReason: '', comparedApp: source.app,
    employeeInsuranceAmount: 0, employerInsuranceAmount: 0, employeePitAmount: 0, companyPitAmount: 0, netAmount: source.app.preInsurancePayoutAmount });
  const post = async (value, source) => { const result = await (await send(accounting, 'POST', request([row(source)], { month: value }))).json(); return result.ok ? 'ok' : result.code; };
  assert.deepEqual([await post('2026-09', august), await post('2026-08', september)], Array(2).fill('PAYROLL_ACCOUNTING_SOURCE_CHANGED'));
  assert.deepEqual(current.calls, []);
  assert.deepEqual([await post('2026-08', august), await post('2026-09', september)], ['ok', 'ok']);
});
test('authorization, missing migration, replay and revoke', async () => {
  fixture(); current.denied = true;
  for (const method of ['POST', 'DELETE']) assert.equal((await send(accounting, method, {})).status, 403);
  assert.deepEqual([current.reads, current.calls], [[], []]);
  fixture(); const body = request([input(10)]);
  current.tableError = { code: 'PGRST205', message: "Could not find the table 'public.payroll_accounting_sources'" };
  assert.equal((await (await send(accounting, 'POST', body)).json()).code, 'PAYROLL_ACCOUNTING_UNAVAILABLE');
  current.tableError = null;
  await send(accounting, 'POST', body);
  current.receipts.push({ request_id: body.requestId, request_hash: current.calls[0].args.p_request_hash, confirmed_by: 1, result: { confirmedCount: 1 } });
  assert.deepEqual(await (await send(accounting, 'POST', body)).json(), { ok: true, result: { confirmedCount: 1 } });
  assert.equal((await send(accounting, 'POST', { ...body, directorInsuranceAmount: 1 })).status, 409);
  employee(10).amounts.employerInsuranceAmount = 1;
  assert.equal((await send(accounting, 'POST', body)).status, 200, 'a stored result is replayed even after the APP values changed');
  assert.equal(current.calls.length, 1);
  assert.equal((await send(accounting, 'DELETE', { month: '2026-08', confirmationId: 710, reason: ' ' })).status, 400);
  assert.equal((await send(accounting, 'DELETE', { month: '2026-08', confirmationId: 710, reason: 'wrong file' })).status, 200);
  assert.deepEqual(current.calls[1].args, { p_month: '2026-08-01', p_confirmation_id: 710, p_reason: 'wrong file', p_actor_user_id: 1 });
});
test('the overview names the days of each review for display only: same reads, same payment hash and accounting source', async () => {
  const overview = load('app/api/admin/payroll/overview/route.ts');
  const read = async () => { current.reads.length = 0; return (await (await overview.GET(new Request('http://local.test/?month=2026-08'))).json()).employees; };
  fixture(); store(10); current.overview.summary = { totalCompanyCostAmount: 0 };
  const raw = current.overview.rawByUser.get(10);
  raw.reviews = [['MISSING_CHECK_IN', '2026-08-05'], ['MISSING_CHECK_IN', '2026-08-02'], ['MISSING_CHECK_IN', '2026-08-05'], ['NO_PAYROLL_CONTRACT', null]].map(([warningCode, businessDate]) => ({ warningCode, reviewLevel: 'blocking', businessDate, sourceSnapshot: {} }));
  const expected = [await hashOf(10), await hashOf(20)], rows = await read();
  assert.deepEqual(rows.map(row => row.reviewDates), [{ MISSING_CHECK_IN: ['2026-08-02', '2026-08-05'], NO_PAYROLL_CONTRACT: null }, {}]);
  assert.deepEqual(rows.map(row => row.calculationHash), expected, 'the hash a payment is checked against');
  assert.deepEqual(rows.map(row => row.accounting.sourceHash), [sourceHash(10), sourceHash(20)]);
  assert.deepEqual(current.overview.employees.map(row => 'reviewDates' in row), [false, false], 'the calculated employee is untouched');
  assert.equal(current.overviews, 1);
  assert.deepEqual([...current.reads].sort(), ['payroll_accounting_confirmations', 'payroll_payment_batches']);
  current.overview.rawByUser.delete(20);
  assert.equal('reviewDates' in (await read())[1], false, 'unknown is not an empty list');
});
