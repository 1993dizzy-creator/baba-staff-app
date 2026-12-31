// Real receipt components, isolated API fixtures; no server or credentials.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { resolveManualReceiptTime } from '../lib/sales/custom-receipt-line.ts';

const require = createRequire(import.meta.url);
const tools = resolve(process.env.RECEIPT_QA_TOOLS ?? '.local/baba-receipt-custom-02/browser-tools/node_modules');
const output = resolve(process.env.RECEIPT_QA_OUT ?? '.local/baba-receipt-custom-ui-01');

test('CUSTOM-UI-01: KO/VI edit/create at 360/1280 with direct entry and history', {
  skip: !existsSync(tools + '/playwright'), timeout: 120000,
}, async () => {
  const { build } = require(tools + '/esbuild');
  const { chromium } = require(tools + '/playwright');
  mkdirSync(output, { recursive: true });
  const entry = `import React from 'react'; import {createRoot} from 'react-dom/client';
    import {ReceiptEditPanel,ManualReceiptCreateModal,ReceiptVatBreakdown} from './app/(protected)/admin/sales/receipts/page';
    import {salesText,commonText} from './lib/text';
    const root=createRoot(document.getElementById('root'));
    const receipt={id:1,refId:'r1',refDate:'2026-12-02T13:00:00Z',paymentStatus:3,isCanceled:false,finalAmount:108000,totalAmount:100000,vatAmount:8000,
      calculatedFinalAmount:108000,finalAmountOverride:null,receiveAmount:108000,revision:0,noteRevision:0};
    const line={id:10,refDetailId:'line',itemName:'Fixture Beer',quantity:1,unitPrice:100000,amount:100000,
      finalAmount:100000,discountAmount:0,taxRate:8,isOption:false,refDetailType:1};
    window.mount=(mode,lang,day='2026-12-02')=>{window.language=lang;window.saved=null;const key=mode+lang+day;
      const common={...salesText[lang].common,...commonText[lang],other:commonText[lang].etc};
      const text={...common,...salesText[lang].receipts};const editText={...common,...salesText[lang].receiptsEdit};
      window.labels={...text,...editText};
      if(mode==='vat'){
        root.render(<div key={key}><ReceiptVatBreakdown text={text} native
          summary={{basis:'adjusted',totalTaxAmount:10000,taxByRate:[{taxRate:10,taxAmount:10000,lineCount:1}]}}/>
          <ReceiptVatBreakdown text={text} native summary={{basis:'original',totalTaxAmount:8009,unallocatedTaxAmount:9,
            taxByRate:[{taxRate:8,taxAmount:8000,lineCount:1}]}}/></div>);
        return;
      }
      root.render(mode==='create'?<ManualReceiptCreateModal key={key} businessDate={day} text={text} editText={editText}
        isSaving={false} saveError='' onClose={()=>{}} onSubmit={value=>window.saved=value}/>:
        <ReceiptEditPanel key={key} text={editText} receipt={mode==='legacy'?{...receipt,taxOverrideMode:'exclude_all',vatAmount:0,finalAmount:100003}:receipt}
          lines={[mode==='legacy'?{...line,taxRate:null,receiptVatUnverified:true}:line]} payments={[]} taxSavingAmount={0}
          amountDifferenceAmount={0} initialEditing={true} isSaving={false} errorMessage='' isPosChecking={false}
          posCheckError='' hasOptionLines={false} onSave={value=>window.saved=value} onRequestEdit={async()=>null}
          onResolvePendingPayment={()=>{}}/>);};window.mount('edit','ko');`;
  const stubs = {
    '@/lib/language-context': 'export const useLanguage=()=>({lang:window.language});',
    '@/lib/supabase/auth': "export const getUser=()=>({role:'owner',username:'fixture'});",
    '@/lib/sales/client-auth': `export const fetchSalesApi=(url, options)=>{
      options?.signal?.addEventListener('abort',()=>{ (window.aborted ??= []).push(url); }, {once:true});
      return fetch(url, options);
    };`,
    'next/navigation': "export const usePathname=()=>'/';export const useRouter=()=>({});export const useSearchParams=()=>new URLSearchParams();",
    '@/components/Container': 'export default function C({children}){return children}',
    '@/components/SubNav': 'export default function N(){return null}',
    '@/components/LoadingState': 'export default function LoadingState(){return null}',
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
      let releaseSlow;
      const slow = new Promise(resolve => { releaseSlow = resolve; });
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script src="/bundle.js"></script>' });
        if (url.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
        if (url.pathname === '/api/admin/sales/receipts' && url.searchParams.get('view') === 'vat-preview') {
          const refDate = resolveManualReceiptTime(url.searchParams.get('saleTime'), url.searchParams.get('businessDate'), 3);
          return route.fulfill({ json: { ok: Boolean(refDate), refDate, rates: { 1: 8 } } });
        }
        if (url.pathname.endsWith('/custom-items')) {
          const q = url.searchParams.get('q');
          requests.push(['history', q]);
          if (q === 'failure') return route.fulfill({ status: 500, json: { ok: false } });
          if (q === 'slow') {
            await slow;
            await route.fulfill({ json: { ok: true, items: [
              { itemName: 'Slow result', unitPrice: 1, salesCategory: null },
            ] } }).catch(() => {}); // The browser may already have aborted the route.
            return;
          }
          const historyQuery = q === 'fixture' ? 'fixture beer' : q;
          const items = {
            'fixture beer': [
              { itemName: 'Fixture Beer', unitPrice: 100000, taxRate: 5, salesCategory: 'beverage' },
              { itemName: 'Fixture Beer Special', unitPrice: 25000, taxRate: 0, salesCategory: 'food' },
              { itemName: 'Fixture Beer Large', unitPrice: 50000, taxRate: 10, salesCategory: 'food' },
              { itemName: 'Fixture Beer ' + 'LongUnbrokenName'.repeat(9), unitPrice: 20000, taxRate: 10, salesCategory: 'food' },
              { itemName: 'Fixture Beer Zero', unitPrice: 0, taxRate: 5, salesCategory: 'beverage' },
            ],
            'unknown tax': [{ itemName: 'Unknown Tax', unitPrice: 0, taxRate: 10, salesCategory: null }],
            catalogfailure: [{ itemName: 'Catalogfailure history', unitPrice: 1000, taxRate: 0, salesCategory: 'food' }],
          }[historyQuery] ?? [];
          return route.fulfill({ json: { ok: true, items } });
        }
        if (url.pathname === '/api/pos/products') {
          const query = url.searchParams.get('query');
          requests.push(['catalog', query]);
          if (query === 'catalogfailure') return route.fulfill({ status: 500, json: { ok: false } });
          const products = ['fixture beer', 'Beer'].includes(query)
            ? [{ id: 1, itemName: 'Fixture Beer', unitPrice: 100000, taxRate: 8, optionGroups: [] }]
            : [];
          return route.fulfill({ json: { ok: true, products } });
        }
        return route.abort();
      });
      try {
        await page.goto('http://localhost/');
        await page.evaluate(({ mode, lang }) => window.mount(mode, lang), { mode, lang });
        if (mode === 'edit') {
          await page.evaluate(lang => window.mount('legacy', lang), lang);
          const labels = await page.evaluate(() => ({save:window.labels.save, apply:window.labels.vatApply}));
          await page.locator('textarea').fill('legacy memo');
          await page.getByRole('button',{name:labels.save,exact:true}).click();
          assert.equal((await page.evaluate(()=>window.saved)).taxOverrideMode,'exclude_all');
          assert.equal((await page.evaluate(()=>window.saved)).noteOnly,true);
          await page.getByRole('button',{name:labels.apply,exact:true}).click();
          assert.equal(await page.getByRole('button',{name:labels.save,exact:true}).isDisabled(),true);
          await page.evaluate(lang => window.mount('vat',lang),lang);
          await page.locator('strong').filter({hasText:/^9[^0-9]*$/}).waitFor();
          const taxAmounts=await page.locator('strong').allTextContents();
          assert.deepEqual(taxAmounts.map(amount=>amount.replace(/[^0-9]/g,'')),['10000','10000','8009','8000','9']);
          await page.evaluate(lang => window.mount('edit',lang),lang);
          await page.locator('textarea').fill('historical memo');
          await page.getByRole('button', {name: await page.evaluate(() => window.labels.save), exact: true}).click();
          const memo = await page.evaluate(() => window.saved);
          assert.equal(memo.noteOnly, true);
          assert.equal(memo.note, 'historical memo');
          assert.equal(memo.expectedNoteRevision, 0);
        }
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
        const total = fieldset.locator('output');
        const history = fieldset.getByRole('group', { name: vi ? 'Lịch sử nhập' : '직접 입력 이력' });
        const catalogWarning = fieldset.getByText(vi ? /Có sản phẩm cùng tên/ : /같은 이름의 등록 상품/);
        const duplicateWarning = fieldset.getByText(vi ? /Đã có dòng cùng tên/ : /같은 이름의 행이/);
        const historyError = fieldset.getByText(vi ? /Không tải được lịch sử/ : /이력을 불러오지 못했습니다/);
        const requestCount = (kind, query) => requests.filter(entry => entry[0] === kind && entry[1] === query).length;
        const screenshot = async phase => {
          const file = [width, lang, mode, phase].join('-') + '.png';
          await page.screenshot({ path: resolve(output, file), fullPage: true });
          return file;
        };

        assert.equal(await fieldset.locator('input, select, button, output').count(), 1);
        const labelStyles = () => fieldset.locator('label > span').evaluateAll(elements => elements.map(el => {
          const style = getComputedStyle(el);
          return [style.fontSize, style.fontWeight, style.color];
        }));
        const modalLabelStyle = ['11px', '800', 'rgb(107, 114, 128)'];
        assert.deepEqual(await labelStyles(), [modalLabelStyle]);
        const screenshots = [await screenshot('direct-initial')];
        await name.fill('   ');
        assert.equal(await fieldset.locator('input, select, button, output').count(), 1);
        await name.fill('X');
        assert.deepEqual(await labelStyles(), Array(4).fill(modalLabelStyle));
        await category.selectOption('food');
        assert.equal(await price.inputValue(), '');
        assert.equal(await add.isDisabled(), true, 'blank is not a zero price');
        await price.fill('0');
        assert.equal(await price.inputValue(), '0');
        assert.equal(await add.isDisabled(), false, 'one-character name and explicit zero price are valid');
        assert.deepEqual(requests, [], 'opening, whitespace, and one-character entry never search');
        await add.click();
        assert.equal(await fieldset.locator('input, select, button, output').count(), 1);

        await name.fill('debounce');
        await page.waitForTimeout(90);
        await name.fill('slow');
        await page.waitForRequest(req => new URL(req.url()).searchParams.get('q') === 'slow');
        await name.fill(' FIXTURE   BEER ');
        await history.getByRole('button').first().waitFor();
        releaseSlow();
        await page.waitForFunction(() => window.aborted?.some(url => url.endsWith('q=slow')));
        assert.equal(requestCount('history', 'debounce'), 0);
        assert.equal(requestCount('catalog', 'debounce'), 0);
        assert.equal(await history.getByText('Slow result').count(), 0);
        assert.equal(await history.getByRole('button').count(), 5);
        const exactMatch = history.getByRole('button').first();
        assert.match(await exactMatch.innerText(), /^Fixture Beer\n100[.,]000/);
        assert.equal(await history.getByText(/VAT/).count(), 0);
        assert.equal(await exactMatch.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(31, 41, 55)');
        assert.deepEqual(await history.evaluate(el => [getComputedStyle(el).maxHeight, getComputedStyle(el).overflowY]), ['none', 'visible']);
        const longName = history.getByText(/LongUnbrokenName/);
        const nameLayout = await longName.evaluate(el => {
          const style = getComputedStyle(el);
          return { whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap, clipped: el.scrollWidth > el.clientWidth,
            wrapped: el.clientHeight > parseFloat(style.lineHeight) };
        });
        assert.deepEqual(nameLayout, { whiteSpace: 'normal', overflowWrap: 'anywhere', clipped: false, wrapped: width === 360 ? true : nameLayout.wrapped });
        screenshots.push(await screenshot('direct-results'));
        await exactMatch.click();
        assert.equal(await history.count(), 0);
        assert.equal(await name.inputValue(), 'Fixture Beer');
        assert.equal(await price.inputValue(), '100,000');
        assert.equal(await category.inputValue(), 'beverage');
        assert.match(await category.locator('option:checked').innerText(), /VAT 10%/);
        assert.equal(await fieldset.getByLabel('VAT', { exact: true }).count(), 0);
        await catalogWarning.waitFor();
        if (mode === 'edit') await duplicateWarning.waitFor();
        await quantity.fill('1.5');
        assert.equal(await add.isDisabled(), true);
        await quantity.fill('0');
        assert.equal(await add.isDisabled(), true);
        await quantity.fill('2');
        await price.fill('500000000000');
        assert.equal(await add.isDisabled(), true, 'line total with VAT exceeds VND limit');
        await price.fill('000100000');
        assert.equal(await price.inputValue(), '100,000');
        assert.match(await total.innerText(), /220[.,]000.*20[.,]000/);
        const vatOff = mode === 'edit'
          ? page.getByRole('button', { name: labels.vatExclude, exact: true })
          : page.getByText(labels.manualReceiptVatDisabled, { exact: true });
        const vatOn = mode === 'edit'
          ? page.getByRole('button', { name: labels.vatApply, exact: true })
          : page.getByText(labels.manualReceiptVatEnabled, { exact: true });
        await vatOff.click();
        assert.match(await total.innerText(), /200[.,]000.*VAT:\s*0/);
        await vatOn.click();
        assert.match(await total.innerText(), /220[.,]000.*20[.,]000/);
        await category.selectOption('food');
        assert.match(await category.locator('option:checked').innerText(), /VAT 8%/);
        assert.match(await total.innerText(), /216[.,]000.*16[.,]000/);
        await category.selectOption('beverage');
        assert.equal(requestCount('history', 'fixture beer'), 1, 'selecting the exact match never reopens or refetches history');
        assert.equal(requestCount('catalog', 'fixture beer'), 1, 'selecting the exact match keeps the existing catalog check');
        const positions = await Promise.all([price.boundingBox(), quantity.boundingBox()]);
        assert.equal(positions[0].y, positions[1].y, 'price and quantity share a row');
        assert.ok(positions[0].x < positions[1].x, 'detail fields stay in two columns');
        await add.click();

        await name.fill('fixture');
        await history.getByRole('button').first().click();
        await catalogWarning.waitFor();
        await duplicateWarning.waitFor();
        assert.equal(await history.count(), 0);
        assert.equal(requestCount('catalog', 'fixture beer'), 2, 'short-query selection checks the full name in the catalog');
        assert.equal(requestCount('history', 'fixture beer'), 1, 'short-query selection never requests history for the full name');
        screenshots.push(await screenshot('direct-selected'));
        await price.fill('50000');
        await category.selectOption('food');
        await add.click();

        await name.fill('unknown tax');
        await history.getByRole('button', { name: /Unknown Tax/ }).click();
        assert.equal(await price.inputValue(), '0', 'history can supply a zero unit price');
        assert.equal(await category.inputValue(), '', 'unclassified history requires category selection');
        assert.equal(await add.isDisabled(), true, 'historical VAT never supplies a category or rate');
        await category.selectOption('food');
        assert.equal(await add.isDisabled(), false);
        await name.fill('');

        const submit = page.getByRole('button', { name: mode === 'edit' ? labels.save : labels.manualReceiptModalTitle, exact: true });
        await vatOff.click();
        await submit.click();
        const saved = await page.evaluate(() => window.saved);
        assert.ok(saved);
        assert.equal(mode === 'edit' ? saved.taxOverrideMode : saved.vatEnabled, mode === 'edit' ? 'exclude_all' : false);
        const custom = saved.lines.filter(line => line.custom);
        assert.deepEqual(custom.map(line => [line.itemName, line.productId, line.quantity, line.unitPrice, line.taxRate, line.salesCategory]),
          [['X', null, 1, 0, 8, 'food'], ['Fixture Beer', null, 2, 100000, 10, 'beverage'], ['Fixture Beer', null, 1, 50000, 8, 'food']]);
        assert.ok(custom.every(line => line.mode === 'create' && line.refDetailType === 3 && line.inventoryItemType === 9 &&
          !line.isOption && line.parentClientId === null));
        assert.equal(new Set(custom.map(line => line.clientId)).size, 3);
        assert.equal(saved.lines.length, mode === 'edit' ? 4 : 3);
        await vatOn.click();
        await submit.click();
        const savedWithVat = await page.evaluate(() => window.saved);
        assert.equal(mode === 'edit' ? savedWithVat.taxOverrideMode : savedWithVat.vatEnabled, mode === 'edit' ? 'apply' : true);

        await name.fill('Limit row');
        await vatOff.click();
        await price.fill('999999999999');
        await category.selectOption('food');
        await add.click();
        assert.equal(await submit.isDisabled(), true, 'receipt aggregate exceeds VND limit');

        await page.getByRole('button', { name: vi ? 'Sản phẩm' : '상품 선택', exact: true }).click();
        await page.getByPlaceholder(labels.searchProductPlaceholder).fill('Beer');
        const productButton = page.getByRole('button', { name: /Fixture Beer/ }).first();
        await productButton.waitFor();
        screenshots.push(await screenshot('product-results'));
        await productButton.click();

        await direct.click();
        await name.fill('catalogfailure');
        await history.getByRole('button', { name: /Catalogfailure history/ }).waitFor();
        assert.equal(await historyError.count(), 0, 'catalog failure does not mark history failed');
        await name.fill('failure');
        await historyError.waitFor();
        await price.fill('1000');
        await category.selectOption('food');
        assert.equal(await add.isDisabled(), false, 'history failure does not block manual entry');
        assert.ok(requests.every(([, query]) => query?.trim().length >= 2));
        if (mode === 'create') {
          await page.evaluate(lang => window.mount('create', lang, '2026-12-31'), lang);
          const saleTime = page.locator('input[type=time]');
          await saleTime.fill('23:59');
          await direct.click();
          await name.fill('Midnight dish');
          await price.fill('10000');
          await category.selectOption('food');
          await category.locator('option:checked').filter({ hasText: 'VAT 8%' }).waitFor({ state: 'attached' });
          await add.click();
          const midnightPreview = page.waitForResponse(res => new URL(res.url()).searchParams.get('saleTime') === '00:00');
          await saleTime.fill('00:00');
          await midnightPreview;
          await submit.click();
          const midnight = await page.evaluate(() => window.saved);
          assert.equal(midnight.businessDate, '2026-12-31');
          assert.equal(midnight.saleTime, '00:00');
          assert.equal(midnight.lines[0].expectedTaxRate, 10);
          assert.equal(midnight.cashReceivedAmount, 11000);
        }
        assert.deepEqual(errors, []);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no horizontal overflow');
        results.push({ width, lang, mode, passed: true, screenshots });
      } finally { releaseSlow(); await context.close(); }
    }
  } finally { await browser.close(); writeFileSync(output + '/results.json', JSON.stringify(results, null, 2)); }
});
