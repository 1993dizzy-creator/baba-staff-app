// BABA-NOTIFICATION-02A(-FINAL): POS stock-shortage notifications through the REAL deduction cron
// loop (lib/sales/sales-deduction-cron-shared.ts) and the REAL writer (lib/notifications/*). The
// notification RPCs run on an isolated PGlite database with the real migrations through 04A-CLEANUP;
// the receipt queue (pos_sales_receipts) is emulated in memory with the existing conditional
// updated_at protocol, and the deduction engine (preview/execute) is a scripted stand-in. No
// production data or credentials.
import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';
import {
  baseSql, U, MIGRATION_FILE, PUSH_MIGRATION_FILE, LOOKUP_MIGRATION_FILE, RECOVERY_MIGRATION_FILE, STATE_V2_MIGRATION_FILE, SCOPE_MIGRATION_FILE, UPSERT_CLEANUP_MIGRATION_FILE, posReceiptsSql,
} from './helpers/notification-fixture.mjs';

const TYPE = 'inventory.pos_deduction_pending';
const SHORT_STATUS = 'needs_check:insufficient_stock:전체 미리보기 누적 차감량 기준으로 재고가 부족합니다.';
const MARKER = 'inventory_deduction_shortage_detected_at';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function load(path, deps) {
  const m = { exports: {} };
  const out = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
  new Function('require', 'module', 'exports', out.outputText)((name) => { assert.ok(name in deps, `unexpected import ${name} in ${path}`); return deps[name]; }, m, m.exports);
  return m.exports;
}

// As on production since 2026-12-04: the writer's inventoryTargets are accepted and matched by part.
async function installInventoryTargets(pg) {
  await pg.exec('create table if not exists public.inventory(id bigint primary key, part text)');
  const work = readFileSync('supabase/migrations/20261204153851_pos_inventory_work_status.sql', 'utf8');
  await pg.exec('begin;\n' + work.slice(work.indexOf('-- Scope is captured')));
}

async function notificationDb({ recovery = true, enabled = true, withV2 = true } = {}) {
  const pg = new PGlite();
  await pg.exec(baseSql);
  for (const file of [MIGRATION_FILE, PUSH_MIGRATION_FILE, LOOKUP_MIGRATION_FILE]) await pg.exec(readFileSync(file, 'utf8'));
  if (recovery) {
    await pg.exec(posReceiptsSql);
    for (const file of [RECOVERY_MIGRATION_FILE, STATE_V2_MIGRATION_FILE]) await pg.exec(readFileSync(file, 'utf8'));
  }
  if (withV2) {
    // 04A (+ FINAL): store-wide / area push switches; the owner has one active device.
    await pg.exec(readFileSync(SCOPE_MIGRATION_FILE, 'utf8'));
    await pg.exec(readFileSync(UPSERT_CLEANUP_MIGRATION_FILE, 'utf8'));
    await installInventoryTargets(pg);
    await pg.query(`insert into notification_private.push_subscriptions (user_id, session_iat, device_hash, device_generation, endpoint, p256dh, auth, expires_at)
      values (1, 1790000000, repeat('D', 43), 1, 'https://fcm.googleapis.com/fcm/send/owner-1', 'B' || repeat('A', 86), repeat('C', 22), now() + interval '20 days')`);
  }
  if (enabled) {
    // enabled long ago (no audit row = the current state is the history)
    await pg.query(`update notification_private.policies set enabled = true, push_enabled = true,
      rules = '{"groups":[{"roles":["owner","master","manager"],"parts":[]}],"userIds":[]}' where type_code = $1`, [TYPE]);
  }
  return pg;
}

const SIG = {
  notification_upsert_v2: [['p_type_code', 'text'], ['p_dedupe_key', 'text'], ['p_payload', 'jsonb'], ['p_occurred_at', 'timestamptz']],
  notification_resolve_v1: [['p_notification_id', 'bigint'], ['p_type_code', 'text'], ['p_dedupe_key', 'text'], ['p_reason', 'text'], ['p_evidence', 'jsonb']],
  notification_occurrence_state_v2: [['p_type_code', 'text'], ['p_items', 'jsonb'], ['p_exclude_keys', 'text[]'], ['p_sweep_limit', 'integer']],
};

/**
 * pos_inventory_deduction_receipts as the production RPCs leave it (FINAL-3, from the SQL of
 * apply_sales_inventory_deduction_batch / reprocess_modified_sales_inventory_deduction_receipt /
 * rollback_canceled_sales_inventory_deduction_receipt read on the production DB): a successful deduction
 * sets ONE workflow row to status 'applied' (applied_at = v_now) and NEVER updates pos_sales_receipts -
 * the only receipt UPDATE in those RPCs is the P0 stock_check_boundary_requires_review conflict path.
 * A batch row may already exist as 'ready' (preview batch) and is only flipped to 'applied'.
 */
const workflowsOf = rows => (rows.workflows ??= []);
let workflowSeq = 1000;
function succeedDeduction(rows, receiptId, { batchRow = null } = {}) {
  const table = workflowsOf(rows);
  const row = batchRow ?? { id: ++workflowSeq, receipt_id: receiptId, status: 'ready', applied_at: null };
  if (!batchRow) table.push(row);
  Object.assign(row, { status: 'applied', applied_at: new Date().toISOString() });
  return row;
}
/** A preview batch row created before the deduction is applied (older id than later rows). */
const previewBatchRow = (rows, receiptId) => { const row = { id: ++workflowSeq, receipt_id: receiptId, status: 'ready', applied_at: null }; workflowsOf(rows).push(row); return row; };

/** Receipt queue (existing protocol) + RPCs on PGlite + call/write accounting. */
function harness(pg, rows, options = {}) {
  const calls = { select: 0, update: 0, failedSelect: 0, workflowRead: 0, rpc: [], targets: [] };
  const writes = [];
  // updated_at is set by a DB trigger in production; here: real time, strictly increasing.
  let clock = 0;
  const tick = () => new Date(clock = Math.max(Date.now(), clock + 1)).toISOString();
  const markerColumn = options.markerColumn !== false;
  const match = (r, k, op, v) => op === 'is' ? r[k] == null : op === 'neq' ? r[k] != null && String(r[k]) !== v : op === 'eq' ? String(r[k]) === v : op === 'lt' ? r[k] != null && String(r[k]) < v : false;
  const db = {
    from(table) {
      assert.ok(['pos_sales_receipts', 'pos_inventory_deduction_receipts'].includes(table), table);
      const source = table === 'pos_sales_receipts' ? rows : workflowsOf(rows);
      let update = null; let columns = 'id'; const filters = [];
      const q = {
        select(c) { columns = c; return q; }, update(v) { update = v; return q; },
        eq(k, v) { filters.push(r => r[k] === v); return q; }, lt(k, v) { filters.push(r => r[k] != null && r[k] < v); return q; },
        in(k, values) { filters.push(r => values.includes(r[k])); return q; }, abortSignal() { return q; },
        not(k) { filters.push(r => r[k] != null); return q; },
        or(s) { filters.push(r => s.split(',').some(part => { const [k, op, ...v] = part.split('.'); return match(r, k, op, v.join('.')); })); return q; },
        order() { return q; }, limit() { return q; },
        then(resolve, reject) {
          try {
            if (!markerColumn && update && MARKER in update) return resolve({ data: null, error: { code: 'PGRST204', message: `Could not find the '${MARKER}' column of 'pos_sales_receipts' in the schema cache` } });
            if (!markerColumn && !update && columns.includes(MARKER)) { calls.failedSelect += 1; return resolve({ data: null, error: { code: '42703', message: `column pos_sales_receipts.${MARKER} does not exist` } }); }
            if (table === 'pos_inventory_deduction_receipts') {
              assert.equal(update, null, 'the notification phase never writes deduction history');
              calls.workflowRead += 1;
              if (options.rowReadFailure) return resolve({ data: null, error: { code: '57014', message: 'timeout' } });
            }
            const selected = source.filter(r => filters.every(f => f(r)));
            const pick = r => Object.fromEntries(columns.split(',').map(c => c.trim()).map(c => [c, r[c] ?? null]));
            if (update) {
              calls.update += 1;
              for (const r of selected) { Object.assign(r, update, { updated_at: tick() }); writes.push({ id: r.id, ...update }); options.afterUpdate?.(r, update); }
              return resolve({ data: selected.map(pick), error: null });
            }
            if (table === 'pos_inventory_deduction_receipts') return resolve({ data: selected.map(pick), error: null });
            calls.select += 1;
            if (columns.includes('updated_at')) calls.rowRead = (calls.rowRead ?? 0) + 1;
            if (options.rowReadFailure && columns.includes('updated_at')) return resolve({ data: null, error: { code: '57014', message: 'timeout' } });
            return resolve({ data: selected.map(pick), error: null });
          } catch (e) { return reject(e); }
        },
      };
      return q;
    },
    rpc(fn, args) {
      calls.rpc.push(fn);
      if (args.p_payload?.inventoryTargets) calls.targets.push(args.p_payload.inventoryTargets);
      return {
        abortSignal: (signal) => new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
          (async () => {
            if (options.beforeRpc) await options.beforeRpc(fn);
            if (options.rpcDelay) await sleep(options.rpcDelay(fn));
            if (options.rpcFailure) { const f = options.rpcFailure(fn); if (f === 'throw') throw new Error('network down'); if (f) return { data: null, error: f }; }
            const sig = SIG[fn]; assert.ok(sig, fn);
            try {
              const values = sig.map(([k, t]) => t === 'jsonb' ? (args[k] == null ? null : JSON.stringify(args[k])) : args[k]);
              const r = await pg.query(`select public.${fn}(${sig.map(([, t], i) => `$${i + 1}::${t}`).join(',')}) r`, values);
              return { data: r.rows[0].r, error: null };
            } catch (e) {
              return { data: null, error: { code: /does not exist/.test(e.message) ? '42883' : 'XX000', message: e.message } };
            }
          })().then(resolve, reject);
        }),
      };
    },
  };
  return { db, calls, writes };
}

/** Scripted deduction engine: each receipt has a state the test changes between runs. */
function engine(rows, states, hooks = {}) {
  const executed = []; let previewCalls = 0;
  const preview = async ({ receiptIds }) => {
    previewCalls += 1;
    await hooks.beforePreview?.(receiptIds, previewCalls);
    return {
      receipts: receiptIds.filter(id => rows.some(r => r.id === id) || states[id]).map(id => {
        const row = rows.find(r => r.id === id) ?? {}; const s = states[id];
        const successfulWorkflowReceiptIds = workflowsOf(rows).filter(w => w.receipt_id === id && w.status === 'applied').map(w => w.id).sort((a, b) => a - b);
        const base = { receiptId: id, refNo: `R-${id}`, updatedAt: row.updated_at, currentFingerprint: 'fp-' + id, inventoryAffectingHash: 'h', activeDeductionCount: s.active ?? 0, stockShortage: false, stockShortageItems: [], successfulWorkflowReceiptIds };
        if (s.kind === 'shortage') return { ...base, operationType: 'needs_check', canExecute: false, rawPreviewStatus: 'insufficient_stock', blockingReasons: ['전체 미리보기 누적 차감량 기준으로 재고가 부족합니다.'], stockShortage: true,
          stockShortageItems: [{ inventoryItemId: 7, inventoryItemName: 'Tiger 330ml', inventoryUnit: 'can', posItemNames: ['Tiger Bucket'], requiredQuantity: 6 + (s.more ?? 0), currentQuantity: 2, shortageQuantity: 4 + (s.more ?? 0) }] };
        if (s.kind === 'gate') return { ...base, operationType: 'needs_check', canExecute: false, rawPreviewStatus: 'ready', blockingReasons: ['pos_reprocess_migration_required'] };
        if (s.kind === 'recipe') return { ...base, operationType: 'needs_check', canExecute: false, rawPreviewStatus: 'incomplete_recipe', blockingReasons: ['incomplete_recipe'] };
        if (s.kind === 'noop') return { ...base, operationType: 'no_op', canExecute: false, rawPreviewStatus: 'skipped', blockingReasons: [] };
        return { ...base, operationType: s.op ?? 'initial_apply', canExecute: true, rawPreviewStatus: 'ready', blockingReasons: [] };
      }),
    };
  };
  const execute = async ({ items }) => ({
    results: items.map(i => {
      executed.push(i.receiptId); const s = states[i.receiptId];
      if (s.kind === 'reversal_shortage') return { receiptId: i.receiptId, result: 'needs_check', failureReason: 'insufficient_stock_after_reversal', batchId: 3 };
      // the stock movement now exists: later previews see nothing left to move. Production RPC
      // contract: an applied workflow row, no pos_sales_receipts write.
      succeedDeduction(rows, i.receiptId);
      states[i.receiptId] = { kind: 'noop', active: s.op === 'rollback_canceled' ? 0 : 1 };
      return { receiptId: i.receiptId, result: 'applied', batchId: 1 };
    }),
  });
  return { preview, execute, executed, get previewCalls() { return previewCalls; } };
}

function loadCron(db, eng, pushed, notificationModule) {
  const types = load('lib/notifications/types.ts', {});
  const server = load('lib/notifications/server.ts', {
    'server-only': {}, 'next/server': { NextResponse: { json: Response.json } }, '@/lib/auth/server-auth': {},
    '@/lib/supabase/server': { supabaseServer: db }, './types.ts': types,
    './push/server.ts': { schedulePushDispatch: id => pushed.push(id) },
  });
  const previewModule = { buildUnifiedInventoryDeductionPreview: eng.preview };
  const writer = notificationModule ?? load('lib/notifications/pos-deduction-shortage.ts', {
    'server-only': {}, './server.ts': server, '@/lib/sales/inventory-deduction-unified-preview': previewModule,
    '@/lib/supabase/server': { supabaseServer: db },
  });
  const cron = load('lib/sales/sales-deduction-cron-shared.ts', {
    crypto, 'next/server': { NextResponse: { json: Response.json } }, '@/lib/supabase/server': { supabaseServer: db },
    '@/lib/sales/inventory-deduction-unified-preview': previewModule,
    '@/lib/sales/inventory-deduction-unified-execute': { executeUnifiedInventoryDeductions: eng.execute },
    '@/lib/notifications/pos-deduction-shortage': writer,
  });
  return { cron, writer, server };
}

const receipt = (id, extra = {}) => ({
  id, business_date: '2026-11-30', payment_status: 3, is_canceled: false, updated_at: '2026-12-01T09:00:00.000Z',
  inventory_deduction_auto_eligible_at: '2026-12-01T09:00:00.000Z', inventory_deduction_processing_paused: false,
  inventory_deduction_processing_error: null, inventory_deduction_last_checked_at: null,
  inventory_deduction_pending_status: null, inventory_deduction_pending_fingerprint: null, [MARKER]: null, ...extra,
});
const ACTOR = { id: 1, username: 'cron' };
const run = (cron, businessDate = '2026-11-30') => cron.runSalesDeductionCron({ businessDate, actor: ACTOR });
const events = pg => pg.query(`select id, dedupe_key, status, observation_count, resolution_reason, body_ko, body_vi, href, subject_id, recipient_count
  from notification_private.notifications order by id`).then(r => r.rows);
/** Another writer (manual deduction RPC, POS edit) writes the receipt right after the cron's finalize
 * response: the DB trigger moves updated_at, exactly as in production. */
const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
const writeLater = (r, change = {}) => queueMicrotask(() => Object.assign(r, change, { updated_at: new Date(Date.parse(r.updated_at) + 7).toISOString() }));
/** The cron retries a receipt only after 15 minutes: open the window between runs. */
const later = rows => { for (const r of rows) if (r.inventory_deduction_last_checked_at) r.inventory_deduction_last_checked_at = '2000-01-01T00:00:00.000Z'; };

test('first detection: one event with the receipt\'s own business date, KO/VI detail, review link and the marker', async () => {
  const pg = await notificationDb();
  // the final cron runs for 2026-11-30 while this receipt belongs to 2026-12-01 (03:00 boundary)
  const rows = [receipt(1, { business_date: '2026-12-01', table_name: 'BAR9' })];
  const states = { 1: { kind: 'shortage' } };
  const h = harness(pg, rows); const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  const result = await run(cron, '2026-11-30');
  // 10E-UI-FIX: the table of the very row that proved the hold unchanged; an item without a part is not dropped.
  assert.deepEqual(h.calls.targets, [[{ table: 'BAR9', itemCount: 1, first: true }, { id: 7, part: null, name: 'Tiger 330ml', unit: 'can', shortage: 4, required: 6, stock: 2 }]]);
  assert.equal(result.status, 200);
  const [e] = await events(pg);
  assert.equal(e.dedupe_key, 'receipt:1:stock'); assert.equal(e.status, 'open'); assert.equal(e.subject_id, '1');
  assert.equal(e.href, '/admin/sales/receipts?businessDate=2026-12-01&receiptId=1');
  assert.match(e.body_ko, /^영업일 2026-12-01 · 영수증 R-1\nTiger 330ml: 필요 6 can \/ 현재 2 can \(부족 4 can\) · 상품 Tiger Bucket\n재고를 확인하고 입고 또는 재고차감 확인 화면에서 처리해 주세요\.$/);
  assert.match(e.body_vi, /^Ngày kinh doanh 2026-12-01 · Hóa đơn R-1\nTiger 330ml: cần 6 can \/ tồn 2 can \(thiếu 4 can\) · Món Tiger Bucket\nVui lòng kiểm tra tồn kho và xử lý bằng cách nhập hàng hoặc tại màn hình kiểm tra trừ kho\.$/);
  assert.doesNotMatch(e.body_ko + e.body_vi, /2026-11-30|insufficient|needs_check|Error|자동으로 다시/);
  assert.equal(e.recipient_count, 4, 'owner, two masters, manager (staff/leader not in the rule)');
  assert.deepEqual(pushed, [Number(e.id)], 'one push dispatch for the new event');
  assert.ok(rows[0].inventory_deduction_pending_status.startsWith('needs_check:insufficient_stock'), 'deduction state written as before');
  assert.ok(Date.parse(rows[0][MARKER]) > 0, 'marker written in the same finalize UPDATE');
  assert.equal(h.calls.update, 2, 'stale-pause recovery + one finalize: no extra receipt write');
});

test('create failure (both attempts) is recovered by the next existing cron run; then no duplicates', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  let failCreates = true;
  const h = harness(pg, rows, { rpcFailure: fn => fn === 'notification_upsert_v2' && failCreates ? 'throw' : null });
  const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  await run(cron);
  assert.deepEqual(h.calls.rpc.filter(f => f.startsWith('notification_upsert')), ['notification_upsert_v2', 'notification_upsert_v2'], 'first attempt + one retry');
  assert.deepEqual(await events(pg), []);
  assert.ok(rows[0][MARKER], 'the marker survives the failure');
  failCreates = false; later(rows);
  await run(cron);
  assert.equal((await events(pg)).length, 1); assert.equal(pushed.length, 1);
  // Only the detecting run says "first": a later one may judge other figures already.
  assert.deepEqual(h.calls.targets.map(([meta]) => meta.first ?? null), [true, true, null]);
  // repeat observations: one state read per run, no create, no push, same event
  for (const more of [1, 3]) {
    states[1].more = more; later(rows);
    const before = h.calls.rpc.length;
    await run(cron);
    assert.deepEqual(h.calls.rpc.slice(before), ['notification_occurrence_state_v2']);
  }
  assert.deepEqual((await events(pg)).map(e => [e.status, e.observation_count]), [['open', 1]]);
  assert.equal(pushed.length, 1);
});

test('no back-fill: holds detected while the policy was OFF, and holds without a marker, never notify later', async () => {
  const pg = await notificationDb({ enabled: false });
  const rows = [receipt(1), receipt(2, { inventory_deduction_pending_status: SHORT_STATUS })]; // 2 = held before 02-A
  const states = { 1: { kind: 'shortage' }, 2: { kind: 'shortage' } };
  const h = harness(pg, rows); const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  await run(cron);
  assert.deepEqual(await events(pg), []);
  assert.ok(rows[0][MARKER]); assert.equal(rows[1][MARKER], null, 'an existing hold gets no marker');
  // the Owner turns the policy on now (audited)
  const r = await pg.query(`select public.notification_policy_update_v1($1, $2, 1, $3::jsonb) r`, [U.owner, TYPE,
    JSON.stringify({ enabled: true, inAppEnabled: true, pushEnabled: true, rules: { groups: [{ roles: [], parts: [] }], userIds: [] } })]);
  assert.equal(r.rows[0].r.status, 'ok');
  for (let i = 0; i < 2; i++) { later(rows); await run(cron); }
  assert.deepEqual(await events(pg), [], 'detected while OFF / unmarked: no retroactive event');
  assert.deepEqual(pushed, []);
});

test('resolve failure after the real deduction is recovered by the open-event sweep; read state stays independent', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  let failResolve = false;
  const h = harness(pg, rows, { rpcFailure: fn => fn === 'notification_resolve_v1' && failResolve ? { code: '57014', message: 'timeout' } : null });
  const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  await run(cron);
  const [first] = await events(pg);
  await pg.query('select public.notification_mark_read_v1($1, $2)', [U.owner, first.id]);
  assert.equal((await events(pg))[0].status, 'open', 'read does not resolve');

  // restock -> the automatic retry applies it, but the resolve call fails
  states[1] = { kind: 'ready' }; failResolve = true; later(rows);
  const applied = await run(cron);
  assert.deepEqual(applied.body.appliedReceiptIds, [1]);
  assert.equal(rows[0].inventory_deduction_auto_eligible_at, null, 'terminal: no longer a cron candidate');
  assert.equal(rows[0][MARKER], null, 'marker cleared by the same terminal UPDATE');
  assert.equal((await events(pg))[0].status, 'open');

  // next run: the receipt is not a candidate any more; the sweep re-verifies and resolves
  failResolve = false;
  const r = await run(cron);
  assert.equal(r.body.candidateCount, 0);
  const [e] = await events(pg);
  assert.deepEqual([e.status, e.resolution_reason], ['resolved', 'deduction_applied']);
  const read = await pg.query('select read_at from notification_private.recipients where notification_id = $1 and user_id = $2', [first.id, U.owner]);
  assert.ok(read.rows[0].read_at, 'resolution does not touch read state');
});

test('manual apply: after() resolves; when after() never ran, the cron terminal write or the sweep resolves', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1), receipt(2)];
  const states = { 1: { kind: 'shortage' }, 2: { kind: 'shortage' } };
  const h = harness(pg, rows); const pushed = [];
  const eng = engine(rows, states);
  const { cron, writer } = loadCron(h.db, eng, pushed);
  await run(cron);
  assert.equal((await events(pg)).length, 2);

  // 1: the administrator applies it; the route's after() runs
  await eng.execute({ items: [{ receiptId: 1 }] });
  states[1] = { kind: 'noop', active: 1 };
  const ids = writer.manualAppliedReceiptIds([{ receiptId: 1, result: 'applied' }, { receiptId: 2, result: 'needs_check' }]);
  assert.deepEqual(ids, [1]);
  const s = await writer.syncPosDeductionShortageNotifications({ shortages: [], clearedReceiptIds: ids, handledReceiptIds: [], sweep: false });
  assert.equal(s.resolved, 1);

  // 2: applied manually but after() was lost; it is still a candidate -> next cron run: terminal -> resolved
  states[2] = { kind: 'noop', active: 1 }; later(rows);
  await run(cron);
  assert.deepEqual((await events(pg)).map(e => [e.dedupe_key, e.status, e.resolution_reason]), [
    ['receipt:1:stock', 'resolved', 'deduction_applied'], ['receipt:2:stock', 'resolved', 'deduction_applied']]);
  // the route schedules the same writer with after() and never changes the execution result
  const route = readFileSync('app/api/admin/sales/inventory-deductions/unified-execute/route.ts', 'utf8');
  assert.match(route, /after\(async \(\) => \{\s+await syncPosDeductionShortageNotifications\(\{\s+shortages: \[\],\s+clearedReceiptIds,/);
  assert.match(route, /return NextResponse\.json\(result\);/);
});

test('race: the hold is cleared between the saved detection and the create -> no event; later runs stay clean', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  // a manual apply lands right after the cron saved the detection (before the notification phase)
  // (production contract: the manual deduction writes only its workflow row, never the receipt)
  const h = harness(pg, rows, { afterUpdate: (r, update) => { if (update.inventory_deduction_pending_status?.includes('insufficient_stock')) { states[1] = { kind: 'noop', active: 1 }; succeedDeduction(rows, 1); } } });
  const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  await run(cron);
  assert.deepEqual(await events(pg), [], 'stale detection: no event');
  later(rows);
  await run(cron);
  assert.deepEqual(await events(pg), []); assert.equal(rows[0][MARKER], null); assert.deepEqual(pushed, []);
});

test('race: a resolution and a recurrence in between never close the new occurrence', async () => {
  const pg = await notificationDb();
  const h = harness(pg, []);
  let first;
  const states = { 4: { kind: 'noop', active: 1 } };
  const eng = engine([], states, {
    // while the writer verifies the old occurrence: it gets resolved elsewhere and the receipt recurs
    beforePreview: async () => {
      if (!first) return;
      await pg.query(`select public.notification_resolve_v1($1, $2, 'receipt:4:stock', 'deduction_applied', null)`, [first.id, TYPE]);
      await pg.query(`select public.notification_upsert_v2($1, 'receipt:4:stock', '{"titleKo":"t","titleVi":"t"}'::jsonb, null)`, [TYPE]);
    },
  });
  const { writer } = loadCron(h.db, eng, []);
  [first] = (await pg.query(`select (public.notification_upsert_v2($1, 'receipt:4:stock', '{"titleKo":"t","titleVi":"t"}'::jsonb, null) ->> 'id')::bigint id`, [TYPE])).rows;
  const s = await writer.syncPosDeductionShortageNotifications({ shortages: [], clearedReceiptIds: [4], handledReceiptIds: [] });
  assert.equal(s.resolved, 0); assert.equal(s.alreadyResolved, 1);
  assert.deepEqual((await events(pg)).map(e => e.status), ['resolved', 'open'], 'the recurrence stays open');
});

test('concurrent runs on the same receipt: one write wins, one event, one push', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  const h = harness(pg, rows); const pushed = [];
  const { cron, writer } = loadCron(h.db, engine(rows, states), pushed);
  await Promise.all([1, 2, 3].map(() => run(cron)));
  assert.equal((await events(pg)).length, 1); assert.equal(pushed.length, 1);
  // writers that all see no open occurrence for the same unchanged hold converge on ONE new occurrence
  // (open-event unique key); the others observe it. A verified resolution means the hold ended, so a
  // hold still recorded afterwards is a recurrence (FINAL-2), never blocked by a clock margin.
  const marker = { receiptId: 1, detectedAt: rows[0][MARKER], businessDate: '2026-11-30', observedUpdatedAt: rows[0].updated_at, refNo: 'R-1', items: [] };
  await pg.query(`update notification_private.notifications set status = 'resolved', resolved_at = now(), resolution_reason = 'deduction_applied'`);
  const results = await Promise.all(Array.from({ length: 6 }, () => writer.syncPosDeductionShortageNotifications({ shortages: [marker], clearedReceiptIds: [], handledReceiptIds: [1], sweep: false })));
  assert.equal(results.reduce((n, r) => n + r.created, 0), 1);
  assert.deepEqual((await events(pg)).map(e => e.status), ['resolved', 'open']);
  assert.equal(pushed.length, 2);
});

test('not a shortage: reprocess gate, recipe hold never notify; execute-time shortage does; a different hold is stale', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1), receipt(2), receipt(3), receipt(4)];
  const states = { 1: { kind: 'gate' }, 2: { kind: 'recipe' }, 3: { kind: 'reversal_shortage', op: 'reprocess_modified' }, 4: { kind: 'shortage' } };
  // receipt 4 is edited into a recipe hold right after the cron saved its shortage detection
  const h = harness(pg, rows, { afterUpdate: (r) => { if (r.id === 4) { states[4] = { kind: 'recipe' }; writeLater(r); } } });
  const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  await run(cron);
  assert.equal(rows[2].inventory_deduction_pending_status, 'needs_check:insufficient_stock_after_reversal');
  assert.ok(rows[2][MARKER]); assert.equal(rows[0][MARKER], null); assert.equal(rows[1][MARKER], null);
  const all = await events(pg);
  assert.deepEqual(all.map(e => e.dedupe_key), ['receipt:3:stock']);
  assert.match(all[0].body_ko, /재고 부족으로 차감하지 못했습니다\./);
  assert.deepEqual(pushed.length, 1);
});

test('time budget and caps: a mass shortage and a slow DB are bounded; nothing is lost on later runs', async () => {
  const pg = await notificationDb();
  const N = 45;
  const rows = Array.from({ length: N }, (_, i) => receipt(i + 1));
  const states = Object.fromEntries(rows.map(r => [r.id, { kind: 'shortage' }]));
  const h = harness(pg, rows, { rpcDelay: fn => fn === 'notification_upsert_v2' ? 40 : 0 });
  const pushed = [];
  const { cron, writer } = loadCron(h.db, engine(rows, states), pushed);
  const saved = { ...writer.SHORTAGE_SYNC_LIMITS };
  try {
    writer.SHORTAGE_SYNC_LIMITS.budgetMs = 600;
    writer.SHORTAGE_SYNC_LIMITS.minCallMs = 50;
    const counts = [];
    for (let i = 0; i < 10 && (await events(pg)).length < N; i++) {
      const t0 = performance.now();
      const r = await run(cron);
      assert.equal(r.status, 200); assert.equal(r.body.failedCount, 0);
      counts.push([(await events(pg)).length, Math.round(performance.now() - t0)]);
      later(rows);
    }
    assert.ok(counts[0][0] <= writer.SHORTAGE_SYNC_LIMITS.maxCreates, `capped per run: ${JSON.stringify(counts)}`);
    assert.ok(counts.every(([, ms]) => ms < 600 + 1000), `bounded run time: ${JSON.stringify(counts)}`);
    const all = await events(pg);
    assert.equal(all.length, N, 'every receipt eventually notified exactly once');
    assert.equal(new Set(all.map(e => e.dedupe_key)).size, N);
    assert.equal(pushed.length, N);
    console.log(`[02A_FINAL_BUDGET] receipts=${N} runs=${counts.length} eventsAfterEachRun=${counts.map(c => c[0]).join('/')} runMs=${counts.map(c => c[1]).join('/')}`);

    // a hanging state read is cut at the budget; deductions are unaffected
    const slow = harness(pg, [receipt(99)], { rpcDelay: fn => fn === 'notification_occurrence_state_v2' ? 10_000 : 0 });
    const slowStates = { 99: { kind: 'shortage' } };
    const { cron: slowCron, writer: slowWriter } = loadCron(slow.db, engine([], slowStates), []);
    Object.assign(slowWriter.SHORTAGE_SYNC_LIMITS, { budgetMs: 600, minCallMs: 50 });
    const t0 = performance.now();
    const r = await slowCron.runSalesDeductionCron({ businessDate: '2026-11-30', actor: ACTOR });
    assert.equal(r.status, 200);
    assert.ok(performance.now() - t0 < 600 + 1500, 'state read aborted at the budget');
  } finally {
    Object.assign(writer.SHORTAGE_SYNC_LIMITS, saved);
  }
});

test('notification failures never change the deduction: same results and the same receipt writes', async () => {
  const scenario = () => ({ rows: [receipt(1), receipt(2), receipt(3, { inventory_deduction_pending_status: SHORT_STATUS })],
    states: { 1: { kind: 'shortage' }, 2: { kind: 'ready' }, 3: { kind: 'ready' } } });
  const runWith = async (rpcFailure, stub) => {
    const pg = await notificationDb();
    const { rows, states } = scenario();
    const h = harness(pg, rows, { rpcFailure });
    const { cron } = loadCron(h.db, engine(rows, states), [], stub);
    const result = await run(cron);
    const strip = ({ inventory_deduction_last_checked_at, [MARKER]: _m, updated_at, ...rest }) => rest;
    return { body: result.body, status: result.status, writes: h.writes.map(strip), rows: rows.map(strip) };
  };
  const reference = await runWith(null, { isShortagePendingStatus: () => false, syncPosDeductionShortageNotifications: async () => ({ rpcCalls: 0 }) });
  for (const failure of [() => 'throw', () => ({ code: '57014', message: 'canceling statement due to statement timeout' }), () => ({ code: '42883' })]) {
    assert.deepEqual(await runWith(failure), reference);
  }
  assert.deepEqual(await runWith(null, { isShortagePendingStatus: () => false, syncPosDeductionShortageNotifications: async () => { throw new Error('boom'); } }), reference);
});

test('before the recovery migration: the cron falls back to the old columns once and creates nothing', async () => {
  const pg = await notificationDb({ recovery: false });
  const rows = [receipt(1), receipt(2)];
  const states = { 1: { kind: 'shortage' }, 2: { kind: 'ready' } };
  const h = harness(pg, rows, { markerColumn: false }); const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  const r1 = await run(cron);
  assert.equal(r1.status, 200); assert.deepEqual(r1.body.appliedReceiptIds, [2]);
  assert.ok(h.writes.every(w => !(MARKER in w)), 'no marker write');
  later(rows);
  await run(cron);
  assert.equal(h.calls.failedSelect, 1, 'the missing column is detected once, then the old column list is used');
  assert.deepEqual(await events(pg), []); assert.deepEqual(pushed, []);
  assert.ok(h.calls.rpc.every(f => f === 'notification_occurrence_state_v2'), 'only the (missing) state read');
});

test('schema cache lag: the marker column reads but cannot be written -> finalize retries without it once', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  const h = harness(pg, rows);
  let rejected = 0;
  const db = { ...h.db, from(table) {
    const q = h.db.from(table); const update = q.update;
    q.update = (v) => { if ('inventory_deduction_shortage_detected_at' in v && rejected === 0) { rejected += 1; return { eq() { return this; }, select() { return Promise.resolve({ data: null, error: { code: 'PGRST204', message: `Could not find the '${MARKER}' column of 'pos_sales_receipts' in the schema cache` } }); } }; } return update(v); };
    return q;
  } };
  const { cron } = loadCron(db, engine(rows, states), []);
  const r = await run(cron);
  assert.equal(r.body.failedCount, 0);
  assert.equal(rejected, 1);
  assert.ok(rows[0].inventory_deduction_pending_status.startsWith('needs_check:insufficient_stock'), 'deduction state still written');
  assert.equal(rows[0][MARKER], null);
});

test('load: per run one state read; normal receipts add no per-receipt notification call', async () => {
  const pg = await notificationDb();
  const N = 40;
  const rows = Array.from({ length: N }, (_, i) => receipt(i + 1));
  const states = Object.fromEntries(rows.map(r => [r.id, { kind: 'ready' }]));
  const h = harness(pg, rows); const pushed = [];
  const eng = engine(rows, states);
  const { cron } = loadCron(h.db, eng, pushed);
  const started = performance.now();
  const r = await run(cron);
  const elapsed = performance.now() - started;
  assert.equal(r.body.appliedCount, N);
  assert.deepEqual({ select: h.calls.select, update: h.calls.update }, { select: 1, update: 1 + N }, 'receipt queue calls are the existing ones');
  assert.deepEqual(h.calls.rpc, ['notification_occurrence_state_v2'], 'one read-only state call for the whole run');
  assert.equal(eng.previewCalls, N, 'no verification read when no event is open or due');
  const empty = await run(cron);
  assert.equal(empty.body.candidateCount, 0);
  assert.deepEqual(h.calls.rpc, ['notification_occurrence_state_v2', 'notification_occurrence_state_v2']);
  console.log(`[02A_FINAL_LOAD] receipts=${N} receiptQueueCalls=${2 + N} notificationRpcPerRun=1 extraPreviewReads=0 elapsedMs=${elapsed.toFixed(1)}`);
});

test('preview helpers: shortage only from the raw insufficient_stock status without a receipt gate; per-item amounts', () => {
  const preview = load('lib/sales/inventory-deduction-unified-preview.ts', {
    'server-only': {}, '@/lib/supabase/server': {}, '@/lib/sales/inventory-deduction-preview': {},
    '@/lib/sales/custom-inventory-baseline': {},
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
});

test('writer text and link: bounded KO/VI body, no unconditional retry promise, link opens the receipt on its business date', () => {
  const h = harness(null, []);
  const { writer } = loadCron(h.db, engine([], {}), []);
  assert.equal(writer.isShortagePendingStatus(SHORT_STATUS), true);
  assert.equal(writer.isShortagePendingStatus('needs_check:insufficient_stock_after_reversal'), true);
  for (const s of [null, undefined, '', 'needs_check:pos_reprocess_migration_required', 'needs_check:incomplete_recipe', 'applied', 'stock_check_boundary_requires_review']) {
    assert.equal(writer.isShortagePendingStatus(s), false, String(s));
  }
  const items = Array.from({ length: 6 }, (_, i) => ({ inventoryItemId: i + 1, inventoryItemName: 'X'.repeat(200) + '\n<b>', inventoryUnit: 'ml', posItemNames: ['P'.repeat(80), 'Q', 'R'], requiredQuantity: 1 / 3, currentQuantity: 0, shortageQuantity: 1 / 3 }));
  const n = writer.buildShortageNotification({ receiptId: 12, businessDate: 'bad-date', refNo: null, items });
  assert.ok(n.bodyKo.length <= 500 && n.bodyVi.length <= 500);
  assert.match(n.bodyKo, /영업일 - · 영수증 #12/); assert.match(n.bodyKo, /외 3개 품목/); assert.match(n.bodyVi, /và 3 mặt hàng khác/);
  assert.match(n.bodyKo, /0\.333 ml/); assert.doesNotMatch(n.bodyKo, /\n<b>/);
  assert.equal(n.href, '/admin/sales/receipts?receiptId=12');
  const short = writer.buildShortageNotification({ receiptId: 5, businessDate: '2026-12-01', refNo: 'R5', items: [] });
  assert.match(short.bodyKo, /재고를 확인하고 입고 또는 재고차감 확인 화면에서 처리해 주세요\.$/);
  assert.doesNotMatch(short.bodyKo + short.bodyVi, /자동으로 다시|tự trừ lại/);
  // the receipts screen reads both parameters: businessDate selects the day, receiptId opens that receipt
  const page = readFileSync('app/(protected)/admin/sales/receipts/page.tsx', 'utf8');
  assert.match(page, /const initialBusinessDate = searchParams\.get\("businessDate"\) \|\| "";/);
  assert.match(page, /const focusReceiptIdRef = useRef\(Number\(searchParams\.get\("receiptId"\)\) \|\| 0\);/);
  assert.match(page, /void handleToggleReceipt\(focusId\);/);
  // lock-screen push text stays generic (built from the type code only; 09-A-3 wording)
  const messages = load('lib/notifications/push/messages.ts', {});
  const lock = messages.buildPushPayload({ notificationId: 5, typeCode: n.typeCode, lang: 'ko' });
  assert.deepEqual([lock.title, lock.body], ['POS 재고 미차감', '재고 차감이 보류된 POS 판매를 확인해 주세요.']);
});

// ---------------------------------------------------------------------------------------------
// 02-A-FINAL-2: exact recurrence, freshness of the recorded hold, verification load
// ---------------------------------------------------------------------------------------------

test('FINAL-2 recurrence: a real recurrence right after the resolution notifies again (no 2-minute block)', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  const h = harness(pg, rows); const pushed = [];
  const eng = engine(rows, states);
  const { cron } = loadCron(h.db, eng, pushed);
  await run(cron);                                   // E1
  states[1] = { kind: 'ready' }; later(rows);
  await run(cron);                                   // applied -> terminal write -> E1 resolved (no preview)
  assert.equal(rows[0][MARKER], null);
  // the POS edits the receipt seconds later: reprocess needs more stock than there is
  states[1] = { kind: 'shortage', more: 2 };
  Object.assign(rows[0], { inventory_deduction_auto_eligible_at: new Date().toISOString(), inventory_deduction_last_checked_at: null });
  await run(cron);                                   // new hold, new marker, seconds after the resolution
  const all = await events(pg);
  assert.deepEqual(all.map(e => [e.status, e.resolution_reason]), [['resolved', 'deduction_applied'], ['open', null]]);
  assert.match(all[1].body_ko, /필요 8 can/);
  assert.equal(pushed.length, 2);
  // repeat observations of the recurrence: still one open occurrence, no extra push
  later(rows); await run(cron);
  assert.equal((await events(pg)).length, 2); assert.equal(pushed.length, 2);
});

test('FINAL-2 recurrence with the SAME marker: manual apply resolved it, then a reprocess shortage -> notified once', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  const h = harness(pg, rows); const pushed = [];
  const eng = engine(rows, states);
  const { cron, writer } = loadCron(h.db, eng, pushed);
  await run(cron);
  const marker = rows[0][MARKER];
  // manual apply (RPC writes the receipt) + after() resolves E1 on verified no-op
  await eng.execute({ items: [{ receiptId: 1 }] }); // RPC: applied workflow row only, receipt row untouched
  assert.equal((await writer.syncPosDeductionShortageNotifications({ shortages: [], clearedReceiptIds: [1], handledReceiptIds: [], sweep: false })).resolved, 1);
  // the receipt is edited before the cron looked again: execute-time shortage, previous status still a shortage
  states[1] = { kind: 'reversal_shortage', op: 'reprocess_modified' }; later(rows);
  await run(cron);
  assert.equal(Date.parse(rows[0][MARKER]), Date.parse(marker), 'the cron never saw the hold end: marker kept');
  assert.deepEqual((await events(pg)).map(e => e.status), ['resolved', 'open'], 'verified resolution, then a recurrence');
  later(rows); await run(cron);
  assert.equal((await events(pg)).length, 2); assert.equal(pushed.length, 2);
});

test('FINAL-2 policy: OFF at any point since the detection -> the lost create is never sent later', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  let fail = true;
  const h = harness(pg, rows, { rpcFailure: fn => fn === 'notification_upsert_v2' && fail ? 'throw' : null }); const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  await run(cron);                                   // detected while ON, both creates lost
  assert.deepEqual(await events(pg), []);
  rows[0][MARKER] = ago(30);                         // detected 30 min ago
  // the Owner switched it OFF 20 min ago and back ON 10 min ago (append-only audit history)
  for (const [before, after, minutes] of [[true, false, 20], [false, true, 10]]) {
    await pg.query(`insert into notification_private.policy_audit (type_code, revision, before_policy, after_policy, actor_user_id, changed_at)
      values ($1, 2, jsonb_build_object('enabled', $2::boolean), jsonb_build_object('enabled', $3::boolean), 1, $4::timestamptz)`, [TYPE, before, after, ago(minutes)]);
  }
  fail = false;
  for (let i = 0; i < 2; i++) { later(rows); await run(cron); }
  assert.deepEqual(await events(pg), [], 'the hold existed while OFF: no retroactive send');
  // a new hold after the policy is back ON notifies normally
  states[1] = { kind: 'ready' }; later(rows); await run(cron);
  assert.equal(rows[0][MARKER], null, 'the old hold ended');
  states[1] = { kind: 'shortage' };
  Object.assign(rows[0], { inventory_deduction_auto_eligible_at: new Date().toISOString(), inventory_deduction_last_checked_at: null });
  await run(cron);
  assert.equal((await events(pg)).length, 1); assert.equal(pushed.length, 1);
});

test('FINAL-2 freshness: execute-time shortage is trusted only while the receipt row is unchanged', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1), receipt(2), receipt(3)];
  const states = { 1: { kind: 'reversal_shortage', op: 'reprocess_modified' }, 2: { kind: 'reversal_shortage', op: 'reprocess_modified' }, 3: { kind: 'shortage' } };
  // 2: restocked + applied manually right after the cron recorded the hold; 3: re-finalized/edited
  const h = harness(pg, rows, { afterUpdate: (r) => {
    if (r.id === 2) { states[2] = { kind: 'noop', active: 1 }; succeedDeduction(rows, 2); }   // manual deduction (no receipt write)
    if (r.id === 3) writeLater(r, { inventory_deduction_pending_status: 'needs_check:incomplete_recipe' }); // POS edit (receipt write)
  } });
  const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  const before = h.calls.select;
  await run(cron);
  assert.deepEqual((await events(pg)).map(e => e.dedupe_key), ['receipt:1:stock'], 'only the unchanged hold');
  assert.equal(h.calls.select - before, 1 + 2, 'candidate read + ONE freshness read + ONE post-create read');
  assert.ok(rows[1][MARKER] && rows[2][MARKER], 'markers kept: a later run re-decides from the receipt itself');
});

test('FINAL-2 race: a manual deduction between the freshness read and the create -> the new occurrence is re-verified and resolved', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  let raced = false;
  const h = harness(pg, rows, { beforeRpc: async fn => {
    if (fn !== 'notification_upsert_v2' || raced) return;
    raced = true;
    // manual apply lands now; its after() runs before the event exists and finds nothing to resolve
    states[1] = { kind: 'noop', active: 1 }; succeedDeduction(rows, 1);   // receipt row untouched (RPC contract)
    const s = await writer.syncPosDeductionShortageNotifications({ shortages: [], clearedReceiptIds: [1], handledReceiptIds: [], sweep: false });
    assert.equal(s.resolved, 0);
  } });
  const pushed = [];
  const eng = engine(rows, states);
  const { cron, writer } = loadCron(h.db, eng, pushed);
  const previews = eng.previewCalls;
  await run(cron);
  const [e] = await events(pg);
  assert.deepEqual([e.status, e.resolution_reason], ['resolved', 'deduction_applied'], 'closed in the same run');
  assert.equal(eng.previewCalls - previews, 1 + 1, 'loop preview + ONE verification read for the raced occurrence');
});

test('FINAL-2 freshness read failure: nothing is created, the marker keeps it for the next run', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  const h = harness(pg, rows, { rowReadFailure: true }); const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  await run(cron);
  assert.deepEqual(await events(pg), []);
  const ok = harness(pg, rows);
  const { cron: cron2 } = loadCron(ok.db, engine(rows, states), pushed);
  later(rows); await run(cron2);
  assert.equal((await events(pg)).length, 1);
});

test('FINAL-2 load: terminal writes resolve without a verification read; verification runs only for sweep/manual/raced', async () => {
  const pg = await notificationDb();
  const N = 12;
  const rows = Array.from({ length: N }, (_, i) => receipt(i + 1));
  const states = Object.fromEntries(rows.map(r => [r.id, { kind: 'shortage' }]));
  const h = harness(pg, rows); const pushed = [];
  const eng = engine(rows, states);
  const { cron } = loadCron(h.db, eng, pushed);
  await run(cron);
  assert.equal((await events(pg)).length, N);
  for (const r of rows) states[r.id] = { kind: 'ready' };
  later(rows);
  const previews = eng.previewCalls; const rpc = h.calls.rpc.length; const selects = h.calls.select;
  const r = await run(cron);
  assert.equal(r.body.appliedCount, N);
  assert.equal(eng.previewCalls - previews, N, 'only the loop previews: no verification read for the terminal resolves');
  assert.equal(h.calls.select - selects, 1, 'only the candidate read: no receipt row read without a create');
  assert.deepEqual(h.calls.rpc.slice(rpc).reduce((m, f) => ({ ...m, [f]: (m[f] ?? 0) + 1 }), {}),
    { notification_occurrence_state_v2: 1, notification_resolve_v1: N });
  assert.ok((await events(pg)).every(e => e.status === 'resolved' && e.resolution_reason === 'deduction_applied'));
  console.log(`[02A_FINAL2_LOAD] resolvedByTerminalWrite=${N} verificationPreviews=0 rowReads=0 stateRpc=1`);
});

test('FINAL-2 terminal evidence is only used for an occurrence strictly older than that write', async () => {
  const pg = await notificationDb();
  const h = harness(pg, []);
  const eng = engine([], { 5: { kind: 'shortage' } });
  const { writer } = loadCron(h.db, eng, []);
  const [{ id }] = (await pg.query(`select (public.notification_upsert_v2($1, 'receipt:5:stock', '{"titleKo":"t","titleVi":"t"}'::jsonb, null) ->> 'id')::bigint id`, [TYPE])).rows;
  const [{ at }] = (await pg.query(`select first_observed_at::text at from notification_private.notifications where id = $1`, [id])).rows;
  // a terminal write that is not provably later (same instant) -> verified instead; still a shortage -> kept open
  const s = await writer.syncPosDeductionShortageNotifications({ shortages: [], clearedReceiptIds: [],
    terminalWrites: [{ receiptId: 5, writtenAt: new Date(Date.parse(at)).toISOString(), applied: true }], handledReceiptIds: [5], sweep: false });
  assert.deepEqual([s.resolved, s.stillPending, s.previewReads], [0, 1, 1]);
  assert.equal((await events(pg))[0].status, 'open');
});

test('FINAL-2 verification timeout aborts the preview: no further query is issued after the budget', async () => {
  // the REAL unified + raw preview modules on a scripted, slow query layer
  let issued = 0; const issuedAfterAbort = []; let aborted = false;
  let modified = false;
  const rowsFor = (table) => table === 'pos_sales_receipts' ? [{ id: 1, ref_id: 'r1', payment_status: 3, is_canceled: false, is_modified: modified, updated_at: 'x' }] : [];
  const query = (table) => {
    const q = new Proxy({}, { get: (_, prop) => prop === 'then'
      ? (res, rej) => { issued += 1; if (aborted) issuedAfterAbort.push(table); setTimeout(() => res({ data: rowsFor(table), error: null }), 60); }
      : () => q });
    return q;
  };
  const db = { from: query, rpc: () => query('rpc') };
  // real modules all the way down, except the query layer and the (separately bounded) mapping validation
  const cache = {};
  const real = (path) => cache[path] ??= load(path, new Proxy({
    'server-only': {}, 'node:crypto': crypto, crypto, '@/lib/supabase/server': { supabaseServer: db },
    '@/lib/pos/mapping-validation': { validatePosMappings: async () => { await sleep(60); return { issues: [], summary: {} }; } },
  }, { has: () => true, get: (t, k) => {
    if (k in t) return t[k];
    const specifier = String(k);
    const target = specifier.startsWith('./') || specifier.startsWith('../')
      ? posix.join(posix.dirname(path), specifier)
      : specifier.replace(/^@\//, '');
    return real(target.endsWith('.ts') ? target : `${target}.ts`);
  } }));
  const unified = real('lib/sales/inventory-deduction-unified-preview.ts');
  const controller = new AbortController();
  setTimeout(() => { aborted = true; controller.abort(); }, 90);
  await assert.rejects(unified.buildUnifiedInventoryDeductionPreview({ businessDateFrom: '1970-01-01', businessDateTo: '2999-12-31', receiptIds: [1] }, { signal: controller.signal }), /abort/i);
  await sleep(400);
  const beforeAbort = issued;
  assert.deepEqual(issuedAfterAbort, [], `no query after the abort (issued before: ${beforeAbort})`);
  // A modified receipt would normally fetch its custom inventory proof next.
  modified = true;
  aborted = false;
  const lookupController = new AbortController();
  setTimeout(() => { aborted = true; lookupController.abort(); }, 20);
  await assert.rejects(unified.buildUnifiedInventoryDeductionPreview({ businessDateFrom: '1970-01-01', businessDateTo: '2999-12-31', receiptIds: [1] }, { signal: lookupController.signal }), /abort/i);
  assert.deepEqual(issuedAfterAbort, [], 'no custom proof query after the abort');
  // without a signal the same engine runs to completion (existing callers unchanged)
  aborted = false;
  const full = await unified.buildUnifiedInventoryDeductionPreview({ businessDateFrom: '1970-01-01', businessDateTo: '2999-12-31', receiptIds: [1] });
  assert.equal(full.receipts.length, 1);
  console.log(`[02A_FINAL2_ABORT] queriesBeforeAbort=${beforeAbort} queriesAfterAbort=0 fullPreviewQueries=${issued - beforeAbort}`);
});

// ---------------------------------------------------------------------------------------------
// 02-A-FINAL-3: production deduction RPC contract (a successful manual deduction never writes
// pos_sales_receipts; it sets a pos_inventory_deduction_receipts row to 'applied')
// ---------------------------------------------------------------------------------------------

const snapshot = r => JSON.parse(JSON.stringify(r));

test('FINAL-3 contract: manual deduction success leaves updated_at / pending / marker unchanged and creates no alert', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1), receipt(2)];
  const states = { 1: { kind: 'shortage' }, 2: { kind: 'shortage' } };
  let stage = 0;
  const h = harness(pg, rows, { afterUpdate: (r, update) => {
    if (stage !== 0 || !update.inventory_deduction_pending_status?.includes('insufficient_stock')) return;
    const before = snapshot(r);
    if (r.id === 1) succeedDeduction(rows, 1);                                // fresh workflow row
    if (r.id === 2) succeedDeduction(rows, 2, { batchRow: batch2 });          // preview batch row created earlier
    states[r.id] = { kind: 'noop', active: 1 };
    assert.deepEqual(snapshot(r), before, 'the RPC does not touch the receipt row');
  } });
  const batch2 = previewBatchRow(rows, 2);  // 'ready' row older than anything the cron observes as applied
  const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  const r = await run(cron);
  assert.equal(r.body.failedCount, 0);
  assert.ok(rows.every(row => row[MARKER] && row.inventory_deduction_pending_status.includes('insufficient_stock')), 'hold + marker still recorded');
  assert.deepEqual(await events(pg), [], 'deduction succeeded after the observation: no alert for either receipt');
  assert.deepEqual(pushed, []);
  // next run: the preview sees the deduction history -> terminal, marker cleared, still no alert
  stage = 1; later(rows);
  await run(cron);
  assert.ok(rows.every(row => row[MARKER] === null && row.inventory_deduction_auto_eligible_at === null));
  assert.deepEqual(await events(pg), []);
});

test('FINAL-3 normal first shortage and execute-time shortage still alert (no deduction since the observation)', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1), receipt(2)];
  // receipt 2 was applied before (history the preview sees), then edited: reprocess fails on stock
  const old = succeedDeduction(rows, 2);
  const states = { 1: { kind: 'shortage' }, 2: { kind: 'reversal_shortage', op: 'reprocess_modified' } };
  const h = harness(pg, rows); const pushed = [];
  const { cron } = loadCron(h.db, engine(rows, states), pushed);
  await run(cron);
  assert.deepEqual((await events(pg)).map(e => [e.dedupe_key, e.status]), [['receipt:1:stock', 'open'], ['receipt:2:stock', 'open']]);
  assert.equal(workflowsOf(rows).filter(w => w.status === 'applied').length, 1, 'only the earlier deduction exists');
  assert.equal(old.status, 'applied');
  assert.equal(pushed.length, 2);
});

test('FINAL-3 a resolved detection is not re-created by a stale observation; a later real recurrence is', async () => {
  const pg = await notificationDb();
  const rows = [receipt(1)];
  const states = { 1: { kind: 'shortage' } };
  const h = harness(pg, rows); const pushed = [];
  const eng = engine(rows, states);
  const { cron, writer } = loadCron(h.db, eng, pushed);
  await run(cron);                                          // E1
  const stale = { receiptId: 1, detectedAt: rows[0][MARKER], businessDate: '2026-11-30', observedUpdatedAt: rows[0].updated_at,
    refNo: 'R-1', items: [], observedAppliedWorkflowIds: [] };
  // the administrator deducts it (RPC: workflow row only); after() resolves E1 on the verified no-op
  await eng.execute({ items: [{ receiptId: 1 }] });
  assert.equal((await writer.syncPosDeductionShortageNotifications({ shortages: [], clearedReceiptIds: [1], handledReceiptIds: [], sweep: false })).resolved, 1);
  // a cron notification phase still holding the pre-deduction observation (same marker, same updated_at)
  const s = await writer.syncPosDeductionShortageNotifications({ shortages: [stale], clearedReceiptIds: [], handledReceiptIds: [1], sweep: false });
  assert.deepEqual([s.created, s.staleDetection], [0, 1], 'the applied workflow row proves the deduction happened since');
  assert.deepEqual((await events(pg)).map(e => e.status), ['resolved']);
  // next cron run: terminal (history), marker cleared, nothing created
  later(rows); await run(cron);
  assert.equal(rows[0][MARKER], null); assert.equal((await events(pg)).length, 1);
  // a real recurrence (POS edit -> reprocess short) is a new event
  states[1] = { kind: 'reversal_shortage', op: 'reprocess_modified' };
  Object.assign(rows[0], { inventory_deduction_auto_eligible_at: new Date().toISOString(), inventory_deduction_last_checked_at: null });
  await run(cron);
  assert.deepEqual((await events(pg)).map(e => e.status), ['resolved', 'open']);
  assert.equal(pushed.length, 2);
});

test('FINAL-3 load: freshness = 2 parallel indexed reads before and after creates; none without a create; budget kept', async () => {
  const pg = await notificationDb();
  const rows = Array.from({ length: 5 }, (_, i) => receipt(i + 1));
  const states = Object.fromEntries(rows.map(r => [r.id, { kind: 'shortage' }]));
  const h = harness(pg, rows, { rpcDelay: fn => fn === 'notification_upsert_v2' ? 30 : 0 });
  const eng = engine(rows, states);
  const { cron, writer } = loadCron(h.db, eng, []);
  const saved = { ...writer.SHORTAGE_SYNC_LIMITS };
  try {
    Object.assign(writer.SHORTAGE_SYNC_LIMITS, { budgetMs: 400, minCallMs: 50 });
    const t0 = performance.now();
    await run(cron);
    const ms = performance.now() - t0;
    assert.deepEqual({ receiptReads: h.calls.select - 1, workflowReads: h.calls.workflowRead }, { receiptReads: 2, workflowReads: 2 });
    assert.equal(eng.previewCalls, 5, 'no verification preview for creates');
    assert.ok(ms < 400 + 1000, `bounded: ${ms}`);
    // repeat observations (events open): no freshness read at all
    later(rows);
    const before = { select: h.calls.select, workflow: h.calls.workflowRead };
    await run(cron);
    assert.deepEqual({ select: h.calls.select - before.select, workflow: h.calls.workflowRead - before.workflow }, { select: 1, workflow: 0 });
    console.log(`[02A_FINAL3_LOAD] creates=5 freshnessRequests=4 (2 before + 2 after, parallel pairs) verificationPreviews=0 runMs=${ms.toFixed(0)}`);
  } finally {
    Object.assign(writer.SHORTAGE_SYNC_LIMITS, saved);
  }
});

// ---------------------------------------------------------------------------------------------
// 04A-FINAL: a create delayed past a store-wide / INV push OFF period queues no push.
// ---------------------------------------------------------------------------------------------
const deliveriesOf = pg => pg.query('select d.notification_id::int n, d.status from notification_private.push_deliveries d order by d.id').then(r => r.rows);
const toggleScope = async (pg, code) => {
  for (const on of [false, true]) {
    const [{ revision }] = (await pg.query('select revision from notification_private.push_scopes where code=$1', [code])).rows;
    const [{ r }] = (await pg.query('select public.notification_push_scope_update_v1($1, $2, $3, $4) r', [U.owner, code, revision, on])).rows;
    assert.equal(r.status, 'ok');
  }
};
const occurred = pg => pg.query('select occurred_at, first_observed_at from notification_private.notifications order by id').then(r => r.rows);

for (const code of ['ALL', 'INV']) {
  test(`04A-FINAL ${code} push OFF -> ON after the detection, create recovered later: in-app event, no push row`, async () => {
    const pg = await notificationDb();
    const rows = [receipt(1)];
    const states = { 1: { kind: 'shortage' } };
    let failCreates = true;
    const h = harness(pg, rows, { rpcFailure: fn => fn === 'notification_upsert_v2' && failCreates ? 'throw' : null });
    const pushed = [];
    const { cron } = loadCron(h.db, engine(rows, states), pushed);
    await run(cron);
    assert.deepEqual(await events(pg), []);
    const marker = rows[0][MARKER];
    assert.ok(marker, 'first detection persisted');
    await toggleScope(pg, code); // push OFF period after the detection, ON again before the recovery
    failCreates = false; later(rows);
    await run(cron);
    const [e] = await events(pg);
    assert.equal(e.status, 'open', 'the business event is created (business policy enabled throughout)');
    assert.equal(e.recipient_count, 4, 'in-app recipients as before');
    assert.deepEqual(await deliveriesOf(pg), [], 'no push for a fact from before the OFF period');
    const [o] = await occurred(pg);
    assert.equal(o.occurred_at.toISOString(), new Date(marker).toISOString(), 'occurred_at = the persisted marker');
    assert.ok(o.first_observed_at > o.occurred_at, 'first_observed_at keeps its meaning (creation)');
    // Re-observations never queue later; a real recurrence after resolution is a new fact.
    later(rows); await run(cron);
    assert.deepEqual(await deliveriesOf(pg), []);
  });
}

test('04A-FINAL control: recovered create with no switch change since the detection is pushed; fresh detection is pushed', async () => {
  const pg = await notificationDb();
  // A switch change long before the detection does not matter (backdated history rows).
  await pg.query(`insert into notification_private.push_scope_audit (scope_code, revision, before_state, after_state, actor_user_id, changed_at)
    values ('INV', 2, '{"pushEnabled":true}', '{"pushEnabled":false}', 1, now() - interval '2 hours'),
           ('INV', 3, '{"pushEnabled":false}', '{"pushEnabled":true}', 1, now() - interval '1 hour')`);
  const rows = [receipt(1), receipt(2)];
  const states = { 1: { kind: 'shortage' }, 2: { kind: 'ok' } };
  let failCreates = true;
  const h = harness(pg, rows, { rpcFailure: fn => fn === 'notification_upsert_v2' && failCreates ? 'throw' : null });
  const { cron } = loadCron(h.db, engine(rows, states), []);
  await run(cron);
  failCreates = false; later(rows);
  await run(cron);
  assert.equal((await deliveriesOf(pg)).length, 1, 'recovered create, push stayed ON: pushed');
  // receipt 2 runs into a shortage now: real-time first detection, pushed once.
  states[2] = { kind: 'shortage' }; rows[1].inventory_deduction_auto_eligible_at = new Date().toISOString(); later(rows);
  await run(cron);
  const ds = await deliveriesOf(pg);
  assert.equal(ds.length, 2, JSON.stringify(ds));
  assert.equal(new Set(ds.map(d => d.n)).size, 2, 'one row per event and device');
});


test('same POS process recovers with the stored marker when v2 becomes available', async () => {
  const pg = await notificationDb({ withV2: false });
  try {
    const rows = [receipt(1)];
    const h = harness(pg, rows);
    const pushed = [];
    const { cron } = loadCron(h.db, engine(rows, { 1: { kind: 'shortage' } }), pushed);
    assert.equal((await run(cron)).status, 200);
    assert.ok(rows[0][MARKER]);
    const marker = rows[0][MARKER];
    assert.deepEqual(await events(pg), []);
    assert.deepEqual(pushed, []);
    assert.deepEqual(h.calls.rpc.filter(f => f.startsWith('notification_upsert')), ['notification_upsert_v2']);

    // Install 04A on the same fixture, leaving v1 installed as it is during app rollout.
    await pg.exec(readFileSync(SCOPE_MIGRATION_FILE, 'utf8'));
    await installInventoryTargets(pg);
    await pg.query(`insert into notification_private.push_subscriptions (user_id, session_iat, device_hash, device_generation, endpoint, p256dh, auth, expires_at)
      values (1, 1790000000, repeat('D', 43), 1, 'https://fcm.googleapis.com/fcm/send/owner-1', 'B' || repeat('A', 86), repeat('C', 22), now() + interval '20 days')`);
    await toggleScope(pg, 'INV');
    later(rows);
    const before = h.calls.rpc.length;
    await run(cron);
    assert.deepEqual(h.calls.rpc.slice(before).filter(f => f.startsWith('notification_upsert')), ['notification_upsert_v2']);
    const [e] = await events(pg);
    assert.deepEqual([e.status, e.recipient_count], ['open', 4]);
    assert.equal((await occurred(pg))[0].occurred_at.toISOString(), marker);
    assert.deepEqual(await deliveriesOf(pg), []);
  } finally { await pg.close(); }
});
