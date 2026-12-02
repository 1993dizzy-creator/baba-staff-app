// Actual monthly UI and projection; browser-only fixtures, no API or credentials.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tools = resolve(process.env.RECEIPT_QA_TOOLS ?? '.local/baba-receipt-custom-02/browser-tools/node_modules');
const output = resolve('.local/baba-receipt-custom-02/monthly-browser');

test('CUSTOM monthly: category keys isolate master/custom food/drink/unknown in KO/VI at 360', {
  skip: !existsSync(tools + '/playwright'), timeout: 60000,
}, async () => {
  mkdirSync(output, { recursive: true });
  const { build } = require(tools + '/esbuild');
  const { chromium } = require(tools + '/playwright');
  const entry = `import React from 'react';import {createRoot} from 'react-dom/client';
    import {MenuSalesList} from './app/(protected)/admin/sales/monthly/page';
    import {buildMenuSales} from './lib/sales/menu-sales';
    import {salesText,commonText} from './lib/text';
    const receipt={id:1,ref_no:'R1',business_date:'2026-12-02',ref_date:null,payment_status:3,is_canceled:false};
    function line(id,name,category){return {id,receipt_id:1,ref_detail_id:'l'+id,parent_ref_detail_id:null,
      business_date:receipt.business_date,payment_status:3,is_canceled:false,item_id:null,item_code:null,
      item_name:name,quantity:1,final_amount:id*10000,is_option:false,ref_detail_type:3,inventory_item_type:9,
      mapping_status:'unmapped',is_excluded:false,raw_json:category?{appCustomItem:{source:'app',salesCategory:category}}:{}};}
    const sales=buildMenuSales([receipt],[line(1,'Custom Food','food'),line(2,'Custom Beverage','beverage'),line(3,'Custom Unknown'),
      {...line(4,'Master Drink'),item_code:'MASTER',ref_detail_type:1,inventory_item_type:1}],
      [{source:'cukcuk',pos_item_id:null,item_id:null,item_code:'MASTER',category_name:'음식'}],
      [{category_name:'음식',group_type:'drink'}]);
    window.sales=sales;const root=createRoot(document.getElementById('root'));
    window.mount=(lang,group='all',legacy=false)=>{window.language=lang;
      const text={...commonText[lang],...salesText[lang].common,...salesText[lang].monthly};window.labels=text;
      const menuSales=legacy?{...sales,items:sales.items.map(item=>item.isCustom?item:{...item,categoryKey:undefined})}:sales;
      root.render(<MenuSalesList key={lang+group+legacy} text={text} menuSales={menuSales} sort='quantity' direction='desc' group={group}
        isLoading={false} hasError={false} canManageCategoryGroups={false} savingCategoryName='' showUnlinkedOptionDetails={false}
        onCategoryGroupUpdate={async()=>{}}/>);};window.mount('ko');`;
  const stubs = {
    '@/lib/language-context': 'export const useLanguage=()=>({lang:window.language});',
    '@/lib/supabase/auth': 'export const getUser=()=>null;',
    'next/navigation': "export const usePathname=()=>'/';export const useRouter=()=>({});export const useSearchParams=()=>new URLSearchParams();",
    '@/components/Container': 'export default function C({children}){return children}',
    '@/components/SubNav': 'export default function N(){return null}',
  };
  const bundle = await build({ stdin: { contents: entry, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true,
    write: false, format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [{ name: 'fixture', setup(b) {
      b.onResolve({ filter: /.*/ }, args => Object.hasOwn(stubs, args.path) ? { path: args.path, namespace: 'fixture' } : undefined);
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path], loader: 'tsx' }));
      b.onLoad({ filter: /sales[\\/]monthly[\\/]page\.tsx$/ }, args => ({
        contents: readFileSync(args.path, 'utf8') + '\nexport {MenuSalesList};', loader: 'tsx',
        resolveDir: resolve('app/(protected)/admin/sales/monthly'),
      }));
    } }],
  });
  const browser = await chromium.launch({ headless: true,
    executablePath: process.env.QA_BROWSER_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  const results = [];
  try {
    for (const lang of ['ko', 'vi']) {
      const context = await browser.newContext({ viewport: { width: 360, height: 1000 } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script src="/bundle.js"></script>' });
        if (path === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
        return route.abort();
      });
      try {
        await page.goto('http://localhost/');
        await page.evaluate(lang => window.mount(lang), lang);
        await page.getByText('Master Drink', { exact: true }).waitFor();
        const labels = await page.evaluate(() => window.labels);
        const projected = await page.evaluate(() => window.sales.items.map(item => [item.itemName, item.categoryKey, item.groupType]));
        assert.deepEqual(projected, [['Custom Food', 'custom-category:food', 'food'], ['Custom Beverage', 'custom-category:drink', 'drink'],
          ['Custom Unknown', '__uncategorized__', 'uncategorized'], ['Master Drink', 'category:음식', 'drink']]);
        const names = ['Custom Food', 'Custom Beverage', 'Custom Unknown', 'Master Drink'];
        async function shown(expected) {
          for (const name of names) assert.equal(await page.getByText(name, { exact: true }).count(), expected.includes(name) ? 1 : 0, `${lang}: visible ${name}`);
        }
        await shown(names);
        // Categories sort by amount: master first, custom food last. KO labels collide.
        const foodTabs = page.getByRole('button', { name: `${labels.food} · 1`, exact: true });
        await foodTabs.last().click(); await shown(['Custom Food']);
        await page.getByRole('button', { name: `${labels.drink} · 1`, exact: true }).click(); await shown(['Custom Beverage']);
        await page.getByRole('button', { name: `${labels.uncategorized} · 1`, exact: true }).click(); await shown(['Custom Unknown']);
        await page.getByRole('button', { name: '음식 · 1', exact: true }).first().click(); await shown(['Master Drink']);
        await page.getByRole('button', { name: `${labels.all} · 4`, exact: true }).click(); await shown(names);
        // Chart buttons use the same translated category labels and filter keys.
        const chart = label => page.getByRole('button').filter({ has: page.locator('span').filter({ hasText: new RegExp(`^${label}$`) }) });
        await chart(labels.food).last().click(); await shown(['Custom Food']);
        await chart(labels.drink).click(); await shown(['Custom Beverage']);
        await page.screenshot({ path: `${output}/360-${lang}-custom-drink.png`, fullPage: true });
        await page.evaluate(lang => window.mount(lang, 'drink'), lang);
        await page.getByText('Master Drink', { exact: true }).waitFor(); await shown(['Custom Beverage', 'Master Drink']);
        await page.getByRole('button', { name: '음식 · 1', exact: true }).click(); await shown(['Master Drink']);
        // Old responses without categoryKey still filter named master categories.
        await page.evaluate(lang => window.mount(lang, 'all', true), lang);
        await page.getByText('Custom Food', { exact: true }).waitFor();
        await page.getByRole('button', { name: '음식 · 1', exact: true }).first().click(); await shown(['Master Drink']);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.deepEqual(errors, []);
        results.push({ lang, width: 360, passed: true });
      } finally { await context.close(); }
    }
  } finally { await browser.close(); writeFileSync(`${output}/results.json`, JSON.stringify(results, null, 2)); }
});
