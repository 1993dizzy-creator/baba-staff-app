import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { body, costRecipeFixture, post } from './helpers/cost-recipe-fixture.mjs';

const SQL = readFileSync('supabase/migrations/20261231151725_pos_save_existing_connection.sql', 'utf8');
const RPC = 'pos_save_existing_connection_v1';
const send = (route, change, requestId = randomUUID()) => post(route, { ...change, requestId });
const previous = (multiplier, sourceQuantity = null, sourceUnit = null, pack = null, packUnit = null) =>
  ({ multiplier, sourceQuantity, sourceUnit, pack, packUnit });

test('A1-FIX-02 production precision, connection writes, independent PostgreSQL races and rollback', async t => {
  const fixture = await costRecipeFixture();
  const { admin, cluster, hooks, connectionRoute: route, legacyMappingRoute, legacyKegRoute, service } = fixture;
  const a = await cluster.connect('service_role');
  const b = await cluster.connect('service_role');
  const direct = (client, change, requestId = randomUUID(), actor = 1) =>
    fixture.rpc(RPC, { p_actor_id: actor, p_request_id: requestId, p_change: change }, client);
  const one = async (sql, args = []) => (await admin.query(sql, args)).rows[0];
  const history = () => one('select count(*) filter (where result->>\'changed\'=\'true\')::int changed, count(*)::int receipts from pos_connection_requests');
  const legacy = async (change, requestId = randomUUID()) => body(await legacyMappingRoute.PATCH(new Request('http://local/legacy', {
    method: 'PATCH', body: JSON.stringify({ ...change, requestId }),
  }), { params: Promise.resolve({ id: String(change.mappingId ?? 11) }) }));
  const legacyKeg = async (change, requestId = randomUUID()) => body(await legacyKegRoute.PATCH(new Request('http://local/keg', {
    method: 'PATCH', body: JSON.stringify({ ...change, requestId }),
  }), { params: Promise.resolve({ id: String(change.kegId) }) }));
  const production = '91680127bd9795d5325d73d06ef831640c137286';
  const oldDirect = fixture.routeAt(production, 'app/api/admin/pos/mappings/[id]/route.ts');
  const oldKeg = fixture.routeAt(production, 'app/api/admin/inventory/keg-tracking-mappings/[id]/route.ts');
  const oldRequest = async (handler, id, payload, method = 'PATCH') => body(await handler[method](new Request('http://local/old', {
    method, body: JSON.stringify(payload),
  }), { params: Promise.resolve({ id: String(id) }) }));
  const oldDirectBody = {
    inventoryItemId: 10, quantityMultiplier: 0.066667, sourceQuantity: 50, sourceUnit: 'ml',
    sourcePackageContentQuantity: 750, sourcePackageContentUnit: 'ml', expectedVersion: 1,
  };
  const oldKegBody = { inventoryItemId: 6, quantityPerPosUnit: 330 };
  const stock = (id) => one('select id, unit, is_active active, package_content_quantity::float8 pack, package_content_unit "packUnit" from inventory where id=$1', [id]);
  const shot = async ({ quantity = '50', unit = 'ml', itemId = 1, productId = 11 } = {}) => {
    const parent = await one('select * from pos_item_mappings where id=$1', [productId]);
    const product = await one('select * from pos_products where id=$1', [productId]);
    return { action: 'edit', confirmed: true, kind: 'direct', productId, posItemId: product.pos_item_id, code: product.item_code,
      mappingId: parent.id, version: parent.mapping_version, oldItem: await stock(parent.inventory_item_id),
      newItem: await stock(itemId), quantity, unit,
      basis: previous(Number(parent.quantity_multiplier), parent.source_quantity == null ? null : Number(parent.source_quantity),
        parent.source_unit, parent.source_package_content_quantity == null ? null : Number(parent.source_package_content_quantity), parent.source_package_content_unit),
    };
  };
  const keg = async (quantity = '2700') => {
    const row = await one('select quantity_per_pos_unit::float8 quantity, unit, updated_at::text revision from inventory_keg_tracking_mappings where id=1');
    const parent = await one('select mapping_version from pos_item_mappings where id=5');
    return { action: 'edit', confirmed: true, kind: 'keg', productId: 4, posItemId: 'p4', code: 'L3', mappingId: 5,
      version: parent.mapping_version, kegId: 1, kegRevision: row.revision, oldItem: await stock(6), newItem: await stock(6),
      quantity, unit: 'ml', basis: { quantity: row.quantity, unit: row.unit } };
  };
  async function waitForLock(holder, waiting) {
    const blocker = (await holder.query('select pg_backend_pid() pid')).rows[0].pid;
    // The waiting connection is busy, so inspect from the independent admin connection.
    for (let i = 0; i < 100; i++) {
      const { blocked } = await one('select $1::int = any(pg_blocking_pids($2)) blocked', [blocker, waiting]);
      if (blocked) return;
      await delay(10);
    }
    assert.fail('The independent writer did not wait on the expected transaction');
  }
  const bPid = (await b.query('select pg_backend_pid() pid')).rows[0].pid;
  try {
    await admin.query(`
      alter table users add app_login_enabled boolean not null default true;
      alter table pos_item_mappings add archived_by text, add archive_reason text, add pos_item_name text, add pos_unit_name text,
        add pos_product_name_snapshot text, add pos_option_name_snapshot text, add last_reconciled_at timestamptz;
      alter table pos_products add branch_id text, add unit_name text, add is_sold boolean default true;
      insert into inventory(id,item_name,part,unit,package_content_quantity,package_content_unit) values(10,'Bottle','bar','Chai',750,'ml');
      insert into pos_products(id,pos_item_id,item_code,item_name,raw_json) values(11,'p11','P1-1','Shot','{}'),(12,'p12','N1','Bottle','{}');
      insert into pos_item_mappings(id,pos_product_id,mapping_type,inventory_item_id,pos_item_code) values(11,11,'direct',10,'P1-1'),(12,12,'direct',10,'N1');
      update pos_item_mappings set pos_item_code='L3' where id=5;
      update inventory_keg_tracking_mappings set updated_at='2026-12-31T10:00:00.123456Z' where id=1;
    `);
    await t.test('old app writes on the old DB; new app is unavailable without writing', async () => {
      const prior = await oldRequest(oldDirect, 11, oldDirectBody);
      assert.equal(prior.http, 200, JSON.stringify(prior));
      assert.equal(prior.mapping.quantity_multiplier, '0.0667');
      const saved = await oldRequest(oldKeg, 1, oldKegBody);
      assert.equal(saved.http, 200, JSON.stringify(saved));
      await admin.query("update inventory_keg_tracking_mappings set updated_at='2026-12-31T10:00:00.123456Z' where id=1");
      const old = await send(route, await shot({ itemId: 10 }));
      assert.equal(old.http, 503);
      assert.equal((await one('select mapping_version from pos_item_mappings where id=11')).mapping_version, 2);
    });
    await admin.query(SQL);
    await t.test('old direct and keg REST edits are blocked after migration, even at the same value', async () => {
      const originalError = console.error;
      const reported = [];
      console.error = (tag, dbError) => reported.push({ tag, code: dbError.code });
      try {
        const direct = await oldRequest(oldDirect, 11, { ...oldDirectBody, expectedVersion: 2 });
        const keg = await oldRequest(oldKeg, 1, { ...oldKegBody, quantityPerPosUnit: 350 });
        const disabled = await oldRequest(oldKeg, 1, {}, 'DELETE');
        assert.deepEqual([direct.http, keg.http, disabled.http], [500, 500, 500]);
        assert.match(direct.error, /Failed to update POS mapping/);
        assert.deepEqual(reported.map(entry => entry.code), ['40001', '40001', '40001']);
      } finally { console.error = originalError; }
      assert.equal((await one('select mapping_version from pos_item_mappings where id=11')).mapping_version, 2);
      assert.equal((await one('select quantity_per_pos_unit::int qty from inventory_keg_tracking_mappings where id=1')).qty, 330);
      // Catalog metadata updates still use their existing CAS without writing connection columns.
      assert.equal((await service.query("update pos_item_mappings set pos_product_name_snapshot='Renamed' where id=11 and mapping_version=2")).rowCount, 1);
    });
    await t.test('whole bottle, 50/750 and 50/700, litre equivalence, no-op and lost answer replay', async () => {
      const bottle = await send(route, await shot({ productId: 12, quantity: '2', itemId: 10, unit: 'Chai' }));
      assert.equal(bottle.result.multiplier, 2);
      const sameItem = await send(route, await shot({ itemId: 10 }));
      assert.equal(sameItem.result.multiplier, 0.0667);
      assert.equal((await one('select quantity_multiplier::text as value from pos_item_mappings where id=11')).value, '0.0667');
      const largerShare = await send(route, await shot());
      assert.equal(largerShare.result.multiplier, 0.0714);
      assert.equal((await one('select quantity_multiplier::text as value from pos_item_mappings where id=11')).value, '0.0714');
      const payload = await shot({ quantity: '45' }), key = randomUUID();
      hooks.afterRpc = async name => { if (name === RPC) throw Error('Lost after commit'); };
      try { assert.equal((await send(route, payload, key)).http, 500); }
      finally { hooks.afterRpc = null; }
      const result = await send(route, payload, key);
      assert.equal(result.result.multiplier, 0.0643);
      assert.equal((await send(route, { ...payload, quantity: '46' }, key)).http, 409);
      const before = await history();
      const litre = await send(route, await shot({ quantity: '0.045', unit: 'L' }));
      assert.equal(litre.result.changed, false);
      assert.equal(litre.result.version, result.result.version);
      const after = await history();
      assert.equal(after.changed, before.changed);
      assert.equal(after.receipts, before.receipts + 1);
      await admin.query('update inventory set package_content_quantity=750 where id=1');
      assert.equal((await send(route, await shot({ quantity: '45' }))).result.multiplier, 0.06);
      assert.equal((await one('select quantity_multiplier::text as value from pos_item_mappings where id=11')).value, '0.0600');
    });
    await t.test('numeric(12,4) boundaries and equal storage quantity with different raw basis', async () => {
      const types = await one(`select
        (select format_type(atttypid,atttypmod) from pg_attribute where attrelid='pos_item_mappings'::regclass and attname='quantity_multiplier') direct,
        (select format_type(atttypid,atttypmod) from pg_attribute where attrelid='inventory_keg_tracking_mappings'::regclass and attname='quantity_per_pos_unit') keg`);
      assert.deepEqual(types, { direct: 'numeric(12,4)', keg: 'numeric' });
      const request = (quantity, unit = 'Chai') => shot({ productId: 12, quantity, itemId: 10, unit });
      for (const [raw, unit, expected] of [
        ['0.00004999', 'Chai', null], ['0.00005', 'Chai', '0.0001'],
        ['0.03749999999999999999', 'ml', null], ['0.0375', 'ml', '0.0001'],
        ['99999999.9999', 'Chai', '99999999.9999'], ['99999999.999949', 'Chai', '99999999.9999'],
        ['99999999.99995', 'Chai', null], ['100000000', 'Chai', null],
        ['45', 'ml', '0.0600'], ['45.00123456789', 'ml', '0.0600'],
      ]) {
        const change = await request(raw, unit);
        const result = await send(route, change);
        if (expected === null) { assert.equal(result.http, 422, raw); continue; }
        assert.equal(result.http, 200, JSON.stringify(result));
        const saved = await one('select quantity_multiplier::text qty,source_quantity::text source from pos_item_mappings where id=12');
        assert.equal(saved.qty, expected);
        assert.equal(result.result.multiplier, Number(expected));
        if (raw === '45.00123456789') {
          assert.equal(saved.source, raw);
          assert.equal(result.result.changed, true);
          assert.equal(result.result.version, change.version + 1);
        }
        if (raw === '99999999.999949') assert.equal(result.result.changed, false);
      }
    });
    await t.test('direct new vs advanced in both directions, and new vs new with actual locks', async () => {
      for (const [first, second] of [[send.bind(null, route), legacy], [legacy, send.bind(null, route)], [send.bind(null, route), send.bind(null, route)]]) {
        const change = await shot({ quantity: '51' }), stale = { ...change, quantity: '52' };
        const firstId = randomUUID();
        hooks.rpcConnection = args => args.p_request_id === firstId ? a : b;
        await a.query('begin');
        assert.equal((await first(change, firstId)).result.changed, true);
        const other = second(stale);
        await waitForLock(a, bPid);
        await a.query('commit');
        assert.equal((await other).http, 409);
        hooks.rpcConnection = null;
        await send(route, await shot({ quantity: '50' }));
      }
      const oldApp = 'update pos_item_mappings set quantity_multiplier=2 where id=11';
      await assert.rejects(service.query(oldApp), { code: '40001' });
    });
    await t.test('concurrent exact retries take one version and one audit event', async () => {
      const request = await shot({ quantity: '56' }), key = randomUUID(), prior = await history();
      await a.query('begin');
      const original = await direct(a, request, key);
      const second = direct(b, request, key);
      await waitForLock(a, bPid);
      await a.query('commit');
      assert.deepEqual((await second).data, original.data);
      assert.deepEqual(await history(), { changed: prior.changed + 1, receipts: prior.receipts + 1 });
    });
    await t.test('stock basis changes, raw keg revisions, manual parent and disable races', async () => {
      for (const [sql, undo] of [
        ["update inventory set unit='L' where id=1", "update inventory set unit='Chai' where id=1"],
        ['update inventory set package_content_quantity=700 where id=1', 'update inventory set package_content_quantity=750 where id=1'],
        ['update inventory set is_active=false where id=1', 'update inventory set is_active=true where id=1'],
      ]) {
        const request = await shot();
        await a.query('begin'); await a.query(sql);
        const write = direct(b, request);
        await waitForLock(a, bPid);
        await a.query('commit');
        assert.equal((await write).error.code, '40001');
        await admin.query(undo);
      }
      const first = await keg();
      assert.match(first.kegRevision, /\.123456/);
      assert.equal((await send(route, { ...first, kegRevision: '2026-12-31T10:00:00.123Z' })).http, 409);
      assert.equal((await send(route, { ...first, mappingId: 11 })).http, 409);
      assert.equal((await send(route, first)).result.changed, true);
      assert.equal((await send(route, first)).http, 409);
      const { inventory, inventory_logs, inventory_keg_sessions, pos_sales_receipts, pos_sales_receipt_lines } = await fixture.snapshot();
      assert.equal((await send(route, await keg('2700.1234567'))).result.changed, true);
      assert.equal((await one('select quantity_per_pos_unit::text qty from inventory_keg_tracking_mappings where id=1')).qty, '2700.1234567');
      const after = await fixture.snapshot();
      assert.deepEqual(
        [after.inventory, after.inventory_logs, after.inventory_keg_sessions, after.pos_sales_receipts, after.pos_sales_receipt_lines],
        [inventory, inventory_logs, inventory_keg_sessions, pos_sales_receipts, pos_sales_receipt_lines],
      );
      for (const [first, second] of [[legacyKeg, send.bind(null, route)], [send.bind(null, route), legacyKeg]]) {
        const request = await keg('2600'), firstId = randomUUID();
        hooks.rpcConnection = args => args.p_request_id === firstId ? a : b;
        await a.query('begin');
        assert.equal(typeof (await first(request, firstId)).result.changed, 'boolean');
        const other = second({ ...request, quantity: '2500' });
        await waitForLock(a, bPid);
        await a.query('commit');
        assert.equal((await other).http, 409);
        hooks.rpcConnection = null;
        await send(route, await keg());
      }
      await admin.query('update inventory set package_content_quantity=25000 where id=6');
      assert.equal((await send(route, await keg())).result.changed, true, 'same ml, new pack basis');
      assert.equal((await send(route, await keg())).result.changed, false, 'same ml and same pack basis');
      const next = await keg('2600');
      await a.query('begin');
      const disabled = await direct(a, { action: 'disable', confirmed: true, kind: 'keg', productId: 4,
        kegId: 1, kegRevision: next.kegRevision, mappingId: next.mappingId, version: next.version });
      assert.equal(disabled.data.disabled, true);
      const write = direct(b, next);
      await waitForLock(a, bPid);
      await a.query('commit');
      assert.equal((await write).error.code, '40001');
      assert.equal((await one('select quantity_per_pos_unit::int quantity from inventory_keg_tracking_mappings where id=1')).quantity, 2700);
      await assert.rejects(service.query('update inventory_keg_tracking_mappings set is_active=true where id=1'), { code: '40001' });
    });
    await t.test('permission, input and audit failure are rejected before any persistent change', async () => {
      const request = await shot({ quantity: '59' });
      assert.equal((await send(route, { ...request, confirmed: false })).http, 400);
      assert.equal((await send(route, { ...request, version: null })).http, 400);
      assert.equal((await direct(b, request, randomUUID(), 3)).error.code, '42501');
      const anonymous = await cluster.connect('anon');
      assert.equal((await direct(anonymous, request)).error.code, '42501');
      for (const value of ['0.000000001', '9007199254740992', '-1']) {
        assert.ok([400, 422].includes((await send(route, { ...request, quantity: value })).http), value);
      }
      await admin.query("update inventory set unit='L' where id=10");
      assert.equal((await send(route, await shot({ itemId: 10 }))).http, 400, 'metric pack conflict');
      await admin.query("update inventory set unit='Chai' where id=10");
      await admin.query('update inventory_keg_tracking_mappings set is_active=true where id=1');
      const kegRequest = await keg('2450');
      const priorKeg = await one('select quantity_per_pos_unit, updated_at::text revision from inventory_keg_tracking_mappings where id=1');
      await admin.query(`create function reject_connection_audit() returns trigger language plpgsql as $$
        begin raise exception 'test audit write failed'; end $$;
        create trigger reject_audit before insert on pos_connection_requests for each row execute function reject_connection_audit();`);
      const count = await history();
      assert.equal((await send(route, request)).http, 502);
      assert.equal((await one('select mapping_version from pos_item_mappings where id=11')).mapping_version, request.version);
      assert.equal((await send(route, kegRequest)).http, 502);
      assert.equal((await one('select mapping_version from pos_item_mappings where id=5')).mapping_version, kegRequest.version);
      assert.deepEqual(await one('select quantity_per_pos_unit, updated_at::text revision from inventory_keg_tracking_mappings where id=1'), priorKeg);
      assert.deepEqual(await history(), count);
    });
  } finally {
    await a.query('rollback').catch(() => {});
    await b.query('rollback').catch(() => {});
    await cluster.stop();
  }
});
