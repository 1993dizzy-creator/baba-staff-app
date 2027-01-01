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
  catalogVersion: 3, is_active: true, kind: 'item', options: [choice()], ...fields,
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
  provider: 'cukcuk', receiptSource: 'cukcuk', optionOrigin: 'pos-original', parentPosItemId, rawOptionId, canonicalOptionId: 'canonical',
  catalogSnapshot: { name: 'Same option name', unitPrice: 0, version: 3 }, version: 2,
  evidence: { kind: 'approved_alias', reference: 'synthetic-review', verified: true }, active: true,
  validFrom: '2026-12-01', validThrough: '2026-12-31', ...fields,
});
const stock = (id, fields = {}) => ({ id, isActive: true, unit: 'kg', contentQuantity: null, contentUnit: null, ...fields });
const inventory = [stock(1), stock(2), stock(3, { unit: 'bottle', contentQuantity: 750, contentUnit: 'ml' })];
const lifecycle = { intent: 'initial', paymentStatus: 3, canceled: false, previouslyApplied: false, revision: 'v2', expectedRevision: 'v2' };
const evidence = (fields = {}) => ({
  receiptId: 10, source: 'cukcuk', provider: 'cukcuk', businessDate: '2026-12-27', relationVersion: 2,
  lifecycle, catalog: [product()], lines: [line('parent'), option()], relations: [], ...fields,
});
const scope = (productId) => ({ provider: 'cukcuk', productId, posItemId: `product-${productId}`, catalogVersion: 3 });
const version = (id, version = 1) => ({ id, version });
const mapping = (id, productId, optionId, kind, recipeId = null) => ({
  ...scope(productId), ...version(id), optionId, kind, active: true, recipe: recipeId === null ? null : version(recipeId),
});
const mappingRef = (m) => version(m.id, m.version);
const recipeRef = (m) => ({ mapping: mappingRef(m), recipe: { ...m.recipe } });
const mappedRecipe = (m, semantic, quantity, itemId = 1, unit = 'kg') => ({
  ...m.recipe, mapping: mappingRef(m), active: true, semantic,
  ingredients: [{ inventoryItemId: itemId, basis: inventory.find(item => item.id === itemId), quantity, unit }],
});
const snapshot = (kind, mappings, recipes) => ({
  businessDate: '2026-12-27',
  policies: [{ ...scope(1), kind, version: 4, approved: true, active: true }],
  mappings, recipes, inventory, proofs: [],
});
const barParent = mapping(10, 1, null, 'ignore');
const barCanonical = mapping(11, 1, 'canonical', 'recipe', 21);
const barOther = mapping(12, 1, 'other', 'recipe', 22);
const barServe = mappedRecipe(barCanonical, 'complete_serving', 0.1);
const barMixer = mappedRecipe(barOther, 'complete_serving', 0.2, 2);
const barSnapshot = snapshot('bar', [barParent, barCanonical, barOther], [barServe, barMixer]);
const kitchenParent = mapping(30, 1, null, 'recipe', 40);
const kitchenCanonical = mapping(31, 1, 'canonical', 'recipe', 41);
const kitchenOther = mapping(32, 1, 'other', 'recipe', 42);
const kitchenSnapshot = snapshot('kitchen', [kitchenParent, kitchenCanonical, kitchenOther], [
  mappedRecipe(kitchenParent, 'base', 0.5), mappedRecipe(kitchenCanonical, 'increment', 0.25), mappedRecipe(kitchenOther, 'increment', 0.05, 2),
]);
const proofId = version(101);
const proof = (kind, parentMapping, rows, fields = {}) => ({
  ...proofId, ...scope(1), kind, source: 'cukcuk', receiptId: 10, revision: 'v2', parentRef: 'parent',
  parentMapping: mappingRef(parentMapping), policyVersion: 4, approved: true, active: true, rows, ...fields,
});
const bar = {
  kind: 'bar', productId: 1, policyVersion: 4, parent: mappingRef(barParent), parentMapping: 'ignore',
  completeServings: [{ optionId: 'canonical', recipe: recipeRef(barCanonical) }, { optionId: 'other', recipe: recipeRef(barOther) }],
};
const kitchen = {
  kind: 'kitchen', productId: 1, policyVersion: 4, parent: mappingRef(kitchenParent), base: recipeRef(kitchenParent),
  increments: [{ optionId: 'canonical', recipe: recipeRef(kitchenCanonical) }, { optionId: 'other', recipe: recipeRef(kitchenOther) }],
};
const resolve = (input) => identifyReceiptOption(input, 'child');
const plan = (input, contract = bar, trusted = barSnapshot) => planIsolatedDeduction(input, 'parent', contract, trusted);
const usage = (input, contract, trusted) => {
  const result = plan(input, contract, trusted);
  assert.equal(result.status, 'planned', JSON.stringify(result));
  assert.equal(result.scope, 'parent_line');
  return result.usage.map(({ inventoryItemId, quantity }) => [inventoryItemId, quantity]);
};
const held = (input, contract, reason, trusted) => assert.deepEqual(plan(input, contract, trusted), { status: 'review', reason });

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
  const official = relation('receipt-option-1', 'product-1', { evidence: { kind: 'provider', reference: 'synthetic source', verified: true } });
  const input = evidence({ lines: [line('parent'), option('child', 'receipt-option-1')], relations: [official] });
  assert.equal(resolve(input).identity, 'provider');
  assert.equal(resolve({ ...input, catalog: [{ ...product(1), optionIdClaims: ['receipt-option-1'] }] }).status, 'review');
  assert.equal(resolve({ ...input, relations: [official, relations[0]] }).status, 'review');
  assert.equal(resolve({ ...input, relations: [official, relation('receipt-option-1', 'product-1', { canonicalOptionId: 'other' })] }).status, 'review');
});

test('relation versions, scope, expiry, duplicate proofs and catalog drift block unsafe identity', () => {
  const rows = [line('parent'), option('child', 'receipt-option-1')];
  for (const override of [
    { provider: 'other' }, { parentPosItemId: 'product-2' }, { validThrough: '2026-12-20' },
    { validFrom: '2026-02-30' }, { version: 1 }, { active: false },
    { evidence: { kind: 'candidate', reference: 'same name', verified: false } },
    { evidence: { kind: 'approved_alias', reference: 'unverified', verified: false } },
    { catalogSnapshot: { name: 'Old name', unitPrice: 0, version: 3 } },
    { catalogSnapshot: { name: 'Same option name', unitPrice: 1, version: 3 } },
    { catalogSnapshot: { name: 'Same option name', unitPrice: 0, version: 2 } },
  ]) assert.equal(resolve(evidence({ lines: rows, relations: [relation('receipt-option-1', 'product-1', override)] })).status, 'review');
  assert.equal(resolve(evidence({ lines: rows, relations: [relation(), relation()] })).status, 'review');
  assert.equal(resolve(evidence({ relations: [relation('canonical', 'product-1', { canonicalOptionId: 'other' })] })).status, 'review');
  for (let n = 0; n < 22; n++) {
    const observed = n < 18;
    const rawId = `synthetic-raw-${n}`;
    const candidates = observed ? [relation(rawId, 'product-1', { evidence: { kind: 'candidate', reference: 'same name and price', verified: false } })] : [];
    assert.equal(resolve(evidence({ lines: [line('parent'), option('child', rawId)], relations: candidates })).status, 'review');
  }
});

test('POS and APP relations cannot cross receipt sources or APP edits of POS receipts', () => {
  const pos = evidence({ lines: [line('parent'), option('child', 'receipt-option-1')], relations: [relation()] });
  const appRelation = relation('receipt-option-1', 'product-1', { receiptSource: 'manual', optionOrigin: 'app-manual' });
  const manual = evidence({ source: 'manual', relations: [relation()], lines: [
    line('parent', { source: 'manual' }), option('child', 'receipt-option-1', 2, 'parent', {
      source: 'manual', raw_json: { source: 'manual-receipt-create', InventoryItemAdditionID: 'receipt-option-1' },
    }),
  ] });
  assert.equal(resolve(pos).status, 'identified');
  assert.equal(resolve({ ...pos, relations: [appRelation] }).status, 'review');
  assert.equal(resolve(manual).status, 'review');
  assert.equal(resolve({ ...manual, relations: [appRelation] }).status, 'identified');
  const edited = { ...pos, lines: [pos.lines[0], option('child', 'receipt-option-1', 2, 'parent', {
    raw_json: { source: 'manual-receipt-edit', InventoryItemAdditionID: 'receipt-option-1' },
  })] };
  assert.equal(resolve(edited).status, 'review');
  const editRelation = { ...appRelation, receiptSource: 'cukcuk' };
  assert.equal(resolve({ ...edited, relations: [editRelation] }).status, 'identified');
  assert.equal(resolve({ ...pos, relations: [editRelation] }).status, 'review');
  const conflicting = { ...editRelation, rawOptionId: 'canonical', canonicalOptionId: 'other' };
  assert.equal(resolve({ ...edited, relations: [conflicting], lines: [pos.lines[0], option('child', 'canonical', 2, 'parent', {
    raw_json: { source: 'manual-receipt-edit', InventoryItemAdditionID: 'canonical' },
  })] }).status, 'review');
});

test('the request cannot choose a different product policy or supply its own matching state', () => {
  const input = evidence();
  assert.deepEqual(planIsolatedDeduction(input, 'parent', bar), { status: 'review', reason: 'plan_contract' });
  held(input, kitchen, 'plan_contract', barSnapshot);
  held(input, bar, 'plan_contract', kitchenSnapshot);
  held(input, { ...bar, policyVersion: 3 }, 'plan_contract');
  held(input, { ...bar, parent: version(10, 2) }, 'plan_contract');
  held(input, { ...bar, parentMapping: 'recipe' }, 'plan_contract');
  held(input, bar, 'plan_contract', { ...barSnapshot, mappings: [{ ...barParent, kind: 'recipe' }, barCanonical, barOther] });
  held(input, bar, 'plan_contract', { ...barSnapshot, policies: [] });
  held(input, bar, 'plan_contract', { ...barSnapshot, policies: [{ ...barSnapshot.policies[0], approved: false }] });
  held(input, bar, 'plan_contract', { ...barSnapshot, businessDate: '2026-12-26' });
  held(evidence({ catalog: [product(1, { catalogVersion: 4 })] }), bar, 'plan_contract');
});

test('active mappings bind the recipe version, parent product, and canonical option independently of the request', () => {
  const input = evidence();
  const request = (recipe) => ({ ...bar, completeServings: [{ optionId: 'canonical', recipe }] });
  held(input, request(recipeRef(barOther)), 'recipe_evidence');
  held(input, request({ ...recipeRef(barCanonical), recipe: version(21, 2) }), 'recipe_evidence');
  held(input, request({ ...recipeRef(barCanonical), mapping: version(11, 2) }), 'recipe_evidence');
  for (const changed of [{ active: false }, { productId: 2 }, { posItemId: 'product-2' }, { optionId: 'other' },
    { recipe: null }, { catalogVersion: 2 }]) {
    held(input, bar, 'recipe_evidence', { ...barSnapshot, mappings: [barParent, { ...barCanonical, ...changed }, barOther] });
  }
  for (const changed of [{ active: false }, { semantic: 'increment' }, { mapping: mappingRef(barOther) }, { version: 2 }]) {
    held(input, bar, 'recipe_evidence', { ...barSnapshot, recipes: [{ ...barServe, ...changed }, barMixer] });
  }
  held(input, bar, 'recipe_evidence', { ...barSnapshot, recipes: [barMixer] });
  held(input, bar, 'recipe_evidence', { ...barSnapshot, mappings: [...barSnapshot.mappings, { ...barCanonical, productId: 2 }] });
  const injected = { ...recipeRef(barCanonical), ingredients: barMixer.ingredients };
  assert.deepEqual(usage(input, request(injected)), [[1, 0.2]], 'the request cannot replace trusted ingredients');
});

test('BAR uses selected option-row quantities 2, 7, 13 and 14 once', () => {
  for (const quantity of [2, 7, 13, 14]) {
    assert.deepEqual(usage(evidence({ lines: [line('parent', { quantity }), option('child', 'canonical', quantity)] })), [[1, quantity / 10]]);
  }
  assert.deepEqual(usage(evidence({ lines: [line('parent'), option('child', 'canonical', '2.00000')] })), [[1, 0.2]]);
  const bottleAndMixer = mappedRecipe(barCanonical, 'complete_serving', 45, 3, 'ml');
  bottleAndMixer.ingredients.push(...mappedRecipe(barCanonical, 'complete_serving', 0.1, 2).ingredients);
  assert.deepEqual(usage(evidence(), bar, { ...barSnapshot, recipes: [bottleAndMixer, barMixer] }),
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
  const rows = [
    { ref: 'a', productId: 1, optionId: 'canonical', recipe: recipeRef(barCanonical), quantity: 3 },
    { ref: 'b', productId: 1, optionId: 'other', recipe: recipeRef(barOther), quantity: 4 },
  ];
  const verified = proof('split_selection', barParent, rows);
  const claimed = { ...split, splitSelection: proofId };
  assert.deepEqual(usage(claimed, bar, { ...barSnapshot, proofs: [verified] }), [[1, 0.3], [2, 0.8]]);
  held({ ...split, splitSelection: verified }, bar, 'selection_evidence');
  held(claimed, bar, 'selection_evidence', { ...barSnapshot, proofs: [{ ...verified, revision: 'old' }] });
  held(claimed, bar, 'selection_evidence', { ...barSnapshot, proofs: [{ ...verified, rows: [rows[0], { ...rows[1], quantity: 3 }] }] });
});

test('kitchen adds only evidenced increments, including distinct free selections', () => {
  const input = evidence({ catalog: [product(1, { options: [choice(), choice('other')] })],
    lines: [line('parent'), option('child', 'canonical', 1), option('cay', 'other', 2)] });
  assert.deepEqual(usage(input, kitchen, kitchenSnapshot), [[1, 1.25], [2, 0.1]]);
  assert.deepEqual(usage({ ...input, lines: input.lines.slice(0, 2) }, kitchen, kitchenSnapshot), [[1, 1.25]]);
  assert.deepEqual(usage({ ...input, lines: [input.lines[0], input.lines[2]] }, kitchen, kitchenSnapshot), [[1, 1], [2, 0.1]]);
  assert.deepEqual(usage(evidence({ lines: [line('parent')] }), kitchen, kitchenSnapshot), [[1, 1]]);
  held(input, { ...kitchen, increments: [{ optionId: 'canonical', recipe: recipeRef(barCanonical) },
    kitchen.increments[1]] }, 'recipe_evidence', kitchenSnapshot);
  held(input, { ...kitchen, increments: kitchen.increments.slice(0, 1) }, 'recipe_evidence', kitchenSnapshot);
  held({ ...input, lines: [...input.lines, option('nested', 'canonical', 1, 'cay')] }, kitchen, 'parent_reference', kitchenSnapshot);
  const orphan = option('orphan', 'canonical', 1, null, { is_option: false, ref_detail_type: 1 });
  held({ ...input, lines: [...input.lines, orphan] }, kitchen, 'parent_reference', kitchenSnapshot);
});

test('set uses source priority and verified explicit children once without removing independent orders', () => {
  const p2 = product(2, { options: [] });
  const projected = readCostSetChildren({ raw_json: { Children: [
    { Id: p2.pos_item_id, Code: p2.item_code, Quantity: 1.5, QuantityByParent: 3, Amount: 4 },
  ] } }, [p2]);
  const combo = product(1, { kind: 'set', options: [], children: projected });
  const bundle = mapping(50, 1, null, 'combo');
  const member = mapping(51, 2, null, 'recipe', 61);
  const setSnapshot = snapshot('set', [bundle, member], [mappedRecipe(member, 'set_component', 0.1)]);
  const contract = { kind: 'set', productId: 1, policyVersion: 4, parent: mappingRef(bundle),
    components: [{ productId: 2, recipe: recipeRef(member) }] };
  const separate = line('separate', { item_id: p2.pos_item_id, item_code: p2.item_code, quantity: 3 });
  const input = evidence({ catalog: [combo, p2], lines: [line('parent'), separate] });
  assert.deepEqual(usage(input, contract, setSnapshot), [[1, 0.3]]);
  const explicitLine = { ...separate, ref_detail_id: 'member', parent_ref_detail_id: 'parent' };
  const explicit = { ...input, lines: [...input.lines, explicitLine] };
  held(explicit, contract, 'set_child_evidence', setSnapshot);
  const rows = [{ ref: 'member', productId: 2, optionId: null, recipe: recipeRef(member), quantity: 3 }];
  const verified = proof('explicit_components', bundle, rows);
  const claims = { ...explicit, explicitComponents: proofId };
  const provedSnapshot = { ...setSnapshot, proofs: [verified] };
  assert.deepEqual(usage(claims, contract, provedSnapshot), [[1, 0.3]]);
  held({ ...explicit, explicitComponents: verified }, contract, 'set_child_evidence', setSnapshot);
  for (const changed of [{ receiptId: 11 }, { revision: 'old' }, { parentRef: 'different' }, { parentMapping: version(50, 2) },
    { productId: 2 }, { posItemId: 'other' }, { approved: false }, { active: false }, { source: 'manual' },
    { rows: [{ ...rows[0], ref: 'separate' }] }, { rows: [{ ...rows[0], productId: 1 }] },
    { rows: [{ ...rows[0], recipe: recipeRef(barCanonical) }] }]) {
    held(claims, contract, 'set_child_evidence', { ...setSnapshot, proofs: [{ ...verified, ...changed }] });
  }
  held({ ...claims, lines: [...input.lines, { ...explicitLine, quantity: 2 }] }, contract, 'set_child_evidence', provedSnapshot);
  for (const children of [[...projected, ...projected], [{ ...projected[0], quantity: null }],
    [{ ...projected[0], productId: 1 }], [{ ...projected[0], productId: null }],
    [{ ...projected[0], inactive: true }], [{ ...projected[0], code: 'wrong' }]]) {
    held({ ...input, catalog: [{ ...combo, children }, p2] }, contract, 'set_members', setSnapshot);
  }
  held({ ...input, catalog: [combo, { ...p2, kind: 'set' }] }, contract, 'set_members', setSnapshot);
  held({ ...input, catalog: [combo, { ...p2, options: [choice()] }] }, contract, 'set_option_dependency', setSnapshot);
  held({ ...input, catalog: [{ ...combo, options: [choice()] }, p2] }, contract, 'set_option_dependency', setSnapshot);
  held(input, { ...contract, components: [] }, 'recipe_evidence', setSnapshot);
  held(input, contract, 'recipe_evidence', { ...setSnapshot, mappings: [bundle] });
  held(input, contract, 'recipe_evidence', { ...setSnapshot, mappings: [bundle, { ...member, active: false }] });
});

test('lifecycle, managed conversion, rounding, overflow and failure remain isolated', () => {
  for (const state of [{ intent: 'edit' }, { intent: 'cancel' }, { intent: 'reprocess' }, { canceled: true },
    { previouslyApplied: true }, { paymentStatus: 2 }, { revision: 'changed' }]) {
    held(evidence({ lifecycle: { ...lifecycle, ...state } }), bar, 'receipt_lifecycle');
  }
  const one = evidence({ lines: [line('parent', { quantity: 1 }), option('child', 'canonical', 1)] });
  const serving = (quantity, id = 1, unit = 'kg') => ({
    ...barSnapshot, recipes: [mappedRecipe(barCanonical, 'complete_serving', quantity, id, unit), barMixer],
  });
  assert.deepEqual(usage(one, bar, serving(50, 3, 'ml')), [[3, 0.0667]]);
  held(one, bar, 'recipe_evidence', { ...serving(50, 3, 'ml'),
    inventory: inventory.map((i) => i.id === 3 ? { ...i, contentQuantity: 700 } : i) });
  held(one, bar, 'quantity', serving(1, 3, 'kg'));
  held(one, bar, 'quantity', serving(0.00001));
  held(evidence(), bar, 'quantity', serving(99999999.9999));
  held(evidence({ lines: [line('parent'), option('child', 'canonical', '0.00001')] }), bar, 'selection_quantity');
  assert.deepEqual(usage(one, bar, serving(99999999.9999)), [[1, 99999999.9999]]);
});
