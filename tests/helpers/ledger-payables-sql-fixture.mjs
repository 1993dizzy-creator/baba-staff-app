// Isolated, synthetic ledger rows (no operating data) plus a minimal Data API client that sends the
// same SQL shape PostgREST 14 sends (LATERAL embeds, row_to_json(..)::jsonb, bound parameters, json_agg).
// It is not the PostgREST binary. Shape follows production on 2026-12-24: ~3,000 payables, 27 parties,
// ~515-byte snapshots, up to 317 payables sharing one created_at.
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import ts from 'typescript';
import * as payables from '../../lib/ledger/payables.ts';
import * as verification from '../../lib/ledger/payment-verification.ts';
import * as settlement from '../../lib/ledger/settlement-periods.ts';
import * as businessTime from '../../lib/common/business-time.ts';

export const SCHEMA=`
create table ledger_parties(id bigint primary key,name text not null);
create table ledger_transactions(id bigint primary key,type text not null,source_type text not null,source_key text,business_date date not null,
 status text not null,memo text,source_snapshot jsonb not null default '{}',display_snapshot jsonb not null default '{}',party_id bigint,amount numeric(16,3) not null,
 economic_effect_sign smallint not null default 1,created_at timestamptz not null);
create index ledger_transactions_business_date_idx on ledger_transactions(business_date desc,id desc);
create index ledger_transactions_party_id_idx on ledger_transactions(party_id);
create index ledger_transactions_created_at_idx on ledger_transactions(created_at desc);
create table ledger_payables(id bigint primary key,expense_transaction_id bigint not null unique references ledger_transactions(id),
 party_id bigint not null references ledger_parties(id),original_amount numeric(16,3) not null,due_date date,
 status text not null check(status in('unpaid','partially_paid','paid','cancelled')),created_at timestamptz not null,updated_at timestamptz not null default now());
create index ledger_payables_party_idx on ledger_payables(party_id);
create index ledger_payables_status_idx on ledger_payables(status,created_at desc);
create index ledger_payables_party_open_idx on ledger_payables(party_id,status,created_at,id) where status in('unpaid','partially_paid');
create table ledger_payable_allocations(id bigint primary key,payable_id bigint not null references ledger_payables(id),
 payment_transaction_id bigint not null references ledger_transactions(id),allocated_amount numeric(16,3) not null,created_at timestamptz not null);
create index ledger_payable_allocations_payable_idx on ledger_payable_allocations(payable_id);
create table ledger_movements(id bigint primary key,transaction_id bigint not null references ledger_transactions(id),amount numeric(16,3) not null);
create index ledger_movements_transaction_idx on ledger_movements(transaction_id);
create table business_partner_ledger_parties(business_partner_id bigint,ledger_party_id bigint);
create table business_partners(id bigint primary key,partner_type text,payment_mode text,settlement_mode text,settlement_rule text,settlement_days int[],default_payment_term_days int);
create table ledger_payable_balance_anchors(id bigint primary key,party_id bigint,business_date date,owner_balance numeric,app_balance numeric,adjustment_amount numeric,
 evidence_kind text,source_unverified boolean,evidence_reference text,created_at timestamptz);
create table ledger_payable_anchor_settlements(anchor_id bigint,payable_id bigint,transaction_id bigint);`;

/** Deterministic rows. `count` payables; 1 of 23 is cancelled, 1 of 101 has a draft expense, the first 317 share one created_at. */
export async function seed(db,count){
 const days=136; // 2026-08-10 .. 2026-12-23
 await db.exec(`
 insert into ledger_parties select g,'Synthetic party '||g from generate_series(1,27) g;
 insert into business_partners select g,'goods_supplier','postpaid','scheduled','monthly_once','{0}',null from generate_series(1,25) g;
 insert into business_partner_ledger_parties select g,g from generate_series(1,25) g;
 create temp table s as select g id,
  case when g%50<21 then 12 when g%50<30 then 15 when g%50<34 then 10 when g%50<37 then 3 else 6+(g*7)%22 end as party,
  date '2026-08-10'+((g*${days})/(${count}+1))::int as bday,(1000+(g*7919)%900000)*100::numeric as amount,
  case when g%23=0 then 'cancelled' when g>${count}*0.9 then case when g%97=0 then 'partially_paid' else 'unpaid' end else 'paid' end as status,
  case when g%101=0 then 'draft' else 'confirmed' end as tx_status,
  case when g<=317 then timestamptz '2026-08-25 05:00:00.123456+00' else timestamptz '2026-08-26 02:00+00'+make_interval(secs=>((g*2711)%97)*3600+g*3300.000117) end as created
  from generate_series(1,${count}) g;
 insert into ledger_transactions(id,type,source_type,source_key,business_date,status,memo,source_snapshot,party_id,amount,created_at)
  select id,'expense','inventory_purchase','candidate:'||id,bday,tx_status,'Synthetic purchase memo '||id||repeat(' m',15),
   jsonb_build_object('item_name','Synthetic item '||id%400,'quantity',id%40,'evidence',repeat(md5(id::text),12))
    ||case when id%211=0 and status<>'paid' then '{"paymentVerification":"pending"}'::jsonb else '{}'::jsonb end,party,amount,created from s order by id;
 insert into ledger_payables(id,expense_transaction_id,party_id,original_amount,status,created_at) select id,id,party,amount,status,created from s order by id;
 insert into ledger_transactions(id,type,source_type,business_date,status,memo,source_snapshot,party_id,amount,created_at)
  select 1000000+id/6,'payable_payment','manual',least(max(bday)+20,date '2026-12-23'),case when min(id)%307=1 then 'draft' else 'confirmed' end,'Synthetic payment',
   '{}'::jsonb,min(party),sum(amount),max(created)+interval '1 day' from s where status in('paid','partially_paid') and tx_status='confirmed' group by id/6;
 insert into ledger_payable_allocations select id,id,1000000+id/6,case when status='paid' then amount else amount/2 end,created+interval '1 day'
  from s where status in('paid','partially_paid') and tx_status='confirmed';
 insert into ledger_movements select id,id,-amount from ledger_transactions where type='payable_payment';
 -- The anchor contract is fixed to party 5 (frozen owner baseline, older prepayment applied later).
 insert into ledger_transactions values(2000001,'expense','manual',null,'2026-11-14','confirmed',null,'{}','{}',5,4647952,1,'2026-11-14 05:00+00'),
  (2000002,'payable_payment','manual',null,'2026-11-10','confirmed',null,'{"prepayment":true}','{}',5,100000,1,'2026-11-10 05:00+00');
 insert into ledger_payables values(2000001,2000001,5,4647952,null,'partially_paid','2026-11-14 05:00+00',now());
 insert into ledger_payable_allocations values(2000001,2000001,2000002,100000,'2026-11-20 07:00+00');
 insert into ledger_movements values(2000002,2000002,-100000);
 insert into ledger_payable_balance_anchors values(1,5,'2026-11-17',4982000,4647952,334048,'owner_confirmation',true,'isolated fixture','2026-11-17 14:00+00');
 drop table s;`);
 // Most rows were updated once in production (unpaid -> paid), which moves them in the heap.
 await db.exec("update ledger_payables set updated_at=now() where id%2=0");
 await db.exec('vacuum analyze');
}

function fields(select){let depth=0,start=0;const out=[];for(let i=0;i<select.length;i++){if(select[i]==='(')depth++;if(select[i]===')')depth--;if(select[i]===','&&!depth){out.push(select.slice(start,i));start=i+1;}}out.push(select.slice(start));return out;}
const LINK={expense:['ledger_transactions','id','expense_transaction_id'],party:['ledger_parties','id','party_id'],payment:['ledger_transactions','id','payment_transaction_id'],movements:['ledger_movements','transaction_id','id']};
const q=name=>`"${name}"`;
export function buildSql({table,select,filters,orders,from,to}){
 const values=[],bind=v=>{values.push(v);return '$'+values.length;};
 const condition=(alias,[column,op,value])=>op==='in'?`${alias}.${q(column)} = ANY (${bind(value)})`:`${alias}.${q(column)} ${op} ${bind(value)}`;
 function level(alias,list,path){
  const columns=[],joins=[];
  for(const field of list){
   const open=field.indexOf('('),path_=/^(\w+):(\w+)->(\w+)$/.exec(field);
   if(path_){columns.push(`${alias}.${q(path_[2])}->'${path_[3]}' AS ${q(path_[1])}`);continue;}
   if(open<0){columns.push(`${alias}.${q(field)}`);continue;}
   const name=field.slice(0,open).split(':')[0],inner=field.slice(0,open).includes('!inner'),[target,foreign,local]=LINK[name];
   const child=q(`${name}_${joins.length+1}_t`),result=q(`${name}_${joins.length+1}`),nested=level(child,fields(field.slice(open+1,-1)),[...path,name]);
   const own=filters.filter(f=>f[0].split('.').slice(0,-1).join('.')===[...path,name].join('.')).map(f=>condition(child,[f[0].split('.').at(-1),f[1],f[2]]));
   const body=`SELECT ${nested.columns.join(', ')} FROM "public".${q(target)} AS ${child} ${nested.joins.join(' ')} WHERE ${[...own,`${child}.${q(foreign)} = ${alias}.${q(local)}`].join(' AND ')} LIMIT ${bind(null)} OFFSET ${bind(0)}`;
   if(name==='movements'){columns.push(`COALESCE(${result}.${result}, '[]') AS ${q(name)}`);joins.push(`LEFT JOIN LATERAL (SELECT json_agg(${result})::jsonb AS ${result} FROM (${body}) AS ${result}) AS ${result} ON TRUE`);}
   else{columns.push(`row_to_json(${result}.*)::jsonb AS ${q(name)}`);joins.push(`${inner?'INNER':'LEFT'} JOIN LATERAL (${body}) AS ${result} ON TRUE`);}
  }
  return {columns,joins};
 }
 const alias=`"public".${q(table)}`,top=level(alias,fields(select),[]),where=filters.filter(f=>!f[0].includes('.')).map(f=>condition(alias,f));
 const source=`SELECT ${top.columns.join(', ')} FROM ${alias} ${top.joins.join(' ')}${where.length?` WHERE ${where.join(' AND ')}`:''}`
  +`${orders.length?` ORDER BY ${orders.map(([c,asc])=>`${alias}.${q(c)} ${asc?'ASC':'DESC'}`).join(', ')}`:''} LIMIT ${bind(to-from+1)} OFFSET ${bind(from)}`;
 return {text:`WITH pgrst_source AS (${source}) SELECT null::bigint AS total_result_set, pg_catalog.count(_postgrest_t) AS page_total, coalesce(json_agg(_postgrest_t), '[]')::text AS body FROM (SELECT * FROM pgrst_source) _postgrest_t`,values};
}
/** run({text,values,table}) -> rows. Every statement is reported through `log`. */
export function dataApi(run,log=()=>{}){
 return {from(table){
  const s={table,select:'*',filters:[],orders:[],from:0,to:999};
  const b={select(v){s.select=v;return b;},range(f,t){s.from=f;s.to=t;return b;},order(c,o){s.orders.push([c,o?.ascending!==false]);return b;},
   eq(c,v){s.filters.push([c,'=',v]);return b;},neq(c,v){s.filters.push([c,'<>',v]);return b;},lt(c,v){s.filters.push([c,'<',v]);return b;},gt(c,v){s.filters.push([c,'>',v]);return b;},in(c,v){s.filters.push([c,'in',v]);return b;},
   then(ok,bad){return (async()=>{const sql=buildSql(s);const start=performance.now();
    try{const rows=await run({...sql,table});const data=JSON.parse(rows[0].body);log({table,from:s.from,data,ms:performance.now()-start,...sql});return {data,error:null};}
    catch(error){return {data:null,error:{code:error.code,message:error.message}};}})().then(ok,bad);}};
  return b;
 }};
}
function compile(file,deps,source=readFileSync(file,'utf8')){
 const mod={exports:{}},code=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
 new Function('require','module','exports',code)(name=>{assert.ok(name in deps,name);return deps[name];},mod,mod.exports);return mod.exports;
}
export const ROUTE='app/api/admin/ledger/payables/route.ts';
/** The route as it was before the reads were reduced (offset pages of whole rows, sorted by created_at). */
export const OFFSET_ROUTE=()=>execFileSync('git',['show',`5e441605b58ebe3bedcb5b03dbbe1b59ca59a0eb:${ROUTE}`],{encoding:'utf8'});
/** The actual route handler of this checkout, or the given `source` of it, over `client`. */
export function payablesRoute(client,{denied=false,source}={}){
 const server={'@/lib/supabase/server':{supabaseServer:client}};
 const anchors=compile('lib/ledger/payable-balance-anchor-data.ts',server);
 const route=compile(ROUTE,{...server,'@/lib/ledger/payables':payables,'@/lib/ledger/payment-verification':verification,
  '@/lib/ledger/settlement-periods':settlement,'@/lib/common/business-time':businessTime,'@/lib/ledger/payable-balance-anchor-data':anchors,
  '@/lib/ledger/inventory-display':{withInventoryDisplay:async rows=>rows},
  '@/lib/ledger/server':{requireLedgerActor:async()=>denied?{response:Response.json({ok:false},{status:403})}:{actor:{id:2}},ledgerJson:(body,status=200)=>Response.json(body,{status})}},source);
 return async query=>{const response=await route.GET(new Request('http://isolated/payables'+query));return {status:response.status,text:await response.text()};};
}
