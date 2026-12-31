// BABA-POS-MAPPING-RENEWAL-01-P1: the real migration and the real routes on a throwaway local PostgreSQL.
// Synthetic rows only; never a production DB.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { buildMenuSales } from '../lib/sales/menu-sales.ts';
import { createMenuDeduction, compareDeductionLine } from '../lib/pos/menu-deduction.ts';
import { createMenuCosts } from '../lib/pos/menu-cost.ts';
import { MIGRATION, PROTECTED, body, costRecipeFixture, post } from './helpers/cost-recipe-fixture.mjs';

let cluster, admin, hooks, rpc, listRoute, recipeRoute, noCostRoute, loader, snapshot;
before(async () => { ({ cluster, admin, hooks, rpc, listRoute, recipeRoute, noCostRoute, loader, snapshot } = await costRecipeFixture()); });
after(() => cluster?.stop());
const L = (inventoryItemId, quantity, unit) => ({ inventoryItemId, quantity, unit });
const save = (productId, lines, over = {}) => post(listRoute, { productId, optionId: null, expectedVersion: 0, requestId: randomUUID(), note: '', lines, ...over });
// What a person sees: the prices of this moment, unless the test says otherwise.
const verify = async (recipe, shownCost, over = {}) => { const prices = (await admin.query('select id, purchase_price::float8 price from inventory where id = any($1)', [recipe.lines?.map(line => line.inventoryItemId) ?? []])).rows;
  return post(recipeRoute, { expectedVersion: recipe.version, shownCost, shownPrices: prices.map(row => [row.id, row.price]), confirmed: true, ...over }, { recipeId: String(recipe.id) }); };

const none = (productId, optionId, over = {}) => post(noCostRoute, { productId, optionId, expectedVersion: 0, requestId: randomUUID(), reason: 'checked with the kitchen', confirmed: true, ...over });
const as = async (id, role, work) => { hooks.actor = { id, role }; try { return await work(); } finally { hooks.actor = { id: 1, role: 'owner' }; } };

test('without the migration: the screen data loads as estimates, saving is refused, nothing breaks', async () => {
  const loaded = await body(await listRoute.GET());
  assert.equal(loaded.http, 200); assert.equal(loaded.data.storage, 'missing'); assert.equal(loaded.data.sales, null); assert.equal(loaded.data.menus.length, 4); assert.equal(loaded.data.mappings.length, 5);
  assert.deepEqual(loaded.data.inventory.slice(0, 2).map(i => [i.id, i.category, i.categoryVi, i.unit, i.price]), [[1, '진', 'Gin', 'Chai', 380000], [2, null, null, 'Kg', 25000]]);
  assert.deepEqual([await save(1, [L(2, 100, 'g')])].map(r => [r.http, r.code]), [[503, 'COST_STORAGE_MISSING']]); assert.equal((await none(2, 'ice')).code, 'COST_STORAGE_MISSING');
});

test('the migration changes nothing that exists and opens nothing to the browser roles', async () => {
  const old = await snapshot();
  const catalog = `select c.relname, (select count(*) from pg_trigger t where t.tgrelid=c.oid) tr, (select count(*) from pg_constraint k where k.conrelid=c.oid or k.confrelid=c.oid) co, c.relacl::text from pg_class c where c.relname = any($1) order by 1`;
  const before = (await admin.query(catalog, [PROTECTED])).rows;
  await admin.query(MIGRATION);
  assert.deepEqual((await admin.query(catalog, [PROTECTED])).rows, before); assert.deepEqual(await snapshot(), old);
  const rights = (await admin.query(`select r, t, has_table_privilege(r,t,'select') s, has_table_privilege(r,t,'insert,update,delete,truncate') w from unnest(array['anon','authenticated','service_role']) r, unnest(array['pos_cost_recipes','pos_cost_recipe_versions','pos_cost_recipe_lines']) t`)).rows;
  assert.ok(rights.every(row => !row.w && row.s === (row.r === 'service_role')));
  const run = (await admin.query(`select r, p.proname f, has_function_privilege(r,p.oid,'execute') x from pg_proc p, unnest(array['anon','authenticated','service_role']) r where proname like 'pos_%cost%'`)).rows;
  assert.equal(run.length, 18); assert.ok(run.every(row => row.x === (row.r === 'service_role' && !/_json_|_verifier_/.test(row.f))));
});

test('the unified read sees legacy, inactive and archived rules without changing cost estimates or protected data', async () => {
  await admin.query(`
    update pos_item_mappings set mapping_version=8 where id=1;
    update pos_item_mapping_recipes set is_required=false, version=6 where id=1;
    insert into pos_products(id,pos_item_id,item_code,item_name) values(5,'p5','A7','Inactive rule'),(6,'p6','R1','Legacy rule'),(7,'p7','R2','No rule');
    insert into pos_item_mappings(id,pos_product_id,mapping_type,is_active,archived_at,pos_item_code,inventory_item_id)
      values(6,1,'recipe',false,now(),'A1-ARCH',null),(7,null,'direct',true,null,'R1',1),(8,5,'direct',false,null,'A7',1);
    insert into pos_item_mapping_recipes(id,mapping_id,inventory_item_id,quantity_per_pos_unit,is_active) values(2,1,5,1,false);
  `);
  try {
    const before = await snapshot();
    const data = await loader.loadMenuCostData(new Date('2026-12-26T19:00:00Z'));
    const deduction = createMenuDeduction(data);
    const get = (id) => data.menus.find((menu) => menu.id === id);
    const linked = deduction.target(get(1), null);
    assert.deepEqual([linked.mapping.version, linked.lines[0].version, linked.lines[0].required, linked.lines[1].active], [8, 6, false, false]);
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((id) => deduction.statusFor(get(id))), ['recipe', 'review', 'combo', 'keg', 'review', 'review', 'unlinked']);
    assert.equal(deduction.statusFor(get(2), 'jack'), 'direct');
    assert.equal(deduction.statusFor(get(2), 'ice'), 'unlinked');
    assert.equal(createMenuDeduction({ ...data, deductionLegacyCodes: undefined }).statusFor(get(7)), 'unknown');
    assert.deepEqual(createMenuCosts(data).mappingLines(1, null), [L(2, 0.2, 'Kg')]);
    assert.equal(compareDeductionLine(linked.active[0], L(2, 200, 'g'), data.inventory.find((item) => item.id === 2)), 'unchanged');
    assert.equal(compareDeductionLine(linked.active[0], L(2, 201, 'g'), data.inventory.find((item) => item.id === 2)), 'changed');
    assert.equal(compareDeductionLine(undefined, L(5, 1, 'Kg'), data.inventory.find((item) => item.id === 5)), 'invalid');
    const bottle = data.inventory.find((item) => item.id === 1);
    const pour = { inventoryItemId: 1, quantity: 0.0643, sourceQuantity: 45, sourceUnit: 'ml', sourcePackageQuantity: 700, sourcePackageUnit: ' ML ' };
    assert.equal(compareDeductionLine(pour, L(1, 45, 'ml'), bottle), 'unchanged');
    assert.equal(compareDeductionLine(pour, L(1, 45, 'ml'), { ...bottle, contentQuantity: 750 }), 'invalid');
    assert.deepEqual(await snapshot(), before);
  } finally {
    await admin.query(`
      delete from pos_item_mapping_recipes where id=2;
      delete from pos_item_mappings where id in (6,7,8);
      delete from pos_products where id in (5,6,7);
      update pos_item_mappings set mapping_version=1 where id=1;
      update pos_item_mapping_recipes set is_required=true, version=1 where id=1;
    `);
  }
});

test('draft, verification, edit and version conflict', async () => {
  const start = await snapshot();
  const first = await save(1, [L(2, 150, 'g'), L(1, 12.5, 'ml')], { note: 'standard' });
  assert.equal(first.http, 200); assert.equal(first.recipe.version, 1); assert.equal(first.recipe.verifiedAt, null); assert.equal(first.recipe.lines[1].itemContentQuantity, 700);
  const cost = 25000 * 0.15 + 380000 * 12.5 / 700;
  assert.equal((await verify(first.recipe, cost, { confirmed: undefined })).code, 'COST_RECIPE_INVALID', 'needs the explicit confirmation');
  assert.equal((await verify(first.recipe, cost + 5)).code, 'COST_CHANGED');
  const done = await verify(first.recipe, cost);
  assert.equal(done.recipe.verifiedBy, 'Owner'); assert.ok(Math.abs(done.recipe.verifiedUnitCost - cost) < 0.001);
  assert.equal(Date.parse((await verify(first.recipe, cost)).recipe.verifiedAt), Date.parse(done.recipe.verifiedAt), 'a repeated verification keeps the first one');
  assert.equal((await save(1, [L(2, 150, 'g'), L(1, 12.5, 'ml')], { note: 'standard', expectedVersion: 1 })).status, 'unchanged');
  const edited = await save(1, [L(2, 160, 'g')], { expectedVersion: 1 });
  assert.equal(edited.recipe.version, 2); assert.equal(edited.recipe.verifiedAt, null, 'an edit needs a new verification');
  assert.equal((await save(1, [L(2, 170, 'g')], { expectedVersion: 1 })).code, 'COST_RECIPE_CONFLICT'); assert.equal((await save(1, [L(2, 170, 'g')])).code, 'COST_RECIPE_CONFLICT');
  assert.equal((await verify(first.recipe, cost)).code, 'COST_RECIPE_CONFLICT');
  const history = await body(await recipeRoute.GET(new Request('http://x'), { params: Promise.resolve({ recipeId: String(first.recipe.id) }) }));
  assert.deepEqual(history.versions.map(v => [v.version, Boolean(v.verifiedAt), v.lines.length]), [[2, false, 1], [1, true, 2]]);
  const cleared = await save(1, [], { expectedVersion: 2 }); assert.equal(cleared.recipe.version, 3); assert.equal(cleared.recipe.lines.length, 0);
  assert.equal((await verify(cleared.recipe, 1)).code, 'COST_RECIPE_INCOMPLETE');
  assert.deepEqual(await snapshot(), start, 'mappings, deduction recipes, stock, kegs, receipts and deductions are untouched');
});

test('repeated, simultaneous and failed saves', async () => {
  const requestId = randomUUID(), lines = [L(1, 45, 'ml')], option = { optionId: 'jack', requestId };
  const one = await save(2, lines, option), again = await save(2, lines, option);
  assert.deepEqual([one.recipe.version, again.recipe.version, one.recipe.targetType, one.recipe.optionId], [1, 1, 'option', 'jack']);
  assert.equal((await save(2, [L(1, 50, 'ml')], option)).code, 'COST_RECIPE_INVALID', 'a request id belongs to one content');
  const others = await Promise.all([1, 2, 3, 4].map(() => cluster.connect('service_role')));
  const args = (id, quantity) => ({ p_target_type: 'product', p_pos_product_id: 4, p_pos_option_id: '', p_expected_version: 0, p_request_id: id, p_lines: [L(6, quantity, 'ml')], p_note: '', p_actor_user_id: 1 });
  const race = await Promise.all(others.map((client, i) => rpc('pos_save_cost_recipe_v1', args(randomUUID(), 300 + i), client)));
  assert.deepEqual(race.map(r => r.data.status).toSorted(), ['conflict', 'conflict', 'conflict', 'saved']);
  const same = randomUUID(), twice = await Promise.all(others.slice(0, 2).map(client => rpc('pos_save_cost_recipe_v1', { ...args(same, 330), p_expected_version: 1 }, client)));
  assert.deepEqual(twice.map(r => [r.data.status, r.data.recipe.version]), [['saved', 2], ['saved', 2]]);
  const count = async () => (await admin.query('select (select count(*) from pos_cost_recipes) a, (select count(*) from pos_cost_recipe_versions) b, (select count(*) from pos_cost_recipe_lines) c')).rows[0];
  const now = await count();
  const failed = await rpc('pos_save_cost_recipe_v1', { ...args(randomUUID(), 1), p_expected_version: 2, p_lines: [L(6, 1, 'ml'), L(999, 1, 'g')] });
  assert.equal(failed.error.code, '22023'); assert.deepEqual(await count(), now, 'a failed save leaves nothing behind');
});

test('invalid input, wrong targets and roles', async () => {
  for (const [lines, over, code] of [[[L(2, 0, 'g')], {}, 'COST_RECIPE_INVALID'], [[L(2, -1, 'g')], {}, 'COST_RECIPE_INVALID'], [[L(2, 1.00001, 'g')], {}, 'COST_RECIPE_INVALID'], [[L(2, '5', 'g')], {}, 'COST_RECIPE_INVALID'], [[L(2, 1, 'g'), L(2, 2, 'g')], {}, 'COST_RECIPE_INVALID'],
    [[L(999, 1, 'g')], {}, 'COST_RECIPE_ITEM_NOT_FOUND'], [[L(2, 1, 'ml')], {}, 'COST_RECIPE_UNIT_INVALID'], [[L(2, 1, 'g')], { optionId: 'nope' }, 'COST_RECIPE_TARGET_NOT_FOUND'], [[L(2, 1, 'g')], { requestId: 'x' }, 'COST_RECIPE_INVALID']]) {
    assert.equal((await save(1, lines, { expectedVersion: 3, ...over })).code, code, JSON.stringify(lines));
  }
  assert.equal((await save(3, [L(2, 1, 'g')])).code, 'COST_RECIPE_SET'); assert.equal((await save(77, [L(2, 1, 'g')])).code, 'COST_RECIPE_INVALID');
  for (const [who, http] of [[null, 401], [{ id: 3, role: 'staff' }, 403]]) {
    hooks.actor = who; assert.equal((await listRoute.GET()).status, http); assert.equal((await save(1, [L(2, 1, 'g')])).http, http); assert.equal((await verify({ id: 1, version: 1 }, 1)).http, http);
  }
  // A session that still says "leader" while the account is staff or inactive: the database decides.
  for (const id of [3, 4]) { hooks.actor = { id, role: 'leader' }; assert.equal((await save(1, [L(2, 1, 'g')], { expectedVersion: 3 })).http, 403); }
  hooks.actor = { id: 1, role: 'owner' };
  const nan = await rpc('pos_save_cost_recipe_v1', { p_target_type: 'product', p_pos_product_id: 1, p_pos_option_id: '', p_expected_version: 3, p_request_id: randomUUID(), p_lines: [L(2, 'NaN', 'g')], p_note: '', p_actor_user_id: 1 });
  assert.equal(nan.error.code, '23514');
});

test('missing price, inactive item and a changed package block verification; saving again confirms the new package', async () => {
  const bad = await save(1, [L(2, 1, 'g'), L(3, 1, 'g'), L(5, 1, 'g')], { expectedVersion: 3 });
  assert.equal(bad.recipe.version, 4, 'an unfinished recipe can be saved'); assert.equal((await verify(bad.recipe, 25)).code, 'COST_RECIPE_INCOMPLETE');
  assert.equal((await rpc('pos_verify_cost_recipe_v1', { p_recipe_id: bad.recipe.id, p_expected_version: 4, p_lines: [{ inventoryItemId: 2, unitPrice: 25000, managedQuantity: 0.001 }], p_actor_user_id: 1 })).data.status, 'incomplete');
  const ok = await save(1, [L(1, 50, 'ml')], { expectedVersion: 4 });
  await admin.query('update inventory set package_content_quantity=750 where id=1');
  assert.equal((await verify(ok.recipe, 380000 * 50 / 750)).code, 'COST_RECIPE_INCOMPLETE');
  const again = await save(1, [L(1, 50, 'ml')], { expectedVersion: 5 });
  assert.deepEqual([again.status, again.recipe.version], ['saved', 6]); assert.equal((await verify(again.recipe, 380000 * 50 / 750)).http, 200);
  // Existing deletion of a stock item keeps working; the recipe then says the item is missing.
  await admin.query('delete from inventory where id=4');
});

test('screen data: sales rules, price dates, a fixed number of reads', async () => {
  const day = '2026-12-26';
  await admin.query(`insert into pos_sales_receipt_lines(receipt_id,ref_detail_id,parent_ref_detail_id,business_date,item_id,quantity,final_amount,ref_detail_type,is_option,is_canceled,is_excluded,payment_status,raw_json) values
    (1,'a',null,$1,'p2',2,0,1,false,false,false,3,'{}'),(1,'b','a',$1,'opt',2,340000,2,true,false,false,3,'{}'),(1,'c',null,$1,'child',1,10000,3,false,false,false,3,'{"ParentID":"a"}'),
    (1,'d',null,$1,'p1',1,250000,1,false,false,false,3,'{}'),(1,'e',null,$1,'p1',1,250000,1,false,true,false,3,'{}'),(1,'f',null,$1,'p1',1,250000,1,false,false,true,3,'{}'),(1,'g',null,$1,'p1',1,250000,1,false,false,false,1,'{}'),
    (2,'h',null,$1,'p1',1,250000,1,false,false,false,3,'{}'),(3,'i',null,$1,'p1',1,250000,1,false,false,false,3,'{}'),(4,'j',null,'2026-11-26','p1',9,1,1,false,false,false,3,'{}'),(5,'k',null,'2026-11-27','p1',1,1000,1,false,false,false,3,'{}')`, [day]);
  hooks.calls = [];
  const data = await loader.loadMenuCostData(new Date('2026-12-26T19:00:00Z')); // 02:00 on the 27th still belongs to the 26th
  assert.deepEqual([data.salesFrom, data.salesThrough, data.storage], ['2026-11-27', day, 'ready']);
  assert.deepEqual(data.sales.toSorted((a, b) => a.posItemId.localeCompare(b.posItemId)), [{ kind: 'item', posItemId: 'p1', code: null, name: null, quantity: 2, amount: 251000 }, { kind: 'item', posItemId: 'p2', code: null, name: null, quantity: 2, amount: 350000 }]);
  assert.deepEqual([1, 2].map(id => data.inventory.find(row => row.id === id).priceDate), ['2026-12-01', null], 'the date belongs to the current price only');
  assert.equal(data.recipes.length, 3); assert.equal(typeof data.recipes[0].lines[0].quantity, 'number');
  assert.deepEqual(hooks.calls.toSorted(), ['inventory', 'inventory_keg_tracking_mappings', 'pos_item_mapping_recipes', 'pos_item_mappings', 'pos_menu_cost_context_v1', 'pos_products']);
  assert.deepEqual(data.menus.find(row => row.id === 3).children, [{ productId: 1, name: 'Pizza', quantity: 1 }]); assert.equal(data.menus.find(row => row.id === 2).options[0].price, 170000);
});

const clear = () => admin.query(`truncate pos_cost_recipes, pos_cost_recipe_versions, pos_cost_recipe_lines; update inventory set purchase_price=380000, package_content_quantity=700, is_active=true where id=1`);

test('verification keeps the recipe, its cost then and the basis; a later price changes only the current cost', async () => {
  await clear(); await admin.query('update inventory set purchase_price=100 where id=2');
  const { recipe } = await save(1, [L(2, 1, 'kg')]), done = await verify(recipe, 100);
  assert.equal(done.status, 'verified'); assert.equal(done.recipe.verifiedUnitCost, 100);
  await admin.query('update inventory set purchase_price=200 where id=2');
  const again = await verify(recipe, 200);
  assert.deepEqual([again.status, again.recipe.verifiedUnitCost], ['already_verified', 100], 'the first record is not rewritten');
  const current = (await loader.loadMenuCostData()).recipes.find(row => row.id === recipe.id);
  assert.ok(current.verifiedAt); const { verifiedUnitPrice, verifiedManagedQuantity, verifiedCost } = current.lines[0];
  assert.deepEqual([current.verifiedUnitCost, verifiedUnitPrice, verifiedManagedQuantity, verifiedCost], [100, 100, 1, 100]);
  const { versions } = await body(await recipeRoute.GET(new Request('http://x'), { params: Promise.resolve({ recipeId: String(recipe.id) }) }));
  assert.deepEqual([versions[0].lines[0].verifiedUnitPrice, versions[0].lines[0].verifiedCost], [100, 100]);
});

test('a price, unit, package, item state or version changed between the read and the verification is never recorded', async () => {
  for (const [change, undo, code] of [['purchase_price=390000', 'purchase_price=380000', 'COST_CHANGED'], ['purchase_price=380000.0001', 'purchase_price=380000', 'COST_CHANGED'], ['purchase_price=null', 'purchase_price=380000', 'COST_RECIPE_INCOMPLETE'],
    ['package_content_quantity=750', 'package_content_quantity=700', 'COST_RECIPE_INCOMPLETE'], ["unit='Lon'", "unit='Chai'", 'COST_RECIPE_INCOMPLETE'], ['is_active=false', 'is_active=true', 'COST_RECIPE_INCOMPLETE']]) {
    await clear(); const { recipe } = await save(1, [L(1, 70, 'ml')]);
    hooks.beforeRpc = name => name.includes('verify') && admin.query(`update inventory set ${change} where id=1`);
    try { assert.equal((await verify(recipe, 38000)).code, code, change); } finally { hooks.beforeRpc = null; await admin.query(`update inventory set ${undo} where id=1`); }
    assert.equal((await admin.query('select count(*) from pos_cost_recipe_versions where verified_at is not null or verified_unit_cost is not null')).rows[0].count, 0);
  }
  await clear(); await admin.query('update inventory set purchase_price=190000 where id=4'); const { recipe } = await save(1, [L(1, 1, 'Chai'), L(6, 1, 'Keg')]);
  const shownPrices = [[1, 380000], [6, 2350000]]; await admin.query('update inventory set purchase_price=purchase_price + case id when 1 then 1000 else -1000 end where id in (1,6)');
  assert.equal((await verify(recipe, 2730000, { shownPrices })).code, 'COST_CHANGED', 'two changes that cancel out are still other prices'); await admin.query('update inventory set purchase_price=2350000 where id=6'); await admin.query('update inventory set purchase_price=380000 where id=1');
  hooks.beforeRpc = async name => { if (name.includes('verify')) { hooks.beforeRpc = null; await save(1, [L(1, 2, 'Chai')], { expectedVersion: 1 }); } };
  assert.equal((await verify(recipe, 2730000)).code, 'COST_RECIPE_CONFLICT');
});

test('an answer always carries the version of its own request', async () => {
  await clear(); const requestId = randomUUID(), mine = [L(1, 45, 'ml')];
  // Another user saves after this commit and before the route answers.
  hooks.afterRpc = async name => { if (name.includes('save')) { hooks.afterRpc = null; hooks.actor = { id: 2, role: 'leader' }; const other = await save(1, [L(1, 60, 'ml')], { expectedVersion: 1 }); hooks.actor = { id: 1, role: 'owner' }; assert.equal(other.recipe.version, 2); } };
  const first = await save(1, mine, { requestId }); assert.deepEqual([first.recipe.version, first.recipe.savedBy, first.recipe.lines[0].quantity], [1, 'Owner', 45]);
  const again = await save(1, mine, { requestId }); assert.deepEqual([again.status, again.recipe.version, again.recipe.lines[0].quantity, again.currentVersion], ['saved', 1, 45, 2]);
  assert.equal((await save(1, mine, { requestId, expectedVersion: 1 })).code, 'COST_RECIPE_INVALID'); hooks.actor = { id: 2, role: 'leader' }; assert.equal((await save(1, mine, { requestId })).code, 'COST_RECIPE_INVALID', "another person's request id"); hooks.actor = { id: 1, role: 'owner' };
  const second = (await loader.loadRecipeVersions(first.recipe.id, 1))[0];
  hooks.afterRpc = async name => { if (name.includes('verify')) { hooks.afterRpc = null; await save(1, mine, { expectedVersion: 2 }); } };
  const done = await verify(second, 380000 * 60 / 700); assert.deepEqual([done.status, done.recipe.version, Boolean(done.recipe.verifiedAt)], ['verified', 2, true]);
  assert.equal((await verify(second, 380000 * 60 / 700)).code, 'COST_RECIPE_CONFLICT', 'a repeated verification of a replaced version');
  assert.deepEqual((await loader.loadRecipeVersions(first.recipe.id)).map(v => [v.version, Boolean(v.verifiedAt)]), [[3, false], [2, true], [1, false]]);
});

test('sales equal buildMenuSales on the same lines, and every amount is accounted for', async () => {
  let seed = 7; const pick = list => list[(seed = (seed * 48271) % 2147483647) % list.length];
  await admin.query('truncate pos_sales_receipt_lines, pos_sales_receipts');
  const receipts = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, ref_no: null, ref_date: null, business_date: '2026-12-20', payment_status: pick([3, 3, 3, 3, 1, 4, 5]), is_canceled: pick([false, false, false, true]) }));
  const lines = []; let id = 0;
  for (const { id: receipt_id } of receipts) for (let n = 0; n < 9; n++) {
    const parent = `r${pick([0, 1, 2, 3, 99])}`, custom = pick([true, false, false, false]);
    lines.push({ id: ++id, receipt_id, ref_detail_id: `r${n}`, business_date: '2026-12-20', payment_status: pick([3, 3, 3, 3, 3, 2, 4]), is_canceled: pick([false, false, false, false, true]), is_excluded: pick([false, false, false, false, true]),
      parent_ref_detail_id: pick([null, null, null, '', ' ', parent]), item_id: custom ? pick([null, '', ' ']) : pick(['p1', 'p2', 'gone', null, '']), item_code: custom ? null : pick(['A1', 'X9', null, '']), item_name: pick(['Pizza', 'Món lạ', null]),
      quantity: pick([1, 2, 0.5]), final_amount: pick([0, 1000, 25000.5, 70000]), is_option: custom ? false : pick([false, false, false, true]), ref_detail_type: custom ? 3 : pick([1, 1, 1, 2, 3, null]), inventory_item_type: custom ? 9 : pick([1, 9, null]),
      mapping_status: pick(['unmapped', 'mapped', 'mapped', 'option']), raw_json: pick([{}, {}, {}, {}, { ParentID: parent }, { ParentID: ` ${parent} ` }, { ParentID: '' }, { ParentID: ' ' }, { ParentID: null }, { ParentID: 0 }, { ParentID: 5 }, { ParentID: false }, { InventoryItemAdditionID: 'a' }, { InventoryItemAdditionID: '' }, { AdditionId: 'a' }, { OptionID: 0 }, { additionId: ' ' }]) });
  }
  for (const [table, rows] of [['pos_sales_receipts', receipts.map(({ id: key, business_date, payment_status, is_canceled }) => ({ id: key, business_date, payment_status, is_canceled }))], ['pos_sales_receipt_lines', lines]]) {
    const columns = Object.keys(rows[0]).join(','); await admin.query(`insert into ${table}(${columns}) overriding system value select ${columns} from jsonb_populate_recordset(null::${table}, $1)`, [JSON.stringify(rows)]);
  }
  const expected = buildMenuSales(receipts, lines, [], []), sales = (await rpc('pos_menu_cost_context_v1', { p_from: '2026-11-27', p_through: '2026-12-26' })).data.sales;
  const sum = (rows, key) => Math.round(rows.reduce((total, row) => total + Number(row[key]), 0) * 100) / 100, of = kind => sales.filter(row => row.kind === kind);
  const shape = rows => rows.map(row => [row.id, sum([row], 'quantity'), sum([row], 'amount')]).toSorted((a, b) => a[0].localeCompare(b[0]));
  const eligible = expected.items.length > 5 && expected.unlinkedOptionCount > 10 && expected.items.some(row => row.isCustom && row.optionAmount > 0); assert.ok(eligible, 'the data covers the rules');
  // Lines with a POS id: one by one. Without one: by code and name.
  assert.deepEqual(shape(of('item').filter(row => row.posItemId).map(row => ({ ...row, id: row.posItemId }))), shape(expected.items.filter(row => row.key.startsWith('item:')).map(row => ({ ...row, id: row.itemId }))));
  assert.deepEqual([sum(of('item'), 'quantity'), sum(of('item'), 'amount')], [sum(expected.items.filter(row => !row.isCustom), 'quantity'), sum(expected.items.filter(row => !row.isCustom), 'amount')]);
  assert.deepEqual([sum(of('custom'), 'quantity'), sum(of('custom'), 'amount')], [sum(expected.items.filter(row => row.isCustom), 'quantity'), sum(expected.items.filter(row => row.isCustom), 'amount')]);
  assert.equal(sum(of('unlinked_option'), 'amount'), Math.round(expected.unlinkedOptionAmount * 100) / 100);
  assert.equal(sum(sales, 'amount'), Math.round((expected.totalItemAmount + expected.unlinkedOptionAmount) * 100) / 100);
});

const versions = async () => (await admin.query(`select r.pos_product_id p, r.pos_option_id o, v.version, v.kind, v.note, v.verified_by_name who, v.verified_unit_cost::float8 cost, (select count(*) from pos_cost_recipe_lines l where l.version_id=v.id) lines from pos_cost_recipe_versions v join pos_cost_recipes r on r.id=v.recipe_id order by 1,2,3`)).rows;

test('no additional ingredient cost: only an explicit confirmation, a new version for every change, the history stays', async () => {
  await clear(); const start = await snapshot();
  for (const over of [{ confirmed: undefined }, { confirmed: 'true' }, { reason: '' }, { reason: ' \n ' }, { reason: 'x'.repeat(501) }, { requestId: 'x' }, { expectedVersion: -1 }]) assert.equal((await none(2, 'ice', over)).code, 'COST_RECIPE_INVALID', JSON.stringify(over));
  assert.deepEqual([(await none(2, 'nope')).code, (await none(2, 'gone')).code, (await none(1, null)).code], ['COST_RECIPE_TARGET_NOT_FOUND', 'COST_RECIPE_TARGET_NOT_FOUND', 'COST_RECIPE_NO_OPTIONS']);
  assert.deepEqual(await versions(), [], 'nothing refused leaves a trace');
  const requestId = randomUUID(), done = await none(2, 'ice', { requestId });
  assert.deepEqual([done.status, done.recipe.kind, done.recipe.version, done.recipe.verifiedUnitCost, done.recipe.verifiedBy, done.recipe.note, done.recipe.lines.length], ['verified', 'no_extra_cost', 1, 0, 'Owner', 'checked with the kitchen', 0]); assert.ok(done.recipe.verifiedAt);
  const again = await none(2, 'ice', { requestId }); assert.deepEqual([again.recipe.version, again.recipe.verifiedAt], [1, done.recipe.verifiedAt]);
  assert.equal((await none(2, 'ice', { requestId, reason: 'other' })).code, 'COST_RECIPE_INVALID'); assert.equal((await save(2, [], { optionId: 'ice', requestId, note: 'checked with the kitchen' })).code, 'COST_RECIPE_INVALID', 'a save cannot pass as the confirmation');
  assert.deepEqual([(await none(2, 'ice')).code, (await none(2, 'ice', { expectedVersion: 1 })).status], ['COST_RECIPE_CONFLICT', 'already_verified']);
  assert.equal((await verify(done.recipe, 0)).status, 'already_verified');
  const recipe = await save(2, [L(1, 5, 'ml')], { optionId: 'ice', expectedVersion: 1 }); assert.deepEqual([recipe.recipe.version, recipe.recipe.kind, recipe.recipe.verifiedAt], [2, 'recipe', null], 'ingredients need a new verification');
  assert.equal((await verify(recipe.recipe, 380000 * 5 / 700)).status, 'verified'); const back = await none(2, 'ice', { expectedVersion: 2, reason: 'recipe was wrong' }); assert.equal(back.recipe.version, 3);
  const open = await save(2, [], { optionId: 'ice', expectedVersion: 3 }); assert.deepEqual([open.status, open.recipe.version, open.recipe.kind, open.recipe.verifiedAt], ['saved', 4, 'recipe', null], 'taking the confirmation back');
  assert.equal((await verify(open.recipe, 0)).code, 'COST_RECIPE_INCOMPLETE', 'an empty recipe is not "no cost"');
  assert.deepEqual((await versions()).map(v => [v.version, v.kind, v.who, v.note, Number(v.lines)]), [[1, 'no_extra_cost', 'Owner', 'checked with the kitchen', 0], [2, 'recipe', 'Owner', null, 1], [3, 'no_extra_cost', 'Owner', 'recipe was wrong', 0], [4, 'recipe', null, null, 0]]);
  const history = await body(await recipeRoute.GET(new Request('http://x'), { params: Promise.resolve({ recipeId: String(done.recipe.id) }) })); assert.deepEqual(history.versions.map(v => [v.kind, v.verifiedUnitCost]), [['recipe', null], ['no_extra_cost', 0], ['recipe', 2714.2857], ['no_extra_cost', 0]]);
  assert.deepEqual(await snapshot(), start, 'stock, links, deductions, kegs and receipts are untouched');
});

test('a menu made of its options has no cost of its own; sets and linked ingredients are refused', async () => {
  await clear(); const done = await none(2, null); assert.deepEqual([done.recipe.kind, done.recipe.targetType, done.recipe.verifiedUnitCost, Boolean(done.recipe.verifiedAt)], ['option_based', 'product', null, true]);
  const call = (type, id, option) => rpc('pos_confirm_no_ingredient_cost_v1', { p_target_type: type, p_pos_product_id: id, p_pos_option_id: option, p_expected_version: 0, p_request_id: randomUUID(), p_reason: 'r', p_actor_user_id: 1 });
  assert.equal((await none(2, 'jack')).code, 'COST_RECIPE_LINKED', 'the option pours from a bottle');
  assert.deepEqual([(await call('product', 1, '')).data.status, (await call('product', 4, '')).data.status, (await call('product', 3, '')).data.status, (await call('option', 3, 'x')).data.status], ['has_ingredients', 'has_ingredients', 'combo_target', 'combo_target']);
  assert.deepEqual([(await call('option', 2, '')).error.code, (await call('product', 2, 'ice')).error.code, (await call('other', 2, '')).error.code, (await call(null, 2, '')).error.code, (await call('product', 99, '')).error.code], Array(5).fill('22023'));
  assert.equal((await versions()).length, 1);
  const { rows: [{ id }] } = await admin.query('select id from pos_cost_recipes');
  for (const [kind, by, cost, note] of [['no_extra_cost', null, null, 'r'], ['no_extra_cost', 1, 5, 'r'], ['no_extra_cost', 1, null, 'r'], ['no_extra_cost', 1, 0, null], ['no_extra_cost', 1, 0, ' '], ['option_based', 1, 0, 'r'], ['option_based', null, null, 'r'], ['recipe', 1, 0, 'r'], ['recipe', 1, null, 'r']]) {
    await assert.rejects(admin.query(`insert into pos_cost_recipe_versions(recipe_id,version,kind,note,request_id,saved_by,saved_by_name,verified_by,verified_by_name,verified_at,verified_unit_cost) values($1,9,$2,$3,gen_random_uuid(),1,'o',$4::bigint,case when $4::bigint is null then null else 'o' end,case when $4::bigint is null then null else now() end,$5)`, [id, kind, note, by, cost]), { code: '23514' }, `${kind} ${by} ${cost}`);
  }
});

test('manager and leader write recipes; only an active owner or master verifies or confirms, whatever the session says', async () => {
  await clear(); let version = 0, recipe;
  for (const [id, role] of [[6, 'manager'], [2, 'leader']]) await as(id, role, async () => {
    assert.equal((await body(await listRoute.GET())).data.canVerify, false);
    const saved = await save(1, [L(2, 100 + id, 'g')], { expectedVersion: version }); assert.equal(saved.http, 200); recipe = saved.recipe; version = recipe.version;
    assert.deepEqual([(await verify(recipe, 25 * (100 + id))).http, (await none(2, 'ice')).http, (await none(2, null)).http], [403, 403, 403]);
  });
  const direct = id => Promise.all([rpc('pos_verify_cost_recipe_v1', { p_recipe_id: recipe.id, p_expected_version: version, p_lines: [{ inventoryItemId: 2, unitPrice: 200, managedQuantity: 0.102 }], p_actor_user_id: id }), rpc('pos_confirm_no_ingredient_cost_v1', { p_target_type: 'option', p_pos_product_id: 2, p_pos_option_id: 'ice', p_expected_version: 0, p_request_id: randomUUID(), p_reason: 'r', p_actor_user_id: id })]);
  await admin.query('update inventory set purchase_price=200 where id=2');
  for (const id of [2, 3, 4, 6, 7, 99, null]) assert.deepEqual((await direct(id)).map(r => r.error?.code), ['42501', '42501'], `account ${id}`);
  // The session still says owner, but the account is a manager, a leader or inactive by now.
  for (const id of [6, 2, 7]) await as(id, 'owner', async () => { assert.equal((await verify(recipe, 20.4)).http, 403); assert.equal((await none(2, 'ice')).http, 403); });
  // Demoted while the request waits for its turn.
  const holder = await cluster.connect('service_role');
  for (const work of [() => verify(recipe, 20.4), () => none(2, 'ice')]) for (const change of ["role='manager'", 'is_active=false']) {
    const key = work.toString().includes('verify') ? 'pos_cost_recipe:1:' : 'pos_cost_recipe:2:ice';
    await holder.query('begin'); await holder.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
    const waiting = work(); for (let i = 0; i < 200 && !(await admin.query("select 1 from pg_locks where locktype='advisory' and not granted")).rows.length; i++) await new Promise(done => setTimeout(done, 10));
    assert.equal((await admin.query("select count(*) from pg_locks where locktype='advisory' and not granted")).rows[0].count, 1);
    await admin.query(`update users set ${change} where id=1`); await holder.query('commit');
    try { assert.equal((await waiting).http, 403, change); } finally { await admin.query("update users set role='owner', is_active=true where id=1"); }
  }
  assert.ok((await versions()).every(v => v.who === null && v.kind === 'recipe'), 'no refused attempt left a verification');
  await as(5, 'master', async () => { assert.equal((await body(await listRoute.GET())).data.canVerify, true); assert.equal((await verify(recipe, 20.4)).recipe.verifiedBy, 'Master'); assert.equal((await none(2, 'ice')).recipe.verifiedBy, 'Master'); });
});

test('simultaneous confirmations and saves of one option: one wins, the others are told', async () => {
  await clear(); const clients = await Promise.all([1, 2, 3, 4].map(() => cluster.connect('service_role')));
  const confirmArgs = id => ({ p_target_type: 'option', p_pos_product_id: 2, p_pos_option_id: 'ice', p_expected_version: 0, p_request_id: id, p_reason: 'r', p_actor_user_id: 1 });
  const results = await Promise.all(clients.map((client, i) => i % 2 ? rpc('pos_confirm_no_ingredient_cost_v1', confirmArgs(randomUUID()), client)
    : rpc('pos_save_cost_recipe_v1', { p_target_type: 'option', p_pos_product_id: 2, p_pos_option_id: 'ice', p_expected_version: 0, p_request_id: randomUUID(), p_lines: [L(1, 5, 'ml')], p_note: '', p_actor_user_id: 6 }, client)));
  assert.equal(results.filter(r => r.data.status === 'conflict').length, 3); assert.equal((await versions()).length, 1);
  await clear(); const same = randomUUID(), twice = await Promise.all(clients.slice(0, 2).map(client => rpc('pos_confirm_no_ingredient_cost_v1', confirmArgs(same), client)));
  assert.deepEqual(twice.map(r => [r.data.status, r.data.recipe.version]), [['verified', 1], ['verified', 1]]); assert.equal((await versions()).length, 1);
});
