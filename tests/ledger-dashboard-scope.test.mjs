import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dashboardApi} from './helpers/ledger-dashboard-api-fixture.mjs';
import {dashboardTables} from './helpers/ledger-dashboard-tables.mjs';
import {buildDashboardReport} from '../lib/ledger/dashboard-report.ts';
import {buildDashboardDetailEmoji} from '../lib/ledger/dashboard-detail-emoji.ts';
import {buildProvisionalOperatingProfit} from '../lib/ledger/provisional-operating-profit.ts';
const body=async(api,month,scope='')=>{const response=await api.get(month,scope);assert.equal(response.status,200);return response.json();};

test('November dashboard and entries reconcile the actual source types before, after and after reversal', async t => {
 const tables = dashboardTables();
 const month = '2026-11';
 const cash = tables.ledger_fund_accounts[0];
 const cho = tables.ledger_fund_accounts[1];
 const card = tables.ledger_fund_accounts[2];
 tables.ledger_transactions = [];
 tables.ledger_movements = [];
 tables.ledger_month_closures = [];
 tables.ledger_card_reconciliations = [];
 tables.ledger_card_reconciliation_lines = [];
 function add(id, day, type, amount, account, flow, source = 'manual', key = null) {
  const business_date = `${month}-${day}`;
  const occurred_at = `${business_date}T12:00:00+07:00`;
  const row = { id, type, amount, status: 'confirmed', business_date, occurred_at,
   recognition_month: ['sales', 'income', 'expense'].includes(type) ? '2026-11-01' : null,
   source_type: source, source_key: key, source_snapshot: {}, economic_effect_sign: 1,
   category_id: type === 'expense' ? 4 : 2,
   movements: [{ amount: flow, fund_account: account }] };
  tables.ledger_transactions.push(row);
  tables.ledger_movements.push({ id, fund_account_id: account.id, amount: flow, transaction: row });
 }
 add(5390, 13, 'balance_adjustment', 376800, cash, -376800);
 add(5391, 13, 'balance_adjustment', 624800, cho, 624800);
 add(5392, 18, 'balance_adjustment', 396000, cash, 396000);
 add(5393, 20, 'balance_adjustment', 582400, cash, 582400);
 add(5396, 23, 'balance_adjustment', 748100, cash, -748100);
 add(5397, 23, 'balance_adjustment', 2156200, cho, 2156200);
 add(5426, 24, 'income', 13000000, cho, 13000000);
 add(5465, 27, 'income', 627000, cho, 627000);
 const cardGross = 8_520_829;
 add(1, 21, 'sales', 770_062_420 - cardGross, cash, 770_062_420 - cardGross, 'pos_sales_daily_payment', 'pos:2026-11-21:cash');
 add(2, 21, 'sales', cardGross, card, cardGross, 'pos_sales_daily_payment', 'pos:2026-11-21:card');
 add(3, 21, 'income', 294_711, cash, 294_711);
 add(4, 21, 'expense', 443_975_716, cash, -443_975_716);
 const allocation = (transactionId, salesAmount, extra = {}) => {
  const source = tables.ledger_transactions.find(row => row.id === transactionId);
  return {
   id: transactionId, transactionId, businessDate: source.business_date, recognitionMonth: '2026-11-01',
   originalType: source.type, originalRecognitionMonth: source.recognition_month,
   salesAmount, paymentSwitchAmount: 0, remainingAmount: 0, reconciliationDifference: 0, evidence: `Fixture ${transactionId}`, ...extra,
  };
 };
 const projection = [
  allocation(5391, 242000, { paymentSwitchAmount: 382800, reconciliationDifference: 6000, linked: [{ transactionId: 5390, salesAmount: 0 }] }),
  allocation(5392, 396000),
  allocation(5393, 572400, { remainingAmount: 10000, reconciliationDifference: 10000 }),
  allocation(5397, 1408100, { paymentSwitchAmount: 847100, linked: [{ transactionId: 5396, salesAmount: 99000 }] }),
  allocation(5426, 13000000),
  allocation(5465, 627000),
 ];
 const original = JSON.stringify(tables);
 const activeProjection = [];
 const api = dashboardApi(tables, { businessDate: '2026-12-02', revenueProjection: activeProjection });
 const read = () => Promise.all([body(api, month, '&scope=entries'), body(api, month, '&scope=dashboard')]);
 const [beforeEntries, beforeDashboard] = await read();
 activeProjection.push(...projection);
 const [entries, dashboard] = await read();
 activeProjection.length = 0;
 const [reversedEntries, reversedDashboard] = await read();
 const operating = ({ summary }) => ({
  sales: summary.salesIncome ?? summary.income - summary.otherIncome,
  otherIncome: summary.otherIncome, income: summary.income, expense: summary.expense, incomeInclusiveProfit: summary.operatingProfit,
 });
 const before = operating(beforeEntries);
 assert.deepEqual(before, { sales: 770_062_420, otherIncome: 13_921_711, income: 783_984_131, expense: 443_975_716, incomeInclusiveProfit: 340_008_415 });
 assert.deepEqual(operating(beforeDashboard), before);
 assert.deepEqual(reversedEntries, beforeEntries);
 assert.deepEqual(reversedDashboard, beforeDashboard);
 for (const view of [entries, dashboard]) {
  assert.equal(view.summary.posSales, 770_062_420);
  assert.equal(view.summary.salesIncome, 786_307_920);
  assert.equal(view.summary.otherIncome, 294_711);
  assert.equal(view.summary.income, 786_602_631);
  assert.equal(view.summary.expense, 443_975_716);
  assert.equal(view.summary.salesOperatingProfit, 342_332_204);
  assert.equal(view.summary.incomeInclusiveProfit, 342_626_915);
  assert.equal(view.summary.balanceAdjustmentRemainder, 16000);
 }
 assert.deepEqual(entries.accounts, beforeEntries.accounts);
 assert.equal(entries.summary.unsettledCardGross, cardGross);
 assert.equal(beforeEntries.summary.unsettledCardGross, cardGross);
 assert.equal(entries.entries.find(entry => entry.transactionId === 5396)?.reclassifiedSalesAmount, 99000);
 assert.equal(entries.entries.find(entry => entry.transactionId === 5397)?.reclassifiedSalesAmount, 1309100);
 assert.equal(entries.entries.find(entry => entry.transactionId === 5397)?.amount, 2156200);
 assert.deepEqual(dashboard.cashReport.reclassifiedFundMovements, { incoming: 3_759_400, outgoing: 1_124_900 });
 assert.equal(JSON.stringify(tables), original);
 assert.deepEqual(api.rpcCalls.filter(call => call.name === 'ledger_revenue_reclass_projection_v1').map(call => call.args), Array(6).fill({ p_from: '2026-11-01', p_to: '2026-11-30' }));
 t.diagnostic(JSON.stringify({ before, applied: operating(entries), reversed: operating(reversedEntries) }));
});

test('July cash reconstruction changes historical views only, including live November and every ledger API scope', async () => {
 const tables=dashboardTables();
 tables.ledger_fund_accounts[1].code='baba_corporate_bank';
 tables.ledger_fund_accounts.push(...[{id:4,code:'cho_personal_custody'},{id:5,code:'vuong_personal_custody'}].map(a=>({...a,type:'personal_custody',is_active:true,is_business_fund:true})));
 const snapshot=JSON.stringify(tables);
 const months=['2026-08','2026-09','2026-10','2026-11'];
 for(const closed of [true,false]) {
  const original=structuredClone(tables);
  if(!closed) original.ledger_month_closures=[];
  const withHistory=structuredClone(original);
  const beforeJuly=await body(dashboardApi(original,{businessDate:'2026-11-15'}),'2026-07','&scope=accounts');
  for(const id of [1,2,4,5]) {
   const transaction={id:9000+id,type:'expense',status:'confirmed',business_date:'2026-07-20',recognition_month:'2026-07-01',occurred_at:'2026-07-20T12:00:00+07:00',source_type:'manual',category:{id:4},amount:1_234_567,source_snapshot:{},movements:[{amount:-1_234_567,fund_account:{id}}]};
   withHistory.ledger_transactions.push(transaction);
   withHistory.ledger_movements.push({id:9000+id,fund_account_id:id,amount:-1_234_567,transaction:{type:'expense',status:'confirmed',business_date:transaction.business_date,occurred_at:transaction.occurred_at}});
  }
  for(const month of months) for(const scope of ['','&scope=accounts','&scope=dashboard']) {
   const before=await body(dashboardApi(original,{businessDate:'2026-11-15'}),month,scope);
   const after=await body(dashboardApi(withHistory,{businessDate:'2026-11-15'}),month,scope);
   assert.deepEqual(after.accounts,before.accounts,`${month} ${scope} cash impact = 0`);
   if(scope!=='&scope=accounts') {assert.deepEqual(after.summary,before.summary);assert.deepEqual(after.cashReport,before.cashReport);}
  }
  const afterJuly=await body(dashboardApi(withHistory,{businessDate:'2026-11-15'}),'2026-07','&scope=accounts');
  for(const id of [1,2,4,5]) assert.equal(afterJuly.accounts.find(a=>a.id===id).balance,beforeJuly.accounts.find(a=>a.id===id).balance-1_234_567);
  assert.equal(JSON.stringify(original),JSON.stringify({...tables,...(!closed?{ledger_month_closures:[]}: {})}));
  assert.deepEqual(withHistory.ledger_payable_allocations,original.ledger_payable_allocations);
  assert.deepEqual(withHistory.ledger_month_closures,original.ledger_month_closures);
 }
 assert.equal(JSON.stringify(tables),snapshot);
});
test('movement relation rows returned as arrays normalize to the same August opening, November opening/current balances and zero July impact', async () => {
 const tables=dashboardTables();
 tables.ledger_fund_accounts[1].code='baba_corporate_bank';
 tables.ledger_fund_accounts.push(...[{id:4,code:'cho_personal_custody'},{id:5,code:'vuong_personal_custody'}].map(a=>({...a,type:'personal_custody',is_active:true,is_business_fund:true})));
 const withHistory=structuredClone(tables);
 for(const id of [1,2,4,5]) withHistory.ledger_movements.push({id:9100+id,fund_account_id:id,amount:-1_234_567,transaction:{type:'expense',status:'confirmed',business_date:'2026-07-20',occurred_at:'2026-07-20T12:00:00+07:00'}});
 const api=(t,shape)=>dashboardApi(t,{businessDate:'2026-11-15',movementRelationShape:shape});
 for(const month of ['2026-08','2026-09','2026-10','2026-11']) for(const scope of ['','&scope=accounts']) {
  const object=await body(api(tables,'object'),month,scope);
  const array=await body(api(tables,'array'),month,scope);
  const arrayWithJuly=await body(api(withHistory,'array'),month,scope);
  assert.deepEqual(array.accounts,object.accounts,`${month} ${scope}: array relation = object relation`);
  assert.deepEqual(arrayWithJuly.accounts,object.accounts,`${month} ${scope}: July history impact = 0 with array relations`);
  if(month==='2026-08') assert.equal(array.accounts.find(a=>a.id===1).openingBalance,100000,'August opening seed kept');
  if(month==='2026-11') {
   // November has no opening row: opening = prior confirmed movements (business_date kept for the boundary).
   const october=await body(api(tables,'array'),'2026-10','&scope=accounts');
   for(const account of array.accounts) assert.equal(account.openingBalance,october.accounts.find(a=>a.id===account.id).balance,`November opening = October closing (${account.code})`);
   assert.ok(array.accounts.some(a=>a.balance!==0),'November current balances are computed');
  }
 }
 // Both read paths share the one normalization: accounts scope equals the general ledger read.
 for(const month of ['2026-08','2026-11']) assert.deepEqual((await body(api(withHistory,'array'),month,'&scope=accounts')).accounts,(await body(api(withHistory,'array'),month,'')).accounts);
});
for(const month of ['2026-08','2026-09','2026-10'])test(`${month}: full/dashboard report, details, cash, balances, estimates and revision 3 agree`,async()=>{
 const tables=dashboardTables(),snapshot=JSON.stringify(tables),full=dashboardApi(tables),light=dashboardApi(tables);
 const previous=`2026-${String(Number(month.slice(5))-1).padStart(2,'0')}`;
 const f=await body(full,month),p=await body(full,previous),d=await body(light,month,'&scope=dashboard'),dp=await body(light,previous,'&scope=dashboard');
 assert.deepEqual(buildDashboardReport(d,dp),buildDashboardReport(f,p));assert.deepEqual(d.cashReport,f.cashReport);assert.deepEqual(d.salesReceiptExplanation,f.salesReceiptExplanation);
 for(const key of Object.keys(f.summary).filter(key=>key in d.summary && key!=='cardFeePending'))assert.equal(d.summary[key],f.summary[key],key);
 assert.equal(d.fundsView.mode,month==='2026-10'?'live':'closed_snapshot');
 for(const loading of [false,true])for(const status of ['predicted','finalized','unavailable']){
  const sources={isCurrentMonth:month==='2026-10',payroll:{month,status,amount:15000,recognizedAmount:status==='finalized'?15000:0,adjustment:status==='finalized'?0:status==='unavailable'?null:15000},payrollLoading:loading,currentCard:{monthlyCardGross:30000,monthlySettledGross:10000,monthlySettlementDifference:1000},previousCard:{actualDifferenceRate:0.02}};
  assert.equal(buildProvisionalOperatingProfit({...sources,summary:d.summary}).ledgerProfit, f.summary.operatingProfit - d.summary.cardAttributionAdjustment);
 }
 const report=buildDashboardReport(f,p),fd=buildDashboardDetailEmoji(f),dd=buildDashboardDetailEmoji(d);for(const row of report.income)for(const detail of row.details)assert.equal(dd(detail,'income',row.id),fd(detail,'income',row.id));
 assert.equal(report.kpis.expense,21200); // payment movements, including August's legacy-snapshot month
 assert.equal(report.expenses.reduce((sum,row)=>sum+row.amount,0),report.kpis.expense);
 assert.equal(d.cashReport.actualCashOutflowMovement,report.kpis.expense);
 assert.deepEqual(light.spies,{inventoryDisplay:0,inventoryIssues:0,entries:0,reserveEntries:0});
 assert.ok(!light.calls.some(c=>['ledger_candidates','ledger_parties'].includes(c.table)));
 assert.ok(!light.calls.some(c=>['paidRoots','paidCorrections','recognition'].includes(c.kind)));
 assert.ok(!light.calls.some(c=>c.columns.includes('payable:')));
 for(const key of ['entries','inventoryProjectionIssues','payrollPaymentGroupIssues','parties'])assert.ok(!(key in d),key);
 const accounts=await body(dashboardApi(tables),month,'&scope=accounts');assert.deepEqual(accounts.accounts,f.accounts);
 assert.equal(JSON.stringify(tables),snapshot);assert.ok(tables.ledger_month_closures.every(c=>c.revision===3));
});

test('dashboard profit and cash inputs paginate all 1000+ rows; a later page error fails closed',async()=>{
 const tables=dashboardTables(1001),full=dashboardApi(tables),light=dashboardApi(tables),f=await body(full,'2026-10'),d=await body(light,'2026-10','&scope=dashboard');
 for(const key of ['income','expense','operatingProfit','receivedIncome','actualCashOutflow']) assert.equal(d.summary[key],f.summary[key]);assert.deepEqual(d.cashReport,f.cashReport);
 assert.ok(light.calls.filter(c=>c.kind==='profit').length>=2);
 for(const failKind of ['profit','ledger_transactions','movements']) {
  const failing=dashboardApi(tables,{failKind}),response=await failing.get('2026-10','&scope=dashboard');assert.equal(response.status,500);assert.equal((await response.json()).code,'LEDGER_LOAD_FAILED');
 }
});

test('dashboard keeps authentication/month validation and default/accounts modes',async()=>{
 const denied=dashboardApi(dashboardTables(),{denied:true});assert.equal((await denied.get('2026-10','&scope=dashboard')).status,403);assert.equal(denied.calls.length,0);
 const invalid=dashboardApi(dashboardTables());assert.equal((await invalid.get('invalid','&scope=dashboard')).status,400);assert.equal(invalid.calls.length,0);
 const api=dashboardApi(dashboardTables());const full=await body(api,'2026-10');assert.ok(Array.isArray(full.entries));assert.ok('inventoryProjectionIssues'in full);assert.equal(api.spies.entries,1);
});

test('only the dashboard opts into the compact scope; existing helper formulas remain the report boundary',()=>{
 const page=readFileSync('app/(protected)/admin/ledger/page.tsx','utf8');assert.equal((page.match(/scope=dashboard/g)||[]).length,1);
 assert.match(page,/scope=card-rate/);
 for(const page of ['app/(protected)/admin/ledger/entries/page.tsx','app/(protected)/admin/ledger/settings/page.tsx'])assert.ok(!readFileSync(page,'utf8').includes('scope=dashboard'));
});
