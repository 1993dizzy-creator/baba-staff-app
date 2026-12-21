import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadTs, nextMock } from "./helpers/sales-auth-harness.mjs";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

const pending = {
  complete: true, total: 2, selected: 1, groups: { pending: { count: 2, selected: 1, targets: [
    { rootId: 17019, logId: 17019, date: "2026-10-22" },
    { rootId: 17020, logId: 17020, date: "2026-11-01" },
  ] } },
};

test("work summary preserves the response contract and records safe diagnostics only on read failure", async t => {
  let code = 403, data = pending, error = null, calls = 0, recovery = 0, workSweeps = 0;
  let timeout, expire = false, throwRpc = false, throwAfterRead = false;
  const logs = [];
  const privateText = "synthetic token, request or SQL must stay private";
  t.mock.method(console, "error", (...parts) => logs.push(parts));
  t.mock.method(AbortSignal, "timeout", ms => {
    assert.equal(ms, 2500);
    timeout = new AbortController();
    return timeout.signal;
  });
  const route = loadTs("app/api/admin/ledger/inventory-work/route.ts", {
    "@/lib/ledger/server": {
      ledgerJson: (body,status) => nextMock.NextResponse.json(body,{status}),
      requireLedgerActor: async () => code === 200 ? { actor: { id: 2 } } : { response: Response.json({}, { status: code }) },
    },
    "@/lib/supabase/server": { supabaseServer: { rpc(name,args) {
      calls++;
      assert.equal(name,"ledger_inventory_work_summary_v1");
      assert.deepEqual(args,{p_month:"2026-10-01"});
      return { abortSignal: async signal => {
        assert.equal(signal, timeout.signal);
        if (expire) timeout.abort(new DOMException(privateText, "TimeoutError"));
        if (throwRpc) throw new Error(privateText);
        return { data, error };
      } };
    } } },
    "@/lib/notifications/work": { scheduleWorkNotificationSweep() { workSweeps++; } },
    "@/lib/notifications/inventory-projection": { scheduleInventoryProjectionNotifications() {
      recovery++;
      if (throwAfterRead) {
        timeout.abort(new DOMException(privateText, "TimeoutError"));
        throw new Error(privateText);
      }
    } },
  });
  const request = new Request("https://offline.invalid/api/admin/ledger/inventory-work?month=2026-10&actorId=2");
  const failure = async (reason, expectedRpcCode) => {
    const response = await route.GET(request);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { ok: false, code: "INVENTORY_WORK_UNAVAILABLE" });
    assert.equal(logs.length, 1);
    const [tag, line, ...extra] = logs.pop();
    assert.equal(tag, "[LEDGER_INVENTORY_WORK_READ_FAILED]");
    assert.deepEqual(extra, []);
    const { rpcMs, ...fields } = JSON.parse(line);
    assert.ok(Number.isSafeInteger(rpcMs) && rpcMs >= 0);
    assert.deepEqual(fields, expectedRpcCode ? { reason, rpcCode: expectedRpcCode } : { reason });
  };
  assert.equal((await route.GET(request)).status,403);
  code = 401;
  assert.equal((await route.GET(request)).status,401);
  code = 200;
  const invalid = await route.GET(new Request("https://offline.invalid/api/admin/ledger/inventory-work?month=invalid"));
  assert.equal(invalid.status, 400);
  assert.equal(calls, 0);
  assert.equal(logs.length, 0);

  error = { code: "PGRST202", message: privateText };
  await failure("rpc_error", "PGRST202");
  error = { code: "PGRST003", message: privateText };
  await failure("rpc_error", "PGRST003");
  error = { code: privateText, details: privateText };
  await failure("rpc_error");
  expire = true;
  await failure("timeout");
  throwRpc = true;
  await failure("timeout");
  expire = false;
  await failure("exception");
  throwRpc = false;
  error = null;
  data = { ...pending, complete: false };
  await failure("incomplete_response");
  data = { ...pending, total: "2" };
  await failure("incomplete_response");
  assert.equal(recovery,0);
  assert.equal(workSweeps,0, "09-EXPANSION: no work sweep without a complete read");

  data = pending;
  assert.deepEqual((await (await route.GET(request)).json()).summary,pending);
  data = { complete:true, total:0, selected:0, groups:{} };
  assert.equal((await (await route.GET(request)).json()).summary.total,0);
  assert.equal(recovery,2);
  assert.equal(workSweeps,0, "09-EXPANSION-FIX: the summary read never runs the work sweep (write paths and crons do)");
  assert.equal(logs.length,0);
  throwAfterRead = true;
  await failure("exception");
});

test("projection transport failure adds no incident and post-commit recovery leaves the business reply intact", async context => {
  const after = [], calls = [];
  let transportLost = true;
  const supabaseServer = { rpc(name,args) {
    calls.push(name);
    if (name === "ledger_project_inventory_purchase_log_v1") {
      assert.equal(args.p_inventory_log_id,17019);
      return Promise.resolve(transportLost
        ? { error:{code:"NETWORK_LOST"},data:null }
        : { data:{status:"failed",code:"XX002"},error:null });
    }
    // Both missing old-DB functions and a transient post-commit failure are contained.
    return { abortSignal: async () => ({ error:{code:"PGRST202"},data:null }) };
  } };
  const followUp = loadTs("lib/notifications/inventory-projection.ts", {
    "server-only":{}, "next/server":{after:callback=>after.push(callback)},
    "@/lib/supabase/server":{supabaseServer},
    "./push/server.ts":{dispatchPushDeliveries(){assert.fail("no verified event to send");}},
  });
  const projection = loadTs("lib/ledger/inventory-projection.ts", {
    "server-only":{}, "@/lib/supabase/server":{supabaseServer},
    "@/lib/notifications/inventory-projection":followUp,
  });
  context.mock.method(console,"error",()=>{});
  context.mock.method(console,"warn",()=>{});
  const lost=await projection.projectInventoryPurchaseLog(17019,2);
  assert.equal(lost.code,"NETWORK_LOST");
  assert.equal(after.length,0);
  transportLost=false;
  const recorded=await projection.projectInventoryPurchaseLog(17019,2);
  assert.equal(recorded.code,"XX002");
  assert.equal(after.length,1);
  await after[0]();
  assert.deepEqual(calls,["ledger_project_inventory_purchase_log_v1","ledger_project_inventory_purchase_log_v1",
    "ledger_inventory_work_candidates_v1"]);
  assert.equal(recorded.inventoryLogId,17019);
});

test("a bounded recovery hands both new ledger events to targeted single-round dispatch", async () => {
  const callbacks = [], synced = [], dispatched = [];
  const followUp = loadTs("lib/notifications/inventory-projection.ts", {
    "server-only": {}, "next/server": { after: callback => callbacks.push(callback) },
    "@/lib/supabase/server": { supabaseServer: { rpc(name,args) {
      return { abortSignal: async () => {
        if (name === "ledger_inventory_work_candidates_v1") {
          return { data: { items: [1,2,3,4,5].map(source_id => ({
            source_id, generation: "6819d5c4-0143-4272-86b4-783fe3a7878a", event_id: null,
          })) } };
        }
        synced.push(args.p_root);
        return { data: args.p_root < 3 ? {status:"created",id:args.p_root+100} : {status:"resolved"} };
      } };
    } } },
    "./push/server.ts": { async dispatchPushDeliveries(options) {
      dispatched.push(options);
      if (options.notificationId === 101) throw new Error("synthetic dispatch interruption");
    } },
  });
  followUp.scheduleInventoryProjectionNotifications();
  await callbacks[0]();
  assert.deepEqual(synced,[1,2,3,4]);
  assert.deepEqual(dispatched,[
    {notificationId:101,singleRound:true},
    {notificationId:102,singleRound:true},
  ]);
});

test("KO/VI work banner at 320px handles exact targets, month, retry and account transitions", {
  skip: !process.env.PLAYWRIGHT_MODULE_PATH,
}, async () => {
  const css = readFileSync(new URL("../components/work-banner/WorkBanner.module.css",import.meta.url),"utf8");
  const fixture = await maintenanceFixture("components/ledger/InventoryWorkBanner.tsx", {
    "./WorkBanner.module.css": "module.exports=new Proxy({}, {get:(_,key)=>key==='__esModule'?false:key});",
    "@/lib/supabase/auth": "exports.getUser=()=>window.qa.user;exports.isAdmin=()=>['owner','master'].includes(window.qa.user?.role);",
  }, { exportName: "InventoryWorkBanner", css });
  try {
    const { page } = fixture;
    await page.setViewportSize({ width: 320, height: 650 });
    await page.evaluate(() => {
      window.qa.user={ id:2, role:"owner" };
      window.fetch=window.qa.fetch;
      window.mount({month:"2026-10",revision:0,lang:"ko"});
    });
    const settle = async (index, summary, month="2026-10", status=200) => {
      await page.waitForFunction(i=>!!window.qa.requests[i],index);
      await page.evaluate(({index,summary,month,status}) => window.qa.requests[index].resolve(Response.json(
        { ok:status===200, month, summary },{status}
      )),{index,summary,month,status});
    };
    const banner=page.locator('[data-work-banner="pending"]');
    const failure=page.locator('[data-work-banner="failure"]');
    await settle(0,pending);
    await banner.waitFor();
    assert.doesNotMatch(await banner.innerText(),/전체 2건 · 선택월 1건/);
    assert.equal(await banner.locator("[aria-expanded]").getAttribute("aria-expanded"),"false");
    await banner.locator("[aria-expanded]").click();
    assert.match(await banner.innerText(),/전체 2건 · 선택월 1건/);
    assert.equal(await banner.getByRole("link",{name:/17020/}).getAttribute("href"),
      "/admin/ledger/entries?month=2026-11&inventoryLogId=17020&sourceKey=inventory-log%3A17020");
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),320);
    if (process.env.INVENTORY_WORK_QA_ROOT) await page.screenshot({path:process.env.INVENTORY_WORK_QA_ROOT+"/work-ko-320.png"});
    const mount = (month,revision,lang) => page.evaluate(props=>window.mount(props),{month,revision,lang});
    await mount("2026-10",1,"vi");
    await settle(1,null,"2026-10",503);
    await failure.waitFor();
    await failure.locator("[aria-expanded=false]").click();
    const collapsed = banner.locator("[aria-expanded=false]");
    if (await collapsed.count()) await collapsed.click();
    assert.match(await failure.innerText(),/lần xác minh gần nhất/);
    assert.match(await banner.innerText(),/Tất cả 2 · Tháng đang xem 1/);
    if (process.env.INVENTORY_WORK_QA_ROOT) await page.screenshot({path:process.env.INVENTORY_WORK_QA_ROOT+"/work-vi-320.png"});
    await mount("2026-11",1,"vi");
    await page.waitForFunction(()=>window.qa.requests.length===3);
    await banner.waitFor({state:"hidden"});
    await page.evaluate(()=>{
      window.qa.user={id:9,role:"manager"}; window.dispatchEvent(new Event("baba_user_updated"));
    });
    await settle(2,pending,"2026-11");
    await banner.waitFor({state:"hidden"});
    await page.evaluate(()=>{
      window.qa.user={id:8,role:"master"}; window.dispatchEvent(new Event("baba_user_updated"));
    });
    await settle(3,{ complete:true,total:0,selected:0,groups:{} },"2026-11");
    await failure.waitFor({state:"hidden"});
    assert.equal(await banner.count(),0);
  } finally { await fixture.close(); }
});
