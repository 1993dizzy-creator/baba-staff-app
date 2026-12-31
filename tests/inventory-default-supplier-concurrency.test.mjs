// FINAL-QA-FIX-02 C2/A: the real route on a real, throwaway PostgreSQL with a second real session in between. The receipt edit,
// the audited item update and the Ledger projection are the ones of the migrations (same local cluster as the other *-concurrency tests).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { loadTs } from './helpers/sales-auth-harness.mjs';
import { billedFixture } from './helpers/inventory-billed-amount-fixture.mjs';
import { state } from './helpers/inventory-receipt-edit-fixture.mjs';
import * as defaultSupplier from '../lib/inventory/default-supplier.ts';
import * as duplicatePartner from '../lib/partners/duplicate-partner.ts';
import * as selectOptions from '../lib/partners/select-options.ts';

const q = async (client, sql, args) => (await client.query(sql, args)).rows;
const ident = name => { assert.match(name, /^[a-z_0-9]+$/); return name; };

/** The part of the Supabase client the route uses, on one connection; `at` runs between two statements of the route. */
function adapter(client, at) {
  const answer = async (kind, name, run) => {
    await at(`before:${kind}:${name}`);
    let result; try { result = { data: await run(), error: null }; } catch (error) { result = { data: null, error: { code: error.code, message: error.message } }; }
    await at(`after:${kind}:${name}`); return result;
  };
  return {
    rpc: (name, args) => answer('rpc', name, async () => (await q(client, `select to_jsonb(public.${ident(name)}(${Object.keys(args).map((key, n) => `${ident(key)} => $${n + 1}`).join(',')})) r`,
      Object.values(args).map(value => (value !== null && typeof value === 'object' ? JSON.stringify(value) : value))))[0].r),
    from(table) {
      const where = [], args = []; let columns = '*', order = '', limit = '', single = false;
      const compare = (column, sign, value) => { args.push(value); where.push(`${ident(column)} ${sign} $${args.length}`); return query; };
      const query = {
        select(value) { columns = value.split(',').map(column => ident(column.trim())).join(','); return query; }, eq: (column, value) => compare(column, '=', value), gt: (column, value) => compare(column, '>', value), neq: (column, value) => compare(column, '<>', value),
        or(value) { where.push(`(${value.split(',').map(part => { const [, column, id] = /^([a-z_]+)\.eq\.(\d+)$/.exec(part); return `${column} = ${id}`; }).join(' or ')})`); return query; },
        order(column, { ascending = true } = {}) { order = ` order by ${ident(column)}${ascending ? '' : ' desc'}`; return query; }, limit(count) { limit = ` limit ${Number(count)}`; return query; },
        maybeSingle() { single = true; return query; }, single() { single = true; return query; },
        then: (resolve, reject) => answer('read', table, async () => { const data = (await q(client, `select to_jsonb(x) r from (select ${columns} from public.${ident(table)}${where.length ? ` where ${where.join(' and ')}` : ''}${order}${limit}) x`, args)).map(row => row.r); return single ? data[0] ?? null : data; }).then(resolve, reject),
      };
      return query;
    },
  };
}
function route(client, { at = async () => {}, role = 'owner', id = 2 } = {}) {
  const db = adapter(client, at), scheduled = [];
  const normalize = loadTs('lib/inventory/normalize.ts');
  const { PATCH } = loadTs('app/api/inventory/items/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } }, '@supabase/supabase-js': { createClient: () => db },
    '@/lib/auth/server-auth': { getAuthenticatedActor: async () => ({ ok: true, actor: { id, name: 'Session actor', username: 'qa', role } }) },
    '@/lib/inventory/number': loadTs('lib/inventory/number.ts'), '@/lib/inventory/keg-progress': {}, '@/lib/inventory/normalize': normalize,
    '@/lib/inventory/items-server': { canToggleInventoryItemActiveStatus: () => true }, '@/lib/inventory/duplicate-item': loadTs('lib/inventory/duplicate-item.ts', { './normalize.ts': normalize }),
    '@/lib/inventory/inventory-business-time': { resolveInventoryBusinessDate: async () => ({ businessDate: '2026-10-11' }) },
    '@/lib/inventory/purchase-correction-policy': loadTs('lib/inventory/purchase-correction-policy.ts'), '@/lib/inventory/billed-amount': loadTs('lib/inventory/billed-amount.ts'),
    '@/lib/inventory/price-logs': {}, '@/lib/ledger/inventory-projection': {},
    // The part of the resolver for a chosen partner: the active partner of this id.
    '@/lib/inventory/supplier-partners-server': { applyResolvedInventorySupplier: value => value, resolveInventorySupplier: async ({ payload }) => {
      const { data } = await db.from('business_partners').select('id,name,is_active').eq('id', payload.supplierPartnerId).maybeSingle();
      if (!data?.is_active) throw new Error('invalid_partner'); return { supplier: data.name, supplier_partner_id: Number(data.id) }; } },
    '@/lib/notifications/supplier-alias': { scheduleSupplierAliasNotifications: alias => scheduled.push(alias) }, '@/lib/notifications/inventory-projection': { scheduleCommittedProjectionResult() {} },
    '@/lib/notifications/work': { scheduleWorkNotificationSweep() {} }, '@/lib/partners/select-options': selectOptions, '@/lib/inventory/default-supplier': defaultSupplier, '@/lib/partners/duplicate-partner': duplicatePartner,
    '@/lib/inventory/reasons': loadTs('lib/inventory/reasons.ts'), '@/lib/inventory/parts': loadTs('lib/inventory/parts.ts'),
    '@/lib/inventory/writer-rpc': loadTs('lib/inventory/writer-rpc.ts', { 'server-only': {}, 'node:crypto': { createHash } }),
  });
  return { scheduled, async edit(choice, extra = {}, payload = {}) {
    const [item] = await q(client, 'select to_jsonb(i) i from inventory i where id=1');
    const [last] = await q(client, 'select id::int from inventory_logs where id=100 or correction_of_inventory_log_id=100 order by id desc limit 1');
    const response = await PATCH(new Request('http://test', { method: 'PATCH', body: JSON.stringify({ mode: 'purchase-receipt-edit', id: 1, purchaseLogId: 100, expectedQuantity: item.i.quantity, expectedUpdatedAt: item.i.updated_at,
      supplierChoice: choice, expectedReceiptLogId: last.id, ...extra, payload: { quantity: 10, purchase_price: 20000, supplier: 'typed', supplierPartnerId: choice.kind === 'partner' ? choice.id : null, note: null, reason: 'QA', ...payload } }) }));
    return { status: response.status, body: await response.json() };
  } };
}

test('receipt edit and default supplier against a second real session', { timeout: 120000 }, async t => {
  const cluster = await startPushCluster('default-supplier', { bare: true }); t.after(cluster.stop);
  const { admin } = cluster;
  await admin.query('create role postgres superuser');
  class Database { exec(sql) { return admin.query(sql); } query(sql, args) { return admin.query(sql, args); } }
  const db = await billedFixture(Database);
  await admin.query(readFileSync('supabase/migrations/20261030180000_inventory_receipt_supplier_all_staff.sql', 'utf8'));
  await admin.query(`alter table business_partner_supplier_aliases add column id bigint, add column supplier_name text;
    insert into business_partner_supplier_aliases(id,supplier_name,normalized_name,status) values (42,'Trái cây Hoàng Phương','trái cây hoàng phương','pending');
    update inventory_logs set purchase_supplier_partner_id=10 where id=100`);
  const a = await cluster.connect(null), b = await cluster.connect(null);
  const DEFAULT = { changeDefaultSupplier: true }, OTHER = { kind: 'partner', id: 12 };
  const current = async client => (await q(client, 'select to_jsonb(i) i from inventory i where id=1'))[0].i;
  /** What the second session does: always through the audited writer, against the item as it reads it. */
  const write = async (payload, reason) => { const item = await current(b);
    const [{ r }] = await q(b, `select inventory_update_with_audit_v1(p_item_id => 1, p_expected_item => $1, p_payload => $2, p_reason => $3, p_source => 'edit_form', p_business_date => '2026-10-11', p_price_business_date => '2026-10-11', p_actor_user_id => 2) r`,
      [JSON.stringify(item), JSON.stringify(payload), reason]); assert.equal(r.status, 'ok', JSON.stringify(r)); };
  const later = { receipt: async () => write({ quantity: (await current(b)).quantity + 5, purchase_price: 21000, supplier: 'OK FOOD', supplier_partner_id: 11 }, 'purchase'),
    'same supplier receipt': async () => write({ quantity: (await current(b)).quantity + 5, purchase_price: 20000, supplier: 'Won Mart', supplier_partner_id: 10 }, 'purchase'),
    'default edit': () => write({ supplier: 'OK FOOD', supplier_partner_id: 11 }, 'other') };
  const tables = ['inventory', 'inventory_logs', 'inventory_price_logs', 'ledger_transactions', 'ledger_payables', 'ledger_movements', 'ledger_candidates', 'ledger_inventory_projection_status', 'ledger_audit_logs'];
  await admin.query(tables.map(name => `create table saved_${name} as table ${name};`).join(''));
  /** Every scenario starts from the same rows. Triggers off: a restore is no business change. */
  const reset = async () => { await admin.query(`begin; set local session_replication_role=replica; ${tables.map(name => `delete from ${name};`).join('')}`);
    for (const name of tables) { const cols = (await q(admin, "select string_agg(quote_ident(column_name),',') c from information_schema.columns where table_schema='public' and table_name=$1 and is_generated='NEVER'", [name]))[0].c;
      await admin.query(`insert into ${name}(${cols}) overriding system value select ${cols} from saved_${name}`); }
    await admin.query('commit'); };
  /** Runs `action` once, the first time `point` is reached after the receipt was saved. */
  const between = (point, action) => { let saved = false, done = false; return async now => {
    if (now === 'after:rpc:inventory_apply_purchase_receipt_edit_v1') saved = true;
    if (saved && !done && now === point) { done = true; await action(); } }; };
  const waiting = async () => { for (let n = 0; n < 400; n++) { if ((await q(admin, "select 1 from pg_stat_activity where wait_event_type='Lock'")).length) return; await new Promise(resolve => setTimeout(resolve, 5)); } throw new Error('no session waited for the row'); };

  await t.test('nobody else: the default follows, once', async () => {
    const { status, body } = await route(a).edit(OTHER, DEFAULT);
    assert.deepEqual([status, body.ok, body.defaultSupplier], [200, true, 'changed'], JSON.stringify(body));
    const item = await current(admin); assert.deepEqual([item.supplier, item.supplier_partner_id, item.quantity, item.purchase_price], ['Postpaid', 12, 10, 20000]);
  });
  const points = { 'before the item is read': 'after:rpc:inventory_apply_purchase_receipt_edit_v1', 'between the item and its logs': 'after:read:inventory', 'between the logs and the write': 'before:rpc:inventory_update_with_audit_v1' };
  for (const [when, point] of Object.entries(points)) for (const [what, action] of Object.entries(later)) await t.test(`${what} committed ${when}`, async () => {
    await reset(); let ran = false, theirs;
    const { status, body } = await route(a, { at: between(point, async () => { await action(); ran = true; theirs = await current(b); }) }).edit(OTHER, DEFAULT);
    assert.deepEqual([ran, status, body.ok], [true, 200, true]);
    assert.ok(['newer_receipt', 'edited_elsewhere'].includes(body.defaultSupplier), body.defaultSupplier);
    assert.deepEqual(await current(admin), theirs, 'the later write is untouched');
    assert.equal((await q(admin, 'select new_supplier s from inventory_logs where correction_of_inventory_log_id=100 order by id desc limit 1'))[0].s, 'Postpaid', 'the receipt itself is saved');
  });
  for (const [what, action] of Object.entries(later)) for (const end of ['commit', 'rollback']) await t.test(`${what} still open when the default is written, then ${end}`, async () => {
    await reset(); let theirs, ending;
    const at = between('after:rpc:inventory_apply_purchase_receipt_edit_v1', async () => { await b.query('begin'); await action(); theirs = await current(b); });
    const { body } = await route(a, { at: async now => { await at(now); if (now === 'before:rpc:inventory_update_with_audit_v1') ending = waiting().then(() => b.query(end)); } }).edit(OTHER, DEFAULT);
    await ending;
    assert.equal(body.defaultSupplier, end === 'commit' ? 'edited_elsewhere' : 'changed');
    const item = await current(admin); if (end === 'commit') assert.deepEqual(item, theirs); else assert.equal(item.supplier, 'Postpaid');
  });
  await t.test('the same receipt edited again in between: the default is held', async () => {
    await reset();
    const { body } = await route(a, { at: between('after:rpc:inventory_apply_purchase_receipt_edit_v1', async () => assert.equal((await route(b).edit({ kind: 'partner', id: 11 })).status, 200)) }).edit(OTHER, DEFAULT);
    assert.deepEqual([body.ok, body.defaultSupplier, (await current(admin)).supplier], [true, 'receipt_changed', 'Won Mart']);
  });
  await t.test('two edits at the same time, 12 rounds: one is saved, the other refused, no deadlock', async () => {
    for (let round = 0; round < 12; round++) {
      await reset();
      const results = await Promise.all([route(a).edit(OTHER, DEFAULT), route(b).edit({ kind: 'partner', id: 11 }, DEFAULT)]);
      const saved = results.filter(result => result.status === 200);
      assert.ok(saved.length >= 1 && results.every(result => [200, 409].includes(result.status)), JSON.stringify(results));
      const [{ s }] = await q(admin, 'select new_supplier s from inventory_logs where correction_of_inventory_log_id=100 order by id desc limit 1');
      if (saved.some(result => result.body.defaultSupplier === 'changed')) assert.equal((await current(admin)).supplier, s, 'the default is that of the latest state of the receipt');
    }
    assert.ok(!cluster.logs.some(line => /deadlock/i.test(line)));
  });

  await t.test('supplier choice: a waiting name is refused by a database that cannot judge it, a stale form writes nothing, keep changes only the price', async () => {
    await reset(); const before = await state(db);
    const alias = route(a, { role: 'staff', id: 1 }), refused = await alias.edit({ kind: 'alias', id: 42 });
    // This database is the one before FIX-04; with it: tests/inventory-supplier-choice-lock-postgres.test.mjs.
    assert.deepEqual([refused.status, refused.body.error, alias.scheduled], [400, 'invalid_payload', []]); assert.deepEqual(await state(db), before);
    assert.deepEqual([(await alias.edit({ kind: 'keep' }, { expectedReceiptLogId: 99 })).body.error, (await alias.edit({ kind: 'alias', id: 43 })).body.error], ['receipt_changed', 'supplier_choice_changed']); assert.deepEqual(await state(db), before);
    // Another receipt is saved between the checks and the write: the RPC compares the item under its lock.
    let theirs; const raced = await route(a, { at: async now => { if (now === 'before:rpc:inventory_apply_purchase_receipt_edit_v1') { await later.receipt(); theirs = await state(db); } } }).edit({ kind: 'keep' }, {}, { purchase_price: 19000 });
    assert.equal(raced.status, 409); assert.deepEqual(await state(db), theirs);
    await reset(); const kept = await alias.edit({ kind: 'keep' }, {}, { purchase_price: 21000 });
    assert.equal(kept.status, 200, JSON.stringify(kept.body)); const after = await state(db);
    const last = after.inventory_logs.map(row => row.row).filter(row => row.correction_of_inventory_log_id === 100).sort((x, y) => y.id - x.id)[0];
    assert.deepEqual([last.new_supplier, last.purchase_supplier_partner_id, last.new_purchase_price, Number(last.change_quantity)], ['Won Mart', 10, 21000, 0]);
    assert.equal((await current(admin)).quantity, 10); assert.deepEqual([kept.body.billedAmount.amount, kept.body.completion], [210000, 'complete']);
    assert.ok(after.ledger_audit_logs.length > before.ledger_audit_logs.length);
    assert.deepEqual([(await q(admin, 'select count(*)::int c from business_partner_supplier_aliases'))[0].c, (await q(admin, 'select count(*)::int c from business_partners'))[0].c], [1, 3], 'nothing is registered');
  });
});
