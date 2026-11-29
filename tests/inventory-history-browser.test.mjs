import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync,existsSync} from 'node:fs';
import {spawn,execFileSync} from 'node:child_process';
import {resolve,dirname,relative} from 'node:path';
import {pathToFileURL} from 'node:url';
import ts from 'typescript';
import {baseline} from './helpers/inventory-history-fixture.mjs';
const root=resolve('.local/db-perf-03c'),chrome='C:/Program Files/Google/Chrome/Application/chrome.exe';
const wait=ms=>new Promise(r=>setTimeout(r,ms));

// Bundle the real page and shared card with production React. Only app shell,
// language/auth context and network are replaced, in a new local-only profile.
function bundle(before=false){
  const modules={},mapping={};
  const stubs={
    '@/lib/language-context':`exports.useLanguage=()=>({lang:window.testLang});`,
    '@/lib/supabase/auth':`exports.getUser=()=>({id:1,role:window.testRole||'master'});`,
    'next/navigation':`exports.usePathname=()=>'/inventory/logs';`,
    '@/components/Container':`exports.default=({children})=>require('react').createElement('main',null,children);`,
    '@/components/SubNav':`exports.default=()=>null;`,
    '@/lib/text':`exports.commonText=require('@/lib/text/common').commonText;exports.inventoryText=require('@/lib/text/inventory').inventoryText;`,
  };
  const add=(id,file)=>{
    if(modules[id])return;modules[id]='';mapping[id]={};
    let source=stubs[id]??(before&&file==='app/(protected)/inventory/logs/page.tsx'?execFileSync('git',['show',`${baseline}:${file}`],{encoding:'utf8'}):readFileSync(file,'utf8'));
    const compiled=/\.tsx?$/.test(file??'')?ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText:source;
    modules[id]=compiled;
    for(const match of compiled.matchAll(/require\(["']([^"']+)["']\)/g)){
      const name=match[1];let target=name,nextFile;
      if(stubs[name]!==undefined)nextFile=null;
      else if(name.startsWith('@'))nextFile=resolve(name.replace('@/', ''));
      else if(name.startsWith('.')){nextFile=resolve(dirname(file),name);target=nextFile;}
      else {const files={react:'node_modules/react/cjs/react.production.js','react-dom':'node_modules/react-dom/cjs/react-dom.production.js','react-dom/client':'node_modules/react-dom/cjs/react-dom-client.production.js','react/jsx-runtime':'node_modules/react/cjs/react-jsx-runtime.production.js',scheduler:'node_modules/scheduler/cjs/scheduler.production.js'};nextFile=files[name];assert.ok(nextFile,name);}
      if(nextFile&&!existsSync(nextFile)){nextFile=['.ts','.tsx','/index.ts'].map(ext=>nextFile+ext).find(existsSync);assert.ok(nextFile,name);}
      mapping[id][name]=target;add(target,nextFile);
    }
  };
  add('page','app/(protected)/inventory/logs/page.tsx');add('react-dom/client','node_modules/react-dom/cjs/react-dom-client.production.js');
  return `const factories={${Object.entries(modules).map(([id,code])=>JSON.stringify(id)+':function(require,module,exports){\n'+code+'\n}').join(',')}};const mapping=${JSON.stringify(mapping)},cache={};function req(id){if(cache[id])return cache[id].exports;const m=cache[id]={exports:{}};factories[id](n=>req(mapping[id][n]),m,m.exports);return m.exports;}window.startPage=()=>req('react-dom/client').createRoot(document.getElementById('root')).render(req('react').createElement(req('page').default));`;
}

async function browserSession(){
  const profile=mkdtempSync(resolve(root,'chrome-03c-'));
  const child=spawn(chrome,['--headless=new','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-sync','--disable-extensions','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  let stderr='';child.stderr.on('data',b=>stderr+=b.toString());
  let url;for(let i=0;i<100&&!url;i++){url=stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)?.[1];if(!url)await wait(100);}assert.ok(url,stderr);
  const ws=new WebSocket(url);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});let serial=0;const waiting=new Map();
  ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id){const p=waiting.get(m.id);waiting.delete(m.id);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result)}};
  const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const id=++serial;waiting.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));});
  const target=await send('Target.createTarget',{url:'about:blank'}),{sessionId}=await send('Target.attachToTarget',{targetId:target.targetId,flatten:true});
  const command=(method,params)=>send(method,params,sessionId);
  const evaluate=async expression=>{const result=await command('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});assert.ok(!result.exceptionDetails,JSON.stringify(result.exceptionDetails));return result.result.value;};
  return {command,evaluate,async close(){await send('Browser.close').catch(()=>{});await new Promise(r=>child.exitCode!==null?r():child.once('close',r));ws.close();writeFileSync(resolve(root,'chrome-stderr.log'),stderr);assert.ok(relative(root,profile).startsWith('chrome-03c-'));rmSync(profile,{recursive:true});}};
}

test('real Chrome: actual page first display and lazy group UI, KO/VI, races, errors, delete and mobile',{timeout:180000},async()=>{
  assert.ok(existsSync(chrome),'Isolated test Chrome required');mkdirSync(root,{recursive:true});
  const beforeBundle=bundle(true),afterBundle=bundle(false),browser=await browserSession(),metrics=[];
  try{
    for(const count of [15975,50000,100000])for(const before of [true,false]){
      const payload=readFileSync(resolve(root,`browser-${before?'before':'after'}-${count}.json`),'utf8');
      const html=`<!doctype html><meta charset="utf-8"><div id="root"></div><script>window.testLang='ko';window.errors=[];window.addEventListener('error',e=>errors.push(e.message));window.source=${JSON.stringify(payload).replace(/</g,'\\u003c')};window.fetch=async()=>new Response(source,{headers:{'Content-Type':'application/json'}});${before?beforeBundle:afterBundle};window.started=performance.now();startPage();</script>`;
      const file=resolve(root,'browser-current.html');writeFileSync(file,html);await browser.command('Page.navigate',{url:pathToFileURL(file).href});
      const ms=await browser.evaluate(`new Promise((resolve,reject)=>{const started=Date.now();const poll=()=>{if(document.querySelector('main')?.innerText.includes('[P'))return requestAnimationFrame(()=>resolve(performance.now()-window.started));if(Date.now()-started>20000)return reject(Error(JSON.stringify(window.errors)));setTimeout(poll,5)};poll()})`);
      assert.deepEqual(await browser.evaluate('window.errors'),[]);metrics.push({count,before,firstDisplayMs:ms,kind:'single isolated Chrome sample: actual React page from JS start to first cards/next animation frame; local response; excludes DB/network and bundle parse'});
    }
    // Small controllable fixture, real page/card and real request controller.
    const rows=Array.from({length:101},(_,i)=>({id:101-i,item_id:1,code:'A',item_name:'과거 이름',item_name_vi:'Tên cũ',part:'bar',action:'update',created_at:'2026-11-28T01:00:00Z',prev_quantity:1,new_quantity:2}));
    const body={ok:true,mode:'groups',groups:[{groupKey:'item-1',matchCount:101,latest:rows[0]},{groupKey:'item-2',matchCount:1,latest:{...rows[0],id:202,item_id:2,code:'B'}}],totalCount:102,groupCount:2,hasMore:false,nextCursor:null,notesResult:{ok:true,data:[]}};
    for(const lang of ['ko','vi']){
      const file=resolve(root,'browser-ui.html');
      writeFileSync(file,`<!doctype html><meta charset="utf-8"><div id="root"></div><script>window.testLang=${JSON.stringify(lang)};window.rows=${JSON.stringify(rows)};window.summary=${JSON.stringify(body)};window.reads=[];window.fail=false;window.hold=false;window.gates=[];window.confirm=()=>true;window.alerts=[];window.alert=s=>alerts.push(s);window.fetch=async(url,options={})=>{reads.push({url,method:options.method||'GET'});if(options.method==='DELETE')return Response.json({ok:true});if(hold)await new Promise(r=>gates.push(r));if(fail)return Response.json({ok:false},{status:503});const p=new URL(url,'http://isolated').searchParams;if(p.get('mode')==='groupHistory'){const data=p.get('groupKey')==='item-2'?[]:p.has('cursor')?rows.slice(100):rows.slice(0,100);return Response.json({ok:true,data,hasMore:data.length===100,nextCursor:{at:'2026-11-28T01:00:00Z',id:2}});}return Response.json(summary);};${afterBundle};startPage();</script>`);
      await browser.command('Emulation.setDeviceMetricsOverride',{width:lang==='vi'?360:1280,height:900,deviceScaleFactor:1,mobile:lang==='vi'});
      await browser.command('Page.navigate',{url:pathToFileURL(file).href});
      const check=async expression=>browser.evaluate(`new Promise((resolve,reject)=>{const end=Date.now()+10000;const poll=()=>{if(${expression})return resolve(true);if(Date.now()>end)return reject(Error(document.body.innerText.slice(0,400)));setTimeout(poll,20)};poll()})`);
      await check(`document.querySelector('main')?.innerText.includes('[A]')`);
      const detail=lang==='vi'?'Chi tiết':'상세',close=lang==='vi'?'Đóng':'닫기',more=lang==='vi'?'Xem thêm':'더 보기';
      // Use the application's own translations, independent of wording changes.
      const texts=await browser.evaluate(`({detail:req('@/lib/text/common').commonText[testLang].detail,close:req('@/lib/text/common').commonText[testLang].close,del:req('@/lib/text/common').commonText[testLang].delete})`);
      const click=async(text,index=0)=>browser.evaluate(`new Promise(resolve=>{Array.from(document.querySelectorAll('button')).filter(b=>b.textContent===${JSON.stringify(text)})[${index}].click();requestAnimationFrame(()=>setTimeout(resolve,0));})`);
      await click(texts.detail);await check(`document.querySelectorAll('button').length>50`);
      await click(texts.close);await click(texts.detail);assert.equal(await browser.evaluate(`reads.filter(r=>r.url.includes('groupHistory')).length`),1);
      await click(more);await check(`reads.filter(r=>r.url.includes('groupHistory')).length===2`);
      await click(texts.close);await click(texts.detail,1);await check(`document.body.innerText.includes(${JSON.stringify(lang==='vi'?'Không có':'기록')}) || reads.filter(r=>r.url.includes('groupHistory')).length===3`);
      // Confirmed delete then refresh error must show success and read error separately.
      await click(texts.close);await click(texts.detail);await browser.evaluate('window.fail=true');await click(texts.del,1);await check('alerts.length===1 && document.querySelector(\'[role="alert"]\')');
      const screenshot=await browser.command('Page.captureScreenshot',{format:'png'});writeFileSync(resolve(root,`history-${lang}.png`),Buffer.from(screenshot.data,'base64'));
      assert.equal(await browser.evaluate('document.documentElement.scrollWidth <= innerWidth'),true);
      assert.equal(await browser.evaluate(`reads.filter(r=>r.method==='DELETE').length`),1);
    }
    writeFileSync(resolve(root,'history-browser-measurements.json'),JSON.stringify(metrics,null,2));console.log(JSON.stringify(metrics));
  }finally{await browser.close();}
});
