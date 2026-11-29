import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {loadTs,model} from './helpers/inventory-history-fixture.mjs';
const {InventoryHistoryClient}=loadTs(readFileSync('lib/inventory/log-history-client.ts','utf8'));
const q={search:'',lang:'ko',part:'all',action:'all'};
const groups=[{groupKey:'item-1',matchCount:1001,latest:{id:1001,item_id:1}},{groupKey:'item-2',matchCount:1,latest:{id:2,item_id:2}}];
const summary=(g=groups)=>({ok:true,mode:'groups',groups:g,totalCount:g.reduce((n,r)=>n+r.matchCount,0),groupCount:g.length,hasMore:false,nextCursor:null});
const detail=(ids,more=false)=>({ok:true,mode:'groups',data:ids.map(id=>({id,item_id:1})),hasMore:more,nextCursor:more?{at:'2026-11-28T00:00:00.000001Z',id:ids.at(-1)}:null});
const response=(data,status=200)=>Response.json(data,{status});
const deferred=()=>{let resolve;return {promise:new Promise(r=>{resolve=r}),resolve:v=>resolve(v)}};

test('rapid query/group changes: stale responses discarded, shared same-group requests, cached close/reopen',async()=>{
  const pending=[],reads=[];const c=new InventoryHistoryClient(()=>{},(url,options)=>{const d=deferred();reads.push({url,options});pending.push(d);return d.promise});
  const old=c.refresh(q),next=c.refresh({...q,search:'new'});assert.equal(reads[0].options.signal.aborted,true);
  pending[1].resolve(response(summary()));await next;pending[0].resolve(response(summary([])));await old;
  assert.equal(c.state.groups.length,2);assert.equal(c.state.queryKey,model.historyQueryKey({...q,search:'new'}));
  const one=c.loadDetail('item-1'),duplicate=c.loadDetail('item-1'),two=c.loadDetail('item-2');await duplicate;
  assert.equal(reads.length,4);pending[3].resolve(response(detail([2])));await two;pending[2].resolve(response(detail([1001,1000],true)));await one;
  assert.deepEqual(c.state.details['item-1'].rows.map(r=>r.id),[1001,1000]);assert.deepEqual(c.state.details['item-2'].rows.map(r=>r.id),[2]);
  await c.loadDetail('item-1');assert.equal(reads.length,4);
  const more=c.loadDetail('item-1',true),refresh=c.refresh(q);assert.equal(reads[4].options.signal.aborted,true);
  pending[5].resolve(response(summary([])));await refresh;pending[4].resolve(response(detail([999])));await more;assert.deepEqual(c.state.details,{});
});

test('detail loading/error/empty distinct, page error preserves data/cursor; no automatic retries',async()=>{
  let mode='ok',calls=0;
  const c=new InventoryHistoryClient(()=>{},async url=>{calls++;if(!url.includes('groupHistory'))return response(summary());if(mode==='fail')return response({ok:false},503);return response(mode==='empty'?detail([]):detail([1001,1000],true));});
  await c.refresh(q);await c.loadDetail('item-1');const before=c.state.details['item-1'];mode='fail';await c.loadDetail('item-1',true);
  assert.equal(calls,3);assert.deepEqual(c.state.details['item-1'].rows,before.rows);assert.deepEqual(c.state.details['item-1'].cursor,before.cursor);assert.equal(c.state.details['item-1'].error,true);assert.equal(c.state.details['item-1'].loading,false);
  mode='empty';await c.loadDetail('item-2');assert.equal(c.state.details['item-2'].loaded,true);assert.equal(c.state.details['item-2'].error,false);assert.deepEqual(c.state.details['item-2'].rows,[]);
});

test('summary pages dedupe concurrent moved groups; failed reads preserve normal state',async()=>{
  let result={...summary(),hasMore:true,nextCursor:{at:'2026-11-28T00:00:00Z',id:1}},status=200;
  const c=new InventoryHistoryClient(()=>{},async()=>response(result,status));await c.refresh(q);
  result=summary([{...groups[1],latest:{id:3,item_id:2}}]);await c.loadGroups();assert.equal(c.state.groups.length,2);assert.equal(c.state.groups[1].latest.id,3);
  status=503;await c.refresh({...q,search:'different'});assert.equal(c.state.error,true);assert.equal(c.state.groups.length,2);
});

test('confirmed deletion refreshes successor/counts/removes last group; refresh failure is separate and cached rows are removed',async()=>{
  let result=summary(),fail=false;
  const c=new InventoryHistoryClient(()=>{},async url=>fail?response({ok:false},503):response(url.includes('groupHistory')?detail([1001,1000]):result));
  await c.refresh(q);await c.loadDetail('item-1');fail=true;await c.afterDelete(1001);
  assert.equal(c.state.groups[0].latest.id,1000);assert.equal(c.state.totalCount,1001);assert.equal(c.state.error,true);assert.deepEqual(c.state.details['item-1'].rows.map(r=>r.id),[1000]);
  fail=false;result=summary([groups[0]]);await c.afterDelete(2);assert.deepEqual(c.state.groups.map(g=>g.groupKey),['item-1']);assert.equal(c.state.groupCount,1);
});

test('uninstalled DB caches full compactNames path across local filters; force refresh reloads names/notes',async()=>{
  let calls=0;const rows=[{id:1,item_id:1,item_name:'Old',currentItemNames:{item_name:'New'}}];
  const c=new InventoryHistoryClient(()=>{},async()=>{calls++;return response({ok:true,mode:'legacy',logsResult:{ok:true,data:rows},notesResult:{ok:true,data:[{id:1,note:'memo'}]}})});
  await c.refresh(q);await c.refresh({...q,lang:'vi',search:'old'});assert.equal(calls,1);assert.deepEqual(c.state.legacyLogs,rows);
  await c.refresh(q,true);assert.equal(calls,2);assert.equal(c.state.notes[0].note,'memo');
});
