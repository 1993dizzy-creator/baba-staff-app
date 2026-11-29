import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import ts from 'typescript';
import {PGlite} from '@electric-sql/pglite';
import * as core from '../lib/inventory/stock-check-status-core.ts';
import {addStoreDays} from '../lib/store-settings/business-time-core.ts';
const evidenceDir=process.env.BABA_INVENTORY_EVIDENCE_DIR || '.local/db-perf-03b';
const baseline='00ab492b42e5f099e759442141697858d7724d9a',path='lib/inventory/stock-check-status-server.ts',day='2026-11-28';
const oldSource=execFileSync('git',['show',`${baseline}:${path}`],{encoding:'utf8'});
function load(source,deps){const m={exports:{}};const code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;new Function('require','module','exports',code)(name=>{if(name==='server-only')return {};assert.ok(name in deps,name);return deps[name]},m,m.exports);return m.exports}
function fixture(count=823,items=554){
  return {ids:Array.from({length:items},(_,i)=>i+1),logs:Array.from({length:count},(_,i)=>({id:i+1,item_id:i%47+1,reason:'sale_deduction',source:'pos_sales',business_date:day,created_at:day+'T12:00:00Z'})),checks:Array.from({length:items},(_,i)=>({item_id:i+1,last_stock_check_date:i%3===0?addStoreDays(day,-7):addStoreDays(day,-6)}))};
}
function app(data,{before=false,failPage=null,failStockChecks=false,denied=false,dayValue=day,sqlPage=null}={}){
  const calls=[];let currentDay=dayValue;
  const record=(name,result,args)=>{calls.push({name,args,rows:Array.isArray(result.data)?result.data.length:result.data==null?0:1,bytes:Buffer.byteLength(JSON.stringify(result.data))});return result};
  const db={from(table){
    let from=0,to=999,columns='*';const filters=[],criteria=[];
    const q={select(s){columns=s;return q},order(){return q},in(k,v){filters.push(r=>v.includes(r[k]));criteria.push([k,'in',v]);return q},eq(k,v){filters.push(r=>r[k]===v);criteria.push([k,'eq',v]);return q},gte(k,v){filters.push(r=>r[k]>=v);criteria.push([k,'gte',v]);return q},lte(k,v){filters.push(r=>r[k]<=v);criteria.push([k,'lte',v]);return q},range(a,b){from=a;to=b;return q},then(ok,bad){return Promise.resolve().then(async()=>{
      let result;
      if(table==='inventory_logs'&&from===failPage)result={data:null,error:{code:'TEST_READ_FAILED'}};
      else if(table==='inventory_logs'&&sqlPage)result=await sqlPage({from,to,criteria});
      else{const rows=table==='inventory_logs'?data.logs:[];result={data:rows.filter(r=>filters.every(f=>f(r))).sort((a,b)=>a.id-b.id).slice(from,to+1).map(row=>Object.fromEntries(columns.split(',').map(k=>[k.trim(),row[k.trim()]]))),error:null};}
      return record(table,result,{from,to,columns,criteria});
    }).then(ok,bad)}};return q;
  },rpc(name,args){if(name==='inventory_recent_sale_deduction_item_ids_v1')return Promise.resolve(record(name,{data:null,error:{code:'PGRST202',message:'Could not find the function public.inventory_recent_sale_deduction_item_ids_v1(p_item_ids) in the schema cache'}},args));assert.equal(name,'inventory_latest_stock_checks_v1');return Promise.resolve(record(name,failStockChecks?{data:null,error:{code:'TEST_STOCK_CHECK_FAILED'}}:{data:data.checks.filter(row=>args.p_item_ids.includes(Number(row.item_id))),error:null},args));}};
  const helper=load(before?oldSource:readFileSync(path,'utf8'),{'@/lib/inventory/rpc-availability':load(readFileSync('lib/inventory/rpc-availability.ts','utf8'),{}),'@/lib/inventory/inventory-business-time':{resolveInventoryBusinessDate:async()=>{record('business_date',{data:currentDay,error:null},{});return {businessDate:currentDay,source:'configured'}}},'@/lib/inventory/stock-check-status-core':core,'@/lib/store-settings/business-time-core':{addStoreDays}});
  const deps={'next/server':{NextResponse:{json:Response.json}},'@supabase/supabase-js':{createClient:()=>db},'@/lib/auth/server-auth':{getAuthenticatedActor:async()=>denied?{ok:false,code:'UNAUTHENTICATED',status:401}:{ok:true,actor:{id:1,role:'owner'}}},'@/lib/inventory/stock-check-status-server':helper};
  const route=load(readFileSync('app/api/inventory/items/status/route.ts','utf8'),deps);
  const bootstrap=load(readFileSync('lib/inventory/bootstrap-server.ts','utf8'),{...deps,'@/lib/inventory/items-server':{fetchInventoryItems:async()=>data.ids.map(id=>({id,is_active:true})),buildInventoryItemsResponse:({items})=>items,getInventoryKegCandidateIds:()=>[],fetchActiveKegTrackingMappings:async()=>[]},'@/lib/inventory/keg-progress':{fetchKegProgressByItemId:async()=>new Map()},'@/lib/partners/select-options':{PARTNER_OPTION_COLUMNS:'id,name',PARTNER_SUBTYPE_EMOJI_COLUMNS:'id,emoji',partnerSelectOptions:()=>[]}});
  const bootDeps={...deps,'@/lib/inventory/bootstrap-server':bootstrap,'@/lib/inventory/items-server':{canToggleInventoryItemActiveStatus:()=>true}};
  const json=load(readFileSync('app/api/inventory/bootstrap/route.ts','utf8'),bootDeps),stream=load(readFileSync('app/api/inventory/bootstrap-stream/route.ts','utf8'),bootDeps);
  return {calls,helper,db,setDay(value){currentDay=value},async run(ids=data.ids){const start=performance.now(),response=await route.POST(new Request('http://isolated/status',{method:'POST',body:JSON.stringify({itemIds:ids})})),body=await response.json();return {status:response.status,body,ms:performance.now()-start}},async boot(streaming=false){const response=await (streaming?stream:json).GET(new Request('http://isolated/bootstrap'));const text=await response.text();return {status:response.status,body:streaming?text.trim().split('\n').map(line=>{const result=JSON.parse(line);delete result.timing;return result}):JSON.parse(text)}},summary(){return {requests:calls.length,returnedRows:calls.reduce((s,c)=>s+c.rows,0),returnedJsonBytes:calls.reduce((s,c)=>s+c.bytes,0),salePages:calls.filter(c=>c.name==='inventory_logs').length,stockCheckRpcs:calls.filter(c=>c.name==='inventory_latest_stock_checks_v1').length}}};
}
function expected(data,currentDay=day,ids=data.ids){return core.buildInventoryStatusByItemId({itemIds:ids,currentBusinessDate:currentDay,saleDeductionActiveItemIds:new Set(data.logs.filter(r=>ids.includes(r.item_id)&&r.reason==='sale_deduction'&&r.source==='pos_sales'&&r.business_date>=addStoreDays(currentDay,-60)&&r.business_date<=currentDay).map(r=>r.item_id)),latestStockChecks:data.checks})}

for(const count of [0,499,500,501,1000,1001,2501,15001])test(`bulk existence complete across 500/1000 boundary: ${count}`,async()=>{
  const data=fixture(count,554);
  // Put a previously unseen active item beyond the old server cap.
  if(count>1000){data.logs.at(-1).item_id=500;data.checks.find(r=>r.item_id===500).last_stock_check_date=addStoreDays(day,-7);}
  const a=app(data,{before:true}),b=app(data),old=await a.run(),next=await b.run();assert.equal(next.status,200);
  assert.deepEqual(next.body.statusMap,Object.fromEntries(expected(data)));
  if(count<=1000)assert.deepEqual(next.body,old.body);
  else{assert.equal(old.body.statusMap['500'].needsStockCheck,true);assert.equal(next.body.statusMap['500'].needsStockCheck,false);}
  assert.equal(b.calls.filter(c=>c.name==='inventory_latest_stock_checks_v1').length,2);
});

test('all requested items already proved: stop without downloading further duplicates; no per-item queries',async()=>{
  const data=fixture(15000,47),a=app(data,{before:true}),b=app(data),old=await a.run(),next=await b.run();
  assert.deepEqual(next.body,old.body);assert.equal(b.summary().salePages,1);
  assert.equal(b.calls.find(c=>c.name==='inventory_logs').rows,1000);assert.equal(b.calls.find(c=>c.name==='inventory_logs').args.criteria.find(r=>r[0]==='item_id')[2].length,47);
  assert.equal(a.calls.find(c=>c.name==='inventory_logs').rows,1000);
  mkdirSync(evidenceDir,{recursive:true});writeFileSync(evidenceDir+'/status-existence-stop.json',JSON.stringify({kind:'memory transport; all 47 requested IDs proved, not a DISTINCT query',matchingLogs:15000,requestedItems:47,before:a.summary(),after:b.summary(),equivalent:true},null,2));
});

test('inclusive 60-day range, next-day refresh, 7-day stock check, null/legacy checks and source filters stay unchanged',async()=>{
  const data=fixture(0,6),from=addStoreDays(day,-60);
  data.logs=[{id:1,item_id:1,reason:'sale_deduction',source:'pos_sales',business_date:from},{id:2,item_id:2,reason:'sale_deduction',source:'pos_sales',business_date:addStoreDays(from,-1)},{id:3,item_id:3,reason:'sale_deduction',source:'pos_sales',business_date:addStoreDays(day,1)},{id:4,item_id:4,reason:'stock_check',source:'pos_sales',business_date:day},{id:5,item_id:5,reason:'sale_deduction',source:'edit_form',business_date:day}];
  data.logs.push({id:6,item_id:6,reason:'sale_deduction',source:'pos_sales',business_date:null});
  data.checks=[{item_id:1,last_stock_check_date:null},{item_id:2,last_stock_check_date:addStoreDays(day,-7)},{item_id:3,last_stock_check_date:addStoreDays(day,-6)},{item_id:4,last_stock_check_date:null},{item_id:5,last_stock_check_date:addStoreDays(day,1)}];
  const r=app(data);assert.deepEqual((await r.run()).body.statusMap,Object.fromEntries(expected(data)));
  r.setDay(addStoreDays(day,1));assert.deepEqual((await r.run()).body.statusMap,Object.fromEntries(expected(data,addStoreDays(day,1))));
  assert.equal(r.calls.filter(c=>c.name==='business_date').length,2);
  assert.deepEqual(await r.helper.fetchInventoryStatusByItemId({supabase:r.db,itemIds:[]}),new Map());
});

test('auth and later-page failure return explicit errors, never a partial status map',async()=>{
  const data=fixture(2501),denied=app(data,{denied:true});assert.equal((await denied.run()).status,401);assert.equal(denied.calls.length,0);
  const empty=app(data);assert.deepEqual((await empty.run([])).body,{ok:true,statusMap:{}});assert.equal(empty.calls.length,0);
  const log=console.error;console.error=()=>{};
  try{for(const from of [0,1000,2000]){const r=app(data,{failPage:from}),result=await r.run();assert.equal(result.status,500);assert.equal(result.body.error,'inventory_status_load_failed');assert.ok(!result.body.statusMap);}
    assert.equal((await app(data,{failStockChecks:true}).run()).status,500);
    assert.equal((await app(data,{failPage:1000}).boot()).status,500);
    const stream=await app(data,{failPage:1000}).boot(true);assert.equal(stream.status,200);assert.deepEqual(stream.body.map(r=>r.type),['items','error']);assert.equal(stream.body[1].code,'inventory_bootstrap_enrichment_failed');
  }
  finally{console.error=log}
});

for(const streaming of [false,true])test(`bootstrap ${streaming?'stream':'JSON'}: existing status and protocol match`,async()=>{
  const data=fixture(),a=app(data,{before:true}),b=app(data),old=await a.boot(streaming),next=await b.boot(streaming);
  assert.equal(next.status,200);assert.deepEqual(next.body,old.body);
  if(streaming)assert.deepEqual(next.body.map(r=>r.type),['items','enrichment','complete']);
  assert.equal(b.summary().stockCheckRpcs,a.summary().stockCheckRpcs);
});

test('823-row / 47-active-item fixture: honest request/row/byte tradeoff and identical status',async()=>{
  const data=fixture(),times=[[],[]];let old,next;
  const a=app(data,{before:true}),b=app(data);await a.run();await b.run();
  for(let i=0;i<9;i++){
    if(i%2){next=await b.run();old=await a.run()}else{old=await a.run();next=await b.run()}
    assert.deepEqual(next.body,old.body);times[0].push(old.ms);times[1].push(next.ms);
  }
  const x=app(data,{before:true}),y=app(data);await x.run();await y.run();
  const results={baseline,kind:'memory Data API transport, cap=1000; NOT PostgreSQL/production timing',matchingLogs:823,uniqueActiveItems:47,requestedItems:554,samples:9,before:{...x.summary(),medianMs:times[0].sort((a,b)=>a-b)[4]},after:{...y.summary(),medianMs:times[1].sort((a,b)=>a-b)[4]},responseBytes:Buffer.byteLength(JSON.stringify(next.body)),equivalent:true};
  assert.equal(results.after.salePages,2);assert.equal(results.before.salePages,2);
  mkdirSync(evidenceDir,{recursive:true});writeFileSync(evidenceDir+'/status-measurements.json',JSON.stringify(results,null,2));console.log(JSON.stringify(results));
});

test('isolated PGlite validates complete paging and candidate DISTINCT payload; no production RPC/migration added',async()=>{
  const db=new PGlite();
  try{
    await db.exec('create table inventory_logs(id bigint primary key,item_id bigint,reason text,source text,business_date date,created_at timestamptz);');
    await db.exec(readFileSync('supabase/migrations/202607050003_add_inventory_sale_deduction_log_index.sql','utf8'));
    const data=fixture(1501);data.logs.at(-1).item_id=500;data.checks.find(r=>r.item_id===500).last_stock_check_date=addStoreDays(day,-7);
    await db.query('insert into inventory_logs select * from jsonb_to_recordset($1::jsonb) as r(id bigint,item_id bigint,reason text,source text,business_date date,created_at timestamptz)',[JSON.stringify(data.logs)]);
    const beforeHash=(await db.query("select md5(string_agg(row_to_json(r)::text,',' order by id)) h from inventory_logs r")).rows[0].h;
    const query=(ids,from,to)=>db.query("select item_id from inventory_logs where item_id=any($1::bigint[]) and reason='sale_deduction' and source='pos_sales' and business_date between $2::date and $3::date order by id offset $4 limit $5",[ids,addStoreDays(day,-60),day,from,to-from+1]);
    const sqlPage=async({from,to,criteria})=>({data:(await query(criteria.find(r=>r[0]==='item_id')[2],from,to)).rows,error:null});
    const old=await app(data,{before:true,sqlPage}).run(),next=await app(data,{sqlPage}).run();
    assert.deepEqual(next.body.statusMap,Object.fromEntries(expected(data)));assert.equal(old.body.statusMap['500'].needsStockCheck,true);assert.equal(next.body.statusMap['500'].needsStockCheck,false);
    // Candidate query only: formal RPC, grants and migration await a separate decision.
    const proposal=(await db.query("select distinct item_id from inventory_logs where item_id=any($1::bigint[]) and reason='sale_deduction' and source='pos_sales' and business_date between $2::date and $3::date order by item_id",[data.ids,addStoreDays(day,-60),day])).rows;
    assert.equal(proposal.length,48);assert.deepEqual(proposal.map(r=>Number(r.item_id)),[...new Set(data.logs.map(r=>r.item_id))].sort((a,b)=>a-b));
    const sql="from inventory_logs where id<=823 and item_id=any($1::bigint[]) and reason='sale_deduction' and source='pos_sales' and business_date between $2::date and $3::date";
    const values=[data.ids,addStoreDays(day,-60),day],times=[[],[]];let raw,unique;
    for(let i=0;i<9;i++){
      const run=async(distinct,index)=>{const start=performance.now(),result=(await db.query(`select ${distinct?'distinct ':''}item_id ${sql} order by item_id`,values)).rows;times[index].push(performance.now()-start);return result};
      if(i%2){unique=await run(true,1);raw=await run(false,0)}else{raw=await run(false,0);unique=await run(true,1)}
    }
    assert.equal(raw.length,823);assert.equal(unique.length,47);
    const candidate={kind:'candidate SELECT only, PGlite fixture; NOT shipped RPC or production timing',samples:9,before:{rows:raw.length,bytes:Buffer.byteLength(JSON.stringify(raw)),medianMs:times[0].sort((a,b)=>a-b)[4]},candidate:{rows:unique.length,bytes:Buffer.byteLength(JSON.stringify(unique)),medianMs:times[1].sort((a,b)=>a-b)[4]}};
    writeFileSync(evidenceDir+'/status-candidate-sql-measurements.json',JSON.stringify(candidate,null,2));
    const afterHash=(await db.query("select md5(string_agg(row_to_json(r)::text,',' order by id)) h from inventory_logs r")).rows[0].h;assert.equal(afterHash,beforeHash);
    writeFileSync(evidenceDir+'/status-sql-evidence.json',JSON.stringify({engine:'PGlite',matchingRows:1501,uniqueIds:proposal.length,legacyCapMissesItem:500,pagedResultComplete:true,candidateDistinctComplete:true,rowsUnchanged:beforeHash===afterHash,kind:'fixture SQL; no hosted performance claim'},null,2));
  }finally{await db.close()}
});
