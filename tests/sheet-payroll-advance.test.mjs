import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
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
    '@/lib/supabase/server': { supabaseServer: { rpc: async (name, args) => { calls.push([name, args]); return rpc(); } } },
    '@/lib/ledger/sheet-payroll-advance': policy,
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
      [{ payrollMonth: '2026-11-01' }, 'PAYROLL_MONTH_MISMATCH']]) assert.deepEqual(await ok.post({ ...request, ...change }), [400, { ok: false, code }]);
    assert.equal(ok.calls.length, 1, 'a refused body never reaches the database');
    assert.equal(typeof policy.sheetPayrollAdvanceRpcArgs({ ...request, occurredAt: '2026-12-25T02:59:00+07:00' }, 2), 'object', '02:59 is still the 24th');
    assert.deepEqual(await route(writePath, { rpc: data({ status: 'duplicate', transactionId: 1 }) }).post(request), [200, { ok: true, replayed: true, result: { status: 'duplicate', transactionId: 1 } }]);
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
const done = async () => {};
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
  script([[{ ok: true, status: 'completed' }]]); await assert.rejects(checkSheetAdvance(request, async () => { throw Error(); }), /PAYMENT_REFRESH_FAILED/); assert.ok(pendingSheetAdvance());
  script([[{ ok: true, status: 'cancelled' }]]); assert.equal((await checkSheetAdvance(request, () => assert.fail())).status, 'cancelled'); assert.equal(pendingSheetAdvance(), null);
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
  urls = script([[{ ok: true, status: 'completed' }]]); assert.equal((await resendSheetAdvance(request, done)).status, 'completed'); assert.deepEqual(urls, ['status']);
  for (const code of ['CONFIRMATION_REQUIRED', 'SHEET_ADVANCE_NOT_AVAILABLE', 'REQUEST_CONFLICT', 'ADVANCE_CANCELLED']) {
    await lost(); script([absent, [{ ok: false, refused: true, code }, 409]]); await assert.rejects(resendSheetAdvance(request, done), new RegExp(code)); assert.deepEqual(pendingSheetAdvance(), request, code);
  }
  await lost(); urls = script([absent, [{ ok: true, result: {} }, 201]]); assert.equal((await resendSheetAdvance(request, done)).status, 'completed'); assert.deepEqual(urls, ['status', 'write']); assert.equal(pendingSheetAdvance(), null);
});
