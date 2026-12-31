// BABA-POS-MAPPING-RENEWAL-01-P1: cost arithmetic, unit conversion and "never look certain when it is not".
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createMenuCosts, evaluateLines, menuOptions, menuStatus, toManagedQuantity, unitChoices } from '../lib/pos/menu-cost.ts';
import { connectionQuantity, connectionUnits, displayConnectionQuantity, menuConnection, previewConnection } from '../lib/pos/menu-connection.ts';
import { createMenuDeduction } from '../lib/pos/menu-deduction.ts';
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
const recipe = (id, productId, lines, over = {}) => ({ id, kind: 'recipe', targetType: 'product', productId, optionId: null, version: 1, note: null, savedAt: '', savedBy: '', verifiedAt: null, verifiedBy: null, verifiedUnitCost: null,
  lines: lines.map(([inventoryItemId, quantity, unit]) => ({ inventoryItemId, quantity, unit, itemUnit: byId.get(inventoryItemId).unit, itemContentQuantity: byId.get(inventoryItemId).contentQuantity, itemContentUnit: byId.get(inventoryItemId).contentUnit })), ...over });
// Verified at today's prices of the fixture.
const asVerified = row => ({ ...row, verifiedAt: '2026-12-26T00:00:00Z', verifiedUnitCost: 1, lines: row.lines.map(line => ({ ...line, verifiedUnitPrice: byId.get(line.inventoryItemId).price })) });
const make = over => createMenuCosts({ storage: 'ready', salesFrom: '', salesThrough: '', menus: [], inventory, mappings: [], kegs: [], recipes: [], sales: [], ...over });
const short = value => [value.status, value.basis, value.level, value.total === null ? null : Math.round(value.total), value.reason];

test('A1 classification uses active inventory, mapping shape and package evidence', () => {
  const product = menu(1, { code: 'W5' });
  const direct = mapping(1, 'direct', { active: true, targetType: 'product', inventoryItemId: 1,
    multiplier: 0.0714, sourceQuantity: 50, sourceUnit: 'ml', sourcePackageQuantity: 700, sourcePackageUnit: 'ml' });
  const manual = mapping(1, 'manual', { active: true, targetType: 'product' });
  const kegLink = { productId: 1, inventoryItemId: 9, quantity: 2700, unit: 'ml' };
  const classify = (patch = {}, target = product) => menuConnection(target, createMenuDeduction({
    menus: [target], inventory, mappings: [direct], kegs: [], deductionLegacyCodes: [], ...patch,
  }));
  assert.equal(classify().status, 'direct');
  assert.equal(classify({ inventory: [] }).status, 'review');
  assert.equal(classify({ inventory: [{ ...gin, isActive: false }] }).status, 'review');
  assert.equal(classify({ inventory: [{ ...gin, unit: 'L' }] }).status, 'review');
  assert.equal(classify({ mappings: [direct, { ...direct }] }).status, 'review');
  assert.equal(classify({ mappings: [{ ...direct, active: false }] }).status, 'review');
  assert.equal(classify({ mappings: [{ ...direct, archived: true }] }), null);
  assert.equal(classify({ mappings: [], kegs: [kegLink] }).status, 'review');
  assert.equal(classify({ mappings: [manual], kegs: [kegLink, kegLink] }).status, 'review');
  assert.equal(classify({ mappings: [manual], kegs: [{ ...kegLink, quantity: 0 }] }).status, 'review');
  assert.equal(classify({ mappings: [manual], kegs: [kegLink] }).status, 'keg');
  assert.equal(classify({ mappings: [] }), null);
  assert.equal(classify({}, { ...product, options: [{ id: 'shot' }] }), null);
  assert.equal(classify({}, { ...product, children: [{ productId: 2 }] }), null);
});

test('A1-FIX-02 the production mix of 30 fractional direct links matches only canonical stored quantities', () => {
  // Observed with a read-only production aggregate. Names and IDs are synthetic.
  const shapes = [[30, 700, 0.0429, 1], [50, 700, 0.0714, 20], [50, 750, 0.0667, 9]];
  let id = 1000;
  for (const [quantity, pack, stored, count] of shapes) for (let i = 0; i < count; i++) {
    const product = menu(id, { code: i === 0 ? 'W5' : i === 1 ? 'W6' : `P${id}` });
    const stock = { ...gin, contentQuantity: pack };
    const direct = mapping(id, 'direct', { active:true, targetType:'product', inventoryItemId:stock.id, codeSnapshot:product.code,
      multiplier:stored, sourceQuantity:quantity, sourceUnit:'ml', sourcePackageQuantity:pack, sourcePackageUnit:'ml' });
    const classify = (stockRows = [stock], mappings = [direct]) => createMenuDeduction({
      menus:[product], inventory:stockRows, mappings, kegs:[], deductionLegacyCodes:[],
    }).statusFor(product);
    assert.equal(classify(), 'direct');
    assert.equal(classify([{ ...stock, contentQuantity: pack + 1 }]), 'review');
    assert.equal(classify([{ ...stock, isActive: false }]), 'review');
    assert.equal(classify([stock], [{ ...direct, connectionManagedUnit: 'Kg' }]), 'review');
    assert.equal(classify([stock], [{ ...direct, multiplier: stored + 0.0001 }]), 'review');
    assert.equal(classify([stock], [{ ...direct, sourcePackageUnit: null }]), 'review');
    assert.equal(classify([stock], [{ ...direct, sourceQuantity: null }]), 'review');
    assert.equal(classify([stock], [{ ...direct, codeSnapshot: 'OTHER' }]), 'review');
    assert.equal(classify([stock], [direct, direct]), 'review');
    assert.equal(classify([]), 'review');
    id++;
  }
  assert.equal(id, 1030);
});

test('A1 decimal input and unit previews preserve quantities without silently repairing invalid text', () => {
  assert.equal(displayConnectionQuantity('20000'), '20,000');
  assert.equal(connectionQuantity('12,34'), 12.34);
  assert.equal(connectionQuantity('1,234.567'), 1234.567);
  assert.equal(displayConnectionQuantity('1234.5670'), '1,234.5670');
  for (const value of ['', '0', '-1', '20,000', '001.3.5', '1e9', 'NaN', '9007199254740993', '1.234567890123456789']) {
    assert.equal(connectionQuantity(value), null, value);
  }
  assert.equal(previewConnection(gin, 45, 'ml', byId).managed, previewConnection(gin, 0.045, 'L', byId).managed);
  near(previewConnection(gin, 50, 'ml', byId).managed, 50 / 700);
  near(previewConnection({ ...gin, contentQuantity: 750 }, 50, 'ml', byId).managed, 50 / 750);
  assert.deepEqual(connectionUnits(keg, 'keg'), ['ml']);
  assert.deepEqual(connectionUnits(gin, 'keg'), []);
});

test('recipe status: registered is not verified, a lost price opens the cost, a lost item opens the recipe', () => {
  const recipes = [recipe(1, 1, [[2, 100, 'g']]), asVerified(recipe(2, 2, [[2, 100, 'g']])), asVerified(recipe(3, 3, [[2, 100, 'g'], [4, 1, 'kg']])), asVerified(recipe(4, 4, [[6, 1, 'kg']])), asVerified(recipe(5, 5, []))];
  const costs = make({ menus: [1, 2, 3, 4, 5].map(id => menu(id)), recipes });
  assert.deepEqual([1, 2, 3, 4, 5].map(id => short(costs.evaluate(id))), [
    ['draft', 'cost_recipe', 'estimate', 2500, null], ['verified', 'cost_recipe', 'verified', 2500, null], ['verified', 'cost_recipe', 'partial', null, null],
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
    mappings: [mapping(1, 'combo'), mapping(4, 'combo'), mapping(5, 'combo')], recipes: [asVerified(recipe(1, 2, [[2, 100, 'g']])), asVerified(recipe(2, 3, [[3, 1, 'Quả']])), asVerified(recipe(3, 1, [[1, 1, 'Chai']]))] };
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
  assert.equal(costs.evaluate(1).reason, 'option_unconfirmed'); assert.equal(menuStatus(costs, costs.menuById.get(1)), 'none');
  near(costs.evaluate(1, 'jack').total, 380000 * 45 / 700); near(costs.evaluate(2).total, 25000);
  const done = make({ ...data, recipes: [{ ...asVerified(recipe(1, 1, [[1, 45, 'ml']])), targetType: 'option', optionId: 'jack' }] });
  assert.equal(menuStatus(done, done.menuById.get(1)), 'partly_verified', 'the option "ice" has no basis yet'); assert.equal(done.evaluate(1).total, null);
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

test('a price change keeps the recipe verified and never shows the new cost as the verified one', () => {
  const recipes = [{ ...asVerified(recipe(1, 1, [[2, 1, 'kg'], [3, 1, 'Quả']])), verifiedUnitCost: 28000 }];
  const at = change => make({ menus: [menu(1)], recipes, inventory: inventory.map(row => ({ ...row, ...change[row.id] })) }).evaluate(1);
  assert.deepEqual(short(at({})), ['verified', 'cost_recipe', 'verified', 28000, null]);
  const now = at({ 2: { price: 50000 } }); assert.deepEqual(short(now), ['verified', 'cost_recipe', 'current', 53000, null]); assert.equal(now.recipe.verifiedUnitCost, 28000);
  assert.deepEqual(short(at({ 2: { price: 24000 }, 3: { price: 4000 } })), ['verified', 'cost_recipe', 'current', 28000, null], 'the same sum from other prices');
  assert.deepEqual(short(at({ 2: { price: null } })), ['verified', 'cost_recipe', 'partial', null, null]);
  assert.deepEqual(short(at({ 2: { contentQuantity: 1000, contentUnit: 'g' } })), ['needs_fix', 'cost_recipe', 'partial', null, null]);
});

test('every option counts: one open option keeps a menu from being fully verified', () => {
  const options = ['a', 'b', 'c'].map(id => ({ id, name: id, group: 'g', price: 1 })), own = asVerified(recipe(9, 1, [[2, 1, 'kg']]));
  const opt = (id, optionId, ok = true) => ({ ...(ok ? asVerified : row => row)(recipe(id, 1, [[2, 1, 'kg']])), targetType: 'option', optionId });
  const status = (recipes, mappings = [mapping(1, 'ignore'), mapping(1, 'recipe', { optionId: 'a' })]) => { const costs = make({ menus: [menu(1, { options })], recipes, mappings }); return menuStatus(costs, costs.menuById.get(1)); };
  assert.equal(status([opt(1, 'a')]), 'partly_verified'); assert.equal(status([opt(1, 'a'), opt(2, 'b', false), opt(3, 'c')]), 'partly_verified'); assert.equal(status([opt(1, 'a'), opt(2, 'b'), opt(3, 'c')]), 'partly_verified', 'excluded from the deduction does not settle the menu itself');
  assert.equal(status([own]), 'partly_verified'); assert.equal(status([own], [mapping(1, 'recipe')]), 'partly_verified', 'options without any link'); assert.equal(status([own, opt(1, 'a'), opt(2, 'b'), opt(3, 'c')]), 'verified');
  assert.equal(status([opt(1, 'a'), opt(2, 'b'), opt(3, 'c')], [mapping(1, 'recipe')]), 'partly_verified', 'the menu itself is still open'); assert.equal(status([opt(1, 'a', false)]), 'draft');
  const costs = make({ menus: [menu(1, { options })], recipes: [own, opt(1, 'a')] }); assert.equal(menuOptions(costs, costs.menuById.get(1)).length, 3); near(costs.evaluate(1).total, 25000);
});

test('sets give the same answer in every order; nested, circular and unknown items stay open', () => {
  const child = (productId, quantity = 1) => ({ productId, name: `c${productId}`, quantity });
  const sets = { 1: [child(6), child(2)], 2: [child(6)], 3: [child(4)], 4: [child(3)], 5: [child(5), child(6)], 7: [child(6), child(6, 2)], 8: [child(6), child(99)], 9: [child(6, 0)], 10: [] };
  const data = { menus: [menu(6), ...Object.entries(sets).map(([id, children]) => menu(Number(id), { children }))], mappings: Object.keys(sets).map(id => mapping(Number(id), 'combo')), recipes: [asVerified(recipe(1, 6, [[2, 1, 'kg']]))] };
  const ids = data.menus.map(row => row.id), run = order => { const costs = make(data); for (const id of order) costs.evaluate(id); return Object.fromEntries(ids.map(id => [id, short(costs.evaluate(id))])); };
  const base = run([]); for (let i = 0; i < ids.length; i++) { const turned = [...ids.slice(i), ...ids.slice(0, i)]; assert.deepEqual(run(turned), base); assert.deepEqual(run(turned.toReversed()), base); }
  assert.deepEqual(base[2], ['verified', 'combo', 'verified', 25000, null]); assert.deepEqual(base[1], ['draft', 'combo', 'partial', null, 'set_incomplete'], 'a set inside a set'); assert.equal(make(data).evaluate(1).children[1].cost.reason, 'set_nested'); near(make(data).evaluate(1).known, 25000);
  for (const id of [3, 4, 5, 8, 9, 10]) assert.equal(base[id][3], null, `set ${id}`); near(base[7][3], 75000);
});

test('unmatched sales are listed and never read as "not sold"', () => {
  const sale = (kind, posItemId, code, name, amount) => ({ kind, posItemId, code, name, quantity: 1, amount });
  const costs = make({ menus: [menu(1), menu(2), menu(3), menu(4, { posItemId: null }), menu(5)], sales: [sale('item', 'p1', 'M1', 'menu 1', 100), sale('item', 'old', 'm2', 'x', 200), sale('item', null, null, 'Menu 3', 300), sale('custom', null, null, 'menu 5', 400), sale('unlinked_option', null, 'M5', 'o', 500)] });
  assert.deepEqual([1, 2, 3, 4, 5].map(id => costs.saleOf(costs.menuById.get(id))), [{ quantity: 1, amount: 100, uncertain: false }, { quantity: 0, amount: 0, uncertain: true }, { quantity: 0, amount: 0, uncertain: true }, { quantity: 0, amount: 0, uncertain: true }, null]);
  assert.equal(costs.unmatchedSales.reduce((sum, row) => sum + row.amount, 0), 1400);
});

// Confirmed by an owner or master.
const none = (id, productId, optionId = null) => ({ ...recipe(id, productId, []), kind: optionId ? 'no_extra_cost' : 'option_based', targetType: optionId ? 'option' : 'product', optionId, note: 'r', verifiedAt: '2026-12-26T00:00:00Z', verifiedBy: 'Owner', verifiedUnitCost: optionId ? 0 : null });
const opt = (id, productId, optionId, ok = true) => ({ ...(ok ? asVerified : row => row)(recipe(id, productId, [[2, 1, 'kg']])), targetType: 'option', optionId });
const list = (...ids) => ids.map(id => ({ id, name: id, group: 'g', price: 0 }));

test('an option costs 0 only by confirmation: not for being free, excluded, empty, unpriced, out of stock or inactive', () => {
  const recipes = [none(1, 1, 'ok'), { ...opt(2, 1, 'cleared'), lines: [], verifiedAt: null }, { ...none(3, 1, 'unsigned'), verifiedAt: null }, { ...recipe(4, 1, [[4, 1, 'kg']]), optionId: 'unpriced' }, { ...recipe(5, 1, [[6, 1, 'kg']]), optionId: 'inactive' }];
  const costs = make({ menus: [menu(1, { options: list('ok', 'free', 'excluded', 'cleared', 'unsigned', 'unpriced', 'inactive', 'emptylink') })], recipes, mappings: [mapping(1, 'ignore', { optionId: 'excluded' }), mapping(1, 'recipe', { optionId: 'emptylink' })] });
  assert.deepEqual(short(costs.evaluate(1, 'ok')), ['verified', 'no_extra_cost', 'verified', 0, null]);
  for (const id of ['free', 'excluded', 'cleared', 'unsigned', 'unpriced', 'inactive', 'emptylink']) { const result = costs.evaluate(1, id); assert.equal(result.total, null, id); assert.notEqual(result.status, 'verified', id); }
  const changed = make({ menus: [menu(1, { options: list('ok') })], recipes: [opt(1, 1, 'ok', false)] }).evaluate(1, 'ok'); assert.deepEqual([changed.status, Math.round(changed.total)], ['draft', 25000]);
});

test('a stock link that names an ingredient, or a set, refutes the confirmation', () => {
  const costs = make({ menus: [menu(1, { options: list('a', 'b') }), menu(2, { options: list('a') }), menu(3, { options: list('a') })], recipes: [none(1, 1, 'a'), none(2, 2, 'a'), none(3, 2), none(4, 3)],
    mappings: [mapping(1, 'direct', { optionId: 'a', inventoryItemId: 1 }), mapping(2, 'combo')], kegs: [{ productId: 3, inventoryItemId: 9, quantity: 330, unit: 'ml' }] });
  assert.deepEqual(short(costs.evaluate(1, 'a')), ['needs_fix', 'none', 'unavailable', null, 'ingredients_linked']); assert.deepEqual(short(costs.evaluate(3)), ['needs_fix', 'none', 'unavailable', null, 'ingredients_linked']);
  assert.deepEqual(short(costs.evaluate(2, 'a')), ['needs_fix', 'none', 'unavailable', null, 'set_no_cost']); assert.deepEqual(short(costs.evaluate(2)), ['none', 'combo', 'unavailable', null, 'set_incomplete'], 'the set still counts its items');
});

test('a menu made of its options: verified only when confirmed and every active option is, and never 0', () => {
  const state = (options, recipes, mappings = [mapping(1, 'ignore')]) => { const costs = make({ menus: [menu(1, { options: list(...options) })], recipes, mappings }), result = costs.evaluate(1); return [menuStatus(costs, costs.menuById.get(1)), result.level, result.total, result.reason]; };
  const all = [opt(1, 1, 'a'), opt(2, 1, 'b')], by = ['by_option', null, 'option_based'];
  assert.equal(state(['a', 'b'], all)[0], 'partly_verified', 'the menu itself is not confirmed');
  assert.deepEqual(state(['a', 'b'], [...all, none(9, 1)]), ['verified', ...by]); assert.deepEqual(state(['a', 'b', 'new'], [...all, none(9, 1)]), ['partly_verified', ...by], 'a new option opens it again');
  assert.deepEqual(state(['a', 'b', 'c'], [...all, none(3, 1, 'c'), none(9, 1)]), ['verified', ...by]); assert.deepEqual(state(['a', 'b'], [all[0], opt(2, 1, 'b', false), none(9, 1)]), ['partly_verified', ...by]);
  assert.deepEqual(state(['c'], [none(3, 1, 'c'), none(9, 1)]), ['needs_fix', 'unavailable', null, 'option_based_empty'], 'nothing would cost anything'); assert.deepEqual(state([], [none(9, 1)]), ['needs_fix', 'unavailable', null, 'option_based_empty']);
  // An ordinary menu with its own recipe and a confirmed option.
  assert.equal(state(['c'], [asVerified(recipe(1, 1, [[2, 1, 'kg']])), none(3, 1, 'c')], [])[0], 'verified');
  // In a set it is not known which option is chosen.
  const sets = make({ menus: [menu(1, { options: list('a') }), menu(2), menu(3, { children: [{ productId: 1, name: 'x', quantity: 1 }, { productId: 2, name: 'y', quantity: 1 }] })], mappings: [mapping(3, 'combo')], recipes: [opt(1, 1, 'a'), none(9, 1), asVerified(recipe(2, 2, [[2, 1, 'kg']]))] });
  assert.deepEqual(short(sets.evaluate(3)), ['draft', 'combo', 'partial', null, 'set_incomplete']);
});
