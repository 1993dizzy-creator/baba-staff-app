// BABA-POS-MAPPING-RENEWAL-01-P1-UI: which part and category a menu is listed under.
import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyMenu, defaultMenuPart, ingredientPart, MENU_CATEGORIES, MENU_PARTS, menuTitle } from '../lib/pos/menu-part.ts';
import { menuCostText } from '../lib/text/menu-cost.ts';

// The active menu codes of 2026-12-28. A sample to check against; no count is built into the screen.
const run = (letter, count, suffix = '') => Array.from({ length: count }, (_, i) => `${letter}${i + 1}${suffix}`);
const CODES = [
  ...run('A', 5), ...run('B', 4), 'B1-CB', ...run('C', 5), ...run('CB', 4), ...run('D', 6), ...run('E', 5), ...run('F', 5), ...run('G', 2), ...run('H', 2), ...run('I', 7), ...run('J', 9),
  ...run('R', 12), ...run('S', 6), ...run('T', 7), ...run('U', 6), ...run('V', 6), ...run('W', 6), ...run('X', 8),
  ...run('K', 3), ...run('L', 7), ...run('M', 4), ...run('N', 3), ...run('O', 7), ...run('P', 18), ...run('P', 18, '-1').filter(code => !['P6-1', 'P17-1'].includes(code)), ...run('Q', 6),
  ...run('Y', 6), ...run('Y', 6, '-1'), ...run('Z', 6), ...run('Z', 6, '-1'), ...run('ETC', 3), 'EVENT1',
];

test('all 198 menus fall into exactly one known category: 55, 51 and 92', () => {
  assert.equal(new Set(CODES).size, 198);
  const rows = CODES.map(classifyMenu), count = part => rows.filter(row => row.part === part).length;
  assert.deepEqual(MENU_PARTS.map(count), [55, 51, 92]);
  assert.equal(rows.filter(row => row.category === 'none').length, 0);
  const all = MENU_PARTS.flatMap(part => MENU_CATEGORIES[part]); assert.equal(new Set(all).size, all.length, 'no category in two parts');
});

test('the whole letter group and nothing less decides', () => {
  const of = code => Object.values(classifyMenu(code)).join(' ');
  assert.deepEqual(['CB1', 'C1', 'B1-CB', 'P1-1', 'P', 'ETC1', 'E1', 'EVENT1', ' a2 ', 'R12'].map(of),
    ['kitchen CB', 'kitchen C', 'kitchen B', 'etc P', 'etc none', 'etc ETC', 'kitchen E', 'etc EVENT', 'kitchen A', 'bar R']);
  for (const code of [null, '', '  ', 'AA1', 'CBX1', '12', 'A1 x', 'Ă1', 'constructor1']) assert.equal(of(code), 'etc none', String(code));
});

test('every category has a name in both languages', () => {
  for (const text of Object.values(menuCostText)) for (const category of [...MENU_PARTS.flatMap(part => MENU_CATEGORIES[part]), 'none']) assert.ok(text.categories[category], category);
});

test('defaults: the own part for kitchen and bar, the stock part of the ingredients, the shown name', () => {
  assert.deepEqual(['kitchen', 'bar', 'hall', 'owner', undefined].map(defaultMenuPart), ['kitchen', 'bar', 'kitchen', 'kitchen', 'kitchen']);
  assert.deepEqual(['A1', 'S1', 'L1', 'P1-1', 'Y1', null].map(ingredientPart), ['kitchen', 'bar', 'hall', 'bar', 'bar', 'hall']);
  assert.deepEqual([['A1', '[A1] Pizza'], ['P1-1', '[P1(Cốc)] whisky'], ['ETC1', 'Nước lọc'], [null, 'X'], ['A1', '[A1]']].map(([code, name]) => menuTitle({ code, name })), ['Pizza', '[P1(Cốc)] whisky', 'Nước lọc', 'X', '[A1]']);
});
