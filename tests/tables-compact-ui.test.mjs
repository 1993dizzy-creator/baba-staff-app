import test from 'node:test';
import assert from 'node:assert/strict';
import { bannerModules, bannerScope } from './helpers/work-banner-render.mjs';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as React from 'react';
import * as jsx from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import { tablesText } from '../lib/text/tables.ts';
import { tablesHomeText } from '../lib/text/tables-home.ts';
import * as tableHome from '../lib/sales/table-home-display.ts';
import * as detailDisplay from '../lib/sales/table-detail-display.ts';
import * as menuDisplay from '../lib/sales/table-menu-display.ts';
import * as refreshDisplay from '../lib/sales/table-detail-refresh.ts';
import * as cleaningFeedback from '../lib/sales/table-cleaning-feedback.ts';
import {projectTableDetail} from '../lib/sales/table-detail.ts';
import { babaTableCatalog } from '../lib/sales/baba-table-catalog.ts';
import { overview, order } from './helpers/table-overview-fixture.mjs';
import {beforeOpeningScene} from './helpers/tables-before-opening-fixture.mjs';
import {createFallbackBusinessTimeSnapshot} from '../lib/store-settings/business-time-adapter-core.ts';

function render(data, lang, { failed=false, loading=false, selected=null, detail=null, detailFailed=false, failure, held=null, sourceScope=bannerScope }={}) {
  // These static presentation scenarios start from a coherent list/detail tile pair.
  // Cross-response mismatches and races are tested in tables-detail-refresh/production-fixes.
  if(detail)data={...data,tables:data.tables.map(tile=>tile.id===detail.table.id?detail.table:tile)};
  let hook=0;
  // The provider owns overview and refresh state; the page owns selection and detail.
  // failed=true: a failure long past the 10-minute validity (every table unknown, as before the hold).
  // held={elapsedMs}: a refresh failure that long after the last good overview arrived.
  const refreshFailure=held?{at:held.elapsedMs,incoming:held.incoming??null}:failed?{at:Number.MAX_SAFE_INTEGER,incoming:null}:null;
  const fresh = data && sourceScope === bannerScope ? {overview:data,receivedAt:0} : null;
  const hold = refreshFailure && sourceScope === bannerScope
    ? refreshDisplay.heldTableOverview(fresh, refreshFailure.at, refreshFailure.incoming) : null;
  const states=[selected?{...selected,scope:sourceScope}:null,detail||detailFailed?{key:refreshDisplay.tableDetailEvidenceKey(data,selected.id),detail,failed:detailFailed,failure}:null,
    null,0,bannerScope], mod={exports:{}};
  const deps={
    ...bannerModules,
    react:{...React,useState:()=>[states[hook++],()=>{}],useEffect(){},useCallback:fn=>fn,useRef:()=>({current:null})},
    'react/jsx-runtime':jsx,'next/navigation':{useRouter:()=>({replace(){}})},
    'next/link':{__esModule:true,default:({prefetch,...props})=>jsx.jsx('a',props)},
    '@/lib/language-context':{useLanguage:()=>({lang})}, '@/lib/text/tables':{tablesText},
    '@/lib/text/tables-home':{tablesHomeText}, '@/lib/sales/table-home-display':tableHome,
    './TablesReadProvider':{useTablesReadContext:()=>({scope:bannerScope,data:hold ? hold.overview : fresh?.overview,
      failed:!!hold,loading,delayed:hold?.delayed,readReservations(){},reservationRead:null})},
    '@/lib/sales/table-detail-display':detailDisplay,
    '@/lib/sales/table-menu-display':menuDisplay,
    '@/lib/sales/table-detail-refresh':refreshDisplay,
    '@/lib/sales/table-cleaning-feedback':cleaningFeedback,
    './tables.module.css':{__esModule:true,default:new Proxy({},{get:(_,key)=>key})},
  };
  const code=ts.transpileModule(readFileSync('app/(protected)/tables/page.tsx','utf8'),{compilerOptions:{
    module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,
  }}).outputText;
  new Function('require','module','exports',code)(name=>{assert.ok(name in deps,name);return deps[name];},mod,mod.exports);
  return renderToStaticMarkup(jsx.jsx(mod.exports.default,{}));
}

test('a retained overview and selection from a different account or role are hidden', () => {
  const data = overview();
  const html = render(data, 'ko', { sourceScope: 'previous-account-or-role', selected: { kind: 'table', id: data.tables[0].id } });
  assert.ok(!html.includes('class="tile'));
  assert.ok(!html.includes('data-work-banner='));
});

for(const lang of ['ko','vi']){
 test(`${lang}: occupied history 0/1/2/3 and paid 1/2/3 never duplicate a receipt and history follows merge evidence`,()=>{
  const data=overview({catalog:babaTableCatalog(),orders:[]}),base=data.tables.find(t=>t.name==='BAR4'),t=tablesText[lang];
  const receipt=id=>({id,number:String(id),businessDate:data.businessDate,referenceAt:data.snapshotAt,amount:100000,
   canceled:false,validPaid:true,uncertain:false,reissued:false,link:'direct',lines:[]});
  for(const state of ['occupied','paid'])for(const count of [0,1,2,3]){
   const rows=Array.from({length:count},(_,i)=>receipt(100+i)),d={table:{...base,state},businessDate:data.businessDate,snapshotAt:data.snapshotAt,snapshotStatus:'ok',latest:rows[0]??null,
    current:rows.length?[...rows,rows[0]]:[],merges:[{receiptId:8885,tables:['BAR4'],receiptTable:'BAR4',verified:true}],cleaning:{enabled:false,reason:'merge_review'}};
   const html=render(data,lang,{selected:{kind:'table',id:base.id},detail:d}),foldCount=state==='occupied'?count:Math.max(count-1,0);
   assert.equal((html.match(/class="receiptTotal"/g)??[]).length,count);
   assert.equal(html.includes('class="detailSection paymentHistory"'),foldCount>0);
   if(foldCount){assert.ok(html.includes(`${t.paymentHistory} · ${data.businessDate} (${foldCount})`));assert.ok(html.indexOf(`🔗 ${t.mergedPayment}`)<html.indexOf(`${t.paymentHistory} ·`));}
   if(state==='occupied'){assert.ok(!html.includes(t.pastPayment));assert.ok(!html.includes(`🧾 ${t.latestPayment}`));}
   if(state==='paid'&&count)assert.ok(html.includes(`🧾 ${t.latestPayment}`));
   for(const r of rows)assert.equal(html.split(`${t.receiptNumber} #${r.number}</strong>`).length-1,1);
  }
 });
 test(`${lang}: paid tile uses receipt time and detail uses fixed original-order duration, keeping collection clock separate`,()=>{
  const source=order('paid-65','BAR5',{status:4,orderDate:'2026-11-13T11:55:00Z'}),catalog=babaTableCatalog();
  const r={id:900,order_id:'paid-65',ref_no:'900',business_date:'2026-11-13',table_name:'BAR5',ref_date:'2026-11-13T13:00:00Z',
   final_amount:100000,payment_status:3,is_canceled:false,status_changed_at:null};
  const data=overview({catalog,orders:[source],receipts:[{receiptId:r.id,orderId:r.order_id,businessDate:r.business_date,
   tableName:r.table_name,paidAt:r.ref_date,paymentStatus:3,isCanceled:false}]}),tile=data.tables.find(t=>t.name==='BAR5');
  const d=projectTableDetail({table:tile,catalog:catalog.tables,overview:data,orders:[source],receipts:[r],now:new Date(data.serverNow),historyFrom:data.businessDate});
  const html=render(data,lang,{selected:{kind:'table',id:tile.id},detail:d}),t=tablesText[lang];
  const button=html.match(/<button class="tile paid selected".*?<\/button>/s)[0];assert.ok(button.includes('class="tileStart tilePaidTime"'));
  assert.ok(button.includes('</span> 20:00</time>'));assert.ok(!button.includes('20:30'));
  const header=html.match(/<header class="header sheetHeader">.*?<\/header>/s)[0];
  assert.ok(header.includes(`${t.detailStates.paid} · 65${t.minuteShort}`));assert.ok(header.includes(t.paidOrderElapsedHint));
  assert.ok(header.includes('data-state="paid"'));assert.ok(header.includes('20:30'));assert.ok(!header.includes('20:00'));
  for(const changed of [{...d,paidUsage:null},{...d,snapshotAt:'2026-11-13T13:31:00Z'}, {...d,table:{...tile,state:'idle'}}]){
   const hidden=render(data,lang,{selected:{kind:'table',id:tile.id},detail:changed}).match(/<header class="header sheetHeader">.*?<\/header>/s)[0];assert.ok(!hidden.includes(`65${t.minuteShort}`));
  }
 });
 test(`${lang}: first loading is a status card without fictitious zero-table sections; background refresh keeps tiles`,()=>{
  const t=tablesText[lang],first=render(null,lang,{loading:true});
  assert.ok(first.includes('<div role="status" class="loadingCard">'));
  assert.ok(first.includes('class="spinner" aria-hidden="true"'));assert.ok(first.includes(t.loading));
  assert.ok(!first.includes('class="area"'));assert.ok(!first.includes(t.noArea));
  const refresh=render(overview({catalog:babaTableCatalog(),orders:[]}),lang,{loading:true});
  assert.ok(!refresh.includes('class="loadingCard"'));assert.equal((refresh.match(/class="tile"/g)??[]).length,27);
  const error=render(null,lang,{failed:true});assert.ok(error.includes('data-work-banner="failure"'));assert.ok(error.includes(t.failed));
  assert.ok(!error.includes('class="loadingCard"'));assert.ok(!error.includes('class="area"'));
 });
 test(`${lang}: compact summary keeps original zero/null values, one collection basis time and actual 11/8/8 counts`,()=>{
  const data=overview({catalog:babaTableCatalog(),orders:[]}),before=JSON.stringify(data),html=render(data,lang),t=tablesText[lang];
  const summary=html.match(/<dl class="summary".*?<\/dl>/s)[0];
  assert.deepEqual([...summary.matchAll(/<dd>(.*?)<\/dd>/g)].map(m=>m[1].replace(/<span.*?<\/span>/g,'')),['27','0','0']);
  for(const key of ['total','occupied','paidCumulative'])assert.ok(summary.includes(t.summaryLabels[key]));
  assert.ok(!summary.includes(t.paidCumulativeReview));
  for(const key of ['reserved','unknown','free'])assert.ok(!summary.includes(`<dt>${t.summaryLabels[key]}</dt>`));
  assert.ok(html.includes(`<h1 class="srOnly">${t.title}</h1>`));
  assert.ok(html.includes(`aria-label="${t.refresh}"`));
  // Only the order-collection time that decided the states is shown, at the right end before refresh.
  const bar=html.match(/<header class="overviewBar">(.*?)<\/header>/s)[1];
  const basis=bar.match(/<p class="basis">(.*?)<\/p>/s)[1];
  assert.ok(bar.indexOf('class="summary"')<bar.indexOf('class="basis"'));assert.ok(bar.indexOf('class="basis"')<bar.indexOf('class="refresh"'));
  assert.ok(basis.startsWith(`${t.basis} <time dateTime="${data.snapshotAt}"`));assert.ok(basis.includes('>20:30</time>'));
  assert.ok(!html.includes('11/13'));assert.ok(!html.includes('01:17'));assert.ok(!html.includes(`dateTime="${data.catalogAt}"`));
  assert.ok(!html.includes('class="timing"'));assert.ok(!basis.includes('warnMark'));
  assert.equal((html.match(new RegExp(`<span>· 11${t.tableCountSuffix}</span>`,'g'))??[]).length,1);
  assert.equal((html.match(new RegExp(`<span>· 8${t.tableCountSuffix}</span>`,'g'))??[]).length,2);
  assert.equal(JSON.stringify(data),before,'presentation must not rewrite state or values');
 });

 test(`${lang}: normal idle tiles have accessible labels without permanent warnings or unknown markers`,()=>{
  const html=render(overview({catalog:babaTableCatalog(),orders:[]}),lang),t=tablesText[lang];
  assert.ok(!html.includes('class="question"'));assert.ok(!html.includes('class="tile unknown"'));
  assert.ok(html.includes(`aria-label="BAR11 \u00b7 BAR \u00b7 ${t.idle}"`));
  assert.ok(!html.includes(t.pendingVerification));assert.ok(!html.includes('statusNotice'));
  assert.ok(!html.includes('class="reservationStatus"'));
  assert.ok(!html.includes('class="diagnostic"'));
  const legend=html.match(/<div class="legend">(.*?)<\/div>/s)[1];
  assert.ok(legend.includes(t.noOrders));assert.ok(legend.includes(t.completionEvidence));
  assert.deepEqual([...legend.matchAll(/<i class="([^"]*)"/g)].map(m=>m[1]),['swatch','swatch occupied','swatch paid','swatch unknown','swatch reserved']);
 });

 test(`${lang}: failures remain visible and missing counts are never replaced by zero`,()=>{
  const data=overview({catalog:babaTableCatalog(),enabled:false}),t=tablesText[lang],html=render(data,lang);
  assert.ok(html.includes(t.collectionErrors.disabled));assert.ok(html.includes('<dd>\u2014</dd>'));
  assert.ok(html.match(/<p class="basis basisWarning">.*?<\/p>/s)[0].includes(t.basisWarning));
  const error=render(null,lang,{failed:true});assert.ok(error.includes(t.failed));
  // No snapshot: the basis shows a dash, never the browser's current time.
  const basis=error.match(/<p class="basis basisWarning">(.*?)<\/p>/s)[1];
  assert.ok(basis.includes('>—</time>'));assert.ok(!/\d{2}:\d{2}/.test(basis));
  const summary=error.match(/<dl class="summary".*?<\/dl>/s)[0];
  assert.deepEqual([...summary.matchAll(/<dd>(.*?)<\/dd>/g)].map(m=>m[1].replace(/<span.*?<\/span>/g,'')),['\u2014','\u2014','\u2014']);
 });

 test(`${lang}: selected sheet preserves source amounts, menu, status and timestamps`,()=>{
  const data=overview({catalog:babaTableCatalog(),orders:[order('sheet-source','BAR4')]}),before=JSON.stringify(data);
  const tile=data.tables.find(tile=>tile.name==='BAR4'),t=tablesText[lang];
  const html=render(data,lang,{selected:{kind:'table',id:tile.id}});
  assert.ok(!html.includes('OrderId: sheet-source'));assert.ok(html.includes('Synthetic menu'));
  for(const amount of [50000,100000]){
   const formatted=new Intl.NumberFormat('vi-VN',{style:'currency',currency:'VND',maximumFractionDigits:0}).format(amount);
   assert.ok(html.includes(formatted));
  }
  assert.ok(html.includes(t.detailStates.occupied));assert.ok(html.includes('20:30'));
  // Sheet badge carries the same state color class as the tile; the tile is marked selected.
  assert.ok(html.includes('class="detailState"'));assert.ok(html.includes(t.detailStates.occupied));
  assert.ok(new RegExp(`<button class="tile occupied selected"[^>]*aria-label="BAR4 `).test(html));
  assert.equal((html.match(/ selected"/g)??[]).length,1);
  assert.equal(JSON.stringify(data),before);
 });

 test(`${lang}: render-only color/free examples color the whole tile and keep a verified free tile white`,()=>{
  const data=overview({catalog:babaTableCatalog(),orders:[]});
  ['occupied','paid','reserved','free'].forEach((state,i)=>{data.tables[i].state=state;});
  const html=render(data,lang),buttons=[...html.matchAll(/<button class="(tile[^"]*)"[^>]*>(.*?)<\/button>/g)];
  assert.equal(buttons.length,27);
  assert.deepEqual(buttons.slice(0,5).map(m=>m[1]),['tile occupied','tile paid','tile reserved','tile','tile']);
  // No status dot inside any tile; the name is the only content and state stays in the accessible label.
  for(const m of buttons)assert.match(m[2],/^<strong>[^<]+<\/strong>$/);
  assert.ok(html.includes(`aria-label="BAR1 · BAR · ${tablesText[lang].occupied}"`));
  assert.ok(!html.includes('style="background'));
 });

 test(`${lang}: occupied tile has earliest verified start only and source menu/order numbers remain distinct`,()=>{
  const orders=[order('early','BAR4',{orderDate:'2026-11-13T11:07:00Z',orderNo:'1.4'}),order('later','BAR4',{orderDate:'2026-11-13T12:00:00Z',orderNo:'1.4'}),order('missing','BAR4',{orderNo:null})];
  orders[0].lines=[{...orders[0].lines[0],itemName:'Bánh mì thịt nướng rất dài',isOption:true,isCanceled:true,quantity:3,price:40000,amount:120000}];
  const data=overview({catalog:babaTableCatalog(),orders}),before=JSON.stringify(data),tile=data.tables.find(t=>t.name==='BAR4'),t=tablesText[lang];
  const html=render(data,lang,{selected:{kind:'table',id:tile.id}});
  assert.ok(html.includes('class="tileStart"'));assert.ok(html.includes('</span> 18:07</time>'));
  assert.ok(!html.includes('tileAmount'));
  for(const button of html.matchAll(/<button class="tile[^\"]*".*?<\/button>/g)){
   assert.ok(!button[0].includes(t.currentOrderAmount));assert.ok(!button[0].includes(t.compactAmountHint));
  }
  assert.equal((html.match(/class="tileStart"/g)??[]).length,1);
  assert.equal((html.match(new RegExp(`${t.currentOrders} \\[1.4\\]`,'g'))??[]).length,2);
  assert.ok(html.includes('1/3'));assert.ok(html.includes('2/3'));assert.ok(html.includes(t.orderNumberMissing));
  assert.ok(!html.includes(`<h3>${t.order} 1.4</h3>`));
  assert.ok(html.includes('class="orderMenu"'));assert.ok(html.includes('Bánh mì thịt nướng rất dài'));
  assert.ok(html.includes(t.option));assert.ok(html.includes(t.canceled));
  for(const amount of [40000,120000,100000])assert.ok(html.includes(new Intl.NumberFormat('vi-VN',{style:'currency',currency:'VND',maximumFractionDigits:0}).format(amount)));
  assert.equal(JSON.stringify(data),before);
  for(const state of ['idle','paid','unknown']){
   const changed=structuredClone(data);changed.tables.find(t=>t.id===tile.id).state=state;
   assert.ok(!render(changed,lang).includes('class="tileStart"'));
  }
 });

 test(`${lang}: usage is absent from the header and idle help; only verified 2+ counts appear beside existing recent payment`,()=>{
  const data=overview({catalog:babaTableCatalog(),orders:[]}),tile=data.tables.find(t=>t.name==='BAR4');
  const d={table:tile,businessDate:data.businessDate,snapshotAt:data.snapshotAt,snapshotStatus:data.snapshotStatus,current:[],previous:[{id:99}],latest:null,merges:[],
   cleaning:{enabled:false,reason:'no_payment'},usage:{count:1,status:'confirmed_order_basis',verifiedOrderCount:1,snapshotAt:data.snapshotAt}};
  const selected={kind:'table',id:tile.id},t=tablesText[lang];
  const latest={id:100,number:'100',validPaid:true,canceled:false,reissued:false,link:'direct',amount:100000,
   referenceAt:data.snapshotAt,businessDate:data.businessDate,lines:[]};
  for(const count of [0,1,null,2,3])for(const hasPayment of [false,true]){
   d.latest=hasPayment?latest:null;d.usage.count=count;
   const html=render(data,lang,{selected,detail:d}),header=html.match(/<header class="header sheetHeader">.*?<\/header>/s)[0];
   assert.ok(!header.includes('usageCount'));assert.ok(!header.includes(t.todayUsage.split('{count}')[0]));
   assert.ok(!html.includes('class="usageHelp"'));assert.ok(!html.includes(t.usageUnavailable));assert.ok(!html.includes(t.priorHistory));
   assert.equal(html.includes('class="usageCount"'),hasPayment&&count>=2);
   if(hasPayment&&count>=2)assert.ok(html.includes(`${t.latestPayment}<span class="usageCount"> · ${t.todayUsage.replace('{count}',String(count))}</span></h3>`));
   assert.ok(html.includes('class="emptyOrder idleEmpty"'));assert.ok(html.includes(t.noCurrentOrders));
  }
  d.latest=latest;d.usage.count=3;
  for(const change of [{status:'review'},{status:'unavailable'},{snapshotAt:'2026-11-13T12:00:00Z'}]){
   const html=render(data,lang,{selected,detail:{...d,usage:{...d.usage,...change}}});assert.ok(!html.includes('class="usageCount"'));
  }
  d.table={...tile,state:'unknown'};d.snapshotStatus='unavailable';
  const unknown=render(data,lang,{selected,detail:d});assert.ok(!unknown.includes('idleEmpty'));assert.ok(unknown.includes('role="alert"'));assert.ok(!unknown.includes('class="usageHelp"'));
 });
 test(`${lang}: compact current rows and receipt menus share name selection while retaining original prices, quantities and source names`,()=>{
  const source=order('menu','BAR4',{totalAmount:1234567});
  const names=['[N1] Rượu Soju Chamisul fresh/ 참이슬','[H1] Trái Cây Thập Cẩm / 모듬 과일 안주'];
  source.lines=names.map((itemName,i)=>({...source.lines[0],detailId:`menu-${i}`,itemName,quantity:i+1,price:150000+i*170000,
   amount:i===0?150000:640000,isOption:i===1,isCanceled:i===1}));
  const data=overview({catalog:babaTableCatalog(),orders:[source]}),tile=data.tables.find(t=>t.name==='BAR4');
  const latest={id:100,number:'100',validPaid:true,canceled:false,reissued:false,link:'direct',amount:790000,
   referenceAt:data.snapshotAt,businessDate:data.businessDate,lines:names.map((name,i)=>({id:i+1,name,quantity:i+1,amount:i===0?150000:640000,canceled:i===1}))};
  const d={table:tile,snapshotAt:data.snapshotAt,snapshotStatus:'ok',businessDate:data.businessDate,latest,current:[latest],merges:[],
   cleaning:{enabled:false,reason:'active_orders'},usage:{status:'review',count:null,verifiedOrderCount:2,snapshotAt:data.snapshotAt}};
  const before=JSON.stringify({data,d}),html=render(data,lang,{selected:{kind:'table',id:tile.id},detail:d}),t=tablesText[lang];
  assert.ok(!html.includes('usageHelp'));for(const key of ['usageBasis','usageUnavailable','usageReview','verifiedOrders'])assert.ok(!html.includes(t[key].replace('{count}','2')));
  const rows=[...html.matchAll(/<summary class="menuRow".*?<\/summary>/g)];assert.equal(rows.length,2);
  for(const [i,row] of rows.entries()){
   const selected=menuDisplay.localizedTableMenuName(names[i],lang);assert.ok(row[0].includes(selected));assert.ok(!row[0].includes(names[i]));
   assert.ok(row[0].includes(`×${i+1}`));assert.ok(row[0].includes('menuLineAmount'));assert.ok(!row[0].includes('menuAmounts'));
   assert.ok(html.includes(`<td title="${names[i]}">${selected}`));
  }
  assert.ok(html.includes('class="menuDisclosure"'));assert.ok(html.includes('class="menuDetails"'));assert.ok(html.includes('class="menuAmounts"'));
  assert.ok(!html.includes(t.originalMenuName));assert.ok(!html.includes('fullMenuName'));
  for(const original of names)assert.ok(html.includes(`<p class="originalMenuName">${original}</p>`));
  for(const amount of [150000,320000,640000,1234567])assert.ok(html.includes(new Intl.NumberFormat('vi-VN',{style:'currency',currency:'VND',maximumFractionDigits:0}).format(amount)));
  assert.ok(rows[1][0].includes(t.option));assert.ok(rows[1][0].includes(t.canceled));assert.equal(JSON.stringify({data,d}),before);
 });
 test(`${lang}: header dot follows the existing displayed state, with text and safe unknown fallback`,()=>{
  const data=overview({catalog:babaTableCatalog(),orders:[order('dot','BAR4')]}),tile=data.tables.find(t=>t.name==='BAR4');
  for(const state of ['occupied','paid','reserved','idle','unknown'])for(const snapshotStatus of ['ok','unavailable']){
   const d={table:{...tile,state},businessDate:data.businessDate,snapshotAt:data.snapshotAt,snapshotStatus,current:[],latest:null,merges:[],cleaning:{enabled:false,reason:'no_payment'}};
   const html=render(data,lang,{selected:{kind:'table',id:tile.id},detail:d});
   const shown=snapshotStatus==='ok'?state:'unknown',status=html.match(/<div class="sheetMeta">(.*?)<\/div>/s)[1];
   assert.ok(status.includes(`class="stateDot" data-state="${shown}" aria-hidden="true"`),`${state}/${snapshotStatus}: ${status}`);
   assert.ok(status.includes(tablesText[lang].detailStates[shown]));assert.equal((html.match(/class="stateDot"/g)??[]).length,1);
  }
 });
 test(`${lang}: expanded rows only show an unlabeled differing POS name, never repeat an identical name`,()=>{
  const source=order('original','BAR4'),names=['[D5] Khoai tây chiên / 감자튀김','[E1] French fries','감자튀김'];
  source.lines=names.map((itemName,i)=>({...source.lines[0],detailId:`original-${i}`,itemName}));
  const data=overview({catalog:babaTableCatalog(),orders:[source]}),tile=data.tables.find(t=>t.name==='BAR4'),before=JSON.stringify(data);
  const html=render(data,lang,{selected:{kind:'table',id:tile.id}}),items=[...html.matchAll(/<details class="menuDisclosure">(.*?)<\/details>/gs)];
  assert.equal(items.length,3);assert.ok(!html.includes(tablesText[lang].originalMenuName));assert.ok(!html.includes('fullMenuName'));
  assert.ok(items[0][1].includes(`<p class="originalMenuName">${names[0]}</p>`));
  assert.ok(items[0][1].includes(lang==='ko'?'[D5] 감자튀김':'[D5] Khoai tây chiên'));
  for(const i of [1,2]){assert.ok(!items[i][1].includes('<p'));assert.equal(items[i][1].split(names[i]).length-1,1);}
  for(const item of items)assert.ok(item[1].includes('class="menuAmounts"'));
  assert.equal(JSON.stringify(data),before);
 });
 test(`${lang}: shared receipt cards retain all status combinations and source amounts in latest and daily history`,()=>{
  const data=overview({catalog:babaTableCatalog(),orders:[]}),tile={...data.tables.find(t=>t.name==='BAR4'),state:'paid'},t=tablesText[lang];
  const base={id:100,number:'2601007585-12345678901234567890',businessDate:data.businessDate,referenceAt:data.snapshotAt,
   amount:664400,validPaid:true,canceled:false,reissued:false,uncertain:false,link:'direct',lines:[]};
  const variants=[{changes:{},labels:[t.validPayment]},
   {changes:{canceled:true,validPaid:false},labels:[t.canceledPayment]},
   {changes:{reissued:true,link:'verified_merge'},labels:[t.validPayment,t.reissuedPayment,t.mergedPayment]},
   {changes:{validPaid:false,uncertain:true,link:'merge_review'},labels:[t.reviewPayment,t.mergedPayment]},
   {changes:{canceled:true,validPaid:false,uncertain:true,reissued:true,link:'merge_review'},labels:[t.canceledPayment,t.reviewPayment,t.reissuedPayment,t.mergedPayment]}];
  for(const {changes,labels} of variants){
   const r={...base,...changes},d={table:tile,businessDate:data.businessDate,snapshotAt:data.snapshotAt,snapshotStatus:'ok',latest:r,
    current:[r,{...r,id:101}],merges:[],cleaning:{enabled:false,reason:'no_payment'}};
   const before=JSON.stringify({data,d}),html=render(data,lang,{selected:{kind:'table',id:tile.id},detail:d});
   assert.equal((html.match(/class="receiptTotal"/g)??[]).length,2);assert.equal((html.match(/class="receiptInfo"/g)??[]).length,2);
   for(const labelsHtml of html.matchAll(/<div class="receiptBadges">(.*?)<\/div>/g)){
    const actual=[...labelsHtml[1].matchAll(/<span class="[^"]*">([^<]+)<\/span>/g)].map(m=>m[1]);assert.deepEqual(actual,labels);
   }
   assert.equal((html.match(/class="receiptBusinessDate"/g)??[]).length,0);
   assert.ok(html.includes('664.400'));assert.ok(html.includes(base.number));assert.ok(html.includes(`<dt>${t.businessDate}</dt><dd>${data.businessDate}</dd>`));
   assert.ok(!html.includes('usageHelp'));assert.equal(JSON.stringify({data,d}),before);
  }
 });
 test(`${lang}: receipt day stays accessible across 03:00; another business day stays visible; missing evidence is a dash`,()=>{
  const data=overview({catalog:babaTableCatalog(),orders:[]});data.businessDate='2026-11-16';
  const tile={...data.tables.find(t=>t.name==='BAR4'),state:'paid'},t=tablesText[lang];
  const r={id:100,number:null,businessDate:'2026-11-16',referenceAt:'2026-11-17T02:59:59+07:00',amount:null,
   validPaid:false,canceled:false,uncertain:true,reissued:false,link:'direct',lines:[]};
  const d={table:tile,businessDate:data.businessDate,snapshotAt:data.snapshotAt,snapshotStatus:'ok',latest:r,current:[r],merges:[],cleaning:{enabled:false,reason:'no_payment'}};
  const html=render(data,lang,{selected:{kind:'table',id:tile.id},detail:d});
  const total=html.match(/<div class="receiptTotal">(.*?)<\/div>/s)[1],timing=html.match(/<p class="receiptTiming".*?<\/p>/s)[0];assert.ok(total.includes('—'));assert.ok(timing.includes('02:59'));
  assert.ok(timing.includes('dateTime="2026-11-17T02:59:59+07:00"'));assert.ok(html.includes('Asia/Ho_Chi_Minh'));
  assert.ok(html.includes(`<dd>2026-11-16</dd>`));assert.ok(!html.includes('class="receiptBusinessDate"'));assert.ok(html.includes(`${t.receiptNumber} #100`));
  r.businessDate='2026-11-15';r.referenceAt=null;
  const different=render(data,lang,{selected:{kind:'table',id:tile.id},detail:d});
  assert.ok(different.includes(`<p class="receiptBusinessDate">${t.businessDate}: 2026-11-15</p>`));assert.ok(!different.includes('dateTime="null"'));
 });
}

for(const lang of ['ko','vi']) {
 test(`${lang}: configured store hours distinguish before opening, open hours and after-close cutoff`,()=>{
  for(const [clock,before] of [['11:53',true],['15:59',true],['16:00',false],['17:30',false],['00:59',false],['01:00',false],['02:59',false],['03:00',true]]) {
   const {view,table,detail}=beforeOpeningScene(clock), original=JSON.stringify(view),t=tablesText[lang];
   const html=render(view,lang,{selected:{kind:'table',id:table.id},detail});
   assert.equal(view.beforeOpening,before,clock);
   assert.equal(html.includes(t.beforeOpening),before,clock);
   assert.equal(html.includes(t.paidCumulativeReview),!view.collection.normalWaiting,clock);
   assert.equal(html.includes(t.waiting),false,clock);
   assert.equal(html.includes('class="compactWarning"'),!view.collection.normalWaiting,clock);
   assert.ok(html.includes(before?t.beforeOpeningLabel:view.collection.normalWaiting?t.beforeOrdersLabel:t.detailStates.unknown));
   if(before)assert.ok(html.includes('class="emptyOrder idleEmpty"'));
   assert.equal(view.summary.total,27);assert.equal(view.summary.occupied,null);assert.equal(view.summary.paidCumulative,null);
   const withoutMetadata=beforeOpeningScene(clock,{businessTime:undefined}).view;
   assert.deepEqual(view,withoutMetadata);
   assert.equal(JSON.stringify(view),original);
   assert.equal(view.businessDate,clock<'03:00'?'2026-11-16':'2026-11-17');
  }
  const snapshot=createFallbackBusinessTimeSnapshot('2026-11-17');
  snapshot.hours=snapshot.hours.map(h=>({...h,openTime:'12:00',closeTime:'22:00'}));
  assert.equal(beforeOpeningScene('11:53',{},snapshot).view.beforeOpening,true);
  assert.equal(beforeOpeningScene('15:59',{},snapshot).view.beforeOpening,false);
  snapshot.hours=snapshot.hours.map(h=>({...h,isClosed:true,openTime:null,closeTime:null}));
  assert.equal(beforeOpeningScene('11:53',{},snapshot).view.beforeOpening,false);
 });
 test(`${lang}: actual failures, payment uncertainty, retained orders and disabled reads keep warnings before opening`,()=>{
  const at=new Date('2026-11-17T11:53:00+07:00'),day='2026-11-17',t=tablesText[lang];
  const receipt={receiptId:91,orderId:'pending',businessDate:day,tableName:'BAR1',paidAt:at.toISOString(),paymentStatus:1,isCanceled:false};
  for(const changes of [{readFailed:true},{enabled:false},{sync:{businessDate:day,lastSuccessAt:null,lastAttemptAt:at.toISOString(),lastErrorCode:'failed'}},
   {receipts:[receipt]},{receipts:[{...receipt,paymentStatus:3},{...receipt,paymentStatus:1}]},
   {orders:[order('retained','BAR1',{businessDate:day,orderDate:at.toISOString(),providerObservedAt:at.toISOString()})]}]) {
   const {view,table,detail}=beforeOpeningScene('11:53',changes);
   const html=render(view,lang,{selected:{kind:'table',id:table.id},detail});
   assert.equal(html.includes(t.beforeOpening),!table.orders.length && !table.lastPaidAt);assert.ok(html.includes(t.paidCumulativeReview));
   assert.ok(html.includes(t.collectionErrors[view.collection.health])||html.includes(t.collectionCheck)||html.includes(t.orderCheck));
  }
  const {view,table,detail}=beforeOpeningScene();
  assert.ok(render(view,lang,{failed:true,selected:{kind:'table',id:table.id},detail}).includes(t.beforeOpening));
  const uncertain={...detail,current:[{id:91,validPaid:false,canceled:false,uncertain:true,lines:[]} ]};
  const warned=render(view,lang,{selected:{kind:'table',id:table.id},detail:uncertain});
  assert.ok(warned.includes(t.beforeOpening));assert.ok(warned.includes(t.reviewPayment));
 });
 test(`${lang}: verified payment history remains visible with neutral before-opening message`,()=>{
  const {view,table,detail}=beforeOpeningScene(),t=tablesText[lang];
  const receipt={id:92,number:'verified-92',businessDate:view.businessDate,referenceAt:'2026-11-17T04:00:00+07:00',amount:100000,
   canceled:false,validPaid:true,uncertain:false,reissued:false,link:'direct',lines:[]};
  const html=render(view,lang,{selected:{kind:'table',id:table.id},detail:{...detail,latest:receipt,current:[receipt]}});
  assert.ok(html.includes(t.beforeOpening));assert.ok(html.includes('verified-92'));assert.ok(html.includes(t.validPayment));
 });
}

for(const lang of ['ko','vi']){
 test(`${lang}: pre-opening empty success has no error; failed unknown history retains hidden diagnostics without claiming zero`,()=>{
  const {view,table,detail}=beforeOpeningScene(),selected={kind:'table',id:table.id},t=tablesText[lang];
  for(const d of [null,detail]){
   const html=render(view,lang,{selected,detail:d});assert.ok(html.includes(t.beforeOpening));assert.ok(!html.includes('class="compactWarning"'));assert.ok(!html.includes('data-code="TABLE_DETAIL_'));
  }
  for(const stage of ['detail','context','snapshot','receipts','lines','timeout','response','stale']){
   const failure=refreshDisplay.detailFailure(stage,stage==='timeout'?undefined:503);
   const html=render(view,lang,{selected,detailFailed:true,failure});
   assert.ok(html.includes(t.beforeOpening));assert.ok(html.includes(t.beforeOpeningLabel));assert.equal(html.includes(t.detailErrors[stage]),stage==='lines');
   if(stage!=='lines')assert.ok(html.includes('<span hidden="" data-code='));
   assert.equal(html.includes('class="compactWarning"'),stage==='lines');assert.ok(html.includes(`data-stage="${stage}"`));assert.ok(html.includes(`data-code="${failure.code}"`));
   assert.ok(!html.includes(t.historyUnavailableShort));assert.ok(!html.includes(t.noPayment));
  }
 });
 test(`${lang}: failed refresh preserves verified/canceled/reissued/merged history and warning; operating failures stay visible`,()=>{
  const {view,table,detail}=beforeOpeningScene(),selected={kind:'table',id:table.id},t=tablesText[lang];
  for(const flags of [{validPaid:true,canceled:false,reissued:false,uncertain:false},{validPaid:false,canceled:true,reissued:false,uncertain:false},
   {validPaid:true,canceled:false,reissued:true,uncertain:false},{validPaid:false,canceled:false,reissued:false,uncertain:true}]){
   const r={id:191,number:'retained-191',businessDate:view.businessDate,referenceAt:view.serverNow,amount:100000,link:'direct',lines:[],...flags};
   const d={...detail,current:[r],latest:r,merges:flags.uncertain?[{receiptId:191,tables:['BAR1','BAR2'],receiptTable:'BAR1',verified:false}]:[]};
   const html=render(view,lang,{selected,detail:d,detailFailed:true,failure:refreshDisplay.detailFailure('detail',503)});
   assert.ok(html.includes(t.beforeOpening));assert.ok(html.includes('class="compactWarning"'));assert.ok(html.includes('retained-191'));
   assert.ok(html.includes(t.detailErrors.detail));assert.ok(!html.includes(t.historyUnavailableShort));
  }
  const active=beforeOpeningScene('17:30',{readFailed:true}),html=render(active.view,lang,{selected,detailFailed:true,failure:refreshDisplay.detailFailure('snapshot',503)});
  assert.ok(!html.includes(t.beforeOpening));assert.ok(html.includes('class="compactWarning"'));assert.ok(html.includes(t.detailErrors.snapshot));assert.ok(html.includes(t.collectionErrors.read_failed));
 });
}

for(const lang of ['ko','vi'])test(`${lang}: detail header keeps close and paid cleaning controls; only overview has refresh`,()=>{
 const {view,table,detail}=beforeOpeningScene(),selected={kind:'table',id:table.id},t=tablesText[lang];
 for(const paid of [false,true]){
  const d=paid?{...detail,snapshotStatus:'ok',snapshotAt:view.serverNow,table:{...table,state:'paid',lastPaidAt:view.serverNow}}:detail;
  const v=paid?{...view,snapshotStatus:'ok',snapshotAt:view.serverNow}:view;
  const html=render(v,lang,{selected,detail:d}),actions=html.match(/<div class="sheetActions">(.*?)<\/div>/s)[1];
  assert.equal((actions.match(/<button /g)??[]).length,paid?2:1);
  assert.ok(actions.includes(`aria-label="${t.close}"`));assert.ok(!actions.includes(`aria-label="${t.refresh}"`));
  assert.equal(actions.includes(`aria-label="${t.cleanAction}"`),paid);
  assert.equal((html.match(/class="refresh"/g)??[]).length,1);
 }
});

for(const lang of ['ko','vi'])test(`${lang}: reception and first-collection grace have neutral modal labels; read failures never get grace`,()=>{
 const t=tablesText[lang];
 for(const [clock,message,label]of [['16:00',t.beforeOrders,t.beforeOrdersLabel],['16:59',t.beforeOrders,t.beforeOrdersLabel],['17:00',t.firstCollectionWaiting,t.collectionWaitingLabel],['17:02',t.firstCollectionRunning,t.collectionWaitingLabel],['17:06',t.firstCollectionRunning,t.collectionWaitingLabel]]){
  const {view,table,detail}=beforeOpeningScene(clock),selected={kind:'table',id:table.id};
  const html=render(view,lang,{selected,detail});assert.ok(html.includes(message));assert.ok(html.includes(label));assert.ok(!html.includes('class="compactWarning"'));
  assert.ok(html.includes('data-state="unknown"'));assert.equal(view.summary.occupied,null);
  const fail=render(view,lang,{selected,detail,detailFailed:true,failure:refreshDisplay.detailFailure('snapshot',503)});
  assert.ok(fail.includes(t.detailErrors.snapshot));assert.ok(fail.includes('class="compactWarning"'));assert.ok(!fail.includes('<span>'+message+'</span></p>'));
 }
 const {view,table,detail}=beforeOpeningScene('17:07');const delayed=render(view,lang,{selected:{kind:'table',id:table.id},detail});
 assert.ok(delayed.includes(t.collectionErrors.delayed));assert.ok(delayed.includes('class="compactWarning"'));
});

for(const lang of ['ko','vi'])test(`${lang}: a failed refresh keeps the last good board with its last good time; expired or first failures stay unknown`,()=>{
 const t=tablesText[lang],data=overview({catalog:babaTableCatalog(),orders:[order('live','BAR1')]});
 assert.equal(data.snapshotStatus,'ok');
 const live=html=>html.match(/class="tile occupied/g)?.length??0;
 const normal=render(data,lang);
 const held=render(data,lang,{held:{elapsedMs:60_000}});
 assert.equal(live(held),live(normal));assert.ok(live(held)>0);
 assert.ok(held.includes(t.refreshDelayedTitle));assert.ok(!held.includes(t.failed));
 // A server HTTP 200 read failure for the same day is held the same way.
 const failedRead=overview({catalog:babaTableCatalog(),readFailed:true});
 assert.equal(live(render(data,lang,{held:{elapsedMs:60_000,incoming:failedRead}})),live(normal));
 // Past the 10-minute validity: every table unknown, no delayed notice.
 const expired=render(data,lang,{held:{elapsedMs:10*60_000}});
 assert.equal(live(expired),0);assert.ok(expired.includes(t.failed));assert.ok(!expired.includes(t.refreshDelayedTitle));

});

for(const lang of ['ko','vi'])test(`${lang}: no cleaning action while a refresh is failing, even on a held paid tile`,()=>{
 const {view,table,detail}=beforeOpeningScene(),selected={kind:'table',id:table.id},t=tablesText[lang];
 const v={...view,snapshotStatus:'ok',snapshotAt:view.serverNow};
 const d={...detail,snapshotStatus:'ok',snapshotAt:view.serverNow,table:{...table,state:'paid',lastPaidAt:view.serverNow},
  cleaning:{enabled:true,reason:'ready',token:{businessDate:view.businessDate,receiptId:1,evidenceKey:'a'.repeat(32)}}};
 const button=html=>html.match(new RegExp(`<button[^>]*aria-label="${t.cleanAction}"[^>]*>`))?.[0]??'';
 const held=button(render(v,lang,{selected,detail:d,held:{elapsedMs:60_000}}));
 assert.ok(held.includes('disabled'));assert.ok(held.includes(`title="${t.cleaningDelayed}"`));
});

for(const lang of ['ko','vi'])test(`${lang}: a Status 2 order shows its bill next to the current order; a real difference keeps its warning`,()=>{
 const t=tablesText[lang],line={detailId:'l1',itemId:'i1',additionId:null,parentDetailId:null,itemName:'Synthetic menu',unitName:null,quantity:3,price:50000,amount:150000,lineStatus:1,isOption:false,isOrphanOption:false,isCanceled:false};
 const scene=(quantity,received=0)=>{const base=overview({catalog:babaTableCatalog(),orders:[]}),at=base.serverNow;
  const row={receiptId:7,number:'S7',paymentStatus:1,isCanceled:false,refDate:at,receivedAmount:received,itemAmount:quantity*50000,finalAmount:quantity*55000,itemCount:1,modified:false,
   lines:[{lineId:'r1',parentLineId:null,itemName:'Synthetic menu',explicit:true,orderDetailId:'l1',itemId:'i1',additionId:null,quantity,price:50000,amount:quantity*50000,discount:0,canceled:false,excluded:false}]};
  const data=overview({catalog:babaTableCatalog(),orders:[order('s2','6',{status:2,statusClass:'unknown',totalAmount:150000,lines:[line]})],
   receipts:[{orderId:'s2',receiptId:7,paymentStatus:1,isCanceled:false,businessDate:base.businessDate,tableName:'6',paidAt:at}],bills:[row]});
  const table=data.tables.find(x=>x.name==='6');return {table,board:render(data,lang),html:render(data,lang,{selected:{kind:'table',id:table.id}})};};
 const used=scene(2);
 assert.equal(used.table.state,'occupied');assert.ok(used.html.includes('data-bill="unbilled"'));assert.ok(used.html.includes(t.billReasons.unbilled));
 for(const label of [t.billOrder,t.billIssued,t.billRemaining,t.billBasis,t.billFinal])assert.ok(used.html.includes(label),label);
 assert.ok(!used.html.includes(t.collectionErrors.evidence_conflict));
 const waiting=scene(3);
 assert.equal(waiting.table.paymentPending,true);assert.ok(waiting.html.includes(t.paymentPending));assert.ok(waiting.html.includes('data-bill="same"'));
 assert.ok(!waiting.html.includes(t.billRemaining));
 // Only the board banner is lifted while nothing but a payment is awaited (existing rule).
 assert.ok(!waiting.board.includes('data-work-banner='));
 const partial=scene(3,1000);
 assert.equal(partial.table.state,'unknown');assert.equal(partial.table.paymentPending,undefined);
 assert.ok(partial.html.includes('data-bill="partial_payment"'));assert.ok(partial.board.includes('data-work-banner='));
 assert.ok(!JSON.stringify(t).includes('미수납'));
 // A normal order in progress beside one that needs review: the reason of the second is not lost.
 const both=overview({catalog:babaTableCatalog(),orders:[order('ok','6',{status:1,statusClass:'open',orderNo:'9.1',totalAmount:150000,lines:[line]}),
  order('s2','6',{status:2,statusClass:'unknown',orderNo:'9.2',totalAmount:150000,lines:[line]})],receipts:[]});
 const shared=both.tables.find(x=>x.name==='6'),sharedHtml=render(both,lang,{selected:{kind:'table',id:shared.id}});
 assert.equal(shared.state,'unknown');assert.equal(shared.orders.filter(o=>o.verifiedOpen).length,1);
 assert.ok(sharedHtml.includes('data-bill="no_bill"'));assert.ok(sharedHtml.includes(`[9.2] ${t.billReasons.no_bill}`));assert.ok(sharedHtml.includes(t.retainedOrders));
});

for(const lang of ['ko','vi'])test(`${lang}: ACCURACY-02 a paid order that differs from its bill says why, without an amount for a change or a free item`,()=>{
 const t=tablesText[lang],make=(id,item,quantity,price)=>({detailId:id,itemId:item,additionId:null,parentDetailId:null,itemName:item,unitName:null,quantity,price,amount:quantity*price,lineStatus:1,isOption:false,isOrphanOption:false,isCanceled:false});
 const scene=(lines,read=true)=>{const base=overview({catalog:babaTableCatalog(),orders:[]}),at=new Date(Date.parse(base.serverNow)-60_000).toISOString();
  const row={receiptId:7,number:'S7',paymentStatus:3,isCanceled:false,refDate:at,receivedAmount:0,itemAmount:100000,finalAmount:110000,itemCount:1,modified:false,
   lines:[{lineId:'r1',parentLineId:null,itemName:'beer',explicit:true,orderDetailId:'l1',itemId:'beer',additionId:null,quantity:2,price:50000,amount:100000,discount:0,canceled:false,excluded:false}]};
  const data=overview({catalog:babaTableCatalog(),orders:[order('s1','6',{status:3,totalAmount:lines.reduce((sum,l)=>sum+l.amount,0),lines,providerObservedAt:base.serverNow,orderDate:new Date(Date.parse(at)-60_000).toISOString()})],
   receipts:[{orderId:'s1',receiptId:7,paymentStatus:3,isCanceled:false,businessDate:base.businessDate,tableName:'6',paidAt:at,itemTotal:100000}],bills:read?[row]:[]});
  const table=data.tables.find(x=>x.name==='6');return {table,html:render(data,lang,{selected:{kind:'table',id:table.id}})};};
 const beer=make('l1','beer',2,50000),recheck=t.billRecheck.split('{time}')[0];
 const ordinary=scene([beer]);assert.equal(ordinary.table.state,'paid');assert.ok(!ordinary.html.includes('data-bill='));assert.ok(!ordinary.html.includes('data-bill-recheck'));
 for(const [lines,read,reason,left] of [[[make('l2','cola',2,50000)],true,'paid_changed',null],[[beer,make('l3','nuts',2,0)],true,'paid_remaining',t.billRemainingCount.replace('{count}','2')],[[beer],false,'paid_unverified',null]]){
  const {table,html}=scene(lines,read);assert.equal(table.state,'unknown',reason);assert.ok(html.includes(`data-bill="${reason}"`),reason);assert.ok(html.includes(t.billReasons[reason]),reason);
  assert.ok(html.includes('data-bill-recheck')&&html.includes(recheck),reason);assert.equal(html.includes(t.billRemaining+'</dt>'),!!left,reason);if(left)assert.ok(html.includes(left));
 }
 assert.ok(!JSON.stringify(t).includes('미수납'));
});
