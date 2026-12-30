// BABA-DB-PERF-06-A measurements on native PostgreSQL 17 with the production planner settings (work_mem 2184kB).
// Real route handler + PostgREST-shaped prepared statements. Not the PostgREST binary, not production latency.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {nativeInventoryPostgres} from './helpers/inventory-native-postgres.mjs';
import {OFFSET_ROUTE,SCHEMA,seed,dataApi,payablesRoute} from './helpers/ledger-payables-sql-fixture.mjs';

const MIGRATION=readFileSync('supabase/migrations/'+readdirSync('supabase/migrations').find(name=>name.endsWith('_ledger_payables_created_order_index.sql')),'utf8');
const SETTINGS="set work_mem='2184kB';set jit=off;set random_page_cost=1.1;set effective_cache_size='384MB';set max_parallel_workers_per_gather=1;set effective_io_concurrency=0";
const nodes=plan=>[plan,...(plan.Plans??[]).flatMap(nodes)];
const stats=values=>{const s=[...values].sort((a,b)=>a-b);return {median:+s[s.length>>1].toFixed(1),mean:+(s.reduce((a,b)=>a+b,0)/s.length).toFixed(1),max:+s.at(-1).toFixed(1)};};

test('payables sort index: measured before/after',{skip:!process.env.QA_POSTGRES_BIN&&'QA_POSTGRES_BIN not set',timeout:110000},async t=>{
 const runtime=await nativeInventoryPostgres({testContext:t}),report={postgres:runtime.version,kind:'isolated synthetic data; PostgREST-shaped SQL'};
 async function open(rows,indexed){
  const db=new runtime.Database();await db.ready;await db.exec(SCHEMA);await seed(db,rows);if(indexed)await db.exec(MIGRATION);
  // The route reads six sources at once; PostgREST uses a pool.
  const pool=[];for(let i=0;i<6;i++){const c=await runtime.connect(db.name);await c.query(SETTINGS);pool.push(c);}
  let turn=0;const reads=[];
  const run=({text,values})=>pool[turn++%pool.length].query({name:createHash('md5').update(text).digest('hex'),text,values}).then(r=>r.rows);
  const route=payablesRoute(dataApi(run,read=>reads.push(read)),{source:OFFSET_ROUTE()});
  return {db,pool,reads,route,async close(){for(const c of pool)await c.end();await db.close();}};
 }
 // The real prepared statement: EXPLAIN EXECUTE is the only way to see the generic plan.
 async function pages(app,mode){
  const c=app.pool[0],read=app.reads.find(r=>r.table==='ledger_payables'),n=read.values.length,result=[];
  await c.query(`set plan_cache_mode=${mode}`);await c.query(`prepare payables_${mode} as ${read.text}`);
  const literal=v=>v===null?'null':typeof v==='number'?String(v):`'${String(v).replaceAll("'","''")}'`;
  for(const from of [0,1000,2000]){
   const values=[...read.values];values[n-1]=from;let best;
   for(let i=0;i<3;i++){const p=(await c.query(`explain (analyze,buffers,format json) execute payables_${mode}(${values.map(literal).join(',')})`)).rows[0]['QUERY PLAN'][0];if(!best||p['Execution Time']<best['Execution Time'])best=p;}
   const all=nodes(best.Plan),scan=all.find(x=>x['Relation Name']==='ledger_payables');
   result.push({from,ms:+best['Execution Time'].toFixed(1),hit:best.Plan['Shared Hit Blocks'],read:best.Plan['Shared Read Blocks'],tempRead:best.Plan['Temp Read Blocks'],tempWritten:best.Plan['Temp Written Blocks'],
    joined:scan['Actual Rows'],sorted:all.filter(x=>x['Node Type'].includes('Sort')).reduce((s,x)=>s+(x.Plans?.[0]?.['Actual Rows']??0),0),index:scan['Index Name']??null});
  }
  await c.query(`deallocate payables_${mode}`);await c.query('reset plan_cache_mode');return result;
 }
 for(const rows of [3019,9000]){
  const before=await open(rows,false),after=await open(rows,true),entry=report[rows]={};
  try{
   const samples={before:[],after:[]},sql={before:[],after:[]};
   for(const app of [before,after])for(let i=0;i<8;i++)await app.route('?month=2026-12');
   for(let i=0;i<(rows>5000?8:20);i++)for(const [name,app] of i%2?[['after',after],['before',before]]:[['before',before],['after',after]]){
    app.reads.length=0;const start=performance.now(),response=await app.route('?month=2026-12');samples[name].push(performance.now()-start);
    assert.equal(response.status,200);app.last=response.text;
    sql[name].push(...app.reads.filter(r=>r.table==='ledger_payables').map(r=>r.ms));
   }
   assert.equal(after.last,before.last,'identical response bytes');
   for(const [name,app] of [['before',before],['after',after]]){
    entry[name]={api:stats(samples[name]),sqlCall:stats(sql[name]),pages:app.reads.filter(r=>r.table==='ledger_payables').length,custom:await pages(app,'force_custom_plan'),generic:await pages(app,'force_generic_plan')};
   }
   entry.indexBytes=Number((await after.db.query("select pg_relation_size('ledger_payables_created_id_idx') s")).rows[0].s);
   for(const mode of ['custom','generic']){
    assert.ok(entry.before[mode].reduce((s,p)=>s+p.tempWritten,0)>0,'problem reproduced');
    for(const p of entry.after[mode]){assert.equal(p.index,'ledger_payables_created_id_idx');assert.equal(p.tempWritten+p.tempRead,0);assert.equal(p.sorted,0);}
   }
   // Write cost: the payment transition (non-HOT already, status is indexed) and new payables.
   const write=async(app,statement)=>{const ms=[];for(let i=0;i<7;i++){await app.db.query('begin');const start=performance.now();await app.db.query(statement);ms.push(performance.now()-start);await app.db.query('rollback');}return stats(ms).median;};
   const update="update ledger_payables set status=case status when 'paid' then 'unpaid' else 'paid' end,updated_at=now() where id<=1000";
   const insert="with x as (insert into ledger_transactions(id,type,source_type,business_date,status,amount,created_at) select 5000000+g,'expense','manual','2026-12-20','confirmed',1,now() from generate_series(1,1000) g returning id) insert into ledger_payables(id,expense_transaction_id,party_id,original_amount,status,created_at) select id,id,12,1,'unpaid',now() from x";
   await before.db.exec('set constraints all deferred');
   entry.write1000={update:{before:await write(before,update),after:await write(after,update)},insertWithTransaction:{before:await write(before,insert),after:await write(after,insert)}};
  }finally{await before.close();await after.close();}
 }
 mkdirSync('.local/db-perf-06a',{recursive:true});writeFileSync('.local/db-perf-06a/measurements.json',JSON.stringify(report,null,1));
 t.diagnostic(JSON.stringify(report));
});
