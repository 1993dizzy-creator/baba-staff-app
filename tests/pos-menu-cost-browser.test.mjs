// BABA-POS-MAPPING-RENEWAL-01-P1: the real page in Chrome with an in-page fake server. No Next server, no database.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { menuConnectionText, menuCostText, menuDeductionText, menuVariantsText } from '../lib/text/menu-cost.ts';
import { classifyMenu, menuTitle } from '../lib/pos/menu-part.ts';
import { POS_MENU_NAMES } from './helpers/pos-menu-names.mjs';
import { stockItems } from './helpers/inventory-stock.mjs';
import { optionPreparationText } from '../lib/text/option-preparation.ts';
import { displayClassificationText, menuDisplayName } from '../lib/text/menu-display-classification.ts';

const css = 'body{margin:0;font-family:Arial,sans-serif} *{box-sizing:border-box} button,input,select{font-family:inherit}\n'
  + '@scope (.page) {\n' + readFileSync('app/(protected)/admin/pos/mappings/page.module.css', 'utf8') + '\n}\n'
  + readFileSync('components/pos/MenuCost.module.css', 'utf8');
const cssModule = 'module.exports=new Proxy({}, {get:(_,key)=>key==="__esModule"?false:key});';
const stubs = { './MenuCost.module.css': cssModule, '@/components/pos/MenuCost.module.css': cssModule, './page.module.css': cssModule, '@/lib/supabase/auth': 'exports.getUser=()=>window.user??({username:"own",role:"owner"});', '@/lib/auth/client-session': 'exports.handleSessionUnauthorized=()=>{};' };
const out = process.env.MENU_COST_SHOTS;
if (out) mkdirSync(out, { recursive: true });

const item = (id, name, nameVi, unit, price, over = {}) => ({ id, name, nameVi, code: null, part: 'bar', unit, price, contentQuantity: null, contentUnit: null, isActive: true, priceDate: '2026-12-01', ...over });
const menu = (id, code, name, category, price, over = {}) => ({ id, posItemId: `p${id}`, code, name: `[${code}] ${name}`, nameVi: null, category, price, options: [], children: [], ...over });
const mapping = (productId, type, over = {}) => ({ productId, optionId: null, type, inventoryItemId: null, multiplier: 1, sourceQuantity: null, sourceUnit: null, rows: [], ...over });
const sale = (posItemId, quantity, amount, over = {}) => ({ kind: 'item', posItemId, code: null, name: null, quantity, amount, ...over });
const DATA = {
  deductionLegacyCodes: [],
  optionPreparations: [],
  storage: 'ready', canVerify: true, salesFrom: '2026-11-27', salesThrough: '2026-12-26',
  menus: [menu(1, 'L3', 'Bia Sapporo / 사포로', 'Bia tươi', 70000), menu(2, 'S3', "Rượu pha chế jack's whirlwind", 'Signature Cocktail', 250000), menu(3, 'T3', 'Rượu pha chế HIGHBALL', 'Highball', 0, { options: [{ id: 'jack', name: 'Jack Daniel', group: 'g', price: 170000 }, { id: 'jim', name: 'Jim Beam', group: 'g', price: 160000 }] }),
    menu(4, 'CB1', 'Combo pizza & gà', 'Combo', 690000, { children: [{ productId: 5, name: 'Pizza', quantity: 1 }, { productId: 2, name: 'Cocktail', quantity: 1 }] }), menu(5, 'A2', 'Gorgonzola / 고르곤졸라 (Size L) pizza', 'Pizza', 280000), menu(6, 'Z1', 'Cocktail miễn phí / 무료 칵테일', 'Signature Cocktail', 0)],
  inventory: [item(1, '잭다니엘', 'Jack Daniel', 'Chai', 560000, { code: 'P7', contentQuantity: 700, contentUnit: 'ml', priceDate: '2026-11-20' }), item(2, '시럽', 'Siro', 'Chai', 140000, { contentQuantity: 1000, contentUnit: 'ml' }), item(3, '파슬리', 'Mùi tây', 'Kg', 100000, { part: 'kitchen' }),
    item(4, '파슬리', 'Pasley rubbed', 'Gói', 90000, { part: 'kitchen', contentQuantity: 220, contentUnit: 'g' }), item(5, '단가 없는 품목', 'Chưa có giá', 'Kg', null, { part: 'kitchen', priceDate: null }), item(6, '생맥주 사포로', 'Bia Sapporo', 'Keg', 2350000, { part: 'hall', contentQuantity: 20000, contentUnit: 'ml' }), item(7, '비활성', 'Ngừng', 'Kg', 1000, { isActive: false })],
  mappings: [mapping(1, 'manual'), mapping(2, 'recipe'), mapping(3, 'ignore'), mapping(3, 'direct', { optionId: 'jack', inventoryItemId: 1, multiplier: 0.0643, sourceQuantity: 45, sourceUnit: 'ml' }), mapping(4, 'combo'), mapping(5, 'recipe', { rows: [{ inventoryItemId: 3, quantity: 0.02, sourceQuantity: null, sourceUnit: null }] }), mapping(6, 'ignore')],
  kegs: [{ productId: 1, inventoryItemId: 6, quantity: 330, unit: 'ml' }], recipes: [],
  sales: [sale('p1', 958, 67060000), sale('p2', 30, 7500000), sale('p5', 74, 20720000), sale(null, 12, 3000000, { code: 'T3', name: 'HIGHBALL cũ' }), sale(null, 36, 12150000, { kind: 'custom', name: 'Món nhập tay' })],
};
async function open(f, { lang = 'ko', width = 390, data = DATA, query = '', user = null, deductionEnabled = false, advancedConflict = false } = {}) {
  const { page } = f; await page.setViewportSize({ width, height: 844 }); await page.goto(new URL('/' + query, page.url()).href);
  await page.evaluate(({ lang, data, user, deductionEnabled, advancedConflict }) => {
    window.qa.lang = lang; window.user = user ?? undefined; window.db = structuredClone(data); window.sent = []; window.gets = []; window.mode = ''; window.versions = {}; window.requests = {}; window.confirmAnswer = true;
    window.deductionMode = ''; window.deductionRequests = {}; window.deductionEnabled = deductionEnabled;
    window.connectionMode = ''; window.connectionRequests = {};
    window.preparationMode = '';
    window.displayMode = ''; window.displayRequests = {};
    window.confirm = () => window.confirmAnswer;
    const json = (body, status = 200) => Response.json(body, { status });
    window.fetch = async (url, init) => { url = String(url);
      if ((init?.method ?? 'GET') === 'GET') { window.gets.push(url.split('?')[0]);
        if (url.endsWith('/menu-costs/core')) {
          const core = structuredClone(window.db);
          delete core.sales; delete core.salesFrom; delete core.salesThrough;
          return window.mode === 'load-failed' ? json({ ok: false }, 500) : json({ ok: true, data: core });
        }
        if (url.endsWith('/menu-costs')) throw new Error('Recipe management requested the sales context');
        if (url.includes('/menu-deduction?')) {
          const params = new URL(url, location.href).searchParams;
          const records = window.db.mappings.filter((mapping) => mapping.productId === Number(params.get('productId')) && mapping.optionId === params.get('optionId'));
          return window.deductionEnabled ? json({ ok: true, enabled: true, records }) : json({ ok: true, enabled: false });
        }
        if (url.includes('/menu-costs/')) return json({ ok: true, versions: window.versions[url.split('/').pop()].toReversed() });
        if (url.includes('/inventory/items?') && window.db.connectionWrites) return json({ ok:true, data: window.db.inventory.map(stock => ({
          id: stock.id, unit: stock.unit, code: stock.code, item_name: stock.name, item_name_vi: stock.nameVi, is_active: stock.isActive,
          package_content_quantity: stock.contentQuantity, package_content_unit: stock.contentUnit,
        })) });
        if (url.includes('/admin/pos/mappings?') && window.db.connectionWrites) {
          const productId = Number(new URL(url, location.href).searchParams.get('productId'));
          const menu = window.db.menus.find(row => row.id === productId);
          const parent = window.db.mappings.find(row => row.productId === productId);
          const keg = window.db.kegs.find(row => row.productId === productId);
          if (menu && parent) return json({ ok:true, summary:{}, items:[{
            status: parent.type === 'direct' ? 'mapped' : 'manual', validationStatus:'normal', mappingType:parent.type,
            posProduct:{ id:productId, posItemId:menu.posItemId, itemCode:menu.code, itemName:menu.name, isActive:true },
            mapping:{ id:parent.id, mappingVersion:parent.version, mappingType:parent.type, targetType:'product', posProductId:productId,
              isActive:true, inventoryItemId:parent.inventoryItemId, quantityMultiplier:parent.multiplier,
              sourceQuantity:parent.sourceQuantity, sourceUnit:parent.sourceUnit, sourcePackageContentQuantity:parent.sourcePackageQuantity,
              sourcePackageContentUnit:parent.sourcePackageUnit, recipes:[] },
            kegTracking:keg ? { id:keg.id, inventoryItemId:keg.inventoryItemId, quantityPerPosUnit:keg.quantity, isActive:true,
              updatedAt:keg.updatedAt, unit:keg.unit } : null, options:[],
          }] });
        }
        if (url.includes('/admin/pos/mappings?') && new URL(url, location.href).searchParams.get('productId') === '3') {
          return json({ ok: true, summary: {}, items: [{
            status: 'ignored', validationStatus: 'normal', mappingType: 'ignore', mapping: null,
            posProduct: { id: 3, itemCode: 'T3', itemName: 'Highball', itemNameVi: 'Rượu pha chế HIGHBALL', isActive: true },
            options: window.db.menus.find(({ id }) => id === 3).options.map((option) => ({
              optionId: option.id, optionName: option.name, groupName: option.group,
              status: advancedConflict && option.id === 'jack' ? 'recipe_mapped' : 'unmapped', validationStatus: 'incomplete',
              ...(advancedConflict && option.id === 'jack' ? { mappingType:'recipe', mapping:{
                id:34, mappingVersion:8, targetType:'option', posProductId:3, posOptionId:'jack', mappingType:'recipe',
                isActive:true, inventoryItemId:null, quantityMultiplier:1,
                recipes:[{ id:81,version:4,inventoryItemId:1,quantityPerPosUnit:advancedConflict === 'unit' ? 0.05 : 0.06,isActive:true,isRequired:true,
                  inventoryItem:{ id:1,item_name:'Jack Daniel',unit:advancedConflict === 'unit' ? 'g' : 'Chai',
                    package_content_quantity:advancedConflict === 'package' ? 750 : 700,package_content_unit:'ml' },
                  ...(advancedConflict === 'unit' ? { managedUnitSnapshot:'kg' } : {}),
                  ...(advancedConflict === 'package' ? { sourceQuantity:45,sourceUnit:'ml',sourcePackageContentQuantity:700,sourcePackageContentUnit:'ml' } : {}),
                }, ...(advancedConflict === 'unit' ? [{ id:82,version:4,inventoryItemId:3,quantityPerPosUnit:0.1,
                  isActive:true,isRequired:true,managedUnitSnapshot:'kg',
                  inventoryItem:{ id:3,item_name:'Second ingredient',unit:'Kg' } }] : [])],
              } } : {}),
            })),
          }] });
        }
        return json({ ok: true, items: [], summary: {}, data: [] }); }
      const body = JSON.parse(init.body); window.sent.push({ url, body }); await new Promise(done => setTimeout(done, 60));
      if (url.endsWith('/menu-display-classification')) {
        const previous = window.displayRequests[body.requestId];
        if (previous) return json(previous);
        if (window.displayMode === 'conflict') {
          window.displayMode = '';
          return json({ ok: false, code: 'POS_DISPLAY_CONFLICT' }, 409);
        }
        const rows = body.items.map(({ productId }) => {
          const current = window.db.displayClassifications.find(row => row.productId === productId);
          const after = body.destination ?? current.defaultDisplay;
          const changed = current.display.part !== after.part || current.display.category !== after.category;
          if (changed) current.revision += 1;
          current.display = after;
          current.status = after.part === current.defaultDisplay.part && after.category === current.defaultDisplay.category ? 'default' : 'custom';
          return { current, changed };
        });
        const result = structuredClone({ ok: true, rows: rows.map(row => row.current),
          changed: rows.filter(row => row.changed).length, unchanged: rows.filter(row => !row.changed).length,
          restored: rows.filter(row => row.changed && row.current.status === 'default').length });
        window.displayRequests[body.requestId] = result;
        if (window.displayMode === 'lost') { window.displayMode = ''; throw new Error('response lost'); }
        return json(result);
      }
      if (url.endsWith('/option-preparation')) {
        const state = window.db.optionPreparations?.find(({ context }) => context.productId === body.productId && context.optionId === body.optionId);
        if (!state) return json({ ok: false, code: 'POS_OPTION_UNAVAILABLE' }, 503);
        if (body.action === 'review') {
          const recipe = window.db.recipes.find((recipe) => recipe.productId === body.productId && recipe.optionId === body.optionId);
          state.context.recipeVersion = recipe?.version ?? null;
          state.context.recipeId = recipe?.id ?? null;
          state.recipeSaved = Boolean(recipe);
          return json({ ok: true, state });
        }
        const scope = body.receiptSource === 'manual' ? 'manual' : body.optionOrigin === 'app-manual' ? 'edited' : 'pos';
        if (body.action === 'prepare' && state.sources[scope].verified && body.confirmed) {
          state.plan = { version: 1, itemIds: body.itemIds, materials: state.context.materials,
            recipeVersion: state.context.recipeVersion };
          state.sources[scope].current = true;
          state.sources[scope].planVersion = 1;
          if (window.preparationMode === 'lost') { window.preparationMode = ''; throw new Error('Simulated lost response'); }
          return json({ ok: true, state, changed: true });
        }
        return json({ ok: false, code: 'POS_OPTION_REVIEW' }, 409);
      }
      if (url.endsWith('/menu-connection')) {
        if (window.connectionMode === 'conflict') {
          window.connectionMode = '';
          window.db.mappings.find(mapping => mapping.id === body.mappingId).version += 1;
          return json({ ok:false, code:'POS_DEDUCTION_CONFLICT' }, 409);
        }
        let result = window.connectionRequests[body.requestId];
        if (!result) {
          const parent = window.db.mappings.find(mapping => mapping.id === body.mappingId);
          const keg = window.db.kegs.find(link => link.id === body.kegId);
          if (!body.confirmed || parent.version !== body.version) return json({ ok:false, code:'POS_DEDUCTION_CONFLICT' }, 409);
          parent.version += 1;
          if (keg) { keg.quantity = Number(body.quantity); keg.updatedAt = '2026-12-31T10:00:00.123457+00:00'; }
          else {
            parent.inventoryItemId = body.newItem.id;
            parent.sourceQuantity = Number(body.quantity);
            parent.sourceUnit = 'ml';
            parent.sourcePackageQuantity = body.newItem.pack;
            parent.sourcePackageUnit = 'ml';
            parent.multiplier = Math.round(parent.sourceQuantity / body.newItem.pack * 1e4) / 1e4;
          }
          result = window.connectionRequests[body.requestId] = { changed:true, version: parent.version };
        }
        if (window.connectionMode === 'lost') { window.connectionMode = ''; throw new Error('lost'); }
        return json({ ok:true, result });
      }
      if (advancedConflict && url.includes('/mappings/34/recipes/')) {
        if (advancedConflict === 'unit') {
          const sibling = url.endsWith('/82');
          return json({ ok:true,mappingVersion:9,recipe:{
            id:sibling ? 82 : 81,version:5,inventory_item_id:sibling ? 3 : 1,quantity_per_pos_unit:body.quantityPerPosUnit,
            managed_unit_snapshot:sibling ? 'kg' : 'g',is_active:true,is_required:true,
          } });
        }
        return json({ ok:false, code:'POS_DEDUCTION_CONFLICT',error:'Recipe changed. Reload and retry.' },409);
      }
      if (url.endsWith('/menu-deduction')) {
        if (!window.deductionEnabled) return json({ ok: false, code: 'POS_DEDUCTION_UNAVAILABLE' }, 503);
        if (window.deductionMode === 'conflict') return json({ ok:false, code:'POS_DEDUCTION_CONFLICT' }, 409);
        if (window.deductionMode === 'forbidden') return json({ ok:false, code:'POS_DEDUCTION_FORBIDDEN' }, 403);
        let result = window.deductionRequests[body.requestId];
        if (!result) {
          const current = window.db.mappings.find((mapping) => mapping.productId === body.productId && mapping.optionId === body.optionId);
          const recipe = window.db.recipes.find((entry) => entry.id === body.recipeId && entry.version === body.recipeVersion);
          if (!recipe) return json({ ok:false, code:'POS_DEDUCTION_CONFLICT' }, 409);
          const rows = current.rows.map((row) => body.excludeRowIds.includes(row.id)
            ? { ...row, active:false,version:row.version+1 }
            : { ...row, quantity:recipe.lines.find((line) => line.inventoryItemId === row.inventoryItemId)?.quantity / 1000, version:row.version+1 });
          const next = { ...current, version:current.version+1, rows };
          window.db.mappings = [...window.db.mappings.filter((entry) => entry !== current), next];
          result = { changed:true, recipeVersion:recipe.version, records:[next] };
          window.deductionRequests[body.requestId] = result;
        }
        if (window.deductionMode === 'lost') { window.deductionMode = ''; throw new Error('lost'); }
        return json({ ok:true, result });
      }
      if (window.mode === 'conflict') return json({ ok: false, code: 'COST_RECIPE_CONFLICT' }, 409);
      if (window.mode === 'forbidden') return json({ ok: false, code: 'FORBIDDEN' }, 403);
      if (url.endsWith('/no-cost')) { const old = window.db.recipes.find(r => r.productId === body.productId && r.optionId === body.optionId);
        const recipe = { id: old?.id ?? window.db.recipes.length + 1, kind: body.optionId ? 'no_extra_cost' : 'option_based', targetType: body.optionId ? 'option' : 'product', productId: body.productId, optionId: body.optionId, version: (old?.version ?? 0) + 1, note: body.reason, savedAt: '2026-12-27T10:00:00Z', savedBy: 'Owner', verifiedAt: '2026-12-27T10:00:00Z', verifiedBy: 'Owner', verifiedUnitCost: body.optionId ? 0 : null, lines: [] };
        window.db.recipes = [...window.db.recipes.filter(r => r !== old), recipe]; (window.versions[recipe.id] ??= []).push(recipe); return json({ ok: true, status: 'verified', recipe: structuredClone(recipe), currentVersion: recipe.version }); }
      if (url.endsWith('/menu-costs')) {
        if (body.lines.some(({ quantity }) => !(quantity > 0 && quantity < 1e9) || Number(quantity.toFixed(4)) !== quantity)) {
          return json({ ok: false, code: 'COST_RECIPE_INVALID' }, 400);
        }
        let recipe = window.requests[body.requestId];
        if (!recipe) { const old = window.db.recipes.find(r => r.productId === body.productId && r.optionId === body.optionId);
          recipe = { id: old?.id ?? window.db.recipes.length + 1, kind: 'recipe', targetType: body.optionId ? 'option' : 'product', productId: body.productId, optionId: body.optionId, version: (old?.version ?? 0) + 1, note: body.note || null, savedAt: '2026-12-26T10:00:00Z', savedBy: 'Owner', verifiedAt: null, verifiedBy: null, verifiedUnitCost: null,
            lines: body.lines.map(l => { const i = window.db.inventory.find(x => x.id === l.inventoryItemId); return { ...l, itemName: i.nameVi, itemUnit: i.unit, itemContentQuantity: i.contentQuantity, itemContentUnit: i.contentUnit }; }) };
          window.requests[body.requestId] = recipe; window.db.recipes = [...window.db.recipes.filter(r => r !== old), recipe]; (window.versions[recipe.id] ??= []).push(recipe); }
        if (window.mode === 'lost') { window.mode = ''; throw new Error('lost'); }
        return json({ ok: true, status: 'saved', recipe: structuredClone(recipe), currentVersion: window.db.recipes.find(r => r.id === recipe.id).version }); }
      const recipe = window.db.recipes.find(r => r.id === Number(url.split('/').pop())); const price = new Map(body.shownPrices), content = l => l.unit === l.itemUnit ? 1 : l.itemContentQuantity;
      Object.assign(recipe, { verifiedAt: '2026-12-26T11:00:00Z', verifiedBy: 'Owner', verifiedUnitCost: body.shownCost, lines: recipe.lines.map(l => ({ ...l, verifiedUnitPrice: price.get(l.inventoryItemId), verifiedManagedQuantity: l.quantity / content(l), verifiedCost: price.get(l.inventoryItemId) * l.quantity / content(l) })) });
      return json({ ok: true, status: 'verified', recipe: structuredClone(recipe) }); };
    window.mount();
  }, { lang, data, user, deductionEnabled, advancedConflict });
  return page;
}
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('dialog[open], dialog[open] section, dialog[open] footer')].every(n => n.scrollWidth <= n.clientWidth + 1));
const shot = async (page, name) => { assert.ok(await fits(page), `${name}: no sideways scroll`); if (out) await page.screenshot({ path: `${out}/${name}.png` }); };
const row = (page, id) => page.locator(`[data-menu="${id}"]`);
// The part button first: a menu is listed under its own part only.
const PART = { 1: 'etc', 2: 'bar', 3: 'bar', 4: 'kitchen', 5: 'kitchen', 6: 'etc' };
const see = async (page, id) => { await page.locator(`[data-part="${PART[id]}"]`).click(); return row(page, id); };
// What the row says, then cost and sales in the recipe screen.
const originalRecipe = async (dialog, lang) => {
  const text = menuConnectionText[lang];
  await dialog.getByText(text.admin, { exact: true }).click();
  await dialog.getByRole('button', { name: text.recipe, exact: true }).click();
};
const info = async (page, id) => {
  const d = page.getByRole('dialog'), target = await see(page, id), line = await target.innerText();
  await target.click();
  if (await target.locator('[data-connection]').count()) await originalRecipe(d, 'ko');
  await d.locator('[data-fold=cost] summary').click();
  const text = `${line}\n${await d.locator('[data-fold=cost]').innerText()}`;
  await d.locator('header button').last().click();
  await d.waitFor({ state: 'detached' });
  return text;
};
const search = async (page, t) => { const d = page.getByRole('dialog'); if (!await d.locator('[data-add]').count()) await d.getByRole('button', { name: t.add, exact: true }).click(); return d.getByRole('searchbox', { name: t.addSearch }); };
const add = async (page, t, text, id, quantity) => { const d = page.getByRole('dialog'); await (await search(page, t)).fill(text); await d.locator(`[data-item="${id}"]`).click(); await d.locator(`[data-line="${id}"] input[inputmode=decimal]:focus`).waitFor(); await d.locator(`[data-line="${id}"] input[inputmode=decimal]`).fill(quantity); };
const fixture = () => maintenanceFixture('app/(protected)/admin/pos/mappings/page.tsx', stubs, { css });

for (const width of [320, 390, 1280]) test(`B menu display move and restore in KO and VI at ${width}px`, async () => {
  const f = await fixture();
  try {
    const menus = [...DATA.menus, ...['B52', 'B54', 'B55', 'Một tên món rất dài không được tràn ngang ở màn hình nhỏ', 'Rượu absinthe 69', 'Rượu Tequila Shot']
      .map((name, i) => menu(71 + i, `W${i + 1}`, name, 'Shot', 60000))].map(menu => ({ ...menu, displayBranchId: 'synthetic' }));
    const reviewCode = 'W' + '9'.repeat(256);
    menus.push({ ...menu(77, reviewCode, '긴이름검토'.repeat(16), 'Shot', 1),
      nameVi: 'Tên dài cần kiểm tra '.repeat(16), displayBranchId: 'synthetic' });
    const displayClassifications = menus.map(({ id, posItemId, code }) => {
      const display = classifyMenu(code);
      return { productId: id, source: 'cukcuk', branchId: 'synthetic', posItemId, code, revision: 0,
        editable: id !== 77, defaultDisplay: display, display, status: id === 77 ? 'review' : 'default' };
    });
    const data = { ...DATA, menus, displayClassifications, canManageDisplayClassifications: true };
    for (const lang of ['ko', 'vi']) {
      const p = displayClassificationText[lang];
      const page = await open(f, { lang, width, data });
      const dialog = page.locator('[data-display-manager]');
      const w6 = dialog.locator('[data-display-menu="76"]').getByRole('checkbox');
      const mainGear = page.getByRole('button', { name: p.title });
      await mainGear.waitFor();
      assert.ok(await mainGear.evaluate(el => el.getBoundingClientRect().width >= 44 && el.getBoundingClientRect().height >= 44));
      if (lang === 'ko' && width === 390) await shot(page, 'B-KO-390-list');
      await mainGear.click();
      await dialog.locator('[data-display-part=bar]').click();
      await dialog.locator('[data-display-category=W]').click();
      const review = dialog.locator('[data-display-menu="77"]');
      const searchbox = dialog.getByRole('searchbox', { name: p.search });
      await searchbox.fill(reviewCode);
      await review.getByText(p.review, { exact: false }).waitFor();
      assert.equal(await review.getByRole('checkbox').isDisabled(), true);
      assert.equal(await dialog.getByRole('checkbox', { name: p.selectVisible }).isDisabled(), true);
      assert.equal(await dialog.evaluate(el => el.scrollWidth > el.clientWidth), false);
      await searchbox.clear();
      await w6.focus();
      await w6.press('Space');
      assert.equal(await dialog.getByRole('checkbox', { name: p.selectVisible }).evaluate(el => el.indeterminate), true);
      if (lang === 'vi' && width === 320) await shot(page, 'B-VI-320-select');
      if (lang === 'ko' && width === 390) await shot(page, 'B-KO-390-select');
      await searchbox.fill('B52');
      assert.equal(await dialog.locator('[data-display-menu="76"]').count(), 0);
      await dialog.getByText(p.hidden(1), { exact: true }).waitFor();
      await dialog.getByRole('checkbox', { name: p.selectVisible }).check();
      await dialog.getByText(p.selected(2), { exact: true }).waitFor();
      await page.evaluate(() => { window.confirmAnswer = false; });
      await page.keyboard.press('Escape');
      await dialog.getByText(p.selected(2), { exact: true }).waitFor();
      await page.evaluate(() => { window.confirmAnswer = true; });
      const nextLang = lang === 'ko' ? 'vi' : 'ko';
      await page.evaluate(next => { window.qa.lang = next; window.mount(); }, nextLang);
      await dialog.getByText(displayClassificationText[nextLang].selected(2), { exact: true }).waitFor();
      await page.evaluate(lang => { window.qa.lang = lang; window.mount(); }, lang);
      assert.equal(await searchbox.inputValue(), 'B52');
      assert.deepEqual(await page.evaluate(() => window.gets), ['/api/admin/pos/menu-costs/core']);
      await dialog.getByRole('button', { name: p.moveSelected(2) }).click();
      await dialog.getByRole('button', { name: p.cancel, exact: true }).click();
      assert.equal(await page.evaluate(() => window.sent.length), 0);
      if (lang === 'ko' && width === 390) {
        await dialog.getByRole('button', { name: p.clear }).click();
        await searchbox.clear();
        await w6.check();
        await dialog.getByRole('button', { name: p.moveSelected(1) }).click();
        await dialog.locator('[data-target-part=etc]').click();
        await dialog.getByLabel(p.targetCategory).selectOption('Z');
        await shot(page, 'B-KO-390-preview');
        await dialog.getByRole('button', { name: p.cancel, exact: true }).click();
        await searchbox.fill('B52');
        await dialog.getByRole('checkbox', { name: p.selectVisible }).check();
      }
      await dialog.getByRole('button', { name: p.moveSelected(2) }).click();
      await dialog.locator('[data-target-part=etc]').click();
      await dialog.getByLabel(p.targetCategory).selectOption('Z');
      assert.ok((await dialog.locator('[data-display-comparison]').innerText()).includes(p.changed(2)));
      assert.ok((await dialog.innerText()).includes(menuDisplayName({ part: 'bar', category: 'W' }, lang)));
      assert.ok((await dialog.innerText()).includes(menuDisplayName({ part: 'etc', category: 'Z' }, lang)));
      assert.equal(await dialog.evaluate(el => el.scrollWidth > el.clientWidth), false);
      if (width === 390) {
        await page.evaluate(() => { window.displayMode = 'conflict'; });
        await dialog.getByRole('button', { name: p.save(2) }).click();
        await dialog.getByRole('alert').getByText(p.conflict, { exact: false }).waitFor();
        await dialog.getByRole('button', { name: p.refresh }).click();
        await dialog.getByText(p.selected(2), { exact: true }).waitFor();
        await dialog.getByRole('button', { name: p.moveSelected(2) }).click();
        assert.equal(await dialog.getByLabel(p.targetCategory).inputValue(), 'Z');
      }
      await page.evaluate(() => { window.displayMode = 'lost'; });
      await dialog.getByRole('button', { name: p.save(2) }).click();
      await dialog.getByRole('alert').getByText(p.uncertainty, { exact: false }).waitFor();
      await dialog.getByRole('button', { name: p.retry, exact: true }).click();
      await dialog.getByRole('status').getByText(p.saved, { exact: false }).waitFor();
      const attempts = await page.evaluate(() => window.sent);
      assert.deepEqual(attempts.at(-1), attempts.at(-2));
      await dialog.getByRole('button', { name: p.close, exact: true }).click();
      await row(page, 76).waitFor();
      assert.equal(await row(page, 76).locator('.menuCode').getAttribute('data-category-color'), 'W');
      await page.locator('[data-part=bar]').click();
      assert.equal(await row(page, 76).count(), 0);
      await mainGear.click();
      await dialog.locator('[data-display-part=etc]').click();
      await dialog.locator('[data-display-category=Z]').click();
      await w6.check();
      await dialog.locator('[data-display-menu="71"]').getByRole('checkbox').check();
      await dialog.getByRole('button', { name: p.restore, exact: true }).click();
      await dialog.getByRole('button', { name: p.saveRestore(2) }).click();
      await dialog.getByRole('status').getByText(p.restored(2), { exact: false }).waitFor();
      await dialog.getByRole('button', { name: p.close, exact: true }).click();
      await row(page, 76).click();
      await page.getByRole('dialog').getByText('Rượu Tequila Shot', { exact: true }).waitFor();
      await page.getByRole('dialog').getByRole('button', { name: menuCostText[lang].close, exact: true }).click();
      assert.deepEqual(await page.evaluate(() => window.gets),
        Array.from({ length: width === 390 ? 2 : 1 }, () => '/api/admin/pos/menu-costs/core'));
      assert.equal(await page.locator('[data-advanced]').count(), 1);
    }
  } finally { await f.close(); }
});

const prepOption = (id, name, price) => ({ id, name, price, group: 'POS' });
const prepRelation = (approved) => ({ version: approved ? 2 : null, valid: approved, source: approved ? 'cukcuk' : null,
  origin: approved ? 'pos-original' : null, validFrom: approved ? '2026-12-01T08:00:00Z' : null,
  rawId: approved ? 'synthetic-raw-approved' : null, evidence: approved ? 'Synthetic approved visual fixture' : null,
  approvedBy: approved ? 1 : null, validUntil: approved ? '2099-12-01T08:00:00Z' : null });
const prepSource = (verified = false) => ({ relationship: prepRelation(verified), canMeasure: verified,
  verified, current: false, planVersion: null });
const prepMaterial = (itemId, name, quantity, inputUnit, packQuantity, usable, managedQuantity) => ({
  itemId, name, nameVi: name, inputUnit, quantity, unit: itemId === 3 ? 'Kg' : 'Chai',
  packQuantity, packUnit: packQuantity ? 'ml' : null, usable, managedQuantity,
});
const prepBasis = (productId, optionId, policy, over = {}) => ({
  context: { productId, posId: `synthetic-product-${productId}`, optionId, policy, recipeId: null, recipeVersionId: null,
    recipeVersion: null, baseRecipeVersion: null, materials: [], ...over.context },
  catalogIds: [optionId],
  observedRawId: `synthetic-raw-${optionId}`, optionActive: true, policyHold: false, policyAllowed: true,
  verified: Boolean(over.verified), measured: Boolean(over.verified), recipeSaved: false,
  sources: { pos: prepSource(over.verified), manual: prepSource(over.verified), edited: prepSource() }, plan: null,
});

for (const width of [320, 390, 1280]) test(`B2 approved design states in KO and VI at ${width}px`, async () => {
  const f = await fixture();
  try {
    const menus = DATA.menus.map(entry => entry.id === 3 ? { ...entry, code: 'T2', name: 'GIN TONIC',
      options: [prepOption('bombay', 'Bombay Sapphire Gin', 170000), prepOption('roku', 'Roku Japan Gin', 200000),
        prepOption('song', 'Song Cai Floral Gin (vietnamese gin)', 220000)] } : entry);
    menus.push(menu(8, 'B1', 'Fried Chicken / 후라이드 치킨 반마리', 'Chicken', 190000,
      { options: [prepOption('whole', 'Một con / 한마리', 160000)] }));
    const saved = (id, optionId, itemId, itemName, pack, amount, verifiedAt = null) => ({
      id, targetType: 'option', productId: 3, optionId, version: 1, kind: 'recipe', note: null,
      savedAt: '2026-12-01T00:00:00Z', savedBy: 'Owner', verifiedAt, verifiedBy: verifiedAt ? 'Owner' : null,
      verifiedUnitCost: verifiedAt ? 18000 : null, lines: [{ inventoryItemId: itemId, quantity: amount, unit: 'ml',
        itemName, itemUnit: 'Chai', itemContentQuantity: pack, itemContentUnit: 'ml' }],
    });
    const data = { ...DATA, menus, canApproveOptionRelations: true,
      inventory: [...DATA.inventory, item(8, 'Bombay Sapphire Gin 750ml', 'Bombay Sapphire Gin 750ml', 'Chai', 560000,
        { contentQuantity: 700, contentUnit: 'ml' }), item(9, 'Song Cai Floral Gin', 'Song Cai Floral Gin', 'Chai', 450000,
        { contentQuantity: 750, contentUnit: 'ml' })],
      mappings: DATA.mappings.filter(entry => entry.optionId !== 'jack'),
      recipes: [saved(10, 'bombay', 8, 'Bombay Sapphire Gin 750ml', 700, 45), saved(11, 'song', 9, 'Song Cai Floral Gin', 750, 30, '2026-12-02T00:00:00Z')],
      optionPreparations: [
        prepBasis(8, 'whole', 'increment_only'),
        prepBasis(3, 'bombay', 'complete_drink', { context: { recipeVersion: 1, recipeId: 10, recipeVersionId: 10,
          materials: [prepMaterial(8, 'Bombay Sapphire Gin 750ml', 45, 'ml', 700, false, 0.0643)] } }),
        prepBasis(3, 'roku', 'complete_drink'),
        prepBasis(3, 'song', 'complete_drink', { verified: true, context: { recipeVersion: 1, recipeId: 11, recipeVersionId: 11,
          materials: [prepMaterial(9, 'Song Cai Floral Gin', 30, 'ml', 750, true, 0.04)] } }),
      ],
    };
    for (const lang of ['ko', 'vi']) {
      const page = await open(f, { lang, width, data });
      const t = menuCostText[lang], p = optionPreparationText[lang], d = page.getByRole('dialog');
      const card = d.locator('[data-option-preparation]');
      const close = () => d.getByRole('button', { name: t.close, exact: true }).click();
      const overflow = () => d.evaluate(el => el.scrollWidth > el.clientWidth);
      const capture = name => width === 390 && ((lang === 'ko' && name === 'review') || (lang === 'vi' && name === 'ready-comparison'))
        ? shot(page, `B2-FIX-01-${lang}-${width}-${name}`) : Promise.resolve();
      await page.locator('[data-part=kitchen]').click();
      await row(page, 8).click();
      await d.locator('[data-option-rows] button').first().click();
      await d.getByText(p.half, { exact: true }).waitFor();
      assert.equal(await card.count(), 0);
      await add(page, t, 'pasley', 4, '1200.125');
      await d.locator('[data-line="4"] input[inputmode=decimal]').blur();
      assert.equal(await d.locator('[data-line="4"] input[inputmode=decimal]').inputValue(), '1,200.125');
      await page.evaluate(() => { window.confirmAnswer = false; });
      await close();
      assert.equal(await d.locator('[data-line="4"] input[inputmode=decimal]').count(), 1);
      assert.equal(await overflow(), false);
      await capture('kitchen-increment');
      await page.evaluate(() => { window.confirmAnswer = true; });
      await close();
      await (await see(page, 3)).click();
      await d.getByText(p.bar, { exact: true }).waitFor();
      assert.equal(await d.locator('[data-add]').count(), 0);
      assert.equal(await d.locator('[data-option-rows] button').count(), 3);
      for (const price of ['170,000', '200,000', '220,000']) assert.match(await d.locator('[data-option-rows]').innerText(), new RegExp(price));
      await capture('bar-options');
      await d.locator('[data-option-rows] button').filter({ hasText: 'Bombay' }).click();
      await d.getByText(p.materialWarning, { exact: true }).waitFor();
      assert.equal(await card.getByRole('button', { name: p.save }).isDisabled(), true);
      assert.equal(await card.evaluate(el => el === el.parentElement.lastElementChild), true);
      assert.equal(await overflow(), false);
      await card.scrollIntoViewIfNeeded();
      await capture('review');
      await close();
      await row(page, 3).click();
      await d.locator('[data-option-rows] button').filter({ hasText: 'Song Cai' }).click();
      const relation = d.locator('[data-option-relationship]');
      await relation.locator('summary').click();
      await relation.getByLabel(p.relationEvidence).fill('Synthetic evidence from previous source');
      await relation.getByLabel(p.validUntil).fill('2027-06-01');
      await relation.getByRole('checkbox', { name: p.confirm }).check();
      await relation.getByLabel(p.source).selectOption('edited');
      assert.equal(await relation.getByLabel(p.relationEvidence).inputValue(), '');
      assert.equal(await relation.getByLabel(p.validUntil).inputValue(), '');
      assert.equal(await relation.getByRole('checkbox', { name: p.confirm }).isChecked(), false);
      await relation.locator('summary').click();
      const save = card.getByRole('button', { name: p.save });
      assert.equal(await save.isDisabled(), true);
      await card.getByLabel(p.scope).selectOption('edited');
      assert.equal(await save.isDisabled(), true);
      await card.getByLabel(p.scope).selectOption('manual');
      await card.getByText(p.ready, { exact: true }).waitFor();
      await card.getByText(p.comparison, { exact: true }).click();
      await card.getByRole('checkbox', { name: p.confirm }).check();
      assert.ok(await save.evaluate(el => el.getBoundingClientRect().height >= 44));
      assert.equal(await overflow(), false);
      await save.scrollIntoViewIfNeeded();
      await capture('ready-comparison');
      await page.evaluate(() => { window.preparationMode = 'lost'; });
      await save.click();
      await d.getByText(p.retry, { exact: true }).waitFor();
      assert.equal(await card.getByText(p.prepared, { exact: true }).count(), 0);
      await d.getByRole('button', { name: p.retrySame }).click();
      await card.getByText(p.prepared, { exact: true }).waitFor();
      assert.match(await card.locator('[data-preparation-source=manual]').innerText(), new RegExp(p.prepared));
      assert.ok(!(await card.locator('[data-preparation-source=pos]').innerText()).includes(p.prepared));
      await card.getByText(p.stopped, { exact: true }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.gets), ['/api/admin/pos/menu-costs/core']);
      const sent = await page.evaluate(() => window.sent);
      assert.equal(sent.length, 2);
      assert.deepEqual(sent[0], sent[1], 'lost response retries the exact request including source and request ID');
      assert.equal(sent[0].body.receiptSource, 'manual');
      await page.evaluate(() => {
        const state = window.db.optionPreparations.find(({ context }) => context.optionId === 'song');
        for (const scope of ['pos', 'manual']) {
          state.sources[scope].relationship.valid = false;
          state.sources[scope].verified = false;
          state.sources[scope].current = false;
        }
        state.verified = false;
      });
      await card.getByRole('button', { name: p.refresh }).click();
      await d.locator('.variantHeading [data-status="needs_fix"]').waitFor();
      assert.equal(await card.getByRole('button', { name: p.save }).isDisabled(), true);
      await d.getByText(p.historical, { exact: false }).waitFor();
      await close();
      await page.locator('[data-filter]').click();
      await page.locator('[data-recipe-filter]').selectOption('needs_fix');
      await row(page, 3).click();
      assert.equal(await d.locator('[data-option-rows] button').filter({ hasText: 'Song Cai' }).locator('[data-status="needs_fix"]').count(), 1);
      await close();
      assert.deepEqual(await page.evaluate(() => window.gets), ['/api/admin/pos/menu-costs/core']);
    }
  } finally { await f.close(); }
});

for (const width of [320, 390, 1280]) test(`A2 option and set details in KO and VI at ${width}px`, async () => {
  const f = await fixture();
  try {
    const option = (id, name, price) => ({ id, name, price, group: 'POS' });
    const menus = DATA.menus.map(entry => entry.id === 3 ? {
      ...entry, code: 'T2', name: 'GIN TONIC', options: [
        option('gin1', 'Bombay Sapphire Gin', 170000), option('gin2', 'Roku Japan Gin', 200000),
        option('gin3', 'Song Cai Floral Gin (vietnamese gin)', 220000),
      ],
    } : entry.id === 4 ? {
      ...entry, strictSet: true, children: [{ productId: 5, quantity: 1, name: 'Pizza salami' },
        { productId: 9, quantity: 1, name: 'Bánh mì cà chua' }, { productId: 7, quantity: 1, name: 'Chicken' }],
    } : entry.id === 5 ? { ...entry, code: 'A5', name: 'Pizza salami / 살라미 피자' } : entry);
    menus.push(menu(7, 'B1-CB', 'Gà chiên một con / 후라이드 치킨 한마리', 'Chicken', 0),
      menu(8, 'B1', 'Gà chiên nửa con / 후라이드 치킨 반마리', 'Chicken', 190000, {
        options: [option('whole', 'Một con / 한마리', 160000)],
      }),
      menu(9, 'F5', 'Bánh mì cà chua / 토마토 바게트', 'Baguette', 0),
      menu(10, 'J7', 'Món có tùy chọn / 옵션 메뉴', 'Kitchen', 270000, { options: [option('spicy', 'Cay / 매운맛', 0)] }),
      menu(11, 'CB4', 'Combo', 'Combo', 500000, {
        strictSet: true, children: [{ productId: 10, quantity: 1, name: 'Món có tùy chọn' }],
      }),
      menu(12, 'CB2', 'Inner set', 'Combo', 500000, {
        strictSet: true, children: [{ productId: 5, quantity: 1, name: 'Pizza salami' }],
      }),
      menu(13, 'CB3', 'Outer set', 'Combo', 500000, {
        strictSet: true, children: [{ productId: 12, quantity: 1.25, name: 'Inner set' }],
      }));
    const data = { ...DATA, menus, mappings: [
      ...DATA.mappings.filter(entry => entry.productId !== 3 || entry.optionId === null),
      ...menus.find(entry => entry.id === 3).options.map(({ id }) => mapping(3, 'recipe', { optionId: id, active: true })),
      mapping(8, 'recipe', { optionId: 'historical' }), mapping(11, 'combo'),
      mapping(12, 'direct', { inventoryItemId: 3 }), mapping(13, 'combo'),
    ], inventory: [...DATA.inventory,
      item(8, 'Bombay Sapphire Gin', 'Bombay Sapphire Gin', 'Chai', 560000, { contentQuantity: 750, contentUnit: 'ml' }),
      item(9, 'Tonic water', 'Tonic water', 'Lon', null, { contentQuantity: 330, contentUnit: 'ml' }),
    ] };
    for (const lang of ['ko', 'vi']) {
      const page = await open(f, { lang, width, data });
      const t = menuCostText[lang], v = menuVariantsText[lang], dialog = page.getByRole('dialog');
      const prefix = `A2-${lang}-${width}`;
      const close = () => dialog.getByRole('button', { name: t.close, exact: true }).click();
      await page.locator('[data-part=kitchen]').click();
      await row(page, 8).click();
      assert.equal(await dialog.locator('[data-add]').count(), 0);
      assert.ok((await dialog.innerText()).includes(v.historical));
      await shot(page, `${prefix}-kitchen`);
      await dialog.getByRole('button', { name: new RegExp(v.base) }).click();
      await dialog.locator('[data-add]').waitFor();
      await dialog.getByRole('button', { name: /^←/ }).click();
      await dialog.locator('[data-option-rows] button').first().click();
      await add(page, t, 'pasley', 4, '45.125');
      await page.evaluate(() => { window.confirmAnswer = false; });
      await dialog.getByRole('button', { name: /^←/ }).click();
      assert.equal(await dialog.locator('[data-line="4"] input[inputmode=decimal]').inputValue(), '45.125');
      assert.equal(await dialog.locator('[data-deduction-summary]').count(), 0);
      await dialog.getByRole('button', { name: t.save, exact: true }).click();
      await dialog.getByText(t.saved(1)).waitFor();
      assert.equal(await dialog.locator('[data-deduction-summary]').count(), 1);
      await shot(page, `${prefix}-option-editor`);
      await dialog.getByRole('button', { name: /^←/ }).click();
      assert.ok((await dialog.locator('[data-option-rows]').innerText()).includes(t.status.draft));
      await close();
      await row(page, 4).click();
      assert.equal(await dialog.locator('[data-add]').count(), 0);
      assert.match(await dialog.innerText(), /B1-CB/);
      await shot(page, `${prefix}-set`);
      await dialog.locator('[data-set-members] button').filter({ hasText: 'B1-CB' }).click();
      await dialog.locator('[data-add]').waitFor();
      await close();
      await row(page, 11).click();
      assert.ok((await dialog.innerText()).includes(v.setIssues.options));
      await dialog.locator('[data-set-members] button').click();
      assert.match(await dialog.locator('[data-option-rows]').innerText(), /\+0₫/);
      await close();
      const pickDeduction = async (value) => {
        await page.locator('[data-filter]').click();
        await page.locator('[data-deduction-filter]').selectOption(value);
      };
      await pickDeduction('combo');
      assert.equal(await row(page, 13).count(), 0, 'nested set is not a normal connection');
      await pickDeduction('review');
      assert.equal(await row(page, 13).getAttribute('data-deduction-status'), 'review');
      await row(page, 13).click();
      assert.match(await dialog.locator('[data-set-members]').innerText(), /1\.25/);
      assert.ok((await dialog.locator('[data-set-members]').innerText()).includes(v.setIssues.nested));
      assert.equal(await dialog.locator('[data-set-members] button').count(), 0);
      assert.equal(await dialog.locator('[data-total]').innerText(), v.unavailable);
      await close();
      await pickDeduction('all');
      await (await see(page, 3)).click();
      assert.equal(await dialog.locator('[data-add]').count(), 0);
      assert.match(await dialog.locator('[data-option-rows]').innerText(), /170,000₫[\s\S]*220,000₫/);
      await shot(page, `${prefix}-bar`);
      assert.deepEqual(await page.evaluate(() => window.gets), ['/api/admin/pos/menu-costs/core']);
      assert.deepEqual((await page.evaluate(() => window.sent)).map(({ url, body }) => [url, body.productId, body.optionId]),
        [['/api/admin/pos/menu-costs', 8, 'whole']]);
      await dialog.locator('[data-option-rows] button').first().click();
      await add(page, t, 'Bombay', 8, '45');
      await add(page, t, 'Tonic water', 9, '150');
      await dialog.getByRole('button', { name: t.save, exact: true }).click();
      await dialog.getByText(t.saved(1)).waitFor();
      const deductionCard = dialog.locator('[data-deduction-summary]');
      await deductionCard.waitFor();
      await shot(page, `${prefix}-bar-editor`);
      assert.equal(await deductionCard.evaluate(el => el === el.parentElement.lastElementChild), true);
      await deductionCard.scrollIntoViewIfNeeded();
      await shot(page, `${prefix}-bar-deduction`);
      await expandDeduction(dialog);
      assert.ok(await deductionCard.getByText(v.hold, { exact: true }).isVisible());
      assert.ok(await deductionCard.getByRole('button', { name: menuDeductionText[lang].saveConnection }).isDisabled());
      assert.deepEqual(await page.evaluate(() => window.gets), ['/api/admin/pos/menu-costs/core']);
      assert.deepEqual((await page.evaluate(() => window.sent)).map(({ body }) => [body.productId, body.optionId]), [[8, 'whole'], [3, 'gin1']]);
      await close();
    }
  } finally {
    await f.close();
  }
});

test('A1-FIX-02 confirmed save, uncertain retry, stale re-read and draft preservation in KO and VI', async () => {
  const f = await fixture();
  const data = {
    ...DATA, connectionWrites: true,
    menus: [...DATA.menus, menu(11, 'W5', 'Long direct title / 긴 잔술 메뉴', 'Bar', 100000)],
    mappings: [...DATA.mappings.filter(({ productId }) => productId !== 1),
      mapping(1, 'manual', { id: 15, version: 1, active: true, codeSnapshot: 'L3' }),
      mapping(11, 'direct', { id: 25, version: 1, active: true, codeSnapshot: 'W5', inventoryItemId: 1, multiplier: 0.0714,
        sourceQuantity: 50, sourceUnit: 'ml', sourcePackageQuantity: 700, sourcePackageUnit: 'ml' }),
    ],
    kegs: [{ ...DATA.kegs[0], id: 9, updatedAt: '2026-12-31T10:00:00.123456+00:00' }],
  };
  try {
    for (const lang of ['ko', 'vi']) {
      const c = menuConnectionText[lang], t = menuCostText[lang], page = await open(f, { lang, width: lang === 'ko' ? 390 : 320, data });
      for (const [id, part, quantity] of [[11, 'bar', '45'], [1, 'etc', '350']]) {
        await page.locator(`[data-part=${part}]`).click();
        await row(page, id).click();
        const dialog = page.getByRole('dialog');
        const amount = dialog.locator('input[inputmode=decimal]');
        const save = dialog.getByRole('button', { name: c.save, exact: true });
        assert.equal(await save.isDisabled(), true);
        if (id === 11) {
          assert.equal(await dialog.locator('[data-connection-quantity] dd').innerText(), '0.0714 Chai');
          await amount.fill('0.0349');
          assert.equal(await dialog.getByRole('checkbox', { name: c.confirm }).isDisabled(), true);
          assert.equal(await save.isDisabled(), true);
        }
        await amount.fill(quantity);
        if (id === 11) assert.equal(await dialog.locator('[data-connection-quantity] dd').innerText(), '0.0643 Chai');
        await dialog.getByRole('checkbox', { name: c.confirm }).check();
        await page.evaluate(mode => { window.connectionMode = mode; }, id === 11 ? 'lost' : 'conflict');
        await save.click();
        if (id === 11) {
          await dialog.getByText(c.uncertain).waitFor();
          assert.equal(await amount.inputValue(), quantity);
          assert.equal(await amount.isDisabled(), true);
          await dialog.getByRole('button', { name: c.retry }).click();
        } else {
          await dialog.getByText(c.stale).waitFor();
          assert.equal(await amount.inputValue(), quantity);
          await dialog.getByRole('button', { name: t.reload }).click();
          assert.equal(await amount.inputValue(), quantity);
          await dialog.getByRole('checkbox', { name: c.confirm }).check();
          await save.click();
        }
        await dialog.getByText(c.saved, { exact: true }).waitFor();
        if (id === 11) assert.equal(await dialog.locator('[data-connection-quantity] dd').innerText(), '0.0643 Chai');
        await dialog.getByRole('button', { name: t.close, exact: true }).click();
        await dialog.waitFor({ state: 'detached' });
      }
      const { sent, gets, versions } = await page.evaluate(() => ({ sent: window.sent, gets: window.gets,
        versions: window.db.mappings.filter(row => [15,25].includes(row.id)).map(row => row.version) }));
      assert.equal(sent.length, 4);
      assert.equal(sent[0].body.requestId, sent[1].body.requestId);
      assert.equal(sent[2].body.kegRevision, '2026-12-31T10:00:00.123456+00:00');
      assert.notEqual(sent[2].body.requestId, sent[3].body.requestId);
      assert.deepEqual(versions, [3, 2]);
      assert.deepEqual(gets, Array(4).fill('/api/admin/pos/menu-costs/core'));
    }
    const advanced = await open(f, { query: '?view=deduction&product=11', data });
    await advanced.getByRole('button', { name: '수정', exact: true }).click();
    const advancedQuantity = advanced.locator('form input[type=number]').first();
    await advancedQuantity.fill('42');
    const form = advancedQuantity.locator('xpath=ancestor::form');
    await form.getByText(/0\.0600 Chai/).waitFor();
    await advanced.evaluate(() => { window.confirmAnswer = false; });
    await form.getByRole('button', { name: '저장', exact: true }).click();
    assert.deepEqual(await advanced.evaluate(() => window.sent), []);
    await advanced.evaluate(() => { window.confirmAnswer = true; });
    await form.getByRole('button', { name: '저장', exact: true }).click();
    await advanced.waitForFunction(() => window.sent.length === 1);
    assert.deepEqual(await advanced.evaluate(() => {
      const { url, body } = window.sent[0];
      return [url, body.action, body.version, body.quantity, body.oldItem.pack, body.confirmed];
    }), ['/api/admin/pos/menu-connection', 'edit', 1, '42', 700, true]);
  } finally { await f.close(); }
});

for (const width of [320, 390, 1280]) test(`A1 connection details and guarded drafts at ${width}px in KO and VI`, async () => {
  const f = await fixture();
  const soju = item(11, '참이슬', 'Chamisul', 'Chai', 120000, { code: 'P1', contentQuantity: 750, contentUnit: 'ml' });
  const alternative = item(12, '다른 병', 'Chai khác', 'Chai', 140000, { code: 'P10', contentQuantity: 700, contentUnit: 'ml' });
  const data = {
    ...DATA,
    menus: DATA.menus.map((entry) => entry.id === 1 ? { ...entry, code: 'L7', name: 'Bia Sapporo 3000cc' } : entry).concat(
      menu(11, 'N1', 'Chamisul / 참이슬', 'Soju', 100000),
      menu(12, 'W5', 'Tên rất dài của món W5 / 긴 메뉴 이름을 가진 바의 잔술 메뉴', 'Bar', 100000),
      menu(13, 'S6', 'Package drift', 'Bar', 100000),
    ),
    inventory: [...DATA.inventory, soju, alternative],
    mappings: [...DATA.mappings,
      mapping(11, 'direct', { inventoryItemId: 11, active: true, version: 2, codeSnapshot: 'N1' }),
      mapping(12, 'direct', { inventoryItemId: 11, active: true, version: 3, codeSnapshot: 'W5',
        multiplier: 0.0667, sourceQuantity: 50, sourceUnit: 'ml', sourcePackageQuantity: 750, sourcePackageUnit: 'ml' }),
      mapping(13, 'direct', { inventoryItemId: 11, active: true, version: 3, codeSnapshot: 'S6',
        multiplier: 0.0714, sourceQuantity: 50, sourceUnit: 'ml', sourcePackageQuantity: 700, sourcePackageUnit: 'ml' }),
    ],
    kegs: [{ ...DATA.kegs[0], quantity: 2700 }],
  };
  try {
    for (const lang of ['ko', 'vi']) {
      const page = await open(f, { width, lang, data });
      const t = menuCostText[lang], c = menuConnectionText[lang], dialog = page.getByRole('dialog');
      const openMenu = async (code, id) => {
        await page.locator(`[data-part=${classifyMenu(code).part}]`).click();
        await row(page, id).click();
        await dialog.waitFor();
      };
      const close = () => dialog.getByRole('button', { name: t.close, exact: true }).click();
      const amount = dialog.locator('input[inputmode=decimal]');
      const dismiss = async () => { await close(); await dialog.waitFor({ state: 'detached' }); };
      if (lang === 'ko' && width === 390) {
        await page.locator(`[data-part=${classifyMenu('N1').part}]`).click();
        await row(page, 11).waitFor();
        await shot(page, 'a1-ko-390-list');
      }
      await openMenu('N1', 11);
      assert.equal(await amount.inputValue(), '1');
      assert.equal(await dialog.getAttribute('data-connection-editor'), 'direct');
      if (lang === 'ko' && width === 390) await shot(page, 'a1-ko-390-bottle');
      await dismiss();
      await openMenu('W5', 12);
      assert.equal(await row(page, 12).getAttribute('data-deduction-status'), 'direct');
      assert.equal(await amount.inputValue(), '50');
      await dialog.getByRole('button', { name: c.change }).click();
      await dialog.getByRole('searchbox').fill('P10');
      await dialog.locator('[data-item="12"]').click();
      assert.equal(await amount.inputValue(), '', 'replacement requires a fresh quantity');
      for (const value of ['0', '-1', '1,,000', '1e2', '1.234567890123456789']) {
        await amount.fill(value);
        assert.equal(await amount.getAttribute('aria-invalid'), 'true', value);
      }
      await amount.evaluate((field) => {
        field.select();
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', '1,234.567');
        field.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
      });
      assert.equal(await amount.inputValue(), '1234.567');
      await amount.evaluate((field) => {
        field.select();
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', '20,000');
        field.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
      });
      await dialog.getByText(t.ambiguousQuantity, { exact: true }).waitFor();
      await amount.blur();
      assert.equal(await amount.inputValue(), '1,234.567');
      await amount.focus();
      await amount.fill('50');
      assert.equal(await amount.inputValue(), '50');
      await amount.blur();
      assert.equal(await dialog.locator('[data-connection-quantity] dd').innerText(), '0.0714 Chai');
      await dialog.getByRole('checkbox', { name: c.confirm }).check();
      await amount.fill('45');
      assert.equal(await dialog.getByRole('checkbox', { name: c.confirm }).isChecked(), false);
      if (width === 320) {
        await page.evaluate(() => {
          Object.defineProperty(visualViewport, 'height', { configurable: true, value: 444 });
          visualViewport.dispatchEvent(new Event('resize'));
        });
        assert.ok((await dialog.locator('footer button').boundingBox()).y < 444);
        await page.evaluate(() => { delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize')); });
      }
      await dialog.getByRole('checkbox', { name: c.confirm }).check();
      assert.equal(await dialog.getByRole('button', { name: c.save }).isDisabled(), true);
      await shot(page, `a1-${lang}-${width}-direct`);
      await page.evaluate(() => { window.confirmAnswer = false; });
      await page.keyboard.press('Escape');
      assert.equal(await dialog.count(), 1);
      await page.evaluate(() => { window.confirmAnswer = true; });
      await dismiss();
      await openMenu('S6', 13);
      assert.equal(await row(page, 13).getAttribute('data-deduction-status'), 'review');
      assert.equal(await dialog.getByText(c.review, { exact: true }).isVisible(), true);
      assert.equal(await amount.inputValue(), '', 'drift requires explicit re-entry');
      await dialog.getByText(/참이슬 · 50 ml|Chamisul · 50 ml/).waitFor();
      await dismiss();
      await openMenu('L7', 1);
      assert.equal(await dialog.getAttribute('data-connection-editor'), 'keg');
      assert.equal(await row(page, 1).getAttribute('data-deduction-status'), 'keg');
      assert.equal(await amount.inputValue(), '2,700');
      await dialog.getByText('20,000 ml', { exact: true }).waitFor();
      await dialog.getByText(c.nameVolume).waitFor();
      await shot(page, `a1-${lang}-${width}-keg`);
      await dismiss();
      assert.deepEqual(await page.evaluate(() => [window.gets, window.sent]), [['/api/admin/pos/menu-costs/core'], []]);
    }
  } finally { await f.close(); }
});
const deductionToggle = dialog => dialog.locator('[data-deduction-summary] h3 button');
const expandDeduction = async dialog => {
  const toggle = deductionToggle(dialog);
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
};

test('FIX-04 a reopened editor leaves the amount blank and requires typing and reconfirmation in KO and VI', async () => {
  const f = await fixture();
  try {
    for (const [lang,width] of [['ko',390],['vi',320]]) {
      const text=menuDeductionText[lang];
      const openEditor = () => open(f,{ lang,width,query:'?view=deduction&product=3&option=jack',advancedConflict:'unit' });
      const page=await openEditor();
      const focused=page.locator('[data-focused-option=true]');
      await focused.locator('details.recipeManager > summary').click();
      const row=focused.locator('.recipeRow').first();
      const amount=row.locator('input[name=quantityPerPosUnit]');
      const confirmation=row.getByRole('checkbox',{ name:text.confirmManagedUnitAmount });
      const submit=row.locator('button[type=submit]');
      await row.getByText(text.previousUnitAmount('0.05','kg'),{ exact:true }).waitFor();
      await row.getByText(text.currentManagedUnit('g'),{ exact:true }).waitFor();
      assert.equal(await amount.inputValue(),'');
      assert.equal(await confirmation.isEnabled(),false);
      await submit.click();
      assert.deepEqual(await page.evaluate(()=>window.sent),[]);
      await amount.scrollIntoViewIfNeeded();
      await shot(page,`fix04-${lang}-drift-empty`);
      await amount.fill('50');
      await submit.click();
      assert.deepEqual(await page.evaluate(()=>window.sent),[]);
      await confirmation.check();
      await amount.fill('49');
      assert.equal(await confirmation.isChecked(),false);
      await amount.fill('50');
      await confirmation.check();
      await confirmation.scrollIntoViewIfNeeded();
      await shot(page,`fix04-${lang}-confirmed`);
      await submit.click();
      await row.getByText(text.previousUnitAmount('0.05','kg'),{exact:true}).waitFor({state:'detached'});
      assert.equal(await amount.inputValue(),'50');
      const [request] = await page.evaluate(()=>window.sent);
      assert.equal(request.body.quantityPerPosUnit,50);
      assert.equal(request.body.expectedInventory.unit,'g');
      assert.deepEqual(request.body.reconfirmedUnitBasis,{ confirmed:true,previousUnit:'kg',previousQuantity:0.05 });
      await amount.scrollIntoViewIfNeeded();
      await shot(page,`fix04-${lang}-saved`);

      await openEditor();
      await focused.locator('details.recipeManager > summary').click();
      await amount.fill('51');
      await confirmation.check();
      const sibling=focused.locator('.recipeRow').nth(1);
      await sibling.locator('input[name=quantityPerPosUnit]').fill('0.2');
      await sibling.locator('button[type=submit]').click();
      await row.getByText(text.staleRecipeBasis,{exact:true}).waitFor();
      assert.equal(await amount.inputValue(),'51','the older draft stays visible after a sibling save');
      assert.equal(await confirmation.isDisabled(),true);
      await submit.click();
      assert.equal(await page.evaluate(()=>window.sent.length),1,'an old confirmation cannot target the new parent version');
    }
  } finally { await f.close(); }
});

test('FIX-02 package drift, sibling drift and advanced conflicts are safe in Korean and Vietnamese', async () => {
  const f = await fixture();
  try {
    const common = { active:true, archived:false, version:1 };
    const pour = { id:41, inventoryItemId:1, quantity:0.0643, sourceQuantity:45, sourceUnit:'ml',
      sourcePackageQuantity:700, sourcePackageUnit:'ml', managedUnitSnapshot:'chai', active:true, required:true, version:1 };
    const saved = (id, productId, optionId) => ({ id, productId, optionId, targetType:optionId ? 'option' : 'product',
      kind:'recipe', version:1, savedAt:'2026-12-26T10:00:00Z', lines:[{ inventoryItemId:1, quantity:0.045, unit:'L',
        itemUnit:'Chai',itemContentQuantity:700,itemContentUnit:'ml' }] });
    const data = { ...DATA, recipes:[saved(9,2,null),saved(10,3,'jack')],
      inventory:DATA.inventory.map((entry) => entry.id === 1 ? { ...entry,contentQuantity:750 } : entry),
      mappings:[...DATA.mappings.filter(({ productId }) => productId !== 2 && productId !== 3),
        mapping(2,'recipe',{ ...common,id:12,codeSnapshot:'S3',targetType:'product',rows:[pour] }),
        mapping(3,'ignore',{ ...common,id:33,codeSnapshot:'T3',targetType:'product' }),
        mapping(3,'recipe',{ ...common,id:34,codeSnapshot:'T3',targetType:'option',optionId:'jack',rows:[pour] }),
        mapping(3,'ignore',{ ...common,id:35,codeSnapshot:'T3-OLD',targetType:'option',optionId:'jim' })] };
    for (const [lang,width] of [['ko',390],['vi',320]]) {
      const text = menuDeductionText[lang], t = menuCostText[lang];
      let page = await open(f,{ lang,width,data,deductionEnabled:true });
      const dialog = page.getByRole('dialog');
      const cocktail = await see(page,2);
      assert.equal(await cocktail.getAttribute('data-deduction-status'),'review');
      await cocktail.click();
      await expandDeduction(dialog);
      assert.ok(await dialog.getByRole('button',{ name:text.saveConnection }).isDisabled());
      await dialog.locator('[data-deduction-comparison] summary').click();
      await dialog.getByText(text.compare.invalid,{ exact:true }).scrollIntoViewIfNeeded();
      await shot(page,`fix02-${lang}-package-drift`);
      await dialog.getByRole('button',{ name:t.close,exact:true }).click();
      await row(page,3).click();
      await dialog.locator('[data-option-rows]').getByRole('button', { name: `${t.open} Jack Daniel`, exact: true }).click();
      assert.equal(await dialog.locator('[data-deduction-summary]').count(), 1, 'saved option retains its read-only card');
      await expandDeduction(dialog);
      await dialog.getByText(menuVariantsText[lang].hold, { exact: true }).scrollIntoViewIfNeeded();
      assert.ok(await dialog.getByRole('button',{ name:text.saveConnection }).isDisabled());
      assert.equal(await dialog.locator('[data-advanced-target]').isVisible(), true);
      assert.deepEqual(await page.evaluate(() => window.sent),[]);
      await shot(page,`fix02-${lang}-option-blocked`);

      page = await open(f,{ lang,width,query:'?view=deduction&product=3&option=jack',advancedConflict:true });
      const focused = page.locator('[data-focused-option=true]');
      await focused.locator('details.recipeManager > summary').click();
      const recipe = focused.locator('.recipeRow').first();
      const amount = recipe.locator('[name=quantityPerPosUnit]');
      await amount.fill('0.075');
      await recipe.locator('button[type=submit]').click();
      await page.getByText(text.staleRecipeBasis,{ exact:true }).scrollIntoViewIfNeeded();
      const [sent] = await page.evaluate(() => window.sent);
      assert.deepEqual(sent.body.expectedMapping,{ id:34,version:8,productId:3,targetType:'option',optionId:'jack' });
      assert.equal(sent.body.expectedVersion,4);
      assert.deepEqual(sent.body.expectedInventory,{ id:1,unit:'Chai',packageQuantity:null,packageUnit:null });
      assert.equal(await amount.inputValue(),'0.075','the stale edit remains visible');
      await shot(page,`fix02-${lang}-advanced-conflict`);

      page = await open(f,{ lang,width,query:'?view=deduction&product=3&option=jack',advancedConflict:'package' });
      await focused.locator('details.recipeManager > summary').click();
      const source = recipe.locator('input[name=sourceQuantity][type=number]');
      assert.equal(await source.inputValue(),'','the old package amount requires a new confirmation');
      await page.getByText(text.staleRecipeBasis,{ exact:true }).scrollIntoViewIfNeeded();
      assert.deepEqual(await page.evaluate(() => window.sent),[]);
      await shot(page,`fix03-${lang}-advanced-package-recheck`);
    }
  } finally { await f.close(); }
});

test('FIX-03 shows the stored four-decimal conversion and prevents a zero deduction in Korean and Vietnamese', async () => {
  const f = await fixture();
  try {
    for (const [lang,width] of [['ko',390],['vi',320]]) {
      const text = menuDeductionText[lang];
      const saved = (quantity,unit) => ({ id:9,productId:2,optionId:null,targetType:'product',
        kind:'recipe',version:1,savedAt:'2026-12-26T10:00:00Z',lines:[{ inventoryItemId:1,quantity,unit,
          itemUnit:'Chai',itemContentQuantity:700,itemContentUnit:'ml' }] });
      const mappings = DATA.mappings.filter(({ productId }) => productId !== 2);
      const current = mapping(2,'recipe',{ id:12,version:1,codeSnapshot:'S3',targetType:'product',active:true,archived:false,
        rows:[{ id:41,inventoryItemId:1,quantity:0.0643,sourceQuantity:45,sourceUnit:'ml',active:true,required:true,
          version:1,sourcePackageQuantity:700,sourcePackageUnit:'ml',managedUnitSnapshot:'chai' }] });
      let page = await open(f,{ lang,width,deductionEnabled:true,data:{ ...DATA,mappings:[...mappings,current],recipes:[saved(0.045,'L')] } });
      const dialog = page.getByRole('dialog');
      const menu = await see(page,2);
      assert.equal(await menu.getAttribute('data-deduction-status'),'recipe');
      await menu.click();
      await expandDeduction(dialog);
      await dialog.locator('[data-deduction-comparison] summary').click();
      const unchanged = dialog.locator('[data-deduction-diff=unchanged]');
      assert.match(await unchanged.innerText(),/0\.0643 Chai/);
      await unchanged.scrollIntoViewIfNeeded();
      await shot(page,`fix03-${lang}-four-decimal`);

      page = await open(f,{ lang,width,deductionEnabled:true,data:{ ...DATA,mappings,recipes:[saved(0.02,'ml')] } });
      await (await see(page,2)).click();
      await dialog.locator('[data-line="1"] input[type=checkbox]').check();
      await dialog.getByText(text.quantityRange,{ exact:true }).scrollIntoViewIfNeeded();
      assert.equal(await deductionToggle(dialog).getAttribute('aria-expanded'), 'false', 'quantity warning visible in the collapsed card');
      await expandDeduction(dialog);
      assert.ok(await dialog.getByRole('button',{ name:text.saveConnection }).isDisabled());
      assert.deepEqual(await page.evaluate(() => window.sent),[]);
      await shot(page,`fix03-${lang}-zero-blocked`);
    }
  } finally { await f.close(); }
});

for (const width of [320, 390, 1280]) {
  test(`explicit deduction save before and after at ${width}px in Korean and Vietnamese`, async () => {
    const f = await fixture();
    try {
      const line = (inventoryItemId, quantity) => ({
        id: 40 + inventoryItemId, inventoryItemId, quantity, active:true, required:inventoryItemId === 2, version:3,
        sourceQuantity:null, sourceUnit:null, sourcePackageQuantity:null, sourcePackageUnit:null,
      });
      const recipe = { id: 51, productId: 5, optionId: null, targetType: 'product', kind: 'recipe', version: 2,
        note:null, savedAt:'2026-12-26T10:00:00Z', savedBy:'Owner', verifiedAt:null, lines:[
          { inventoryItemId:3, quantity:20, unit:'g', itemUnit:'Kg', itemContentQuantity:null, itemContentUnit:null },
          { inventoryItemId:4, quantity:10, unit:'g', itemUnit:'Gói', itemContentQuantity:220, itemContentUnit:'g' },
        ] };
      const data = { ...DATA, recipes:[recipe], mappings:[...DATA.mappings.filter((entry) => entry.productId !== 5),
        mapping(5,'recipe',{ id:20, version:6, active:true, archived:false, codeSnapshot:'A2', sourcePackageQuantity:null, sourcePackageUnit:null,
          rows:[line(2,0.01),line(3,0.015)] })] };
      for (const lang of ['ko','vi']) {
        const page = await open(f,{ width, lang, data, deductionEnabled:true }), text = menuDeductionText[lang], t = menuCostText[lang];
        const d = page.getByRole('dialog'), box = d.locator('[data-deduction-summary]'), prefix = `fix01-${lang}-${width}`;
        const row = await see(page,5);
        assert.equal(await row.getAttribute('data-deduction-status'),'recipe');
        assert.ok(!(await row.innerText()).includes(text.recipeDifference));
        await shot(page,`${prefix}-list`); await row.click();
        await box.getByText(text.recipeDifference, { exact: true }).waitFor();
        const toggle = deductionToggle(d);
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        assert.equal(await box.getByText(text.executionOff, { exact: true }).isVisible(), true);
        assert.equal(await d.locator('[data-selection-count]').innerText(), '1/2');
        assert.equal(await d.getByRole('button',{ name:text.saveConnection, exact:true }).count(), 0);
        await toggle.focus();
        await page.keyboard.press('Enter');
        const saveConnection = d.getByRole('button',{ name:text.saveConnection, exact:true });
        const confirmChange = d.getByRole('checkbox',{ name:text.confirmChange });
        await confirmChange.waitFor();
        assert.equal(await d.locator('[data-deduction-comparison]').getAttribute('open'),null);
        assert.equal(await d.locator('[data-selection-count]').innerText(),'1/2');
        assert.equal(await d.getByRole('button',{ name:t.save,exact:true }).isDisabled(),true);
        assert.equal(await saveConnection.isDisabled(),true);
        assert.ok((await saveConnection.boundingBox()).height >= 44);
        assert.equal(await box.getByText('HOLD · Shadow BLOCKED').isVisible(),false);
        assert.deepEqual(await page.evaluate(() => window.gets),['/api/admin/pos/menu-costs/core','/api/admin/pos/menu-deduction']);
        assert.deepEqual(await page.evaluate(() => window.sent),[]);
        if (width <= 390) {
          await d.locator('[data-line="3"] input[inputmode=decimal]').focus();
          await page.evaluate(() => {
            Object.defineProperty(visualViewport,'height',{ configurable:true,value:444 });
            visualViewport.dispatchEvent(new Event('resize'));
          });
          assert.ok(await d.locator('footer button').evaluate((button) => button.getBoundingClientRect().bottom <= 444));
          await shot(page,`${prefix}-keyboard`);
          await page.evaluate(() => { delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize')); });
        }
        await d.locator('[data-line="3"] input[type=checkbox]').uncheck();
        assert.equal(await saveConnection.isDisabled(),true);
        assert.equal(await box.locator('[data-deduction-disabled]').innerText(),text.emptySelection);
        await d.locator('[data-line="3"] input[type=checkbox]').check();
        await d.locator('[data-deduction-comparison] summary').click();
        await saveConnection.scrollIntoViewIfNeeded();
        await shot(page,`${prefix}-before-save`);
        await confirmChange.check();
        await toggle.press('Space');
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        await toggle.press('Enter');
        assert.equal(await confirmChange.isChecked(), true, 'reopening keeps explicit confirmation for the same selection');
        const lost = lang === 'ko' && width === 390;
        if (lost) await page.evaluate(() => { window.deductionMode = 'lost'; });
        await saveConnection.evaluate((button) => { button.click(); button.click(); });
        if (lost) {
          await d.getByText(text.retrySave).waitFor();
          assert.equal((await page.evaluate(() => window.sent)).length,1);
          await saveConnection.click();
        }
        await d.getByText(text.savedConnection,{ exact:true }).waitFor();
        await shot(page,`${prefix}-after-save`);
        const sent = await page.evaluate(() => window.sent);
        assert.equal(sent.length,lost ? 2 : 1);
        assert.deepEqual(sent[0].body.excludeRowIds,[42]);
        assert.deepEqual(sent[0].body.selected,[3]);
        if (lost) assert.equal(sent[0].body.requestId,sent[1].body.requestId);
        assert.equal(await page.evaluate(() => window.db.mappings.find((mapping) => mapping.id === 20).version),7);
        assert.deepEqual(await page.evaluate(() => window.gets),['/api/admin/pos/menu-costs/core','/api/admin/pos/menu-deduction','/api/admin/pos/menu-deduction']);

        if (width === 390) {
          const amount = d.locator('[data-line="3"] input[inputmode=decimal]');
          await amount.fill('25');
          assert.equal(await saveConnection.isDisabled(),true,'save recipe first');
          await d.getByRole('button',{ name:t.save,exact:true }).click();
          await d.getByText(t.saved(3)).waitFor();
          assert.equal(await page.evaluate(() => window.db.mappings.find((mapping) => mapping.id === 20).version),7);
          await confirmChange.check();
          await page.evaluate((mode) => { window.deductionMode = mode; }, lang === 'ko' ? 'conflict' : 'forbidden');
          await saveConnection.click();
          await d.getByText(lang === 'ko' ? text.stale : text.rejected).first().waitFor();
          assert.equal(await amount.inputValue(),'25');
          assert.equal(await saveConnection.isDisabled(),true);
          await shot(page,`${prefix}-rejected`);
          const withoutMigration = await open(f,{ width,lang,data });
          await (await see(withoutMigration,5)).click();
          await d.getByText(text.unavailable,{ exact:true }).waitFor();
          assert.equal(await deductionToggle(d).getAttribute('aria-expanded'), 'false', 'permission or availability notice remains visible');
          await expandDeduction(d);
          assert.equal(await saveConnection.isDisabled(),true);
          assert.deepEqual(await withoutMigration.evaluate(() => window.sent),[]);
        }
      }
    } finally { await f.close(); }
  });
}

for (const width of [320, 390, 1280]) {
  test(`unified details, separate deduction draft and special settings at ${width}px in both languages`, async () => {
    const f = await fixture();
    try {
      const pizza = { id: 21, productId: 5, optionId: null, targetType: 'product', kind: 'recipe', version: 2,
        note: null, savedAt: '2026-12-26T10:00:00Z', savedBy: 'Owner', verifiedAt: null, lines: [
          { inventoryItemId: 3, quantity: 20, unit: 'g', itemUnit: 'Kg', itemContentQuantity: null, itemContentUnit: null },
        ] };
      const menus = DATA.menus.map((entry) => entry.id === 4 ? {
        ...entry, children: [entry.children[0], { productId: 7, name: 'Soju / 소주', quantity: 1 }],
      } : entry);
      const data = { ...DATA, recipes: [pizza], menus: [...menus, menu(7, 'P3', 'Soju / 소주', 'Chai', 120000)],
        mappings: [...DATA.mappings.map((entry) => entry.optionId === 'jack' ? { ...entry, multiplier: 0.0643, sourcePackageQuantity: 700, sourcePackageUnit: 'ml' } : entry),
          mapping(7, 'direct', { inventoryItemId: 1 }), mapping(3, 'ignore', { optionId: 'jim' })] };
      for (const lang of ['ko', 'vi']) {
        const page = await open(f, { width, lang, data });
        const t = menuCostText[lang], text = menuDeductionText[lang], d = page.getByRole('dialog');
        const prefix = `unify-${lang}-${width}`;
        const close = () => d.getByRole('button', { name: t.close, exact: true }).click();
        const status = (value) => d.locator('[data-deduction-status]').getAttribute('data-deduction-status').then((found) => assert.equal(found, value));
        await (await see(page, 5)).waitFor(); assert.equal(await page.getByRole('tablist').count(), 0);
        await shot(page, `${prefix}-01-list`);
        await row(page, 5).click(); await status('recipe');
        const check = d.locator('[data-line="3"] input[type=checkbox]');
        assert.equal(await check.isChecked(), true);
        assert.ok(await check.locator('..').evaluate((label) => label.getBoundingClientRect().height >= 44));
        const total = await d.locator('[data-total]').innerText();
        await check.uncheck(); assert.equal(await d.locator('[data-selection-count]').innerText(), '0/1');
        await expandDeduction(d);
        assert.equal(await d.locator('[data-total]').innerText(), total, 'deduction selection does not affect cost');
        assert.equal(await d.getByRole('button', { name: text.saveConnection, exact: true }).isDisabled(), true);
        assert.equal(await d.getByRole('button', { name: t.save, exact: true }).isDisabled(), true, 'no cost edit');
        await d.locator('[data-deduction-comparison] summary').click();
        await d.locator('[data-deduction-diff=existingOnly]').waitFor();
        assert.deepEqual(await page.evaluate(() => window.sent), []);
        await page.evaluate(() => { window.confirmAnswer = false; });
        await close(); await d.waitFor(); await d.locator('[data-advanced-target]').click();
        assert.deepEqual(await page.evaluate(() => window.gets), ['/api/admin/pos/menu-costs/core']);
        await page.evaluate(() => { window.confirmAnswer = true; });
        await add(page, t, 'pasley', 4, '10');
        assert.equal(await d.locator('[data-line="4"] input[type=checkbox]').isChecked(), false, 'new ingredients start unchecked');
        await d.locator('[data-line="4"] input[type=checkbox]').check();
        await d.locator('[data-deduction-comparison] summary').scrollIntoViewIfNeeded();
        await shot(page, `${prefix}-02-pizza-draft`);
        await d.getByRole('button', { name: t.save, exact: true }).click(); await d.getByText(t.saved(3)).waitFor();
        assert.equal(await d.locator('[data-selection-count]').innerText(), '1/2');
        assert.deepEqual(await page.evaluate(() => window.db.mappings), data.mappings);
        assert.deepEqual((await page.evaluate(() => window.sent)).map(({ url, body }) => [url, body.lines.length]), [['/api/admin/pos/menu-costs', 2]]);
        await close();

        for (const [id, expected, name] of [[2, 'review', 'cocktail'], [1, 'keg', 'keg'], [4, 'combo', 'set'], [3, 'option', 'options']]) {
          await (await see(page, id)).click();
          if (id === 1) await originalRecipe(d, lang);
          await status(expected);
          assert.equal(await d.locator('[data-deduction-summary]').count(), 0);
          assert.equal(await d.locator('[data-advanced-target]').isVisible(), true);
          await shot(page, `${prefix}-${name}`); await close();
        }
        await page.locator('[data-part=etc]').click(); await row(page, 7).click(); await originalRecipe(d, lang); await status('direct');
        assert.equal(await d.locator('[data-add]').count(), 0, 'direct goods need no recipe');
        assert.equal(await d.locator('[data-deduction-summary]').count(), 0); await shot(page, `${prefix}-bottle`); await close();
        await (await see(page, 3)).click(); await d.locator('li').filter({ hasText: 'Jack Daniel' }).getByRole('button', { name: t.open }).click();
        await status('direct'); await shot(page, `${prefix}-option-detail`);
        assert.equal(await d.locator('[data-deduction-summary]').count(), 0);
        await d.locator('[data-advanced-target]').click(); await page.locator('[data-advanced-back]').waitFor();
        assert.match(page.url(), /view=deduction&product=3&option=jack/);
        await page.locator('[data-focused-option=true]').getByText('Jack Daniel').waitFor();
        await shot(page, `${prefix}-advanced`);
        await page.evaluate(() => { window.mode = 'load-failed'; });
        await page.locator('[data-advanced-back]').click();
        await page.getByText(t.staleRead).waitFor();
        assert.equal(await row(page, 3).getAttribute('data-deduction-status'), 'unknown');
      }
    } finally { await f.close(); }
  });
}

test('copy and retry keep all recipe reads on core and protect a stale draft', async () => {
  const f = await fixture();
  try {
    const t = menuCostText.ko;
    const page = await open(f);
    await (await see(page, 5)).click();
    const dialog = page.getByRole('dialog');
    const copy = dialog.locator('[data-fold=copy]');
    await copy.locator('summary').click();
    await copy.locator('select').selectOption('own');
    assert.ok(await dialog.locator('[data-line]').count() > 0);
    const save = dialog.getByRole('button', { name: t.save, exact: true });
    assert.ok(await save.isEnabled());
    assert.deepEqual(await page.evaluate(() => window.gets), ['/api/admin/pos/menu-costs/core']);
    await dialog.getByRole('button', { name: t.close, exact: true }).click();
    await page.locator('[data-advanced]').click();
    await page.locator('[data-advanced-back]').waitFor();
    await page.evaluate(() => { window.mode = 'load-failed'; });
    await page.locator('[data-advanced-back]').click();
    await page.getByRole('alert').filter({ hasText: t.staleRead }).waitFor();
    await row(page, 5).click();
    await copy.locator('summary').click();
    await copy.locator('select').selectOption('own');
    assert.ok(await dialog.locator('[data-line]').count() > 0);
    assert.ok(await save.isDisabled());
    assert.equal(await page.evaluate(() => window.sent.length), 0);
    assert.equal(await row(page, 5).getAttribute('data-deduction-status'), 'unknown');
    assert.equal(await dialog.locator('header [data-status]').getAttribute('data-status'), 'unknown');
    assert.equal(await dialog.locator('[data-deduction-status]').getAttribute('data-deduction-status'), 'unknown');
    assert.equal(await dialog.locator('[data-deduction-summary]').count(), 0);
    await page.evaluate(() => { window.mode = ''; });
    await dialog.getByRole('button', { name: t.reload, exact: true }).click();
    await dialog.getByText(t.staleRead).waitFor({ state: 'hidden' });
    assert.ok(!(await page.evaluate(() => window.gets)).includes('/api/admin/pos/menu-costs'));
    assert.equal((await page.evaluate(() => window.gets)).filter(path => path.endsWith('/menu-costs/core')).length, 3);
  } finally { await f.close(); }
});

test('list: by code first, one state per menu, cost and POS price inside, no zero cost, filters and search', async () => {
  const f = await fixture();
  try {
    const page = await open(f), t = menuCostText.ko; await (await see(page, 1)).waitFor();
    assert.deepEqual(await page.evaluate(() => window.gets), ['/api/admin/pos/menu-costs/core'], 'the deduction data is not loaded here');
    const listed = () => page.locator('[data-menu]').evaluateAll(n => n.map(x => x.dataset.menu)), pick = part => page.locator(`[data-part="${part}"]`).click(), state = async value => { await page.locator('[data-filter]').click(); await page.locator('[data-recipe-filter]').selectOption(value); };
    await pick('etc'); assert.deepEqual(await listed(), ['1', '6']); await pick('bar'); assert.deepEqual(await listed(), ['2', '3']); await pick('kitchen'); assert.deepEqual(await listed(), ['5', '4']);
    assert.deepEqual(await page.evaluate(() => { const top = s => document.querySelector(s).getBoundingClientRect().top; return [top('[data-part]'), top('[data-category]'), top('input[type=search]'), top('[data-count]'), top('[data-menu]')]; }).then(tops => tops.every((y, i) => !i || y > tops[i - 1])), true, 'part, category, search, count, list');
    assert.equal(await page.locator('main select').count(), 0); assert.equal(await page.locator('[data-count]').innerText(), '주방 전체 2'); assert.equal(await row(page, 5).innerText().then(x => x.replace(/\s+/g, ' ')), 'A2 고르곤졸라 (L) 미등록 ›');
    assert.equal(await row(page, 5).evaluate(n => n.getBoundingClientRect().height >= 44 && n.getBoundingClientRect().width === n.closest('li').getBoundingClientRect().width), true, 'the whole row opens the recipe');
    assert.doesNotMatch(await page.locator('main').innerText(), /2,000₫|280,000₫|20,720,000₫/, 'amounts are one tap away');
    assert.match(await info(page, 1), /38,775₫\s*추정/); assert.match(await info(page, 5), /고르곤졸라[\s\S]*2,000₫\s*일부만 확인[\s\S]*\[A2\] Gorgonzola[\s\S]*280,000₫/); assert.match(await info(page, 2), /jack's whirlwind[\s\S]*산정 불가[\s\S]*\[S3\] Rượu pha chế jack's whirlwind/);
    assert.doesNotMatch(await info(page, 5), /2026-11-27|20,720,000?|74?/);
    assert.match(await info(page, 6), /산정 불가[\s\S]*무료 제공/); assert.equal(await row(page, 6).locator('[data-status]').getAttribute('data-status'), 'none'); assert.doesNotMatch(await page.locator('main').innerText(), /(^|\s)0₫/);
    await state('none'); await page.locator('[data-filter]').click(); await page.locator('[data-deduction-filter]').selectOption('ignored'); assert.deepEqual(await listed(), ['6']); assert.equal(await page.locator('[data-recipe-filter]').count(), 0); assert.equal(await page.locator('[data-count]').innerText(), '기타 전체 1/2'); assert.equal(await page.locator('[data-filter] b').innerText(), '2'); await shot(page, 'fix03-ko-390-1-filtered');
    await pick('kitchen'); await page.getByText(t.empty).waitFor(); await page.locator('[data-filter-reset]').click(); await page.getByRole('button', { name: t.filterReset + ': ' + menuDeductionText.ko.statuses.ignored }).click(); assert.deepEqual(await listed(), ['5', '4']); assert.equal(await page.locator('[data-filter-reset]').count(), 0); await page.locator('[data-filter]').click(); await shot(page, 'fix03-ko-390-2-filter-open'); await page.locator('[data-filter]').click();
    const find = page.getByRole('searchbox', { name: t.search }); await find.fill('ruou pha che'); await page.getByText(t.empty).waitFor(); await page.locator('[data-elsewhere=bar]').click(); assert.deepEqual(await listed(), ['2', '3']); assert.equal(await page.locator('[data-elsewhere]').count(), 0); for (const [text, id] of [['HIGHBALL', '3'], ['t3', '3'], ['[S3] Rượu pha chế jack', '2']]) { await find.fill(text); assert.deepEqual(await listed(), [id], text); } await find.fill('');
    await pick('etc'); assert.deepEqual(await listed(), ['1', '6']); await pick('bar'); assert.deepEqual(await listed(), ['2', '3']); await pick('kitchen'); assert.deepEqual(await listed(), ['5', '4']); await pick('bar'); await page.locator('[data-category=T]').click(); assert.deepEqual(await listed(), ['3']); await pick('kitchen'); assert.equal(await page.locator('[data-category=all]').getAttribute('aria-pressed'), 'true', 'another part starts at "all"'); assert.deepEqual(await listed(), ['5', '4']);
    assert.deepEqual(await page.evaluate(() => window.gets), ['/api/admin/pos/menu-costs/core'], 'choosing and searching ask the server for nothing');
  } finally { await f.close(); }
});

test('the approved recipe filters and category colors fit KO and VI at 320, 390 and 1280 CSS pixels', async () => {
  const palette = [
    ['AXK', '#fce7c1', '#98570d'], ['BTL', '#dbeafe', '#2458a4'], ['CM', '#ede3fc', '#6940ac'],
    ['DWN', '#fde3dc', '#a84932'], ['EVO', '#ddf0dd', '#30643c'], ['FUP', '#d6f0ec', '#236a62'],
    ['GQ', '#f1e4d6', '#805d38'], ['HSY', '#fce0ed', '#a33d72'], ['IZ', '#e2e8f0', '#475569'],
    [['J', 'R', 'ETC'], '#e1e3fc', '#414c9a'], [['CB', 'EVENT'], '#daeff7', '#216481'],
  ];
  const rgb = hex => `rgb(${hex.slice(1).match(/../g).map(channel => parseInt(channel, 16)).join(', ')})`;
  const colors = Object.fromEntries(palette.flatMap(([keys, bg, fg]) => [...keys].map(key => [key, [rgb(bg), rgb(fg)]])));
  const readColors = nodes => nodes.map(node => [node.dataset.categoryColor, [getComputedStyle(node).backgroundColor, getComputedStyle(node).color]]);
  const longName = 'Gà rán sốt xì dầu với rau củ chiên và nước sốt đặc biệt';
  const longCode = 'B12-OPTION123456789';
  const data = {
    ...DATA,
    menus: [...DATA.menus, menu(7, 'B1-CB', 'Gà Rán một con / 후라이드 치킨 한마리', 'Chicken', 140000),
      menu(8, longCode, longName, 'Chicken', 140000), menu(9, 'UNKNOWN', 'Không có mã', 'Misc', 0),
      ...Object.keys(colors).filter(key => key !== 'CB').map((key, index) => menu(100 + index, `${key}1`, `Món ${key}`, 'Fixture', 10000))],
  };
  const f = await fixture();
  try {
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const page = await open(f, { lang, width, data });
      const t = menuCostText[lang], d = menuDeductionText[lang];
      const search = page.getByRole('searchbox', { name: t.search });
      const toggle = page.locator('[data-filter]');
      const recipe = page.getByRole('combobox', { name: d.recipeFilter });
      const deduction = page.getByRole('combobox', { name: d.title });
      const category = page.locator('[data-category="B"]');
      await row(page, 7).waitFor();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      for (const part of ['bar', 'etc', 'kitchen']) {
        await page.locator(`[data-part="${part}"]`).click();
        const chips = Object.fromEntries(await page.locator('[data-category] [data-category-color]').evaluateAll(readColors));
        for (const [key, color] of Object.entries(chips)) assert.deepEqual(color, colors[key]);
        for (const [key, color] of await page.locator('[data-menu] [data-category-color]').evaluateAll(readColors)) {
          assert.deepEqual(color, key === 'none' ? [rgb('#e5e7eb'), rgb('#4b5563')] : chips[key]);
        }
      }
      assert.deepEqual(await row(page, 8).evaluate(node => {
        const code = node.querySelector('[data-category-color]');
        const name = node.querySelector('strong');
        return [code.textContent, name.textContent, code.offsetWidth, code.scrollWidth <= code.offsetWidth, name.scrollHeight <= name.clientHeight];
      }), [longCode, longName, 43, true, true]);
      await shot(page, `ui-fix-02-${lang}-${width}-list`);
      await toggle.click();
      assert.equal(await toggle.evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(20, 28, 41)');
      await toggle.focus();
      await page.keyboard.press('Tab');
      assert.equal(await page.getByRole('button', { name: t.filterClear }).evaluate(node => node === document.activeElement), true);
      await page.keyboard.press('Tab');
      assert.equal(await recipe.evaluate(node => node === document.activeElement), true);
      await recipe.blur();
      assert.equal(await recipe.locator('option').count(), 7);
      assert.equal(await deduction.locator('option').count(), 11);
      assert.equal(await recipe.locator('option[value=all]').textContent(), `${t.allStatuses} (14)`);
      await shot(page, `ui-fix-02-${lang}-${width}-filters`);
      await toggle.click();
      await category.click();
      await search.fill('Chicken');
      await toggle.click();
      assert.equal(await recipe.locator('option[value=none]').textContent(), `${t.statusShort.none} (3)`);
      await recipe.selectOption('unknown');
      assert.equal(await toggle.evaluate(node => node === document.activeElement), true);
      await toggle.click();
      await deduction.selectOption('unknown');
      assert.equal(await toggle.locator('b').innerText(), '2');
      await toggle.click();
      const [left, right] = await Promise.all([recipe.boundingBox(), deduction.boundingBox()]);
      assert.equal(left.width, right.width);
      assert.equal(left.y, right.y);
      assert.ok(right.x > left.x + left.width && right.x + right.width < width);
      assert.ok(await recipe.evaluate(node => {
        const face = node.previousElementSibling;
        return face.scrollWidth <= face.clientWidth + 1 && face.scrollHeight <= face.clientHeight + 1;
      }));
      await page.getByRole('button', { name: t.filterClear }).click();
      assert.equal(await recipe.inputValue(), 'all');
      assert.equal(await deduction.inputValue(), 'all');
      assert.equal(await search.inputValue(), 'Chicken');
      assert.equal(await category.getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('[data-part=kitchen]').getAttribute('aria-pressed'), 'true');
      assert.equal(await toggle.locator('b').count(), 0);
      await toggle.click();
      assert.equal(await row(page, 7).isVisible(), true);
      await row(page, 7).click();
      await page.getByRole('dialog').waitFor();
      assert.deepEqual(await page.evaluate(() => [window.gets, window.sent.length]), [['/api/admin/pos/menu-costs/core'], 0]);
    }
  } finally { await f.close(); }
});

for (const [lang, width] of [['ko', 390], ['vi', 320], ['ko', 1280], ['vi', 1280]]) test(`write, save, verify and edit a recipe: ${lang} ${width}px`, async () => {
  const f = await fixture(), t = menuCostText[lang], name = `${lang}-${width}`;
  try {
    const page = await open(f, { lang, width }); await (await see(page, 2)).waitFor(); await shot(page, `${name}-1-list`);
    await (await see(page, 2)).click(); const d = page.getByRole('dialog'); const save = d.getByRole('button', { name: t.save, exact: true }); assert.equal(await save.isDisabled(), true);
    await (await search(page, t)).fill(lang === 'ko' ? '파슬리' : 'pasley'); await shot(page, `${name}-2-search`);
    if (lang === 'ko') assert.deepEqual(await d.locator('[data-item]').evaluateAll(n => n.map(x => x.dataset.item)), ['3', '4'], 'same name, two ids');
    await add(page, t, 'jack', 1, '45'); await add(page, t, 'siro', 2, '12,5'); await add(page, t, '#4', 4, '');
    assert.equal(await save.isDisabled(), true, 'an empty amount cannot be saved'); assert.equal(await d.locator('[data-total]').innerText(), '(37,750₫)'); await shot(page, `${name}-3-incomplete`);
    await d.locator('[data-line="4"] input[inputmode=decimal]').fill('2.2'); assert.equal(await d.locator('[data-total]').innerText(), '38,650₫'); assert.equal(await d.locator('[data-verify]').getByRole('checkbox').count(), 0, 'not saved yet');
    await save.evaluate(n => { n.click(); n.click(); }); await d.getByText(t.saved(1)).waitFor(); const sent = await page.evaluate(() => window.sent); assert.equal(sent.length, 1, 'a double click saves once');
    assert.deepEqual(sent[0].body.lines, [{ inventoryItemId: 1, quantity: 45, unit: 'ml' }, { inventoryItemId: 2, quantity: 12.5, unit: 'ml' }, { inventoryItemId: 4, quantity: 2.2, unit: 'g' }]); assert.equal(sent[0].body.expectedVersion, 0);
    const status = () => d.locator('header [data-status]').getAttribute('data-status'); assert.equal(await status(), 'draft');
    const verify = d.getByRole('button', { name: t.verify, exact: true }); assert.equal(await verify.isDisabled(), true, 'saving is not verifying'); await d.locator('[data-verify]').getByRole('checkbox').check(); await shot(page, `${name}-4-saved`);
    await verify.click(); await d.getByText(t.verified, { exact: true }).waitFor(); assert.equal(await status(), 'verified'); await shot(page, `${name}-5-verified`);
    await d.locator('[data-line="1"] input[inputmode=decimal]').fill('50'); assert.equal(await d.locator('[data-verify]').getByRole('checkbox').count(), 0); await save.click(); await d.getByText(t.saved(2)).waitFor(); assert.equal(await status(), 'draft', 'an edit needs a new verification');
    await d.getByRole('button', { name: new RegExp(t.history) }).click(); const old = d.getByText(t.version(1), { exact: true }); await old.waitFor(); await old.scrollIntoViewIfNeeded(); await shot(page, `${name}-6-history`);
    await d.getByRole('button', { name: t.close }).click(); assert.equal(await (await see(page, 2)).locator('[data-status]').getAttribute('data-status'), 'draft');
    await (await see(page, 4)).click(); await d.getByText(t.setNotice).waitFor(); assert.equal(await d.getByRole('button', { name: t.save, exact: true }).count(), 0); await shot(page, `${name}-7-set`); await d.getByRole('button', { name: t.close }).click();
    await (await see(page, 3)).click(); await d.getByText('Jack Daniel').scrollIntoViewIfNeeded(); assert.equal(await d.locator('ul [data-status]').count(), 2, 'also the option nobody registered'); await shot(page, `${name}-8-options`);
    await d.locator('[data-option-rows] button').first().click(); await d.locator('[data-fold=copy] summary').click(); await d.getByLabel(t.copyPlaceholder).selectOption('own'); assert.equal(await d.locator('[data-line="1"] input[inputmode=decimal]').inputValue(), '45'); assert.equal(await d.locator('[data-total]').innerText(), '36,000₫');
    if (lang === 'vi') assert.doesNotMatch((await d.innerText()).replace(/\/ [가-힣 ]+/g, ''), /[가-힣]/);
  } finally { await f.close(); }
});

test('lost answer, conflict, unsaved changes, missing price, storage not installed, deduction tab', async () => {
  const f = await fixture(), t = menuCostText.ko;
  try {
    let page = await open(f); await (await see(page, 2)).click(); const d = page.getByRole('dialog'), save = d.getByRole('button', { name: t.save, exact: true });
    await add(page, t, '잭', 1, '45'); await page.evaluate(() => { window.mode = 'lost'; }); await save.click(); await d.getByText(t.error.LOST).waitFor();
    assert.equal(await d.locator('[data-deduction-summary]').count(), 0, 'lost response keeps the first recipe unconfirmed');
    await save.click(); await d.getByText(t.saved(1)).waitFor();
    assert.equal(await d.locator('[data-deduction-summary]').count(), 1);
    const ids = await page.evaluate(() => window.sent.map(s => s.body.requestId)); assert.equal(ids[0], ids[1]); assert.equal(await page.evaluate(() => window.db.recipes[0].version), 1);
    await d.locator('[data-line="1"] input[inputmode=decimal]').fill('60'); await page.evaluate(() => { window.mode = 'conflict'; const r = window.db.recipes[0]; window.db.recipes = [{ ...r, version: 2, lines: [{ ...r.lines[0], quantity: 30 }] }]; });
    await save.click(); await d.getByText(t.error.COST_RECIPE_CONFLICT).waitFor(); assert.equal(await d.locator('[data-line="1"] input[inputmode=decimal]').inputValue(), '60', 'the draft stays'); await shot(page, 'ko-390-9-conflict');
    await page.evaluate(() => { window.confirmAnswer = false; }); for (let i = 0; i < 3; i++) { await page.keyboard.press('Escape'); assert.equal(await d.count(), 1, 'Escape never drops a draft'); }
    await page.evaluate(() => { window.confirmAnswer = true; window.mode = ''; }); await d.getByRole('button', { name: t.reload }).click(); await page.waitForFunction(() => document.querySelector('[data-line="1"] input[inputmode=decimal]').value === '30');
    await add(page, t, '#5', 5, '10'); assert.match(await d.locator('[data-line="5"]').innerText(), new RegExp(t.issue.missing_price)); await save.click(); await d.getByText(t.saved(3)).waitFor();
    assert.equal(await d.locator('header [data-status]').getAttribute('data-status'), 'needs_fix'); assert.equal(await d.locator('[data-verify]').getByRole('checkbox').count(), 0, 'cannot be verified'); assert.equal(await d.locator('[data-total]').getAttribute('data-total'), 'partial'); await shot(page, 'ko-390-10-needs-fix');
    await d.getByRole('button', { name: t.close }).click();
    await page.locator('[data-advanced]').click(); await page.waitForFunction(() => window.gets.includes('/api/admin/pos/mappings')); assert.equal(await page.locator('[data-advanced-back]').isVisible(), true); assert.match(page.url(), /view=deduction/);
    page = await open(f, { query: '?view=deduction' }); await page.waitForFunction(() => window.gets.length >= 2); assert.ok(!(await page.evaluate(() => window.gets)).includes('/api/admin/pos/menu-costs/core'));
    page = await open(f, { data: { ...DATA, storage: 'missing', sales: null } }); await page.getByText(t.storageMissing).waitFor(); await (await see(page, 2)).click(); await add(page, t, '잭', 1, '45');
    assert.equal(await save.isDisabled(), true); await shot(page, 'ko-390-11-storage-missing');
  } finally { await f.close(); }
});

for (const width of [320, 390, 1280]) test(`quantity display and saved recipe control the deduction card at ${width}px`, async () => {
  const f = await fixture();
  try {
    const keg = item(6, '칼스버그', 'Carlsberg', 'Keg', 1400000, { part: 'kitchen', contentQuantity: 20000, contentUnit: 'ml' });
    for (const lang of ['ko', 'vi']) {
      const t = menuCostText[lang], text = menuDeductionText[lang];
      const page = await open(f, { lang, width, data: { ...DATA, inventory: [keg], mappings: [] }, deductionEnabled: true });
      await (await see(page, 5)).click();
      const dialog = page.getByRole('dialog');
      const card = dialog.locator('[data-deduction-summary]');
      const save = dialog.getByRole('button', { name: t.save, exact: true });
      assert.equal(await card.count(), 0);
      assert.equal(await dialog.locator('[data-advanced-target]').isVisible(), true);
      await add(page, t, '#6', 6, '20000');
      const amount = dialog.locator('[data-line="6"] input[inputmode=decimal]');
      const unit = dialog.locator('[data-line="6"] select');
      const total = dialog.locator('[data-total]');
      const fillQuantity = async (value) => { await amount.focus(); await amount.fill(value); };
      const paste = value => amount.evaluate((input, value) => {
        input.select();
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', value);
        return input.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
      }, value);
      assert.equal(await amount.inputValue(), '20000');
      await amount.blur();
      assert.equal(await amount.inputValue(), '20,000');
      assert.equal(await total.innerText(), '1,400,000₫');
      assert.equal(await card.count(), 0);
      await shot(page, `fix05-${lang}-${width}-first-draft`);
      for (const value of ['', '0', '.', '1.23456', '12,34.5', '1e3', '-1']) {
        await fillQuantity(value);
        await amount.blur();
        assert.equal(await amount.inputValue(), value);
        assert.ok(await save.isDisabled(), value);
      }
      await fillQuantity('7');
      assert.equal(await paste('20,000'), false);
      await dialog.getByText(t.ambiguousQuantity).waitFor();
      assert.equal(await amount.inputValue(), '7');
      assert.equal(await paste('1,234.567'), false);
      assert.equal(await amount.inputValue(), '1234.567');
      await amount.blur();
      assert.equal(await amount.inputValue(), '1,234.567');
      assert.equal(await total.innerText(), '86,420₫');
      await fillQuantity('1234,567');
      await unit.focus();
      await unit.selectOption('L');
      assert.equal(await amount.inputValue(), '1,234.567');
      assert.equal(await total.innerText(), '86,419,690₫');
      await unit.selectOption('ml');
      assert.equal(await total.innerText(), '86,420₫');

      await page.evaluate(() => { window.mode = 'forbidden'; });
      await fillQuantity('20000');
      await save.click();
      await dialog.getByText(t.error.FORBIDDEN).waitFor();
      assert.equal(await card.count(), 0);
      assert.equal(await amount.inputValue(), '20,000');
      assert.deepEqual(await page.evaluate(() => [window.gets, window.db.recipes.length]), [['/api/admin/pos/menu-costs/core'], 0]);
      await page.evaluate(() => { window.mode = ''; });
      await amount.focus();
      assert.equal(await amount.inputValue(), '20000');
      await save.click();
      await dialog.getByText(t.saved(1)).waitFor();
      await card.waitFor();
      assert.equal(await card.evaluate(el => el === el.parentElement.lastElementChild && getComputedStyle(el).position === 'static' && el.parentElement.nextElementSibling.tagName === 'FOOTER'), true);
      assert.equal(await dialog.locator('header [data-status]').getAttribute('data-status'), 'draft');
      assert.equal(await amount.inputValue(), '20,000');
      assert.equal(await deductionToggle(dialog).getAttribute('aria-expanded'), 'false');
      await shot(page, `fix05-${lang}-${width}-saved-collapsed`);
      await expandDeduction(dialog);
      assert.ok(await dialog.getByRole('button', { name: text.saveConnection, exact: true }).isDisabled());
      await card.getByText(text.adminDetail, { exact: true }).click();
      await card.getByText('HOLD · Shadow BLOCKED').waitFor();
      await card.scrollIntoViewIfNeeded();
      await shot(page, `fix05-${lang}-${width}-saved-expanded`);
      await fillQuantity('1234.567');
      assert.equal(await card.isVisible(), true, 'saved recipe stays present during an edit');
      await page.evaluate(() => { window.qa.lang = window.qa.lang === 'ko' ? 'vi' : 'ko'; window.mount(); });
      assert.equal(await amount.inputValue(), '1234.567');
      await page.evaluate((lang) => { window.qa.lang = lang; window.mount(); }, lang);
      await amount.blur();
      assert.equal(await amount.inputValue(), '1,234.567');
      await save.click();
      await dialog.getByText(t.saved(2)).waitFor();
      const close = dialog.getByRole('button', { name: t.close, exact: true });
      await close.click();
      await dialog.waitFor({ state: 'detached' });
      await row(page, 5).click();
      assert.equal(await amount.inputValue(), '1,234.567');
      assert.equal(await total.innerText(), '86,420₫');
      if (width === 320) {
        await fillQuantity('999999999.9999');
        await amount.blur();
        assert.equal(await amount.inputValue(), '999,999,999.9999');
        await shot(page, `fix05-${lang}-max`);
        await save.click();
        await dialog.getByText(t.saved(3)).waitFor();
        await fillQuantity('1000000000');
        await save.click();
        await dialog.getByText(t.error.COST_RECIPE_INVALID).waitFor();
        assert.equal(await page.evaluate(() => window.db.recipes[0].lines[0].quantity), 999999999.9999);
        await fillQuantity('0.0001');
        await amount.focus();
        await page.evaluate(() => {
          Object.defineProperty(visualViewport, 'height', { configurable: true, value: 444 });
          visualViewport.dispatchEvent(new Event('resize'));
        });
        assert.ok((await save.boundingBox()).y + (await save.boundingBox()).height <= 444);
        await save.click();
        await dialog.getByText(t.saved(4)).waitFor();
        await page.evaluate(() => { delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize')); });
        assert.equal(await amount.inputValue(), '0.0001');
      }
      const expected = width === 320 ? [20000, 20000, 1234.567, 999999999.9999, 1e9, 0.0001] : [20000, 20000, 1234.567];
      assert.deepEqual(await page.evaluate(() => window.sent.map(({ url, body }) => [url, body.lines])), expected.map(quantity =>
        ['/api/admin/pos/menu-costs', [{ inventoryItemId: 6, quantity, unit: 'ml' }]]));
      assert.deepEqual(await page.evaluate(() => window.db.mappings), []);
      assert.ok((await page.evaluate(() => window.gets)).every(url => url === '/api/admin/pos/menu-costs/core' || url === '/api/admin/pos/menu-deduction'));
    }
  } finally { await f.close(); }
});

test('a price change after verification, an option left open, and a save that was replaced meanwhile', async () => {
  const f = await fixture();
  try {
    const line = over => ({ inventoryItemId: 1, quantity: 45, unit: 'ml', itemName: '잭다니엘', itemUnit: 'Chai', itemContentQuantity: 700, itemContentUnit: 'ml', verifiedUnitPrice: 280000, verifiedManagedQuantity: 45 / 700, verifiedCost: 18000, ...over });
    const recipe = (id, productId, optionId) => ({ id, kind: 'recipe', targetType: optionId ? 'option' : 'product', productId, optionId, version: 1, note: null, savedAt: '2026-12-01T00:00:00Z', savedBy: 'Owner', verifiedAt: '2026-12-01T01:00:00Z', verifiedBy: 'Owner', verifiedUnitCost: 18000, lines: [line()] });
    for (const [lang, width] of [['ko', 1280], ['vi', 320], ['ko', 390]]) {
      const t = menuCostText[lang], page = await open(f, { lang, width, data: { ...DATA, recipes: [recipe(1, 2, null), recipe(2, 3, 'jack')] } }); await (await see(page, 2)).waitFor();
      const text = await info(page, 2); assert.ok(text.includes('36,000₫') && text.includes(t.level.current) && text.includes(t.atVerification('18,000₫')), text); assert.equal(await (await see(page, 2)).locator('[data-status]').getAttribute('data-status'), 'verified');
      assert.equal(await (await see(page, 3)).locator('[data-status]').getAttribute('data-status'), 'partly_verified'); assert.ok((await info(page, 3)).includes(t.optionProgress(1, 2))); assert.ok(await page.locator('[data-menu] .rowName').evaluateAll(names => names.length > 0 && names.every(n => n.getBoundingClientRect().height <= 62)), 'no name is squeezed into a column of words'); await shot(page, `fix01-${lang}-${width}-1-list`);
      await (await see(page, 2)).click(); const d = page.getByRole('dialog'); await d.locator('[data-price-changed]').waitFor(); assert.equal(await d.locator('[data-total]').innerText(), '36,000₫'); assert.ok((await d.locator('[data-verify]').innerText()).includes('18,000₫')); assert.ok((await d.locator('footer').innerText()).includes(t.level.current));
      await page.evaluate(() => { window.versions[1] = structuredClone(window.db.recipes.slice(0, 1)); }); await d.getByRole('button', { name: new RegExp(t.history) }).click(); await d.getByText(/= 0\.0643 Chai × 280,000₫ = 18,000₫/).scrollIntoViewIfNeeded(); await shot(page, `fix01-${lang}-${width}-2-price-changed`);
      if (width !== 390) continue;
      // The first answer is lost, someone else saves version 3, then the same request is sent again.
      await d.locator('[data-line="1"] input[inputmode=decimal]').fill('50'); await page.evaluate(() => { window.mode = 'lost'; }); const save = d.getByRole('button', { name: t.save, exact: true }); await save.click(); await d.getByText(t.error.LOST).waitFor();
      await page.evaluate(() => { const mine = window.db.recipes.find(r => r.id === 1); window.db.recipes = [...window.db.recipes.filter(r => r.id !== 1), { ...mine, version: 3, lines: [{ ...mine.lines[0], quantity: 70 }] }]; });
      await save.click(); await d.getByText(t.superseded(2, 3)).waitFor(); await shot(page, 'fix01-ko-390-3-superseded'); assert.equal(await d.getByText(t.saved(2)).count(), 0); assert.equal(await d.locator('[data-verify]').getByRole('checkbox').count(), 0, 'a replaced version is not verified');
      await d.getByRole('button', { name: t.reload }).click(); await page.waitForFunction(() => document.querySelector('[data-line="1"] input[inputmode=decimal]').value === '70');
    }
  } finally { await f.close(); }
});

for (const [lang, width] of [['ko', 390], ['vi', 320], ['ko', 1280]]) test(`no additional ingredient cost and a menu made of its options: ${lang} ${width}px`, async () => {
  const f = await fixture(), t = menuCostText[lang], name = `fix02-${lang}-${width}`;
  try {
    const line = { inventoryItemId: 1, quantity: 45, unit: 'ml', itemName: 'Jack', itemUnit: 'Chai', itemContentQuantity: 700, itemContentUnit: 'ml', verifiedUnitPrice: 560000, verifiedManagedQuantity: 45 / 700, verifiedCost: 36000 };
    const jack = { id: 1, kind: 'recipe', targetType: 'option', productId: 3, optionId: 'jack', version: 1, note: null, savedAt: '2026-12-01T00:00:00Z', savedBy: 'Owner', verifiedAt: '2026-12-01T01:00:00Z', verifiedBy: 'Owner', verifiedUnitCost: 36000, lines: [line] };
    const page = await open(f, { lang, width, data: { ...DATA, recipes: [jack] } }); await (await see(page, 3)).waitFor(); const d = page.getByRole('dialog'), badge = d.locator('header [data-status], .variantHeading [data-status]');
    const close = () => d.getByRole('button', { name: t.close, exact: true }).click(), box = d.locator('[data-none=open]'), confirmButton = box.getByRole('button', { name: t.confirm, exact: true });
    // The option.
    await (await see(page, 3)).click(); assert.ok((await d.innerText()).includes(menuVariantsText[lang].optionRecipes)); await d.locator('li').filter({ hasText: 'Jim Beam' }).getByRole('button').click();
    await box.getByText(t.confirmNone.option.title).click(); assert.equal(await d.locator('[data-total]').innerText(), '—', 'not known yet, not 0'); assert.equal(await confirmButton.isDisabled(), true);
    await box.getByRole('checkbox').check(); assert.equal(await confirmButton.isDisabled(), true, 'a reason is required'); await box.getByRole('textbox').fill('Kitchen check'); await box.getByRole('checkbox').check(); await box.scrollIntoViewIfNeeded(); await shot(page, `${name}-1-option-open`); assert.equal(await badge.evaluate(n => getComputedStyle(n).borderTopWidth), '0px', 'the badge keeps its own style');
    await confirmButton.evaluate(n => { n.click(); n.click(); }); await d.getByText(t.confirmNone.option.done).waitFor(); const sent = await page.evaluate(() => window.sent); assert.equal(sent.length, 1); assert.deepEqual([sent[0].body.reason, sent[0].body.confirmed, sent[0].body.optionId], ['Kitchen check', true, 'jim']);
    assert.equal(await badge.innerText(), t.noExtraCost); assert.equal(await d.locator('[data-total]').innerText(), '0₫'); assert.ok((await d.locator('[data-none=confirmed]').innerText()).includes('Kitchen check')); await shot(page, `${name}-2-option-confirmed`);
    // The menu itself.
    await d.getByRole('button', { name: /^←/ }).click(); assert.equal(await badge.getAttribute('data-status'), 'partly_verified', 'all options are verified, the menu is not'); await box.getByText(t.confirmNone.product.title).click();
    await box.getByRole('textbox').fill('Only options'); await box.getByRole('checkbox').check(); await box.scrollIntoViewIfNeeded(); await shot(page, `${name}-3-menu-open`); await confirmButton.click(); await d.getByText(t.confirmNone.product.done).waitFor();
    assert.equal(await badge.getAttribute('data-status'), 'verified'); assert.equal(await d.locator('[data-total]').innerText(), t.level.by_option); assert.doesNotMatch(await d.locator('header').innerText(), /(^|\s)0₫/); await shot(page, `${name}-4-menu-confirmed`);
    await d.getByRole('button', { name: new RegExp(t.history) }).click(); await d.locator('li').filter({ hasText: t.kind.option_based }).waitFor(); assert.doesNotMatch(await d.locator('.history').innerText(), /0₫/);
    if (lang === 'vi') assert.doesNotMatch((await d.innerText()).replace(/\/ [가-힣 ]+/g, ''), /[가-힣]/);
    await close(); const text = await info(page, 3); assert.ok(text.includes(t.level.by_option) && text.includes(t.optionProgress(2, 2))); assert.doesNotMatch(text, /(^|\s)0₫/); await row(page, 3).scrollIntoViewIfNeeded(); await shot(page, `${name}-5-list`);
    // Taking it back, and replacing "no cost" with ingredients.
    await (await see(page, 3)).click(); await d.getByRole('button', { name: t.revoke }).click(); await d.getByText(t.revoked).waitFor(); assert.equal(await badge.getAttribute('data-status'), 'partly_verified');
    await d.locator('li').filter({ hasText: 'Jim Beam' }).getByRole('button').click(); await add(page, t, 'siro', 2, '10'); await d.getByRole('button', { name: t.save, exact: true }).click(); await d.getByText(t.saved(2)).waitFor(); assert.equal(await badge.getAttribute('data-status'), 'draft'); await close();
    // A set and an option linked to a bottle never offer it.
    await (await see(page, 4)).click(); assert.equal(await box.count(), 0); await close(); assert.equal(await page.evaluate(() => { window.db.recipes = []; return 1; }), 1);
  } finally { await f.close(); }
});

test('unknown costs stay visible in the detail for verified and deduction-excluded menus', async () => {
  const f = await fixture(), t = menuCostText.ko;
  try {
    const line = { inventoryItemId: 1, quantity: 45, unit: 'ml', itemName: 'Jack', itemUnit: 'Chai', itemContentQuantity: 700, itemContentUnit: 'ml', verifiedUnitPrice: 560000, verifiedManagedQuantity: 45 / 700, verifiedCost: 36000 };
    const recipe = { id: 1, kind: 'recipe', targetType: 'product', productId: 2, optionId: null, version: 1, note: null, savedAt: '2026-12-01T00:00:00Z', savedBy: 'Owner', verifiedAt: '2026-12-01T01:00:00Z', verifiedBy: 'Owner', verifiedUnitCost: 36000, lines: [line] };
    let page = await open(f, { data: { ...DATA, recipes: [recipe] } }); assert.equal(await (await see(page, 2)).locator('[data-status]').innerText(), t.statusShort.verified); assert.ok(!(await row(page, 2).innerText()).includes('원가'));
    const excluded = await see(page, 6);
    assert.ok(!(await excluded.innerText()).includes(t.costOpen.unavailable));
    await excluded.click();
    await page.getByRole('dialog').locator('[data-fold=cost] summary').getByText(t.level.unavailable, { exact: true }).waitFor();
    page = await open(f, { data: { ...DATA, recipes: [recipe], inventory: DATA.inventory.map(i => i.id === 1 ? { ...i, price: null } : i) } });
    await (await see(page, 2)).click();
    const cost = page.getByRole('dialog').locator('[data-fold=cost] summary [data-level]');
    await cost.waitFor();
    assert.ok(['unavailable', 'partial'].includes(await cost.getAttribute('data-level')));
    await shot(page, 'fix03-ko-390-3-cost-lost');
  } finally { await f.close(); }
});

test('manager and leader: write and save, but no button to verify or confirm; a lost role is reported', async () => {
  const f = await fixture(), t = menuCostText.ko;
  try {
    let page = await open(f, { data: { ...DATA, canVerify: false } }); const d = page.getByRole('dialog'); await (await see(page, 2)).click(); await add(page, t, '잭', 1, '45'); await d.getByRole('button', { name: t.save, exact: true }).click(); await d.getByText(t.saved(1)).waitFor();
    assert.deepEqual([await d.locator('[data-verify]').getByRole('checkbox').count(), await d.getByRole('button', { name: t.verify, exact: true }).count()], [0, 0]); await d.getByText(t.verifierOnly).waitFor(); await shot(page, 'fix02-ko-390-6-manager-saved'); await d.getByRole('button', { name: t.close, exact: true }).click();
    await (await see(page, 3)).click(); await d.locator('[data-none=open] summary').click(); await d.locator('[data-none=open]').getByText(t.verifierOnly).waitFor(); assert.equal(await d.getByRole('button', { name: t.confirm, exact: true }).count(), 0); await d.locator('[data-none=open]').scrollIntoViewIfNeeded(); await shot(page, 'fix02-ko-390-7-manager-option-menu');
    await d.locator('li').filter({ hasText: 'Jack Daniel' }).getByRole('button').click(); assert.equal(await d.locator('[data-none]').count(), 0, 'linked to a bottle');
    page = await open(f); await (await see(page, 3)).click(); await page.evaluate(() => { window.mode = 'forbidden'; window.db.canVerify = false; }); const box = d.locator('[data-none=open]'); await box.locator('summary').click(); await box.getByRole('textbox').fill('x'); await box.getByRole('checkbox').check(); await box.getByRole('button', { name: t.confirm, exact: true }).click();
    await d.getByText(t.error.FORBIDDEN).waitFor(); await d.getByRole('button', { name: t.reload }).click(); await box.getByText(t.verifierOnly).waitFor();
  } finally { await f.close(); }
});

test('the part of the signed-in person, every menu listed once, ingredients of the chosen part first, and the keyboard', async () => {
  const f = await fixture(), t = menuCostText.ko, d = f.page.getByRole('dialog');
  try {
    for (const [part, first] of [['bar', 'bar'], ['kitchen', 'kitchen'], ['hall', 'kitchen'], ['owner', 'kitchen'], [null, 'kitchen']]) {
      const page = await open(f, { user: { username: 'x', role: 'leader', part } }); await page.locator('[data-part]').first().waitFor(); assert.equal(await page.locator('[data-part][aria-pressed=true]').getAttribute('data-part'), first);
    }
    const odd = [menu(7, null, 'No code', null, 1000), menu(8, 'AA1', 'New code', null, 1000)].map(m => ({ ...m, name: m.name.replace('[null] ', '') }));
    const page = await open(f, { data: { ...DATA, menus: [...DATA.menus, ...odd] } }); await page.locator('[data-part]').first().waitFor(); assert.equal(await page.locator('[data-category=none]').count(), 0);
    const seen = []; for (const part of ['kitchen', 'bar', 'etc']) { await page.locator(`[data-part="${part}"]`).click(); seen.push(...await page.locator('[data-menu]').evaluateAll(n => n.map(x => x.dataset.menu))); }
    assert.deepEqual(seen.toSorted(), ['1', '2', '3', '4', '5', '6', '7', '8']); await page.locator('[data-category=none]').click(); assert.equal(await page.locator('[data-menu]').count(), 2); await shot(page, 'p1ui-ko-390-1-unclassified');
    // A2 has no recipe: the search is open and starts with the kitchen; a search covers every part.
    await (await see(page, 5)).click(); const items = () => d.locator('[data-item]').evaluateAll(n => n.map(x => x.dataset.item)); assert.deepEqual(await items(), ['3', '4', '5']); await d.locator('[data-item-part=hall]').click(); assert.deepEqual(await items(), ['6']);
    await d.getByRole('searchbox').fill('i'); const all = await items(); assert.equal(all[0], '6', 'the chosen part first'); assert.ok(all.includes('1') && all.includes('3'), 'the others too');
    await add(page, t, 'jack', 1, '45'); assert.equal(await d.locator('[data-add]').count(), 0); await d.getByRole('button', { name: `${t.remove} 잭다니엘` }).click(); assert.equal(await d.locator('[data-line]').count(), 0); await add(page, t, 'siro', 2, '10');
    // A keyboard of 400px, as a phone reports it: the page keeps its height, the visual viewport shrinks.
    await page.evaluate(() => { Object.defineProperty(visualViewport, 'height', { configurable: true, value: 444 }); visualViewport.dispatchEvent(new Event('resize')); });
    const inside = await page.evaluate(() => [document.activeElement, document.querySelector('dialog footer button')].map(n => { const b = n.getBoundingClientRect(); return b.top >= 0 && b.bottom <= 444 && b.height > 0; })); assert.deepEqual(inside, [true, true], 'the amount and the save button stay above the keyboard'); await shot(page, 'p1ui-ko-390-2-keyboard');
    await page.evaluate(() => { delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize')); }); assert.equal(await d.evaluate(n => n.getBoundingClientRect().height), 844);
    // Advanced management asks before an unsaved recipe is lost.
    await page.evaluate(() => { window.confirmAnswer = false; }); await d.locator('[data-advanced-target]').click(); assert.equal(await d.count(), 1);
    assert.deepEqual(await page.evaluate(() => [window.gets, window.sent.length]), [['/api/admin/pos/menu-costs/core'], 0]);
  } finally { await f.close(); }
});

for (const width of [320, 390, 1280]) test(`the 198 real menus in the language of the screen, found by either name: ${width}px`, async () => {
  const f = await fixture(), menus = POS_MENU_NAMES.map(([code, name], i) => ({ ...menu(100 + i, code, '', 'Nhóm món', 1000), name }));
  try {
    for (const lang of ['ko', 'vi']) {
      const t = menuCostText[lang], page = await open(f, { lang, width, data: { ...DATA, menus, mappings: [], kegs: [], sales: null } }); await page.locator('[data-part]').first().waitFor(); const seen = {}; const actualIds = [];
      for (const part of ['kitchen', 'bar', 'etc']) { await page.locator(`[data-part=${part}]`).click(); actualIds.push(...await page.locator('[data-menu]').evaluateAll(n => n.map(x => Number(x.dataset.menu)))); Object.assign(seen, await page.locator('[data-menu]').evaluateAll(n => Object.fromEntries(n.map(x => [x.querySelector('.menuCode').innerText, x.querySelector('.rowName').firstChild.data])))); await shot(page, `fix04-${lang}-${width}-list-${part}`); }
      assert.deepEqual(actualIds.sort((a, b) => a - b), menus.map(m => m.id));
      assert.deepEqual(seen, Object.fromEntries(menus.map(m => [m.code, menuTitle(m, lang)])));
      // The hidden language, the POS name, the code and the category find the same menu.
      const find = page.getByRole('searchbox', { name: t.search });
      const cases = [['마르게리타', 'A1'], ['marigetta (l)', 'A1'], ['마르게리타 (L)', 'A1'], ['Marigetta / 마르게리타 (Size L)pizza', 'A1'], ['phomai ca chua', 'A4'], ['후라이드 치킨 한마리', 'B1-CB'], ['ga ran mot con', 'B1-CB'], ['b1-cb', 'B1-CB'], ['칼스버그 타워', 'L5'], ['thap bia carlsberg', 'L5'], ['[R1] Rượu pha chế/ MARY', 'R1']];
      for (const [text, code] of cases) { await page.locator(`[data-part=${classifyMenu(code).part}]`).click(); await find.fill(text); assert.deepEqual(await page.locator('[data-menu] .menuCode').allInnerTexts(), [code], `${lang} ${text}`); }
      await page.locator('[data-part=kitchen]').click(); await find.fill('nhom mon'); assert.equal(await page.locator('[data-menu]').count(), 55, 'the category'); await find.fill('');
      assert.deepEqual(await page.evaluate(() => window.gets), ['/api/admin/pos/menu-costs/core']);
    }
  } finally { await f.close(); }
});

test('switching the language keeps the draft, the choices and the place, and asks the server for nothing', async () => {
  const f = await fixture();
  try {
    const saved = { id: 9, kind: 'recipe', targetType: 'product', productId: 7, optionId: null, version: 1, note: null, savedAt: '2026-12-01T00:00:00Z', savedBy: 'Owner', verifiedAt: null, verifiedBy: null, verifiedUnitCost: null, lines: [{ inventoryItemId: 3, quantity: 1, unit: 'Kg', itemName: 'x', itemUnit: 'Kg', itemContentQuantity: null, itemContentUnit: null }] };
    const menus = [...DATA.menus.map(m => m.id === 4 ? { ...m, children: [{ productId: 5, name: '[A2] Gorgonzola / 고르곤졸라 (Size L) pizza', quantity: 1 }, { productId: null, name: 'Canh / 어묵탕', quantity: 1 }] } : m.id === 5 ? { ...m, options: [{ id: 'o', name: 'Thêm phô mai / 치즈 추가', group: 'g', price: 10000 }] } : m), menu(7, 'A1', 'Marigetta / 마르게리타 (Size L)pizza', 'Pizza', 1000)];
    const page = await open(f, { data: { ...DATA, menus, recipes: [saved] } }), d = page.getByRole('dialog'), ko = menuCostText.ko, vi = menuCostText.vi, to = lang => page.evaluate(lang => { window.qa.lang = lang; window.mount(); }, lang);
    await page.locator('[data-category=A]').click(); await page.getByRole('searchbox', { name: ko.search }).fill('gorgonzola');
    await row(page, 5).click(); await d.locator('h2').getByText('고르곤졸라 (L)').waitFor();
    assert.ok((await d.innerText()).includes('치즈 추가'));
    await d.getByRole('button', { name: menuVariantsText.ko.base, exact: true }).click();
    await add(page, ko, '잭', 1, '45'); await d.locator('[data-fold=note] summary').click(); await d.locator('[data-fold=note] input').fill('메모');
    const copies = () => d.locator('[data-fold=copy] option').allTextContents(); assert.ok((await copies()).includes('[A1] 마르게리타 (L)'), String(await copies())); await shot(page, 'fix04-switch-ko');
    await to('vi'); await d.locator('h2').getByText('Gorgonzola (L)').waitFor(); assert.equal(await d.getAttribute('aria-label'), 'Gorgonzola (L)'); assert.ok((await copies()).includes('[A1] Marigetta (L)'));
    assert.deepEqual([await d.locator('[data-line="1"] input[inputmode=decimal]').inputValue(), await d.locator('[data-line="1"] select').inputValue(), await d.locator('[data-fold=note] input').inputValue(), await d.locator('[data-total]').innerText()], ['45', 'ml', '메모', '36,000₫']); await shot(page, 'fix04-switch-vi');
    await d.locator('[data-fold=cost] summary').click(); assert.ok((await d.locator('[data-info]').innerText()).includes('[A2] Gorgonzola / 고르곤졸라 (Size L) pizza'), 'the POS name inside stays');
    await d.getByRole('button', { name: vi.close, exact: true }).click(); assert.deepEqual([await page.getByRole('searchbox', { name: vi.search }).inputValue(), await page.locator('[data-category=A]').getAttribute('aria-pressed'), await page.locator('[data-menu]').count()], ['gorgonzola', 'true', 1]);
    await page.getByRole('searchbox', { name: vi.search }).fill(''); await page.locator('[data-category=CB]').click(); await row(page, 4).click(); const set = async () => (await d.locator('[data-set-members] li').allInnerTexts()).map(x => x.replace(/\s+/g, ' '));
    let rows = await set(); assert.ok(rows[0].startsWith('A2 Gorgonzola (L) × 1') && rows[1].startsWith('Canh × 1'), String(rows)); await shot(page, 'fix04-set-vi'); await to('ko'); await d.getByText('어묵탕').waitFor(); rows = await set(); assert.ok(rows[0].startsWith('A2 고르곤졸라 (L) × 1'), String(rows)); await shot(page, 'fix04-set-ko');
    assert.deepEqual(await page.evaluate(() => [window.gets, window.sent.length]), [['/api/admin/pos/menu-costs/core'], 0]);
  } finally { await f.close(); }
});

for (const [lang, width] of [['ko', 320], ['ko', 390], ['ko', 1280], ['vi', 320], ['vi', 390], ['vi', 1280]]) test(`ingredients by part and category, without numbers: ${lang} ${width}px`, async () => {
  const f = await fixture(), t = menuCostText[lang], name = `fix05-${lang}-${width}`, stock = stockItems();
  try {
    const page = await open(f, { lang, width, data: { ...DATA, mappings: [], inventory: [...stock, item(7, '비활성', 'Ngừng', 'Kg', 1000, { isActive: false, part: 'kitchen', category: '채소', categoryVi: 'Rau củ' }), item(8, '분류 없음', 'Không loại', 'Kg', 1000, { category: null, categoryVi: '' })] } }); await (await see(page, 5)).click(); const d = page.getByRole('dialog');
    const header = await d.locator('header').evaluate(n => ({ height: n.getBoundingClientRect().height, color: getComputedStyle(n).backgroundColor })); assert.ok(header.height <= 65, String(header.height)); assert.equal(header.color, 'rgb(20, 28, 41)');
    assert.equal(await d.locator('header [data-category-color="A"]').evaluate(n => getComputedStyle(n).backgroundColor), 'rgb(252, 231, 193)');
    const x = await d.getByRole('button', { name: t.close, exact: true }).boundingBox(); assert.ok(x.width >= 44 && x.height >= 44); assert.equal(await d.locator('header').innerText().then(v => v.replace(/\s+/g, ' ')), `A2 ${lang === 'ko' ? '고르곤졸라' : 'Gorgonzola'} (L) ${t.status.none} ${t.perUnit}`);
    const top = s => d.locator(s).first().evaluate(n => n.getBoundingClientRect().top), tops = []; for (const s of ['.sectionHead', '[data-item-part]', '[data-item-category]', '[data-add] input', '[data-item]']) tops.push(await top(s)); assert.deepEqual(tops, tops.toSorted((a, b) => a - b)); assert.ok(tops[4] < 320, 'the list starts in the upper half');
    const items = () => d.locator('[data-item]').evaluateAll(n => n.map(x => Number(x.dataset.item))), counts = () => d.locator('[data-item-category]').evaluateAll(n => n.map(x => Number(x.querySelector('b').innerText))), scope = () => d.locator('[data-scope]').innerText(), pressed = () => d.locator('[data-item-category][aria-pressed=true]').getAttribute('data-item-category');
    for (const [part, total] of [['kitchen', 293], ['hall', 29], ['bar', 173], ['etc', 75]]) {
      await d.locator(`[data-item-part=${part}]`).click(); const [all, ...each] = await counts(); assert.equal(all, total); assert.equal(each.reduce((a, b) => a + b), total); assert.equal(await pressed(), 'all'); assert.ok((await scope()).startsWith(`${t.parts[part]} · ${t.all}`)); await shot(page, `${name}-${part}`);
      await d.locator('[data-item-category]').last().click(); assert.notEqual(await pressed(), 'all'); assert.equal((await scope()).split(' ').at(-1), String(each.at(-1)));
    }
    await d.locator('[data-item-part=bar]').click(); const none = d.locator('[data-item-category="-"]'); await none.click(); assert.deepEqual(await items(), [8]); assert.ok((await none.innerText()).startsWith(t.noCategory)); assert.ok((await d.locator('[data-item="8"]').innerText()).includes(t.noCategory));
    const none44 = await none.evaluate(n => { const a = n.getBoundingClientRect(), b = n.parentElement.getBoundingClientRect(); return a.left >= b.left - 1 && a.right <= b.right + 1; }); assert.ok(none44, 'the chosen chip is scrolled into sight');
    // Everything can be reached without typing.
    await d.locator('[data-item-part=kitchen]').click(); assert.equal((await items()).length, 20); assert.ok((await d.locator('[data-more]').innerText()).includes('273')); while (await d.locator('[data-more]').count()) await d.locator('[data-more]').click(); assert.deepEqual(await items(), stock.filter(i => i.part === 'kitchen').map(i => i.id));
    await d.locator('[data-item-category="조미료"]').click(); assert.equal((await items()).length, 20, 'another choice starts at the top'); await d.locator('[data-more]').click(); assert.equal((await items()).length, 40);
    // Search: in a category only there, otherwise in every part.
    const find = d.getByRole('searchbox'); await find.fill('1'); const inside = await items(); assert.ok(inside.length > 1 && inside.every(id => stock.find(i => i.id === id).category === '조미료')); assert.equal(await find.getAttribute('placeholder'), t.ingredientSearchPlaceholder); assert.ok((await scope()).includes(lang === 'ko' ? '조미료' : 'Gia vị'));
    await d.locator('[data-scope-reset]').click(); assert.equal(await find.inputValue(), '1'); assert.ok((await scope()).startsWith(t.everyPart)); await find.fill('whisky 2'); assert.ok((await items()).every(id => stock.find(i => i.id === id).part === 'bar')); assert.ok((await d.locator('[data-item]').first().innerText()).includes(t.parts.bar), 'which part it is in');
    const hall = stock.find(i => i.part === 'hall'); await find.fill(`#${hall.id}`); assert.deepEqual(await items(), [hall.id], 'the number still finds it'); await shot(page, `${name}-search`);
    await find.fill(''); await d.locator('[data-item-category="채소"]').click(); const cheap = stock.find(i => i.price === null); assert.ok((await d.locator(`[data-item="${cheap.id}"]`).innerText()).includes(t.issue.missing_price));
    await d.locator(`[data-item="${stock[0].id}"]`).click(); await d.locator(`[data-line="${stock[0].id}"] input[inputmode=decimal]:focus`).waitFor(); await page.keyboard.type('250'); await shot(page, `${name}-added`);
    assert.deepEqual(await d.locator(`[data-line="${stock[0].id}"] .lineName > strong, [data-line="${stock[0].id}"] .lineName > small`).allInnerTexts(), lang === 'ko' ? ['양파', '채소 · Kg'] : ['Hành tây', 'Rau củ · Kg']);
    await d.getByRole('button', { name: t.add, exact: true }).click(); assert.equal(await pressed(), '채소', 'the next one is usually next to it'); assert.equal(await d.locator(`[data-item="${stock[0].id}"]`).isDisabled(), true);
    await d.locator('[data-fold=cost] summary').click(); assert.doesNotMatch(await d.innerText(), /#\d/); await d.getByRole('button', { name: t.save, exact: true }).click(); await d.getByText(t.saved(1)).waitFor();
    await page.waitForFunction(() => window.gets.includes('/api/admin/pos/menu-deduction'));
    assert.deepEqual(await page.evaluate(() => [window.gets, window.sent.map(s => s.body.lines)]), [['/api/admin/pos/menu-costs/core','/api/admin/pos/menu-deduction'], [[{ inventoryItemId: stock[0].id, quantity: 250, unit: 'g' }]]]);
  } finally { await f.close(); }
});

for (const [lang, width] of [['ko', 320], ['ko', 390], ['ko', 1280], ['vi', 320], ['vi', 390], ['vi', 1280]]) test(`a plus on every ingredient, a check once added, and the count above: ${lang} ${width}px`, async () => {
  const f = await fixture(), t = menuCostText[lang], name = `fix06-${lang}-${width}`, d = f.page.getByRole('dialog'), PLUS = 'M8 3v10M3 8h10', CHECK = 'M3 8.5l3.5 3.5L13 4.5';
  try {
    const long = item(9, '유기농 이탈리아산 방울토마토 냉장 특대 포장 긴 이름 품목', 'Cà chua bi hữu cơ nhập khẩu Ý loại lớn đóng gói lạnh', 'Kg', null, { part: 'kitchen' });
    const longCode = 'B12345-OPTION1234567890-EXTRALONG';
    const longMenu = menu(10, longCode, '구운 채소와 모짜렐라 치즈를 얹은 큰 피자 세트 특별 구성', 'Pizza', 150000,
      { nameVi: 'Pizza Margherita cỡ lớn với rau củ nướng và phô mai mozzarella đặc biệt' });
    const page = await open(f, { lang, width, data: {
      ...DATA, inventory: [...DATA.inventory, long], menus: [...DATA.menus, longMenu],
      mappings: [...DATA.mappings, mapping(10, 'recipe', { rows: [{ inventoryItemId: 3, quantity: 0.02 }] })],
    } });
    await (await see(page, 5)).click();
    const head = d.locator('.sectionHead'), toggle = head.getByRole('button'), icon = id => d.locator(`[data-item="${id}"] svg path`).evaluateAll(n => n.map(x => x.getAttribute('d'))), count = n => head.getByRole('heading', { name: lang === 'ko' ? `재료 ${n}개` : `${n} nguyên liệu`, exact: true }).waitFor();
    const opened = async yes => { assert.equal(await toggle.getAttribute('aria-expanded'), String(yes)); await head.getByRole('button', { name: yes ? lang === 'ko' ? '재료 선택' : 'Chọn nguyên liệu' : t.add, exact: true }).waitFor(); assert.equal(await toggle.locator('svg').count(), yes ? 1 : 0); assert.equal(await d.locator('[data-add]').count(), yes ? 1 : 0); assert.ok((await head.boundingBox()).height <= 52.5, 'one line'); };
    await count(0); await opened(true);
    assert.equal(await head.locator('h3 strong').innerText(), '0');
    assert.equal((await head.boundingBox()).height, 48);
    const action = await toggle.evaluate(n => {
      const css = getComputedStyle(n), box = n.getBoundingClientRect();
      return [css.color, css.borderTopWidth, box.width >= 44 && box.height >= 44];
    });
    assert.deepEqual(action, ['rgb(40, 96, 120)', '0px', true]);
    assert.deepEqual(await d.locator('header h2').evaluate(n => {
      const chip = n.firstElementChild.getBoundingClientRect();
      return [getComputedStyle(n).fontSize, chip.width, chip.height];
    }), ['16px', 32, 24]);
    await toggle.press('Enter'); await opened(false);
    await toggle.press('Space'); await opened(true);
    for (const id of [3, 4, 5, 9]) assert.deepEqual(await icon(id), [PLUS]); assert.equal(await d.locator('[data-item] button, [data-item] [role=button]').count(), 0); assert.ok((await d.locator('[data-item="9"]').innerText()).includes(t.issue.missing_price));
    // Name, warning and icon keep apart, inside the row.
    const apart = () => d.locator('[data-item]').evaluateAll(n => n.every(row => { const r = row.getBoundingClientRect(), [text, mark] = [...row.children].map(x => x.getBoundingClientRect()), svg = row.querySelector('svg').getBoundingClientRect(); return text.right <= mark.left && mark.right <= r.right && svg.width === 16 && row.scrollWidth <= row.clientWidth && r.height >= 44; })); assert.ok(await apart()); await shot(page, `${name}-0`);
    // The icon itself is part of the row: one press, also a double one, adds one line.
    await d.locator('[data-item-category]').last().click(); const chip = await d.locator('[data-item-category][aria-pressed=true]').getAttribute('data-item-category'); await d.locator('[data-item="3"] svg').dblclick(); await d.locator('[data-line="3"]').waitFor(); await count(1); await opened(false); assert.equal(await d.locator('[data-line]').count(), 1); await d.locator('[data-line="3"] input[inputmode=decimal]').fill('0.2');
    await shot(page, `${name}-closed`);
    await toggle.click(); assert.equal(await d.locator('[data-item-category][aria-pressed=true]').getAttribute('data-item-category'), chip); assert.deepEqual(await icon(3), [CHECK]); const added = d.locator('[data-item="3"]'); assert.ok((await added.innerText()).includes(t.added)); assert.equal(await added.isDisabled(), true); await added.click({ force: true }); await added.evaluate(n => n.click()); await count(1); assert.ok(await apart()); await shot(page, `${name}-1`);
    await d.locator('[data-item="9"]').click(); await count(2); assert.deepEqual(await d.locator('[data-line] input[inputmode=decimal]').evaluateAll(n => n.map(x => x.value)), ['0.2', '']); await d.getByRole('button', { name: `${t.remove} ${lang === 'ko' ? long.name : long.nameVi}` }).click(); await count(1); await toggle.click(); assert.deepEqual(await icon(9), [PLUS], 'free again');
    const close = d.getByRole('button', { name: t.close, exact: true });
    await page.evaluate(() => { window.confirmAnswer = false; });
    await close.press('Enter');
    assert.equal(await d.locator('[data-line="3"] input[inputmode=decimal]').inputValue(), '0.2');
    await page.evaluate(() => { window.confirmAnswer = true; });
    await close.click(); await d.waitFor({ state: 'detached' });
    await row(page, 10).click();
    const longHeader = d.locator('header');
    await longHeader.getByText(t.reason.deduction_only, { exact: true }).waitFor();
    const layout = await longHeader.evaluate(header => {
      const [code, title] = header.querySelector('h2').children, close = header.querySelector('button');
      const titleBox = title.getBoundingClientRect(), chip = code.getBoundingClientRect(), target = close.getBoundingClientRect();
      return {
        code: code.textContent, codeFits: code.scrollWidth <= code.clientWidth,
        titleFits: title.scrollWidth <= title.clientWidth && chip.right < titleBox.left && titleBox.right <= target.left,
        titleHeight: titleBox.height, targetWidth: target.width, targetHeight: target.height,
      };
    });
    assert.equal(layout.code, longCode);
    assert.ok(layout.codeFits && layout.titleFits);
    assert.ok(width === 1280 || layout.titleHeight > 24, 'long mobile title wraps');
    assert.ok(layout.targetWidth >= 44 && layout.targetHeight >= 44);
    await shot(page, `${name}-long-title`);
    assert.deepEqual(await page.evaluate(() => [window.gets, window.sent.length]), [['/api/admin/pos/menu-costs/core'], 0]);
  } finally { await f.close(); }
});

test('two items of one name keep their own number, and the language keeps the category and the search', async () => {
  const f = await fixture(), ko = menuCostText.ko, vi = menuCostText.vi, d = f.page.getByRole('dialog');
  try {
    const bottle = (id, code, price) => item(id, '로쿠 진', 'Roku Gin', 'Chai', price, { code, category: '진', categoryVi: 'Gin', contentQuantity: 700, contentUnit: 'ml' });
    const page = await open(f, { data: { ...DATA, inventory: [bottle(141, 'PC', 750000), bottle(142, 'Y1', 720000), item(76, '파슬리', 'Mùi tây', 'Kg', 90000, { part: 'kitchen', category: '허브', categoryVi: 'Rau thơm' }), item(648, '파슬리', 'Pasley rubbed', 'Gói', 200000, { part: 'kitchen', category: '기타', categoryVi: 'Khác', contentQuantity: 220, contentUnit: 'g' }),
      item(901, '설탕', 'Đường', 'Kg', 100, { part: 'kitchen', category: '조미료', categoryVi: 'Gia vị' }), item(902, '설탕', 'Đường trắng', 'Kg', 200, { part: 'kitchen', category: '조미료', categoryVi: 'Gia vị' })] } });
    await (await see(page, 2)).click(); const text = id => d.locator(`[data-item="${id}"]`).innerText().then(v => v.replace(/\s+/g, ' ')); const find = d.getByRole('searchbox');
    await find.fill('로쿠'); assert.deepEqual([await text(141), await text(142)], ['로쿠 진 PC · BAR · 진 · 700ml/Chai', '로쿠 진 Y1 · BAR · 진 · 700ml/Chai']); await find.fill('파슬리'); assert.deepEqual([await text(76), await text(648)], ['파슬리 주방 · 허브 · Kg', '파슬리 주방 · 기타 · 220g/Gói']);
    await find.fill('설탕'); const same = [await text(901), await text(902)]; assert.ok(same.every(v => v.includes(ko.sameShown))); assert.notEqual(same[0], same[1]); await shot(page, 'fix05-same-name');
    await find.fill(''); await d.locator('[data-item-category="진"]').click(); await find.fill('y1'); await d.locator('[data-item="142"]').click(); await d.locator('[data-line="142"] input[inputmode=decimal]').fill('45'); assert.equal(await d.locator('[data-line="141"]').count(), 0);
    await d.getByRole('button', { name: ko.add, exact: true }).click(); await find.fill('roku'); await page.evaluate(() => { window.qa.lang = 'vi'; window.mount(); }); await d.locator('[data-item-category="진"]').getByText('Gin').waitFor();
    assert.deepEqual([await d.locator('[data-item-category][aria-pressed=true]').getAttribute('data-item-category'), await find.inputValue(), await d.locator('[data-line="142"] input[inputmode=decimal]').inputValue()], ['진', 'roku', '45']); await shot(page, 'fix05-switch-vi');
    await d.getByRole('button', { name: vi.save, exact: true }).click(); await d.getByText(vi.saved(1)).waitFor(); assert.deepEqual(await page.evaluate(() => [window.sent[0].body.lines, window.gets.length]), [[{ inventoryItemId: 142, quantity: 45, unit: 'ml' }], 1]);
  } finally { await f.close(); }
});
