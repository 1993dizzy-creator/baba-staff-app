import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { body, costRecipeFixture, MIGRATION, post } from './helpers/cost-recipe-fixture.mjs';

const coreSql = readFileSync('supabase/migrations/20261230171535_pos_menu_cost_core.sql', 'utf8');
const fullName = 'pos_menu_cost_context_v1';
const coreName = 'pos_menu_cost_core_v1';
const coreReads = [coreName, 'pos_products', 'inventory', 'pos_item_mappings',
  'pos_item_mapping_recipes', 'inventory_keg_tracking_mappings'].sort();

test('core GET has exact read parity, no sales dependency and safe deployment order', async () => {
  const { cluster, admin, hooks, coreRoute, listRoute, recipeRoute, snapshot } = await costRecipeFixture();
  const getCore = async () => body(await coreRoute.GET(new Request('http://test/api/admin/pos/menu-costs/core')));
  try {
    await admin.query(MIGRATION);
    await admin.query(`insert into inventory_price_logs(item_id,new_price,business_date,changed_at) values
        (1,380000,'2026-12-03','2026-12-03'),(1,380000,'2026-12-04','2026-12-03'),
        (2,25000,'2026-12-03','2026-12-03'),(2,24000,'2026-12-04','2026-12-04');`);
    const saved = await post(listRoute, { productId: 1, optionId: null, expectedVersion: 0, requestId: randomUUID(),
      note: 'isolated', lines: [{ inventoryItemId: 2, quantity: 200, unit: 'g' }] });
    assert.equal(saved.http, 200, JSON.stringify(saved));
    const verified = await post(recipeRoute, { expectedVersion: saved.recipe.version, shownCost: 5000,
      shownPrices: [[2, 25000]], confirmed: true }, { recipeId: String(saved.recipe.id) });
    assert.equal(verified.http, 200, JSON.stringify(verified));

    const fullBefore = await body(await listRoute.GET());
    assert.equal(fullBefore.http, 200);
    hooks.calls.length = 0;
    assert.deepEqual(await getCore(), { http: 503, ok: false, code: 'COST_CORE_UNAVAILABLE' });
    assert.deepEqual([...hooks.calls].sort(), coreReads);

    const readFullDefinition = async () => (await admin.query(
      "select pg_get_functiondef('public.pos_menu_cost_context_v1(date,date)'::regprocedure) as definition"
    )).rows[0].definition;
    const legacyDefinition = await readFullDefinition();
    const before = await snapshot();
    await admin.query(coreSql);
    assert.equal(await readFullDefinition(), legacyDefinition);
    assert.deepEqual(await body(await listRoute.GET()), fullBefore);
    const expected = { ...fullBefore.data };
    for (const key of ['sales', 'salesFrom', 'salesThrough']) delete expected[key];
    expected.menus = expected.menus.map(menu => menu.code !== 'CB1' ? menu : ({
      ...menu, strictSet: true, children: [{ productId: 1, code: 'A1', name: 'Pizza', quantity: 1 }],
    }));
    hooks.calls.length = 0;
    const core = await getCore();
    assert.deepEqual(core, { http: 200, ok: true, data: expected });
    assert.deepEqual([...hooks.calls].sort(), coreReads);
    assert.equal(core.data.inventory.find(i => i.id === 1).priceDate, '2026-12-04');
    assert.equal(core.data.inventory.find(i => i.id === 2).priceDate, null);
    assert.ok(core.data.recipes[0].verifiedAt);
    assert.deepEqual(await snapshot(), before);

    const rights = await admin.query(`select r as role, has_function_privilege(r,p.oid,'execute') as allowed,
      p.provolatile as volatility, p.prosecdef as security_definer, p.proconfig as config
      from pg_proc p cross join unnest(array['anon','authenticated','service_role']) r
      where p.oid = 'public.pos_menu_cost_core_v1()'::regprocedure order by r`);
    assert.deepEqual(rights.rows, ['anon', 'authenticated', 'service_role'].map(role =>
      ({ role, allowed: role === 'service_role', volatility: 's', security_definer: true, config: ['search_path=pg_catalog'] })));

    // Break the old aggregation at the database layer. The core route still
    // reads, and the normal recipe POST still saves to its independent tables.
    await admin.query('alter table public.pos_sales_receipt_lines rename to unavailable_sales_fixture');
    const broken = await cluster.connect();
    assert.equal((await broken.query("select to_regclass('public.pos_sales_receipt_lines') as sales")).rows[0].sales, null);
    await assert.rejects(broken.query(`select public.${fullName}(date '2026-11-27', date '2026-12-26')`), { code: '42P01' });
    hooks.calls.length = 0;
    assert.deepEqual(await getCore(), core);
    const edited = await post(listRoute, { productId: 1, optionId: null, expectedVersion: saved.recipe.version,
      requestId: randomUUID(), note: 'sales relation unavailable', lines: [{ inventoryItemId: 2, quantity: 250, unit: 'g' }] });
    assert.equal(edited.http, 200, JSON.stringify(edited));
    const reloaded = await getCore();
    assert.equal(reloaded.data.recipes[0].version, edited.recipe.version);
    assert.ok(!hooks.calls.includes(fullName));
    await admin.query('alter table public.unavailable_sales_fixture rename to pos_sales_receipt_lines');
    assert.deepEqual(await snapshot(), before);
  } finally {
    await cluster.stop();
  }
});
