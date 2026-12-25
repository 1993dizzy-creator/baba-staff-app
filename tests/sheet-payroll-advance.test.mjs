import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as ordinary from '../lib/ledger/payroll-advance.ts';
import * as settlement from '../lib/ledger/purchase-difference-settlement.ts';
import * as policy from '../lib/ledger/sheet-payroll-advance.ts';
import { checkSheetAdvance, pendingSheetAdvance, resendSheetAdvance, sendSheetAdvance } from '../lib/ledger/sheet-payroll-advance-client.ts';

const source = 'sheet-entry:fixture-ledger-file-2026:20261201:2026-12-24:expense-ung-luong-them';
const request = { requestId: 'f418a078-c318-4a55-aea4-f0775c8f9d13', userId: 24, employeeName: 'Cô thêm', amount: 1500000, occurredAt: '2026-12-24T12:00:00+07:00', fromAccountId: 1,
  payrollMonth: '2026-12-01', sheetReference: '12월!G394', sheetSourceKey: source, paymentConfirmed: true, separateTransactionIds: [], memo: null };
const writePath = 'app/api/admin/ledger/payroll-advances/sheet/route.ts', statusPath = 'app/api/admin/ledger/payroll-advances/sheet/status/route.ts';

function route(path, { actor = { id: 2 }, rpc }) {
  const code = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} }, calls = [];
  new Function('require', 'module', 'exports', code)(name => ({
    '@/lib/ledger/server': { requireLedgerActor: async () => actor ? { actor } : { response: Response.json({ ok: false }, { status: 403 }) }, ledgerJson: (json, status = 200) => Response.json(json, { status }) },
    '@/lib/supabase/server': { supabaseServer: { rpc: async (name, args) => { calls.push([name, args]); return rpc(name); } } },
    '@/lib/ledger/sheet-payroll-advance': policy, '@/lib/ledger/payroll-advance': ordinary, '@/lib/ledger/purchase-difference-settlement': settlement, '@/lib/notifications/work': { scheduleWorkNotificationSweep: () => {} },
  })[name], mod, mod.exports);
  return { calls, post: async body => { const r = await mod.exports.POST(new Request('http://localhost', { method: 'POST', body: JSON.stringify(body) })); return [r.status, await r.json()]; } };
}
const data = value => () => ({ data: value, error: null });

test('API: strict body, actor from the session, one database call, refusal codes', async () => {
  const quiet = console.error; console.error = () => {};
  try {
    const ok = route(writePath, { rpc: data({ status: 'created', transactionId: 1, payrollAdjustmentId: 2 }) });
    assert.equal((await ok.post(request))[0], 201); assert.equal(ok.calls.length, 1); assert.equal(ok.calls[0][0], 'ledger_record_sheet_payroll_advance_v1');
    assert.equal(ok.calls[0][1].p_actor_user_id, 2); assert.equal(ok.calls[0][1].p_sheet_source_key, source);
    const { memo, ...missing } = request; assert.equal(memo, null);
    for (const bad of [{ ...request, actorUserId: 1 }, missing, { ...request, requestId: 'x' }, { ...request, userId: '24' }, { ...request, employeeName: ' ' }, { ...request, amount: 1.5 }, { ...request, amount: 0 },
      { ...request, amount: '1500000' }, { ...request, occurredAt: '2026-12-24T12:00:00' }, { ...request, payrollMonth: '2026-12-24' }, { ...request, separateTransactionIds: ['1'] }, { ...request, fromAccountId: null }])
      assert.deepEqual(await ok.post(bad), [400, { ok: false, code: 'INVALID_BODY' }]);
    for (const [change, code] of [[{ paymentConfirmed: false }, 'CONFIRMATION_REQUIRED'], [{ paymentConfirmed: 'true' }, 'CONFIRMATION_REQUIRED'],
      [{ sheetSourceKey: source.replace('expense-ung-luong-them', 'row-394') }, 'SHEET_SOURCE_UNCLEAR'], [{ sheetReference: '12월' }, 'SHEET_SOURCE_UNCLEAR'], [{ occurredAt: '2026-12-24T02:59:00+07:00' }, 'SHEET_SOURCE_MISMATCH'],
      [{ payrollMonth: '2026-11-01' }, 'PAYROLL_MONTH_MISMATCH'], [{ sheetReference: '11월!G394' }, 'SHEET_SOURCE_MISMATCH'], [{ sheetReference: '11~12월!G394' }, 'SHEET_SOURCE_UNCLEAR']]) assert.deepEqual(await ok.post({ ...request, ...change }), [400, { ok: false, code }]);
    assert.equal(ok.calls.length, 1, 'a refused body never reaches the database');
    assert.equal(typeof policy.sheetPayrollAdvanceRpcArgs({ ...request, occurredAt: '2026-12-25T02:59:00+07:00' }, 2), 'object', '02:59 is still the 24th');
    assert.deepEqual(await route(writePath, { rpc: data({ status: 'duplicate', transactionId: 1, payrollAdjustmentId: 2 }) }).post(request), [200, { ok: true, replayed: true, result: { status: 'duplicate', transactionId: 1, payrollAdjustmentId: 2 } }]);
    for (const bad of [{}, { transactionId: 1 }, { payrollAdjustmentId: 2 }, { transactionId: null, payrollAdjustmentId: 2 }, { transactionId: '1', payrollAdjustmentId: 2 }, { transactionId: 0, payrollAdjustmentId: 2 }]) {
      for (const status of ['created', 'duplicate']) assert.deepEqual(await route(writePath, { rpc: data({ status, ...bad }) }).post(request), [500, { ok: false, code: 'SHEET_ADVANCE_INCOMPLETE' }]);
      for (const status of ['completed', 'cancelled']) assert.equal((await route(statusPath, { rpc: data({ status, ...bad }) }).post(request))[0], 503);
    }
    const candidates = [{ transactionId: 5, payrollAdjustmentId: 6 }];
    assert.deepEqual(await route(writePath, { rpc: data({ status: 'possible_duplicate', candidates }) }).post(request), [409, { ok: false, refused: true, code: 'POSSIBLE_DUPLICATE', candidates }]);
    assert.equal((await route(writePath, { rpc: data({ status: 'forbidden' }) }).post(request))[0], 403);
    for (const path of [writePath, statusPath]) assert.equal((await route(path, { actor: null, rpc: () => assert.fail() }).post(request))[0], 403);
    assert.deepEqual(await route(writePath, { rpc: () => ({ data: null, error: { code: 'PGRST202' } }) }).post(request), [503, { ok: false, code: 'SHEET_ADVANCE_NOT_AVAILABLE' }]);
    for (const rpc of [() => ({ data: null, error: { code: '57014' } }), data(null)]) assert.equal((await route(writePath, { rpc }).post(request))[0], 500);
    for (const resendable of [true, false]) assert.deepEqual((await route(statusPath, { rpc: data({ status: 'unconfirmed', resendable }) }).post(request))[1], { ok: true, status: 'unconfirmed', resendable });
    for (const status of ['completed', 'cancelled']) assert.deepEqual((await route(statusPath, { rpc: data({ status, transactionId: 1, payrollAdjustmentId: 2 }) }).post(request))[1], { ok: true, status, transactionId: 1, payrollAdjustmentId: 2 });
    assert.equal((await route(statusPath, { rpc: () => ({ data: null, error: { code: 'x' } }) }).post(request))[0], 503);
  } finally { console.error = quiet; }
});

const memory = () => { const map = new Map(); return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) }; };
const done = async () => {}, ids = { transactionId: 1, payrollAdjustmentId: 2 };
function script(answers) {
  const urls = [];
  globalThis.fetch = async (url, init) => { urls.push(String(url).endsWith('/status') ? 'status' : 'write'); assert.deepEqual(JSON.parse(init.body), request); const [json, status = 200] = answers.shift(); return Response.json(json, { status }); };
  return urls;
}

test('client: an unknown outcome keeps the exact request; only proof clears it', async () => {
  globalThis.localStorage = memory(); localStorage.setItem('baba_user', JSON.stringify({ id: 2 }));
  for (const [json, status] of [[{ ok: false, code: 'SHEET_ADVANCE_FAILED' }, 500], [{ ok: false }, 504], [{ ok: false, refused: true, code: 'FORBIDDEN' }, 403], [{ ok: false, refused: true, code: 'EVIDENCE_MISMATCH' }, 409]]) {
    globalThis.sessionStorage = memory(); script([[json, status]]); await assert.rejects(sendSheetAdvance(request, done)); assert.deepEqual(pendingSheetAdvance(), request);
  }
  await assert.rejects(sendSheetAdvance({ ...request, requestId: 'other' }, done), /PAYMENT_REQUEST_PENDING/, 'no second request while one is unknown');
  script([[{ ok: true, status: 'completed', ...ids }]]); await assert.rejects(checkSheetAdvance(request, async () => { throw Error(); }), /PAYMENT_REFRESH_FAILED/); assert.ok(pendingSheetAdvance());
  script([[{ ok: true, status: 'cancelled', ...ids }]]); assert.equal((await checkSheetAdvance(request, () => assert.fail())).status, 'cancelled'); assert.equal(pendingSheetAdvance(), null);
  const candidates = [{ transactionId: 5, payrollAdjustmentId: 6 }]; script([[{ ok: false, refused: true, code: 'POSSIBLE_DUPLICATE', candidates }, 409]]);
  await assert.rejects(sendSheetAdvance(request, done), error => { assert.deepEqual(error.candidates, candidates); return error.message === 'POSSIBLE_DUPLICATE'; }); assert.equal(pendingSheetAdvance(), null);
  script([[{ ok: true, result: { transactionId: 1, payrollAdjustmentId: 2 } }, 201]]); let recorded; await sendSheetAdvance(request, async value => { recorded = value; });
  assert.deepEqual(recorded, { transactionId: 1, payrollAdjustmentId: 2 }); assert.equal(pendingSheetAdvance(), null);
});

test('client: the same request is sent again only after the server finds no trace of it', async () => {
  globalThis.localStorage = memory(); localStorage.setItem('baba_user', JSON.stringify({ id: 2 }));
  const lost = async () => { globalThis.sessionStorage = memory(); script([[{ ok: false }, 504]]); await assert.rejects(sendSheetAdvance(request, done)); };
  const absent = [{ ok: true, status: 'unconfirmed', resendable: true }];
  await lost(); let urls = script([[{ ok: true, status: 'unconfirmed', resendable: false }]]);
  await assert.rejects(resendSheetAdvance(request, done), /EVIDENCE_MISMATCH/); assert.deepEqual(urls, ['status']); assert.deepEqual(pendingSheetAdvance(), request);
  urls = script([[{ ok: true, status: 'completed', ...ids }]]); assert.equal((await resendSheetAdvance(request, done)).status, 'completed'); assert.deepEqual(urls, ['status']);
  for (const code of ['CONFIRMATION_REQUIRED', 'SHEET_ADVANCE_NOT_AVAILABLE', 'REQUEST_CONFLICT', 'ADVANCE_CANCELLED']) {
    await lost(); script([absent, [{ ok: false, refused: true, code }, 409]]); await assert.rejects(resendSheetAdvance(request, done), new RegExp(code)); assert.deepEqual(pendingSheetAdvance(), request, code);
  }
  await lost(); urls = script([absent, [{ ok: true, result: ids }, 201]]); assert.equal((await resendSheetAdvance(request, done)).status, 'completed'); assert.deepEqual(urls, ['status', 'write']); assert.equal(pendingSheetAdvance(), null);
});

test('client: a success without both ids is not a success; the status answer settles it', async () => {
  globalThis.localStorage = memory(); localStorage.setItem('baba_user', JSON.stringify({ id: 2 }));
  for (const result of [undefined, {}, { transactionId: 1 }, { payrollAdjustmentId: 2 }, { transactionId: 0, payrollAdjustmentId: 2 }, { transactionId: '1', payrollAdjustmentId: 2 }]) {
    globalThis.sessionStorage = memory(); script([[{ ok: true, result }, 201]]);
    await assert.rejects(sendSheetAdvance(request, () => assert.fail('not confirmed')), /SHEET_ADVANCE_INCOMPLETE/); assert.deepEqual(pendingSheetAdvance(), request);
    script([[{ ok: true, status: 'completed', ...result }]]); await assert.rejects(checkSheetAdvance(request, () => assert.fail('not confirmed')), /PAYMENT_STATUS_UNAVAILABLE/); assert.deepEqual(pendingSheetAdvance(), request);
    let recorded; script([[{ ok: true, status: 'completed', ...ids }]]); await checkSheetAdvance(request, async value => { recorded = value; }); assert.deepEqual(recorded, ids); assert.equal(pendingSheetAdvance(), null);
  }
});

test('ordinary advance API: the protected writer, its refusals, and v1 only while the migration is absent', async () => {
  const quiet = console.error; console.error = () => {};
  try {
    const path = 'app/api/admin/ledger/payroll-advances/route.ts', body = { requestId: request.requestId, userId: 24, amount: 1500000, occurredAt: request.occurredAt, fromAccountId: 1, memo: null };
    const names = r => r.calls.map(call => call[0].slice(-2));
    const ok = route(path, { rpc: data({ status: 'created', ...ids }) }); assert.equal((await ok.post({ ...body, separateTransactionIds: [7] }))[0], 201); assert.deepEqual(names(ok), ['v2']); assert.deepEqual(ok.calls[0][1].p_separate_transaction_ids, [7]);
    for (const separateTransactionIds of [[0], ['7'], 7, [1.5]]) assert.equal((await ok.post({ ...body, separateTransactionIds }))[0], 400);
    for (const status of ['possible_duplicate', 'partial_record_found', 'advance_cancelled', 'evidence_mismatch']) assert.deepEqual(await route(path, { rpc: data({ status, candidates: [ids] }) }).post(body), [409, { ok: false, code: status.toUpperCase(), result: { status, candidates: [ids] } }]);
    const absent = name => name.endsWith('v2') ? { data: null, error: { code: 'PGRST202' } } : { data: { status: 'created', ...ids }, error: null };
    const before = route(path, { rpc: absent }); assert.equal((await before.post(body))[0], 201); assert.deepEqual(names(before), ['v2', 'v1']);
    const named = route(path, { rpc: absent }); assert.equal((await named.post({ ...body, separateTransactionIds: [7] }))[0], 500); assert.deepEqual(names(named), ['v2']);
    for (const code of ['57014', '42501', '23505']) { const failed = route(path, { rpc: () => ({ data: null, error: { code } }) }); assert.equal((await failed.post(body))[0], 500); assert.deepEqual(names(failed), ['v2'], 'any other failure never falls back'); }
  } finally { console.error = quiet; }
});

test('F-9-B API: only the sheet source guard becomes a duplicate refusal', async () => {
  const quiet = console.error; console.error = () => {};
  try {
    const path = 'app/api/admin/ledger/payables/settle-difference/route.ts';
    const body = { requestId: request.requestId, partyId: 27, businessDate: '2026-12-24', payableIds: [1], originalAmount: 351000, paidAmount: 350000, fundAccountId: 1, occurredAt: request.occurredAt, paymentTransactionId: null, basis: 'prepaid',
      sheetReference: '12월!G385', sheetSourceKey: source, paymentConfirmed: true };
    const answer = error => route(path, { rpc: () => ({ data: null, error }) }).post(body);
    assert.deepEqual(await answer({ code: '23505', message: 'LEDGER_SHEET_SOURCE_USED' }), [409, { ok: false, refused: true, code: 'SHEET_SOURCE_USED' }]);
    for (const error of [{ code: '23505', message: 'duplicate key value violates unique constraint "x"' }, { code: 'P0001', message: 'LEDGER_SHEET_SOURCE_USED' }, { code: '40P01', message: 'deadlock detected' }]) assert.deepEqual(await answer(error), [500, { ok: false, code: 'SETTLEMENT_FAILED' }]);
  } finally { console.error = quiet; }
});
