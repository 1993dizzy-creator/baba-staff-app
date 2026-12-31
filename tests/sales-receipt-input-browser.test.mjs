// Isolated browser test of the actual receipt edit/create components. All API
// traffic is fixture-only, without a dev server or production credentials.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,existsSync,mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {createRequire} from 'node:module';
import {resolveManualReceiptTime} from '../lib/sales/custom-receipt-line.ts';
const tools=resolve(process.env.RECEIPT_QA_TOOLS ?? '.local/baba-pos-vat-01/browser-tools/node_modules');
const require=createRequire(import.meta.url);
const output=resolve(process.env.RECEIPT_QA_OUT ?? '.local/baba-pos-vat-01/browser');
test('receipt editing and creation: quantity guards and grouped money on desktop/mobile', {skip:!existsSync(tools+'/playwright'),timeout:120000},async()=>{
 const {build}=require(tools+'/esbuild');const {chromium}=require(tools+'/playwright');mkdirSync(output,{recursive:true});
 const entry=`import React from 'react'; import {createRoot} from 'react-dom/client';
 import {ReceiptEditPanel,ManualReceiptCreateModal,PendingPaymentStatusForm} from './app/(protected)/admin/sales/receipts/page';
 const root=createRoot(document.getElementById('root'));const text=new Proxy({},{get:(_,k)=>String(k)});
 const receipt={id:1,refId:'r1',refDate:'2026-12-01T13:00:00Z',paymentStatus:3,isCanceled:false,finalAmount:108000,totalAmount:100000,vatAmount:8000,
  calculatedFinalAmount:108000,finalAmountOverride:null,receiveAmount:108000,revision:0,noteRevision:0};
 const line={id:10,refDetailId:'line',itemName:'Fixture Beer',quantity:1,unitPrice:100000,amount:100000,finalAmount:100000,discountAmount:0,taxRate:8,isOption:false,refDetailType:1};
 window.mount=(mode)=>{window.saved=null;root.render(mode==='manual'?<ManualReceiptCreateModal key={mode} businessDate='2026-12-01' text={text} editText={text} isSaving={false} saveError='' onClose={()=>{}} onSubmit={v=>window.saved=v}/>:
 mode==='pending'?<PendingPaymentStatusForm key={mode} text={text} receipt={receipt} isSaving={false} onClose={()=>{}} onSubmit={v=>window.saved=v}/>:
 <ReceiptEditPanel key={mode} text={text} receipt={receipt} lines={[line]} payments={[{paymentName:'Tiền mặt',amount:108000}]} taxSavingAmount={0} amountDifferenceAmount={0} initialEditing={true}
 isSaving={false} errorMessage='' isPosChecking={false} posCheckError='' hasOptionLines={false} onSave={v=>window.saved=v} onRequestEdit={async()=>null} onResolvePendingPayment={()=>{}}/>)};window.mount('edit');`;
 const stubs={
  '@/lib/language-context':"export const useLanguage=()=>({lang:'ko'});",
  '@/lib/supabase/auth':"export const getUser=()=>({role:'owner',username:'fixture'});",
  '@/lib/sales/client-auth':"export const fetchSalesApi=(...args)=>fetch(...args);",
  'next/navigation':"export const usePathname=()=>'/';export const useRouter=()=>({});export const useSearchParams=()=>new URLSearchParams();",
  '@/components/Container':"export default function C({children}){return children}",
  '@/components/SubNav':"export default function N(){return null}",
  '@/components/LoadingState':"export default function LoadingState(){return null}",
 };
 const bundled=await build({stdin:{contents:entry,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,format:'iife',jsx:'automatic',define:{'process.env.NODE_ENV':'"test"'},plugins:[{name:'fixture',setup(b){
  b.onResolve({filter:/.*/},args=>Object.hasOwn(stubs,args.path)?{path:args.path,namespace:'fixture'}:undefined);
  b.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:stubs[args.path],loader:'tsx'}));
  b.onLoad({filter:/sales[\\/]receipts[\\/]page\.tsx$/},args=>({contents:readFileSync(args.path,'utf8')+'\nexport {ReceiptEditPanel,ManualReceiptCreateModal,PendingPaymentStatusForm};',loader:'tsx',resolveDir:resolve('app/(protected)/admin/sales/receipts')}));
 }}]});
 const browser=await chromium.launch({headless:true,executablePath:process.env.QA_BROWSER_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe'});
 try{for(const width of [1280,360]){
  const context=await browser.newContext({viewport:{width,height:1000}});const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>{
   const url=new URL(route.request().url());
   if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<div id="root"></div><script src="/bundle.js"></script>'});
   if(url.pathname==='/bundle.js')return route.fulfill({contentType:'text/javascript',body:bundled.outputFiles[0].text});
   if(url.pathname==='/api/admin/sales/receipts' && url.searchParams.get('view')==='vat-preview'){
    const refDate=resolveManualReceiptTime(url.searchParams.get('saleTime'),url.searchParams.get('businessDate'),3);
    return route.fulfill({json:{ok:Boolean(refDate),refDate,rates:{1:8}}});
   }
   if(url.pathname==='/api/pos/products')return route.fulfill({json:{ok:true,products:[{id:1,itemName:'Fixture Beer',unitPrice:100000,taxRate:8,optionGroups:[]}]}});
   return route.abort();
  });
  await page.goto('http://localhost/');const save=page.getByRole('button',{name:'save',exact:true});await save.waitFor();
  const qty=page.locator('input[type=number]').first();assert.equal(await qty.getAttribute('min'),'1');assert.equal(await qty.getAttribute('step'),'1');
  await qty.fill('1.5');assert.equal(await save.isDisabled(),true);await qty.fill('2');assert.equal(await save.isDisabled(),true); // cash is now insufficient
  const cash=page.getByLabel('receivedAmount',{exact:true});await cash.fill('000250000');assert.equal(await cash.inputValue(),'250,000');assert.equal(await cash.getAttribute('inputmode'),'numeric');
  const final=page.getByLabel('finalPaymentAmount',{exact:true});await final.fill('000210000');assert.equal(await final.inputValue(),'210,000');
  await final.fill('');assert.equal(await final.inputValue(),'');assert.equal(await save.isDisabled(),true);
  await final.fill('1234567');await final.evaluate(el=>el.setSelectionRange(3,3));await final.press('9');assert.equal(await final.inputValue(),'12,934,567');
  await final.fill('1234');await final.evaluate(el=>el.setSelectionRange(2,2));await final.press('Backspace');assert.equal(await final.inputValue(),'234');
  await final.fill('12,345');assert.equal(await final.inputValue(),'12,345');await final.fill('-1');assert.equal(await final.inputValue(),'12,345');
  // A queued caret must never steal the next select-all/paste selection.
  for(let i=0;i<8;i++){await final.fill('12345');await final.fill('210000');assert.equal(await final.inputValue(),'210,000');}
  await final.fill('');await final.press('Control+A');await page.keyboard.insertText('000210,000');assert.equal(await final.inputValue(),'210,000');
  await final.fill('210000');assert.equal(await save.isDisabled(),false,JSON.stringify({inputs:await page.locator('input').evaluateAll(els=>els.map(e=>[e.value,e.type])),body:await page.locator('body').innerText(),errors}));await save.click();assert.equal((await page.evaluate(()=>window.saved)).finalAmountOverride,210000);
  await page.getByRole('button',{name:'restoreCalculatedAmount',exact:true}).click();assert.equal(await final.inputValue(),'216,000');
  await page.getByRole('button',{name:'other',exact:true}).click();await page.getByRole('button',{name:'vatExclude',exact:true}).click();await save.click();assert.equal((await page.evaluate(()=>window.saved)).taxOverrideMode,'exclude_all');
  await page.getByRole('button',{name:'분할결제',exact:true}).click();const split=page.locator('input[type=number]').last();await split.fill('100000');await save.click();assert.equal((await page.evaluate(()=>window.saved)).splitCashAmount,100000);
  await page.screenshot({path:output+'/'+width+'-edit.png',fullPage:true});
  await page.evaluate(()=>window.mount('manual'));await page.getByPlaceholder('searchProductPlaceholder').fill('Beer');await page.getByRole('button',{name:/Fixture Beer/}).click();
  const addQty=page.locator('input[type=number]');assert.equal(await addQty.inputValue(),'1');await addQty.fill('1.5');await page.getByRole('button',{name:'add',exact:true}).click();assert.equal(await page.getByText('manualReceiptQuantityRequired',{exact:true}).count(),1);
  await addQty.fill('1');await page.getByRole('button',{name:'add',exact:true}).click();
  await page.getByText('manualReceiptVatDisabled',{exact:true}).first().click();const manual=page.getByLabel('manualReceiptFinalAmountLabel',{exact:true});await manual.fill('00095000');assert.equal(await manual.inputValue(),'95,000');await page.getByRole('button',{name:'manualReceiptModalTitle',exact:true}).click();assert.equal((await page.evaluate(()=>window.saved)).manualFinalAmount,95000);
  await page.screenshot({path:output+'/'+width+'-manual.png',fullPage:true});
  await page.evaluate(()=>window.mount('pending'));await page.getByRole('button',{name:'cash',exact:true}).click();const received=page.getByLabel('receivedAmount',{exact:true});await received.fill('000120000');assert.equal(await received.inputValue(),'120,000');await received.fill('');assert.equal(await received.inputValue(),'');
  assert.deepEqual(errors,[]);await context.close();
 }}finally{await browser.close()}
});
