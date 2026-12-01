// BABA-NOTIFICATION-02A: POS stock-shortage notifications through the REAL deduction cron loop
// (lib/sales/sales-deduction-cron-shared.ts) and the REAL writer (lib/notifications/*). The
// notification RPCs run on an isolated PGlite database with the real 01-A + 01-B + 02-A migrations;
// the receipt queue (pos_sales_receipts) is emulated in memory with the existing conditional
// updated_at protocol, and the deduction engine (preview/execute) is a scripted stand-in. No
// production data or credentials.
import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';
import { baseSql, U, MIGRATION_FILE, PUSH_MIGRATION_FILE, LOOKUP_MIGRATION_FILE } from './helpers/notification-fixture.mjs';

const TYPE = 'inventory.pos_deduction_pending';
const SHORT_STATUS = 'needs_check:insufficient_stock:전체 미리보기 누적 차감량 기준으로 재고가 부족합니다.';

function load(path, deps) {
  const m = { exports: {} };
  const out = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
  new Function('require', 'module', 'exports', out.outputText)((name) => { assert.ok(name in deps, `unexpected import ${name} in ${path}`); return deps[name]; }, m, m.exports);
  return m.exports;
}

async function notificationDb({ lookup = true, enabled = true } = {}) {
  const pg = new PGlite();
  await pg.exec(baseSql);
  for (const file of [MIGRATION_FILE, PUSH_MIGRATION_FILE, ...(lookup ? [LOOKUP_MIGRATION_FILE] : [])]) await pg.exec(readFileSync(file, 'utf8'));
  if (enabled) {
    await pg.query(`update notification_private.policies set enabled = true, push_enabled = true,
      rules = '{"groups":[{"roles":["owner","master","manager"],"parts":[]}],"userIds":[]}' where type_code = $1`, [TYPE]);
  }
  return pg;
}

const SIG = {
  notification_upsert_v1: [['p_type_code', 'text'], ['p_dedupe_key', 'text'], ['p_payload', 'jsonb']],
  notification_resolve_v1: [['p_notification_id', 'bigint'], ['p_type_code', 'text'], ['p_dedupe_key', 'text'], ['p_reason', 'text'], ['p_evidence', 'jsonb']],
  notification_open_occurrences_v1: [['p_type_code', 'text'], ['p_dedupe_keys', 'text[]']],
};

/** Receipt queue (existing protocol) + RPCs on PGlite + call/write accounting. */
function harness(pg, rows, options = {}) {
  const calls = { select: 0, update: 0, rpc: [] };
  const writes = [];
  // updated_at is set by a DB trigger in production (DB clock); here: real time, strictly increasing.
  let clock = 0;
  const tick = () => new Date(clock = Math.max(Date.now(), clock + 1)).toISOString();
  const match = (r, k, op, v) => op === 'is' ? r[k] == null : op === 'neq' ? r[k] != null && String(r[k]) !== v : op === 'eq' ? String(r[k]) === v : op === 'lt' ? r[k] != null && String(r[k]) < v : false;
  const db = {
    from(table) {
      assert.equal(table, 'pos_sales_receipts');
      let update = null; let columns = 'id'; const filters = [];
      const q = {
        select(c) { columns = c; return q; }, update(v) { update = v; return q; },
        eq(k, v) { filters.push(r => r[k] === v); return q; }, lt(k, v) { filters.push(r => r[k] != null && r[k] < v); return q; },
        not(k, op, v) { filters.push(r => r[k] != null); return q; },
        or(s) { filters.push(r => s.split(',').some(part => { const [k, op, ...v] = part.split('.'); return match(r, k, op, v.join('.')); })); return q; },
        order() { return q; }, limit() { return q; },
        then(resolve, reject) {
          try {
            const selected = rows.filter(r => filters.every(f => f(r)));
            const pick = r => Object.fromEntries(columns.split(',').map(c => c.trim()).map(c => [c, r[c] ?? null]));
            if (update) {
              calls.update += 1;
              for (const r of selected) { Object.assign(r, update, { updated_at: tick() }); writes.push({ id: r.id, ...update }); }
              return resolve({ data: selected.map(pick), error: null });
            }
            calls.select += 1;
            return resolve({ data: selected.map(pick), error: null });
          } catch (e) { return reject(e); }
        },
      };
      return q;
    },
    rpc(fn, args) {
      calls.rpc.push(fn);
      const run = (async () => {
        if (options.rpcFailure) { const f = options.rpcFailure(fn); if (f === 'throw') throw new Error('network down'); if (f) return { data: null, error: f }; }
        const sig = SIG[fn]; assert.ok(sig, fn);
        try {
          const values = sig.map(([k, t]) => t === 'jsonb' ? (args[k] == null ? null : JSON.stringify(args[k])) : args[k]);
          const r = await pg.query(`select public.${fn}(${sig.map(([, t], i) => `$${i + 1}::${t}`).join(',')}) r`, values);
          return { data: r.rows[0].r, error: null };
        } catch (e) {
          return { data: null, error: { code: /does not exist/.test(e.message) ? '42883' : 'XX000', message: e.message } };
        }
      })();
      return { abortSignal: () => run };
    },
  };
  return { db, calls, writes };
}

/** Scripted deduction engine: each receipt has a state the test changes between runs. */
function engine(rows, states) {
  const executed = [];
  const preview = async ({ receiptIds }) => ({
    receipts: receiptIds.map(id => {
      const row = rows.find(r => r.id === id); const s = states[id];
      const base = { receiptId: id, refNo: `R-${id}`, updatedAt: row.updated_at, currentFingerprint: 'fp-' + id, inventoryAffectingHash: 'h', activeDeductionCount: s.active ?? 0, stockShortage: false, stockShortageItems: [] };
      if (s.kind === 'shortage') return { ...base, operationType: 'needs_check', canExecute: false, rawPreviewStatus: 'insufficient_stock', blockingReasons: ['전체 미리보기 누적 차감량 기준으로 재고가 부족합니다.'], stockShortage: true,
        stockShortageItems: [{ inventoryItemId: 7, inventoryItemName: 'Tiger 330ml', inventoryUnit: 'can', posItemNames: ['Tiger Bucket'], requiredQuantity: 6 + (s.more ?? 0), currentQuantity: 2, shortageQuantity: 4 + (s.more ?? 0) }] };
      if (s.kind === 'gate') return { ...base, operationType: 'needs_check', canExecute: false, rawPreviewStatus: 'ready', blockingReasons: ['pos_reprocess_migration_required'] };
      if (s.kind === 'recipe') return { ...base, operationType: 'needs_check', canExecute: false, rawPreviewStatus: 'incomplete_recipe', blockingReasons: ['incomplete_recipe'] };
      if (s.kind === 'noop') return { ...base, operationType: 'no_op', canExecute: false, rawPreviewStatus: 'skipped', blockingReasons: [] };
      return { ...base, operationType: s.op ?? 'initial_apply', canExecute: true, rawPreviewStatus: 'ready', blockingReasons: [] };
    }),
  });
  const execute = async ({ items }) => ({
    results: items.map(i => {
      executed.push(i.receiptId); const s = states[i.receiptId];
      if (s.kind === 'reversal_shortage') return { receiptId: i.receiptId, result: 'needs_check', failureReason: 'insufficient_stock_after_reversal', batchId: 3 };
      return { receiptId: i.receiptId, result: 'applied', batchId: 1 };
    }),
  });
  return { preview, execute, executed };
}

function loadCron(db, eng, pushed, notificationModule) {
  const types = load('lib/notifications/types.ts', {});
  const server = load('lib/notifications/server.ts', {
    'server-only': {}, 'next/server': { NextResponse: { json: Response.json } }, '@/lib/auth/server-auth': {},
    '@/lib/supabase/server': { supabaseServer: db }, './types.ts': types,
    './push/server.ts': { schedulePushDispatch: id => pushed.push(id) },
  });
  const writer = notificationModule ?? load('lib/notifications/pos-deduction-shortage.ts', { 'server-only': {}, './server.ts': server });
  const cron = load('lib/sales/sales-deduction-cron-shared.ts', {
    crypto, 'next/server': { NextResponse: { json: Response.json } }, '@/lib/supabase/server': { supabaseServer: db },
    '@/lib/sales/inventory-deduction-unified-preview': { buildUnifiedInventoryDeductionPreview: eng.preview },
    '@/lib/sales/inventory-deduction-unified-execute': { executeUnifiedInventoryDeductions: eng.execute },
    '@/lib/notifications/pos-deduction-shortage': writer,
  });
  return { cron, writer, server };
}

const receipt = (id, extra = {}) => ({
  id, business_date: '2026-11-30', payment_status: 3, is_canceled: false, updated_at: '2026-12-01T09:00:00.000Z',
  inventory_deduction_auto_eligible_at: '2026-12-01T09:00:00.000Z', inventory_deduction_processing_paused: false,
  inventory_deduction_processing_error: null, inventory_deduction_last_checked_at: null,
  inventory_deduction_pending_status: null, inventory_deduction_pending_fingerprint: null, ...extra,
});
const ACTOR = { id: 1, username: 'cron' };
const events = pg => pg.query(`select id, dedupe_key, status, observation_count, resolution_reason, body_ko, body_vi, href, subject_id, recipient_count
  from notification_private.notifications order by id`).then(r => r.rows);
/** The cron retries a receipt only after 15 minutes: open the window between runs. */
const later = rows => { for (const r of rows) if (r.inventory_deduction_last_checked_at) r.inventory_deduction_last_checked_at = '2000-01-01T00:00:00.000Z'; };

test('first shortage detection creates one event with the receipt\'s own business date, KO/VI detail and the review link', async () => {
  const pg = await notificationDb();
  // the final cron runs for 2026-11-30 while this receipt belongs to 2026-12-01 (03:00 boundary)
  const rows = [receipt(1, { business_date: '2026-12-01' })];
  const states = { 1: { kind: 'shortage' } };
  const h = harness(pg, rows); const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  const result = await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
  assert.equal(result.status, 200);
  const [e] = await events(pg);
  assert.equal(e.dedupe_key, 'receipt:1:stock'); assert.equal(e.status, 'open'); assert.equal(e.subject_id, '1');
  assert.equal(e.href, '/admin/sales/receipts?businessDate=2026-12-01&receiptId=1');
  assert.match(e.body_ko, /^영업일 2026-12-01 · 영수증 R-1\nTiger 330ml: 필요 6 can \/ 현재 2 can \(부족 4 can\) · 상품 Tiger Bucket/);
  assert.match(e.body_vi, /^Ngày kinh doanh 2026-12-01 · Hóa đơn R-1\nTiger 330ml: cần 6 can \/ tồn 2 can \(thiếu 4 can\) · Món Tiger Bucket/);
  assert.doesNotMatch(e.body_ko + e.body_vi, /2026-11-30|insufficient|needs_check|Error/);
  assert.equal(e.recipient_count, 4, 'owner, two masters, manager (staff/leader not in the rule)');
  assert.deepEqual(pushed, [Number(e.id)], 'one push dispatch for the new event');
  assert.equal(rows[0].inventory_deduction_pending_status.startsWith('needs_check:insufficient_stock'), true, 'deduction state written as before');
});

test('repeat observations: no DB call, no new event, no push; read state never resolves; restock resolves; change re-creates', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  const h = harness(pg, rows); const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
  const [first] = await events(pg);

  // shortage amounts change on later runs: same event, nothing called
  for (const more of [1, 3]) {
    states[1].more = more; later(rows);
    const rpcBefore = h.calls.rpc.length;
    await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
    assert.equal(h.calls.rpc.length, rpcBefore, 'a repeat observation calls no notification RPC');
  }
  assert.deepEqual((await events(pg)).map(e => [e.id, e.status, e.observation_count]), [[first.id, 'open', 1]]);
  assert.equal(pushed.length, 1);

  // read by a recipient: still open
  assert.equal((await pg.query('select public.notification_mark_read_v1($1, $2) r', [U.owner, first.id])).rows[0].r.status, 'ok');
  assert.equal((await events(pg))[0].status, 'open');

  // restock -> the automatic retry applies the receipt -> resolved by the confirmed terminal write
  states[1] = { kind: 'ready' }; later(rows);
  const applied = await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
  assert.deepEqual(applied.body.appliedReceiptIds, [1]);
  let all = await events(pg);
  assert.deepEqual(all.map(e => [e.id, e.status, e.resolution_reason]), [[first.id, 'resolved', 'deduction_applied']]);
  const read = await pg.query('select read_at from notification_private.recipients where notification_id = $1 and user_id = $2', [first.id, U.owner]);
  assert.ok(read.rows[0].read_at, 'resolution does not touch read state');

  // receipt edited later (existing paths reset the pending state and requeue) and short again -> new occurrence
  Object.assign(rows[0], { inventory_deduction_auto_eligible_at: '2026-12-01T12:00:00.000Z', inventory_deduction_last_checked_at: null, inventory_deduction_pending_status: null });
  states[1] = { kind: 'shortage' };
  await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
  all = await events(pg);
  assert.equal(all.length, 2); assert.equal(all[1].status, 'open'); assert.ok(Number(all[1].id) > Number(first.id));
  assert.equal(pushed.length, 2);
});

test('resolution paths: cancel rollback / no-op end the need; manual apply resolves after the response', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1), receipt(2), receipt(3)];
  const states = { 1: { kind: 'shortage' }, 2: { kind: 'shortage' }, 3: { kind: 'shortage' } };
  const h = harness(pg, rows); const pushed = [];
  const { cron, writer } = loadCron(h.db, engine(rows, states), pushed);
  await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
  assert.equal((await events(pg)).length, 3);
  // 1: canceled after the shortage -> rollback has nothing to reverse -> terminal no-op
  // 2: canceled with an earlier stock movement -> rollback applied
  states[1] = { kind: 'noop' }; states[2] = { kind: 'ready', op: 'rollback_canceled', active: 2 }; later(rows);
  await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
  let all = await events(pg);
  assert.deepEqual(all.map(e => [e.dedupe_key, e.status, e.resolution_reason]), [
    ['receipt:1:stock', 'resolved', 'deduction_not_required'],
    ['receipt:2:stock', 'resolved', 'deduction_not_required'],
    ['receipt:3:stock', 'open', null]]);
  // 3: an administrator applies it manually (unified execute route) -> resolved
  const cleared = writer.manualDeductionClearances([
    { receiptId: 3, result: 'applied', actualOperationType: 'initial_apply' },
    { receiptId: 1, result: 'needs_check', actualOperationType: 'needs_check' }], new Date(Date.now() + 1000).toISOString());
  assert.deepEqual(cleared.map(c => [c.receiptId, c.reason]), [[3, 'deduction_applied']]);
  const summary = await writer.syncPosDeductionShortageNotifications({ detected: [], cleared });
  assert.equal(summary.resolved, 1);
  all = await events(pg);
  assert.equal(all[2].status, 'resolved');
  // the route schedules it with after() and never changes the execution result
  const route = readFileSync('app/api/admin/sales/inventory-deductions/unified-execute/route.ts', 'utf8');
  assert.match(route, /const confirmedAt = new Date\(\)\.toISOString\(\);\s+const result = await executeUnifiedInventoryDeductions/);
  assert.match(route, /after\(async \(\) => \{\s+await syncPosDeductionShortageNotifications\(\{ detected: \[\], cleared \}\);/);
  assert.match(route, /return NextResponse\.json\(result\);/);
});

test('not a shortage: reprocess gate, recipe hold, lookup/timeout failure never create or resolve; execute-time shortage does', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1), receipt(2), receipt(3)];
  const states = { 1: { kind: 'gate' }, 2: { kind: 'recipe' }, 3: { kind: 'reversal_shortage', op: 'reprocess_modified' } };
  const h = harness(pg, rows); const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
  const all = await events(pg);
  assert.deepEqual(all.map(e => e.dedupe_key), ['receipt:3:stock']);
  assert.match(all[0].body_ko, /재고 부족으로 차감하지 못했습니다\./);
  assert.equal(rows[2].inventory_deduction_pending_status, 'needs_check:insufficient_stock_after_reversal');

  // a resolve is only attempted with a verified occurrence: lookup failure -> nothing resolved
  const failing = harness(pg, [], { rpcFailure: fn => fn === 'notification_open_occurrences_v1' ? 'throw' : null });
  const { writer } = loadCron(failing.db, engine([], {}), []);
  const s = await writer.syncPosDeductionShortageNotifications({ detected: [], cleared: [{ receiptId: 3, confirmedAt: new Date(Date.now() + 1000).toISOString(), reason: 'deduction_applied', outcome: 'applied' }] });
  assert.equal(s.lookup, 'failed'); assert.equal(s.resolved, 0);
  assert.equal((await events(pg))[0].status, 'open');
});

test('delayed resolution never closes a newer recurrence', async () => {
  const pg = await notificationDb();
  const h = harness(pg, []);
  const { writer } = loadCron(h.db, engine([], {}), []);
  const detection = { receiptId: 4, businessDate: '2026-11-30', refNo: 'R-4', items: [] };
  const confirmedBeforeRecurrence = new Date(Date.now() - 60_000).toISOString();
  await writer.syncPosDeductionShortageNotifications({ detected: [detection], cleared: [] });
  const [first] = await events(pg);
  await pg.query(`select public.notification_resolve_v1($1, $2, 'receipt:4:stock', 'deduction_applied', null)`, [first.id, TYPE]);
  await writer.syncPosDeductionShortageNotifications({ detected: [detection], cleared: [] });
  // a late confirmation from before the recurrence arrives now
  const late = await writer.syncPosDeductionShortageNotifications({ detected: [], cleared: [{ receiptId: 4, confirmedAt: confirmedBeforeRecurrence, reason: 'deduction_applied', outcome: 'applied' }] });
  assert.equal(late.newerOccurrence, 1); assert.equal(late.resolved, 0);
  assert.deepEqual((await events(pg)).map(e => e.status), ['resolved', 'open']);
});

test('concurrent runs on the same receipt: one write wins, one event, one push', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  const h = harness(pg, rows); const pushed = [];
  const { cron, writer } = loadCron(h.db, engine(rows, states), pushed);
  await Promise.all([1, 2, 3].map(() => cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR })));
  assert.equal((await events(pg)).length, 1); assert.equal(pushed.length, 1);
  // even writers that both believe they saw the first detection converge on one event
  const detection = { receiptId: 9, businessDate: '2026-11-30', refNo: 'R-9', items: [] };
  await Promise.all(Array.from({ length: 8 }, () => writer.syncPosDeductionShortageNotifications({ detected: [detection], cleared: [] })));
  assert.equal((await events(pg)).filter(e => e.dedupe_key === 'receipt:9:stock').length, 1);
  assert.equal(pushed.length, 2);
});

test('policy OFF and lookup migration not applied: nothing is created; later enabling does not back-fill', async () => {
  const off = await notificationDb({ enabled: false });
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  const h = harness(off, rows); const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
  assert.deepEqual(await events(off), []); assert.deepEqual(pushed, []);
  await off.query(`update notification_private.policies set enabled = true where type_code = $1`, [TYPE]);
  later(rows);
  await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
  assert.deepEqual(await events(off), [], 'an existing hold is not a first detection (no retroactive event)');

  const missing = await notificationDb({ lookup: false });
  const rows2 = [receipt(1)];
  const h2 = harness(missing, rows2); const pushed2 = [];
  const { cron: cron2 } = loadCron(h2.db, engine(rows2, { 1: { kind: 'shortage' } }), pushed2);
  const r = await cron2.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
  assert.equal(r.status, 200);
  assert.deepEqual(await events(missing), []); assert.deepEqual(h2.calls.rpc, ['notification_open_occurrences_v1']);
});

test('notification failures never change the deduction: same results and the same receipt writes', async () => {
  const scenario = () => ({ rows: [receipt(1), receipt(2), receipt(3, { inventory_deduction_pending_status: SHORT_STATUS })],
    states: { 1: { kind: 'shortage' }, 2: { kind: 'ready' }, 3: { kind: 'ready' } } });
  const runWith = async (rpcFailure, stub) => {
    const pg = await notificationDb();
    const { rows, states } = scenario();
    const h = harness(pg, rows, { rpcFailure });
    const { cron } = loadCron(h.db, engine(rows, states), [], stub);
    const result = await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
    return { body: result.body, status: result.status, writes: h.writes.map(({ inventory_deduction_last_checked_at, ...w }) => w), rows: rows.map(({ updated_at, inventory_deduction_last_checked_at, ...r }) => r) };
  };
  const reference = await runWith(null, { isShortagePendingStatus: () => false, syncPosDeductionShortageNotifications: async () => ({ rpcCalls: 0 }) });
  for (const failure of [() => 'throw', () => ({ code: '57014', message: 'canceling statement due to statement timeout' }), () => ({ code: '42883' })]) {
    const got = await runWith(failure);
    assert.deepEqual(got, reference);
  }
  // a writer that throws outright is also contained
  const thrown = await runWith(null, { isShortagePendingStatus: () => false, syncPosDeductionShortageNotifications: async () => { throw new Error('boom'); } });
  assert.deepEqual(thrown, reference);
});

test('load: normal receipts add no per-receipt call; one batched read per run with a confirmed clearance', async () => {
  const pg = await notificationDb();
  const N = 40;
  const rows = Array.from({ length: N }, (_, i) => receipt(i + 1));
  const states = Object.fromEntries(rows.map(r => [r.id, { kind: 'ready' }]));
  const h = harness(pg, rows); const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  const started = performance.now();
  const r = await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
  const elapsed = performance.now() - started;
  assert.equal(r.body.appliedCount, N);
  assert.deepEqual({ select: h.calls.select, update: h.calls.update }, { select: 1, update: 1 + N }, 'receipt queue calls are the existing ones');
  assert.deepEqual(h.calls.rpc, ['notification_open_occurrences_v1'], 'one read-only lookup for the whole run');
  // a run with nothing terminal and no new shortage calls nothing
  for (const row of rows) Object.assign(row, { inventory_deduction_pending_status: SHORT_STATUS, inventory_deduction_last_checked_at: null });
  for (const id of Object.keys(states)) states[id] = { kind: 'shortage' };
  const rpcBefore = h.calls.rpc.length;
  await cron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
  assert.equal(h.calls.rpc.length, rpcBefore);
  console.log(`[02A_LOAD] receipts=${N} receiptQueueCalls=${1 + 1 + N} notificationRpc=1 elapsedMs=${elapsed.toFixed(1)}`);
});

test('preview helpers: shortage only from the raw insufficient_stock status without a receipt gate; per-item amounts', () => {
  const preview = load('lib/sales/inventory-deduction-unified-preview.ts', {
    'server-only': {}, '@/lib/supabase/server': {}, '@/lib/sales/inventory-deduction-preview': {},
    '@/lib/sales/inventory-deduction-fingerprint': {}, '@/lib/sales/inventory-deduction-workflow-policy': {}, '@/lib/sales/inventory-deduction-recipe-policy': {},
  });
  const d = (id, qty, current, status = 'insufficient_stock') => ({ inventoryItemId: id, inventoryItemName: 'Item ' + id, inventoryUnit: 'ea', deductQuantity: qty, currentQuantity: current, status });
  const raw = { status: 'insufficient_stock', lines: [
    { itemName: 'Bucket', deductions: [d(7, 6, 2), d(8, 1, 10, 'ok')] },
    { itemName: 'Single', deductions: [d(7, 1.5, 2)] },
    { itemName: null, deductions: [d(5, 0.1, 0.05)] }] };
  assert.deepEqual(preview.getStockShortageItems(raw), [
    { inventoryItemId: 5, inventoryItemName: 'Item 5', inventoryUnit: 'ea', posItemNames: [], requiredQuantity: 0.1, currentQuantity: 0.05, shortageQuantity: 0.05 },
    { inventoryItemId: 7, inventoryItemName: 'Item 7', inventoryUnit: 'ea', posItemNames: ['Bucket', 'Single'], requiredQuantity: 7.5, currentQuantity: 2, shortageQuantity: 5.5 }]);
  assert.deepEqual(preview.getStockShortageItems({ ...raw, status: 'missing_mapping' }), []);
  assert.deepEqual(preview.getStockShortageItems(null), []);
  const row = { inventory_deduction_processing_paused: false, inventory_deduction_processing_error: null };
  assert.equal(preview.isStockShortageHold(row, raw, false), true);
  assert.equal(preview.isStockShortageHold(row, raw, true), false, 'executable = not held');
  assert.equal(preview.isStockShortageHold({ ...row, inventory_deduction_processing_paused: true }, raw, false), false);
  assert.equal(preview.isStockShortageHold({ ...row, inventory_deduction_processing_error: 'admin_edit_failed' }, raw, false), false);
  for (const status of ['incomplete_recipe', 'missing_mapping', 'invalid_mapping', 'review_required', 'ready']) {
    assert.equal(preview.isStockShortageHold(row, { ...raw, status }, false), false, status);
  }
  // the unified preview exposes both fields for every receipt it returns
  const source = readFileSync('lib/sales/inventory-deduction-unified-preview.ts', 'utf8');
  assert.match(source, /stockShortage,\s+stockShortageItems: stockShortage \? getStockShortageItems\(previewReceipt\) : \[\],/);
});

test('writer text: pending-status parsing, bounded KO/VI body, internal href only, no raw error text', () => {
  const h = harness(null, []);
  const { writer } = loadCron(h.db, engine([], {}), []);
  assert.equal(writer.isShortagePendingStatus(SHORT_STATUS), true);
  assert.equal(writer.isShortagePendingStatus('needs_check:insufficient_stock_after_reversal'), true);
  assert.equal(writer.isShortagePendingStatus('needs_check:not_ready:insufficient_stock'), true);
  for (const s of [null, undefined, '', 'needs_check:pos_reprocess_migration_required', 'needs_check:incomplete_recipe', 'applied', 'stock_check_boundary_requires_review']) {
    assert.equal(writer.isShortagePendingStatus(s), false, String(s));
  }
  const items = Array.from({ length: 6 }, (_, i) => ({ inventoryItemId: i + 1, inventoryItemName: 'X'.repeat(200) + '\n<b>', inventoryUnit: 'ml', posItemNames: ['P'.repeat(80), 'Q', 'R'], requiredQuantity: 1 / 3, currentQuantity: 0, shortageQuantity: 1 / 3 }));
  const n = writer.buildShortageNotification({ receiptId: 12, businessDate: 'bad-date', refNo: null, items });
  assert.ok(n.bodyKo.length <= 500 && n.bodyVi.length <= 500);
  assert.match(n.bodyKo, /영업일 - · 영수증 #12/); assert.match(n.bodyKo, /외 3개 품목/); assert.match(n.bodyVi, /và 3 mặt hàng khác/);
  assert.match(n.bodyKo, /0\.333 ml/); assert.doesNotMatch(n.bodyKo, /\n<b>/);
  assert.equal(n.href, '/admin/sales/receipts?receiptId=12');
  assert.equal(n.dedupeKey, 'receipt:12:stock'); assert.equal(n.typeCode, 'inventory.pos_deduction_pending'); assert.equal(n.severity, 'warning');
  assert.ok(n.titleKo.length <= 120 && n.titleVi.length <= 120);
  // lock-screen push text stays the generic 01-B wording (built from the type code only)
  const messages = load('lib/notifications/push/messages.ts', {});
  const payload = messages.buildPushPayload({ notificationId: 5, typeCode: n.typeCode, lang: 'ko' });
  assert.equal(payload.body, '새 업무 알림이 있습니다: POS 재고 미차감');
});
