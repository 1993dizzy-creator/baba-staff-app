// BABA-TABLE-FINAL: server read path of /api/tables with a stubbed DB client. A timed-out context
// read is never repeated by the manual context or the snapshot fallback; other failures keep the
// existing fallback; every failed stage logs one fixed line. Same transpile/stub loader pattern as
// tests/employee-level-history-api.test.mjs. Synthetic values only (no credentials or real data).
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { runInThisContext } from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
const external = createRequire(import.meta.url);
const day = '2026-11-25', scope = 'a'.repeat(64) + ':branch-fixture';

function fixture(answers) {
  const calls = [], requested = [], logs = [], cache = new Map();
  const builder = name => ({ abortSignal: async signal => { assert.ok(signal instanceof AbortSignal); calls.push(name);
    const answer = answers[name]; if (!answer) throw Error('unexpected rpc ' + name); return answer; } });
  // A database with the v2 contexts: same answers plus the paid bills' totals.
  const totals = result => result.data?.enabled ? { ...result, data: { ...result.data, billTotals: result.data.billTotals ?? {} } } : result;
  const db = { rpc: asked => { requested.push(asked); const name = asked.replace(/_context_v2$/, '_context_v1'), query = builder(name);
    return name === asked ? query : { abortSignal: async signal => totals(await query.abortSignal(signal)) }; } };
  const stubs = new Map([
    ['@/lib/supabase/server', { supabaseServer: db }],
    ['@/lib/store-settings/business-time-adapter', { loadBusinessTimeAdapter: async () => ({ databaseBusinessDate: day,
      snapshot: load('lib/store-settings/business-time-adapter-core.ts').createFallbackBusinessTimeSnapshot(day) }) }],
    ['@/lib/pos/cukcuk/open-orders-scope', { openOrdersScope: () => scope, openOrdersBranchId: () => 'branch-fixture' }],
    ['./daily-sales-summary', { fetchAllExactPages: async () => { calls.push('receipts'); return answers.receipts ?? { data: [], error: null }; } }],
  ]);
  function load(file) {
    const path = resolve(file);
    if (cache.has(path)) return cache.get(path).exports;
    const loaded = { exports: {} }; cache.set(path, loaded);
    const code = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const localRequire = name => {
      if (stubs.has(name)) return stubs.get(name);
      if (name === 'server-only') return {};
      if (name.startsWith('.') || name.startsWith('@/')) {
        let child = name.startsWith('@/') ? resolve(name.slice(2)) : resolve(dirname(path), name);
        if (!existsSync(child)) child += '.ts';
        return load(child);
      }
      return external(name);
    };
    runInThisContext(`(function(require,module,exports){${code}\n})`, { filename: path })(localRequire, loaded, loaded.exports);
    return loaded.exports;
  }
  const original = console.error;
  const run = async () => {
    console.error = (...args) => logs.push(args);
    try { return await load('lib/sales/table-overview-server.ts').readTableOverview(new Date(`${day}T13:30:00Z`)); }
    finally { console.error = original; }
  };
  return { calls, requested, logs, run };
}
const flags = { POS_OPEN_ORDERS_READ_ENABLED: 'true', BABA_TABLE_CLEANING_ENABLED: 'true', BABA_TABLE_AUTO_NORMAL_ENABLED: 'true',
  BABA_TABLE_AUTO_NORMAL_ACTIVATION: '00000000-0000-4000-8000-000000000abc' };
async function withFlags(fn, change = {}) {
  const previous = Object.fromEntries(Object.keys(flags).map(k => [k, process.env[k]]));
  Object.assign(process.env, flags, change);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
const entries = logs => logs.map(([tag, body]) => [tag, JSON.parse(body).stage, JSON.parse(body).code]);
const snapshot = { data: { sync: { businessDate: day, lastSuccessAt: `${day}T13:27:20Z`, lastAttemptAt: `${day}T13:27:20Z`, lastErrorCode: null }, orders: [] }, error: null };

test('auto context statement timeout: no manual-context retry and no snapshot fallback; read_failed board; one log line', () => withFlags(async () => {
  const f = fixture({ tables_auto_context_v1: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } } });
  const overview = await f.run();
  assert.deepEqual(f.calls, ['tables_auto_context_v1']);
  assert.equal(overview.collection.health, 'read_failed');
  assert.ok(overview.tables.every(t => t.state === 'unknown'));
  assert.deepEqual(entries(f.logs), [['[TABLES_READ_FAILED]', 'auto_context', '57014']]);
  assert.doesNotMatch(JSON.stringify(f.logs), /canceling|statement/);
}));

test('auto context missing/disabled (not a timeout): the existing manual-context fallback, then the snapshot fallback', () => withFlags(async () => {
  const f = fixture({ tables_auto_context_v1: { data: null, error: { code: '42883', message: 'function does not exist' } },
    tables_cleaning_context_v1: { data: null, error: { code: 'PGRST003', message: 'Timed out acquiring connection from connection pool.' } },
    pos_open_orders_read: snapshot });
  const overview = await f.run();
  // Manual context timed out (pool): the snapshot fallback is not started either.
  assert.deepEqual(f.calls, ['tables_auto_context_v1', 'tables_cleaning_context_v1']);
  assert.equal(overview.collection.health, 'read_failed');
  assert.deepEqual(entries(f.logs).map(e => e.slice(1)), [['auto_context', '42883'], ['cleaning_context', 'PGRST003']]);
}));

test('a non-timeout context failure keeps the original snapshot fallback; snapshot and receipt failures name their stage', () => withFlags(async () => {
  let f = fixture({ tables_auto_context_v1: { data: null, error: { code: '42883' } }, tables_cleaning_context_v1: { data: null, error: { code: '42501' } },
    pos_open_orders_read: snapshot });
  let overview = await f.run();
  assert.deepEqual(f.calls, ['tables_auto_context_v1', 'tables_cleaning_context_v1', 'pos_open_orders_read', 'receipts']);
  assert.notEqual(overview.collection.health, 'read_failed');
  f = fixture({ tables_auto_context_v1: { data: null, error: { code: '42883' } }, tables_cleaning_context_v1: { data: null, error: { code: '42501' } },
    pos_open_orders_read: { data: null, error: { code: '57014' } } });
  overview = await f.run();
  assert.equal(overview.collection.health, 'read_failed');
  assert.deepEqual(entries(f.logs).map(e => e[1]), ['auto_context', 'cleaning_context', 'snapshot']);
  f = fixture({ tables_auto_context_v1: { data: null, error: { code: '42883' } }, tables_cleaning_context_v1: { data: null, error: { code: '42501' } },
    pos_open_orders_read: snapshot, receipts: { data: null, error: { code: '57014', message: 'x' } } });
  overview = await f.run();
  assert.equal(overview.collection.health, 'read_failed');
  assert.deepEqual(entries(f.logs).at(-1).slice(1), ['receipts', '57014']);
}));

// BABA-TABLE-ACCURACY-01-FIX-01: a Status 3 order worth more than its paid bill, on every read path of the board.
const orderAt = (total, extra = {}) => ({ orderId: 'rest', orderNo: '1', status: 3, statusClass: 'unknown', orderDate: `${day}T12:00:00Z`, businessDate: day, tableName: 'BAR4', totalAmount: total,
  providerObservedAt: `${day}T13:27:20Z`, lines: [{ detailId: 'a', parentDetailId: null, additionId: null, itemId: 'a', itemName: 'A', unitName: null, quantity: total / 50000, price: 50000, amount: total,
    lineStatus: 1, isOption: false, isOrphanOption: false, isCanceled: false }], ...extra });
const billAt = { id: 7, payment_status: 3, is_canceled: false, order_id: 'rest', business_date: day, table_name: 'BAR4', ref_date: `${day}T13:20:00Z`, final_amount: 110000, ref_no: '7', status_changed_at: null };
const totals = { item_total: '100000', discount: '0', promotion: '0', promotion_items: '0' };
const board = total => ({ data: { ...snapshot.data, orders: [orderAt(total)] }, error: null });
const contextAt = (total, billTotals) => ({ data: { enabled: true, manualEnabled: true, serverNow: `${day}T13:30:00Z`, snapshot: board(total).data, receipts: [{ ...billAt, version: 'v' }], keys: {}, cleanedTableIds: [],
  observations: {}, reviewTableIds: [], ...(billTotals ? { billTotals } : {}) }, error: null });
const given = { 7: { itemTotal: '100000', discounts: ['0', '0', '0'] } };
const bar4 = view => { const t = view.tables.find(x => x.name === 'BAR4'); return [t.state, t.orders[0]?.bill?.reason]; };

test('remainder: blocked with the bill read failing, by the context, by its fallback and with both switches off', async () => {
  const off = { BABA_TABLE_CLEANING_ENABLED: 'false', BABA_TABLE_AUTO_NORMAL_ENABLED: 'false' }, auto = { BABA_TABLE_CLEANING_ENABLED: 'false' }, manual = { BABA_TABLE_AUTO_NORMAL_ENABLED: 'false' };
  const failed = { data: null, error: { code: '42501' } }, context = { tables_auto_context_v1: contextAt(150000, given), tables_cleaning_context_v1: contextAt(150000, given) };
  const direct = { pos_open_orders_read: board(150000), receipts: { data: [{ ...billAt, ...totals }], error: null } };
  // Every fixture() is a new server instance: nothing is remembered between these reads.
  for (const [name, change, answers, calls] of [
    ['auto and manual', {}, { ...context, tables_bill_evidence_v3: { data: null, error: { code: '57014' } } }, ['tables_auto_context_v1', 'tables_bill_evidence_v3']],
    ['auto only', auto, { ...context, tables_bill_evidence_v3: { data: [], error: null } }, ['tables_auto_context_v1', 'tables_bill_evidence_v3']],
    ['manual only', manual, { ...context, tables_bill_evidence_v3: { data: null, error: { code: 'PGRST202' } } }, ['tables_cleaning_context_v1', 'tables_bill_evidence_v3']],
    ['both contexts failed', {}, { tables_auto_context_v1: failed, tables_cleaning_context_v1: failed, ...direct }, ['tables_auto_context_v1', 'tables_cleaning_context_v1', 'pos_open_orders_read', 'receipts']],
    ['both off', off, direct, ['pos_open_orders_read', 'receipts']],
  ]) await withFlags(async () => { const f = fixture(answers); assert.deepEqual(bar4(await f.run()), ['unknown', 'paid_unverified'], name); assert.deepEqual(f.calls, calls, name); }, change);
});

test('remainder: an equal order last seen before the bill costs no extra read, after it one; totals that are missing for a paid bill are a failed read', async () => {
  const equal = contextAt(100000, given); equal.data.keys = { x: {} };
  await withFlags(async () => { const f = fixture({ tables_cleaning_context_v1: equal }), view = await f.run();
    assert.deepEqual([bar4(view), f.calls], [['unknown', 'paid_unverified'], ['tables_cleaning_context_v1', 'tables_bill_evidence_v3']]); }, { BABA_TABLE_AUTO_NORMAL_ENABLED: 'false' });
  const early = structuredClone(equal); early.data.snapshot.orders[0].providerObservedAt = `${day}T13:19:00Z`;
  await withFlags(async () => { const f = fixture({ tables_cleaning_context_v1: early }), view = await f.run();
    assert.deepEqual([bar4(view), f.calls], [['paid', undefined], ['tables_cleaning_context_v1']]); }, { BABA_TABLE_AUTO_NORMAL_ENABLED: 'false' });
  for (const broken of [{}, { 7: null }, { 7: {} }, { 7: { itemTotal: '100000' } }, { 7: { discounts: ['0', '0', '0'] } }, { 7: { itemTotal: '100000', discounts: ['0', '0'] } }, { 7: given[7], 8: given[7] }, { 8: given[7] }, []]) await withFlags(async () => {
    // Not accepted as "no remainder": the board is rebuilt from the separate reads, which see it.
    const f = fixture({ tables_cleaning_context_v1: contextAt(150000, broken), pos_open_orders_read: board(150000), receipts: { data: [{ ...billAt, ...totals }], error: null } });
    assert.deepEqual(bar4(await f.run()), ['unknown', 'paid_unverified']);
    assert.equal(entries(f.logs)[0][1], 'cleaning_context'); assert.match(entries(f.logs)[0][2], /^(CONTEXT_INVALID|BILL_TOTALS_INVALID|ERROR|Error)$/);
  }, { BABA_TABLE_AUTO_NORMAL_ENABLED: 'false' });
});

test('FIX-02: functions missing: v1 is never asked; the separate reads only display, and incomplete ones certify nothing', async () => {
  const missing = { data: null, error: { code: 'PGRST202' } }, absent = { tables_auto_context_v1: missing, tables_cleaning_context_v1: missing };
  const path = ['tables_auto_context_v2', 'tables_cleaning_context_v2', 'pos_open_orders_read'];
  const read = async (total, row) => { const f = fixture({ ...absent, pos_open_orders_read: board(total), receipts: { data: [row], error: null } }), view = await f.run();
    assert.deepEqual(f.requested, path); return view; };
  await withFlags(async () => {
    assert.deepEqual(bar4(await read(150000, { ...billAt, ...totals })), ['unknown', 'paid_unverified']);
    const shown = await read(100000, { ...billAt, ...totals }); assert.deepEqual(bar4(shown), ['unknown', 'paid_unverified']); // these reads carry no bill items
    assert.equal(shown.tables.find(t => t.name === 'BAR4').paymentObservation, undefined); // no timer, no return
    for (const key of Object.keys(totals)) { const view = await read(100000, { ...billAt, ...totals, [key]: undefined });
      assert.ok(view.tables.every(t => t.state === 'unknown'), key); assert.equal(view.snapshotStatus === 'ok', false); }
    assert.deepEqual(bar4(await read(100000, { ...billAt, ...totals, item_total: 'abc' })), ['unknown', 'paid_unverified']);
    assert.deepEqual(bar4(await read(150000, { ...billAt, ...totals, item_total: null })), ['unknown', 'paid_unverified']); // not comparable, and its items were not read
    assert.deepEqual(bar4(await read(150000, { ...billAt, ...totals, discount: '5000' })), ['unknown', 'paid_unverified']);
  });
});
