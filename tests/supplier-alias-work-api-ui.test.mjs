import assert from "node:assert/strict";
import test from "node:test";
import { loadTs } from "./helpers/sales-auth-harness.mjs";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";
import * as types from "../lib/notifications/types.ts";
import * as rules from "../lib/notifications/rules.ts";
import { notificationSettingsText } from "../lib/text/notifications.ts";

const typeCode=types.SUPPLIER_ALIAS_NOTIFICATION_TYPE;

test("settings rejects a forged B2 push request and keeps every other channel editable", async () => {
  const calls=[];
  const route=loadTs("app/api/admin/notification-settings/route.ts",{
    "@/lib/notifications/types":types,
    "@/lib/notifications/rules":rules,
    "@/lib/notifications/server":{
      notificationJson:(body,status)=>Response.json(body,{status}),
      requireNotificationActor:async()=>({actor:{id:2}}),
      notificationRpc:{
        policyList:async()=>({kind:"ok",data:{status:"ok",types:[typeCode,"ledger.inventory_projection_failed"].map(code=>({
          code,revision:1,enabled:false,inAppEnabled:true,pushEnabled:false,rules:{groups:[],userIds:[]},
        }))}}),
        policyUpdate:async(...args)=>{calls.push(args);return {kind:"ok",data:{revision:2}};},
      },
      rpcResponse:(out,map)=>Response.json(map(out.data)),
    },
  });
  const send=(code,push)=>route.PUT(new Request("https://offline.invalid/api/admin/notification-settings",{
    method:"PUT",body:JSON.stringify({typeCode:code,expectedRevision:1,enabled:true,inAppEnabled:true,rules:{groups:[],userIds:[2]},
      ...(push===undefined?{}:{pushEnabled:push})}),
  }));
  assert.equal((await send(typeCode,true)).status,400);
  assert.deepEqual(calls,[]);
  assert.equal((await send(typeCode,undefined)).status,200);
  assert.equal((await send("ledger.inventory_projection_failed",true)).status,200);
  assert.equal(calls[0][0],2);
  assert.equal(calls[0][3].pushEnabled,undefined);
  assert.equal(calls[1][3].pushEnabled,true);
});

test("a forged claimed B2 delivery calls no external sender and common upsert schedules no dispatch", async () => {
  const calls=[];
  let external=0, queued=0;
  const supabaseServer={rpc(name,args){
    calls.push([name,args]);
    return {abortSignal: async()=>({data: name==="notification_push_claim_v1"
      ? {status:"ok",items:[{deliveryId:17,notificationId:12,typeCode,claimToken:"synthetic"}]}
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
  assert.equal(queued,0);
  const dispatch=await push.dispatchPushDeliveries({notificationId:12,singleRound:true});
  assert.equal(dispatch.failed,1);
  assert.equal(external,0);
  assert.ok(calls.some(([name,args])=>name==="notification_push_report_v1" && args.p_error_code==="in_app_only"));
});

test("B2 after-work accepts an uninstalled schema and caps each recovery sweep", async () => {
  const deferred=[];
  const calls=[];
  let installed=false;
  const {scheduleSupplierAliasNotifications}=loadTs("lib/notifications/supplier-alias.ts",{
    "server-only":{},
    "next/server":{after:work=>deferred.push(work)},
    "@/lib/supabase/server":{supabaseServer:{rpc(name,args){
      calls.push([name,args]);
      return {abortSignal:async()=>installed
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
  scheduleSupplierAliasNotifications();
  assert.equal(deferred.length,0);
});

test("B2 settings card is in-app only in Korean and Vietnamese at 320px",{
  skip:!process.env.PLAYWRIGHT_MODULE_PATH,
},async () => {
  const fixture=await maintenanceFixture("components/notifications/NotificationSettingsTab.tsx");
  try {
    const {page}=fixture;
    await page.setViewportSize({width:320,height:720});
    for (const lang of ["ko","vi"]) {
      const text=notificationSettingsText[lang];
      await page.reload();
      await page.evaluate(({lang,typeCode,areas})=>{
        localStorage.setItem("baba_user",JSON.stringify({id:2,role:"owner"}));
        window.fetch=window.qa.fetch;
        window.mount({lang});
        window.qa.settings={types:[{
          code:typeCode,domain:"partner",accessRoles:["owner","master"],defaultSeverity:"normal",
          enabled:true,inAppEnabled:true,pushEnabled:false,rules:{groups:[],userIds:[]},revision:1,matchedUserIds:[],
        }],staff:[],audit:[],pushScopes:{available:true,scopes:areas.map(code=>({code,pushEnabled:true,revision:1})),
          typeAreas:[{typeCode,areaCode:null}],audit:[]}};
      },{lang,typeCode,areas:["ALL",...types.NOTIFICATION_PUSH_AREAS]});
      await page.waitForFunction(()=>window.qa.requests.length===1);
      await page.evaluate(()=>window.qa.requests[0].resolve(Response.json({ok:true,...window.qa.settings})));
      const area=page.getByTestId("notification-area-PARTNER");
      await area.getByTestId("notification-area-toggle").click();
      await area.getByRole("button",{name:new RegExp(text.typeNames[typeCode])}).click();
      const body=area.getByTestId("notification-body");
      await body.getByText(text.inAppOnlyChannel,{exact:true}).waitFor();
      assert.equal(await body.getByText(text.inAppOnly,{exact:true}).count(),0);
      assert.equal(await area.getByTestId("notification-area-summary").textContent(),text.inAppOnly,"area summary unchanged");
      assert.equal(await area.getByTestId("push-scope-switch-PARTNER").count(),0);
      assert.equal(await body.getByRole("switch",{name:text.push,exact:true}).count(),0);
      assert.equal(await body.getByRole("switch",{name:text.inApp,exact:true}).isChecked(),true);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),320);
      if(process.env.SUPPLIER_WORK_QA_ROOT) await page.screenshot({path:`${process.env.SUPPLIER_WORK_QA_ROOT}/settings-${lang}-320.png`});
    }
  } finally { await fixture.close(); }
});
