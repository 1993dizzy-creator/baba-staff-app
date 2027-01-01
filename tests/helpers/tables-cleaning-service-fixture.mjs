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

export async function cleaningServiceFixture({auto=false,totals=true,staleNoRetry=true,chain=LATEST?CHAIN:[],after=LATEST&&staleNoRetry?NEWEST:[]}={}){
 const db=new PGlite(),day=await installCleaningFixture(db,auto?{latest:false}:{});
 await db.exec('update table_operations_private.config set enabled=true');
 let activation=null;
 if(auto){await db.exec(AUTO_NORMAL);for(const m of chain)await db.exec(m);if(staleNoRetry)await db.exec(STALE_NO_RETRY);for(const m of after)await db.exec(m);activation=await enableAuto(db);}
 if(totals)await db.exec(auto||LATEST?CONTEXT_TOTALS:MANUAL_TOTALS);
 let failWrite=false,changeBeforeWrite=null,failRead=false,failReadAfterWrite=false;
 const adapter={rpc(requested,args){return {abortSignal:async()=>{
  // v2 contexts exist only after 20270101075637; PostgREST names a missing function PGRST202.
  const name=requested.replace(/_context_v2$/,'_context_v1');
  if(['tables_cleaning_context_v1','tables_auto_context_v1'].includes(name)&&failRead)return {data:null,error:{code:'offline'}};
  if(name==='tables_cleaning_confirm_v1'&&failWrite)return {data:null,error:typeof failWrite==='object'?failWrite:{code:'offline'}};
  if(name==='tables_cleaning_confirm_v1'&&changeBeforeWrite)await changeBeforeWrite(db);
  if(!['tables_cleaning_context_v1','tables_cleaning_confirm_v1','tables_auto_context_v1','tables_observe_payments_v1'].includes(name))throw Error('Unexpected RPC');
  // Looked up, not called: a failed call would end a test's own open transaction.
  if(requested!==name&&!(await db.query("select 1 from pg_proc where proname=$1",[requested])).rows.length)return {data:null,error:{code:'PGRST202'}};
  const fields=Object.keys(args),values=Object.values(args).map(v=>typeof v==='object'?JSON.stringify(v):v);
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
