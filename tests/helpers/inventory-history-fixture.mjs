import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import ts from 'typescript';

export const baseline = '1d4c73f026bcfbadcf2449a76e04f54b6a81d5f1';
export const migration = 'supabase/migrations/20261129115529_inventory_log_group_reads_v1.sql';
export const routePath = 'app/api/inventory/logs/route.ts';
export const beforeRoute = execFileSync('git',['show',`${baseline}:${routePath}`],{encoding:'utf8'});
export function loadTs(source, deps = {}) {
  const m={exports:{}};
  new Function('require','module','exports',ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText)(name=>{
    if(name==='server-only')return {};
    if(name in deps)return deps[name];
    if(name.startsWith('@/lib/inventory/'))return loadTs(readFileSync(name.replace('@/', '')+'.ts','utf8'),deps);
    if(name.startsWith('./'))return loadTs(readFileSync('lib/inventory/'+name.slice(2)+'.ts','utf8'),deps);
    throw Error('Unexpected test dependency: '+name);
  },m,m.exports);
  return m.exports;
}

// Reuse the exact 03B seed, then add larger/history edge cases in each test.
const oldTest=readFileSync('tests/inventory-log-page-transport.test.mjs','utf8');
const ast=ts.createSourceFile('fixture.mjs',oldTest,ts.ScriptTarget.Latest,true);
const seed=ast.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name.text==='fixture').getText(ast);
export const fixture=new Function('return ('+seed+')')();
export const model=loadTs(readFileSync('lib/inventory/log-history-model.ts','utf8'));

const ident=s=>{assert.match(s,/^[a-z_][a-z_0-9]*$/);return '"'+s+'"'};
export function pgDataApi(client,{missing=false,error=null,failTable=null,failNames=false}={}) {
  const reads=[];
  const run=async(table,sql,args,columns)=>{
    if(table===failTable || (failNames&&table==='inventory'&&columns.includes('updated_at')))return {data:null,error:{code:'TEST_READ',message:'test unavailable'}};
    const started=performance.now();
    try {
      const result=await client.query(sql,args),data=result.rows[0].data;
      reads.push({table,rows:Array.isArray(data)?data.length:1,bytes:Buffer.byteLength(JSON.stringify(data)),ms:performance.now()-started,sql,args});
      return {data,error:null};
    } catch(e) { return {data:null,error:{code:e.code,message:e.message}}; }
  };
  return {reads,
    async rpc(name,args){
      if(missing)return {data:null,error:{code:'PGRST202',message:`Could not find the function public.${name}(${Object.keys(args).join(',')}) in the schema cache`}};
      if(error)return {data:null,error};
      const call=`public.${ident(name)}(${Object.keys(args).map((k,i)=>ident(k)+' => $'+(i+1)).join(',')})`;
      const tableResult=['inventory_recent_sale_deduction_item_ids_v1','inventory_latest_stock_checks_v1'].includes(name);
      return run(name,tableResult?`select coalesce(jsonb_agg(to_jsonb(r)),'[]') data from (select * from ${call}) r`:`select ${call} data`,Object.values(args),'');
    },
    from(table){
      let columns='*',limit=1000,offset=0;const where=[],order=[],args=[];
      const param=v=>{args.push(v);return '$'+args.length};
      const q={select(s){columns=s;return q},eq(k,v){where.push(ident(k)+' = '+param(v));return q},in(k,v){where.push(ident(k)+' = any('+param(v)+')');return q},
        gt(k,v){where.push(ident(k)+' > '+param(v));return q},lt(k,v){where.push(ident(k)+' < '+param(v));return q},
        gte(k,v){where.push(ident(k)+' >= '+param(v));return q},lte(k,v){where.push(ident(k)+' <= '+param(v));return q},
        is(k,v){assert.equal(v,null);where.push(ident(k)+' is null');return q},
        or(s){const m=s.match(/^created_at\.lt\.(.*),and\(created_at\.eq\.(.*),id\.lt\.(\d+)\),created_at\.is\.null$/);assert.ok(m,s);where.push(`(created_at < ${param(m[1])} or (created_at = ${param(m[2])} and id < ${param(m[3])}) or created_at is null)`);return q},
        order(k,{ascending=true,nullsFirst=false}={}){order.push(ident(k)+(ascending?' asc':' desc')+(nullsFirst?' nulls first':' nulls last'));return q},
        limit(n){limit=n;return q},range(a,b){offset=a;limit=b-a+1;return q},returns(){return q},
        then(resolve,reject){const fields=columns==='*'?'*':columns.split(',').map(c=>ident(c.trim())).join(',');return run(table,`select coalesce(jsonb_agg(to_jsonb(r)),'[]') data from (select ${fields} from public.${ident(table)} ${where.length?'where '+where.join(' and '):''} ${order.length?'order by '+order.join(','):''} limit ${limit} offset ${offset}) r`,args,columns).then(resolve,reject)}
      };return q;
    }
  };
}
export function app(db,{before=false,denied=false}={}) {
  return loadTs(before?beforeRoute:readFileSync(routePath,'utf8'),{
    'next/server':{NextResponse:{json:Response.json}},'@/lib/auth/server-auth':{getAuthenticatedActor:async()=>denied?{ok:false,code:'UNAUTHENTICATED',status:401}:{ok:true,actor:{id:1,role:'master'}},requireRole:async()=>({ok:false,status:403})},
    '@/lib/supabase/server':{supabaseServer:db},'@/lib/inventory/daily-effective-purchases':{},'@/lib/inventory/reasons':{normalizeInventoryReason:r=>r},
    '@/lib/inventory/log-sync-server':{},'@/lib/ledger/inventory-projection':{},'@/lib/inventory/supplier-partners-server':{},'@/lib/inventory/price-logs':{}
  });
}
export async function request(api,params) {
  const start=performance.now(),response=await api.GET(new Request('http://isolated/api/inventory/logs?'+new URLSearchParams(params))),text=await response.text();
  return {status:response.status,body:JSON.parse(text),bytes:Buffer.byteLength(text),ms:performance.now()-start};
}

const columnNames=beforeRoute.match(/const LOG_CARD_COLUMNS = \[([\s\S]*?)\]\.join/)[1];
// The fixture table mirrors the existing card projection, including audit fields.
const fields=[...columnNames.matchAll(/"([a-z_]+)"/g)].map(m=>m[1]);
const start=fields.indexOf('quantity');
const columns=[...fields.slice(0,start),...fields.slice(start).flatMap(f=>['prev_'+f,'new_'+f])];
const type=c=>c==='id'||c==='item_id'||c==='correction_of_inventory_log_id'?'bigint':c==='created_at'?'timestamptz':c==='business_date'?'date':/quantity|price|threshold|^billed_amount$/.test(c)?'numeric':'text';
export const baseSql=`
create role anon; create role authenticated; create role service_role bypassrls;
create table public.inventory_logs (${[...new Set(columns)].map(c=>ident(c)+' '+type(c)+(c==='id'?' primary key':'')).join(',')});
create table public.inventory(id bigint primary key,item_name text,item_name_vi text,part text,code text,note text,is_active boolean,updated_at timestamptz);
create table public.inventory_keg_sessions(id bigint primary key,status text,inventory_item_id bigint,ended_log_id bigint,started_at timestamptz,ended_at timestamptz,capacity_quantity numeric,sold_quantity numeric,loss_quantity numeric);
alter table public.inventory_logs enable row level security;
alter table public.inventory enable row level security;
alter table public.inventory_keg_sessions enable row level security;
grant usage on schema public to service_role,anon,authenticated;
grant select on public.inventory_logs,public.inventory,public.inventory_keg_sessions to service_role;
`;
export async function installData(client,data) {
  await client.query('truncate public.inventory_logs,public.inventory,public.inventory_keg_sessions');
  for(const table of ['inventory_logs','inventory','inventory_keg_sessions']) {
    const rows=data[table];for(let i=0;i<rows.length;i+=5000)await client.query(`insert into public.${ident(table)} select * from jsonb_populate_recordset(null::public.${ident(table)},$1::jsonb)`,[JSON.stringify(rows.slice(i,i+5000))]);
  }
  await client.query('analyze public.inventory_logs');
}
