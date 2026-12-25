import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as policy from '../lib/ledger/purchase-difference-settlement.ts';
import { checkDifferenceSettlement, pendingDifferenceSettlement, resendDifferenceSettlement, sendDifferenceSettlement } from '../lib/ledger/purchase-difference-client.ts';

const item = (payableId, remainingAmount, payments = [], extra = {}) => ({ payableId, partyId: 27, businessDate: '2026-12-24', remainingAmount, purchaseSettlement: { payments }, ...extra });
const paid = transactionId => ({ transactionId, businessDate: '2026-12-24', amount: 1 });
const request = { requestId: 'f418a078-c318-4a55-aea4-f0775c8f9d13', partyId: 27, businessDate: '2026-12-24', payableIds: [1, 2], originalAmount: 351000, paidAmount: 350000, fundAccountId: 1, occurredAt: '2026-12-24T12:00:00+07:00', paymentTransactionId: null, basis: 'prepaid', sheetReference: '12월!G385',
  sheetSourceKey: 'sheet-entry:fixture-ledger-file-2026:20261201:2026-12-24:expense-an-lien-fruit', paymentConfirmed: true };

test('screen target and plan follow the policy', () => {
  const target = policy.differenceSettlementTarget([item(1, 80000), item(2, 271000), item(3, 0)]);
  assert.deepEqual(target, { partyId: 27, businessDate: '2026-12-24', payableIds: [1, 2], remainingAmount: 351000, paymentTransactionId: null });
  assert.deepEqual(policy.planDifferenceSettlement(target, 350000), { originalAmount: 351000, paidAmount: 350000, difference: 1000, error: null });
  for (const [amount, error] of [[351000, 'NO_DIFFERENCE'], [341000, 'DIFFERENCE_LIMIT_EXCEEDED'], [352000, 'OVERPAID'], [0, 'INVALID_AMOUNT'], [NaN, 'INVALID_AMOUNT']]) assert.equal(policy.planDifferenceSettlement(target, amount).error, error);
  for (const amount of [350999, 341001]) assert.equal(policy.planDifferenceSettlement(target, amount).error, null);
  const recorded = policy.differenceSettlementTarget([item(4, 1000, [paid(6515)])]);
  assert.equal(recorded.paymentTransactionId, 6515); assert.equal(policy.planDifferenceSettlement(recorded, 350000).originalAmount, 351000);
  assert.equal(policy.differenceSettlementTarget([item(1, 1000, [], { partyId: 28 })]), null, 'another supplier');
  assert.equal(policy.differenceSettlementTarget([item(1, 1000, [paid(1)]), item(2, 1000)]), null, 'paid and unpaid mixed');
  assert.equal(policy.differenceSettlementTarget([item(1, 1000, [paid(1), paid(2)])]), null, 'several payments');
  assert.equal(policy.differenceSettlementTarget([]), null);
});

function route(path, { actor = { id: 2 }, rpc }) {
  const code = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} }, sweeps = [], calls = [];
  new Function('require', 'module', 'exports', code)(name => ({
    '@/lib/ledger/server': { requireLedgerActor: async () => actor ? { actor } : { response: Response.json({ ok: false }, { status: 403 }) }, ledgerJson: (json, status = 200) => Response.json(json, { status }) },
    '@/lib/supabase/server': { supabaseServer: { rpc: async (name, args) => { calls.push([name, args]); return rpc(); } } },
    '@/lib/ledger/purchase-difference-settlement': policy, '@/lib/notifications/work': { scheduleWorkNotificationSweep: value => sweeps.push(value) },
  })[name], mod, mod.exports);
  return { sweeps, calls, post: async body => { const r = await mod.exports.POST(new Request('http://localhost', { method: 'POST', body: JSON.stringify(body) })); return [r.status, await r.json()]; } };
}
const settlePath = 'app/api/admin/ledger/payables/settle-difference/route.ts', statusPath = 'app/api/admin/ledger/payables/settle-difference/status/route.ts';

test('API: strict body, actor from the session, refusal and failure codes', async () => {
  const quiet = console.error; console.error = () => {};
  try {
    const ok = route(settlePath, { rpc: () => ({ data: { status: 'settled' }, error: null }) });
    assert.equal((await ok.post(request))[0], 201); assert.equal(ok.calls[0][1].p_actor_user_id, 2); assert.equal(ok.sweeps.length, 1);
    for (const bad of [{ ...request, actor: 1 }, { ...request, requestId: 'x' }, { ...request, occurredAt: null }, { ...request, paymentTransactionId: 5 }, { ...request, basis: 'credit' }, { ...request, sheetReference: ' ' }, { ...request, payableIds: [] }, { ...request, paidAmount: '350000' }, null]) assert.equal((await ok.post(bad))[0], 400);
    const source = request.sheetSourceKey;
    for (const [change, code] of [[{ paymentConfirmed: false }, 'CONFIRMATION_REQUIRED'], [{ paymentConfirmed: undefined }, 'CONFIRMATION_REQUIRED'], [{ paymentConfirmed: 'true' }, 'CONFIRMATION_REQUIRED'], [{ sheetSourceKey: undefined }, 'INVALID_BODY'],
      [{ sheetSourceKey: source.replace('expense-an-lien-fruit', 'row-385') }, 'SHEET_SOURCE_UNCLEAR'], [{ sheetReference: '12월' }, 'SHEET_SOURCE_UNCLEAR'],
      [{ sheetSourceKey: source.replace('12-24', '12-23') }, 'SHEET_SOURCE_MISMATCH'], [{ sheetSourceKey: source.replace('20261201', '20251201') }, 'SHEET_SOURCE_MISMATCH']])
      assert.deepEqual(await ok.post({ ...request, ...change }), [400, { ok: false, code }]);
    assert.equal(ok.calls.length, 1); assert.equal(ok.calls[0][1].p_payment_confirmed, true); assert.equal(ok.calls[0][1].p_sheet_source_key, source);
    const replay = route(settlePath, { rpc: () => ({ data: { status: 'settled', replayed: true }, error: null }) });
    assert.equal((await replay.post(request))[0], 201); assert.equal(replay.sweeps.length, 0, 'a replay starts no notification sweep');
    const damaged = route(settlePath, { rpc: () => ({ data: { status: 'settlement_evidence_mismatch' }, error: null }) });
    assert.deepEqual(await damaged.post(request), [409, { ok: false, refused: true, code: 'SETTLEMENT_EVIDENCE_MISMATCH' }]); assert.equal(damaged.sweeps.length, 0);
    for (const resendable of [true, false]) assert.deepEqual((await route(statusPath, { rpc: () => ({ data: { status: 'unconfirmed', resendable }, error: null }) }).post(request))[1], { ok: true, status: 'unconfirmed', resendable });
    const denied = route(settlePath, { actor: null, rpc: () => assert.fail() }); assert.equal((await denied.post(request))[0], 403);
    const refused = route(settlePath, { rpc: () => ({ data: { status: 'month_closed' }, error: null }) });
    assert.deepEqual(await refused.post(request), [409, { ok: false, refused: true, code: 'MONTH_CLOSED' }]); assert.equal(refused.sweeps.length, 0);
    assert.deepEqual(await route(settlePath, { rpc: () => ({ data: null, error: { code: 'PGRST202' } }) }).post(request), [503, { ok: false, code: 'SETTLEMENT_NOT_AVAILABLE' }]);
    assert.equal((await route(settlePath, { rpc: () => ({ data: null, error: { code: '57014' } }) }).post(request))[0], 500);
    assert.deepEqual((await route(statusPath, { rpc: () => ({ data: { status: 'rejected', reason: 'overpaid' }, error: null }) }).post(request))[1], { ok: true, status: 'rejected', reason: 'OVERPAID' });
    assert.equal((await route(statusPath, { rpc: () => ({ data: null, error: { code: 'x' } }) }).post(request))[0], 503);
  } finally { console.error = quiet; }
});

test('client: a pending request is sent again only after the server finds no trace of it', async () => {
  const memory = () => { const data = new Map(); return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) }; };
  globalThis.localStorage = memory(); localStorage.setItem('baba_user', JSON.stringify({ id: 2 }));
  const script = answers => { const urls = []; globalThis.fetch = async (url, init) => { urls.push(String(url).endsWith('/status') ? 'status' : 'settle'); assert.deepEqual(JSON.parse(init.body), request); const [json, status = 200] = answers.shift(); return Response.json(json, { status }); }; return urls; };
  const lost = async () => { globalThis.sessionStorage = memory(); script([[{ ok: false }, 504]]); await assert.rejects(sendDifferenceSettlement(request, async () => {})); };
  const absent = [{ ok: true, status: 'unconfirmed', resendable: true }];
  await lost(); let urls = script([[{ ok: true, status: 'unconfirmed', resendable: false }]]);
  await assert.rejects(resendDifferenceSettlement(request, async () => {}), /SETTLEMENT_EVIDENCE_MISMATCH/); assert.deepEqual(urls, ['status']); assert.deepEqual(pendingDifferenceSettlement(), request);
  await assert.rejects(sendDifferenceSettlement(request, async () => {}), /PAYMENT_REQUEST_PENDING/, 'a plain send cannot skip the status read');
  urls = script([[{ ok: true, status: 'completed' }]]); assert.equal((await resendDifferenceSettlement(request, async () => {})).status, 'completed'); assert.deepEqual(urls, ['status']); assert.equal(pendingDifferenceSettlement(), null);
  for (const code of ['CONFIRMATION_REQUIRED', 'SETTLEMENT_NOT_AVAILABLE', 'IDEMPOTENCY_CONFLICT', 'SETTLEMENT_EVIDENCE_MISMATCH']) {
    await lost(); script([absent, [{ ok: false, refused: true, code }, 409]]);
    await assert.rejects(resendDifferenceSettlement(request, async () => {}), new RegExp(code)); assert.deepEqual(pendingDifferenceSettlement(), request, code);
  }
  await lost(); urls = script([absent, [{ ok: true, result: {} }, 201]]);
  assert.equal((await resendDifferenceSettlement(request, async () => {})).status, 'completed'); assert.deepEqual(urls, ['status', 'settle']); assert.equal(pendingDifferenceSettlement(), null);
});

test('client: an unknown outcome keeps the exact request; proof clears it', async () => {
  const memory = () => { const data = new Map(); return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) }; };
  globalThis.localStorage = memory(); localStorage.setItem('baba_user', JSON.stringify({ id: 2 }));
  const reset = () => { globalThis.sessionStorage = memory(); }, answer = (json, status = 200) => { globalThis.fetch = async () => Response.json(json, { status }); };
  for (const [json, status] of [[{ ok: false, code: 'SETTLEMENT_FAILED' }, 500], [{ ok: false, code: 'X' }, 504], [{ ok: false, refused: true, code: 'FORBIDDEN' }, 403],
    [{ ok: false, refused: true, code: 'SETTLEMENT_EVIDENCE_MISMATCH' }, 409], [{ ok: false, refused: true, code: 'IDEMPOTENCY_STATE_INVALID' }, 409]]) {
    reset(); answer(json, status); await assert.rejects(sendDifferenceSettlement(request, async () => {})); assert.deepEqual(pendingDifferenceSettlement(), request);
  }
  await assert.rejects(sendDifferenceSettlement({ ...request, paidAmount: 349999 }, async () => {}), /PAYMENT_REQUEST_PENDING/);
  answer({ ok: true, status: 'unconfirmed' }); assert.equal((await checkDifferenceSettlement(request, async () => {})).status, 'unconfirmed'); assert.ok(pendingDifferenceSettlement());
  answer({ ok: true, status: 'completed' }); await assert.rejects(checkDifferenceSettlement(request, async () => { throw Error(); }), /PAYMENT_REFRESH_FAILED/); assert.ok(pendingDifferenceSettlement());
  assert.equal((await checkDifferenceSettlement(request, async () => {})).status, 'completed'); assert.equal(pendingDifferenceSettlement(), null);
  answer({ ok: false, refused: true, code: 'MONTH_CLOSED' }, 409); await assert.rejects(sendDifferenceSettlement(request, async () => {}), /MONTH_CLOSED/); assert.equal(pendingDifferenceSettlement(), null);
  answer({ ok: true, result: {} }, 201); await sendDifferenceSettlement(request, async () => {}); assert.equal(pendingDifferenceSettlement(), null);
  sessionStorage.setItem('ledger-payable-payment:2:27', JSON.stringify({ requestId: 'x', body: {} })); globalThis.fetch = () => assert.fail('must not send');
  await assert.rejects(sendDifferenceSettlement(request, async () => {}), /PAYMENT_REQUEST_PENDING/, 'an ordinary payment is still open');
});
