import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTs } from './helpers/sales-auth-harness.mjs';

const routePath = 'app/api/admin/ledger/transactions/[id]/revenue-reclassification/route.ts';
const requestId = '11111111-1111-4111-8111-111111111111';
const apply = { action: 'apply', requestId, transactionId: 5391, expectedVersion: 'source-digest',
  businessDate: '2026-11-13', salesAmount: 242000, paymentSwitchAmount: 382800,
  evidence: 'Sheet row 53', reason: ' Verified separate sale ', linked: [{ transactionId: 5390, expectedVersion: 'debit-digest' }] };

function fixture({ response = null, status, error, detail } = {}) {
  const calls = [];
  const route = loadTs(routePath, {
    '@/lib/ledger/server': { ledgerJson: (json, status = 200) => Response.json(json, { status, headers: { 'Cache-Control': 'no-store' } }),
      requireLedgerActor: async () => response ? { response, actor: null } : { response: null, actor: { id: 41, role: 'master' } } },
    '@/lib/supabase/server': { supabaseServer: { async rpc(name, args) {
      calls.push([name, args]);
      return { data: status ? { status } : name.includes('detail') ? { status: 'ok', eligible: true, version: 'source-digest', ...detail } :
        { status: name.includes('reverse') ? 'reversed' : 'applied', id: 99 }, error };
    } } },
  });
  const context = { params: Promise.resolve({ id: '5391' }) };
  return { calls, get: () => route.GET(new Request('http://fixture'), context), post: body => route.POST(
    new Request('http://fixture', { method: 'POST', body: JSON.stringify(body) }), context) };
}

test('ledger requires the existing manager authorization before either RPC', async () => {
  const f = fixture({ response: Response.json({ code: 'FORBIDDEN' }, { status: 403 }) });
  assert.equal((await f.get()).status, 403);
  assert.equal((await f.post(apply)).status, 403);
  assert.deepEqual(f.calls, []);
});

test('apply only forwards the server actor, anchor and canonical request', async () => {
  const f = fixture();
  const response = await f.post(apply);
  assert.equal(response.status, 200);
  const [name, args] = f.calls[0];
  assert.equal(name, 'ledger_revenue_reclass_apply_v1');
  assert.equal(args.p_actor_user_id, 41);
  assert.equal(args.p_request_id, requestId);
  assert.equal(args.p_payload.transactionId, 5391);
  assert.equal(args.p_payload.reason, 'Verified separate sale');
  assert.deepEqual(args.p_payload.linked, apply.linked);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

test('invalid anchor, date, VND, duplicate sources and actor overrides are rejected before writes', async () => {
  const f = fixture();
  for (const changes of [{ actorId: 1 }, { transactionId: 5390 }, { salesAmount: 0 }, { salesAmount: 1.5 },
    { salesAmount: Number.MAX_SAFE_INTEGER }, { paymentSwitchAmount: -1 }, { businessDate: '2026-11-31' },
    { expectedVersion: ' ' }, { linked: [apply.linked[0], apply.linked[0]] }, { linked: [{ transactionId: 5391, expectedVersion: 'x' }] }]) {
    assert.equal((await f.post({ ...apply, ...changes })).status, 400, JSON.stringify(changes));
  }
  assert.deepEqual(f.calls, []);
});

test('a net debit may carry evidence-backed sale proceeds in a compound settlement', async () => {
  const f = fixture();
  const linked = [{ ...apply.linked[0], salesAmount: 99000, salesEvidence: 'G402 separate cash sale' }];
  const body = { ...apply, businessDate: '2026-11-23', paymentSwitchAmount: 847100, salesAmount: 1408100, linked };
  assert.equal((await f.post(body)).status, 200);
  assert.deepEqual(f.calls[0][1].p_payload.linked, linked);
  for (const invalid of [{ ...linked[0], salesEvidence: '' }, { ...linked[0], salesAmount: 1408101 }]) {
    assert.equal((await f.post({ ...body, linked: [invalid] })).status, 400);
  }
  assert.equal(f.calls.length, 1);
});

test('audit reversal is bound to the path anchor and does not accept arbitrary write fields', async () => {
  const f = fixture();
  const body = { action: 'reverse', requestId, reclassificationId: 99, reason: 'Verified duplicate' };
  assert.equal((await f.post({ ...body, movementAmount: 1 })).status, 400);
  assert.equal((await f.post(body)).status, 200);
  assert.deepEqual(f.calls[0], ['ledger_revenue_reclass_reverse_v1', { p_actor_user_id: 41,
    p_request_id: requestId, p_transaction_id: 5391, p_reclassification_id: 99, p_reason: 'Verified duplicate' }]);
});

test('DB not migrated disables only this feature and accounting conflicts are surfaced', async () => {
  const f = fixture({ error: { code: 'PGRST202' } });
  assert.deepEqual(await (await f.get()).json(), { ok: true, available: false });
  assert.equal((await f.post(apply)).status, 503);
  for (const status of ['month_closed', 'stale', 'allocation_exceeds_gross', 'duplicate_evidence']) {
    assert.equal((await fixture({ status }).post(apply)).status, 409);
  }
  assert.equal((await fixture({ status: 'forbidden' }).get()).status, 403);
});

test('authorized detail forwards potential POS matches from the audited read contract', async () => {
  const possiblePosDuplicates = [{ receiptId: 42, businessDate: '2026-11-23', reference: 'TB02', amount: 99000 }];
  const f = fixture({ detail: { possiblePosDuplicates, history: [] } });
  assert.deepEqual((await (await f.get()).json()).detail.possiblePosDuplicates, possiblePosDuplicates);
  assert.deepEqual(f.calls, [['ledger_revenue_reclass_detail_v1', { p_actor_user_id: 41, p_transaction_id: 5391 }]]);
});

test('manual edit and cancel give an explicit conflict if a reclassification protects the original', async () => {
  const requestMocks = {
    parseManualTransactionUpdate: () => ({ expectedUpdatedAt: 'version', changes: { title: 'Updated' }, reason: 'QA' }),
    parseManualTransactionCancel: () => ({ expectedUpdatedAt: 'version', reason: 'QA' }),
  };
  for (const endpoint of ['manual-update', 'cancel']) {
    const route = loadTs(`app/api/admin/ledger/transactions/[id]/${endpoint}/route.ts`, {
      '@/lib/ledger/server': {
        ledgerJson: (json, status = 200) => Response.json(json, { status }),
        requireLedgerActor: async () => ({ response: null, actor: { id: 41 } }),
      },
      '@/lib/ledger/manual-transaction-request': requestMocks,
      '@/lib/supabase/server': { supabaseServer: {
        rpc: async () => ({ error: { code: '23514', message: 'LEDGER_REVENUE_RECLASS_ACTIVE_SOURCE' } }),
      } },
    });
    const response = await route.POST(new Request('http://fixture', { method: 'POST', body: '{}' }),
      { params: Promise.resolve({ id: '5391' }) });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'ACTIVE_REVENUE_RECLASSIFICATION');
  }
});

test('normal manual creation cannot mint a reserved POS sheet reconciliation key', async () => {
  const calls = [];
  const { POST } = loadTs('app/api/admin/ledger/route.ts', {
    '@/lib/ledger/server': {
      ledgerJson: (json, status = 200) => Response.json(json, { status }),
      requireLedgerActor: async () => ({ response: null, actor: { id: 41 } }),
    },
    '@/lib/ledger/manual-entry-policy': { isPayrollAdvanceManualAction: () => false },
    '@/lib/supabase/server': { supabaseServer: {
      async rpc(name, args) {
        calls.push([name, args.p_source_key]);
        return { data: { status: 'created' }, error: null };
      },
    } },
  });
  const create = sourceKey => POST(new Request('http://fixture', {
    method: 'POST', body: JSON.stringify({ type: 'balance_adjustment', amount: 100, sourceKey }),
  }));
  const reserved = await create('  sheet-recon:2026-11:pos-1123-cho:v1  ');
  assert.equal(reserved.status, 400);
  assert.equal((await reserved.json()).code, 'RESERVED_SOURCE_KEY');
  assert.deepEqual(calls, []);
  assert.equal((await create(requestId)).status, 201);
  assert.deepEqual(calls, [['ledger_create_manual_transaction_v1', requestId]]);
});

test('fixed POS namespace uses only its atomic guard and fails closed when the migration is missing', async () => {
  const calls = [];
  let result = { data: { status: 'created', transactionId: 101 }, error: null };
  const { POST } = loadTs('app/api/admin/ledger/route.ts', {
    '@/lib/ledger/server': {
      ledgerJson: (json, status = 200) => Response.json(json, { status }),
      requireLedgerActor: async () => ({ response: null, actor: { id: 41 } }),
    },
    '@/lib/ledger/manual-entry-policy': { isPayrollAdvanceManualAction: () => false },
    '@/lib/supabase/server': { supabaseServer: { rpc: async (name, args) => { calls.push([name, args]); return result; } } },
  });
  const canonical = { type: 'balance_adjustment', occurredAt: '2026-12-21T18:22:49+07:00', amount: 200,
    sourceKey: 'pos-balance:2026-12-21:1:daily-close', fromAccountId: 1, toAccountId: null, reason: 'Verified POS delta' };
  const create = overrides => POST(new Request('http://fixture', {
    method: 'POST', body: JSON.stringify({ ...canonical, ...overrides }),
  }));
  for (const override of [
    { sourceKey: canonical.sourceKey.replace('daily-close', 'other-scope') },
    { sourceKey: 'sheet-recon:2026-12-21:pos-cash:800:balance-v1' },
    { sourceKey: ' ' + canonical.sourceKey }, { type: 'income' }, { toAccountId: 2 }, { amount: 100.5 },
  ]) assert.equal((await create(override)).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await create({})).status, 201);
  assert.deepEqual(calls[0], ['ledger_create_fixed_pos_cash_adjustment_v1', {
    p_occurred_at: canonical.occurredAt, p_amount: 200, p_from_account_id: 1, p_to_account_id: null,
    p_memo: null, p_reason: canonical.reason, p_actor_user_id: 41, p_source_key: canonical.sourceKey,
  }]);
  result = { data: { status: 'pos_cash_daily_limit' }, error: null };
  assert.equal(await (await create({ amount: 201 })).json().then(body => body.code), 'POS_CASH_DAILY_LIMIT');
  result = { data: null, error: { code: 'PGRST202' } };
  const unavailable = await create({});
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).code, 'POS_CASH_GUARD_UNAVAILABLE');
  assert.equal(calls.length, 3);
  assert.ok(calls.every(([name]) => name === 'ledger_create_fixed_pos_cash_adjustment_v1'));
});
