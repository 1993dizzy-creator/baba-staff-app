// BABA-POS-MAPPING-RENEWAL-01-P1: cost arithmetic, unit conversion and "never look certain when it is not".
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createMenuCosts, evaluateLines, menuStatus, toManagedQuantity, unitChoices } from '../lib/pos/menu-cost.ts';
import { menuCostText } from '../lib/text/menu-cost.ts';

const item = (id, unit, price, over = {}) => ({ id, name: `item ${id}`, nameVi: null, code: null, part: 'kitchen', unit, price, contentQuantity: null, contentUnit: null, isActive: true, priceDate: '2026-12-01', ...over });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} vs ${b}`);
const gin = item(1, 'Chai', 380000, { contentQuantity: 700, contentUnit: 'ml', part: 'bar', priceDate: '2026-11-20' });
const flour = item(2, 'Kg', 25000), lime = item(3, 'Quả', 3000), noPrice = item(4, 'Kg', null), zero = item(5, 'Kg', 0);
const off = item(6, 'Kg', 10000, { isActive: false }), gelatin = item(7, 'g', 3000, { contentQuantity: 2.5, contentUnit: 'g' });
const butter = item(8, 'Kg', 109000, { contentQuantity: 1000, contentUnit: 'g' }), keg = item(9, 'Keg', 2350000, { contentQuantity: 20000, contentUnit: 'ml' });
const twin = item(10, 'Gói', 90000, { name: 'item 2', contentQuantity: 220, contentUnit: 'g' });
const inventory = [gin, flour, lime, noPrice, zero, off, gelatin, butter, keg, twin];
const byId = new Map(inventory.map(row => [row.id, row]));
const cost = lines => evaluateLines(lines.map(([inventoryItemId, quantity, unit]) => ({ inventoryItemId, quantity, unit })), byId);

test('one ingredient and several ingredients, with ml, g, kg, L, package and counted units', () => {
  near(cost([[1, 50, 'ml']]).total, 380000 * 50 / 700);
  near(cost([[1, 0.05, 'L']]).total, 380000 * 50 / 700);
  near(cost([[2, 150, 'g'], [1, 30, 'ml'], [3, 0.5, 'Quả']]).total, 25000 * 0.15 + 380000 * 30 / 700 + 1500);
  near(cost([[2, 0.1, 'kg'], [8, 12.5, 'g']]).total, 2500 + 109000 * 0.0125);
  near(cost([[1, 1, 'Chai']]).total, 380000);
  near(cost([[2, 0.3, 'g']]).total, 7.5);
  near(toManagedQuantity(500, 'ml', item(1, 'Lít', 1)), 0.5);
  assert.deepEqual(unitChoices(gin), ['Chai', 'ml', 'L']); assert.deepEqual(unitChoices(flour), ['g', 'kg']); assert.deepEqual(unitChoices(lime), ['Quả']);
  assert.equal(cost([[2, 1, 'g'], [1, 1, 'ml']]).oldestPriceDate, '2026-11-20');
});

test('a problem in one ingredient leaves a partial sum and no total', () => {
  for (const [line, issue] of [[[4, 1, 'kg'], 'missing_price'], [[5, 1, 'kg'], 'missing_price'], [[6, 1, 'kg'], 'inactive_item'], [[3, 5, 'g'], 'unit_mismatch'],
    [[2, 5, 'ml'], 'unit_mismatch'], [[7, 1, 'g'], 'package_conflict'], [[99, 1, 'g'], 'missing_item'], [[2, 0, 'g'], 'invalid_quantity'], [[2, Number.NaN, 'g'], 'invalid_quantity'], [[1, 1, 'ml'], 'duplicate_item']]) {
    const result = cost([[1, 70, 'ml'], line]);
    assert.equal(result.lines[1].issue, issue); assert.equal(result.total, null); assert.ok(result.known >= 38000); assert.equal(result.issueCount, 1);
  }
  assert.equal(cost([]).total, null);
});

test('items with the same name are told apart by id', () => {
  near(cost([[2, 220, 'g']]).total, 5500); near(cost([[10, 220, 'g']]).total, 90000);
});

test('a changed package or unit asks for the amount again', () => {
  const saved = { inventoryItemId: 1, quantity: 50, unit: 'ml', itemUnit: 'Chai', itemContentQuantity: 700, itemContentUnit: 'ml' };
  assert.equal(evaluateLines([saved], byId).lines[0].issue, null);
  const result = evaluateLines([saved], new Map([[1, { ...gin, contentQuantity: 750 }]]));
  assert.equal(result.lines[0].issue, 'conversion_changed'); assert.equal(result.total, null);
});

const menu = (id, over = {}) => ({ id, posItemId: `p${id}`, code: `M${id}`, name: `menu ${id}`, nameVi: null, category: 'c', price: 100000, options: [], children: [], ...over });
const mapping = (productId, type, over = {}) => ({ productId, optionId: null, type, inventoryItemId: null, multiplier: 1, sourceQuantity: null, sourceUnit: null, rows: [], ...over });
const recipe = (id, productId, lines, over = {}) => ({ id, targetType: 'product', productId, optionId: null, version: 1, note: null, savedAt: '', savedBy: '', verifiedAt: null, verifiedBy: null, verifiedUnitCost: null,
  lines: lines.map(([inventoryItemId, quantity, unit]) => ({ inventoryItemId, quantity, unit, itemUnit: byId.get(inventoryItemId).unit, itemContentQuantity: byId.get(inventoryItemId).contentQuantity, itemContentUnit: byId.get(inventoryItemId).contentUnit })), ...over });
const verified = { verifiedAt: '2026-12-26T00:00:00Z' };
const make = over => createMenuCosts({ storage: 'ready', salesFrom: '', salesThrough: '', menus: [], inventory, mappings: [], kegs: [], recipes: [], sales: [], ...over });
const short = value => [value.status, value.basis, value.level, value.total === null ? null : Math.round(value.total), value.reason];

test('recipe status: registered is not verified, and verified falls back when a price or item is lost', () => {
  const recipes = [recipe(1, 1, [[2, 100, 'g']]), recipe(2, 2, [[2, 100, 'g']], verified), recipe(3, 3, [[2, 100, 'g'], [4, 1, 'kg']], verified), recipe(4, 4, [[6, 1, 'kg']], verified), recipe(5, 5, [], verified)];
  const costs = make({ menus: [1, 2, 3, 4, 5].map(id => menu(id)), recipes });
  assert.deepEqual([1, 2, 3, 4, 5].map(id => short(costs.evaluate(id))), [
    ['draft', 'cost_recipe', 'estimate', 2500, null], ['verified', 'cost_recipe', 'verified', 2500, null], ['needs_fix', 'cost_recipe', 'partial', null, null],
    ['needs_fix', 'cost_recipe', 'partial', null, null], ['none', 'none', 'unavailable', null, 'unmapped']]);
});

test('existing links give an estimate at most: direct, bottle share, keg, tracked-only recipe', () => {
  const costs = make({ menus: [1, 2, 3, 4, 5, 6, 7].map(id => menu(id)), mappings: [mapping(1, 'direct', { inventoryItemId: 1 }),
    mapping(2, 'direct', { inventoryItemId: 1, multiplier: 0.0714, sourceQuantity: 50, sourceUnit: 'ml' }), mapping(3, 'manual'),
    mapping(4, 'recipe', { rows: [{ inventoryItemId: 1, quantity: 0.0714, sourceQuantity: 50, sourceUnit: 'ml' }] }), mapping(5, 'recipe'), mapping(6, 'direct', { inventoryItemId: 9, multiplier: 0.0165 }), mapping(7, 'direct', { inventoryItemId: 4 })],
  kegs: [{ productId: 3, inventoryItemId: 9, quantity: 330, unit: 'ml' }, { productId: 6, inventoryItemId: 9, quantity: 330, unit: 'ml' }] });
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(id => short(costs.evaluate(id))), [
    ['none', 'direct', 'estimate', 380000, null], ['none', 'direct', 'estimate', Math.round(380000 * 50 / 700), null], ['none', 'keg', 'estimate', Math.round(2350000 * 330 / 20000), null],
    ['none', 'deduction_recipe', 'partial', null, 'deduction_only'], ['none', 'deduction_recipe', 'unavailable', null, 'no_ingredients'],
    ['none', 'keg', 'unavailable', null, 'keg_overlap'], ['none', 'direct', 'unavailable', null, null]]);
});

test('a free cocktail, an excluded menu and a manual menu never cost 0', () => {
  const costs = make({ menus: [menu(1, { price: 0 }), menu(2), menu(3), menu(4, { price: 0 })], mappings: [mapping(1, 'ignore'), mapping(2, 'manual'), mapping(4, 'ignore')], recipes: [recipe(1, 4, [[1, 45, 'ml']])] });
  assert.deepEqual([1, 2, 3].map(id => [costs.evaluate(id).total, costs.evaluate(id).known, costs.evaluate(id).reason, menuStatus(costs, costs.menuById.get(id))]),
    [[null, 0, 'excluded', 'excluded'], [null, 0, 'manual', 'none'], [null, 0, 'unmapped', 'none']]);
  near(costs.evaluate(4).total, 380000 * 45 / 700); assert.equal(menuStatus(costs, costs.menuById.get(4)), 'draft');
});

test('a set costs its items once; its own recipe and nested sets are not added', () => {
  const kids = [{ productId: 2, name: 'a', quantity: 1 }, { productId: 3, name: 'b', quantity: 2 }];
  const data = { menus: [menu(1, { children: kids }), menu(2), menu(3), menu(4, { children: [{ productId: 1, name: 'set', quantity: 1 }] }), menu(5, { children: [{ productId: null, name: '?', quantity: 1 }, kids[0]] })],
    mappings: [mapping(1, 'combo'), mapping(4, 'combo'), mapping(5, 'combo')], recipes: [recipe(1, 2, [[2, 100, 'g']], verified), recipe(2, 3, [[3, 1, 'Quả']], verified), recipe(3, 1, [[1, 1, 'Chai']], verified)] };
  const costs = make(data);
  assert.deepEqual(short(costs.evaluate(4)), ['none', 'combo', 'unavailable', null, 'set_incomplete']);
  assert.deepEqual(short(costs.evaluate(1)), ['verified', 'combo', 'verified', 2500 + 2 * 3000, null]);
  assert.deepEqual(short(costs.evaluate(5)), ['draft', 'combo', 'partial', null, 'set_incomplete']);
  const open = make({ ...data, recipes: data.recipes.slice(0, 1) });
  assert.deepEqual(short(open.evaluate(1)), ['draft', 'combo', 'partial', null, 'set_incomplete']);
});

test('options are costed on their own and never added to the menu', () => {
  const options = [{ id: 'jack', name: 'Jack', group: 'g', price: 170000 }, { id: 'ice', name: 'Ice', group: 'g', price: 0 }];
  const data = { menus: [menu(1, { price: 0, options }), menu(2, { options })], mappings: [mapping(1, 'ignore'), mapping(1, 'direct', { optionId: 'jack', inventoryItemId: 1, multiplier: 0.0643, sourceQuantity: 45, sourceUnit: 'ml' }), mapping(2, 'direct', { inventoryItemId: 2 })] };
  const costs = make(data);
  assert.equal(costs.evaluate(1).reason, 'option_based'); assert.equal(menuStatus(costs, costs.menuById.get(1)), 'none');
  near(costs.evaluate(1, 'jack').total, 380000 * 45 / 700); near(costs.evaluate(2).total, 25000);
  const done = make({ ...data, recipes: [{ ...recipe(1, 1, [[1, 45, 'ml']], verified), targetType: 'option', optionId: 'jack' }] });
  assert.equal(menuStatus(done, done.menuById.get(1)), 'verified'); assert.equal(done.evaluate(1).total, null);
});

test('Korean and Vietnamese texts have the same keys, and nothing is left untranslated', () => {
  const keys = (value, path = '') => Object.entries(value).flatMap(([key, child]) => typeof child === 'object' ? keys(child, `${path}${key}.`) : [`${path}${key}`]);
  assert.deepEqual(keys(menuCostText.vi), keys(menuCostText.ko)); assert.doesNotMatch(JSON.stringify(menuCostText.vi), /[가-힣]/);
});

test('separation: cost files never name the deduction writers, and the deduction path never reads cost recipes', () => {
  const read = file => readFileSync(file, 'utf8');
  for (const file of ['lib/pos/menu-cost-server.ts', 'app/api/admin/pos/menu-costs/route.ts', 'app/api/admin/pos/menu-costs/[recipeId]/route.ts']) {
    assert.doesNotMatch(read(file), /\.(insert|update|upsert|delete)\(/); assert.doesNotMatch(read(file), /cukcuk\/|inventory-deduction/);
  }
  for (const file of ['lib/sales/inventory-deduction-preview.ts', 'lib/sales/inventory-deduction-unified-preview.ts', 'lib/sales/inventory-deduction-unified-execute.ts', 'lib/pos/mapping-validation.ts', 'app/api/admin/pos/mappings/route.ts', 'app/api/admin/pos/mappings/[id]/recipes/route.ts']) assert.doesNotMatch(read(file), /cost_recipe|menu-cost/);
});
