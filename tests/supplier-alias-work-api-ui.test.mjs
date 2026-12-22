import assert from "node:assert/strict";
import test from "node:test";
import { loadTs } from "./helpers/sales-auth-harness.mjs";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";
import * as types from "../lib/notifications/types.ts";
import * as rules from "../lib/notifications/rules.ts";
import { notificationSettingsText } from "../lib/text/notifications.ts";

const typeCode=types.SUPPLIER_ALIAS_NOTIFICATION_TYPE;

test("settings: supplier push is saved through the DB contract; the retired type is neither listed nor saved", async () => {
  const calls=[];
  const route=loadTs("app/api/admin/notification-settings/route.ts",{
    "@/lib/notifications/types":types,
    "@/lib/notifications/rules":rules,
    "@/lib/notifications/server":{
      notificationJson:(body,status)=>Response.json(body,{status}),
      requireNotificationActor:async()=>({actor:{id:2}}),
      notificationRpc:{
        policyList:async()=>({kind:"ok",data:{status:"ok",types:[typeCode,"ledger.inventory_projection_failed","sales.pos_unpaid_long"].map(code=>({
          code,revision:1,enabled:false,inAppEnabled:true,pushEnabled:false,rules:{groups:[],userIds:[]},
        }))}}),
        policyUpdate:async(...args)=>{calls.push(args);return {kind:"ok",data:{revision:2}};},
        pushScopeList:async()=>({kind:"ok",data:{status:"ok",scopes:[],audit:[],typeAreas:[
          {typeCode,areaCode:"PARTNER"},{typeCode:"sales.pos_unpaid_long",areaCode:"SALES"}]}}),
      },
      rpcResponse:(out,map)=>Response.json(map(out.data)),
    },
  });
  const send=(code,push)=>route.PUT(new Request("https://offline.invalid/api/admin/notification-settings",{
    method:"PUT",body:JSON.stringify({typeCode:code,expectedRevision:1,enabled:true,inAppEnabled:true,rules:{groups:[],userIds:[2]},
      ...(push===undefined?{}:{pushEnabled:push})}),
  }));
  // A DB without 20261222083500 still lists the retired type: it is filtered out and refused here too.
  const listed=await (await route.GET()).json();
  assert.deepEqual(listed.types.map(row=>row.code),[typeCode,"ledger.inventory_projection_failed"]);
  assert.deepEqual(listed.pushScopes.typeAreas,[{typeCode,areaCode:"PARTNER"}]);
  assert.equal((await send("sales.pos_unpaid_long",undefined)).status,404);
  assert.equal((await send("sales.pos_unpaid_long",true)).status,404);
  assert.deepEqual(calls,[]);
  assert.equal((await send(typeCode,undefined)).status,200);
  assert.equal((await send(typeCode,true)).status,200);
  assert.equal((await send("ledger.inventory_projection_failed",true)).status,200);
  assert.equal(calls[0][0],2);
  assert.equal(calls[0][3].pushEnabled,undefined);
  assert.equal(calls[1][3].pushEnabled,true);
  assert.equal(calls[2][3].pushEnabled,true);
});

test("a claimed delivery of the retired type is never sent, a supplier delivery only after its readiness check", async () => {
  const calls=[];
  let external=0, queued=0, claimed="sales.pos_unpaid_long";
  const supabaseServer={rpc(name,args){
    calls.push([name,args]);
    return {abortSignal: async()=>({data: name==="notification_push_claim_v1"
      ? {status:"ok",items:[{deliveryId:17,notificationId:12,typeCode:claimed,claimToken:"synthetic"}]}
      : name==="notification_work_push_ready_v1"?{send:false}
      : name==="notification_upsert_v2"?{status:"created",id:12}:{status:"ok"},error:null})};
  }};
  const push=loadTs("lib/notifications/push/server.ts",{
    "server-only":{},"next/server":{after(){queued++;}},"web-push":{sendNotification(){external++;}},
    "@/lib/supabase/server":{supabaseServer},"../types.ts":types,
    "./config.ts":{getPushConfig:()=>({ok:true})},
    "./endpoint.ts":{isAllowedPushEndpoint:()=>true},
  });
  const server=loadTs("lib/notifications/server.ts",{
    "server-only":{},"next/server":{},"@/lib/supabase/server":{supabaseServer},
    "./types.ts":types,"./push/server.ts":push,
  });
  assert.equal((await server.upsertNotification({typeCode,dedupeKey:"supplier-alias:1:2",
    titleKo:"Fixture",titleVi:"Fixture",href:"/admin/partners/candidates/1"})).status,"created");
  assert.equal(queued,1,"push-capable now: the DB decides whether anything was queued");
  assert.deepEqual(await server.upsertNotification({typeCode:"sales.pos_unpaid_long",dedupeKey:"work:1:1",
    titleKo:"Fixture",titleVi:"Fixture"}),{status:"disabled"});
  assert.equal(calls.filter(([name])=>name==="notification_upsert_v2").length,1,"the retired type never reaches the DB");
  const dispatch=await push.dispatchPushDeliveries({notificationId:12,singleRound:true});
  assert.equal(dispatch.failed,1);
  assert.equal(external,0);
  assert.ok(calls.some(([name,args])=>name==="notification_push_report_v1" && args.p_error_code==="type_retired"));
  // Supplier registration: not current any more -> never sent.
  claimed=typeCode;
  assert.equal((await push.dispatchPushDeliveries({notificationId:12,singleRound:true})).failed,1);
  assert.equal(external,0);
  assert.ok(calls.some(([name,args])=>name==="notification_push_report_v1" && args.p_error_code==="work_send_unverified"));
});

test("B2 after-work accepts an uninstalled schema and caps each recovery sweep", async () => {
  const deferred=[];
  const calls=[];
  const dispatched=[];
  let installed=false, afterDispatch=null;
  const {scheduleSupplierAliasNotifications}=loadTs("lib/notifications/supplier-alias.ts",{
    "server-only":{},
    "next/server":{after:work=>deferred.push(work)},
    "./push/server.ts":{PUSH_LIMITS:{roundWorstMs:22_000},
      dispatchPushDeliveries:async options=>{dispatched.push(options);afterDispatch?.();}},
    "@/lib/supabase/server":{supabaseServer:{rpc(name,args){
      calls.push([name,args]);
      return {abortSignal:async()=>name==="supplier_alias_notification_sync_v1"
        ? {data:args.p_alias<=3 ? {status:"created",id:100+args.p_alias} : {status:"observed",id:104}}
        : installed
        ? {data:{items:Array.from({length:5},(_,id)=>({alias_id:id+1,generation:id+10,event_id:null}))}}
        : {error:{code:"PGRST202"}}};
    }}},
  });
  scheduleSupplierAliasNotifications(1);
  assert.deepEqual(calls,[]);
  await deferred.shift()();
  assert.equal(calls.length,1);
  installed=true;
  scheduleSupplierAliasNotifications();
  await deferred.shift()();
  assert.deepEqual(calls.slice(2).map(([,args])=>args.p_alias),[1,2,3,4]);
  // Only events created by this run, each as one bounded round.
  assert.deepEqual(dispatched,[101,102,103].map(notificationId=>({notificationId,singleRound:true})));
  scheduleSupplierAliasNotifications();
  assert.equal(deferred.length,0);
  // A push round starts only while its worst case still fits the 30 seconds of the run.
  const realNow=Date.now; let shift=0;
  Date.now=()=>realNow()+shift;
  afterDispatch=()=>{shift+=9_000;};
  dispatched.length=0;
  try {
    scheduleSupplierAliasNotifications(7);
    await deferred.shift()();
  } finally { Date.now=realNow; }
  assert.equal(dispatched.length,1,"the rest stays queued for the common recovery");
});

const paymentType=types.SUPPLIER_PAYMENT_NOTIFICATION_TYPE;
test("supplier settings cards: push channel once the DB has it, pending before; KO/VI at 320 and 400px",{
  skip:!process.env.PLAYWRIGHT_MODULE_PATH,
},async () => {
  const fixture=await maintenanceFixture("components/notifications/NotificationSettingsTab.tsx");
  try {
    const {page}=fixture;
    for (const width of [320,400]) for (const lang of ["ko","vi"]) for (const installed of [true,false]) {
      const label=`${lang} ${width} ${installed}`;
      await page.setViewportSize({width,height:720});
      const text=notificationSettingsText[lang];
      await page.reload();
      await page.evaluate(({lang,codes,areas,installed})=>{
        localStorage.setItem("baba_user",JSON.stringify({id:2,role:"owner"}));
        window.fetch=window.qa.fetch;
        window.mount({lang});
        window.qa.settings={types:codes.map(code=>({
          code,domain:"partner",accessRoles:["owner","master"],defaultSeverity:"normal",
          enabled:true,inAppEnabled:true,pushEnabled:false,rules:{groups:[{roles:["owner","master"],parts:[]}],userIds:[]},
          revision:1,matchedUserIds:[2],
        })),staff:[{id:2,name:"Owner",role:"owner",part:null}],audit:[],
        pushScopes:{available:true,scopes:areas.map(code=>({code,pushEnabled:true,revision:1})),
          typeAreas:codes.map(typeCode=>({typeCode,areaCode:installed?"PARTNER":null})),audit:[]}};
      },{lang,codes:[typeCode,paymentType],areas:["ALL",...types.NOTIFICATION_PUSH_AREAS],installed});
      await page.waitForFunction(()=>window.qa.requests.length===1);
      await page.evaluate(()=>window.qa.requests[0].resolve(Response.json({ok:true,...window.qa.settings})));
      const area=page.getByTestId("notification-area-PARTNER");
      await area.getByTestId("notification-area-toggle").click();
      assert.equal(await area.getByTestId("push-scope-switch-PARTNER").count(),installed?1:0,label);
      assert.equal(await area.getByTestId("notification-area-summary").textContent(),
        installed?text.scopeNoConfigured:text.pushPending,label);
      for (const code of [typeCode,paymentType]) {
        const card=page.getByTestId(`notification-type-${code}`);
        await card.getByTestId("notification-details-toggle").click();
        const body=card.getByTestId("notification-body");
        await body.getByText(text.typeTriggers[code],{exact:true}).waitFor();
        assert.equal(await body.getByRole("switch",{name:text.inApp,exact:true}).isChecked(),true,label);
        const push=body.getByRole("switch",{name:text.push,exact:true});
        assert.equal(await push.count(),installed?1:0,label);
        if (installed) assert.equal(await push.isChecked(),false,"registered OFF");
        else await body.getByText(text.pushPending,{exact:true}).waitFor();
      }
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width,label);
      if(process.env.SUPPLIER_WORK_QA_ROOT) await page.screenshot({
        path:`${process.env.SUPPLIER_WORK_QA_ROOT}/settings-${lang}-${width}-${installed?"push":"pending"}.png`,fullPage:true});
      // Save: a push value is sent only when the channel exists.
      const card=page.getByTestId(`notification-type-${paymentType}`);
      await card.getByRole("switch",{name:installed?text.push:text.inApp,exact:true}).click();
      await card.getByRole("button",{name:text.save,exact:true}).click();
      await page.waitForFunction(()=>window.qa.requests.length===2);
      const sent=await page.evaluate(()=>JSON.parse(window.qa.requests[1].init.body));
      assert.deepEqual([sent.typeCode,sent.inAppEnabled,sent.pushEnabled],
        installed?[paymentType,true,true]:[paymentType,false,undefined],label);
    }
  } finally { await fixture.close(); }
});
