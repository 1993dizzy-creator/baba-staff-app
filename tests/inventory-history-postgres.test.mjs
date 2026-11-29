import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {nativeInventoryPostgres} from './helpers/native-postgres-lifecycle.mjs';
import {fixture,baseSql,installData,pgDataApi,app,request,model,migration,loadTs} from './helpers/inventory-history-fixture.mjs';

const root=resolve('.local/db-perf-03c');mkdirSync(root,{recursive:true});
const query={search:'',lang:'ko',part:'all',action:'all'};
const transport=loadTs(readFileSync('lib/inventory/log-page-transport.ts','utf8'));
const params=q=>({mode:'groups',...q});
const hashSql="select md5(string_agg(to_jsonb(l)::text,',' order by id)) h from public.inventory_logs l";
const calls=db=>({requests:db.reads.length,rows:db.reads.reduce((s,r)=>s+r.rows,0),bytes:db.reads.reduce((s,r)=>s+r.bytes,0),sqlMs:db.reads.reduce((s,r)=>s+r.ms,0)});
const expectedGroups=(rows,q)=>{
  const filtered=model.filterHistoryLogs(rows,q),groups=new Map();
  for(const row of filtered){const key=model.inventoryHistoryGroupKey(row);if(!groups.has(key))groups.set(key,{groupKey:key,latest:row,matchCount:0});groups.get(key).matchCount++;}
  return {filtered,groups:[...groups.values()]};
};
async function allGroups(api,q){let cursor,groups=[],result;do{result=await request(api,{...params(q),...(cursor?{cursor:JSON.stringify(cursor)}:{})});assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.mode,'groups');groups.push(...result.body.groups);cursor=result.body.nextCursor;}while(result.body.hasMore);return {...result.body,groups};}
async function allDetails(api,key,q,limit=100){let cursor,rows=[];do{const r=await request(api,{mode:'groupHistory',groupKey:key,...q,limit:String(limit),...(cursor?{cursor:JSON.stringify(cursor)}:{})});assert.equal(r.status,200,JSON.stringify(r.body));rows.push(...r.body.data);if(!r.body.hasMore)return rows;cursor=r.body.nextCursor;}while(true);}

test('03C-1 real PostgreSQL: exact history, limits, privileges, plans and API compatibility',{timeout:240000},async t=>{
  const cwd=process.cwd();process.chdir(root);let cluster;
  try {cluster=await nativeInventoryPostgres({testContext:t});} finally {process.chdir(cwd);}
  const d=new cluster.Database();await d.exec(baseSql);
  for(const file of ['20261009161017_add_inventory_logs_created_at_id_read_index.sql','202607050003_add_inventory_sale_deduction_log_index.sql','202607050002_add_inventory_stock_check_log_index.sql'])await d.exec(readFileSync('supabase/migrations/'+file,'utf8'));
  const service=await cluster.connect(d.name);await service.query('set role service_role');
  const data=fixture(15975);let id=16000;
  for(const name of ['100%_\\','ĐỒ UỐNG','İ','ΣΟΣ','한글','ẞ','😀','',null]){
    for(const part of ['bar','kitchen','hall','etc',null])data.inventory_logs.push({...data.inventory_logs[1],id:++id,item_id:null,part,code:name,item_name:name,item_name_vi:name,category:name,category_vi:name,created_at:id%2?'2026-11-28T01:00:00.000001Z':null});
  }
  data.inventory_logs.push({...data.inventory_logs[0],id:++id,item_id:99999,item_name:'only old name',created_at:'1969-12-31T23:59:59.999999Z'});
  await installData(d.client,data);
  const originalHash=(await d.query(hashSql)).rows[0].h;
  const legacy=await request(app(pgDataApi(service),{before:true}),{mode:'page',compactNames:'true'});
  assert.equal(legacy.status,200);const original=transport.unpackInventoryLogNames(legacy.body.logsResult);

  await t.test('DB unapplied: full 03B compactNames response is retained; authenticated mode and legacy consumers',async()=>{
    const db=pgDataApi(service),next=await request(app(db),params(query));
    assert.equal(next.body.mode,'legacy');assert.equal(next.body.fallbackReason,'rpc_missing');
    assert.deepEqual(transport.unpackInventoryLogNames(next.body.logsResult),original);
    assert.deepEqual(next.body.notesResult,legacy.body.notesResult);
    const deniedDb=pgDataApi(service);assert.equal((await request(app(deniedDb,{denied:true}),params(query))).status,401);assert.equal(deniedDb.reads.length,0);
  });
  await d.exec(readFileSync(migration,'utf8'));
  await t.test('all groups/latest/counts match the full 03B projection; raw payload and audit fields preserved',async()=>{
    const actual=await allGroups(app(pgDataApi(service)),query),expected=expectedGroups(original,query);
    assert.equal(actual.totalCount,expected.filtered.length);assert.equal(actual.groupCount,expected.groups.length);assert.deepEqual(actual.groups,expected.groups);
    assert.equal((await request(app(pgDataApi(service)),params(query))).body.groups.length,100);
  });
  await t.test('filter BEFORE latest: both languages, all parts/actions, old names, wildcard literals and Unicode case/fallback',async()=>{
    const api=app(pgDataApi(service));
    for(const lang of ['ko','vi'])for(const action of ['all','create','update','delete'])for(const part of ['all','bar','kitchen','hall','etc']){
      const q={lang,action,part,search:action==='all'?'Stored Korean 2':''};const e=expectedGroups(original,q),a=await allGroups(api,q);
      assert.equal(a.totalCount,e.filtered.length,JSON.stringify(q));assert.deepEqual(a.groups,e.groups,JSON.stringify(q));
    }
    for(const lang of ['ko','vi'])for(const search of ['only old name','Current Korean 2','Tên cũ 2','ĐỒ UỐNG','%','_','\\','İ','i̇','ΣΟΣ','σος','ẞ','한글','😀',' - ','P17','Thực phẩm']){
      const q={...query,lang,search},a=await allGroups(api,q),e=expectedGroups(original,q);assert.equal(a.totalCount,e.filtered.length,JSON.stringify(q));assert.deepEqual(a.groups,e.groups,JSON.stringify(q));
    }
  });
  await t.test('all old ID-less records and >1,000 history pages: microseconds/null/ID ties, Keg and receipt corrections',async()=>{
    const extra=fixture(2501,1);extra.inventory_logs.forEach((row,i)=>{row.id=20000+i;row.item_id=8000;row.created_at=i%4===0?null:`2026-11-28T01:00:00.${String(i%7).padStart(6,'0')}Z`;});
    for(const row of extra.inventory_logs)await d.query('insert into public.inventory_logs select * from jsonb_populate_record(null::public.inventory_logs,$1)',[JSON.stringify(row)]);
    const db=pgDataApi(service),a=await allDetails(app(db),'item-8000',query),e=model.filterHistoryLogs(extra.inventory_logs,query);
    assert.deepEqual(a.map(r=>r.id),e.map(r=>r.id));assert.equal(a.length,2501);assert.ok(db.reads.filter(r=>r.table==='inventory_log_group_history_v1').length===26);
    const idless=model.inventoryHistoryGroupKey(data.inventory_logs.find(r=>r.item_id===null));assert.deepEqual(await allDetails(app(pgDataApi(service)),idless,query),model.filterHistoryLogs(original,query).filter(r=>model.inventoryHistoryGroupKey(r)===idless));
    const keg=original.find(r=>r.previousKegSummary);const rows=await allDetails(app(pgDataApi(service)),model.inventoryHistoryGroupKey(keg),query);
    assert.deepEqual(rows,model.filterHistoryLogs(original,query).filter(r=>r.item_id===keg.item_id));
    await d.query('delete from public.inventory_logs where item_id=8000');
  });
  await t.test('top-level missing only: real read, timeout, privilege and internal 42883 errors never repeat full history',async()=>{
    const saved=console.error;console.error=()=>{};
    try {for(const error of [{code:'57014',message:'canceling statement due to statement timeout'},{code:'42501',message:'permission denied'},{code:'42883',message:'function public.internal_dependency() does not exist'},{code:'PGRST202',message:'Could not find function public.other_rpc() in the schema cache'}]){
      const db=pgDataApi(service,{error}),result=await request(app(db),params(query));assert.equal(result.status,500);assert.equal(db.reads.length,0);
    }}finally{console.error=saved;}
    for(const bad of [{limit:0},{limit:101},{action:'receipt_edit'},{lang:'tr'},{cursor:'bad'},{cursor:JSON.stringify({at:'now',id:1})},{cursor:JSON.stringify({at:'2026-11-28',id:-1})}]){
      const db=pgDataApi(service);assert.equal((await request(app(db),{...params(query),...bad})).status,400);assert.equal(db.reads.length,0);
    }
    for(const failNames of [true,false]){
      const db=pgDataApi(service,{failNames,failTable:failNames?null:'inventory_keg_sessions'}),r=await request(app(db),failNames?params(query):{mode:'groupHistory',...query,groupKey:model.inventoryHistoryGroupKey(original.find(row=>row.previousKegSummary))});
      if(failNames){assert.equal(r.status,200);assert.equal(r.body.totalCount,original.length);assert.ok(r.body.groups.every(g=>g.latest.currentItemNames===undefined));}
      else assert.equal(r.status,500);
    }
  });
  await t.test('RPC invoker/STABLE/fixed search_path and service-only execute; READ ONLY and source hash',async()=>{
    const funcs=(await d.query("select p.oid::regprocedure::text signature,p.prosecdef,p.provolatile,p.proconfig from pg_proc p where proname in ('inventory_log_groups_v1','inventory_log_group_history_v1')")).rows;
    assert.equal(funcs.length,2);
    for(const f of funcs){assert.equal(f.prosecdef,false);assert.equal(f.provolatile,'s');assert.ok(f.proconfig.includes('search_path=pg_catalog, public'));
      for(const role of ['anon','authenticated']){assert.equal((await d.query('select has_function_privilege($1,$2,\'EXECUTE\') allowed',[role,f.signature])).rows[0].allowed,false);}
    }
    for(const role of ['anon','authenticated']){
      await d.query('set role '+role);await assert.rejects(d.query('select public.inventory_log_groups_v1()'),{code:'42501'});await assert.rejects(d.query("select public.inventory_log_group_history_v1('item-1')"),{code:'42501'});await d.query('reset role');
    }
    await service.query('begin read only');await service.query('select public.inventory_log_groups_v1()');await service.query("select public.inventory_log_group_history_v1('item-1')");await service.query('commit');
    assert.equal((await d.query(hashSql)).rows[0].h,originalHash);
    for(const sql of ['select public.inventory_log_groups_v1(p_limit=>101)',"select public.inventory_log_group_history_v1(null)",'select public.inventory_log_groups_v1(p_before_id=>1)'])await assert.rejects(d.query(sql),{code:'22023'});
  });
  await t.test('keyset changes: newer inserts wait for refresh; deleted cursors do not skip older rows; summary counts share a snapshot',async()=>{
    const api=app(pgDataApi(service));const first=(await request(api,{mode:'groupHistory',groupKey:'item-1',...query,limit:2})).body;
    const cursor=first.nextCursor;
    await d.query('delete from public.inventory_logs where id=$1',[cursor.id]);
    const row={...data.inventory_logs.find(r=>r.item_id===1),id:999999,created_at:'2026-12-01T01:00:00.123456Z'};
    await d.query('insert into public.inventory_logs select * from jsonb_populate_record(null::public.inventory_logs,$1)',[JSON.stringify(row)]);
    const next=(await request(api,{mode:'groupHistory',groupKey:'item-1',...query,cursor:JSON.stringify(cursor)})).body;
    assert.ok(next.data.every(r=>r.id!==999999&&!first.data.some(f=>f.id===r.id)));
    const summary=(await allGroups(api,query));assert.equal(summary.groups.find(g=>g.groupKey==='item-1').latest.id,999999);
    assert.equal(summary.groups.reduce((n,g)=>n+g.matchCount,0),summary.totalCount);
    await installData(d.client,data);
  });
  await t.test('16k/50k/100k: actual PostgreSQL → actual API, bounded first response, EXPLAIN BUFFERS and history cost',async()=>{
    const measurements=[];
    for(const count of [15975,50000,100000]){
      await installData(d.client,fixture(count));
      const oldDb=pgDataApi(service),newDb=pgDataApi(service);
      const before=await request(app(oldDb,{before:true}),{mode:'page',compactNames:'true'}),after=await request(app(newDb),params(query));
      assert.equal(before.status,200);assert.equal(after.status,200);assert.equal(after.body.totalCount,count);
      assert.ok(calls(newDb).rows<calls(oldDb).rows/10);assert.ok(after.bytes<before.bytes/10);
      const plan=(await service.query('explain (analyze,buffers,format json) select public.inventory_log_groups_v1()')).rows[0]['QUERY PLAN'][0];
      const historyDb=pgDataApi(service),detail=await request(app(historyDb),{...query,mode:'groupHistory',groupKey:'item-1'});
      const searchDb=pgDataApi(service),search=await request(app(searchDb),{...params(query),search:'Tên cũ 2',lang:'vi'});
      const detailPlan=(await service.query("explain (analyze,buffers,format json) select public.inventory_log_group_history_v1('item-1')")).rows[0]['QUERY PLAN'][0];
      measurements.push({kind:'PostgreSQL 17.6 local transport; no WAN or production timing',count,version:cluster.version,
        before:{...calls(oldDb),apiBytes:before.bytes,serverMs:before.ms},after:{...calls(newDb),apiBytes:after.bytes,serverMs:after.ms,initialGroups:after.body.groups.length},
        detail:{...calls(historyDb),apiBytes:detail.bytes,serverMs:detail.ms},search:{...calls(searchDb),apiBytes:search.bytes,serverMs:search.ms,totalCount:search.body.totalCount},plan,detailPlan});
      writeFileSync(resolve(root,`browser-before-${count}.json`),JSON.stringify(before.body));writeFileSync(resolve(root,`browser-after-${count}.json`),JSON.stringify(after.body));
    }
    writeFileSync(resolve(root,'history-measurements.json'),JSON.stringify(measurements,null,2));console.log(JSON.stringify(measurements.map(({plan,detailPlan,...m})=>m)));
  });
});
