import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import * as bulkPayment from '../lib/payroll/bulk-payment.ts';
import { confirmedPayrollAccounting } from '../lib/payroll/accounting.ts';
import { stablePayrollSourceHash } from '../lib/payroll/source-export/stable-hash.ts';

const amount = 3000000;
const employee = id => ({ userId:id, name:'Fixture '+id, amounts:{ netPayoutAmount:amount } });
const snapshot = row => ({ employee:row });
const item = (userId, actualPaidAmount = amount) => ({ userId, amountBasis:'statement',
  calculationHash:stablePayrollSourceHash(snapshot(employee(userId))), actualPaidAmount,
  differenceReason:actualPaidAmount===amount?'':'Statement amount',
  allocations:[{paymentDate:'2026-12-03',fundAccountId:1,amount:actualPaidAmount}] });
const payload = (payments = [item(1),item(2,amount+5)]) => ({
  requestId:randomUUID(),month:'2026-11',payments,residuals:[{paymentDate:'2026-12-03',fundAccountId:1,amount:1,reason:'Rounding'}],
});

function fixture({ unavailable = false, denied = false, members = null, rpcError = null } = {}) {
  const receipts = new Map();
  const calls = { overview:0, rpc:[], reads:[] };
  const errors = unavailable ? {code:'PGRST205',message:"Could not find the table 'public.payroll_bulk_payment_requests'"} : null;
  const supabaseServer = {
    from(table) {
      const filters = {};
      const query = {
        select() { return query; },
        eq(key,value) { filters[key]=value;return query; },
        async limit() { return {data:[], error:errors}; },
        async maybeSingle() {
          calls.reads.push(table);
          if (table === 'payroll_payment_batches') return {data:members?{id:5,status:'paying'}:null,error:null};
          const row = receipts.get(filters.request_id);
          return {data:row && (filters.actor_id === undefined || filters.actor_id === row.actor_id) ? row : null,error:errors};
        },
        then(resolve,reject) {
          return Promise.resolve({ data:members,error:null }).then(resolve,reject);
        },
      };
      return query;
    },
    async rpc(name, args) {
      calls.rpc.push({name,args});
      if (rpcError) return {data:null,error:rpcError};
      const result = {requestId:args.p_request_id,runId:5,paidCount:args.p_payments.length,status:'paying'};
      receipts.set(args.p_request_id,{actor_id:args.p_actor_user_id,request_hash:args.p_request_hash,result});
      return {data:result,error:null};
    },
  };
  const deps = {
    '@/lib/supabase/server':{supabaseServer},
    '@/lib/payroll/bulk-payment':bulkPayment,
    '@/lib/payroll/accounting':{confirmedPayrollAccounting},
    '@/lib/payroll/accounting-server':{loadPayrollSourceStates:async()=>null,withPayrollSourceState:snapshot=>snapshot,loadPayrollAccounting:async()=>({state:'unavailable'}),resolvePayrollAccounting:()=>({status:'unavailable',confirmation:null})},
    '@/lib/payroll/overview-server':{loadPayrollOverview:async () => {
      calls.overview++;
      return {employees:[1,2,3].map(employee),rawByUser:new Map([[1,{}],[2,{}],[3,{}]]),
        snapshot:{context:{contracts:[]},sourceSnapshot:{engineVersion:'fixture'}},period:{asOfDate:'2026-11-30'},directorInsuranceAmount:0};
    }},
    '@/lib/payroll/payment-period':{isClosedPayrollMonth:month=>month==='2026-11'},
    '@/lib/payroll/payment-preflight':{assessPaymentTarget:row=>({...row,employeeName:row.name,isPayable:true,failureCodes:[]}),
      validPaymentTargetIds:(ids,selected)=>new Set(ids).size===ids.length&&ids.includes(selected)},
    '@/lib/payroll/payment-snapshot':{buildEmployeePaymentSnapshot:snapshot,payrollPaymentSnapshotHash:stablePayrollSourceHash},
    '@/lib/payroll/server':{requirePayrollActor:async()=>denied?{response:Response.json({ok:false},{status:403})}:{actor:{id:7}},
      payrollJson:(data,status=200)=>Response.json(data,{status})},
  };
  const loaded = {exports:{}};
  const src = ts.transpileModule(readFileSync('app/api/admin/payroll/payments/bulk/route.ts','utf8'), {
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
  }).outputText;
  new Function('require','module','exports',src)(name=>{assert.ok(name in deps,name);return deps[name];},loaded,loaded.exports);
  return {calls, receipts, api:loaded.exports};
}

const url = 'http://fixture/api/admin/payroll/payments/bulk';
const post = (fixture,data) => fixture.api.POST(new Request(url,{method:'POST',body:JSON.stringify(data)}));
const get = (fixture,id) => fixture.api.GET(new Request(id ? url+'?requestId='+id : url));

test('one Overview load and one DB request, receipt recovery and replay without recomputing paired payments',async()=>{
  const s=fixture(), data=payload();
  const result=await (await post(s,data)).json();
  assert.equal(result.ok,true);
  assert.equal(s.calls.overview,1);
  assert.equal(s.calls.rpc.length,1);
  assert.equal(s.calls.rpc[0].name,'payroll_pay_bulk_v1');
  assert.equal(s.calls.rpc[0].args.p_targets.length,3);
  assert.equal(s.calls.rpc[0].args.p_payments.length,2);
  assert.equal(s.calls.rpc[0].args.p_payments[1].actualPaidAmount,amount+5);
  const receipt=await (await get(s,data.requestId)).json();
  assert.deepEqual(receipt,result);
  assert.deepEqual(await (await post(s,{...data,payments:[...data.payments].reverse()})).json(),result);
  assert.equal((await post(s,{...data,payments:[item(1),item(2,amount+6)]})).status,409);
  assert.equal(s.calls.overview,1);
  assert.equal(s.calls.rpc.length,1);
  assert.equal((await get(s,randomUUID())).status,404);
});

test('missing migration hides bulk availability without invoking Overview or writing, and authorization remains mandatory',async()=>{
  const s=fixture({unavailable:true});
  assert.deepEqual(await (await get(s)).json(),{ok:true,available:false});
  assert.equal((await post(s,payload())).status,409);
  assert.equal(s.calls.overview,0);
  assert.deepEqual(s.calls.rpc,[]);
  const denied=fixture({denied:true});
  assert.equal((await get(denied)).status,403);
  assert.equal((await post(denied,payload())).status,403);
  assert.deepEqual(denied.calls.reads,[]);
});

test('stale calculations, unpaid roster scope, prior paid state, and missing difference reasons never reach the writer',async()=>{
  for(const [request, options, expected] of [
    [payload([{...item(1),calculationHash:'0'.repeat(64)},item(2)]),{},'PAYROLL_CALCULATION_STALE'],
    [payload([item(1,amount+5),{...item(2,amount+8),differenceReason:''}]),{},'PAYROLL_PAYMENT_REASON_REQUIRED'],
    [payload([item(2)]),{members:[{user_id:2,payment_status:'paid'}]},'PAYROLL_EMPLOYEE_ALREADY_PAID'],
    [payload([item(2)]),{members:[{user_id:1,payment_status:'unpaid'}]},'PAYROLL_EMPLOYEE_NOT_IN_BATCH'],
    [payload([item(2),item(2)]),{},'INVALID_PAYMENT'],
  ]) {
    const s=fixture(options);
    assert.equal((await (await post(s,request)).json()).code,expected);
    assert.deepEqual(s.calls.rpc,[]);
  }
});

test('split transfers and requested rounding use exact amounts, duplicate groups and invalid days are rejected',()=>{
  const first=item(1,amount+10);
  first.allocations=[{paymentDate:'2026-12-05',fundAccountId:2,amount:2000000},
    {paymentDate:'2026-12-03',fundAccountId:1,amount:1000010}];
  const request=payload([first,item(2)]);
  const parsed=bulkPayment.parseBulkPaymentRequest(request);
  assert.ok(parsed);
  assert.equal(parsed.payments[0].allocations[0].fundAccountId,1);
  const totals=bulkPayment.summarizeBulkPayments(parsed.payments,parsed.residuals);
  assert.equal(totals.actual,6000010);
  assert.equal(totals.withdrawalTotal,6000011);
  assert.deepEqual([...totals.byAccount],[[1,4000011],[2,2000000]]);
  assert.equal(bulkPayment.parseBulkPaymentRequest({...request,residuals:[request.residuals[0],request.residuals[0]]}),null);
  assert.equal(bulkPayment.parseBulkPaymentRequest({...request,residuals:[{...request.residuals[0],amount:1001}]}),null);
  assert.equal(bulkPayment.validBulkPaymentDate('2026-02-30'),false);
});
