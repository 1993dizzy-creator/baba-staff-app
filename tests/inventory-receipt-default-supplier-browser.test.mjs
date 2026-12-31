// FINAL-QA-FIX-01 C: the choice "also change the item's default supplier" in the receipt edit, on the real page.
// Deferred fake transport only (no server, no database). Needs PLAYWRIGHT_MODULE_PATH. Captures: a new folder per run.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { projectDailyEffectivePurchases } from '../lib/inventory/daily-effective-purchases.ts';
import { defaultSupplierNotice } from '../lib/inventory/default-supplier.ts';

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
    mkdirSync('.local/final-qa-fix-01', { recursive: true });
    const shots = mkdtempSync('.local/final-qa-fix-01/receipt-');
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
      await form.locator('select').selectOption('11');
      assert.equal(await choice.locator('input').isChecked(), false);
      assert.match(await choice.innerText(), /Sinh điểm → Công ty/);
      await choice.locator('input').check();
      await form.locator('select').selectOption('10');
      assert.equal(await choice.locator('input').isChecked(), false, 'another supplier is another choice');
      await form.locator('select').selectOption('11'); await choice.locator('input').check();
      const box = await choice.boundingBox();
      assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= width, `${lang} ${width}`);
      const wide = await page.evaluate(() => [...document.querySelectorAll('body *')].filter(n => n.getBoundingClientRect().right > innerWidth + 1).map(n => `${n.tagName} ${n.dataset.testid ?? ''} ${Math.round(n.getBoundingClientRect().right)}`));
      assert.deepEqual([await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), wide.filter(x => x.includes('receipt-edit'))], [true, []], `${lang} ${width} ${wide.slice(0, 6)}`);
      await choice.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/${lang}-${width}.png` });
      await save(lang);
      assert.equal((await page.evaluate(() => window.qa.patches))[0].changeDefaultSupplier, true);
      assert.equal(await page.getByTestId('receipt-edit-notice-100').innerText(), defaultSupplierNotice('changed', lang === 'vi'));
    }
    await open('ko', 390, own, 'changed');
    await form.locator('select').selectOption('10'); await save('ko');
    assert.equal('changeDefaultSupplier' in (await page.evaluate(() => window.qa.patches))[0], false);
    assert.equal(await page.getByTestId('receipt-edit-notice-100').count(), 0);
    for (const result of ['edited_elsewhere', 'newer_receipt', 'failed', undefined]) {
      await open('ko', 390, own, result);
      await form.locator('select').selectOption('10'); await choice.locator('input').check(); await save('ko');
      assert.equal(await page.getByTestId('receipt-edit-notice-100').innerText(), defaultSupplierNotice(result, false));
    }
    await open('ko', 390, { name: 'Khác', partnerId: 4 }, 'changed');
    await form.locator('select').selectOption('10');
    assert.equal(await choice.count(), 0, 'the item has another default already');
  } finally { await fixture.close(); }
});
