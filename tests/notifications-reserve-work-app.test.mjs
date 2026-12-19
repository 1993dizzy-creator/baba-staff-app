// BABA-NOTIFICATION-08-C app side: bounded sweep, push only for new occurrences, and the reserve
// cron / manual generation keep their outcomes on a DB without the 08-C migration.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTs, nextMock } from './helpers/sales-auth-harness.mjs';

function sweepModule({ candidates, sync = () => ({ data: { status: 'created', id: 90 } }), clock }) {
  const calls = [], pushes = [], after = [];
  const module = loadTs('lib/notifications/reserve-work.ts', {
    'server-only': {},
    'next/server': { after: callback => after.push(callback) },
    '@/lib/supabase/server': { supabaseServer: { rpc(name, args) {
      calls.push({ name, args });
      return { abortSignal: async () => name.endsWith('candidates_v1') ? candidates() : sync(args) };
    } } },
    './push/server.ts': { dispatchPushDeliveries: async options => { pushes.push(options); if (clock) clock.now += 100; } },
  });
  return { module, calls, pushes, after };
}

test('sweep: one candidates read, one sync per allocation, push only for created occurrences', async t => {
  t.mock.method(console, 'warn');
  const results = { 11: { status: 'created', id: 90 }, 12: { status: 'observed', id: 91 }, 13: { status: 'resolved', id: 92 },
    14: { status: 'busy' }, 15: { status: 'disabled' } };
  const { module, calls, pushes } = sweepModule({
    candidates: () => ({ data: { items: [11, 12, 13, 14, 15, 'x', -1] } }),
    sync: args => (args.p_allocation_id === 15 ? { error: { code: 'XX000' } } : { data: results[args.p_allocation_id] }),
  });
  const summary = await module.sweepReserveWork({ deadlineMs: 8000 });
  assert.deepEqual(summary, { status: 'ok', checked: 5, created: 1, resolved: 1, busy: 1, pushed: 1 });
  assert.deepEqual(calls.map(c => c.name), ['ledger_reserve_work_candidates_v1', ...Array(5).fill('ledger_reserve_work_sync_v1')]);
  assert.deepEqual(calls[0].args, { p_limit: 20 });
  assert.deepEqual(pushes, [{ notificationId: 90, singleRound: true }]);
});

test('sweep: at most 20 syncs and the deadline is respected', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const { module, calls } = sweepModule({
    candidates: () => ({ data: { items: Array.from({ length: 50 }, (_, i) => i + 1) } }),
    sync: () => { now += 400; return { data: { status: 'disabled' } }; },
  });
  const summary = await module.sweepReserveWork({ deadlineMs: 3000 });
  assert.ok(summary.checked <= 7, JSON.stringify(summary));
  const { module: wide, calls: wideCalls } = sweepModule({
    candidates: () => ({ data: { items: Array.from({ length: 50 }, (_, i) => i + 1) } }),
    sync: () => ({ data: { status: 'disabled' } }),
  });
  now = 0;
  await wide.sweepReserveWork({ deadlineMs: 8000 });
  assert.equal(wideCalls.length, 21);
  assert.ok(calls.length < 10);
});

test('unmigrated DB: missing RPC is "unavailable"; no sync, no push, no throw', async t => {
  t.mock.method(console, 'warn');
  const { module, calls, pushes } = sweepModule({
    candidates: () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }),
  });
  assert.deepEqual(await module.sweepReserveWork({ deadlineMs: 8000 }), { status: 'unavailable' });
  assert.equal(calls.length, 1);
  assert.deepEqual(pushes, []);
});

function cronRoute(sweep) {
  const rpcs = [];
  const route = loadTs('app/api/cron/ledger-reserve-schedule/route.ts', {
    'next/server': nextMock,
    '@/lib/pos/cukcuk/sales-sync-cron-shared': { authorizeCron: () => null },
    '@/lib/notifications/reserve-work': { sweepReserveWork: sweep },
    '@/lib/supabase/server': { supabaseServer: {
      from() { const q = { select: () => q, in: () => q, eq: () => q, order: async () => ({ data: [{ id: 1, role: 'owner' }], error: null }) }; return q; },
      async rpc(name, args) { rpcs.push({ name, args }); return { data: { status: 'ok', createdCount: 1 }, error: null }; },
    } },
  });
  return { route, rpcs };
}

test('cron: generation contract unchanged; sweep result attached; sweep failure never fails the cron', async () => {
  const ok = cronRoute(async () => ({ status: 'ok', checked: 1, created: 1, resolved: 0, busy: 0, pushed: 1 }));
  const response = await ok.route.GET(new Request('http://x/api/cron/ledger-reserve-schedule'));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.notifications.created, 1);
  assert.deepEqual(ok.rpcs.map(r => r.name), ['ledger_generate_reserve_schedule_v2']);
  assert.equal(ok.rpcs[0].args.p_require_auto_generate, true);
  for (const sweep of [async () => ({ status: 'unavailable' }), async () => { throw new Error('boom'); }]) {
    const failed = cronRoute(sweep);
    const res = await failed.route.GET(new Request('http://x/api/cron/ledger-reserve-schedule'));
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.deepEqual(json.notifications, { status: 'unavailable' });
  }
});

test('manual generation: sweep scheduled only when allocations were created; response unchanged', async () => {
  for (const [createdCount, expected] of [[2, 1], [0, 0]]) {
    let scheduled = 0;
    const route = loadTs('app/api/admin/ledger/reserves/schedule/route.ts', {
      '@/lib/ledger/server': {
        requireLedgerActor: async () => ({ actor: { id: 1 } }),
        ledgerJson: (body, status = 200) => Response.json(body, { status }),
      },
      '@/lib/notifications/reserve-work': { scheduleReserveWorkSweep: () => { scheduled += 1; } },
      '@/lib/supabase/server': { supabaseServer: { rpc: async () => ({ data: { status: 'ok', createdCount }, error: null }) } },
    });
    const response = await route.POST(new Request('http://x', { method: 'POST', body: JSON.stringify({ month: '2026-12' }) }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, result: { status: 'ok', createdCount } });
    assert.equal(scheduled, expected);
  }
});
