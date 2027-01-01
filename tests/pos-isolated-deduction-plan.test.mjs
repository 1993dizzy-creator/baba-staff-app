import assert from 'node:assert/strict';
import test from 'node:test';
import { identifyReceiptOption } from '../lib/pos/isolated-option-identity.ts';
import { planIsolatedDeduction } from '../lib/pos/isolated-deduction-plan.ts';
import { load } from './helpers/extra-work-notification-fixture.mjs';

const { readCostSetChildren } = load('lib/pos/mapping-catalog.ts', new Map([['server-only', {}]]));

// Stored row shape follows the redacted source observation. IDs, recipes and
// quantities below are synthetic, including the assumed approved relations.
const choice = (id = 'canonical', fields = {}) => ({ id, name: 'Same option name', unitPrice: 0, isActive: true, ...fields });
const product = (id = 1, fields = {}) => ({
  id, source: 'cukcuk', pos_item_id: `product-${id}`, item_code: `code-${id}`,
  is_active: true, kind: 'item', options: [choice()], ...fields,
});
const line = (ref, fields = {}) => ({
  receipt_id: 10, source: 'cukcuk', ref_detail_id: ref, parent_ref_detail_id: null,
  item_id: 'product-1', item_code: 'code-1', is_option: false, is_canceled: false,
  is_excluded: false, ref_detail_type: 1, quantity: 2, raw_json: {}, ...fields,
});
const option = (ref = 'child', rawId = 'canonical', quantity = 2, parent = 'parent', fields = {}) => line(ref, {
  parent_ref_detail_id: parent, item_id: null, item_code: null,
  is_option: true, ref_detail_type: 2, quantity,
  raw_json: { ParentID: parent, InventoryItemAdditionID: rawId }, ...fields,
});
const relation = (rawOptionId = 'receipt-option-1', parentPosItemId = 'product-1', fields = {}) => ({
  provider: 'cukcuk', parentPosItemId, rawOptionId, canonicalOptionId: 'canonical',
  catalogSnapshot: { name: 'Same option name', unitPrice: 0 }, version: 2,
  evidence: { kind: 'approved_alias', reference: 'synthetic-review' }, active: true,
  validFrom: '2026-12-01', validThrough: '2026-12-31', ...fields,
});
const stock = (id, fields = {}) => ({ id, isActive: true, unit: 'kg', contentQuantity: null, contentUnit: null, ...fields });
const inventory = [stock(1), stock(2), stock(3, { unit: 'bottle', contentQuantity: 750, contentUnit: 'ml' })];
const recipe = (semantic, quantity, id = 1, unit = 'kg', fields = {}) => ({
  semantic, evidence: 'synthetic kitchen/bar evidence',
  ingredients: [{ inventoryItemId: id, basis: inventory.find(item => item.id === id), quantity, unit }], ...fields,
});
const lifecycle = { intent: 'initial', paymentStatus: 3, canceled: false, previouslyApplied: false, revision: 'v2', expectedRevision: 'v2' };
const evidence = (fields = {}) => ({
  receiptId: 10, source: 'cukcuk', provider: 'cukcuk', businessDate: '2026-12-27', relationVersion: 2,
  inventory, lifecycle, catalog: [product()], lines: [line('parent'), option()], relations: [], ...fields,
});
const proof = (rows, fields = {}) => ({ receiptId: 10, revision: 'v2', parentRef: 'parent', reference: 'synthetic assignment', rows, ...fields });
const bar = {
  kind: 'bar', productId: 1, parentMapping: 'ignore',
  completeServings: [{ optionId: 'canonical', recipe: recipe('complete_serving', 0.1) },
    { optionId: 'other', recipe: recipe('complete_serving', 0.2, 2) }],
};
const kitchen = {
  kind: 'kitchen', productId: 1, base: recipe('base', 0.5),
  increments: [{ optionId: 'canonical', recipe: recipe('increment', 0.25) },
    { optionId: 'other', recipe: recipe('increment', 0.05, 2) }],
};
const resolve = (input) => identifyReceiptOption(input, 'child');
const plan = (input, contract = bar) => planIsolatedDeduction(input, 'parent', contract);
const usage = (input, contract) => {
  const result = plan(input, contract);
  assert.equal(result.status, 'planned', JSON.stringify(result));
  assert.equal(result.scope, 'parent_line');
  return result.usage.map(({ inventoryItemId, quantity }) => [inventoryItemId, quantity]);
};
const held = (input, contract, reason) => assert.deepEqual(plan(input, contract), { status: 'review', reason });

test('canonical identity comes from an exact parent for stored POS and APP row shapes', () => {
  const cases = [
    evidence(),
    ...['manual-receipt-create', 'manual-receipt-edit'].map((origin) => evidence({ source: 'manual', lines: [
      line('parent', { source: 'manual' }), option('child', 'canonical', 2, 'parent', {
        source: 'manual', item_code: origin.endsWith('edit') ? 'code-1' : null,
        raw_json: { source: origin, productId: 1, InventoryItemAdditionID: 'canonical' },
      }),
    ] })),
  ];
  for (const input of cases) {
    const original = structuredClone(input);
    const result = resolve(input);
    assert.deepEqual([result.status, result.product.id, result.optionId, result.identity], ['identified', 1, 'canonical', 'canonical']);
    assert.deepEqual(input, original);
  }
  assert.equal(resolve(evidence({ catalog: [product(1, { options: [] }), product(2)] })).status, 'review');
});

test('ambiguous, cross-receipt, conflicted, canceled and inactive identities fail closed', () => {
  const cases = [
    evidence({ lines: [option()] }),
    evidence({ lines: [line('parent', { receipt_id: 11 }), option()] }),
    evidence({ lines: [line('parent'), line('parent', { source: 'manual' }), option()] }),
    evidence({ lines: [line('parent', { source: 'manual' }), option()] }),
    evidence({ lines: [line('parent', { parent_ref_detail_id: 'child' }), option()] }),
    evidence({ lines: [line('parent', { item_id: null }), option()] }),
    evidence({ lines: [line('parent'), option('child', 'canonical', 2, 'child')] }),
    evidence({ lines: [line('parent', { is_canceled: true }), option()] }),
    evidence({ lines: [line('parent'), option('child', 'canonical', 2, 'parent', { is_excluded: true })] }),
    evidence({ lines: [line('parent'), option('child', null)] }),
    evidence({ lines: [line('parent'), option('child', 'canonical', 2, 'parent', { item_code: 'foreign' })] }),
    evidence({ lines: [line('parent'), option('child', 'canonical', 2, 'parent', { item_id: 'product-2' })] }),
    evidence({ lines: [line('parent'), option('child', 'canonical', 2, 'parent', {
      raw_json: { ParentID: 'parent', parentId: 'other', InventoryItemAdditionID: 'canonical' },
    })] }),
    evidence({ lines: [line('parent'), option('child', 'canonical', 2, 'parent', {
      raw_json: { InventoryItemAdditionID: 'canonical', OptionID: 'conflict' },
    })] }),
    evidence({ catalog: [product(1, { is_active: false })] }),
    evidence({ catalog: [product(1, { options: [choice('canonical', { isActive: false })] })] }),
    evidence({ catalog: [product(1, { options: [choice(), choice()] })] }),
    evidence({ catalog: [product(), product()] }),
  ];
  for (const input of cases) assert.equal(resolve(input).status, 'review');
});

test('verified relations are parent-scoped even with the same canonical ID across three menus', () => {
  const catalog = [product(1), product(2), product(3)];
  const relations = catalog.map((p) => relation(`receipt-option-${p.id}`, p.pos_item_id));
  for (const p of catalog) {
    const input = evidence({ catalog, relations, lines: [
      line('parent', { item_id: p.pos_item_id, item_code: p.item_code }), option('child', `receipt-option-${p.id}`),
    ] });
    assert.equal(resolve(input).optionId, 'canonical');
    assert.equal(resolve(input).product.id, p.id);
    assert.equal(resolve({ ...input, lines: [input.lines[0], option('child', `receipt-option-${p.id % 3 + 1}`)] }).status, 'review');
  }
  const official = relation('receipt-option-1', 'product-1', { evidence: { kind: 'provider', reference: 'synthetic source' } });
  const input = evidence({ lines: [line('parent'), option('child', 'receipt-option-1')], relations: [official, relations[0]] });
  assert.equal(resolve(input).identity, 'provider');
  assert.equal(resolve({ ...input, relations: [official, relation('receipt-option-1', 'product-1', { canonicalOptionId: 'other' })] }).status, 'review');
});

test('relation versions, scope, expiry, duplicate proofs and catalog drift block unsafe identity', () => {
  const rows = [line('parent'), option('child', 'receipt-option-1')];
  for (const override of [
    { provider: 'other' }, { parentPosItemId: 'product-2' }, { validThrough: '2026-12-20' },
    { validFrom: '2026-02-30' }, { version: 1 }, { active: false }, { evidence: { kind: 'candidate', reference: 'same name' } },
    { catalogSnapshot: { name: 'Old name', unitPrice: 0 } }, { catalogSnapshot: { name: 'Same option name', unitPrice: 1 } },
  ]) assert.equal(resolve(evidence({ lines: rows, relations: [relation('receipt-option-1', 'product-1', override)] })).status, 'review');
  assert.equal(resolve(evidence({ lines: rows, relations: [relation(), relation()] })).status, 'review');
  assert.equal(resolve(evidence({ relations: [relation('canonical', 'product-1', { canonicalOptionId: 'other' })] })).status, 'review');
  for (let n = 0; n < 22; n++) {
    const observed = n < 18;
    const rawId = `synthetic-raw-${n}`;
    const candidates = observed ? [relation(rawId, 'product-1', { evidence: { kind: 'candidate', reference: 'same name and price' } })] : [];
    assert.equal(resolve(evidence({ lines: [line('parent'), option('child', rawId)], relations: candidates })).status, 'review');
  }
});

test('BAR uses selected option-row quantities 2, 7, 13 and 14 once', () => {
  for (const quantity of [2, 7, 13, 14]) {
    assert.deepEqual(usage(evidence({ lines: [line('parent', { quantity }), option('child', 'canonical', quantity)] })), [[1, quantity / 10]]);
  }
  assert.deepEqual(usage(evidence({ lines: [line('parent'), option('child', 'canonical', '2.00000')] })), [[1, 0.2]]);
  const bottleAndMixer = recipe('complete_serving', 45, 3, 'ml');
  bottleAndMixer.ingredients.push(...recipe('complete_serving', 0.1, 2).ingredients);
  assert.deepEqual(usage(evidence(), { ...bar, completeServings: [{ optionId: 'canonical', recipe: bottleAndMixer }] }),
    [[3, 0.12], [2, 0.2]]);
  held(evidence(), { ...bar, completeServings: [] }, 'recipe_evidence'); // Brand ambiguity has no approved serving.
});

test('BAR blocks missing, duplicate, under/over and unproven split selections', () => {
  for (const lines of [[line('parent')], [line('parent'), option('child', 'canonical', 1)], [line('parent'), option('child', 'canonical', 3)]]) {
    held(evidence({ lines }), bar, 'selection_quantity');
  }
  held(evidence({ lines: [line('parent'), option('a', 'canonical', 1), option('b', 'canonical', 1)] }), bar, 'duplicate_option');
  const split = evidence({ catalog: [product(1, { options: [choice(), choice('other')] })],
    lines: [line('parent', { quantity: 7 }), option('a', 'canonical', 3), option('b', 'other', 4)] });
  held(split, bar, 'selection_evidence');
  const rows = [{ ref: 'a', optionId: 'canonical', quantity: 3 }, { ref: 'b', optionId: 'other', quantity: 4 }];
  assert.deepEqual(usage({ ...split, splitSelection: proof(rows) }), [[1, 0.3], [2, 0.8]]);
  held({ ...split, splitSelection: proof(rows, { revision: 'old' }) }, bar, 'selection_evidence');
  held({ ...split, splitSelection: proof([rows[0], { ...rows[1], quantity: 3 }]) }, bar, 'selection_evidence');
});

test('kitchen adds only evidenced increments, including distinct free selections', () => {
  const input = evidence({ catalog: [product(1, { options: [choice(), choice('other')] })],
    lines: [line('parent'), option('child', 'canonical', 1), option('cay', 'other', 2)] });
  assert.deepEqual(usage(input, kitchen), [[1, 1.25], [2, 0.1]]);
  assert.deepEqual(usage({ ...input, lines: input.lines.slice(0, 2) }, kitchen), [[1, 1.25]]);
  assert.deepEqual(usage({ ...input, lines: [input.lines[0], input.lines[2]] }, kitchen), [[1, 1], [2, 0.1]]);
  assert.deepEqual(usage(evidence({ lines: [line('parent')] }), kitchen), [[1, 1]]);
  held(input, { ...kitchen, increments: [{ optionId: 'canonical', recipe: recipe('complete_serving', 0.75) },
    kitchen.increments[1]] }, 'recipe_evidence');
  held(input, { ...kitchen, increments: kitchen.increments.slice(0, 1) }, 'recipe_evidence');
  held({ ...input, lines: [...input.lines, option('nested', 'canonical', 1, 'cay')] }, kitchen, 'parent_reference');
  const orphan = option('orphan', 'canonical', 1, null, { is_option: false, ref_detail_type: 1 });
  held({ ...input, lines: [...input.lines, orphan] }, kitchen, 'parent_reference');
});

test('set uses source priority and verified explicit children once without removing independent orders', () => {
  const p2 = product(2, { options: [] });
  const projected = readCostSetChildren({ raw_json: { Children: [
    { Id: p2.pos_item_id, Code: p2.item_code, Quantity: 1.5, QuantityByParent: 3, Amount: 4 },
  ] } }, [p2]);
  const combo = product(1, { kind: 'set', options: [], children: projected });
  const contract = { kind: 'set', productId: 1, components: [{ productId: 2, recipe: recipe('set_component', 0.1) }] };
  const separate = line('separate', { item_id: p2.pos_item_id, item_code: p2.item_code, quantity: 3 });
  const input = evidence({ catalog: [combo, p2], lines: [line('parent'), separate] });
  assert.deepEqual(usage(input, contract), [[1, 0.3]]);
  const explicitLine = { ...separate, ref_detail_id: 'member', parent_ref_detail_id: 'parent' };
  const explicit = { ...input, lines: [...input.lines, explicitLine] };
  held(explicit, contract, 'set_child_evidence');
  const rows = [{ ref: 'member', productId: 2, quantity: 3 }];
  assert.deepEqual(usage({ ...explicit, explicitComponents: proof(rows) }, contract), [[1, 0.3]]);
  held({ ...explicit, explicitComponents: proof([{ ...rows[0], ref: 'separate' }]) }, contract, 'set_child_evidence');
  held({ ...explicit, lines: [...input.lines, { ...explicitLine, quantity: 2 }], explicitComponents: proof(rows) }, contract, 'set_child_evidence');
  for (const children of [[...projected, ...projected], [{ ...projected[0], quantity: null }],
    [{ ...projected[0], productId: 1 }], [{ ...projected[0], productId: null }],
    [{ ...projected[0], inactive: true }], [{ ...projected[0], code: 'wrong' }]]) {
    held({ ...input, catalog: [{ ...combo, children }, p2] }, contract, 'set_members');
  }
  held({ ...input, catalog: [combo, { ...p2, kind: 'set' }] }, contract, 'set_members');
  held({ ...input, catalog: [combo, { ...p2, options: [choice()] }] }, contract, 'set_option_dependency');
  held(input, { ...contract, components: [] }, 'recipe_evidence');
});

test('lifecycle, managed conversion, rounding, overflow and failure remain isolated', () => {
  for (const state of [{ intent: 'edit' }, { intent: 'cancel' }, { intent: 'reprocess' }, { canceled: true },
    { previouslyApplied: true }, { paymentStatus: 2 }, { revision: 'changed' }]) {
    held(evidence({ lifecycle: { ...lifecycle, ...state } }), bar, 'receipt_lifecycle');
  }
  const one = evidence({ lines: [line('parent', { quantity: 1 }), option('child', 'canonical', 1)] });
  const serving = (r) => ({ ...bar, completeServings: [{ optionId: 'canonical', recipe: r }] });
  assert.deepEqual(usage(one, serving(recipe('complete_serving', 50, 3, 'ml'))), [[3, 0.0667]]);
  held({ ...one, inventory: inventory.map((i) => i.id === 3 ? { ...i, contentQuantity: 700 } : i) },
    serving(recipe('complete_serving', 50, 3, 'ml')), 'recipe_evidence');
  held(one, serving(recipe('complete_serving', 1, 3, 'kg')), 'quantity');
  held(one, serving(recipe('complete_serving', 0.00001)), 'quantity');
  held(evidence(), serving(recipe('complete_serving', 99999999.9999)), 'quantity');
  held(evidence({ lines: [line('parent'), option('child', 'canonical', '0.00001')] }), bar, 'selection_quantity');
  assert.deepEqual(usage(one, serving(recipe('complete_serving', 99999999.9999))), [[1, 99999999.9999]]);
});
