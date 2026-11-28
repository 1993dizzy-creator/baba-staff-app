import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {performance} from 'node:perf_hooks';
import ts from 'typescript';
import * as transport from '../lib/inventory/log-page-transport.ts';
import {inventoryDisplayName} from '../lib/inventory/current-item-names.ts';
const baseline='00ab492b42e5f099e759442141697858d7724d9a';
const routePath='app/api/inventory/logs/route.ts',pagePath='app/(protected)/inventory/logs/page.tsx';
const beforeSource=execFileSync('git',['show',`${baseline}:${routePath}`],{encoding:'utf8'});
function load(source,deps){
  const m={exports:{}};
  const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
  new Function('require','module','exports',code)(name=>{if(name==='server-only')return {};assert.ok(name in deps,name);return deps[name]},m,m.exports);
  return m.exports;
}
const names=load(readFileSync('lib/inventory/current-item-names-server.ts','utf8'),{});
const summaries=load(readFileSync('lib/inventory/keg-replacement-summary.ts','utf8'),{});
function fixture(count=1501,itemCount=554){
  const inventory=Array.from({length:itemCount},(_,i)=>({id:i+1,item_name:`Current Korean ${i+1}`,item_name_vi:`Tên hiện tại ${i+1}`,part:i%2?'bar':'kitchen',code:`P${i+1}`,note:`note ${i+1}`,is_active:i%13!==0,updated_at:'2026-11-28T01:00:00Z'}));
  const logs=Array.from({length:count},(_,i)=>({id:i+1,item_id:i%itemCount+1,item_name:`Stored Korean ${i%itemCount+1}`,item_name_vi:`Tên cũ ${i%itemCount+1}`,category:i%2?'Drinks':'Food',category_vi:i%2?'Đồ uống':'Thực phẩm',part:i%2?'bar':'kitchen',code:`P${i%itemCount+1}`,action:['create','update','delete','receipt_edit'][i%4],reason:i%7?'purchase':'stock_check',source:i%211===0?'keg_replace':'edit_form',business_date:'2026-11-28',created_at:i%499===0?null:`2026-11-28T01:00:00.${String(i%1000000).padStart(6,'0')}Z`,change_quantity:2,prev_quantity:1,new_quantity:3,prev_purchase_price:30000,new_purchase_price:35000,prev_supplier:'Old supplier',new_supplier:'New supplier',correction_of_inventory_log_id:i%4===3?i:null,billed_amount_mode:'calculated',prev_note:'audit before',new_note:'audit after'}));
  const sessions=logs.filter(r=>r.source==='keg_replace').map(r=>({id:100000+r.id,status:'closed',inventory_item_id:r.item_id,ended_log_id:r.id,started_at:'2026-11-27T01:00:00Z',ended_at:'2026-11-28T01:00:00Z',capacity_quantity:30000,sold_quantity:20000,loss_quantity:10000}));
  return {inventory,inventory_logs:logs,inventory_keg_sessions:sessions};
}
function database(tables,{failTable=null,failNames=false}={}){
  const reads=[];
  return {reads,from(table){
    let columns='*',limit=1000;const filters=[],orders=[];
    const q={select(c){columns=c;return q},eq(k,v){filters.push(r=>r[k]===v);return q},in(k,v){filters.push(r=>v.includes(r[k]));return q},gt(k,v){filters.push(r=>r[k]>v);return q},lt(k,v){filters.push(r=>r[k]<v);return q},is(k,v){filters.push(r=>r[k]===v);return q},order(k,{ascending=true,nullsFirst=false}={}){orders.push({k,ascending,nullsFirst});return q},limit(n){limit=n;return q},returns(){return q},or(expression){
      const match=expression.match(/^created_at\.lt\.(.*),and\(created_at\.eq\.(.*),id\.lt\.(\d+)\),created_at\.is\.null$/);assert.ok(match,expression);
      filters.push(r=>r.created_at===null||r.created_at<match[1]||(r.created_at===match[2]&&r.id<Number(match[3])));return q;
    },then(ok,bad){return Promise.resolve().then(()=>{
      let rows=(tables[table]??[]).filter(r=>filters.every(f=>f(r)));
      rows.sort((a,b)=>{for(const {k,ascending,nullsFirst}of orders){if(a[k]==null&&b[k]!=null)return nullsFirst?-1:1;if(b[k]==null&&a[k]!=null)return nullsFirst?1:-1;const cmp=a[k]<b[k]?-1:a[k]>b[k]?1:0;if(cmp)return ascending?cmp:-cmp}return 0});
      rows=rows.slice(0,limit).map(r=>columns==='*'?{...r}:Object.fromEntries(columns.split(',').map(c=>c.trim()).map(c=>[c,r[c]])));
      const error=table===failTable||(failNames&&table==='inventory'&&columns.includes('updated_at'))?{message:'isolated unavailable'}:null;
      reads.push({table,columns,rows:error?0:rows.length,bytes:Buffer.byteLength(JSON.stringify(error?null:rows))});return {data:error?null:rows,error};
    }).then(ok,bad)}};return q;
  }};
}
function app(db,{before=false,denied=false}={}){
  return load(before?beforeSource:readFileSync(routePath,'utf8'),{
    'next/server':{NextResponse:{json:Response.json}},'@/lib/auth/server-auth':{getAuthenticatedActor:async()=>denied?{ok:false,code:'UNAUTHENTICATED',status:401}:{ok:true,actor:{id:1,role:'master'}},requireRole:async()=>({ok:false,status:403})},
    '@/lib/supabase/server':{supabaseServer:db},'@/lib/inventory/current-item-names-server':names,'@/lib/inventory/log-page-transport':transport,'@/lib/inventory/keg-replacement-summary':summaries,
    '@/lib/inventory/daily-effective-purchases':{},'@/lib/inventory/reasons':{normalizeInventoryReason:r=>r},'@/lib/inventory/log-sync-server':{},'@/lib/ledger/inventory-projection':{},'@/lib/inventory/supplier-partners-server':{},'@/lib/inventory/price-logs':{},
  });
}
async function run(api,query){const start=performance.now(),response=await api.GET(new Request('http://isolated/logs'+query)),text=await response.text();return {status:response.status,text,body:JSON.parse(text),ms:performance.now()-start,bytes:Buffer.byteLength(text)}}
function browserProjection(){
  const source=readFileSync(pagePath,'utf8'),ast=ts.createSourceFile(pagePath,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  const helpers=ast.statements.filter(n=>ts.isVariableStatement(n)&&n.declarationList.declarations.some(d=>['getLogTime','getLogSubMillisecondTime','getInventoryLogGroupKey'].includes(d.name.getText(ast)))).map(n=>n.getText(ast)).join('\n');
  let memo;function visit(n){if(ts.isVariableDeclaration(n)&&n.name.getText(ast)==='{ filteredLogs, visibleGroups }')memo=n.initializer.arguments[0];ts.forEachChild(n,visit)}visit(ast);assert.ok(memo);
  const code=ts.transpileModule(helpers+`\nreturn (${memo.getText(ast)})();`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  return new Function('logs','filterType','search','partFilter','lang',code);
}

test('wire format preserves audit rows, missing/null/failed names, mixed versions and original language fallback',()=>{
  const rows=[{id:1,item_id:1,item_name:'Old',item_name_vi:'Cũ',currentItemNames:{item_name:'New',item_name_vi:'Mới'}},{id:2,item_id:1,item_name:'Old',item_name_vi:'Cũ',currentItemNames:{item_name:'New',item_name_vi:'Mới'}},{id:3,item_id:2,currentItemNames:null},{id:4,item_id:3},{id:5,item_id:null},{id:6,item_id:4,currentItemNames:{item_name:'Version A',item_name_vi:null}},{id:7,item_id:4,currentItemNames:{item_name:'Version B',item_name_vi:null}}];
  const before=JSON.stringify(rows),packed=transport.packInventoryLogNames(rows),decoded=transport.unpackInventoryLogNames(JSON.parse(JSON.stringify(packed)));
  assert.deepEqual(decoded,rows);assert.equal(JSON.stringify(rows),before);assert.equal(packed.data[0].currentItemNames,undefined);assert.equal(packed.data[5].currentItemNames.item_name,'Version A');
  assert.equal(inventoryDisplayName(decoded[0],'vi'),'Mới');assert.equal(inventoryDisplayName(decoded[1],'ko'),'New');
  assert.deepEqual(transport.unpackInventoryLogNames({data:rows}),rows);assert.deepEqual(transport.unpackInventoryLogNames({}),[]);
});

for(const count of [0,499,500,501,1000,1001,1501])test(`page response complete across keyset pages; opt-in only; rows=${count}`,async()=>{
  const tables=fixture(count),a=database(tables),b=database(tables),old=await run(app(a,{before:true}),'?mode=page'),next=await run(app(b),'?mode=page&compactNames=true');
  assert.equal(next.status,200);assert.equal(next.body.logsResult.data.length,count);
  assert.deepEqual({...next.body,logsResult:{...next.body.logsResult,data:transport.unpackInventoryLogNames(next.body.logsResult),currentItemNamesByItemId:undefined}}, {...old.body,logsResult:{...old.body.logsResult,currentItemNamesByItemId:undefined}});
  assert.deepEqual(b.reads,a.reads,'DB requests/projections, Keg and current-name enrichment remain unchanged');
  assert.deepEqual((await run(app(database(tables)),'?mode=page')).body,old.body,'legacy API unchanged');
});

test('all-history search/filter/order/group results match the actual existing browser computation in KO/VI',async()=>{
  const tables=fixture(),old=await run(app(database(tables),{before:true}),'?mode=page'),next=await run(app(database(tables)),'?mode=page&compactNames=true'),expanded=transport.unpackInventoryLogNames(next.body.logsResult),project=browserProjection();
  for(const lang of ['ko','vi'])for(const action of ['all','create','update','delete'])for(const part of ['all','bar','kitchen'])for(const keyword of ['', 'Stored Korean 2','Tên cũ 2','Current Korean 2','Tên hiện tại 2','Food','Đồ uống','P17']){
    assert.deepEqual(project(expanded,action,keyword,part,lang),project(old.body.logsResult.data,action,keyword,part,lang));
  }
  // Current-name metadata is retained, but this existing audit page searches its
  // stored fields. Expanding that search behavior is outside transport optimization.
  assert.equal(project(expanded,'all','Current Korean 2','all','ko').filteredLogs.length,0);
});

test('independent notes/logs errors, failed name enrichment, auth and legacy consumers retain their contracts',async()=>{
  const log=console.error;console.error=()=>{};
  try{for(const options of [{failTable:'inventory_logs'},{failTable:'inventory'},{failTable:'inventory_keg_sessions'},{failNames:true}]){
    const tables=fixture(501),old=await run(app(database(tables,options),{before:true}),'?mode=page'),next=await run(app(database(tables,options)),'?mode=page&compactNames=true');
    if(next.body.logsResult.ok){next.body.logsResult.data=transport.unpackInventoryLogNames(next.body.logsResult);delete next.body.logsResult.currentItemNamesByItemId}
    assert.deepEqual(next.body,old.body);
  }}finally{console.error=log}
  const db=database(fixture());assert.equal((await run(app(db,{denied:true}),'?mode=page&compactNames=true')).status,401);assert.equal(db.reads.length,0);
  for(const query of ['?mode=logs&view=cards','?mode=logs&view=cards&itemId=1','?mode=notes','?mode=recent']){
    const tables=fixture(501);assert.deepEqual((await run(app(database(tables)),query)).body,(await run(app(database(tables),{before:true}),query)).body);
  }
});

test('15975 historical rows: identical browser model, measured server and client pipeline, reduced JSON',async()=>{
  const tables=fixture(15975),oldDb=database(tables),nextDb=database(tables),a=app(oldDb,{before:true}),b=app(nextDb),project=browserProjection();
  await run(a,'?mode=page');await run(b,'?mode=page&compactNames=true');
  const times=[[],[]],client=[[],[]];let old,next;
  for(let i=0;i<5;i++){
    if(i%2){next=await run(b,'?mode=page&compactNames=true');old=await run(a,'?mode=page')}else{old=await run(a,'?mode=page');next=await run(b,'?mode=page&compactNames=true')}
    times[0].push(old.ms);times[1].push(next.ms);
    let start=performance.now();const oldView=project(JSON.parse(old.text).logsResult.data,'all','','all','ko');client[0].push(performance.now()-start);
    start=performance.now();const nextView=project(transport.unpackInventoryLogNames(JSON.parse(next.text).logsResult),'all','','all','ko');client[1].push(performance.now()-start);
    assert.deepEqual(nextView,oldView);
  }
  const x=database(tables),y=database(tables);await run(app(x,{before:true}),'?mode=page');await run(app(y),'?mode=page&compactNames=true');
  const summary=(db,t,c,bytes)=>({requests:db.reads.length,returnedRows:db.reads.reduce((s,r)=>s+r.rows,0),dbJsonBytes:db.reads.reduce((s,r)=>s+r.bytes,0),responseBytes:bytes,serverMedianMs:t.sort((a,b)=>a-b)[2],nodeClientPipelineMedianMs:c.sort((a,b)=>a-b)[2]});
  const metrics={baseline,kind:'memory Data API transport; Node client parse/decode/actual browser projection; NOT PostgreSQL or browser timings',rows:15975,items:554,samples:5,before:summary(x,times[0],client[0],old.bytes),after:summary(y,times[1],client[1],next.bytes),equivalent:true};
  assert.ok(next.bytes<old.bytes*.9);assert.equal(metrics.after.requests,metrics.before.requests);
  mkdirSync('.local/db-perf-03b',{recursive:true});writeFileSync('.local/db-perf-03b/logs-measurements.json',JSON.stringify(metrics,null,2));
  writeFileSync('.local/db-perf-03b/logs-before.json',old.text);writeFileSync('.local/db-perf-03b/logs-after.json',next.text);
  console.log(JSON.stringify(metrics));
});

const chrome='C:/Program Files/Google/Chrome/Application/chrome.exe';
test('isolated Chrome parse/decode/filter/group timing for all 15975 records',{skip:!existsSync(chrome),timeout:60000},()=>{
  const dir=resolve('.local/db-perf-03b'),oldText=readFileSync(dir+'/logs-before.json','utf8'),nextText=readFileSync(dir+'/logs-after.json','utf8');
  const code=ts.transpileModule(readFileSync('lib/inventory/log-page-transport.ts','utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
  const literal=text=>JSON.stringify(text).replace(/</g,'\\u003c');
  const html=`<!doctype html><meta charset="utf-8"><pre id="result"></pre><script>
    const exports={};${code}
    const project=${browserProjection().toString()};
    const oldText=${literal(oldText)},nextText=${literal(nextText)};
    const before=()=>project(JSON.parse(oldText).logsResult.data,'all','','all','ko');
    const after=()=>project(exports.unpackInventoryLogNames(JSON.parse(nextText).logsResult),'all','','all','ko');
    for(let i=0;i<3;i++){before();after()}
    const times=[[],[]];let a,b;
    for(let i=0;i<9;i++){
      const run=(fn,index)=>{const start=performance.now(),value=fn();times[index].push(performance.now()-start);return value};
      if(i%2){b=run(after,1);a=run(before,0)}else{a=run(before,0);b=run(after,1)}
      if(JSON.stringify(a.filteredLogs.map(r=>r.id))!==JSON.stringify(b.filteredLogs.map(r=>r.id)))throw Error('order mismatch');
    }
    document.getElementById('result').textContent=JSON.stringify({engine:navigator.userAgent,kind:'isolated Chrome JS parse/decode/filter/group; no DOM rendering or network timing',samples:9,rows:b.filteredLogs.length,groups:b.visibleGroups.length,beforeMedianMs:times[0].sort((a,b)=>a-b)[4],afterMedianMs:times[1].sort((a,b)=>a-b)[4],equivalent:true});
  </script>`;
  writeFileSync(dir+'/browser-benchmark.html',html);
  const result=spawnSync(chrome,['--headless=new','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-sync','--disable-extensions','--user-data-dir='+dir+'/browser-profile','--dump-dom',pathToFileURL(dir+'/browser-benchmark.html').href],{encoding:'utf8',maxBuffer:64*1024*1024,timeout:50000,windowsHide:true});
  assert.equal(result.status,0,result.error?.message);
  const match=result.stdout.match(/<pre id="result">([^<]+)<\/pre>/);assert.ok(match,'Chrome did not finish the pipeline');
  const metrics=JSON.parse(match[1]);assert.equal(metrics.rows,15975);assert.equal(metrics.equivalent,true);
  writeFileSync(dir+'/browser-measurements.json',JSON.stringify(metrics,null,2));console.log(JSON.stringify(metrics));
});
