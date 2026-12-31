// FINAL-QA-FIX-02 A: the supplier of the receipt: kept, a partner or a name waiting for registration.
// FINAL-QA-FIX-01 C: the choice "also change the item's default supplier" in the receipt edit, on the real page.
// Deferred fake transport only (no server, no database). Needs PLAYWRIGHT_MODULE_PATH. Captures: a new folder per run.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { projectDailyEffectivePurchases } from '../lib/inventory/daily-effective-purchases.ts';
import { defaultSupplierNotice } from '../lib/inventory/default-supplier.ts';
import { inventoryPurchaseErrorMessage } from '../lib/inventory/reasons.ts';

const css = 'module.exports=new Proxy({}, { get: (_, key) => key === "__esModule" ? false : key });';
const stubs = {
  'next/dynamic': 'module.exports=()=>()=>null;',
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,fontFamily:"sans-serif"}},children);',
  '@/components/SubNav': 'module.exports=()=>null;',
  '@/components/inventory/InventoryLoadingCard': 'module.exports=()=>null;',
  '@/components/inventory/InventoryItemEditor': 'module.exports=()=>null;',
  './InventoryLoadingCard.module.css': css,
  '@/components/inventory/InventoryEditorModal.module.css': css,
  '@/lib/inventory/client-auth': 'exports.fetchInventoryApi=(...args)=>window.qa.fetch(...args);',
};
const DAY = '2026-12-30';
const base = { item_id: 323, item_name: '수박', item_name_vi: 'Dưa hấu', part: 'kitchen', category: '과일', category_vi: null, unit: 'kg', code: 'P', action: 'update', source: 'edit_form', reason: 'purchase', business_date: DAY, actor_name: 'QA' };
const root = { ...base, id: 100, change_quantity: 3, prev_quantity: 0, new_quantity: 3, new_purchase_price: 30000, new_supplier: 'Sinh điểm', purchase_supplier_partner_id: null, correction_of_inventory_log_id: null, created_at: '2026-12-30T02:00:00Z' };
const partners = [{ id: 10, name: 'Chợ', partnerType: 'food', emoji: '', isActive: true }, { id: 11, name: 'Công ty TNHH Thương mại Dịch vụ Trái cây Hoàng Phương Hà Nội', partnerType: 'food', emoji: '', isActive: true }];

test('the choice is offered only when it applies, off by default, sent only when chosen, and its result is said apart', { skip: !process.env.PLAYWRIGHT_MODULE_PATH }, async () => {
  const fixture = await maintenanceFixture('app/(protected)/inventory/snapshots/page.tsx', stubs, { css: '*{box-sizing:border-box}body{margin:0}' });
  const { page } = fixture;
  try {
    mkdirSync('.local/final-qa-fix-02', { recursive: true });
    const shots = mkdtempSync('.local/final-qa-fix-02/receipt-');
    const open = async (lang, width, itemSupplier, result) => {
      await page.setViewportSize({ width, height: 800 }); await page.reload();
      await page.evaluate(({ lang, day, item, partners, list, root, result }) => {
        const user = { id: 1, name: 'QA', role: 'owner', part: 'kitchen', language: lang };
        localStorage.setItem('baba_user', JSON.stringify(user));
        window.qa.lang = lang; window.qa.pathname = '/inventory/snapshots'; window.qa.patches = [];
        const answer = async (url, init) => {
          const u = new URL(url, location.href), p = u.pathname; let json = { ok: true, data: [], items: [] };
          if (init?.method === 'PATCH') { const body = JSON.parse(init.body); window.qa.patches.push(body); json = { ok: true, completion: 'complete', ledgerSync: { status: 'synced', code: 'REBOOKED' }, ...(body.changeDefaultSupplier ? { defaultSupplier: result } : null) }; }
          else if (p === '/api/session') json = { authenticated: true, user };
          else if (p === '/api/inventory/snapshot/list') json = { ok: true, batches: [], currentBusinessDate: day, purchaseDateMap: { [day]: true } };
          else if (p === '/api/inventory/snapshot/name-sync') json = { ok: true, canSync: true, dailySyncItems: [], languageMissingItems: [] };
          else if (p === '/api/inventory/logs') json = { ok: true, data: list };
          else if (p === '/api/inventory/items') json = { ok: true, data: [item], supplierPartners: partners, supplierAliases: [] };
          else if (p === '/api/inventory/items/323/logs') json = { ok: true, data: [root], businessDate: day };
          return Response.json(json);
        };
        window.qa.fetch = window.fetch = answer; window.mount();
      }, { lang, day: DAY, partners, root, result, list: projectDailyEffectivePurchases([root], []),
        item: { ...base, id: 323, quantity: 3, purchase_price: 30000, supplier: itemSupplier.name, supplier_partner_id: itemSupplier.partnerId, is_active: true, updated_at: '2026-12-30T03:00:00.000Z', image_path: null } });
      await page.getByTestId('snapshot-purchase-card-100').click();
      await page.getByTestId('daily-log-purchase-100').getByRole('button', { name: lang === 'vi' ? 'Sửa nhập hàng' : '입고 수정' }).click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="receipt-edit-form-100"] select option').length > 2);
    };
    const form = page.getByTestId('receipt-edit-form-100'), choice = page.getByTestId('receipt-edit-default-100');
    const save = async lang => { await page.getByTestId('receipt-edit-reason-100').fill('QA'); await form.getByRole('button', { name: lang === 'vi' ? 'Lưu sửa đổi' : '수정 저장' }).click(); await form.waitFor({ state: 'detached' }); };
    const own = { name: 'Sinh điểm', partnerId: null };
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      await open(lang, width, own, 'changed');
      assert.equal(await choice.count(), 0, 'no other supplier chosen');
      await form.locator('select').selectOption('partner:11');
      assert.equal(await choice.locator('input').isChecked(), false);
      assert.match(await choice.innerText(), /Sinh điểm → Công ty/);
      await choice.locator('input').check();
      await form.locator('select').selectOption('partner:10');
      assert.equal(await choice.locator('input').isChecked(), false, 'another supplier is another choice');
      await form.locator('select').selectOption('partner:11'); await choice.locator('input').check();
      const box = await choice.boundingBox();
      assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= width, `${lang} ${width}`);
      const wide = await page.evaluate(() => [...document.querySelectorAll('body *')].filter(n => n.getBoundingClientRect().right > innerWidth + 1).map(n => `${n.tagName} ${n.dataset.testid ?? ''} ${Math.round(n.getBoundingClientRect().right)}`));
      assert.deepEqual([await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), wide.filter(x => x.includes('receipt-edit'))], [true, []], `${lang} ${width} ${wide.slice(0, 6)}`);
      await choice.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/${lang}-${width}.png` });
      await save(lang);
      assert.equal((await page.evaluate(() => window.qa.patches))[0].changeDefaultSupplier, true);
      assert.equal(await page.getByTestId('receipt-edit-notice-100').innerText(), `${lang === 'vi' ? 'Sửa phiếu nhập: đã lưu.' : '입고 수정: 저장했습니다.'}\n${defaultSupplierNotice('changed', lang === 'vi')}`);
    }
    await open('ko', 390, own, 'changed');
    await form.locator('select').selectOption('partner:10'); await save('ko');
    assert.equal('changeDefaultSupplier' in (await page.evaluate(() => window.qa.patches))[0], false);
    assert.equal(await page.getByTestId('receipt-edit-notice-100').count(), 0);
    for (const result of ['edited_elsewhere', 'newer_receipt', 'receipt_changed', 'failed', undefined]) {
      await open('ko', 390, own, result);
      await form.locator('select').selectOption('partner:10'); await choice.locator('input').check(); await save('ko');
      assert.equal(await page.getByTestId('receipt-edit-notice-100').innerText(), `입고 수정: 저장했습니다.\n${defaultSupplierNotice(result, false)}`);
    }
    await open('ko', 390, { name: 'Khác', partnerId: 4 }, 'changed');
    await form.locator('select').selectOption('partner:10');
    assert.equal(await choice.count(), 0, 'the item has another default already');
  } finally { await fixture.close(); }
});

test('supplier of the receipt: kept by default, both suppliers told apart, waiting names, lost choices and a failed list', { skip: !process.env.PLAYWRIGHT_MODULE_PATH }, async () => {
  const fixture = await maintenanceFixture('app/(protected)/inventory/snapshots/page.tsx', stubs, { css: '*{box-sizing:border-box}body{margin:0}' });
  const { page } = fixture;
  try {
    mkdirSync('.local/final-qa-fix-02', { recursive: true });
    const shots = mkdtempSync('.local/final-qa-fix-02/supplier-');
    const waiting = [{ id: 42, supplierName: 'Sinh điểm', status: 'pending', businessPartnerId: null }, { id: 43, supplierName: 'Cửa hàng trái cây nhập khẩu Hoàng Phương Anh chi nhánh Hà Nội', status: 'pending', businessPartnerId: null },
      { id: 44, supplierName: 'CHỢ', status: 'pending', businessPartnerId: null }, { id: 45, supplierName: 'Bỏ qua', status: 'ignored', businessPartnerId: null }];
    const open = async (lang, width) => {
      await page.setViewportSize({ width, height: 800 }); await page.reload();
      await page.evaluate(({ lang, day, partners, waiting, list, root, item }) => {
        const user = { id: 1, name: 'QA', role: 'staff', part: 'kitchen', language: lang };
        localStorage.setItem('baba_user', JSON.stringify(user));
        window.qa.lang = lang; window.qa.pathname = '/inventory/snapshots'; window.qa.patches = [];
        window.qa.items = { status: 200, json: { ok: true, data: [item], supplierPartners: partners, supplierAliases: waiting } }; window.qa.saved = { status: 200, json: { ok: true, completion: 'ledger_pending' } };
        window.qa.fetch = window.fetch = async (url, init) => {
          const p = new URL(url, location.href).pathname; let answer = { status: 200, json: { ok: true, data: [], items: [] } };
          if (init?.method === 'PATCH') { window.qa.patches.push(JSON.parse(init.body)); answer = window.qa.saved; }
          else if (p === '/api/session') answer.json = { authenticated: true, user };
          else if (p === '/api/inventory/snapshot/list') answer.json = { ok: true, batches: [], currentBusinessDate: day, purchaseDateMap: { [day]: true } };
          else if (p === '/api/inventory/snapshot/name-sync') answer.json = { ok: true, canSync: true, dailySyncItems: [], languageMissingItems: [] };
          else if (p === '/api/inventory/logs') answer.json = { ok: true, data: list };
          else if (p === '/api/inventory/items') answer = window.qa.items;
          else if (p === '/api/inventory/items/323/logs') answer.json = { ok: true, data: [root], businessDate: day };
          return Response.json(answer.json, { status: answer.status });
        };
        window.mount();
      }, { lang, day: DAY, partners, waiting, root, list: projectDailyEffectivePurchases([root], []),
        item: { ...base, id: 323, quantity: 3, purchase_price: 30000, supplier: 'Khác', supplier_partner_id: 4, is_active: true, updated_at: '2026-12-30T03:00:00.000Z', image_path: null } });
      await page.getByTestId('snapshot-purchase-card-100').click();
      await page.getByTestId('daily-log-purchase-100').getByRole('button', { name: lang === 'vi' ? 'Sửa nhập hàng' : '입고 수정' }).click();
    };
    const form = page.getByTestId('receipt-edit-form-100'), select = form.locator('select');
    const listed = () => page.waitForFunction(() => document.querySelectorAll('[data-testid="receipt-edit-form-100"] select option').length > 2);
    const submit = async lang => { await page.getByTestId('receipt-edit-reason-100').fill('QA'); await form.getByRole('button', { name: lang === 'vi' ? 'Lưu sửa đổi' : '수정 저장' }).click(); };
    const patches = () => page.evaluate(() => window.qa.patches), set = values => page.evaluate(values => Object.assign(window.qa, values), values);
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const vi = lang === 'vi', at = `${lang} ${width}`;
      await open(lang, width); await listed();
      assert.deepEqual([await select.inputValue(), await select.locator('option').first().innerText()], ['', `${vi ? 'Giữ nguyên nhà cung cấp hiện tại' : '현재 거래처 유지'} (Sinh điểm)`], at);
      assert.deepEqual((await page.getByTestId('receipt-edit-suppliers-100').locator('dd').allInnerTexts()).map(x => x.trim()), [`Sinh điểm · ${vi ? 'Chờ đăng ký' : '등록대기'}`, 'Khác'], at);
      const options = await select.locator('option').evaluateAll(n => n.map(x => [x.value, x.textContent]));
      assert.deepEqual(options.filter(([value]) => value.startsWith('alias:')).map(([value, text]) => [value, text.split(' · ').pop()]), [['alias:42', vi ? 'Chờ đăng ký' : '등록대기'], ['alias:43', vi ? 'Chờ đăng ký' : '등록대기']], `${at}: neither a name a partner has nor an ignored one`);
      assert.ok(!options.some(([value]) => value === '__custom__'), 'no new name is typed here');
      await select.selectOption('alias:43');
      assert.equal(await page.getByTestId('receipt-edit-default-100').count(), 0, 'a waiting name is never made the default');
      await page.getByTestId('receipt-edit-pending-100').scrollIntoViewIfNeeded();
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('[data-testid^="receipt-edit"], [data-testid^="receipt-edit"] *')].filter(n => !['OPTION', 'OPTGROUP'].includes(n.tagName) && n.getBoundingClientRect().right > innerWidth + 1)
        .map(n => `${n.tagName} ${n.textContent.slice(0, 20)} ${Math.round(n.getBoundingClientRect().right)}`).concat(document.documentElement.scrollWidth > innerWidth + 1 ? ['page'] : [])), [], at);
      assert.ok((await select.boundingBox()).height >= 44, at);
      await page.screenshot({ path: `${shots}/${at.replace(' ', '-')}.png` });
      await submit(lang); await form.waitFor({ state: 'detached' });
      const [body] = await patches();
      assert.deepEqual([body.supplierChoice, body.expectedReceiptLogId, body.payload.supplier, body.payload.supplierPartnerId, 'changeDefaultSupplier' in body], [{ kind: 'alias', id: 43 }, 100, waiting[1].supplierName, null, false], at);
      // The list cannot be read: said so, the present supplier can still be kept.
      await open(lang, width); await listed();
      await form.getByRole('button', { name: vi ? 'Hủy' : '취소' }).click();
      await set({ items: { status: 500, json: { ok: false } } });
      await page.getByTestId('daily-log-purchase-100').getByRole('button', { name: vi ? 'Sửa nhập hàng' : '입고 수정' }).click();
      const failed = page.getByTestId('receipt-edit-suppliers-failed-100'); await failed.waitFor();
      assert.equal(await select.locator('option').count(), 1, `${at}: only keeping is left`);
      const box = await failed.boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= width, at);
      await failed.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/${at.replace(' ', '-')}-failed.png` });
    }
    // Kept: the choice says so.
    await open('ko', 390); await listed(); await submit('ko'); await form.waitFor({ state: 'detached' });
    assert.deepEqual((await patches()).map(body => [body.supplierChoice, body.payload.supplier]), [[{ kind: 'keep' }, 'Sinh điểm']]);
    // Registered in the meantime: found out before the save, nothing is sent, and it does not fall back to the present one.
    const gone = { status: 200, json: { ok: true, data: [{ id: 323, supplier: 'Khác', supplier_partner_id: 4, quantity: 3, updated_at: 'x' }], supplierPartners: partners, supplierAliases: [] } };
    await open('ko', 390); await listed(); await select.selectOption('alias:43'); await set({ items: gone }); await submit('ko');
    await form.getByText(inventoryPurchaseErrorMessage('supplier_choice_changed', 'ko')).waitFor();
    assert.deepEqual([await select.inputValue(), (await patches()).length], ['__reselect__', 0]);
    await submit('ko'); assert.equal((await patches()).length, 0, 'not saved until chosen again');
    await select.selectOption(''); await submit('ko'); await form.waitFor({ state: 'detached' });
    assert.deepEqual((await patches()).map(body => body.supplierChoice), [{ kind: 'keep' }]);
    // The server refuses the choice, then the receipt itself.
    for (const code of ['supplier_choice_changed', 'supplier_registered']) {
      await open('ko', 390); await listed(); await select.selectOption('alias:43'); await set({ saved: { status: 409, json: { ok: false, error: code } } }); await submit('ko');
      await form.getByText(inventoryPurchaseErrorMessage(code, 'ko')).waitFor();
      assert.deepEqual([await select.inputValue(), (await patches()).length], ['__reselect__', 1]);
    }
    await open('ko', 390); await listed(); await select.selectOption('alias:43'); await set({ saved: { status: 409, json: { ok: false, error: 'purchase_correction_review_required', blockReason: 'supplier_mapping_required' } } }); await submit('ko');
    await form.getByText(inventoryPurchaseErrorMessage('supplier_pending_booked', 'ko')).waitFor(); assert.equal(await select.inputValue(), 'alias:43');
    await open('ko', 390); await listed(); await set({ saved: { status: 409, json: { ok: false, error: 'receipt_changed' } } }); await submit('ko'); await form.waitFor({ state: 'detached' });
    assert.equal(await page.getByTestId('receipt-edit-notice-100').innerText(), inventoryPurchaseErrorMessage('receipt_changed', 'ko'));
  } finally { await fixture.close(); }
});
