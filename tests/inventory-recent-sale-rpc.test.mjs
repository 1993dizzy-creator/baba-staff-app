import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {nativeInventoryPostgres} from './helpers/native-postgres-lifecycle.mjs';
import {loadTs,baseSql,pgDataApi,installData} from './helpers/inventory-history-fixture.mjs';
import * as core from '../lib/inventory/stock-check-status-core.ts';
import {addStoreDays} from '../lib/store-settings/business-time-core.ts';
const root=resolve('.local/db-perf-03c'),file='supabase/migrations/20261129120855_inventory_recent_sale_deduction_item_ids_v1.sql';
const name='inventory_recent_sale_deduction_item_ids_v1',day='2026-11-28',from=addStoreDays(day,-60);
const oldSource=execFileSync('git',['show','781d98eb:lib/inventory/stock-check-status-server.ts'],{encoding:'utf8'});
const helperPath='lib/inventory/stock-check-status-server.ts';
function seed(n=823,count=554){return {ids:Array.from({length:count},(_,i)=>i+1),inventory:[],inventory_keg_sessions:[],inventory_logs:[
  ...Array.from({length:n},(_,i)=>({id:i+1,item_id:i%47+1,reason:'sale_deduction',source:'pos_sales',business_date:day,created_at:day+'T12:00:00Z'})),
  ...Array.from({length:count},(_,i)=>({id:1000000+i,item_id:i+1,reason:'stock_check',source:'manual',business_date:addStoreDays(day,i%3===0?-7:-6),created_at:day+'T12:00:00Z'}))]};}
function statusApp(client,ids,{before=false,missing=false,error=null,malformed=null,denied=false}={}){
  const base=pgDataApi(client),attempts=[];let businessCalls=0;
  const db={...base,rpc(n,args){attempts.push({name:n,args});
    if(n===name&&missing)return Promise.resolve({data:null,error:{code:'PGRST202',message:`Could not find the function public.${name}(p_item_ids) in the schema cache`}});
    if(n===name&&error)return Promise.resolve({data:null,error});
    if(n===name&&malformed)return Promise.resolve({data:malformed,error:null});
    return base.rpc(n,args);
  }};
  const helper=loadTs(before?oldSource:readFileSync(helperPath,'utf8'),{
    '@/lib/inventory/inventory-business-time':{resolveInventoryBusinessDate:async()=>{businessCalls++;return {businessDate:day}}},
    '@/lib/inventory/stock-check-status-core':core,'@/lib/store-settings/business-time-core':{addStoreDays}
  });
  const deps={'next/server':{NextResponse:{json:Response.json}},'@supabase/supabase-js':{createClient:()=>db},'@/lib/auth/server-auth':{getAuthenticatedActor:async()=>denied?{ok:false,status:401,code:'UNAUTHENTICATED'}:{ok:true,actor:{id:1,role:'owner'}}},'@/lib/inventory/stock-check-status-server':helper};
  const route=loadTs(readFileSync('app/api/inventory/items/status/route.ts','utf8'),deps);
  const empty={select(){return empty},eq(){return empty},in(){return empty},order(){return empty},then(r){return Promise.resolve({data:[],error:null}).then(r)}};
  const bootDb={...db,from:t=>t.startsWith('business_')?empty:db.from(t)};
  const bootDeps={...deps,'@supabase/supabase-js':{createClient:()=>bootDb},'@/lib/inventory/items-server':{fetchInventoryItems:async()=>ids.map(id=>({id,is_active:true})),buildInventoryItemsResponse:({items})=>items,getInventoryKegCandidateIds:()=>[],fetchActiveKegTrackingMappings:async()=>[],canToggleInventoryItemActiveStatus:()=>true},'@/lib/inventory/keg-progress':{fetchKegProgressByItemId:async()=>new Map()},'@/lib/partners/select-options':{PARTNER_OPTION_COLUMNS:'id',PARTNER_SUBTYPE_EMOJI_COLUMNS:'id',partnerSelectOptions:()=>[]}};
  const boot=loadTs(readFileSync('lib/inventory/bootstrap-server.ts','utf8'),bootDeps);
  const routes={json:loadTs(readFileSync('app/api/inventory/bootstrap/route.ts','utf8'),{...bootDeps,'@/lib/inventory/bootstrap-server':boot}),stream:loadTs(readFileSync('app/api/inventory/bootstrap-stream/route.ts','utf8'),{...bootDeps,'@/lib/inventory/bootstrap-server':boot})};
  return {db,attempts,helper,get businessCalls(){return businessCalls},async run(input=ids){const start=performance.now(),response=await route.POST(new Request('http://isolated/status',{method:'POST',body:JSON.stringify({itemIds:input})}));return {status:response.status,body:await response.json(),ms:performance.now()-start}},async bootstrap(kind){const response=await routes[kind].GET(new Request('http://isolated/bootstrap')),text=await response.text();return {status:response.status,body:kind==='json'?JSON.parse(text):text.trim().split('\n').map(line=>{const o=JSON.parse(line);delete o.timing;return o})}}};
}
const summary=app=>({sqlRequests:app.db.reads.length,businessCalls:app.businessCalls,returnedRows:app.db.reads.reduce((s,r)=>s+r.rows,0),bytes:app.db.reads.reduce((s,r)=>s+r.bytes,0),saleRows:app.db.reads.filter(r=>r.table===name||r.table==='inventory_logs').reduce((s,r)=>s+r.rows,0),saleBytes:app.db.reads.filter(r=>r.table===name||r.table==='inventory_logs').reduce((s,r)=>s+r.bytes,0)});

test('03C-2 native PostgreSQL RPC + actual status/Bootstrap helpers',{timeout:120000},async t=>{
  mkdirSync(root,{recursive:true});const cwd=process.cwd();process.chdir(root);let cluster;
  try{cluster=await nativeInventoryPostgres({testContext:t});}finally{process.chdir(cwd);}
  const d=new cluster.Database();await d.exec(baseSql);
  for(const f of ['202607050003_add_inventory_sale_deduction_log_index.sql','202607050002_add_inventory_stock_check_log_index.sql','202608140001_add_inventory_latest_stock_checks_rpc.sql'])await d.exec(readFileSync('supabase/migrations/'+f,'utf8'));
  const service=await cluster.connect(d.name);await service.query('set role service_role');let data=seed();await installData(d.client,data);
  const old=await statusApp(service,data.ids,{before:true}).run();
  await t.test('not installed: 03B-2 full paging still works, single probe for all 500-ID chunks',async()=>{
    const a=statusApp(service,data.ids),result=await a.run();assert.deepEqual(result.body,old.body);assert.equal(a.attempts.filter(a=>a.name===name).length,1);assert.equal(a.db.reads.filter(r=>r.table==='inventory_logs').length,2);
  });
  await d.exec(readFileSync(file,'utf8'));
  await t.test('installed: exact status and inclusive 60-day/7-day boundaries; unrelated/future/null logs excluded',async()=>{
    const additions=[{item_id:48,business_date:from},{item_id:49,business_date:addStoreDays(from,-1)},{item_id:50,business_date:addStoreDays(day,1)},{item_id:51,business_date:null},{item_id:52,business_date:day,source:'other'},{item_id:53,business_date:day,reason:'stock_check'}].map((r,i)=>({id:2000000+i,reason:'sale_deduction',source:'pos_sales',created_at:day+'T01:00:00Z',...r}));
    data.inventory_logs.push(...additions);await installData(d.client,data);
    const a=statusApp(service,data.ids,{before:true}),b=statusApp(service,data.ids),c=statusApp(service,data.ids,{missing:true});
    const before=await a.run(),after=await b.run(),fallback=await c.run();assert.deepEqual(after.body,before.body);assert.deepEqual(fallback.body,after.body);
    const ids=(await service.query(`select * from public.${name}($1,$2,$3)`,[data.ids.slice(0,500),from,day])).rows.map(r=>Number(r.item_id));
    assert.deepEqual(ids,[...Array.from({length:47},(_,i)=>i+1),48]);assert.equal(b.businessCalls,1);assert.equal(b.db.reads.filter(r=>r.table==='inventory_logs').length,0);
    assert.equal(after.body.statusMap['1'].daysSinceStockCheck,7);assert.equal(after.body.statusMap['1'].needsStockCheck,false);
    assert.equal(after.body.statusMap['49'].needsStockCheck,true); // 49 is a seven-day item without recent valid sales.
  });
  await t.test('1,001–15,001 deductions: late-only IDs complete in RPC and unapplied fallback, no per-item requests',async()=>{
    for(const count of [0,499,500,501,1000,1001,2501,15001]){
      const f=seed(count);if(count>1000)f.inventory_logs[count-1].item_id=500;await installData(d.client,f);
      const a=statusApp(service,f.ids,{before:true}),b=statusApp(service,f.ids),c=statusApp(service,f.ids,{missing:true});
      const before=await a.run(),after=await b.run(),fallback=await c.run();assert.equal(after.status,200);assert.deepEqual(after.body,before.body);assert.deepEqual(fallback.body,after.body);
      assert.equal(b.attempts.filter(a=>a.name===name).length,2);assert.equal(b.db.reads.filter(r=>r.table==='inventory_logs').length,0);assert.equal(b.db.reads.filter(r=>r.table===name).reduce((s,r)=>s+r.rows,0),count===0?0:count>1000?48:47);
    }
  });
  await t.test('DB timeout/read/privilege/internal-function error: explicit failure, zero legacy retry; auth/empty inputs read nothing',async()=>{
    const saved=console.error;console.error=()=>{};
    try {for(const error of [{code:'57014',message:'statement timeout'},{code:'42501',message:'permission denied'},{code:'42883',message:'function public.internal_dependency() does not exist'}]){
      const a=statusApp(service,[1],{error});assert.equal((await a.run()).status,500);assert.equal(a.db.reads.filter(r=>r.table==='inventory_logs').length,0);assert.equal(a.attempts.filter(a=>a.name===name).length,1);
    }
    for(const malformed of [[{item_id:2}],[{item_id:1},{item_id:1}],[{item_id:null}]])assert.equal((await statusApp(service,[1],{malformed}).run()).status,500);
    }finally{console.error=saved;}
    const denied=statusApp(service,[1],{denied:true});assert.equal((await denied.run()).status,401);assert.equal(denied.attempts.length,0);assert.equal(denied.businessCalls,0);
    const empty=statusApp(service,[]);assert.equal((await empty.run()).status,200);assert.equal(empty.db.reads.length,0);assert.equal(empty.businessCalls,0);
  });
  await t.test('existing Bootstrap JSON and stream protocol match both applied and absent DB; status failure preserves stream items then error',async()=>{
    const f=seed(15001);f.inventory_logs[15000].item_id=500;await installData(d.client,f);
    for(const kind of ['json','stream']){
      const a=statusApp(service,f.ids,{before:true}),b=statusApp(service,f.ids),c=statusApp(service,f.ids,{missing:true});
      const before=await a.bootstrap(kind),after=await b.bootstrap(kind),fallback=await c.bootstrap(kind);assert.equal(after.status,200);assert.deepEqual(after.body,before.body);assert.deepEqual(fallback.body,after.body);assert.equal(b.businessCalls,1);
    }
    const saved=console.error;console.error=()=>{};try{
      const a=statusApp(service,f.ids,{error:{code:'57014',message:'timeout'}});assert.equal((await a.bootstrap('json')).status,500);
      const b=statusApp(service,f.ids,{error:{code:'57014',message:'timeout'}}),events=(await b.bootstrap('stream')).body;assert.equal(events[0].type,'items');assert.equal(events.at(-1).type,'error');
    }finally{console.error=saved;}
  });
  await t.test('actual direct-call ACL, input bounds, invoker/STABLE/search_path, source hash and READ ONLY',async()=>{
    const signature=name+'(bigint[],date,date)',f=(await d.query('select prosecdef,provolatile,proconfig from pg_proc where oid=$1::regprocedure',[signature])).rows[0];assert.equal(f.prosecdef,false);assert.equal(f.provolatile,'s');assert.ok(f.proconfig.includes('search_path=pg_catalog, public'));
    for(const role of ['anon','authenticated']){await d.query('set role '+role);await assert.rejects(d.query(`select * from public.${name}(array[1::bigint],date '2026-09-29',date '2026-11-28')`),{code:'42501'});await d.query('reset role');}
    const hash=async()=>(await d.query("select md5(string_agg(to_jsonb(l)::text,',' order by id)) h from public.inventory_logs l")).rows[0].h,before=await hash();
    for(const args of [[null,from,day],[[1,null],from,day],[[0],from,day],[Array(501).fill(1),from,day],[[1],null,day],[[1],day,from],[[1],addStoreDays(from,-1),day],[[9007199254740992],from,day],[[1],'infinity','infinity']])await assert.rejects(d.query(`select * from public.${name}($1,$2,$3)`,args),{code:'22023'});
    await service.query('begin read only');assert.equal((await service.query(`select * from public.${name}(array[]::bigint[],$1,$2)`,[from,day])).rows.length,0);await service.query(`select * from public.${name}(array[1,1]::bigint[],$1,$2)`,[from,day]);await service.query('commit');assert.equal(await hash(),before);
  });
  await t.test('823→47 rows: native RPC and status measurements, existing partial index plan, no new index',async()=>{
    const f=seed();await installData(d.client,f);const a=statusApp(service,f.ids,{before:true}),b=statusApp(service,f.ids),before=await a.run(),after=await b.run();assert.deepEqual(after.body,before.body);
    assert.equal(summary(a).saleRows,823);assert.equal(summary(b).saleRows,47);assert.equal(summary(a).saleBytes,12186);assert.equal(summary(b).saleBytes,699);
    const sql=readFileSync(file,'utf8').match(/return query([\s\S]*?);/)[1].replaceAll('p_item_ids','$1::bigint[]').replaceAll('p_from_business_date','$2::date').replaceAll('p_through_business_date','$3::date');
    const plan=(await d.query('explain (analyze,buffers,format json) '+sql,[f.ids.slice(0,500),from,day])).rows[0]['QUERY PLAN'][0];
    await d.query("insert into public.inventory_logs(id,item_id,reason,source,business_date) select 3000000+i,i%554+1,'purchase','manual',$1::date from generate_series(1,100000) i",[day]);
    await d.query('analyze public.inventory_logs');
    const selectivePlan=(await d.query('explain (analyze,buffers,format json) '+sql,[f.ids.slice(0,500),from,day])).rows[0]['QUERY PLAN'][0];
    assert.ok(JSON.stringify(selectivePlan).includes('inventory_logs_sale_deduction_item_business_date_idx'));
    const metrics={kind:'actual PostgreSQL 17.6 + local data API adapter; one sample; business-date resolver stubbed once; no production timing',before:{...summary(a),serverMs:before.ms},after:{...summary(b),serverMs:after.ms},statusEqual:true,plan,selectivePlan};
    writeFileSync(resolve(root,'sale-rpc-measurements.json'),JSON.stringify(metrics,null,2));console.log(JSON.stringify(metrics));
  });
});
