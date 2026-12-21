// BABA-NOTIFICATION-08-C app side: bounded synchronization separate from push sending, push through
// the common dispatch, and the reserve cron / manual generation keep their outcomes (also on a DB
// without the 08-C migration).
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTs, nextMock } from './helpers/sales-auth-harness.mjs';

function reserveModule({ candidates, sync = () => ({ data: { status: 'created', id: 90 } }), clock }) {
  const calls = [], scheduled = [], dispatched = [], after = [], signals = [];
  const module = loadTs('lib/notifications/reserve-work.ts', {
    'server-only': {},
    'next/server': { after: callback => after.push(callback) },
    '@/lib/supabase/server': { supabaseServer: { rpc(name, args) {
      calls.push({ name, args });
      return { abortSignal: async signal => { signals.push(signal); return name.endsWith('candidates_v1') ? candidates(calls.length) : sync(args); } };
    } } },
    './push/server.ts': {
      schedulePushDispatch: id => { scheduled.push(id); return true; },
      dispatchPushDeliveries: async options => { dispatched.push(options); if (clock) clock.now += 20_000; },
    },
  });
  return { module, calls, scheduled, dispatched, after, signals };
}

test('sweep: candidates + one sync per allocation; no push inside the sync budget', async t => {
  t.mock.method(console, 'warn');
  const results = { 11: { status: 'created', id: 90 }, 12: { status: 'observed', id: 91 }, 13: { status: 'resolved', id: 92 },
    14: { status: 'busy' }, 15: { status: 'invalid_input', retry: true } };
  let round = 0;
  const { module, calls, scheduled, dispatched } = reserveModule({
    candidates: () => (++round === 1 ? { data: { items: [11, 12, 13, 14, 15, 16, 'x', -1] } } : { data: { items: [14, 15, 16] } }),
    sync: args => (args.p_allocation_id === 16 ? { error: { code: 'XX000' } } : { data: results[args.p_allocation_id] }),
  });
  const summary = await module.sweepReserveWork({ deadlineMs: 8000 });
  assert.equal(summary.status, 'ok');
  assert.deepEqual({ ...summary, elapsedMs: 0 }, { status: 'ok', rounds: 2, checked: 6, created: 1, resolved: 1, busy: 1, retry: 2,
    complete: true, elapsedMs: 0, createdIds: [90] }, 'busy / retry items wait for the next run');
  assert.deepEqual(calls.map(c => c.name), ['ledger_reserve_work_candidates_v1', ...Array(6).fill('ledger_reserve_work_sync_v1'),
    'ledger_reserve_work_candidates_v1']);
  assert.deepEqual(calls[0].args, { p_limit: 20 });
  assert.deepEqual([scheduled, dispatched], [[], []]);
});

test('sweep: more than one batch continues in the same run (max 3 rounds), the rest in the next run', async () => {
  let next = 1;
  const { module, calls } = reserveModule({
    candidates: () => ({ data: { items: Array.from({ length: 20 }, () => next++) } }),
    sync: () => ({ data: { status: 'created', id: 500 } }),
  });
  const summary = await module.sweepReserveWork({ deadlineMs: 8000 });
  assert.equal(summary.rounds, 3);
  assert.equal(summary.checked, 60);
  assert.equal(summary.complete, false);
  assert.equal(calls.filter(c => c.name.endsWith('candidates_v1')).length, 3);
});

test('sweep: every RPC is aborted at the remaining budget, so the run ends inside the reported deadline', async t => {
  const clock = { now: 0 };
  t.mock.method(Date, 'now', () => clock.now);
  const timeouts = [];
  t.mock.method(AbortSignal, 'timeout', ms => { timeouts.push(ms); return new AbortController().signal; });
  // A slow DB: each RPC would take 300 / 700 ms; the abort ends it at its timeout (like fetch does).
  const run = (cost, value) => {
    const limit = timeouts.at(-1);
    clock.now += Math.min(cost, limit);
    if (cost > limit) throw Object.assign(new Error('aborted'), { name: 'TimeoutError' });
    return value;
  };
  t.mock.method(console, 'warn');
  const { module, signals } = reserveModule({
    candidates: () => run(300, { data: { items: Array.from({ length: 20 }, (_, i) => i + 1) } }),
    sync: () => run(700, { data: { status: 'disabled' } }),
  });
  const summary = await module.sweepReserveWork({ deadlineMs: 3000 });
  assert.ok(summary.elapsedMs <= 3000, JSON.stringify(summary));
  assert.equal(summary.elapsedMs, clock.now);
  assert.deepEqual(timeouts, [1500, 1000, 1000, 1000, 600], 'last RPC limited to the 600 ms left');
  assert.equal(signals.length, timeouts.length);
  assert.equal(summary.retry, 1, 'the aborted sync is retried by the next run');
});

test('unmigrated DB: missing RPC is "unavailable"; no sync, no push, no throw', async t => {
  t.mock.method(console, 'warn');
  const { module, calls, scheduled } = reserveModule({
    candidates: () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }),
  });
  const summary = await module.syncReserveWorkForCron();
  assert.equal(summary.status, 'unavailable');
  assert.equal(calls.length, 1);
  assert.deepEqual(scheduled, []);
});

test('cron helper: push is handed to the common after() dispatch, never awaited in the cron', async () => {
  let ids = [101, 102, 103, 104, 105, 106, 107];
  const { module, scheduled, dispatched } = reserveModule({
    candidates: () => { const items = ids; ids = []; return { data: { items } }; },
    sync: args => ({ data: { status: 'created', id: 1000 + args.p_allocation_id } }),
  });
  const summary = await module.syncReserveWorkForCron();
  assert.equal(summary.created, 7);
  assert.deepEqual(scheduled, [1101, 1102, 1103, 1104, 1105], 'at most 5 events; the rest via the common recovery');
  assert.deepEqual(dispatched, []);
});

test('manual generation helper: sync then push run in after(), each with its own budget', async t => {
  const clock = { now: 0 };
  t.mock.method(Date, 'now', () => clock.now);
  let ids = [7];
  const { module, after, dispatched, scheduled } = reserveModule({
    candidates: () => { const items = ids; ids = []; return { data: { items } }; },
    sync: () => ({ data: { status: 'created', id: 77 } }),
    clock,
  });
  module.scheduleReserveWorkSweep();
  assert.equal(after.length, 1, 'nothing runs before the response');
  await after[0]();
  assert.deepEqual(dispatched, [{ notificationId: 77, singleRound: true }]);
  assert.deepEqual(scheduled, []);
});

function cronRoute(syncReserveWorkForCron) {
  const rpcs = []; const sweeps = [];
  const route = loadTs('app/api/cron/ledger-reserve-schedule/route.ts', {
    'next/server': nextMock,
    '@/lib/pos/cukcuk/sales-sync-cron-shared': { authorizeCron: () => null },
    '@/lib/notifications/reserve-work': { syncReserveWorkForCron },
    '@/lib/notifications/work': { scheduleWorkNotificationSweep: (options) => { sweeps.push(options); } },
    '@/lib/supabase/server': { supabaseServer: {
      from() { const q = { select: () => q, in: () => q, eq: () => q, order: async () => ({ data: [{ id: 1, role: 'owner' }], error: null }) }; return q; },
      async rpc(name, args) { rpcs.push({ name, args }); return { data: { status: 'ok', createdCount: 1 }, error: null }; },
    } },
  });
  return { route, rpcs, sweeps };
}

test('cron route: generation contract unchanged; sync result attached; failure never fails the cron', async () => {
  const ok = cronRoute(async () => ({ status: 'ok', created: 1 }));
  const response = await ok.route.GET(new Request('http://x/api/cron/ledger-reserve-schedule'));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.notifications.created, 1);
  assert.deepEqual(ok.rpcs.map(r => r.name), ['ledger_generate_reserve_schedule_v2']);
  assert.equal(ok.rpcs[0].args.p_require_auto_generate, true);
  // 09-EXPANSION: the 03:17 run also schedules the forced work sweep (after the response, never awaited).
  assert.deepEqual(ok.sweeps, [{ force: true }]);
  for (const sync of [async () => ({ status: 'unavailable' }), async () => { throw new Error('boom'); }]) {
    const failed = cronRoute(sync);
    const res = await failed.route.GET(new Request('http://x/api/cron/ledger-reserve-schedule'));
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.notifications.status, 'unavailable');
  }
});

test('manual generation route: sweep scheduled only when allocations were created; response unchanged', async () => {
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
