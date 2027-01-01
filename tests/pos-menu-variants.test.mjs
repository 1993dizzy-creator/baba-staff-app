import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { costRecipeFixture, MIGRATION, post } from './helpers/cost-recipe-fixture.mjs';
import { load } from './helpers/extra-work-notification-fixture.mjs';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { applyPos, posCandidate, writerFixture } from './helpers/inventory-writer-integration-fixture.mjs';
import { createMenuCosts } from '../lib/pos/menu-cost.ts';

const stubs = new Map([['server-only', {}], ['@/lib/supabase/server', {}]]);
const { evaluateInventoryDeductionPreview } = load('lib/sales/inventory-deduction-preview.ts', stubs);
const { readCostSetChildren } = load('lib/pos/mapping-catalog.ts', stubs);
const product = (id, item_code, children) => ({
  id, item_code, pos_item_id: `p${id}`, item_name: item_code, is_active: true,
  raw_json: children ? { Children: children } : {},
});
const child = (id, code, Quantity = 1) => ({ Id: `p${id}`, Code: code, Quantity });
const bar = product(1, 'T2');
const kitchen = product(2, 'J7');
const set = product(3, 'CB4', [child(2, 'J7')]);
const mapping = (id, pos_product_id, mapping_type, pos_option_id = null) => ({
  id, pos_product_id, mapping_type, pos_option_id, mapping_version: 1, is_active: true,
  target_type: pos_option_id === null ? 'product' : 'option',
});
const recipe = (id, mapping_id, inventory_item_id, quantity_per_pos_unit) => ({
  id, mapping_id, inventory_item_id, quantity_per_pos_unit, is_active: true, is_required: true, version: 1,
});
const line = (id, menu, quantity, optionId, parent) => ({
  id, receipt_id: 1, ref_detail_id: String(id), parent_ref_detail_id: parent ? String(parent) : null,
  item_id: menu.pos_item_id, item_code: menu.item_code, item_name: menu.item_name, quantity,
  ref_detail_type: optionId ? 2 : 1, is_option: Boolean(optionId),
  raw_json: optionId ? { InventoryItemAdditionID: optionId } : {},
});
function preview(lines) {
  const businessDate = '2026-12-27';
  return evaluateInventoryDeductionPreview({ businessDateFrom: businessDate, businessDateTo: businessDate }, {
    receipts: [{ id: 1, source: 'cukcuk', ref_id: 'receipt', business_date: businessDate, payment_status: 3 }],
    lines, products: [bar, kitchen, set], payments: [], kegTrackingMappings: [], activeKegSessions: [], appliedDeductions: [],
    mappings: [mapping(1, 1, 'ignore'), mapping(2, 1, 'recipe', 'gin-a'), mapping(3, 1, 'recipe', 'gin-b'),
      mapping(4, 2, 'recipe'), mapping(5, 2, 'recipe', 'spicy'), mapping(6, 2, 'recipe', 'cheese'), mapping(7, 3, 'combo')],
    recipes: [recipe(1, 2, 1, 1), recipe(2, 3, 2, 1), recipe(3, 4, 3, 2), recipe(4, 5, 3, 0.5), recipe(5, 6, 4, 1)],
    inventoryRows: [1, 2, 3, 4].map(id => ({ id, quantity: 100, item_name: String(id) })),
  }, { receiptLocalStock: true }).receipts[0];
}
const deductions = receipt => receipt.lines.flatMap(row => row.deductions.map(item => [item.inventoryItemId, item.deductQuantity]));

test('current Writer preview uses only present option lines and their own quantities', () => {
  const parent = line(1, bar, 3);
  assert.deepEqual(deductions(preview([parent, line(2, bar, 2, 'gin-b', 1)])), [[2, 2]]);
  assert.deepEqual(deductions(preview([parent, line(2, bar, 2, 'gin-b', 1), line(3, bar, 1, 'gin-a', 1)])), [[2, 2], [1, 1]]);
  const missing = preview([parent]);
  assert.equal(missing.status, 'skipped');
  assert.deepEqual(deductions(missing), []);
  assert.deepEqual(deductions(preview([line(2, bar, 2, 'gin-b', 99)])), [[2, 2]], 'option parent link is not validated by the preview');
  assert.deepEqual(deductions(preview([parent, line(2, bar, 2, 'historical', 1)])), []);
});

test('current Writer preview combines shared stock and expands set parents without resolving child options', () => {
  const parent = line(1, kitchen, 2);
  assert.deepEqual(deductions(preview([parent, line(2, kitchen, 1, 'spicy', 1), line(3, kitchen, 2, 'cheese', 1)])), [[3, 4], [3, 0.5], [4, 2]]);
  const bundle = line(4, set, 2);
  assert.deepEqual(deductions(preview([bundle])), [[3, 4]], 'set expansion uses the base child only');
  assert.deepEqual(deductions(preview([bundle, parent])), [[3, 4], [3, 4]], 'an independent child sales line can add another deduction');
});

test('the isolated sales_db_v1 apply records both base and option usage of the same item', { timeout: 30000 }, async () => {
  const cluster = await startPushCluster('pos-variants-writer', { bare: true });
  const db = { exec: sql => cluster.admin.query(sql), query: (sql, args) => cluster.admin.query(sql, args) };
  try {
    await db.exec('create role postgres superuser nologin; set role postgres');
    await writerFixture(db);
    await db.exec(`
      insert into pos_item_mappings values(4,'J7','recipe',true,1,null,1,false),
        (5,'J7::option::spicy','recipe',true,1,null,1,false);
      insert into pos_item_mapping_recipes values(3,4,2,true,1,2),(4,5,2,true,1,0.5);
    `);
    const candidate = await posCandidate(db);
    const actual = preview([line(1, kitchen, 2), line(2, kitchen, 1, 'spicy', 1)]);
    const [base, option] = actual.lines.flatMap(row => row.deductions);
    await db.query(`
      update pos_inventory_deductions set pos_item_code='J7', mapping_id=4, mapping_type='recipe',
        inventory_item_id=2, recipe_id=3, mapping_snapshot='{"mappingVersion":1,"recipeVersion":1}',
        quantity_sold=2, deduct_quantity_per_unit=2, deduct_quantity_total=$1, deduct_quantity=$1
      where batch_id=$2`, [base.deductQuantity, candidate.batch]);
    const optionLine = (await db.query(`
      insert into pos_sales_receipt_lines(receipt_id,receipt_ref_id,item_code,item_name,quantity,unit_price,payment_status,is_canceled,raw_json)
      values(10,'ref-10','J7','Spicy',1,0,3,false,'{"InventoryItemAdditionID":"spicy"}') returning id`)).rows[0].id;
    await db.query(`
      insert into pos_inventory_deductions(receipt_id,invoice_ref_id,batch_id,batch_receipt_id,receipt_line_id,
        pos_item_code,pos_item_name,mapping_id,mapping_type,recipe_id,inventory_item_id,operation_type,status,
        flow_version,business_date,mapping_snapshot,inventory_affecting_hash,amount_hash,idempotency_key,
        quantity_sold,deduct_quantity_per_unit,deduct_quantity_total,deduct_quantity)
      select receipt_id,invoice_ref_id,batch_id,batch_receipt_id,$1,'J7','Spicy',5,'recipe',4,2,operation_type,status,
        flow_version,business_date,mapping_snapshot,inventory_affecting_hash,amount_hash,$2,1,0.5,$3,$3
      from pos_inventory_deductions where batch_id=$4`, [optionLine, randomUUID(), option.deductQuantity, candidate.batch]);
    await applyPos(db, candidate);
    assert.equal(Number((await db.query('select quantity from inventory where id=2')).rows[0].quantity), 15.5);
    assert.deepEqual((await db.query("select deduct_quantity_total from pos_inventory_deductions where inventory_item_id=2 and status='applied' order by recipe_id")).rows
      .map(row => Number(row.deduct_quantity_total)), [4, 0.5]);
  } finally {
    await cluster.stop();
  }
});

test('strict set cost gives partial cost without inventing a quantity, identity, or selected option', () => {
  const pizza = product(4, 'A5');
  const nested = product(5, 'CB2', [child(4, 'A5')]);
  const unavailable = { ...product(6, 'B1-CB'), is_active: false };
  const source = product(7, 'CB1', [
    child(4, 'A5', 2), child(2, 'J7'), child(55, 'A5'), child(5, 'CB2'),
    child(1, 'T2', false), child(6, 'B1-CB'), child(7, 'CB1'), child(3, 'CB4'), child(3, 'CB4'),
  ]);
  const products = [bar, kitchen, set, pizza, nested, unavailable, source];
  const menus = products.filter(p => p.is_active).map(p => ({
    id: p.id, code: p.item_code, name: p.item_name, options: p.id === kitchen.id ? [{ id: 'spicy' }] : [],
    children: readCostSetChildren(p, products), strictSet: Boolean(p.raw_json.Children),
  }));
  const inventory = [{ id: 1, unit: 'kg', price: 1000, isActive: true, priceDate: '2026-12-27' }];
  const recipes = [{ productId: 4, optionId: null, kind: 'recipe', lines: [{ inventoryItemId: 1, quantity: 0.125, unit: 'kg' }] }];
  const result = createMenuCosts({ menus, inventory, recipes, mappings: [], kegs: [] }).evaluate(source.id);
  assert.deepEqual([result.total, result.known, result.level], [null, 250, 'partial']);
  assert.deepEqual(result.children.map(row => row.issue), [undefined, 'options', 'identity', 'nested', 'quantity', 'inactive', 'nested', 'nested', 'nested']);
  menus.find(menu => menu.id === source.id).children = readCostSetChildren(product(7, 'CB1', [child(4, 'A5'), child(4, 'A5')]), products);
  const duplicate = createMenuCosts({ menus, inventory, recipes, mappings: [], kegs: [] }).evaluate(source.id);
  assert.deepEqual(duplicate.children.map(row => row.issue), ['duplicate', 'duplicate']);
  assert.deepEqual([duplicate.total, duplicate.known, duplicate.level], [null, 0, 'unavailable']);
});

test('source sets fail closed through the new HTTP API and the installed guard also protects old callers', async () => {
  const f = await costRecipeFixture();
  try {
    await f.admin.query(MIGRATION);
    await f.admin.query("update pos_item_mappings set mapping_type='ignore' where pos_product_id=3");
    const request = { productId: 3, optionId: null, expectedVersion: 0, requestId: randomUUID(),
      note: 'set', lines: [{ inventoryItemId: 2, quantity: 1, unit: 'g' }] };
    assert.deepEqual(await post(f.listRoute, request), { http: 409, ok: false, code: 'COST_RECIPE_SET' });
    const args = { p_target_type: 'product', p_pos_product_id: 3, p_pos_option_id: '', p_expected_version: 0,
      p_request_id: request.requestId, p_lines: request.lines, p_note: request.note, p_actor_user_id: 1 };
    await f.admin.query(readFileSync('supabase/migrations/20270101063045_pos_cost_set_parent_guard.sql', 'utf8'));
    const denied = await f.rpc('pos_save_cost_recipe_v1', args);
    assert.equal(denied.error?.message, 'COST_RECIPE_SET');
    assert.equal((await f.admin.query('select count(*) from pos_cost_recipes')).rows[0].count, 0);
    await f.admin.query('begin');
    try {
      await f.admin.query("update pos_products set raw_json='{\"Children\":[{\"Id\":\"p2\",\"Quantity\":1}]}' where id=1");
      assert.deepEqual(await post(f.listRoute, { ...request, productId: 1, requestId: randomUUID() }),
        { http: 409, ok: false, code: 'COST_RECIPE_CONFLICT' });
    } finally {
      await f.admin.query('rollback');
    }

    const normal = await post(f.listRoute, { ...request, productId: 1, requestId: randomUUID() });
    assert.equal(normal.http, 200);
    const option = await post(f.listRoute, { ...request, productId: 2, optionId: 'ice', requestId: randomUUID() });
    assert.equal(option.http, 200, 'zero selling price does not prevent a recipe');
    assert.equal((await post(f.listRoute, { ...request, productId: 2, optionId: 'gone', requestId: randomUUID() })).http, 404);
    assert.equal((await f.admin.query("select count(*) from pos_cost_recipes where pos_product_id=3")).rows[0].count, 0);
  } finally {
    await f.cluster.stop();
  }
});
