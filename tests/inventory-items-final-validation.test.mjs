import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {createHash} from 'node:crypto';
import {atomicInventoryDatabase} from './helpers/inventory-atomic-fixture.mjs';
import {safeFixture,snapshot as safeSnapshot} from './helpers/inventory-safe-correction-fixture.mjs';
import * as partnerSelectOptionsModule from '../lib/partners/select-options.ts';
import * as defaultSupplierModule from '../lib/inventory/default-supplier.ts';
import * as duplicatePartnerModule from '../lib/partners/duplicate-partner.ts';
import {createQuickSaveRecovery, confirmedQuickSave} from '../lib/inventory/quick-save-recovery.ts';
const load=(file,deps={})=>{const m={exports:{}};const code=ts.transpileModule(readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;new Function('require','module','exports',code)(name=>{assert.ok(name in deps,'unexpected dependency '+name);return deps[name];},m,m.exports);return m.exports;};
const version='2026-10-10T03:00:00.000Z';
function setup({role='owner',authenticated=true,inactive=false,race=false,closed=false,quantity=2,postCommitFailure=false,rpcHandler=null,correctionRows=[],stockCheck=null,paid=false,rootDate="2026-10-03",extraRoots=[],rootOverrides={},itemOverrides={},businessDate="2026-10-10",candidateOverride=undefined,transactionOverride=undefined,payableOverride=undefined,allocations=[],others=[],receiptNow=undefined,laterLogs=[],aliasNow=undefined,partnersNow=undefined,failTable=null,resolveError=null,aliasSyncs=[]}={}) {
 const calls=[],writes=[],projections=[];
 const item={id:1,item_name:'Oil',item_name_vi:'Dau',part:'kitchen',quantity,purchase_price:30000,supplier:'QA',supplier_partner_id:null,unit:'bottle',code:'QA',is_active:!inactive,updated_at:version,...itemOverrides};
 const root={id:12407,item_id:1,reason:'purchase',change_quantity:2,correction_of_inventory_log_id:null,business_date:rootDate,created_at:rootDate+'T03:00:00Z',unit:'bottle',new_supplier:'QA',new_purchase_price:30000,purchase_supplier_partner_id:null,...rootOverrides};
 const db={from(table){calls.push(table);let update,insert,filters=[];const q={select(){return q;},eq(k,v){filters.push([k,v]);return q;},is(k,v){filters.push([k,v]);return q;},neq(k,v){filters.push(['!'+k,v]);return q;},in(k,v){filters.push(['in:'+k,v]);return q;},order(){return q;},or(v){filters.push(['or',v]);return q;},gt(k,v){if(k==='id')filters.push(['gt:id',v]);return q;},lte(){return q;},limit(){return q;},update(v){update=v;return q;},insert(v){insert=v;return q;},single(){return q;},maybeSingle(){return q;},then(resolve,reject){let data=null;
 if(table==='inventory'){
  if(update){if(race)item.updated_at='2026-10-10T04:00:00.000Z';if(filters.every(([k,v])=>k.startsWith('!')?item[k.slice(1)]!==v:item[k]===v)){Object.assign(item,update);writes.push({table,update});data={...item};}}
  // The duplicate scan (id <> edited item, active only) sees the other items.
  else data=filters.some(([k])=>k==='!id')?others.filter(row=>filters.every(([k,v])=>k.startsWith('!')?row[k.slice(1)]!==v:row[k]===v)):{...item};
 }else if(table==='inventory_logs'){if(insert){if(postCommitFailure)throw Error('audit transport unavailable');writes.push({table,insert});data={id:101,...insert};}else if(filters.some(([k])=>k==='or'))data=receiptNow===undefined?root:receiptNow;else if(filters.some(([k])=>k==='gt:id'))data=typeof laterLogs==='function'?laterLogs():laterLogs;else if(filters.some(([k,v])=>k==='reason'&&v==='stock_check'))data=stockCheck;else if(filters.some(([k,v])=>(k==='correction_of_inventory_log_id'&&v!==null)||k==='in:correction_of_inventory_log_id'))data=correctionRows;else data=[root,...extraRoots];}
 else if(table==='business_partners')data=partnersNow??[{id:10,name:'QA',partner_type:'food',partner_subtype_id:3,is_active:true}];
 else if(table==='business_partner_subtypes')data=[{id:3,emoji:'🥩'}];
 else if(table==='business_partner_supplier_aliases')data=aliasNow!==undefined?aliasNow:[{id:20,supplier_name:'Alias',status:'linked',business_partner_id:10}];
 else if(table==='ledger_month_closures')data=closed?{month:'2026-10-01'}:null;
 else if(table==='ledger_candidates')data=candidateOverride!==undefined?candidateOverride:paid?{status:'confirmed',proposed_amount:60000,resolved_transaction_id:1}:null;
 else if(table==='ledger_transactions')data=transactionOverride!==undefined?transactionOverride:{id:1,status:'confirmed',type:'expense',source_type:'inventory_purchase_candidate',amount:60000,business_date:'2026-10-03',recognition_month:'2026-10-01'};
 else if(table==='ledger_payables')data=payableOverride!==undefined?payableOverride:paid?{id:1,status:'paid'}:null;
 else if(table==='ledger_payable_allocations')data=allocations;
 else throw Error('Unexpected table '+table);
 return Promise.resolve(failTable===table?{data:null,error:{message:'down'}}:{data,error:null}).then(resolve,reject);}};return q;},rpc:async(name,args)=>{calls.push(name);if(rpcHandler)return rpcHandler(name,args);if(name==='inventory_update_with_audit_v1'){
 if(race)item.updated_at='2026-10-10T04:00:00.000Z';
 if(JSON.stringify(item)!==JSON.stringify(args.p_expected_item))return {data:{status:'inventory_conflict'},error:null};
 if(postCommitFailure)return {data:null,error:{message:'audit transaction aborted'}};
 Object.assign(item,args.p_payload,{updated_at:'2026-10-10T05:00:00.000Z'});
 writes.push({table:'inventory',update:args.p_payload},{table:'inventory_logs',insert:{source_actor_user_id:args.p_actor_user_id}});
 return {data:{status:'ok',inventoryLogId:101},error:null};}
 if(name==='inventory_apply_purchase_correction_v3'){writes.push({rpc:name,args});return {data:{status:'ok',inventoryLogId:101,ledgerSync:{status:'synced',code:'REBOOKED',inventoryLogId:101}},error:null};}throw Error('Unexpected RPC '+name);}};
 const auth=authenticated?{ok:true,actor:{id:7,name:'Session actor',username:'qa',role}}:{ok:false,code:'RELOGIN_REQUIRED',status:401};
 const route=load('app/api/inventory/items/route.ts',{
 'next/server':{NextResponse:{json:Response.json}},'@supabase/supabase-js':{createClient:()=>db},
 '@/lib/auth/server-auth':{getAuthenticatedActor:async()=>auth},'@/lib/inventory/number':load('lib/inventory/number.ts'),
 '@/lib/inventory/keg-progress':{fetchKegProgressByItemId:async()=>new Map()},
 '@/lib/inventory/items-server':{canToggleInventoryItemActiveStatus:r=>['owner','master','manager','leader'].includes(r),fetchInventoryItems:()=>{throw Error('bulk read forbidden in selected route');},fetchActiveKegTrackingMappings:()=>[],getInventoryKegCandidateIds:()=>[],buildInventoryItemsResponse:({items})=>items},
 '@/lib/inventory/normalize':load('lib/inventory/normalize.ts'),
 '@/lib/inventory/duplicate-item':load('lib/inventory/duplicate-item.ts',{'./normalize.ts':load('lib/inventory/normalize.ts')}),
 '@/lib/inventory/inventory-business-time':{resolveInventoryBusinessDate:async()=>({businessDate})},
 '@/lib/inventory/purchase-correction-policy':load('lib/inventory/purchase-correction-policy.ts'),
 '@/lib/inventory/billed-amount':load('lib/inventory/billed-amount.ts'),
 '@/lib/inventory/price-logs':{insertInventoryPriceLog:async()=>{}},
 '@/lib/ledger/inventory-projection':{projectInventoryPurchaseLog:async(id,actor)=>{projections.push({id,actor});return {status:'synced',code:'REBOOKED',inventoryLogId:id};}},
 '@/lib/inventory/supplier-partners-server':{resolveInventorySupplier:async({payload})=>{calls.push('supplier-resolve');if(resolveError)throw Error(resolveError);return payload?.supplierPartnerId===10&&receiptNow!==undefined?{supplier:'Chợ',supplier_partner_id:10}:null;},applyResolvedInventorySupplier:p=>p},
 '@/lib/notifications/supplier-alias':{scheduleSupplierAliasNotifications:id=>aliasSyncs.push(id)},
 '@/lib/notifications/inventory-projection':{scheduleCommittedProjectionResult(){}},
 '@/lib/notifications/work':{scheduleWorkNotificationSweep(){}},
 '@/lib/partners/select-options':partnerSelectOptionsModule,
 '@/lib/inventory/default-supplier':defaultSupplierModule,
 '@/lib/partners/duplicate-partner':duplicatePartnerModule,
 '@/lib/inventory/reasons':load('lib/inventory/reasons.ts'),
 '@/lib/inventory/parts':load('lib/inventory/parts.ts'),
 '@/lib/inventory/writer-rpc':load('lib/inventory/writer-rpc.ts',{'server-only':{},'node:crypto':{createHash}}),
 });
 return {item,calls,writes,projections,get:(id=1,query='')=>route.GET(new Request('http://test/api/inventory/items?itemId='+id+query)),patch:body=>route.PATCH(new Request('http://test/api/inventory/items',{method:'PATCH',body:JSON.stringify(body)})),delete:body=>route.DELETE(new Request('http://test/api/inventory/items',{method:'DELETE',body:JSON.stringify(body)}))};
}
const edit=overrides=>({id:1,payload:{item_name:'Renamed'},source:'edit_form',reason:'other',expectedQuantity:2,expectedUpdatedAt:version,...overrides});

test('save-check/item-only GETs are authenticated, uncached, bounded to one item and never load POS or supplier masters',async()=>{
 const s=setup();const r=await s.get(1,'&saveCheck=true');const b=await r.json();assert.equal(r.status,200);
 assert.equal(r.headers.get('cache-control'),'no-store');assert.equal(b.actorId,7);assert.equal(b.data[0].id,1);assert.ok(Array.isArray(b.auditLogs));
 assert.deepEqual(s.calls,['inventory','inventory_logs']);assert.deepEqual(s.writes,[]);assert.deepEqual(s.projections,[]);
 const only=setup();assert.equal((await only.get(1,'&itemOnly=true')).status,200);assert.deepEqual(only.calls,['inventory']);
 const anon=setup({authenticated:false});assert.equal((await anon.get(1,'&saveCheck=true')).status,401);assert.deepEqual(anon.calls,[]);
 assert.equal((await setup({role:'staff',inactive:true}).get(1,'&saveCheck=true')).status,403);
});

test('quick save distinguishes rolled-back PostgreSQL timeout from lost transport and does not replay journal writes',async()=>{
 const previous=process.env.INVENTORY_WRITER_MODE;
 try{
  for(const journal of [false,true])for(const code of ['57014','08006']){
   if(journal)process.env.INVENTORY_WRITER_MODE='journal';else delete process.env.INVENTORY_WRITER_MODE;
   let writes=0;const s=setup({rpcHandler:async()=>{writes++;return {data:null,error:{code,message:'private details'}};}});
   const response=await s.patch(edit({mode:'quick-save',reason:'stock_check',payload:{quantity:3}}));const reply=await response.json();
   assert.equal(writes,1);assert.equal(reply.ok,false);assert.doesNotMatch(JSON.stringify(reply),/private details/);
   if(code==='57014'){assert.equal(reply.error,'inventory_save_timeout');assert.equal(reply.writeState,'not_saved');}
  }
 }finally{if(previous===undefined)delete process.env.INVENTORY_WRITER_MODE;else process.env.INVENTORY_WRITER_MODE=previous;}
 const normal=setup();const result=await normal.patch(edit({mode:'quick-save',reason:'stock_check',payload:{quantity:3}}));
 assert.equal(result.status,200);assert.match(result.headers.get('server-timing'),/inventory-write;dur=\d/);
});

const recoveryIntent={itemId:111,expectedQuantity:0,expectedUpdatedAt:version,payload:{quantity:1.5,supplier:'Romen',supplierPartnerId:10,purchase_price:30000},reason:'purchase',purchaseBilledAmount:{mode:'auto'}};
const recoveryItem={id:111,quantity:1.5,updated_at:'2026-10-10T05:00:00.000Z'};
const recoveryLog={id:14768,item_id:111,source_actor_user_id:7,source:'quick_save',reason:'purchase',created_at:'2026-10-10T05:00:00Z',prev_quantity:0,new_quantity:1.5,change_quantity:1.5,new_supplier:'Romen',purchase_supplier_partner_id:10,new_purchase_price:30000,billed_amount_mode:'auto',billed_amount:null};
const recoverySnapshot={ok:true,data:[recoveryItem],actorId:7,auditLogs:[recoveryLog]};

test('response-only loss / HTTP 500 / abort / invalid JSON recover exactly one committed Romen receipt without another write',async()=>{
 for(const failure of [()=>Promise.reject(new TypeError('lost response')),()=>Promise.reject(new DOMException('timeout','TimeoutError')),async()=>new Response('gateway',{status:504}),async()=>Response.json({ok:false},{status:500}),async()=>new Response('<html>',{status:200})]){
  const attempt=createQuickSaveRecovery(recoveryIntent);let writes=0,reads=0;
  const run=()=>attempt.run(()=>{writes++;return failure();},async()=>{reads++;return structuredClone(recoverySnapshot);});
  const result=await run();assert.equal(result.kind,'saved');assert.equal(result.item.quantity,1.5);assert.equal(result.reply.ledgerSync.inventoryLogId,14768);
  assert.equal(result.reply.ledgerSync.status,'pending','do not falsely confirm Ledger status');
  assert.equal((await run()).kind,'saved');assert.equal(writes,1);assert.equal(reads,1);assert.equal(1.5*recoveryLog.new_purchase_price,45000);
 }
});

test('uncertain save retains original intent, blocks duplicate clicks and only reads again; known rollback requires a matching unchanged row',async()=>{
 const attempt=createQuickSaveRecovery(recoveryIntent);let release;const gate=new Promise(resolve=>{release=resolve;});let writes=0,reads=0;
 const write=async()=>{writes++;await gate;throw Error('lost');};
 const read=async()=>{reads++;throw Error('lookup timeout');};
 const first=attempt.run(write,read);assert.equal((await attempt.run(write,read)).kind,'busy');release();assert.equal((await first).kind,'uncertain');
 assert.equal((await attempt.run(write,read)).kind,'uncertain');assert.equal(writes,1);assert.equal(reads,2);
 assert.equal((await attempt.run(write,async()=>recoverySnapshot)).kind,'saved');assert.equal(writes,1);
 const rollback=createQuickSaveRecovery(recoveryIntent);
 assert.equal((await rollback.run(async()=>Response.json({ok:false,error:'inventory_save_timeout',writeState:'not_saved'},{status:500}),async()=>({ok:true,data:[{id:111,quantity:0,updated_at:version}],actorId:7,auditLogs:[]}))).kind,'not_saved');
 const rejected=createQuickSaveRecovery(recoveryIntent);let unexpectedRead=0;
 assert.equal((await rejected.run(async()=>Response.json({ok:false,error:'INVENTORY_CONFLICT'},{status:409}),async()=>{unexpectedRead++;return recoverySnapshot;})).kind,'rejected');assert.equal(unexpectedRead,0);
});

test('quantity alone, another actor, stale/ambiguous logs, manual billed mismatch, missing version or concurrent changes never confirm success',()=>{
 for(const changes of [{auditLogs:[]},{actorId:8},{data:[{...recoveryItem,quantity:2}]},{data:[{...recoveryItem,updated_at:version}]},{auditLogs:[{...recoveryLog,created_at:version}]},{auditLogs:[recoveryLog,recoveryLog]},{auditLogs:[{...recoveryLog,id:14769,reason:'stock_check'},recoveryLog]},{auditLogs:[{...recoveryLog,new_purchase_price:40000}]},{auditLogs:[{...recoveryLog,purchase_supplier_partner_id:11}]},{auditLogs:[{...recoveryLog,billed_amount_mode:'manual',billed_amount:45000}]}])assert.equal(confirmedQuickSave(recoveryIntent,{...recoverySnapshot,...changes}),null);
 assert.equal(confirmedQuickSave({...recoveryIntent,expectedUpdatedAt:null},recoverySnapshot),null);
});

test('journal mode sends the authenticated actor and explicit event to the common writer RPC',async()=>{
 const previous=process.env.INVENTORY_WRITER_MODE;let captured;
 try{process.env.INVENTORY_WRITER_MODE='journal';const s=setup({rpcHandler:async(name,args)=>{captured={name,args};return {data:{status:'ok',inventoryLogId:101},error:null};}});
  const response=await s.patch(edit({payload:{quantity:3},inventoryEvent:{effectiveAt:'2026-10-12T12:00:00Z',proof:'synthetic measured quantity'}}));
  assert.equal(response.status,200);assert.equal(captured.name,'inventory_writer_apply_v1');assert.equal(captured.args.p_actor_user_id,7);assert.equal(captured.args.p_operation,'inventory_update_with_audit_v1');assert.equal(captured.args.p_event.effectiveAt,'2026-10-12T12:00:00Z');
 }finally{if(previous===undefined)delete process.env.INVENTORY_WRITER_MODE;else process.env.INVENTORY_WRITER_MODE=previous;}
});
test('history purge is refused before any write, and journal mode routes deletion to deactivation guidance',async()=>{
 const previous=process.env.INVENTORY_WRITER_MODE;
 try{delete process.env.INVENTORY_WRITER_MODE;const s=setup();assert.equal((await s.delete({id:1,deleteRelatedHistory:true})).status,409);assert.deepEqual(s.calls,[]);assert.deepEqual(s.writes,[]);
  process.env.INVENTORY_WRITER_MODE='journal';assert.equal((await s.delete({id:1})).status,409);assert.deepEqual(s.calls,[]);
 }finally{if(previous===undefined)delete process.env.INVENTORY_WRITER_MODE;else process.env.INVENTORY_WRITER_MODE=previous;}
});

test('predeploy: every hard delete is non-retryable without touching DB or Storage before/after install',async()=>{
 const previous=process.env.INVENTORY_WRITER_MODE;
 try{
  for(const mode of [undefined,'journal']){
   if(mode===undefined)delete process.env.INVENTORY_WRITER_MODE;else process.env.INVENTORY_WRITER_MODE=mode;
   for(const flags of [{},{deleteRelatedHistory:true},{deletePosMappings:true},{deletePosReferences:true}]){
    const s=setup();const r=await s.delete({id:1,...flags});assert.equal(r.status,409);
    const b=await r.json();assert.equal(b.retryable,false);assert.equal(b.nextAction,'deactivate_item');assert.deepEqual(s.calls,[]);assert.deepEqual(s.writes,[]);
   }
  }
  const staff=setup({role:'staff'});assert.equal((await staff.delete({id:1})).status,403);assert.deepEqual(staff.calls,[]);
  const auth=setup({authenticated:false});assert.equal((await auth.delete({id:1})).status,401);assert.deepEqual(auth.calls,[]);
 }finally{if(previous===undefined)delete process.env.INVENTORY_WRITER_MODE;else process.env.INVENTORY_WRITER_MODE=previous;}
});

test('predeploy: legacy save works with Shadow off; new DB lock/schema/permission errors have bounded retry contracts',async()=>{
 const previous=process.env.INVENTORY_WRITER_MODE;
 try{
  delete process.env.INVENTORY_WRITER_MODE;
  const normal=setup();assert.equal((await normal.patch(edit())).status,200);assert.equal(normal.writes.length,2);
  for(const [code,status,retryable] of [['40001',409,true],['55P03',409,true],['42501',403,false],['PGRST202',503,false],['42883',503,false],['08006',503,false]]){
   let n=0;const s=setup({rpcHandler:async()=>{n++;return {error:{code,message:'private SQL details'},data:null};}});
   const r=await s.patch(edit());assert.equal(r.status,status);const b=await r.json();assert.equal(b.retryable,retryable);assert.equal(n,1);assert.deepEqual(s.writes,[]);assert.doesNotMatch(JSON.stringify(b),/private SQL/);
  }
 }finally{if(previous===undefined)delete process.env.INVENTORY_WRITER_MODE;else process.env.INVENTORY_WRITER_MODE=previous;}
});
test('selected item GET rejects unauthenticated/invalid IDs before table reads',async()=>{const a=setup({authenticated:false});assert.equal((await a.get()).status,401);assert.equal(a.calls.length,0);const b=setup();for(const id of ['abc',0,-1,1.5])assert.equal((await b.get(id)).status,400);assert.equal(b.calls.length,0);});
test('selected GET actual response is a one-item array with mapped supplier aliases',async()=>{const s=setup();const r=await s.get();assert.equal(r.status,200);const body=await r.json();assert.equal(body.data.length,1);assert.equal(body.data[0].updated_at,version);assert.deepEqual(body.supplierAliases,[{id:20,supplierName:'Alias',status:'linked',businessPartnerId:10}]);assert.equal(s.calls.filter(t=>t==='inventory').length,1);
 // Same partner option shape as the bootstrap stream: type, effective emoji, active flag.
 assert.deepEqual(body.supplierPartners,[{id:10,name:'QA',partnerType:'food',emoji:'🥩',isActive:true}]);assert.equal(s.calls.filter(t=>t==='business_partner_subtypes').length,1);});
test('inactive selected GET/PATCH require leader permission; active staff edit remains allowed',async()=>{for(const role of ['staff','manager','leader','owner','master']){const s=setup({role,inactive:true});const status=role==='staff'?403:200;assert.equal((await s.get()).status,status);assert.equal((await s.patch(edit())).status,status);if(status===403)assert.equal(s.writes.length,0);}assert.equal((await setup({role:'staff'}).patch(edit())).status,200);});
test('PATCH 401 and active-status bypass cannot write',async()=>{const a=setup({authenticated:false});assert.equal((await a.patch(edit())).status,401);assert.equal(a.writes.length,0);const b=setup({role:'staff'});assert.equal((await b.patch(edit({payload:{is_active:false}}))).status,400);assert.equal(b.writes.length,0);});
test('stale metadata/quantity rejects before supplier resolution and all source writes',async()=>{for(const body of [edit({expectedUpdatedAt:'2026-10-09T00:00:00Z'}),edit({expectedQuantity:1})]){const s=setup();const r=await s.patch(body);assert.equal(r.status,409);assert.equal(s.writes.length,0);assert.ok(!s.calls.includes('supplier-resolve'));}});
test('compare-and-set rejects a concurrent change after the initial read, without an audit or price write',async()=>{const s=setup({race:true});const r=await s.patch(edit());assert.equal(r.status,409);assert.equal((await r.json()).error,'INVENTORY_CONFLICT');assert.equal(s.writes.length,0);assert.equal(s.item.item_name,'Oil');});
test('actual PATCH success has ok/mode/ledgerSync, no data; actor identity is server-controlled',async()=>{const s=setup();const body=await (await s.patch(edit({payload:{item_name:'Renamed',updated_by_name:'Spoof'}}))).json();assert.equal(body.ok,true);assert.ok(!('data' in body));assert.equal(s.item.updated_by_name,'Session actor');assert.equal(s.writes.filter(w=>w.table==='inventory_logs').length,1);assert.equal(s.item.quantity,2);assert.equal(s.item.purchase_price,30000);assert.equal(s.projections.length,0);});
test('replayed stale edit is rejected, producing one source log only',async()=>{const s=setup();assert.equal((await s.patch(edit())).status,200);assert.equal((await s.patch(edit())).status,409);assert.equal(s.writes.filter(w=>w.table==='inventory_logs').length,1);});
test('purchase reduction requires root confirmation; closed month rejects before source/RPC/ledger writes',async()=>{const body=edit({payload:{quantity:1,unit:'bottle',supplier:'QA',purchase_price:30000},reason:'purchase'});const s=setup();let r=await s.patch(body);assert.equal(r.status,409);const rejected=await r.json();assert.equal(rejected.error,'purchase_correction_selection_required');assert.equal(rejected.candidates[0].id,12407);assert.equal(s.writes.length,0);
 const closed=setup({closed:true});r=await closed.patch({...body,selectedPurchaseRootId:12407});assert.equal(r.status,409);assert.equal(closed.writes.length,0);assert.equal(closed.projections.length,0);
 const open=setup();r=await open.patch({...body,selectedPurchaseRootId:12407});assert.equal(r.status,200);assert.equal(open.writes[0].rpc,'inventory_apply_purchase_correction_v3');assert.equal(open.writes[0].args.p_expected_quantity,2);assert.deepEqual(open.projections,[]);assert.equal((await r.json()).ledgerSync.status,'synced');
});


test('real log GET omits cancelled #613, retains inactive history, and leaves raw audit roots unchanged',async()=>{
 const rows=[{id:12407,item_id:613,item_name:'Cancelled oil',reason:'purchase',change_quantity:2,business_date:'2026-10-03',created_at:'2026-10-03T03:00:00Z',correction_of_inventory_log_id:null},
 {id:12883,item_id:613,reason:'purchase',change_quantity:-2,business_date:'2026-10-10',created_at:'2026-10-10T03:00:00Z',correction_of_inventory_log_id:12407},
 {id:800,item_id:999,item_name:'Inactive historical purchase',is_active:false,reason:'purchase',change_quantity:3,business_date:'2026-10-03',created_at:'2026-10-03T03:00:00Z',correction_of_inventory_log_id:null}];
 const original=JSON.stringify(rows),selects=[];
 const db={from(table){assert.equal(table,'inventory_logs');let filters=[];const q={select(fields){selects.push(fields);return q;},eq(k,v){filters.push(row=>row[k]===v);return q;},in(k,values){filters.push(row=>values.includes(row[k]));return q;},order(){return q;},limit(){return q;},range(){return q;},returns(){return q;},then(resolve,reject){return Promise.resolve({data:rows.filter(row=>filters.every(f=>f(row))),error:null}).then(resolve,reject);}};return q;}};
 const route=load('app/api/inventory/logs/route.ts',{
 'next/server':{NextResponse:{json:Response.json}},'@/lib/inventory/daily-effective-purchases':load('lib/inventory/daily-effective-purchases.ts'),
 '@/lib/auth/server-auth':{getAuthenticatedActor:async()=>({ok:true,actor:{id:7,role:'owner'}})},
 '@/lib/inventory/reasons':load('lib/inventory/reasons.ts'),
 '@/lib/inventory/keg-replacement-summary':{fetchPreviousKegSessionSummariesByLogId:async()=>new Map(),fetchPreviousKegSummariesByLogId:async()=>new Map()},
 '@/lib/inventory/current-item-names-server':load('lib/inventory/current-item-names-server.ts',{'server-only':{}}),'@/lib/supabase/server':{supabaseServer:db},'@/lib/inventory/log-sync-server':{},'@/lib/ledger/inventory-projection':{},'@/lib/inventory/supplier-partners-server':{},'@/lib/inventory/price-logs':{},'@/lib/notifications/work':{scheduleWorkNotificationSweep(){}},
 });
 for(const view of ['', '&view=cards']){
 const response=await route.GET(new Request('http://test/api/inventory/logs?mode=logs&businessDate=2026-10-03&effectivePurchases=true'+view));
 assert.equal(response.status,200);const body=await response.json();assert.deepEqual(body.data.map(row=>row.id),[800]);assert.equal(body.data[0].change_quantity,3);
 }
 const raw=await (await route.GET(new Request('http://test/api/inventory/logs?mode=logs&businessDate=2026-10-03'))).json();assert.deepEqual(raw.data.map(row=>row.id),[12407,800]);assert.equal(JSON.stringify(rows),original);
 assert.ok(selects.some(fields=>fields.includes('correction_of_inventory_log_id')));
});


test('ordinary audit failure returns 500 and preserves the item, with no nontransactional fallback',async()=>{
 const s=setup({postCommitFailure:true});const r=await s.patch(edit());assert.equal(r.status,500);
 assert.equal(s.item.item_name,'Oil');assert.equal(s.writes.length,0);assert.equal((await r.json()).ok,false);
 const replay=await s.patch(edit());assert.equal(replay.status,500);assert.equal(s.writes.length,0);
});

async function actualRpcSetup(){
 const db=await atomicInventoryDatabase();await db.exec(`insert into users(id,role,is_active,app_login_enabled,name,username) values(7,'owner',true,true,'Session actor','qa');
 update inventory set quantity=2,purchase_price=30000,item_name='Oil',item_name_vi='Dau',part='kitchen',supplier='QA',supplier_partner_id=null,unit='bottle',code='QA',updated_at='2026-10-10T03:00:00Z' where id=1;`);
 const s=setup({rpcHandler:async(name,args)=>{try{
  const entries=Object.entries(args);const sql='select '+name+'('+entries.map(([key],i)=>key+'=> $'+(i+1)).join(',')+') as result';
  const data=(await db.query(sql,entries.map(([,v])=>v!==null&&typeof v==='object'?JSON.stringify(v):v))).rows[0].result;return {data,error:null};
 }catch(error){return {data:null,error};}}});return {db,s};
}
test('actual API -> actual DB RPC: audit failure is 500/ok:false, all data rolls back; retry succeeds',async()=>{
 const {db,s}=await actualRpcSetup();try{
  const before=(await db.query('select to_jsonb(i) as item from inventory i where id=1')).rows[0].item;
  await db.exec(`create function qa_api_fail() returns trigger language plpgsql as $$begin raise exception 'QA_REQUIRED_AUDIT_FAILURE';end$$;
    create trigger qa_api_fail before insert on inventory_logs for each row execute function qa_api_fail()`);
  const r=await s.patch(edit());assert.equal(r.status,500);assert.equal((await r.json()).ok,false);
  assert.deepEqual((await db.query('select to_jsonb(i) as item from inventory i where id=1')).rows[0].item,before);
  assert.equal(s.writes.length,0);assert.equal(s.projections.length,0);
  await db.exec('drop trigger qa_api_fail on inventory_logs');const success=await s.patch(edit());assert.equal(success.status,200);assert.equal((await success.json()).ok,true);
  assert.equal((await db.query('select item_name from inventory where id=1')).rows[0].item_name,'Renamed');
  assert.equal((await s.patch(edit())).status,409);
 }finally{await db.close();}
});
test('actual API -> actual DB RPC: change between read and write is 409 and preserves other admin data',async()=>{
 const {db,s}=await actualRpcSetup();try{
  await db.exec("update inventory set item_name='Other admin' where id=1");
  const r=await s.patch(edit());assert.equal(r.status,409);assert.equal((await r.json()).error,'INVENTORY_CONFLICT');
  assert.equal((await db.query('select item_name from inventory where id=1')).rows[0].item_name,'Other admin');
  assert.equal((await db.query('select * from inventory_logs where id<>100')).rows.length,0);assert.equal(s.writes.length,0);
 }finally{await db.close();}
});
test('missing transaction RPC never falls back to separate writes or displays success',async()=>{
 const s=setup({rpcHandler:async()=>({data:null,error:{code:'PGRST202'}})});const r=await s.patch(edit());assert.equal(r.status,503);assert.equal((await r.json()).ok,false);assert.equal(s.writes.length,0);assert.equal(s.item.item_name,'Oil');
});
test('correction passes complete read snapshot and maps DB metadata conflict to 409 without projection',async()=>{
 const s=setup({rpcHandler:async(name,args)=>{assert.equal(name,'inventory_apply_purchase_correction_v3');assert.deepEqual(args.p_expected_item,s.item);return {data:{status:'inventory_conflict'},error:null};}});
 const r=await s.patch(edit({payload:{quantity:1,unit:'bottle',supplier:'QA',purchase_price:30000},reason:'purchase',selectedPurchaseRootId:12407}));assert.equal(r.status,409);assert.equal((await r.json()).ok,false);assert.equal(s.writes.length,0);assert.equal(s.projections.length,0);
});

test('ordinary RPC correction guard returns 409 without success, source fallback or projection',async()=>{
 const s=setup({rpcHandler:async(name)=>{assert.equal(name,'inventory_update_with_audit_v1');return {data:{status:'purchase_correction_required'},error:null};}});const r=await s.patch(edit());assert.equal(r.status,409);const body=await r.json();assert.equal(body.ok,false);assert.equal(body.error,'purchase_correction_required');assert.equal(s.writes.length,0);assert.equal(s.projections.length,0);
});
for(const [dbStatus,httpStatus] of [['not_found',404],['forbidden',403],['quantity_conflict',409],['invalid_payload',400]])test('correction RPC '+dbStatus+' maps to HTTP '+httpStatus+' without success or projection',async()=>{
 const s=setup({rpcHandler:async(name)=>{assert.equal(name,'inventory_apply_purchase_correction_v3');return {data:{status:dbStatus},error:null};}});const r=await s.patch(edit({payload:{quantity:1,unit:'bottle',supplier:'QA',purchase_price:30000},reason:'purchase',selectedPurchaseRootId:12407}));assert.equal(r.status,httpStatus);assert.equal((await r.json()).ok,false);assert.equal(s.projections.length,0);assert.equal(s.writes.length,0);
});

test('missing atomic correction v3 fails without legacy or post-commit projection fallback',async()=>{
 const s=setup({rpcHandler:async(name)=>{assert.equal(name,'inventory_apply_purchase_correction_v3');return {data:null,error:{code:'PGRST202'}};}});
 const r=await s.patch(edit({payload:{quantity:1,unit:'bottle',supplier:'QA',purchase_price:30000},reason:'purchase',selectedPurchaseRootId:12407}));assert.equal(r.status,503);assert.equal((await r.json()).ok,false);assert.equal(s.writes.length,0);assert.equal(s.projections.length,0);
});
test('quick-save automatically links one receipt from today and calls the existing atomic RPC once',async()=>{
 const s=setup({role:'staff',rootDate:'2026-10-10',correctionRows:[{id:10,correction_of_inventory_log_id:12407,change_quantity:-0.5}]});
 const body=edit({mode:'quick-save',source:'quick_save',payload:{quantity:1,unit:'bottle',supplier:'QA',purchase_price:30000},reason:'purchase'});
 const saved=await s.patch(body);assert.equal(saved.status,200);assert.equal(s.writes.length,1);assert.equal(s.writes[0].rpc,'inventory_apply_purchase_correction_v3');assert.equal(s.writes[0].args.p_purchase_log_id,12407);assert.deepEqual(s.projections,[]);
});
test('automatic quick-save cannot overcorrect a partially corrected receipt',async()=>{
 const s=setup({rootDate:'2026-10-10',correctionRows:[{correction_of_inventory_log_id:12407,change_quantity:-1.5}]});const r=await s.patch(edit({mode:'quick-save',source:'quick_save',payload:{quantity:1},reason:'purchase'}));assert.equal(r.status,409);assert.equal((await r.json()).error,'purchase_correction_exceeds_purchase');assert.deepEqual(s.writes,[]);
});
test('fully cancelled receipts are not proposed for another negative correction',async()=>{
 const s=setup({rootDate:"2026-10-10",correctionRows:[{correction_of_inventory_log_id:12407,change_quantity:-2}]});const r=await s.patch(edit({mode:'quick-save',source:'quick_save',payload:{quantity:1},reason:'purchase'}));assert.equal((await r.json()).error,'purchase_correction_root_not_found');assert.deepEqual(s.writes,[]);
});
test('both purchase editors preserve later physical stock, including a zero-delta count',async()=>{
 for(const mode of ['quick-save','edit']){const s=setup({rootDate:"2026-10-10",stockCheck:{id:13000,reason:'stock_check',created_at:'2026-10-11T00:00:00Z',change_quantity:0}});const r=await s.patch(edit({mode,source:mode==='quick-save'?'quick_save':'edit_form',payload:{quantity:1},reason:'purchase',autoSelectPurchaseRoot:true}));assert.equal(r.status,409);assert.equal((await r.json()).error,'purchase_correction_later_stock_check');assert.deepEqual(s.writes,[]);}
});
test('quick correction retains paid and closed-month protections with no writes',async()=>{
 for(const option of [{paid:true},{closed:true}]){const s=setup({...option,rootDate:"2026-10-10"});const r=await s.patch(edit({mode:'quick-save',source:'quick_save',payload:{quantity:1},reason:'purchase'}));assert.equal(r.status,409);assert.equal((await r.json()).error,'purchase_correction_review_required');assert.deepEqual(s.writes,[]);}
});
test('an automatic quick correction preserves the atomic RPC conflict result and never falls back',async()=>{
 const s=setup({rootDate:"2026-10-10",rpcHandler:async()=>({data:{status:'inventory_conflict'},error:null})});const r=await s.patch(edit({mode:'quick-save',source:'quick_save',payload:{quantity:1},reason:'purchase'}));assert.equal(r.status,409);assert.deepEqual(s.writes,[]);assert.deepEqual(s.projections,[]);
});

test('privileged emergency corrections also preserve later physical counts',async()=>{
 const s=setup({stockCheck:{id:13000,reason:'stock_check',created_at:'2026-10-04T00:00:00Z',change_quantity:0}});const response=await s.patch(edit({payload:{quantity:1},reason:'purchase',correction_of_inventory_log_id:12407}));assert.equal(response.status,409);assert.equal((await response.json()).error,'purchase_correction_later_stock_check');assert.deepEqual(s.writes,[]);
});
test('unknown physical-count chronology fails closed instead of changing stock',async()=>{
 const s=setup({stockCheck:{id:13000,reason:'stock_check',created_at:'invalid'}});const response=await s.patch(edit({payload:{quantity:1},reason:'purchase',selectedPurchaseRootId:12407}));assert.equal(response.status,409);assert.equal((await response.json()).error,'purchase_correction_review_required');assert.deepEqual(s.writes,[]);
});

test('automatic resolution rejects previous-day, wrong-price, missing and ambiguous receipts without any writes',async()=>{
 for(const options of [{},{rootDate:'2026-10-10',rootOverrides:{new_purchase_price:29000}},{rootDate:'2026-10-10',rootOverrides:{unit:'kg'}},{rootDate:'2026-10-10',rootOverrides:{new_supplier:'Another supplier'}},{rootDate:'2026-10-10',extraRoots:[{id:12408,item_id:1,reason:'purchase',change_quantity:1,correction_of_inventory_log_id:null,business_date:'2026-10-10',created_at:'2026-10-10T04:00:00Z',unit:'bottle',new_supplier:'QA',new_purchase_price:30000,purchase_supplier_partner_id:null}]}]){
  for(const mode of ['quick-save','edit']){const s=setup(options);const r=await s.patch(edit({mode,reason:'purchase',autoSelectPurchaseRoot:true,payload:{quantity:1}}));assert.equal(r.status,409);assert.ok(['purchase_correction_root_not_found','purchase_correction_ambiguous'].includes((await r.json()).error));assert.deepEqual(s.writes,[]);assert.deepEqual(s.projections,[]);}
 }
});
test('caller cannot force a chosen quick-save root or bypass the expected-quantity requirement',async()=>{
 for(const body of [edit({mode:'quick-save',reason:'purchase',payload:{quantity:1},selectedPurchaseRootId:12407}),edit({mode:'quick-save',reason:'purchase',payload:{quantity:1},expectedQuantity:undefined})]){const s=setup({rootDate:'2026-10-10'});const r=await s.patch(body);assert.equal(r.status,400);assert.deepEqual(s.writes,[]);}
});
test('edit form automatically links today without returning candidate selectors',async()=>{
 const s=setup({rootDate:'2026-10-10',role:'staff'});const r=await s.patch(edit({reason:'purchase',autoSelectPurchaseRoot:true,payload:{quantity:1}}));assert.equal(r.status,200);const b=await r.json();assert.equal(b.candidates,undefined);assert.equal(s.writes[0].args.p_purchase_log_id,12407);
});
test('automatic same-day API -> actual v3 SQL rebooks one expense and preserves audit and unpaid links',async()=>{
 const db=await safeFixture();try{
  await db.exec("insert into users(id,role,is_active,app_login_enabled,name,username) values(7,'staff',true,true,'Session actor','qa')");
  const old=await safeSnapshot(db);const row=(await db.query('select * from inventory_logs where id=100')).rows[0];const root={...row,business_date:row.business_date.toISOString().slice(0,10),created_at:row.created_at.toISOString()};
  const s=setup({role:'staff',quantity:Number(old.quantity),itemOverrides:old,rootOverrides:root,businessDate:'2026-10-11',rpcHandler:async(name,args)=>{try{const entries=Object.entries(args),data=(await db.query('select '+name+'('+entries.map(([key],i)=>key+'=> $'+(i+1)).join(',')+') as result',entries.map(([,v])=>v!==null&&typeof v==='object'?JSON.stringify(v):v))).rows[0].result;return {data,error:null};}catch(error){return {data:null,error};}}});
  const response=await s.patch(edit({mode:'quick-save',reason:'purchase',expectedQuantity:Number(old.quantity),expectedUpdatedAt:old.updated_at,payload:{quantity:9}}));
  assert.equal(response.status,200,JSON.stringify(await response.clone().json()));assert.equal((await response.json()).ledgerSync.code,'REBOOKED');assert.equal(Number((await db.query('select quantity from inventory where id=1')).rows[0].quantity),9);
  assert.equal(Number((await db.query('select sum(amount*economic_effect_sign) as n from ledger_transactions')).rows[0].n),180000);
  assert.equal(Number((await db.query("select count(*) as n from ledger_transactions where source_type='inventory_purchase_reversal'")).rows[0].n),1);
  assert.equal(Number((await db.query('select correction_of_inventory_log_id as id from inventory_logs where correction_of_inventory_log_id=100')).rows[0].id),100);
  assert.equal(Number((await db.query("select count(*) as n from ledger_audit_logs where action='inventory_purchase_auto_corrected'")).rows[0].n),1);
  assert.equal(Number((await db.query("select count(*) as n from ledger_payables where status='unpaid' and original_amount=180000")).rows[0].n),1);
 }finally{await db.close();}
});

const alertRoot=id=>({id,item_id:1,reason:'purchase',change_quantity:2,correction_of_inventory_log_id:null,business_date:'2026-10-10',created_at:'2026-10-10T03:00:00Z',unit:'bottle',new_supplier:'QA',new_purchase_price:30000,purchase_supplier_partner_id:null});
test('ambiguous error keeps its code and reports exactly the compatible effective candidate count',async()=>{
 const s=setup({rootDate:'2026-10-10',extraRoots:[alertRoot(12408),alertRoot(12409),{...alertRoot(12410),unit:'kg'},alertRoot(12411)],correctionRows:[{correction_of_inventory_log_id:12411,change_quantity:-2}]});
 const response=await s.patch(edit({mode:'quick-save',reason:'purchase',payload:{quantity:1}}));assert.equal(response.status,409);const b=await response.json();assert.equal(b.error,'purchase_correction_ambiguous');assert.equal(b.blockReason,'multiple_candidates');assert.equal(b.candidateCount,3);assert.equal(b.candidateCountExact,true);assert.equal(b.candidates,undefined);assert.deepEqual(s.writes,[]);assert.deepEqual(s.projections,[]);
});
test('candidate truncation never claims an exact count or chooses a receipt',async()=>{
 const s=setup({rootDate:'2026-10-10',extraRoots:Array.from({length:1000},(_,i)=>alertRoot(20000+i))});const r=await s.patch(edit({mode:'quick-save',reason:'purchase',payload:{quantity:1}}));assert.equal(r.status,409);const b=await r.json();assert.equal(b.error,'purchase_correction_ambiguous');assert.equal(b.blockReason,'candidate_limit');assert.equal(b.candidateCountExact,false);assert.deepEqual(s.writes,[]);
});
for(const [name,options,code,blockReason] of [
 ['paid',{paid:true},'purchase_correction_review_required','payment_completed'],
 ['allocated',{paid:true,payableOverride:{id:1,status:'unpaid'},allocations:[{allocated_amount:100}]},'purchase_correction_review_required','payment_allocated'],
 ['other payment state',{paid:true,payableOverride:{id:1,status:'cancelled'}},'purchase_correction_review_required','payment_state'],
 ['closed month',{closed:true},'purchase_correction_review_required','month_closed'],
 ['missing ledger transaction',{paid:true,transactionOverride:null},'purchase_correction_review_required','ledger_transaction_missing'],
 ['changed ledger amount',{paid:true,transactionOverride:{amount:50000}},'purchase_correction_review_required','ledger_amount_changed'],
 ['dismissed source',{candidateOverride:{status:'dismissed'}},'purchase_correction_review_required','purchase_dismissed'],
 ['unknown physical check',{stockCheck:{id:13000,reason:'stock_check',created_at:'invalid'}},'purchase_correction_review_required','physical_count_unverified'],
 ['later physical check',{stockCheck:{id:13000,reason:'stock_check',created_at:'2026-10-11T00:00:00Z'}},'purchase_correction_later_stock_check',undefined],
 ['overcorrection',{correctionRows:[{correction_of_inventory_log_id:12407,change_quantity:-1.5}]},'purchase_correction_exceeds_purchase',undefined],
 ['quantity conflict',{},'QUANTITY_CONFLICT',undefined],
])test('server reports '+name+' from the actual guard without source or ledger writes',async()=>{
 const s=setup({rootDate:'2026-10-10',...options});const r=await s.patch(edit({mode:'quick-save',reason:'purchase',payload:{quantity:1},...(name==='quantity conflict'?{expectedQuantity:1}:{})}));assert.equal(r.status,409);const b=await r.json();assert.equal(b.error,code);assert.equal(b.blockReason,blockReason);assert.deepEqual(s.writes,[]);assert.deepEqual(s.projections,[]);
});

// #624 (production, read only 2026-10-29): Korean name blank, Vietnamese "Dầu ớt cay nóng 500ml",
// kitchen/조미료, code ''. Same-category active items as stored, incl. the two closest names.
const item624={id:1,item_name:'',item_name_vi:'Dầu ớt cay nóng 500ml',part:'kitchen',category:'조미료',category_vi:'Gia vị',code:'',supplier:'QA',supplier_partner_id:null};
const seasoning=[
 {id:189,item_name:'해표)고추맛기름 1.8L',item_name_vi:'Dầu ớt',code:'',part:'kitchen',category:'조미료',category_vi:'Gia vị',is_active:true},
 {id:343,item_name:'사테 고추기름',item_name_vi:'Sốt cô gái thái',code:'',part:'kitchen',category:'조미료',category_vi:'Gia vị',is_active:true},
 {id:613,item_name:'',item_name_vi:'Dầu oliu extra virgin 750ml',code:'',part:'kitchen',category:'기타',category_vi:'Khác',is_active:false},
];
// The editor's KO-language payload: the typed Korean name and the unchanged Vietnamese name.
const addKorean=name=>edit({payload:{item_name:name,item_name_vi:'Dầu ớt cay nóng 500ml',code:'',part:'kitchen',category:'조미료',category_vi:'Gia vị'}});
test('#624: adding only a Korean name saves; the item never matches itself (id excluded, active only)',async()=>{
 const s=setup({itemOverrides:item624,others:seasoning});
 const r=await s.patch(addKorean('고추기름 500ml'));
 assert.equal(r.status,200);assert.equal(s.item.item_name,'고추기름 500ml');assert.equal(s.item.item_name_vi,'Dầu ớt cay nóng 500ml');
 // Its own Vietnamese name is unchanged and unique: no 409 even with the same code '' everywhere.
 const again=setup({itemOverrides:{...item624},others:[{...item624,id:1,is_active:true}]});
 assert.equal((await again.patch(addKorean('칠리오일 500ml'))).status,200,'a row with the same id is excluded by the query');
});
test('#624: a Korean name equal to another active item is still a 409 that names that item; nothing is written',async()=>{
 const s=setup({itemOverrides:item624,others:seasoning});
 const r=await s.patch(addKorean(' 해표)고추맛기름  1.8l '));
 assert.equal(r.status,409);const body=await r.json();
 assert.equal(body.error,'inventory_item_duplicate_name_code');assert.equal(body.duplicateItem.id,189);
 assert.deepEqual(body.duplicateMatchedFields,['item_name']);assert.equal(s.writes.length,0);assert.equal(s.item.item_name,'');
 // A Vietnamese collision (accent/case-insensitive) is reported as such.
 const vi=setup({itemOverrides:item624,others:seasoning});
 const viBody=await (await vi.patch(edit({payload:{item_name:'새 고추기름',item_name_vi:'DẦU ỚT',code:''}}))).json();
 assert.deepEqual([viBody.duplicateItem.id,viBody.duplicateMatchedFields],[189,['item_name_vi']]);
 // A different code is not a duplicate (existing policy), an inactive namesake is ignored on edit.
 assert.equal((await setup({itemOverrides:item624,others:seasoning}).patch(edit({payload:{item_name:'해표)고추맛기름 1.8L',item_name_vi:'Dầu ớt cay nóng 500ml',code:'624'}}))).status,200);
 assert.equal((await setup({itemOverrides:item624,others:seasoning}).patch(addKorean('Dầu oliu extra virgin 750ml'))).status,200);
});

// /inventory/snapshots 입고 수정: PATCH mode "purchase-receipt-edit" calls only the receipt-edit RPC.
const receiptEdit=overrides=>({mode:'purchase-receipt-edit',id:1,purchaseLogId:12407,expectedQuantity:2,expectedUpdatedAt:version,payload:{quantity:3,purchase_price:31000,supplier:'QA',supplierPartnerId:null,note:'memo',reason:'영수증 확인'},...overrides});
const receiptRpc=(result,calls=[])=>async(name,args)=>{calls.push({name,args});assert.equal(name,'inventory_apply_purchase_receipt_edit_v1');return {data:result,error:null};};
test('receipt edit: server date, session actor and expected item reach the RPC; item details are not sent as a payload',async()=>{
 const calls=[],s=setup({rpcHandler:receiptRpc({status:'ok',inventoryLogId:101,completion:'complete',ledgerSync:{status:'synced',code:'REBOOKED'}},calls)});
 const r=await s.patch(receiptEdit());assert.equal(r.status,200);const body=await r.json();assert.equal(body.ok,true);assert.equal(body.ledgerSync.code,'REBOOKED');assert.equal(body.completion,'complete');
 // A name-only supplier is passed as recorded (no partner id attached by the resolver).
 assert.equal(s.calls.includes('supplier-resolve'),false);
 assert.equal(calls.length,1);const args=calls[0].args;
 assert.deepEqual(Object.keys(args).sort(),['p_actor_user_id','p_business_date','p_edit','p_expected_item','p_expected_quantity','p_item_id','p_purchase_log_id']);
 assert.equal(args.p_item_id,1);assert.equal(args.p_purchase_log_id,12407);assert.equal(args.p_actor_user_id,7);assert.equal(args.p_business_date,'2026-10-10');
 assert.equal(args.p_expected_quantity,2);assert.equal(args.p_expected_item.updated_at,version);
 assert.deepEqual(args.p_edit,{quantity:3,purchase_price:31000,supplier:'QA',supplier_partner_id:null,note:'memo',reason:'영수증 확인'});
 assert.equal(s.writes.length,0);assert.equal(s.projections.length,0);assert.equal(s.item.purchase_price,30000);
 // A selected partner goes through the shared resolver; partial completions are passed on as such.
 const partner=[],p=setup({rpcHandler:receiptRpc({status:'ok',completion:'ledger_pending',ledgerSync:{status:'pending',code:'RESOLUTION_REQUIRED'}},partner)});
 const pr=await p.patch(receiptEdit({payload:{quantity:3,purchase_price:31000,supplier:'QA',supplierPartnerId:10,note:null,reason:'x'}}));
 assert.equal(pr.status,200);assert.equal((await pr.json()).completion,'ledger_pending');assert.ok(p.calls.includes('supplier-resolve'));
 assert.equal(partner[0].args.p_edit.supplier_partner_id,10);
});
test('receipt edit: malformed requests and stale versions never reach the RPC',async()=>{
 for(const [body,status] of [
  [receiptEdit({purchaseLogId:0}),400],[receiptEdit({purchaseLogId:'x'}),400],[receiptEdit({expectedQuantity:undefined}),400],
  [Object.fromEntries(Object.entries(receiptEdit()).filter(([key])=>key!=='expectedUpdatedAt')),400],[receiptEdit({payload:{quantity:1,item_name:'Renamed',reason:'x'}}),400],
  [receiptEdit({payload:{quantity:1,is_active:false,reason:'x'}}),400],
  [receiptEdit({expectedUpdatedAt:'2026-10-09T00:00:00Z'}),409],[receiptEdit({expectedQuantity:1}),409],
 ]){const calls=[],s=setup({rpcHandler:receiptRpc({status:'ok'},calls)});const r=await s.patch(body);assert.equal(r.status,status,JSON.stringify(body));assert.equal(calls.length,0);}
 const a=setup({authenticated:false});assert.equal((await a.patch(receiptEdit())).status,401);
 const inactive=setup({role:'staff',inactive:true,rpcHandler:receiptRpc({status:'ok'})});assert.equal((await inactive.patch(receiptEdit())).status,403);
});
test('receipt edit: RPC statuses map to HTTP status and keep the block reason for the message',async()=>{
 for(const [result,status,error,blockReason] of [
  [{status:'quantity_conflict'},409,'quantity_conflict'],[{status:'inventory_conflict'},409,'inventory_conflict'],
  [{status:'supplier_change_forbidden'},403,'supplier_change_forbidden'],[{status:'forbidden'},403,'forbidden'],
  [{status:'not_found'},404,'not_found'],[{status:'invalid_payload'},400,'invalid_payload'],[{status:'no_change'},400,'no_change'],
  [{status:'purchase_correction_later_stock_check'},409,'purchase_correction_later_stock_check'],
  [{status:'inventory_quantity_negative'},409,'inventory_quantity_negative'],
  [{status:'purchase_correction_review_required',code:'PAYABLE_ALREADY_PAID',blockReason:'payment_completed'},409,'purchase_correction_review_required','payment_completed'],
  [{status:'purchase_correction_review_required',code:'MONTH_CLOSED',blockReason:'month_closed'},409,'purchase_correction_review_required','month_closed'],
  [null,409,'purchase_correction_failed'],
 ]){const s=setup({rpcHandler:receiptRpc(result)});const r=await s.patch(receiptEdit());const body=await r.json();
  assert.equal(r.status,status,JSON.stringify(result));assert.equal(body.ok,false);assert.equal(body.error,error);assert.equal(body.blockReason,blockReason);}
 const failing=setup({rpcHandler:async()=>({data:null,error:{code:'PGRST202'}})});assert.equal((await failing.patch(receiptEdit())).status,503);
});

// 실청구금액: every receipt path forwards the billed state; corrections never carry a manual amount.
test('billed amount: receipt edit and new-receipt saves forward it; invalid values and corrections stop before any RPC',async()=>{
 const calls=[],s=setup({rpcHandler:receiptRpc({status:'ok',completion:'complete',billedAmountMode:'manual',amount:303000,calculatedAmount:303450,ledgerSync:{status:'synced',code:'REBOOKED'}},calls)});
 const r=await s.patch(receiptEdit({purchaseBilledAmount:{mode:'manual',amount:303000}}));assert.equal(r.status,200);
 assert.deepEqual((await r.json()).billedAmount,{mode:'manual',amount:303000,calculated:303450});
 assert.deepEqual(calls[0].args.p_edit,{quantity:3,purchase_price:31000,supplier:'QA',supplier_partner_id:null,note:'memo',reason:'영수증 확인',billed_amount_mode:'manual',billed_amount:303000});
 const auto=[],a=setup({rpcHandler:receiptRpc({status:'ok',completion:'complete'},auto)});
 await a.patch(receiptEdit({purchaseBilledAmount:{mode:'auto'}}));assert.equal(auto[0].args.p_edit.billed_amount_mode,'auto');assert.equal(auto[0].args.p_edit.billed_amount,null);
 // An older client sends nothing: the RPC carries the receipt's current state.
 const legacy=[],l=setup({rpcHandler:receiptRpc({status:'ok',completion:'complete'},legacy)});
 await l.patch(receiptEdit());assert.equal(Object.hasOwn(legacy[0].args.p_edit,'billed_amount_mode'),false);
 for(const value of [{mode:'manual',amount:0},{mode:'manual'},{mode:'auto',amount:5},{mode:'x'},'manual']){
  const bad=setup({rpcHandler:async()=>{throw Error('RPC must not run');}});
  const br=await bad.patch(receiptEdit({purchaseBilledAmount:value}));assert.equal(br.status,400,JSON.stringify(value));assert.equal((await br.json()).error,'invalid_billed_amount');
 }
 // Edit-form purchase increase: billed keys reach inventory_update_with_audit_v1 and its in-transaction projection is used.
 const saves=[],u=setup({rpcHandler:async(name,args)=>{saves.push({name,args});return {data:{status:'ok',inventoryLogId:101,ledgerSync:{status:'synced',code:'PROJECTED'}},error:null};}});
 const ur=await u.patch(edit({payload:{quantity:5.57,purchase_price:85000},reason:'purchase',purchaseBilledAmount:{mode:'manual',amount:303000}}));
 assert.equal(ur.status,200);assert.equal((await ur.json()).ledgerSync.code,'PROJECTED');assert.equal(u.projections.length,0,'no second projection');
 assert.equal(saves[0].name,'inventory_update_with_audit_v1');assert.equal(saves[0].args.p_payload.billed_amount_mode,'manual');assert.equal(saves[0].args.p_payload.billed_amount,303000);
 // A stock check never carries billed keys.
 const checks=[],c=setup({rpcHandler:async(name,args)=>{checks.push(args);return {data:{status:'ok',inventoryLogId:101},error:null};}});
 await c.patch(edit({payload:{quantity:1},reason:'stock_check',purchaseBilledAmount:{mode:'auto'}}));assert.equal(Object.hasOwn(checks[0].p_payload,'billed_amount_mode'),false);
 // A same-day reduction is a correction of an existing receipt: manual is refused before v3.
 const q=setup({rootDate:'2026-10-10'});
 const qr=await q.patch(edit({mode:'quick-save',source:'quick_save',payload:{quantity:1,unit:'bottle',supplier:'QA',purchase_price:30000},reason:'purchase',purchaseBilledAmount:{mode:'manual',amount:5}}));
 assert.equal(qr.status,400);assert.equal((await qr.json()).error,'invalid_billed_amount');assert.deepEqual(q.writes,[]);
 // The DB guard on a manual receipt surfaces as a 409 pointing to 입고 수정.
 const g=setup({rootDate:'2026-10-10',rpcHandler:async name=>name==='inventory_apply_purchase_correction_v3'?{data:null,error:{message:'PURCHASE_BILLED_AMOUNT_EDIT_REQUIRED'}}:{data:{status:'ok',inventoryLogId:101},error:null}});
 const gr=await g.patch(edit({mode:'quick-save',source:'quick_save',payload:{quantity:1,unit:'bottle',supplier:'QA',purchase_price:30000},reason:'purchase'}));
 assert.equal(gr.status,409);const gb=await gr.json();assert.equal(gb.error,'purchase_billed_amount_edit_required');assert.equal(gb.blockReason,'billed_amount_manual');
});

// FINAL-QA-FIX-01 C: the item's default supplier follows a corrected receipt only when asked for, and only while it is still the one that receipt brought.
const oldSupplier={id:12407,new_supplier:'Sinh điểm',purchase_supplier_partner_id:null};
const moveReceipt=overrides=>receiptEdit({payload:{quantity:2,purchase_price:30000,supplier:'Chợ',supplierPartnerId:10,note:null,reason:'x'},changeDefaultSupplier:true,...overrides});
/** The log this edit writes itself: always the latest one of the receipt. */
const ownEdit={id:12450,reason:'purchase',source:'purchase_receipt_edit',change_quantity:0,correction_of_inventory_log_id:12407,prev_supplier:'Sinh điểm',new_supplier:'Chợ'};
const moveSetup=(options={},update=null)=>{const rpcs=[];const s=setup({itemOverrides:{supplier:'Sinh điểm'},receiptNow:oldSupplier,laterLogs:[ownEdit],...options,rpcHandler:async(name,args)=>{rpcs.push([name,args]);
 if(name==='inventory_apply_purchase_receipt_edit_v1'){s.item.updated_at='2026-10-10T04:30:00.000Z';return options.edited??{data:{status:'ok',inventoryLogId:12450,completion:'complete',ledgerSync:{status:'synced',code:'REBOOKED'}},error:null};}
 assert.equal(name,'inventory_update_with_audit_v1');if(update)return update(args);
 assert.equal(args.p_expected_item.updated_at,s.item.updated_at,'compared with the item as read after the receipt');Object.assign(s.item,args.p_payload);return {data:{status:'ok',inventoryLogId:102},error:null};}});return {s,rpcs};};
test('default supplier: the explicit choice writes the supplier alone, once, after the receipt; without it nothing changes',async()=>{
 const {s,rpcs}=moveSetup();const r=await s.patch(moveReceipt());assert.equal(r.status,200);const body=await r.json();
 assert.deepEqual([body.ok,body.completion,body.defaultSupplier],[true,'complete','changed']);assert.deepEqual(rpcs.map(([name])=>name),['inventory_apply_purchase_receipt_edit_v1','inventory_update_with_audit_v1']);
 const args=rpcs[1][1];assert.deepEqual(args.p_payload,{supplier:'Chợ',supplier_partner_id:10});assert.deepEqual([args.p_actor_user_id,args.p_reason,args.p_source],[7,'other','edit_form']);
 assert.deepEqual([s.item.supplier,s.item.supplier_partner_id,s.item.quantity,s.item.purchase_price],['Chợ',10,2,30000]);
 for(const flag of [undefined,false]){const plain=moveSetup();const pr=await plain.s.patch(moveReceipt({changeDefaultSupplier:flag}));const pb=await pr.json();
  assert.equal(pr.status,200);assert.equal('defaultSupplier' in pb,false);assert.equal(plain.rpcs.length,1);assert.equal(plain.s.item.supplier,'Sinh điểm');}
});
test('default supplier: later receipts, separate edits and conflicts keep it; the saved receipt is still reported as saved',async()=>{
 const log=extra=>({id:12500,reason:'purchase',source:'edit_form',change_quantity:3,correction_of_inventory_log_id:null,prev_supplier:'Sinh điểm',new_supplier:'Sinh điểm',...extra});
 for(const [options,expected] of [[{laterLogs:[log(),ownEdit]},'newer_receipt'],[{laterLogs:[log({reason:'other',prev_supplier:'A'}),ownEdit]},'edited_elsewhere'],
  [{laterLogs:[log({change_quantity:0,prev_supplier:'A'}),ownEdit]},'edited_elsewhere'],[{laterLogs:[]},'receipt_changed'],[{laterLogs:[{...ownEdit,id:12460},ownEdit]},'receipt_changed'],[{laterLogs:[{...ownEdit,id:12449}]},'receipt_changed'],[{itemOverrides:{supplier:'Khác'}},'edited_elsewhere'],
  [{itemOverrides:{supplier:'Sinh điểm',supplier_partner_id:9}},'edited_elsewhere'],[{laterLogs:Array.from({length:1000},()=>log({reason:'sale_deduction'}))},'failed'],[{laterLogs:()=>null},'failed']]){
  const {s,rpcs}=moveSetup(options);const r=await s.patch(moveReceipt());const body=await r.json();assert.deepEqual([r.status,body.ok,body.defaultSupplier,rpcs.length],[200,true,expected,1]);}
 for(const [answer,expected] of [[{data:{status:'inventory_conflict'},error:null},'edited_elsewhere'],[{data:{status:'forbidden'},error:null},'failed'],[{data:null,error:{code:'08006'}},'failed']]){
  const {s,rpcs}=moveSetup({},()=>answer);const r=await s.patch(moveReceipt());const body=await r.json();assert.deepEqual([r.status,body.ok,body.completion,body.defaultSupplier,rpcs.length],[200,true,'complete',expected,2]);assert.equal(s.item.supplier,'Sinh điểm');}
});
test('default supplier: other roles, a name without a partner and bad values are refused before any write; a refused receipt changes nothing',async()=>{
 for(const [options,body,status] of [...['staff','leader','manager'].map(role=>[{role},moveReceipt(),403]),[{},moveReceipt({changeDefaultSupplier:'yes'}),400],
  [{},moveReceipt({payload:{quantity:2,purchase_price:30000,supplier:'Name',supplierPartnerId:null,reason:'x'}}),400]]){const {s,rpcs}=moveSetup(options);assert.equal((await s.patch(body)).status,status);assert.equal(rpcs.length,0);}
 const {s,rpcs}=moveSetup({edited:{data:{status:'purchase_correction_review_required',blockReason:'payment_completed'},error:null}});assert.equal((await s.patch(moveReceipt())).status,409);
 assert.deepEqual([rpcs.length,s.item.supplier],[1,'Sinh điểm']);
});

// FINAL-QA-FIX-02 A: what was chosen is looked up again; a choice that no longer holds is refused and never replaced.
const chosen=(supplierChoice,payload={},extra={})=>receiptEdit({supplierChoice,expectedReceiptLogId:12407,payload:{quantity:2,purchase_price:30000,supplier:'Client text',supplierPartnerId:null,note:null,reason:'x',...payload},...extra});
const pendingAlias={id:42,supplier_name:'Trái cây Hoàng Phương',status:'pending'};
const chooseSetup=(options={})=>{const rpcs=[],aliasSyncs=[];return {rpcs,aliasSyncs,s:setup({receiptNow:oldSupplier,aliasSyncs,...options,rpcHandler:receiptRpc({status:'ok',inventoryLogId:12450,completion:'complete'},rpcs)})};};
const sentSupplier=rpcs=>[rpcs[0].args.p_edit.supplier,rpcs[0].args.p_edit.supplier_partner_id];
test('supplier choice: keep, a registered partner and a pending name are written as the server knows them; nothing is registered',async()=>{
 const keep=chooseSetup();assert.equal((await keep.s.patch(chosen({kind:'keep'}))).status,200);assert.deepEqual(sentSupplier(keep.rpcs),['Sinh điểm',null]);assert.equal(keep.s.calls.includes('supplier-resolve'),false);
 const linked=chooseSetup({receiptNow:{id:12407,new_supplier:'Chợ cũ',purchase_supplier_partner_id:9}});assert.equal((await linked.s.patch(chosen({kind:'keep'}))).status,200);assert.deepEqual(sentSupplier(linked.rpcs),['Chợ cũ',9],'an inactive partner of the receipt may stay');
 assert.equal(linked.s.calls.includes('supplier-resolve'),false);
 const partner=chooseSetup();assert.equal((await partner.s.patch(chosen({kind:'partner',id:10},{supplierPartnerId:10}))).status,200);assert.deepEqual(sentSupplier(partner.rpcs),['Chợ',10]);
 const alias=chooseSetup({aliasNow:pendingAlias});assert.equal((await alias.s.patch(chosen({kind:'alias',id:42}))).status,200);
 assert.deepEqual([sentSupplier(alias.rpcs),alias.rpcs.length,alias.aliasSyncs],[['Trái cây Hoàng Phương',null],1,[42]]);assert.equal(alias.s.calls.includes('supplier-resolve'),false,'the resolver would create or link');assert.deepEqual(alias.s.writes,[]);
 assert.deepEqual([alias.rpcs[0].args.p_edit.quantity,alias.rpcs[0].args.p_edit.purchase_price],[2,30000]);
});
test('supplier choice: changed, registered, unreadable, stale or malformed choices write nothing',async()=>{
 const partners=[{id:10,name:'TRÁI CÂY HOÀNG PHƯƠNG',is_active:true}];
 for(const [options,body,status,error] of [
  [{aliasNow:null},chosen({kind:'alias',id:42}),409,'supplier_choice_changed'],
  ...['linked','ignored'].map(state=>[{aliasNow:{...pendingAlias,status:state}},chosen({kind:'alias',id:42}),409,'supplier_choice_changed']),
  [{aliasNow:pendingAlias,partnersNow:partners},chosen({kind:'alias',id:42}),409,'supplier_registered'],
  [{resolveError:'invalid_partner'},chosen({kind:'partner',id:10},{supplierPartnerId:10}),409,'supplier_choice_changed'],
  [{},chosen({kind:'keep'},{},{expectedReceiptLogId:12400}),409,'receipt_changed'],
  [{receiptNow:{...oldSupplier,id:12420}},chosen({kind:'alias',id:42}),409,'receipt_changed'],
  ...['business_partner_supplier_aliases','business_partners'].map(failTable=>[{aliasNow:pendingAlias,failTable},chosen({kind:'alias',id:42}),500,'inventory_request_failed']),
  [{failTable:'inventory_logs'},chosen({kind:'keep'}),500,'inventory_request_failed'],
  ...[null,'keep',{},{kind:'alias'},{kind:'alias',id:'42'},{kind:'alias',id:0},{kind:'partner',id:-1},{kind:'x',id:1}].map(value=>[{aliasNow:pendingAlias},chosen(value),400,'invalid_purchase_correction']),
  [{},chosen({kind:'partner',id:11},{supplierPartnerId:10}),400,'invalid_purchase_correction'],[{},chosen({kind:'alias',id:42},{supplierPartnerId:10}),400,'invalid_purchase_correction'],
  [{},chosen({kind:'keep'},{},{expectedReceiptLogId:undefined}),400,'invalid_purchase_correction'],
  [{},chosen({kind:'keep'},{supplierPartnerId:10},{changeDefaultSupplier:true}),400,'invalid_purchase_correction'],
 ]){const {s,rpcs,aliasSyncs}=chooseSetup(options);const r=await s.patch(body);assert.deepEqual([r.status,(await r.json()).error],[status,error],JSON.stringify([options,body.supplierChoice]));assert.deepEqual([rpcs.length,s.writes.length,aliasSyncs.length],[0,0,0]);}
});
