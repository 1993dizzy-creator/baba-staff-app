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

function rpcModule({ clock, handlers, dispatchMs = 1_000 }) {
  const calls = [], dispatched = [], after = [];
  const module = loadTs('lib/notifications/work.ts', {
    'server-only': {},
    'next/server': { after: callback => after.push(callback) },
    './types.ts': loadTs('lib/notifications/types.ts'),
    '@/lib/supabase/server': { supabaseServer: { rpc(name, args) {
      calls.push({ name, args });
      return { abortSignal: async () => { clock.now += 50; return handlers[name](args, calls.filter(c => c.name === name).length); } };
    } } },
    './push/server.ts': {
      PUSH_LIMITS,
      dispatchPushDeliveries: async options => { dispatched.push(options.notificationId); clock.now += dispatchMs; },
    },
  });
  return { module, calls, dispatched, after };
}
const low = subject => ({ type: 'inventory.low_stock', subject });

test('run: one absolute deadline from the request start covers the route, every pass and push', async t => {
  t.mock.method(console, 'warn');
  const clock = { now: 1_000_000 };
  const ids = [11, 12, 13, 14, 15, 16, 17];
  const { module, dispatched, calls } = workModule({
    clock, dispatchMs: 6_000,
    candidates: round => ({ data: round === 1 ? { status: 'ok', items: ids.map(low) } : { status: 'ok', items: [] } }),
    sync: args => ({ data: { status: 'ok', results: [{ type: 'inventory.low_stock', status: 'created', id: args.p_subject + 100 }] } }),
  });
  // Cron: the route itself already used 20 s of its 50 s.
  const deadlineAt = clock.now + 50_000 - 20_000;
  const run = await module.runWorkNotifications({ force: true, deadlineAt, now: () => clock.now });
  assert.equal(run.created, 7);
  // 30 s left: 0.4 s sync, then one 6 s event at a time while 22 s (worst round) still fits: 2 events.
  assert.deepEqual(dispatched, [111, 112]);
  assert.deepEqual([run.pushed, run.pushDeferred], [2, 5]);
  assert.ok(clock.now <= deadlineAt, `${clock.now - deadlineAt}`);
  assert.equal(calls[0].args.p_types, null, 'crons ask for every type');
  assert.equal(module.WORK_SYNC_LIMITS.writeTotalMs - 2_000 - module.WORK_SYNC_LIMITS.writeSyncMs >= PUSH_LIMITS.roundWorstMs, true,
    'a write taking 2 s plus one full pass still leaves one worst-case push round');
  // The route took nearly all of its budget: no pass starts at all (nothing is consumed or lost).
  clock.now = 2_000_000;
  const late = workModule({ clock, candidates: () => assert.fail('no pass'), sync: () => assert.fail('no sync') });
  const lateRun = await late.module.runWorkNotifications({ force: false, types: ['inventory.low_stock'], deadlineAt: clock.now + 500, now: () => clock.now });
  assert.deepEqual([lateRun.passes, late.calls.length], [0, 0]);
});

test('run: the first pass, a further pass and push share the same deadline; the lease token is carried', async t => {
  t.mock.method(console, 'warn');
  const clock = { now: 0 };
  let releases = 0, leases = 0;
  const { module, calls, dispatched } = rpcModule({ clock, dispatchMs: 6_000, handlers: {
    notification_work_candidates_v1: (args, n) => { clock.now += 1_000;
      return { data: { status: 'ok', items: n % 2 ? [low(n)] : [], ...(args.p_lease ? {} : { lease: `L${++leases}` }) } }; },
    notification_work_sync_v1: args => { clock.now += 500; return { data: { status: 'ok', results: [{ type: 'inventory.low_stock', status: 'created', id: args.p_subject }] } }; },
    notification_work_release_v1: () => ({ data: { status: 'ok', again: ++releases === 1 } }),
  } });
  const deadlineAt = 25_000;
  const run = await module.runWorkNotifications({ force: false, types: ['inventory.low_stock'], deadlineAt, now: () => clock.now });
  assert.equal(run.passes, 2, 'a write of the group arrived on another instance: one more pass');
  const rounds = calls.filter(c => c.name === 'notification_work_candidates_v1').map(c => [c.args.p_force, c.args.p_lease]);
  assert.deepEqual(rounds, [[false, null], [false, 'L1'], [false, null], [false, 'L2']], 'each pass takes a lease; its later rounds present it');
  assert.deepEqual(calls.filter(c => c.name === 'notification_work_release_v1').map(c => c.args.p_lease), ['L1', 'L2'], 'each release names its own lease');
  assert.equal(run.created, 2);
  assert.deepEqual(dispatched, [], 'after two passes less than a worst-case push round is left');
  assert.equal(run.pushDeferred, 2);
  assert.ok(clock.now <= deadlineAt);
});

test('run: a later round refused because the lease is no longer this run\'s ends the pass without a release', async t => {
  t.mock.method(console, 'warn');
  const clock = { now: 0 };
  const { module, calls } = rpcModule({ clock, handlers: {
    notification_work_candidates_v1: args => ({ data: args.p_lease ? { status: 'lease_lost', items: [] } : { status: 'ok', items: [low(1)], lease: 'L1' } }),
    notification_work_sync_v1: () => ({ data: { status: 'ok', results: [] } }),
    notification_work_release_v1: () => ({ data: { status: 'not_owner', again: false } }),
  } });
  const run = await module.runWorkNotifications({ force: false, types: ['inventory.low_stock'], deadlineAt: 25_000, now: () => clock.now });
  assert.equal(run.passes, 1);
  assert.deepEqual(calls.map(c => c.name), ['notification_work_candidates_v1', 'notification_work_sync_v1', 'notification_work_candidates_v1', 'notification_work_release_v1']);
  assert.equal(calls.at(-1).args.p_lease, 'L1', 'the DB refuses it if a newer run owns the group');
});

test('run: a resolution reported with the new occurrence is counted; retry, unknown and busy wait', async t => {
  t.mock.method(console, 'warn');
  const clock = { now: 0 };
  const { module } = workModule({
    clock,
    candidates: round => ({ data: { status: 'ok', items: round === 1 ? [1, 2, 3, 4].map(low) : [] } }),
    sync: ({ p_subject }) => ({ data: p_subject === 1
      ? { status: 'ok', results: [{ type: 'inventory.low_stock', status: 'created', id: 9, previous: { status: 'resolved' } }] }
      : p_subject === 2 ? { status: 'ok', results: [{ type: 'inventory.low_stock', status: 'retry', reason: 'BW901' }] }
      : p_subject === 3 ? { status: 'ok', results: [{ type: 'inventory.low_stock', status: 'unknown' }] } : { status: 'busy' } }),
  });
  const run = await module.sweepWorkNotifications({ deadlineMs: 6_000, force: true, now: () => clock.now });
  assert.deepEqual([run.created, run.resolved, run.retry, run.busy, run.complete], [1, 1, 2, 1, true]);
});

test('10A: a purchase root named by the retired type (DB before 20261223110500) is synchronized once, as a review', async t => {
  t.mock.method(console, 'warn');
  const clock = { now: 1_000_000 };
  const { module, calls } = workModule({ clock,
    candidates: () => ({ data: { status: 'ok', items: [{ type: 'ledger.inventory_purchase_pending', subject: 77 }] } }),
    sync: () => ({ data: { status: 'ok', results: [{ type: 'ledger.inventory_purchase_pending', status: 'obsolete' }, { type: 'ledger.inventory_purchase_review', status: 'observed' }] } }) });
  const sweep = await module.sweepWorkNotifications({ deadlineMs: 5_000, force: true, now: () => clock.now });
  assert.deepEqual(calls.filter(c => c.name === 'notification_work_sync_v1').map(c => c.args), [{ p_type: 'ledger.inventory_purchase_review', p_subject: 77 }]);
  assert.equal(sweep.complete, true);
});

test('schedule: targets run on their own (never queued behind or dropped with a group run); groups coalesce; crons forced', async t => {
  t.mock.method(console, 'warn');
  const clock = { now: Date.now() };
  let duringRun = null;
  const { module, calls, after } = rpcModule({ clock, handlers: {
    notification_work_candidates_v1: () => { duringRun?.(); duringRun = null; return { data: { status: 'ok', items: [], lease: 'L' } }; },
    notification_work_sync_targets_v1: args => ({ data: { status: 'ok', results: [{ type: 'partner.supplier_payment_unconfirmed', subject: args.p_ids[0],
      sync: { status: 'ok', results: [{ type: 'partner.supplier_payment_unconfirmed', status: 'resolved' }] } }] } }),
    notification_work_release_v1: () => ({ data: { status: 'ok', again: false } }),
  } });
  assert.deepEqual(Object.keys(module.WORK_GROUPS), ['attendance', 'extraWork', 'inventory', 'purchase', 'payable', 'reservations']);
  assert.ok(module.WORK_GROUPS.inventory.includes('partner.supplier_payment_unconfirmed'), 'receiving also finds payments that reached 24 hours');
  assert.equal(new Set(Object.values(module.WORK_GROUPS).flat()).size, 9);
  assert.ok(!Object.values(module.WORK_GROUPS).flat().includes('ledger.inventory_purchase_pending'), '10A: retired');
  module.scheduleWorkNotificationSweep({ group: 'inventory' });
  module.scheduleWorkNotificationSweep({ group: 'inventory' });
  module.scheduleWorkNotificationSweep();
  assert.equal(after.length, 1, 'inventory coalesced; a call without group or force does nothing');
  // A write during the run asks for one more pass on this instance (no parallel run).
  duringRun = () => module.scheduleWorkNotificationSweep({ group: 'inventory' });
  await after[0]();
  assert.equal(calls.filter(c => c.name === 'notification_work_candidates_v1').length, 2);
  assert.equal(after.length, 1);
  // payable: the group run is busy (e.g. in its last pass or sending push) when two paying writes arrive.
  module.scheduleWorkNotificationSweep({ group: 'payable', targets: { kind: 'payable_party', ids: [5] } });
  assert.equal(after.length, 3, 'targets run + group run');
  module.scheduleWorkNotificationSweep({ group: 'payable', targets: { kind: 'payable_party', ids: [6] } });
  assert.equal(after.length, 4, 'the second write gets its own targets run although its group run is coalesced');
  for (const run of after.slice(1)) await run();
  assert.deepEqual(calls.filter(c => c.name === 'notification_work_sync_targets_v1').map(c => c.args.p_ids), [[5], [6]]);
  module.scheduleWorkNotificationSweep({ group: 'inventory' });
  assert.equal(after.length, 5, 'the group is free again after its run');
  module.scheduleWorkNotificationSweep({ force: true });
  await after[5]();
  assert.deepEqual([calls.at(-1).args.p_types, calls.at(-1).args.p_force, calls.at(-1).args.p_lease], [null, true, null]);
});

test('reservation sweep backs off on the old DB without pausing the existing groups', async () => {
  const clock = { now: Date.now() };
  const { module, calls, after } = workModule({
    clock,
    candidates: (_round, args) => ({ data: args.p_types?.[0] === 'reservations.zalo_registered'
      ? { status: 'invalid_input' } : { status: 'ok', items: [] } }),
    sync: () => { throw Error('no candidate'); },
  });
  module.scheduleWorkNotificationSweep({ group: 'reservations' });
  await after[0]();
  module.scheduleWorkNotificationSweep({ group: 'reservations' });
  assert.equal(after.length, 1);
  module.scheduleWorkNotificationSweep({ group: 'attendance' });
  await after[1]();
  assert.deepEqual(calls.map(call=>call.args.p_types[0]), ['reservations.zalo_registered','attendance.early_leave_review']);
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
      assert.ok(source.includes(`export async function ${method}(req: Request) {\n  const startedAt = Date.now();\n  const response = await ${name}(req);\n  if (response?.ok) scheduleWorkNotificationSweep({ group: "${group}", startedAt });\n  return response;\n}`), `${path} ${method}`);
    }
  }
  // Tail calls: right before the success response, with the subjects the write resolved.
  const tailCall = {
    'app/api/admin/ledger/candidates/[id]/route.ts': ['scheduleWorkNotificationSweep({ group: "purchase", targets: { kind: "ledger_candidate", ids: [candidateId] }, startedAt });', 'return ledgerJson({ ok: true, result });'],
    'app/api/admin/ledger/payables/pay/route.ts': ['scheduleWorkNotificationSweep({ group: "payable", targets: { kind: "payable_party", ids: [Number(body.partyId)] }, startedAt });', 'return ledgerJson({ ok: true, result }, 201);'],
    'app/api/admin/ledger/prepayments/apply/route.ts': ['scheduleWorkNotificationSweep({ group: "payable", targets: { kind: "payable_party", ids: [Number(body.partyId)] }, startedAt });', 'return ledgerJson({ ok: true, result }, 201);'],
    'app/api/admin/ledger/inventory-projection/[inventoryLogId]/resolve/route.ts': ['if (data?.status === "synced") {\n      scheduleWorkNotificationSweep({ group: "purchase", startedAt,', 'return ledgerJson({ ...data, ok: data?.status === "synced" }'],
  };
  for (const [path, [call, success]] of Object.entries(tailCall)) {
    const source = read(path);
    const index = source.indexOf(call);
    assert.ok(index > 0 && source.indexOf(success) > index && source.lastIndexOf('return', source.indexOf(success) - 1) < index, path);
    assert.equal((source.match(/scheduleWorkNotificationSweep\(/g) ?? []).length, 1, path);
    const fnStart = source.lastIndexOf('export async function', index);
    const captured = source.indexOf('const startedAt = Date.now();', fnStart);
    assert.ok(captured > fnStart && captured < index && !source.slice(fnStart, captured).includes('await'), `${path}: request start captured first`);
  }
  // The retired POS unpaid type: its write path no longer touches notifications.
  assert.doesNotMatch(read('app/api/admin/sales/receipts/[id]/payment-status/route.ts'), /notifications/);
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
