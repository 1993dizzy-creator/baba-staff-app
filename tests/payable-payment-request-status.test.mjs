import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import {
  reconcileFixedPayablePayment, sendPayablePayment, pendingPayablePayment,
} from "../lib/ledger/payable-payment-client.ts";

const body = {
  partyId: 10, fundAccountId: 1, occurredAt: "2026-10-05T18:22:49+07:00",
  amount: 1000, allocations: [{ payableId: 7, allocatedAmount: 1000 }], memo: "fixture memo",
};
const requestId = "f418a078-c318-4a55-aea4-f0775c8f9d13";
const pending = { requestId, body, fixedRequestId: true };
const key = "ledger-payable-payment:2:10";
const path = "/api/admin/ledger/payables/pay/status";
const completed = { ok: true, status: "completed", paymentTransactionId: "17" };

function memory() {
  const data = new Map();
  return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
}
function setup(attempt = pending) {
  globalThis.localStorage = memory();
  localStorage.setItem("baba_user", JSON.stringify({ id: 2 }));
  globalThis.sessionStorage = memory();
  sessionStorage.setItem(key, JSON.stringify(attempt));
  globalThis.window = new EventTarget();
}

test("fixed recovery takes one no-store status read, checks the current request after refresh, and permits an independent payment", async () => {
  setup();
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, cache: init.cache, body: JSON.parse(init.body) });
    return Response.json(url === path ? completed : { ok: true, result: { status: "paid" } });
  };
  assert.equal(await reconcileFixedPayablePayment(pending, async () => {
    assert.deepEqual(pendingPayablePayment(10), pending, "waiting for refresh still holds the request");
    await assert.rejects(sendPayablePayment(body, async () => {}, { requestId, recover: true }), /PAYMENT_REQUEST_PENDING/);
  }), "completed");
  assert.deepEqual(calls, [{ url: path, cache: "no-store", body: { ...body, requestId } }]);
  assert.equal(pendingPayablePayment(10), null);
  await sendPayablePayment({ ...body, memo: "independent payment" }, async () => {});
  assert.equal(calls[1].url, "/api/admin/ledger/payables/pay");
  assert.notEqual(calls[1].body.requestId, requestId);
});

test("fixed recovery keeps the exact checkpoint on missing RPC, unknown, rejection or failed refresh", async () => {
  for (const response of [
    () => { throw Error("network failure"); },
    () => Response.json({ ok: false }, { status: 404 }),
    () => Response.json({ ok: false }, { status: 403 }),
    () => Response.json({ ok: false }, { status: 503 }),
    () => new Response("bad JSON", { status: 200 }),
  ]) {
    setup();
    globalThis.fetch = async url => { assert.equal(url, path); return response(); };
    await assert.rejects(reconcileFixedPayablePayment(pending, () => assert.fail("must not refresh")), /PAYMENT_STATUS_UNAVAILABLE/);
    assert.deepEqual(pendingPayablePayment(10), pending);
  }
  for (const status of ["unconfirmed", "rejected", "not_applied"]) {
    setup();
    globalThis.fetch = async url => { assert.equal(url, path); return Response.json({ ok: true, status }); };
    assert.equal(await reconcileFixedPayablePayment(pending, () => assert.fail("must not refresh")),
      status === "rejected" ? "rejected" : "unconfirmed");
    await assert.rejects(sendPayablePayment(body, async () => {}, { requestId, recover: true }), /PAYMENT_REQUEST_PENDING/);
    assert.deepEqual(pendingPayablePayment(10), pending);
  }
  setup();
  globalThis.fetch = async () => Response.json(completed);
  await assert.rejects(reconcileFixedPayablePayment(pending, async () => { throw Error(); }), /PAYMENT_REFRESH_FAILED/);
  assert.deepEqual(pendingPayablePayment(10), pending);
});

test("a stale card, competing read or actor change cannot release a checkpoint", async () => {
  setup();
  let release;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Promise(resolve => { release = resolve; }); };
  await assert.rejects(reconcileFixedPayablePayment({ ...pending, body: { ...body, amount: 1001 } }, async () => {}), /PAYMENT_REQUEST_PENDING/);
  const first = reconcileFixedPayablePayment(pending, () => assert.fail("wrong actor must not refresh"));
  await assert.rejects(reconcileFixedPayablePayment(pending, async () => {}), /PAYMENT_REQUEST_PENDING/);
  localStorage.setItem("baba_user", JSON.stringify({ id: 3 }));
  release(Response.json(completed));
  await assert.rejects(first, /PAYMENT_REQUEST_PENDING/);
  assert.equal(pendingPayablePayment(10), null);
  localStorage.setItem("baba_user", JSON.stringify({ id: 2 }));
  assert.deepEqual(pendingPayablePayment(10), pending);
  assert.equal(calls, 1);

  const replacement = { ...pending, requestId: "f418a078-c318-4a55-aea4-f0775c8f9d14" };
  globalThis.fetch = async () => Response.json(completed);
  await assert.rejects(reconcileFixedPayablePayment(pending, async () => {
    sessionStorage.setItem(key, JSON.stringify(replacement));
  }), /PAYMENT_REQUEST_PENDING/);
  assert.deepEqual(pendingPayablePayment(10), replacement);
});

const pathInRepo = "app/api/admin/ledger/payables/pay/status/route.ts";
const output = ts.transpileModule(readFileSync(pathInRepo, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function postStatus({ authorized = true, rpc }) {
  const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  const mod = { exports: {} };
  new Function("require", "module", "exports", output)(name => ({
    "@/lib/ledger/server": {
      requireLedgerActor: async () => authorized ? { actor: { id: 2 }, response: null }
        : { actor: null, response: json({ ok: false, code: "FORBIDDEN" }, 403) },
      ledgerJson: json,
    },
    "@/lib/supabase/server": { supabaseServer: { rpc } },
  })[name], mod, mod.exports);
  return mod.exports.POST;
}
const request = input => new Request("http://localhost" + path, { method: "POST", body: JSON.stringify(input) });
test("status API uses the authenticated actor and only the read RPC, projecting the minimum no-store response", async () => {
  const calls = [];
  const read = postStatus({ rpc: async (...args) => {
    calls.push(args);
    return { data: { ...completed, privatePayload: body, actor: 99 }, error: null };
  } });
  const response = await read(request({ ...body, requestId }));
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), completed);
  assert.deepEqual(calls, [["ledger_payable_payment_request_status_v1", {
    p_request_id: requestId, p_party_id: 10, p_fund_account_id: 1, p_occurred_at: body.occurredAt,
    p_amount: 1000, p_allocations: body.allocations, p_memo: body.memo, p_actor_user_id: 2,
  }]]);
  assert.equal((await read(request({ ...body, requestId, actorId: 99 }))).status, 400);
  assert.equal((await postStatus({ authorized: false, rpc: () => assert.fail("unauthorized RPC") })(request({ ...body, requestId }))).status, 403);
  assert.equal(calls.length, 1);
});

test("status API preserves privacy for non-matches, incomplete evidence and pre-migration failure", async () => {
  const input = { ...body, requestId };
  for (const status of ["unconfirmed", "unknown", "completed"]) {
    const response = await postStatus({ rpc: async () => ({ data: { status, requestPayload: body } }) })(request(input));
    assert.deepEqual(await response.json(), { ok: true, status: "unconfirmed" });
    assert.equal(response.headers.get("Cache-Control"), "no-store");
  }
  for (const code of ["PGRST202", "42501"]) {
    const response = await postStatus({ rpc: async () => ({ error: { code, details: body.memo } }) })(request(input));
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { ok: false, code: "PAYMENT_STATUS_UNAVAILABLE" });
  }
});
