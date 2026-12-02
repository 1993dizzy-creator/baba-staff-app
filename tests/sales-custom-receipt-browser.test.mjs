// Real receipt components, isolated API fixtures; no server or credentials.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tools = resolve(process.env.RECEIPT_QA_TOOLS ?? '.local/baba-receipt-custom-02/browser-tools/node_modules');
const output = resolve('.local/baba-receipt-custom-02/browser');

test('CUSTOM-02: KO/VI edit/create at 360/1280, explicit history, totals and duplicates', {
  skip: !existsSync(tools + '/playwright'), timeout: 120000,
}, async () => {
  const { build } = require(tools + '/esbuild');
  const { chromium } = require(tools + '/playwright');
  mkdirSync(output, { recursive: true });
  const entry = `import React from 'react'; import {createRoot} from 'react-dom/client';
    import {ReceiptEditPanel,ManualReceiptCreateModal} from './app/(protected)/admin/sales/receipts/page';
    import {salesText,commonText} from './lib/text';
    const root=createRoot(document.getElementById('root'));
    const receipt={id:1,refId:'r1',paymentStatus:3,isCanceled:false,finalAmount:108000,totalAmount:100000,vatAmount:8000,
      calculatedFinalAmount:108000,finalAmountOverride:null,receiveAmount:108000,revision:0};
    const line={id:10,refDetailId:'line',itemName:'Fixture Beer',quantity:1,unitPrice:100000,amount:100000,
      finalAmount:100000,discountAmount:0,taxRate:8,isOption:false,refDetailType:1};
    window.mount=(mode,lang)=>{window.language=lang;window.saved=null;const key=mode+lang;
      const common={...salesText[lang].common,...commonText[lang],other:commonText[lang].etc};
      const text={...common,...salesText[lang].receipts};const editText={...common,...salesText[lang].receiptsEdit};
      window.labels={...text,...editText};
      root.render(mode==='create'?<ManualReceiptCreateModal key={key} businessDate='2026-12-02' text={text} editText={editText}
        isSaving={false} saveError='' onClose={()=>{}} onSubmit={value=>window.saved=value}/>:
        <ReceiptEditPanel key={key} text={editText} receipt={receipt} lines={[line]} payments={[]} taxSavingAmount={0}
          amountDifferenceAmount={0} initialEditing={true} isSaving={false} errorMessage='' isPosChecking={false}
          posCheckError='' hasOptionLines={false} onSave={value=>window.saved=value} onRequestEdit={async()=>null}
          onResolvePendingPayment={()=>{}}/>);};window.mount('edit','ko');`;
  const stubs = {
    '@/lib/language-context': 'export const useLanguage=()=>({lang:window.language});',
    '@/lib/supabase/auth': "export const getUser=()=>({role:'owner',username:'fixture'});",
    '@/lib/sales/client-auth': 'export const fetchSalesApi=(...args)=>fetch(...args);',
    'next/navigation': "export const usePathname=()=>'/';export const useRouter=()=>({});export const useSearchParams=()=>new URLSearchParams();",
    '@/components/Container': 'export default function C({children}){return children}',
    '@/components/SubNav': 'export default function N(){return null}',
  };
  const bundle = await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true,
    write: false, format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [{ name: 'fixture', setup(b) {
      b.onResolve({ filter: /.*/ }, args => Object.hasOwn(stubs, args.path) ? { path: args.path, namespace: 'fixture' } : undefined);
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path], loader: 'tsx' }));
      b.onLoad({ filter: /sales[\\/]receipts[\\/]page\.tsx$/ }, args => ({
        contents: readFileSync(args.path, 'utf8') + '\nexport {ReceiptEditPanel,ManualReceiptCreateModal};',
        loader: 'tsx', resolveDir: resolve('app/(protected)/admin/sales/receipts'),
      }));
    } }],
  });
  const browser = await chromium.launch({ headless: true,
    executablePath: process.env.QA_BROWSER_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  const results = [];
  try {
    for (const width of [360, 1280]) for (const lang of ['ko', 'vi']) for (const mode of ['edit', 'create']) {
      const context = await browser.newContext({ viewport: { width, height: 1000 } });
      const page = await context.newPage();
      const errors = [], requests = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script src="/bundle.js"></script>' });
        if (url.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
        if (url.pathname.endsWith('/custom-items')) {
          requests.push(url.searchParams.get('q'));
          if (url.searchParams.get('q') === 'failure') return route.fulfill({ status: 500, json: { ok: false } });
          return route.fulfill({ json: { ok: true, items: [
            { itemName: 'Fixture Beer', unitPrice: 100000, taxRate: 8, salesCategory: null },
            { itemName: 'Known Food', unitPrice: 25000, taxRate: 5, salesCategory: 'food' },
            { itemName: 'Unknown Tax', unitPrice: 10000, taxRate: null, salesCategory: null },
          ] } });
        }
        if (url.pathname === '/api/pos/products' && url.searchParams.get('query') === 'catalogfailure') return route.fulfill({ status: 500, json: { ok: false } });
        if (url.pathname === '/api/pos/products') return route.fulfill({ json: { ok: true,
          products: [{ id: 1, itemName: 'Fixture Beer', unitPrice: 100000, taxRate: 8, optionGroups: [] }] } });
        return route.abort();
      });
      try {
        await page.goto('http://localhost/');
        await page.evaluate(({ mode, lang }) => window.mount(mode, lang), { mode, lang });
        await page.waitForFunction(({ lang }) => window.language === lang, { lang });
        const labels = await page.evaluate(() => window.labels);
        const vi = lang === 'vi';
        const direct = page.getByRole('button', { name: vi ? 'Nhập trực tiếp' : '직접 입력', exact: true });
        await direct.click();
        const fieldset = page.locator('fieldset');
        const add = fieldset.getByRole('button', { name: vi ? 'Thêm' : '추가', exact: true });
        const name = fieldset.getByLabel(vi ? 'Tên mặt hàng' : '품목명', { exact: true });
        const price = fieldset.getByLabel(vi ? 'Đơn giá (VND)' : '단가 (VND)', { exact: true });
        const quantity = fieldset.getByLabel(vi ? 'Số lượng' : '수량', { exact: true });
        const category = fieldset.getByLabel(vi ? 'Phân loại' : '매출 분류', { exact: true });
        const rate = fieldset.getByLabel('VAT', { exact: true });
        const total = fieldset.locator('output');
        assert.equal(await add.isDisabled(), true);
        await fieldset.getByRole('button', { name: /Known Food/ }).click();
        assert.equal(await category.inputValue(), 'food');
        assert.equal(await rate.inputValue(), '5');
        await fieldset.getByRole('button', { name: /Unknown Tax/ }).click();
        assert.equal(await rate.inputValue(), '');
        assert.equal(await category.inputValue(), '');
        assert.equal(await add.isDisabled(), true);
        await fieldset.getByRole('button', { name: /Fixture Beer/ }).click();
        assert.equal(await category.inputValue(), '', 'unknown history category requires explicit selection');
        assert.equal(await add.isDisabled(), true);
        await category.selectOption('beverage');
        await price.fill('000100000');
        assert.equal(await price.inputValue(), '100,000');
        await quantity.fill('1.5'); assert.equal(await add.isDisabled(), true);
        await quantity.fill('0'); assert.equal(await add.isDisabled(), true);
        await quantity.fill('2');
        await price.fill('1000000000000'); assert.equal(await add.isDisabled(), true);
        await price.fill('500000000000'); assert.equal(await add.isDisabled(), true, 'line total with VAT exceeds VND limit');
        await price.fill('100000');
        assert.match(await total.innerText(), /216[.,]000.*16[.,]000/);
        await rate.selectOption('0'); assert.match(await total.innerText(), /200[.,]000.*0/);
        await rate.selectOption('8');
        if (mode === 'edit') {
          await page.getByRole('button', { name: labels.vatExclude, exact: true }).click();
          assert.match(await total.innerText(), /200[.,]000.*0/);
          await page.getByRole('button', { name: labels.vatApply, exact: true }).click();
        } else {
          await page.getByText(labels.manualReceiptVatDisabled, { exact: true }).click();
          assert.match(await total.innerText(), /200[.,]000.*0/);
          await page.getByText(labels.manualReceiptVatEnabled, { exact: true }).click();
        }
        await name.fill('  Fixture   Beer  ');
        await page.getByText(vi ? /Có sản phẩm cùng tên/ : /같은 이름의 등록 상품/).waitFor();
        if (mode === 'edit') await page.getByText(vi ? /Đã có dòng cùng tên/ : /같은 이름의 행이/).waitFor();
        await add.click();
        // Repeated normalized names warn and remain separate rows.
        await name.fill('fixture beer'); await price.fill('50000'); await quantity.fill('1');
        await rate.selectOption('10'); await category.selectOption('food');
        await page.getByText(vi ? /Đã có dòng cùng tên/ : /같은 이름의 행이/).waitFor();
        await page.screenshot({ path: `${output}/${width}-${lang}-${mode}-input.png`, fullPage: true });
        await add.click();
        const submit = page.getByRole('button', { name: mode === 'edit' ? labels.save : labels.manualReceiptModalTitle, exact: true });
        await submit.click();
        const saved = await page.evaluate(() => window.saved);
        assert.ok(saved);
        const custom = saved.lines.filter(line => line.custom);
        assert.equal(custom.length, 2);
        assert.deepEqual(custom.map(line => [line.productId, line.quantity, line.unitPrice, line.taxRate, line.salesCategory, line.isOption, line.parentClientId]),
          [[null, 2, 100000, 8, 'beverage', false, null], [null, 1, 50000, 10, 'food', false, null]]);
        assert.equal(new Set(custom.map(line => line.clientId)).size, 2);
        assert.equal(custom[0].mode, 'create');
        assert.equal(custom[0].itemName, 'Fixture   Beer');
        assert.equal(custom[1].itemName, 'fixture beer');
        assert.equal(custom[0].refDetailType, 3);
        assert.equal(custom[0].inventoryItemType, 9);
        assert.equal(saved.lines.length, mode === 'edit' ? 3 : 2);
        await name.fill('Limit row'); await price.fill('999999999999'); await quantity.fill('1');
        await rate.selectOption('0'); await category.selectOption('food'); await add.click();
        assert.equal(await submit.isDisabled(), true, 'receipt aggregate exceeds VND limit');
        // Product UI is still usable after switching modes.
        await page.getByRole('button', { name: vi ? 'Sản phẩm' : '상품 선택', exact: true }).click();
        await page.getByPlaceholder(labels.searchProductPlaceholder).fill('Beer');
        await page.getByRole('button', { name: /Fixture Beer/ }).first().click();
        await direct.click();
        await name.fill('catalogfailure');
        await fieldset.getByRole('button', { name: /Known Food/ }).waitFor();
        assert.equal(await page.getByText(vi ? /Không tải được lịch sử/ : /이력을 불러오지 못했습니다/).count(), 0, 'catalog failure does not mark history failed');
        await name.fill('failure');
        await page.getByText(vi ? /Không tải được lịch sử/ : /이력을 불러오지 못했습니다/).waitFor();
        await price.fill('1000'); await quantity.fill('1'); await rate.selectOption('8'); await category.selectOption('food');
        assert.equal(await add.isDisabled(), false, 'history failure does not block manual entry');
        assert.ok(requests.includes('failure'));
        assert.deepEqual(errors, []);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no horizontal overflow');
        const file = `${width}-${lang}-${mode}.png`;
        await page.screenshot({ path: output + '/' + file, fullPage: true });
        results.push({ width, lang, mode, passed: true, screenshot: file });
      } finally { await context.close(); }
    }
  } finally { await browser.close(); writeFileSync(output + '/results.json', JSON.stringify(results, null, 2)); }
});
