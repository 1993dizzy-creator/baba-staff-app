import {createFallbackBusinessTimeSnapshot} from '../../lib/store-settings/business-time-adapter-core.ts';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {installCleaningFixture,context,tableId,scope,LATEST,CHAIN,NEWEST} from './tables-cleaning-fixture.mjs';
import {loadTs} from './sales-auth-harness.mjs';
import * as core from '../../lib/pos/cukcuk/open-orders-core.ts';
import * as policy from '../../lib/sales/table-overview.ts';
import * as detail from '../../lib/sales/table-detail.ts';
import * as paidUsage from '../../lib/sales/table-paid-usage.ts';
import {babaTableCatalog} from '../../lib/sales/baba-table-catalog.ts';
import {addStoreDays} from '../../lib/store-settings/business-time-core.ts';
import {evaluateOpenOrdersCronWindow} from '../../lib/pos/cukcuk/open-orders-cron-policy.ts';
import * as autoNormal from '../../lib/sales/table-auto-normal.ts';
import {AUTO_NORMAL,STALE_NO_RETRY,enableAuto} from './tables-auto-normal-fixture.mjs';

// The official v2 contexts (20270101075637). The manual-only era has no automatic context for its guard, so
// there only the migration's own text of the two functions it can have is installed.
export const CONTEXT_TOTALS=readFileSync(new URL('../../supabase/migrations/20270101075637_tables_context_bill_totals.sql',import.meta.url),'utf8').replaceAll('\r\n','\n');
const MANUAL_TOTALS=CONTEXT_TOTALS.slice(CONTEXT_TOTALS.indexOf('create function table_operations_private.bill_totals_v1'),CONTEXT_TOTALS.indexOf('create function public.tables_auto_context_v2'));

// The official save contract (20270101104153) and the one function of 20270101095953 it needs. Where its source guard or
// the automatic tables cannot exist (an earlier era), the migration's own text of the functions that era can have.
const migration=name=>readFileSync(new URL('../../supabase/migrations/'+name,import.meta.url),'utf8').replaceAll('\r\n','\n');
export const SAVE_EVIDENCE=migration('20270101104153_tables_save_evidence.sql');
const fn=(text,name)=>{const at=text.search(new RegExp(`create (or replace )?function ${name.replace('.','\\.')}\\(`));return text.slice(at,text.indexOf('$$;',text.indexOf('$$',at)+2)+3);};
export const EVIDENCE_VERSION=fn(migration('20270101095953_tables_bill_evidence_v3.sql'),'table_operations_private.bill_evidence_version_v1');
const MANUAL_SAVE=['table_operations_private.table_bills_v1','table_operations_private.save_refused_v1','table_operations_private.valid_proofs_v1','table_operations_private.confirm_v2','public.tables_cleaning_context_v2','public.tables_cleaning_confirm_v2'].map(name=>fn(SAVE_EVIDENCE,name)).join('\n');
/** The collector's own split of a composite table name, for an era without it. */
const TOKENS=fn(migration('20261125123044_pos_open_orders_merge_links.sql'),'pos_open_orders_private.merge_table_tokens_v1').replace('create function','create or replace function');
export const BILL_COLUMNS=`alter table pos_sales_receipts add column if not exists receive_amount numeric, add column if not exists is_modified boolean;
 alter table pos_sales_receipt_lines add column if not exists item_id text, add column if not exists unit_price numeric, add column if not exists amount numeric,
  add column if not exists discount_amount numeric, add column if not exists raw_json jsonb, add column if not exists is_excluded boolean not null default false;`;
/** Later order columns an earlier era does not have yet. */
const ORDER_COLUMNS='alter table pos_open_orders_private.orders add column if not exists quarantined_at timestamptz, add column if not exists merge_target_order_id text;';

export async function cleaningServiceFixture({auto=false,totals=true,save=totals,staleNoRetry=true,chain=LATEST?CHAIN:[],after=LATEST&&staleNoRetry?NEWEST:[],db=new PGlite()}={}){
 const day=await installCleaningFixture(db,auto?{latest:false}:{});
 await db.exec('update table_operations_private.config set enabled=true');
 let activation=null;
 if(auto){await db.exec(AUTO_NORMAL);for(const m of chain)await db.exec(m);if(staleNoRetry)await db.exec(STALE_NO_RETRY);for(const m of after)await db.exec(m);activation=await enableAuto(db);}
 if(totals)await db.exec(auto||LATEST?CONTEXT_TOTALS:MANUAL_TOTALS);
 if(save)await db.exec(ORDER_COLUMNS+TOKENS+EVIDENCE_VERSION+(!(auto||LATEST)?MANUAL_SAVE:staleNoRetry?SAVE_EVIDENCE:SAVE_EVIDENCE.replace(/do \$\$ declare f record;[\s\S]*?end \$\$;/,'')));
 let failWrite=false,changeBeforeWrite=null,failRead=false,failReadAfterWrite=false;
 const adapter={rpc(requested,args){return {abortSignal:async()=>{
  // v2 contexts exist only after 20270101075637; PostgREST names a missing function PGRST202.
  const name=requested.replace(/_(context|confirm|payments)_v2$/,'_$1_v1');
  if(['tables_cleaning_context_v1','tables_auto_context_v1'].includes(name)&&failRead)return {data:null,error:{code:'offline'}};
  if(name==='tables_cleaning_confirm_v1'&&failWrite)return {data:null,error:typeof failWrite==='object'?failWrite:{code:'offline'}};
  if(name==='tables_cleaning_confirm_v1'&&changeBeforeWrite)await changeBeforeWrite(db);
  if(!['tables_cleaning_context_v1','tables_cleaning_confirm_v1','tables_auto_context_v1','tables_observe_payments_v1'].includes(name))throw Error('Unexpected RPC');
  // Looked up, not called: a failed call would end a test's own open transaction.
  if(requested!==name&&!(await db.query("select 1 from pg_proc where proname=$1",[requested])).rows.length)return {data:null,error:{code:'PGRST202'}};
  const fields=Object.keys(args),values=Object.values(args).map(v=>v&&typeof v==='object'?JSON.stringify(v):v);
  try{const data=(await db.query(`select public.${requested}(${fields.map((k,i)=>`${k} => $${i+1}`).join(',')}) r`,values)).rows[0].r;
   if(name==='tables_cleaning_confirm_v1'&&data?.saved&&failReadAfterWrite)failRead=true;
   return {data,error:null};}
  catch(error){return {data:null,error:{code:error.code,message:error.message}};}
 }};}};
 const deps={'server-only':{},'@/lib/supabase/server':{supabaseServer:adapter},
  '@/lib/store-settings/business-time-adapter':{loadBusinessTimeAdapter:async()=>({databaseBusinessDate:day,snapshot:createFallbackBusinessTimeSnapshot('2026-11-13'),context:{isOpen:true}})},
  '@/lib/store-settings/business-time-core':{addStoreDays},'@/lib/pos/cukcuk/open-orders-scope':{openOrdersScope:()=>scope},
  '@/lib/pos/cukcuk/open-orders-core':core,'@/lib/pos/cukcuk/open-orders-cron-policy':{evaluateOpenOrdersCronWindow},
  './baba-table-catalog':{babaTableCatalog},'./table-overview':policy,'./table-detail':detail,'./table-paid-usage':paidUsage,'./table-auto-normal':autoNormal,
  './daily-sales-summary':{fetchAllExactPages(){throw Error('Unexpected non-atomic read');}}};
 const overviewServer=loadTs('lib/sales/table-overview-server.ts',deps);
 /** Another server instance: same database, nothing remembered. */
 const newInstance=()=>loadTs('lib/sales/table-cleaning-server.ts',{...deps,'./table-overview-server':{validOrders:overviewServer.validOrders}});
 const service=newInstance();
 async function getDetail(id=tableId){
  const state=await service.readCleaningState(),catalog=babaTableCatalog();
  if(!state)throw Error('disabled');
  const result=detail.projectTableDetail({table:state.base.tables.find(t=>t.id===id),catalog:catalog.tables,overview:state.base,
   orders:state.context.snapshot.orders,receipts:state.context.receipts,now:new Date(),historyFrom:state.day});
  return service.decorateCleaningDetail(result);
 }
 return {db,day,service,newInstance,tableId,getDetail,adapter,activation,context:()=>context(db,day),setFailWrite:value=>{failWrite=value;},setBeforeWrite:fn=>{changeBeforeWrite=fn;},
  setFailRead:value=>{failRead=value;},setFailReadAfterWrite:value=>{failReadAfterWrite=value;}};
}
