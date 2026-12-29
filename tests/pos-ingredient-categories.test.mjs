// BABA-POS-MAPPING-RENEWAL-01-P1-UI-FIX-03: ingredients are filed exactly as on the stock screen.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { resolveInventoryCategoryOption } from '../lib/inventory/categories.ts';
import { ingredientCategories, ingredientCategoryKey, NO_CATEGORY } from '../lib/pos/ingredient-categories.ts';
import { STOCK_FILING, stockItems } from './helpers/inventory-stock.mjs';

const items = stockItems(), PARTS = ['kitchen', 'hall', 'bar', 'etc'];

test('the key is the one of the stock screen, taken from its own source', () => {
  const source = readFileSync('components/inventory/InventoryPageContent.tsx', 'utf8');
  const body = /const getCategoryKey = useCallback\(\s*\(item: InventoryItem\) =>([\s\S]*?),\s*\[\]\s*\)/.exec(source)?.[1]; assert.ok(body, 'the stock screen still has its key');
  const stockKey = new Function('resolveInventoryCategoryOption', `return item => (${body});`)(resolveInventoryCategoryOption);
  const own = [['kitchen', 'Rau củ', null], ['kitchen', null, ' rau CỦ '], ['bar', '직접 분류', 'Tự đặt'], ['bar', null, 'Tự đặt'], ['hall', '', ''], [null, null, null], ['etc', '  ', null]].map(([part, category, categoryVi]) => ({ part, category, categoryVi }));
  for (const item of [...items, ...own]) assert.equal(ingredientCategoryKey(item), stockKey({ part: item.part, category: item.category, category_vi: item.categoryVi }), JSON.stringify(item));
});

test('every item of a part is in exactly one category, in both languages', () => {
  assert.equal(items.length, 569);
  assert.deepEqual(PARTS.map(part => ingredientCategories(items, part, 'ko').reduce((sum, row) => sum + row.count, 0)), [293, 29, 172, 75]);
  for (const part of PARTS) {
    const ko = ingredientCategories(items, part, 'ko'), vi = ingredientCategories(items, part, 'vi');
    assert.deepEqual(ko.map(row => [row.key, row.count]).toSorted(), vi.map(row => [row.key, row.count]).toSorted()); assert.ok([...ko, ...vi].every(row => row.label));
    for (const row of ko) assert.equal(row.count, items.filter(item => item.part === part && ingredientCategoryKey(item) === row.key).length);
  }
  assert.equal(ingredientCategories(items, 'kitchen', 'ko').length, STOCK_FILING.filter(row => row.part === 'kitchen').length);
  assert.deepEqual(ingredientCategories(items, 'kitchen', 'vi').slice(0, 2), [{ key: '채소', label: 'Rau củ', count: 33 }, { key: '허브', label: 'Rau thơm', count: 6 }]);
});

test('order: the stock form, own categories, "other", and at the very end what has none', () => {
  const extra = [...items, { part: 'bar', category: null, categoryVi: null }, { part: 'bar', category: '', categoryVi: '' }], ko = ingredientCategories(extra, 'bar', 'ko');
  assert.deepEqual(ko.slice(0, 3).map(row => row.key), ['위스키', '진', '럼']); assert.deepEqual(ko.slice(-4).map(row => [row.key, row.count]), [['컵·잔류', 22], ['Ly cốc tách', 2], ['기타', 27], [NO_CATEGORY, 2]]);
  // One of the 22 lacks the Vietnamese name; the group keeps it.
  assert.equal(ingredientCategories(items, 'bar', 'vi').find(row => row.key === '컵·잔류').label, 'Ly cốc tách');
  assert.deepEqual(ingredientCategories([], 'bar', 'ko'), []); assert.deepEqual(ingredientCategories(items, 'cleaning', 'ko'), []);
});

test('the server adds two columns to the read it already makes, and no read', () => {
  const source = readFileSync('lib/pos/menu-cost-server.ts', 'utf8'), load = source.slice(source.indexOf('export async function loadMenuCostData'), source.indexOf('const rowsByMapping'));
  assert.equal(load.match(/readAll</g).length + load.match(/readContext\(/g).length, 6); assert.equal(source.match(/is_active, category, category_vi"/g).length, 1);
  assert.match(source, /category: item\.category \?\? null, categoryVi: item\.category_vi \?\? null/);
});
