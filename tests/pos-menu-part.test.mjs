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
  assert.deepEqual([['A1', '[A1] Pizza'], ['ETC1', 'Nước lọc'], [null, 'X'], ['A1', '[A1]']].map(([code, name]) => menuTitle({ code, name })), ['Pizza', 'Nước lọc', 'X', '[A1]']);
});

test('the shown name drops only what a whole group repeats, and falls back to the POS name', () => {
  for (const [code, name, shown] of [
    // As they stand in the POS on 2026-12-28.
    ['R1', '[R1] Rượu pha chế/ MARY PICKFORD', 'MARY PICKFORD'], ['R7', '[R7]  Rượu pha chế/ 10.7.1 Cock’s Tail', '10.7.1 Cock’s Tail'], ['T2', '[T2] Rượu pha chế  GIN TONIC', 'GIN TONIC'], ['W1', '[W1] Rượu pha chế B52', 'B52'],
    ['V2', '[V2] Đồ uống pha chế re ; set', 're ; set'], ['X4', '[X4] Rượu pha chế Orange whisky cinamon', 'Orange whisky cinamon'],
    ['P1-1', '[P1(Cốc)] rượu whisky j&w black label', '(Cốc) rượu whisky j&w black label'], ['P11-1', '[P11(Cốc)]rượu whisky tailisker 10', '(Cốc) rượu whisky tailisker 10'], ['B1-CB', '[B1] Gà Rán Một con / 후라이드 치킨 한마리', 'Gà Rán Một con / 후라이드 치킨 한마리'],
    ['W5', '[W5] Rượu absinthe 69', 'Rượu absinthe 69'], ['Q1', '[Q1] Rượu Toro de Piedra', 'Rượu Toro de Piedra'], ['L5', '[L5] Tháp bia Carlsberg / 칼스버그 타워 (3000cc)', 'Tháp bia Carlsberg / 칼스버그 타워 (3000cc)'], ['A1', '[A1] Marigetta / 마르게리타 (Size L)pizza', 'Marigetta / 마르게리타 (Size L)pizza'],
    // Nothing of its own left, another code, or only similar words: as the POS has it.
    ...['[R1] ', '[R1(Cốc)]', '[R2] Rượu pha chế Gin', '[R11] Gin', 'Combo Rượu pha chế Gin'].map(name => ['R1', name, name]),
    ['R1', '[R1] Rượu pha chế', 'Rượu pha chế'], ['R1', '[R1] Rượu pha chế / (Cốc)', 'Rượu pha chế / (Cốc)'], ['R1', '[R1] Rượu pha chếx', 'Rượu pha chếx'], [null, '[R1] Gin', '[R1] Gin'],
    ['R1', '[R1] Rượu pha chế Gin'.normalize('NFD'), 'Gin'],
  ]) assert.equal(menuTitle({ code, name }), shown, name);
});

test('short category names are for known categories and never longer', () => {
  for (const text of Object.values(menuCostText)) for (const [category, short] of Object.entries(text.categoryShort)) assert.ok(text.categories[category] && short.length <= text.categories[category].length, category);
  assert.deepEqual(['R', 'S', 'T', 'U', 'V', 'W', 'X'].map(c => menuCostText.ko.categoryShort[c] ?? menuCostText.ko.categories[c]), ['클래식', '시그니처', '믹스', '리프레셔', '무알코올', '샷', '자체제조']);
});
