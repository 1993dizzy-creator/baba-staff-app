import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';

function load(path, dependencies = {}) {
  const testModule = { exports: {} };
  const code = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('require', 'module', 'exports', code)(name => {
    assert.ok(name in dependencies, `Unexpected import ${name}`);
    return dependencies[name];
  }, testModule, testModule.exports);
  return testModule.exports;
}
const sale = (id, date, amount) => ({ id, business_date: date, amount, status: 'confirmed', source_type: 'pos_sales_daily_payment', source_key: `pos:${date}:card` });
const rec = (id, date, amount, status='matched', gross=amount, difference=0) => ({ id, deposit_date: date, deposit_amount: amount, status, matched_gross_amount: gross, difference_amount: difference });
const defaultFundAccounts=[{id:1,code:'card_clearing',type:'card_clearing',display_name:'Card',is_active:true},{id:2,code:'bank',type:'bank',display_name:'Bank',is_active:true},{id:5,code:'baba_corporate_bank',type:'bank',display_name:'BABA Corporate',is_active:true}];
function setup({ sales=[], reconciliations=[], lines=[], movements=[], feeClosures=[], feeLines=[], audit=[], vouchers=[], fundAccounts=defaultFundAccounts, denied=false, failTable=null, viewError=null, rpcStatuses={} }={}) {
  const calls=[], rpcCalls=[];
  const tables = {
    ledger_transactions: [...sales, ...vouchers],
    ledger_card_sales_v1: sales,
    ledger_audit_logs: audit,
    ledger_card_reconciliations: reconciliations,
    ledger_card_reconciliation_lines: lines.map(line => ({ ...line, reconciliation: reconciliations.find(row => row.id === line.reconciliation_id) ?? null })),
    ledger_card_fee_allocation_lines: feeLines.map(line => ({ ...line, closure: feeClosures.find(row => row.id === line.closure_id) ?? null })),
    ledger_fund_accounts: fundAccounts,
    ledger_movements: movements,
  };
  const db = {
    from(table) {
      const filters=[], orders=[];let from=0,to=999;
      const field=(row,key)=>key.split('.').reduce((current,part)=>current?.[part],row);
      let single=false;
      const query={select(){return query},order(key,options={}){orders.push([key,options.ascending!==false]);return query},range(start,end){from=start;to=end;return query},maybeSingle(){single=true;return query},then(resolve,reject){
        calls.push({table,from,to,single});
        if(table==='ledger_card_sales_v1' && viewError)return Promise.resolve({data:null,error:viewError}).then(resolve,reject);
        if(table===failTable)return Promise.resolve({data:null,error:{code:'LOCAL_READ_FAILURE'}}).then(resolve,reject);
        const rows=tables[table].filter(row=>filters.every(filter=>filter(row))).sort((a,b)=>{
          for(const [key,ascending] of orders){const av=field(a,key),bv=field(b,key);if(av<bv)return ascending?-1:1;if(av>bv)return ascending?1:-1;}return 0;
        });
        if(single)return Promise.resolve(rows.length>1?{data:null,error:{code:'PGRST116'}}:{data:rows[0]??null,error:null}).then(resolve,reject);
        return Promise.resolve({data:rows.slice(from,to+1),error:null}).then(resolve,reject);
      }};
      for(const op of ['eq','neq','gte','lt','in','like'])query[op]=(key,value)=>{filters.push(row=>{
        const actual=field(row,key);
        if(op==='eq')return actual===value;if(op==='neq')return actual!==value;
        if(op==='gte')return actual>=value;if(op==='lt')return actual<value;
        if(op==='in')return value.includes(actual);
        return new RegExp(`^${value.replaceAll('%','.*')}$`).test(actual);
      });return query;};
      return query;
    },
    async rpc(name,args) {
      rpcCalls.push({name,args});
      const fallback=name==='ledger_create_card_deposit_auto_allocate_v1'?'created':name==='ledger_cancel_card_reconciliation_v1'?'cancelled':args.p_confirm?'matched':'partial';
      const configured=rpcStatuses[name];
      return {data:configured&&typeof configured==='object'?configured:{status:configured??fallback},error:null};
    },
  };
  const server={requireLedgerActor:async()=>denied?{response:Response.json({ok:false},{status:403})}:{actor:{id:7,role:'owner'}},ledgerJson:(body,status=200)=>Response.json(body,{status})};
  const deps={'@/lib/supabase/server':{supabaseServer:db},'@/lib/ledger/server':server};
  deps['@/lib/ledger/card-settlements']=load('lib/ledger/card-settlements.ts');
  deps['@/lib/ledger/card-difference-attribution']=load('lib/ledger/card-difference-attribution.ts');
  deps['@/lib/ledger/card-fee-exception']=load('lib/ledger/card-fee-exception.ts');
  deps['@/lib/ledger/card-fee-estimate']=load('lib/ledger/card-fee-estimate.ts',{'./card-settlements.ts':deps['@/lib/ledger/card-settlements']});
  deps['@/lib/ledger/card-settlement-data']=load('lib/ledger/card-settlement-data.ts',deps);
  const api=load('app/api/admin/ledger/card-settlements/route.ts',deps),cancel=load('app/api/admin/ledger/card-settlements/[id]/cancel/route.ts',deps);
  const replay=load('app/api/admin/ledger/card-settlements/replay/route.ts',deps);
  const manual=load('app/api/admin/ledger/card-settlements/manual-sales/route.ts',deps);
  return {api,cancel,replay,manual,calls,rpcCalls};
}
const get=async(state,month='2026-08')=>state.api.GET(new Request(`http://local/api/admin/ledger/card-settlements?month=${month}`));

test('manual eligibility is explicit on reads and writes and replay preview and apply use separate payloads', async () => {
  const manual = { ...sale(6167,'2026-12-04',14681200), source_type:'manual', source_key:null };
  const state = setup({
    sales: [manual], reconciliations: [rec(100,'2026-12-08',500000,'auto_allocated'),rec(101,'2026-12-09',500000,'cancelled')],
    rpcStatuses: { ledger_verify_manual_card_sale_v1:'verified', ledger_replay_card_deposit_fifo_v1:'preview' },
  });
  const data = await (await get(state,'2026-12')).json();
  assert.equal(data.sales[0].source_type,'manual');
  assert.equal(data.canVerifyManualSales,true);
  assert.equal(data.latestActiveDepositDate,'2026-12-08');
  const post = (route, body) => route.POST(new Request('http://local',{ method:'POST', body:JSON.stringify(body) }));
  const request = { depositAt:'2026-12-07T12:00:00+07:00',amount:42893058,reason:'Statement' };
  assert.equal((await post(state.replay,request)).status,200);
  assert.equal(state.rpcCalls[0].args.p_preview_token,null);
  assert.equal((await post(state.replay,{...request,previewToken:'unreviewed'})).status,400);
  assert.equal((await post(state.replay,{...request,previewToken:'a'.repeat(64)})).status,200);
  assert.equal(state.rpcCalls[1].args.p_preview_token,'a'.repeat(64));
  assert.equal((await post(state.manual,{transactionId:6167,verified:true,reason:'Statement'})).status,400);
  assert.equal((await post(state.manual,{transactionId:6167,verified:true,evidence:'Terminal batch',reason:'Statement'})).status,200);
  assert.equal(state.rpcCalls[2].args.p_transaction_id,6167);
  assert.equal(state.rpcCalls[2].args.p_verified,true);
});

test('app preserves POS reads before the migration and surfaces permission errors', async () => {
  const sales = [sale(1,'2026-12-03',1000)];
  const reconciliations = [rec(100,'2026-12-08',500,'auto_allocated')];
  const options = { sales, reconciliations, vouchers:[{...sale(6167,'2026-12-04',14681200),source_type:'manual'}] };
  for (const code of ['42P01','PGRST205']) {
    const state = setup({ ...options, viewError:{code,message:'Missing public.ledger_card_sales_v1'} });
    const response = await get(state,'2026-12');
    const body = await response.json();
    assert.equal(response.status,200);
    assert.deepEqual(body.sales.map(row => row.id),[1]);
    assert.equal(body.summary.monthlyCardGross,1000);
    assert.equal(body.canVerifyManualSales,false);
    assert.equal(body.latestActiveDepositDate,null);
  }
  const denied = setup({ ...options, viewError:{code:'42501',message:'Denied public.ledger_card_sales_v1'} });
  assert.equal((await get(denied,'2026-12')).status,500);
});

test('GET orders card deposits by date ascending and id ascending within a day, including cancelled history',async()=>{
  const state=setup({reconciliations:[rec(28,'2026-08-28',100),rec(3,'2026-08-03',100,'cancelled'),rec(2,'2026-08-01',100),rec(4,'2026-08-03',100)]});
  const body=await(await get(state)).json();
  assert.deepEqual(body.reconciliations.map(row=>[row.deposit_date,row.id]),[['2026-08-01',2],['2026-08-03',3],['2026-08-03',4],['2026-08-28',28]]);
  assert.equal(body.totalCancelledCount,1);
});

test('GET pins monthly settled and outstanding to deposit date while keeping operational sales current',async()=>{
  const state=setup({sales:[sale(1,'2026-08-11',1000)],reconciliations:[rec(1,'2026-08-24',590,'matched',600,10),rec(2,'2026-09-02',390,'matched',400,10)],lines:[{id:1,reconciliation_id:1,pos_card_transaction_id:1,allocated_gross_amount:600},{id:2,reconciliation_id:2,pos_card_transaction_id:1,allocated_gross_amount:400}]});
  const august=await(await get(state)).json();
  assert.deepEqual([august.summary.monthlyCardGross,august.summary.monthlySettledGross,august.summary.monthlyUnreconciledGross],[1000,600,400]);
  assert.equal(august.summary.monthlySettlementDifference,20);
  assert.equal(august.summary.actualCardDeposits,590);
  assert.equal(august.summary.totalUnreconciledGross,0);
  assert.equal(august.monthlySales[0].outstandingGrossAmount,0);
  const september=await(await get(state,'2026-09')).json();
  assert.equal(september.summary.actualCardDeposits,390);
  const loader=readFileSync('lib/ledger/card-settlement-data.ts','utf8');
  assert.match(loader,/reconciliation:ledger_card_reconciliations!inner\(status,deposit_date/);
});

test('GET keeps sale-month gross separate from deposit-month summary and returns oldest outstanding candidates across months',async()=>{
  const state=setup({sales:[sale(3,'2026-09-01',2000),sale(2,'2026-08-15',1000),sale(1,'2026-07-15',500)],reconciliations:[rec(1,'2026-09-10',982,'matched',1000,18),rec(2,'2026-08-20',300,'partial',400),rec(3,'2026-08-21',200,'cancelled')],lines:[{id:1,reconciliation_id:1,pos_card_transaction_id:2,allocated_gross_amount:1000},{id:2,reconciliation_id:2,pos_card_transaction_id:3,allocated_gross_amount:400},{id:3,reconciliation_id:3,pos_card_transaction_id:1,allocated_gross_amount:500}],movements:[{id:1,fund_account_id:1,amount:2000,transaction:{status:'confirmed'}},{id:2,fund_account_id:1,amount:9999,transaction:{status:'draft'}},{id:3,fund_account_id:2,amount:8888,transaction:{status:'confirmed'}}]});
  const august=await(await get(state)).json();
  assert.equal(august.summary.monthlyCardGross,1000);assert.equal(august.summary.monthlyReconciledGross,0);assert.equal(august.summary.monthlyUnreconciledGross,1000);assert.equal(august.summary.monthlySettlementDifference,18);assert.equal(august.summary.totalUnreconciledGross,2100);assert.equal(august.summary.cardPendingBalance,2000);assert.equal(august.summary.actualCardDeposits,300);assert.equal(august.summary.monthlyUnmatchedDeposits,300);assert.equal(august.summary.actualDifferenceRate,null);
  assert.deepEqual(august.sales.map(row=>row.id),[1,3]);assert.deepEqual(august.reconciliations.map(row=>row.id),[2,3]);
  assert.equal(august.totalReconciliationCount,2);assert.equal(august.totalHistoryCount,3);assert.equal(august.totalCancelledCount,1);
  assert.deepEqual(august.monthlySales.map(row=>row.id),[2]);assert.equal(august.monthlySales[0].outstandingGrossAmount,0);assert.deepEqual(august.priorUnreconciledSales.map(row=>row.id),[1]);assert.equal(august.summary.monthlySettledGross,0);
  const september=await(await get(state,'2026-09')).json();assert.equal(september.summary.monthlyUnreconciledGross,1600);assert.equal(september.summary.monthlyCompletedGross,1000);assert.equal(september.summary.monthlyCompletedDeposit,982);assert.equal(september.summary.monthlyCompletedDifference,18);assert.equal(september.summary.actualDifferenceRate,0.018);
});
test('GET with no reconciliation leaves full monthly and total gross outstanding',async()=>{
  const state=setup({sales:[sale(1,'2026-08-01',1000),sale(2,'2026-09-01',2000)]});const body=await(await get(state)).json();assert.equal(body.summary.monthlyUnreconciledGross,1000);assert.equal(body.summary.monthlySettlementDifference,0);assert.equal(body.summary.totalUnreconciledGross,3000);assert.equal(body.summary.actualCardDeposits,0);assert.equal(body.totalReconciliationCount,0);assert.equal(body.monthlySales.length,1);assert.equal(body.monthlySales[0].outstandingGrossAmount,1000);
});
test('November month-end and current card balances reconcile only with a verified October expense', async () => {
  const sales = [sale(1,'2026-10-31',5_699_112), sale(2,'2026-11-30',8_520_829), sale(3,'2026-12-04',32_798_800)];
  const reconciliations = [rec(96,'2026-12-04',3_895_216,'auto_allocated')];
  const lines = [{ id: 1, reconciliation_id: 96, pos_card_transaction_id: 2, allocated_gross_amount: 3_895_216 }];
  const audit = [{ id: 8257, action: 'card_fee_month_estimate_exception', created_at: '2026-11-08', reason: 'fixture', after_snapshot: { feeMonth: '2026-10-01', basis: 'provisional_estimate', provisionalTransactionId: 4119, provisionalAmount: 5_699_112, officialFeeConfirmed: false } }];
  const voucher = { id: 4119, status: 'confirmed', type: 'expense', source_type: 'manual', recognition_month: '2026-10-01', amount: 5_699_112, economic_effect_sign: 1,
    category: { name: '카드 정산 차액' }, movements: [{ amount: -5_699_112, fund_account: { code: 'card_clearing' } }] };
  const movement = amount => ({ id: 1, fund_account_id: 1, amount, transaction: { status: 'confirmed' } });
  const data = async options => (await (await get(setup({ sales, lines, reconciliations, audit, vouchers: [voucher], movements: [movement(37_424_413)], ...options }), '2026-11')).json()).summary;
  const balances = await data({});
  assert.deepEqual([balances.monthlyUnreconciledGross, balances.monthlyUnallocatedGross, balances.monthlyPending, balances.cardPendingBalance, balances.bookedExceptionFees, balances.totalUnreconciledGross, balances.unsettledCardGross, balances.unexplainedDifference],
    [8_520_829, 4_625_613, 4_625_613, 37_424_413, 5_699_112, 43_123_525, 43_123_525, 0]);
  const missing = await data({ vouchers: [] });
  assert.equal(missing.bookedExceptionFees, 0);
  assert.equal(missing.unexplainedDifference, 5_699_112);
  assert.equal(missing.monthlyPending, null);
  const extra = await data({ movements: [movement(37_424_313)] });
  assert.equal(extra.bookedExceptionFees, 5_699_112);
  assert.equal(extra.unexplainedDifference, 100);
  assert.equal(extra.monthlyPending, null);
  const unavailable = await data({ failTable: 'ledger_audit_logs' });
  assert.equal(unavailable.bookedExceptionFees, null);
  assert.equal(unavailable.cardPendingBalance, 37_424_413);
});
test('GET attributes a mixed-month matched difference by sale gross without changing deposit-month metrics',async()=>{
  const state=setup({sales:[sale(1,'2026-08-20',600),sale(2,'2026-09-01',400)],reconciliations:[rec(1,'2026-09-03',980,'matched',1000,20)],lines:[{id:1,reconciliation_id:1,pos_card_transaction_id:1,allocated_gross_amount:600},{id:2,reconciliation_id:1,pos_card_transaction_id:2,allocated_gross_amount:400}]});
  const august=await(await get(state,'2026-08')).json();
  const september=await(await get(state,'2026-09')).json();
  assert.equal(august.summary.monthlySettlementDifference,12);
  assert.equal(august.summary.monthlyCompletedDifference,0);
  assert.equal(september.summary.monthlySettlementDifference,8);
  assert.equal(september.summary.monthlyCompletedDifference,20);
});
test('GET pages sales, reconciliation lines and clearing movements beyond 1000 rows',async()=>{
  const sales=Array.from({length:1001},(_,i)=>sale(i+1,'2026-08-01',1000));
  const state=setup({sales,reconciliations:[rec(1,'2026-09-01',100100,'partial',100100)],lines:sales.map(row=>({id:row.id,reconciliation_id:1,pos_card_transaction_id:row.id,allocated_gross_amount:100})),movements:sales.map(row=>({id:row.id,fund_account_id:1,amount:1,transaction:{status:'confirmed'}}))});
  const body=await(await get(state)).json();assert.equal(body.summary.monthlyUnreconciledGross,1001000);assert.equal(body.summary.cardPendingBalance,1001);assert.equal(body.summary.totalUnreconciledGross,900900);
  for(const table of ['ledger_card_sales_v1','ledger_card_reconciliation_lines','ledger_movements'])assert.equal(state.calls.filter(call=>call.table===table).length,2);
});
test('GET authorization, invalid month and failed reads do not silently return financial totals',async()=>{
  const denied=setup({denied:true});assert.equal((await get(denied)).status,403);assert.equal(denied.calls.length,0);
  const invalid=setup();assert.equal((await get(invalid,'2026-13')).status,400);assert.equal(invalid.calls.length,0);
  const failed=setup({failTable:'ledger_card_reconciliation_lines'});assert.equal((await get(failed)).status,500);
});
test('create calls only the atomic auto-allocation RPC without direct writes',async()=>{
  const state=setup();
  const deposit={depositAt:'2026-09-10T10:00:00+07:00',amount:982,memo:'local-test'};
  const response=await state.api.POST(new Request('http://local/api/admin/ledger/card-settlements',{method:'POST',body:JSON.stringify(deposit)}));assert.equal(response.status,201);
  assert.deepEqual(state.rpcCalls,[{name:'ledger_create_card_deposit_auto_allocate_v1',args:{p_deposit_at:deposit.depositAt,p_amount:982,p_destination_account_id:5,p_memo:'local-test',p_actor_user_id:7}}]);
  assert.deepEqual(state.calls.map(call=>[call.table,call.single]),[['ledger_fund_accounts',true]]);
});

test('create accepts only depositAt/amount/memo and maps RPC rejections to explicit statuses',async()=>{
  const state=setup();
  const deposit={depositAt:'2026-09-10T10:00:00+07:00',amount:982};
  const response=await state.api.POST(new Request('http://local/api/admin/ledger/card-settlements',{method:'POST',body:JSON.stringify(deposit)}));
  assert.equal(response.status,201);
  assert.deepEqual(state.rpcCalls[0].args,{p_deposit_at:deposit.depositAt,p_amount:982,p_destination_account_id:5,p_memo:null,p_actor_user_id:7});
  for(const extra of [{reference:'legacy'},{allocations:[]},{expectedFeeRate:0.018}]){
    const rejected=await state.api.POST(new Request('http://local/api/admin/ledger/card-settlements',{method:'POST',body:JSON.stringify({...deposit,...extra})}));
    assert.equal(rejected.status,400,JSON.stringify(extra));assert.equal((await rejected.json()).code,'INVALID_BODY');
  }
  assert.equal(state.rpcCalls.length,1);
  for(const [rpcStatus,httpStatus,code] of [['insufficient_unsettled_card_sales',409,'INSUFFICIENT_UNSETTLED_CARD_SALES'],['insufficient_card_pending',409,'INSUFFICIENT_CARD_PENDING'],['month_closed',409,'MONTH_CLOSED'],['forbidden',403,'FORBIDDEN'],['invalid_destination',400,'INVALID_DESTINATION']]){
    const failing=setup({rpcStatuses:{ledger_create_card_deposit_auto_allocate_v1:rpcStatus}});
    const result=await failing.api.POST(new Request('http://local/api/admin/ledger/card-settlements',{method:'POST',body:JSON.stringify(deposit)}));
    assert.equal(result.status,httpStatus,rpcStatus);assert.equal((await result.json()).code,code);
  }
});

test('GET treats auto_allocated deposits as settled principal but never as unmatched deposits or confirmed fees',async()=>{
  const state=setup({sales:[sale(1,'2026-09-14',6245400)],reconciliations:[rec(1,'2026-09-10',980,'matched',1000,20),rec(2,'2026-09-27',5000000,'auto_allocated',5000000,0),rec(3,'2026-09-20',300,'unmatched',0)],lines:[{id:1,reconciliation_id:2,pos_card_transaction_id:1,allocated_gross_amount:5000000}]});
  const body=await(await get(state,'2026-09')).json();
  assert.equal(body.summary.monthlySettledGross,5000000);
  assert.equal(body.summary.monthlyUnreconciledGross,1245400);
  assert.equal(body.summary.actualCardDeposits,5001280);
  assert.equal(body.summary.monthlyUnmatchedDeposits,300);
  // Fee metrics stay on fee-confirmed (matched) history only: no 0% dilution from auto rows.
  assert.equal(body.summary.monthlyCompletedGross,1000);assert.equal(body.summary.monthlyCompletedDifference,20);assert.equal(body.summary.actualDifferenceRate,0.02);
  assert.equal(body.summary.monthlySettlementDifference,0);
});

test('create rejects a client-supplied destinationAccountId before any account lookup or RPC',async()=>{
  const state=setup();
  const response=await state.api.POST(new Request('http://local/api/admin/ledger/card-settlements',{method:'POST',body:JSON.stringify({depositAt:'2026-09-10T10:00:00+07:00',amount:982,destinationAccountId:2})}));
  assert.equal(response.status,400);
  assert.equal((await response.json()).code,'INVALID_BODY');
  assert.equal(state.calls.length,0);assert.equal(state.rpcCalls.length,0);
});

test('create returns CORPORATE_BANK_ACCOUNT_MISSING when no active baba_corporate_bank account exists',async()=>{
  for(const fundAccounts of [defaultFundAccounts.filter(row=>row.code!=='baba_corporate_bank'),defaultFundAccounts.map(row=>row.code==='baba_corporate_bank'?{...row,is_active:false}:row)]){
    const state=setup({fundAccounts});
    const response=await state.api.POST(new Request('http://local/api/admin/ledger/card-settlements',{method:'POST',body:JSON.stringify({depositAt:'2026-09-10T10:00:00+07:00',amount:982})}));
    assert.equal(response.status,400);
    assert.equal((await response.json()).code,'CORPORATE_BANK_ACCOUNT_MISSING');
    assert.equal(state.rpcCalls.length,0);
  }
});

test('the manual match route is retired: a new deposit is never left for manual matching',()=>{
  assert.equal(existsSync('app/api/admin/ledger/card-settlements/[id]/match/route.ts'),false);
});

test('cancel requires a reason, rejects extra keys, and forwards only the canonical RPC arguments',async()=>{
  const state=setup();
  for(const [id,body] of [['1',{}],['1',{reason:'   '}],['1',{reason:'duplicate',extra:true}],['0',{reason:'duplicate'}],['NaN',{reason:'duplicate'}]]){
    const response=await state.cancel.POST(new Request(`http://local/api/admin/ledger/card-settlements/${id}/cancel`,{method:'POST',body:JSON.stringify(body)}),{params:Promise.resolve({id})});
    assert.equal(response.status,400);
  }
  assert.equal(state.rpcCalls.length,0);
  const response=await state.cancel.POST(new Request('http://local/api/admin/ledger/card-settlements/17/cancel',{method:'POST',body:JSON.stringify({reason:'  duplicate deposit  '})}),{params:Promise.resolve({id:'17'})});
  assert.equal(response.status,200);
  assert.deepEqual(state.rpcCalls[0],{name:'ledger_cancel_card_reconciliation_v1',args:{p_reconciliation_id:17,p_reason:'duplicate deposit',p_actor_user_id:7}});
});

test('cancel enforces owner/master gate and maps RPC states without direct table writes',async()=>{
  const denied=setup({denied:true});
  assert.equal((await denied.cancel.POST(new Request('http://local/cancel',{method:'POST',body:JSON.stringify({reason:'duplicate'})}),{params:Promise.resolve({id:'1'})})).status,403);
  assert.equal(denied.rpcCalls.length,0);
  for(const [rpcStatus,httpStatus] of [['forbidden',403],['not_found',404],['month_closed',409],['already_cancelled',409],['invalid_state',409],['reason_required',400]]){
    const state=setup({rpcStatuses:{ledger_cancel_card_reconciliation_v1:rpcStatus}});
    const response=await state.cancel.POST(new Request('http://local/cancel',{method:'POST',body:JSON.stringify({reason:'duplicate'})}),{params:Promise.resolve({id:'1'})});
    assert.equal(response.status,httpStatus,rpcStatus);
    assert.equal(state.calls.length,0);
  }
});

test('GET subtracts active month-end fee allocations from outstanding and ignores cancelled fee closures',async()=>{
  const reconciliations=[rec(1,'2026-08-25',700,'auto_allocated',700,0)];
  const lines=[{id:1,reconciliation_id:1,pos_card_transaction_id:1,allocated_gross_amount:700}];
  const feeLines=[{id:1,closure_id:9,pos_card_transaction_id:1,allocated_fee_amount:300},{id:2,closure_id:8,pos_card_transaction_id:1,allocated_fee_amount:300}];
  const active=setup({sales:[sale(1,'2026-08-10',1000)],reconciliations,lines,feeLines,feeClosures:[{id:9,status:'confirmed',fee_month:'2026-08-01'},{id:8,status:'cancelled',fee_month:'2026-08-01'}]});
  const body=await(await get(active)).json();
  assert.equal(body.summary.totalUnreconciledGross,0);assert.equal(body.summary.monthlyUnreconciledGross,0);assert.equal(body.summary.monthlySettledGross,1000);
  assert.deepEqual(body.sales.map(row=>row.id),[],'fee-consumed sales are no longer FIFO candidates');
  // Fee gross is not a matched difference: the historical attribution stays zero.
  assert.equal(body.summary.monthlySettlementDifference,0);assert.equal(body.summary.monthlyCompletedDifference,0);
  const cancelled=setup({sales:[sale(1,'2026-08-10',1000)],reconciliations,lines,feeLines:[feeLines[1]],feeClosures:[{id:8,status:'cancelled',fee_month:'2026-08-01'}]});
  const reopened=await(await get(cancelled)).json();
  assert.equal(reopened.summary.totalUnreconciledGross,300);assert.equal(reopened.sales[0].outstandingGrossAmount,300);
});
