// BABA-NOTIFICATION-11-B3-A-FIX-02: when a standard TNCN request counts as stored. Fake transport only.
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { compareStandardTaxHistory, saveStandardTax, standardTaxErrorMessage, standardTaxNote } from '../lib/payroll/standard-tax.ts';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const request = { residentConfirmed: true, contractTermConfirmed: true, employeeBearsConfirmed: true, insurance: 'not_enrolled', dependentCount: 0, accountingName: 'A' };
const auto = { id: 1, userId: 77, revision: 1, effectiveMonth: '2026-12-01', taxMode: 'resident_progressive', dependentCount: 0, burdenMode: 'employee_deducted', accountingName: 'A', insuranceDeductionMode: 'payroll', manualInsuranceDeductionAmount: 0, note: standardTaxNote(request) };
const manual = { ...auto, id: 2, revision: 2, dependentCount: 2, note: 'manual' };
const json = (body, status = 200) => Response.json(body, { status });
const lost = () => { throw new TypeError('network'); };

/** post: what the POST answers; history/contracts: what the reads show (or a function that fails). */
function server({ post, history = [], contracts = [{ effectiveFrom: '2026-12-20' }], owner = 77 }) {
  const log = [];
  globalThis.fetch = async (url, init) => {
    log.push(`${init?.method ?? 'GET'} ${url.split('/').at(-1).split('?')[0]}`);
    if (init?.method === 'POST') return post();
    const rows = url.includes('/contracts') ? contracts : history;
    if (typeof rows === 'function') return rows();
    return json({ ok: true, history: rows, employee: { id: owner }, user: { id: owner } });
  };
  return log;
}
// the detail page does not know the month; the create page does and reads first
const pages = { detail: {}, create: { effectiveMonth: '2026-12', checkFirst: true } };

test('an explicit refusal is a failure even if the history holds the same values; nothing is read to overrule it', async () => {
  for (const [status, code, shown] of [[403, 'FORBIDDEN', 'STANDARD_TAX_REFUSED'], [401, 'UNAUTHORIZED', 'STANDARD_TAX_REFUSED'], [400, 'STANDARD_TAX_NOT_CONFIRMED'],
    [409, 'STANDARD_TAX_PROFILE_EXISTS'], [409, 'STANDARD_TAX_INSURANCE_MISMATCH'], [409, 'STANDARD_TAX_CONTRACT_CHANGED'], [409, 'PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE'], [503, 'STANDARD_TAX_UNAVAILABLE']]) {
    const log = server({ post: () => json({ ok: false, code }, status), history: [auto] });
    assert.deepEqual(await saveStandardTax(77, request), { result: 'failed', code: shown ?? code });
    assert.deepEqual(log, ['POST tax-settings']);
    // not the "unknown, try again" text
    for (const lang of ['ko', 'vi']) assert.notEqual(standardTaxErrorMessage(lang, shown ?? code), standardTaxErrorMessage(lang, null));
  }
  const log = server({ post: () => new Response('<html>blocked</html>', { status: 403 }), history: [auto] });
  assert.deepEqual([await saveStandardTax(77, request), log.length], [{ result: 'failed', code: 'STANDARD_TAX_REFUSED' }, 1]);
});

test('only the server answer says "created"; an equal stored setting is "same"', async () => {
  for (const [created, result] of [[true, 'created'], [false, 'same']]) {
    const log = server({ post: () => json({ ok: true, created }) });
    assert.deepEqual([await saveStandardTax(77, request), log], [{ result }, ['POST tax-settings']]);
  }
});

test('an unknown answer is checked once against the whole stored state, on both pages, and never sent again', async () => {
  const unknown = { lost, 'server error': () => json({ ok: false, code: 'STANDARD_TAX_SAVE_FAILED' }, 500), gateway: () => new Response('', { status: 504 }), timeout: () => json({}, 408), 'cut body': () => new Response('{"ok":tr') };
  const cases = [
    ['one equal profile', [auto], { result: 'same' }],
    ['nothing stored', [], { result: 'failed', code: null }],
    ['a manual version after it', [manual, auto], { result: 'failed', code: 'STANDARD_TAX_CHANGED' }],
    ['another month', [{ ...auto, effectiveMonth: '2026-11-01' }], { result: 'failed', code: 'STANDARD_TAX_CHANGED' }],
    ['another profile', [{ ...manual, revision: 1 }], { result: 'failed', code: 'STANDARD_TAX_PROFILE_EXISTS' }],
    ['another employee', [{ ...auto, userId: 78 }], { result: 'failed', code: 'STANDARD_TAX_PROFILE_EXISTS' }],
    ['read refused', () => json({ ok: false }, 403), { result: 'failed', code: null }],
    ['read lost', lost, { result: 'failed', code: null }],
  ];
  for (const [answer, post] of Object.entries(unknown)) for (const [name, history, expected] of cases) for (const [page, options] of Object.entries(pages)) {
    // on the create page the first read is still empty: the state appears only after the request
    let sent = false;
    const log = server({ post: () => { sent = true; return post(); }, history: () => !sent ? json({ ok: true, history: [], employee: { id: 77 } }) : typeof history === 'function' ? history() : json({ ok: true, history, employee: { id: 77 } }) });
    assert.deepEqual(await saveStandardTax(77, request, options), expected, `${answer} / ${name} / ${page}`);
    assert.deepEqual(log, page === 'detail' ? ['POST tax-settings', 'GET tax-settings', 'GET contracts'] : ['GET tax-settings', 'POST tax-settings', 'GET tax-settings'], `${answer} / ${name} / ${page}`);
  }
  // the answer belongs to another employee, or the contract month cannot be read: not confirmed
  server({ post: lost, history: [auto], owner: 78 });
  assert.deepEqual(await saveStandardTax(77, request), { result: 'failed', code: null });
  for (const [contracts, code] of [[lost, null], [[], 'STANDARD_TAX_CHANGED'], [[{ effectiveFrom: '2027-01-01' }, { effectiveFrom: '2026-11-20' }], 'STANDARD_TAX_CHANGED']]) {
    server({ post: lost, history: [auto], contracts });
    assert.deepEqual(await saveStandardTax(77, request), { result: 'failed', code });
  }
});

test('create page retry: the stored state decides before anything is sent', async () => {
  for (const [history, expected] of [[[auto], { result: 'same' }], [[manual, auto], { result: 'failed', code: 'STANDARD_TAX_CHANGED' }], [[{ ...manual, revision: 1 }], { result: 'failed', code: 'STANDARD_TAX_PROFILE_EXISTS' }], [lost, { result: 'failed', code: null }]]) {
    const log = server({ post: () => assert.fail('must not send'), history });
    assert.deepEqual([await saveStandardTax(77, request, pages.create), log], [expected, ['GET tax-settings']]);
  }
});

test('every value of the profile counts', () => {
  assert.equal(compareStandardTaxHistory([auto], 77, request, '2026-12'), 'same');
  for (const change of [{ revision: 2 }, { taxMode: 'not_applicable' }, { dependentCount: 1 }, { burdenMode: 'company_bears' }, { accountingName: 'B' }, { insuranceDeductionMode: 'none' }, { note: null }]) {
    assert.equal(compareStandardTaxHistory([{ ...auto, ...change }], 77, request, '2026-12'), 'other', JSON.stringify(change));
  }
  assert.equal(compareStandardTaxHistory([auto], 77, { ...request, insurance: 'enrolled' }, '2026-12'), 'other');
});
