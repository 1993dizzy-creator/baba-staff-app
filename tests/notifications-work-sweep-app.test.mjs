// BABA-NOTIFICATION-09-EXPANSION-FIX app side: the work run keeps one total budget (synchronization +
// push), write paths ask only for their own types and coalesce, the run counts a resolution that came
// with a new occurrence, the existing crons stay the only scheduled paths for missing check-outs, and the
// write routes schedule only after a successful write.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { loadTs } from './helpers/sales-auth-harness.mjs';

const PUSH_LIMITS = { roundWorstMs: 22_000 };

function workModule({ candidates, sync, clock, dispatchMs = 1_000 }) {
  const calls = [], dispatched = [], after = [];
  const module = loadTs('lib/notifications/work.ts', {
    'server-only': {},
    'next/server': { after: callback => after.push(callback) },
    './types.ts': loadTs('lib/notifications/types.ts'),
    '@/lib/supabase/server': { supabaseServer: { rpc(name, args) {
      calls.push({ name, args });
      return { abortSignal: async () => {
        clock.now += 50;
        return name === 'notification_work_candidates_v1' ? candidates(calls.filter(c => c.name === name).length, args) : sync(args);
      } };
    } } },
    './push/server.ts': {
      PUSH_LIMITS,
      dispatchPushDeliveries: async options => { dispatched.push(options.notificationId); clock.now += dispatchMs; },
    },
  });
  return { module, calls, dispatched, after };
}

test('run: total budget covers sync and push; deliveries not started stay for the common recovery', async t => {
  t.mock.method(console, 'warn');
  const clock = { now: 1_000_000 };
  const ids = [11, 12, 13, 14, 15, 16, 17];
  const { module, dispatched, calls } = workModule({
    clock, dispatchMs: 6_000,
    candidates: round => ({ data: round === 1 ? { status: 'ok', items: ids.map(subject => ({ type: 'inventory.low_stock', subject })) } : { status: 'ok', items: [] } }),
    sync: args => ({ data: { status: 'ok', results: [{ type: 'inventory.low_stock', status: 'created', id: args.p_subject + 100 }] } }),
  });
  const run = await module.runWorkNotifications({ force: true, now: () => clock.now });
  assert.equal(run.created, 7);
  // 30 s total: 0.4 s sync, then one 6 s event at a time while 22 s (worst round) still fits: 2 events.
  assert.deepEqual(dispatched, [111, 112]);
  assert.deepEqual([run.pushed, run.pushDeferred], [2, 5]);
  assert.ok(run.totalMs <= module.WORK_SYNC_LIMITS.cronTotalMs, `${run.totalMs}`);
  assert.equal(calls[0].args.p_types, null, 'crons ask for every type');
  // Slow DB: the sync part stops at its own deadline, push never starts past the total budget.
  clock.now = 2_000_000;
  const slow = workModule({
    clock, dispatchMs: 30_000,
    candidates: () => ({ data: { status: 'ok', items: ids.map(subject => ({ type: 'inventory.low_stock', subject })) } }),
    sync: args => { clock.now += 2_000; return { data: { status: 'ok', results: [{ type: 'inventory.low_stock', status: 'created', id: args.p_subject }] } }; },
  });
  const slowRun = await slow.module.runWorkNotifications({ force: false, types: ['inventory.low_stock'], now: () => clock.now });
  assert.ok(slowRun.elapsedMs <= 3_000 + 2_100, `sync ${slowRun.elapsedMs}`);
  assert.equal(slow.dispatched.length, 0, 'a 30 s dispatch never fits the 25 s write budget after sync');
  assert.ok(slowRun.totalMs <= module.WORK_SYNC_LIMITS.writeTotalMs);
});

test('run: a resolution reported with the new occurrence is counted; retry and busy wait', async t => {
  t.mock.method(console, 'warn');
  const clock = { now: 0 };
  const { module } = workModule({
    clock,
    candidates: round => ({ data: { status: 'ok', items: round === 1 ? [1, 2, 3].map(subject => ({ type: 'inventory.low_stock', subject })) : [] } }),
    sync: ({ p_subject }) => ({ data: p_subject === 1
      ? { status: 'ok', results: [{ type: 'inventory.low_stock', status: 'created', id: 9, previous: { status: 'resolved' } }] }
      : p_subject === 2 ? { status: 'ok', results: [{ type: 'inventory.low_stock', status: 'retry', reason: 'BW901' }] } : { status: 'busy' } }),
  });
  const run = await module.sweepWorkNotifications({ deadlineMs: 6_000, force: true, now: () => clock.now });
  assert.deepEqual([run.created, run.resolved, run.retry, run.busy, run.complete], [1, 1, 1, 1, true]);
});

test('schedule: write groups ask only for their types, coalesce on one instance, crons stay forced', async t => {
  t.mock.method(console, 'warn');
  const clock = { now: Date.now() };
  let duringRun = null;
  const { module, calls, after } = workModule({
    clock, candidates: () => { duringRun?.(); duringRun = null; return { data: { status: 'ok', items: [] } }; },
    sync: () => ({ data: { status: 'ok', results: [] } }),
  });
  assert.deepEqual(Object.keys(module.WORK_GROUPS), ['attendance', 'inventory', 'purchase', 'payable', 'pos']);
  const all = new Set(Object.values(module.WORK_GROUPS).flat());
  assert.equal(all.size, 7);
  module.scheduleWorkNotificationSweep({ group: 'inventory' });
  module.scheduleWorkNotificationSweep({ group: 'inventory' });
  module.scheduleWorkNotificationSweep({ group: 'inventory' });
  module.scheduleWorkNotificationSweep({ group: 'pos' });
  module.scheduleWorkNotificationSweep();
  assert.equal(after.length, 2, 'inventory coalesced; a call without group or force does nothing');
  // Writes before the run starts are covered by its first pass; a write during the run asks for one more.
  duringRun = () => module.scheduleWorkNotificationSweep({ group: 'inventory' });
  await after[0]();
  const inventoryCalls = calls.filter(c => c.name === 'notification_work_candidates_v1');
  assert.equal(inventoryCalls.length, 2, 'one more pass for the write that arrived during the run');
  assert.equal(after.length, 2, 'no parallel run');
  for (const call of inventoryCalls) {
    assert.deepEqual(call.args.p_types, ['inventory.low_stock', 'ledger.inventory_purchase_pending', 'ledger.inventory_purchase_review']);
    assert.equal(call.args.p_force, false);
  }
  await after[1]();
  assert.deepEqual(calls.at(-1).args.p_types, ['sales.pos_unpaid_long']);
  module.scheduleWorkNotificationSweep({ group: 'inventory' });
  assert.equal(after.length, 3, 'the group is free again after its run');
  module.scheduleWorkNotificationSweep({ force: true });
  await after[3]();
  assert.deepEqual([calls.at(-1).args.p_types, calls.at(-1).args.p_force], [null, true]);
});

test('routes: sweep only after a successful write, with their group; the summary read has none', () => {
  const read = path => readFileSync(path, 'utf8');
  const wrapped = {
    'app/api/attendance/check-out/route.ts': [['POST', 'attendance']],
    'app/api/attendance/admin/route.ts': [['POST', 'attendance']],
    'app/api/inventory/items/route.ts': [['POST', 'inventory'], ['PATCH', 'inventory'], ['DELETE', 'inventory']],
    'app/api/inventory/logs/route.ts': [['PATCH', 'inventory'], ['DELETE', 'inventory']],
  };
  for (const [path, handlers] of Object.entries(wrapped)) {
    const source = read(path);
    assert.equal((source.match(/scheduleWorkNotificationSweep\(/g) ?? []).length, handlers.length, path);
    for (const [method, group] of handlers) {
      const name = { POST: 'handlePost', PATCH: 'handlePatch', DELETE: 'handleDelete' }[method];
      assert.ok(source.includes(`export async function ${method}(req: Request) {\n  const response = await ${name}(req);\n  if (response?.ok) scheduleWorkNotificationSweep({ group: "${group}" });\n  return response;\n}`), `${path} ${method}`);
    }
  }
  const tailCall = {
    'app/api/admin/ledger/candidates/[id]/route.ts': ['purchase', 'return ledgerJson({ ok: true, result });'],
    'app/api/admin/ledger/payables/pay/route.ts': ['payable', 'return ledgerJson({ ok: true, result }, 201);'],
    'app/api/admin/sales/receipts/[id]/payment-status/route.ts': ['pos', 'return NextResponse.json({ ok: true, result: data });'],
  };
  for (const [path, [group, success]] of Object.entries(tailCall)) {
    const source = read(path);
    const index = source.indexOf(`scheduleWorkNotificationSweep({ group: "${group}" });`);
    assert.ok(index > 0 && source.indexOf(success) > index && source.lastIndexOf('return', source.indexOf(success) - 1) < index, path);
    assert.equal((source.match(/scheduleWorkNotificationSweep\(/g) ?? []).length, 1, path);
  }
  assert.doesNotMatch(read('app/api/admin/ledger/inventory-work/route.ts'), /scheduleWorkNotificationSweep|notifications\/work/);
});

// Missing check-out: due = actual close + 30 min. Only the existing crons run without a write; a push is
// sent only within 1 hour of the fact time. This pins the coverage of the existing schedule (UTC+7).
test('cron coverage: missing check-out push window against the existing schedule (no new cron)', () => {
  const crons = JSON.parse(readFileSync('vercel.json', 'utf8')).crons;
  const hooked = ['/api/cron/sales-sync', '/api/cron/ledger-reserve-schedule'];
  for (const path of hooked) {
    assert.match(readFileSync(`app/api${path.slice(4)}/route.ts`, 'utf8'), /scheduleWorkNotificationSweep\(\{ force: true \}\)/);
  }
  const vnMinutes = [];
  for (const { path, schedule } of crons.filter(c => hooked.includes(c.path))) {
    const [minute, hour] = schedule.split(' ');
    const hours = hour.includes('-') ? (([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i))(hour.split('-').map(Number)) : [Number(hour)];
    const minutes = minute.startsWith('*/') ? Array.from({ length: 60 / Number(minute.slice(2)) }, (_, i) => i * Number(minute.slice(2))) : [Number(minute)];
    for (const h of hours) for (const m of minutes) vnMinutes.push(((h + 7) % 24) * 60 + m);
  }
  vnMinutes.sort((a, b) => a - b);
  // From noon to noon (business day), a due time is pushed if a sweep runs within [due, due + 60).
  const pushed = due => vnMinutes.some(run => { const d = ((run - due) % 1440 + 1440) % 1440; return d < 60; });
  const label = m => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const gaps = [];
  let start = null;
  for (let m = 17 * 60; m < 17 * 60 + 1440; m++) {
    const ok = pushed(m % 1440);
    if (!ok && start === null) start = m;
    if (ok && start !== null) { gaps.push(`${label(start)}-${label(m)}`); start = null; }
  }
  if (start !== null) gaps.push(`${label(start)}-17:00`);
  // Due 16:01-01:55 (sales-sync 17:00-01:55) and 02:18-03:17 (reserve 03:17): pushed by a cron.
  // Due 01:56-02:17 or 03:18-16:00: in-app only (found at the next cron), unless a write sweep (any
  // staff check-out or attendance correction) finds it within the hour.
  assert.deepEqual(gaps, ['01:56-02:18', '03:18-16:01']);
});
