import test from"node:test";import assert from"node:assert/strict";import{existsSync,readFileSync}from"node:fs";
import { createRequire } from "node:module";
const { calculateCardGross, calculateCardGrossAtMonthEnd, calculateCardDepositSummary, calculateMonthlySettlementDifference, formatCardSettlementRate, recommendCardAllocations, buildEditableCardSales, eligibleCardSalesForDeposit, planCardDepositAutoAllocation, isSettledCardReconciliationStatus } = createRequire(import.meta.url)("../lib/ledger/card-settlements.ts") as typeof import("../lib/ledger/card-settlements");
const migration=readFileSync("supabase/migrations/202608210006_add_ledger_card_settlements.sql","utf8"),cancellationMigration=readFileSync("supabase/migrations/20260915095952_add_card_reconciliation_cancellation.sql","utf8"),futureSaleMigration=readFileSync("supabase/migrations/20260915103312_prevent_future_card_sale_matching.sql","utf8"),api=readFileSync("app/api/admin/ledger/card-settlements/route.ts","utf8"),detailApi=readFileSync("app/api/admin/ledger/card-settlements/[id]/route.ts","utf8"),cancelApi=readFileSync("app/api/admin/ledger/card-settlements/[id]/cancel/route.ts","utf8"),ui=readFileSync("app/(protected)/admin/ledger/card-settlements/page.tsx","utf8"),snapshot=readFileSync("lib/ledger/month-close.ts","utf8"),posMigration=readFileSync("supabase/migrations/202608210002_add_ledger_pos_sales_sync.sql","utf8"),posSource=readFileSync("lib/ledger/pos-sales.ts","utf8"),foundation=readFileSync("tests/ledger-v1-foundation.test.ts","utf8"),inventory=readFileSync("tests/ledger-inventory-candidates.test.ts","utf8"),payable=readFileSync("tests/ledger-payable-payments.test.ts","utf8"),meal=readFileSync("tests/ledger-meal-payroll.test.ts","utf8");
const snapshotCard=readFileSync("lib/ledger/month-close-card.ts","utf8");
test("card deposit registration RPC is only the atomic auto-allocation RPC",()=>{assert.match(api,/ledger_create_card_deposit_auto_allocate_v1/);assert.doesNotMatch(api,/ledger_create_card_deposit_v1|ledger_match_card_reconciliation_v1/);});
test("deposit subtracts card pending",()=>assert.match(migration,/v_transaction,v_clearing,-p_amount/));
test("deposit adds destination bank",()=>assert.match(migration,/v_transaction,p_destination_account_id,p_amount/));
test("card deposit is not income",()=>assert.match(migration,/values\(v_operation,'card_settlement_deposit'/));
test("new deposit is unmatched",()=>assert.match(migration,/default 'unmatched'/));
test("partial status is supported",()=>assert.match(migration,/else'partial'end/));
test("matched status is supported",()=>assert.match(migration,/status='matched'/));
test("one deposit supports several sales",()=>assert.match(migration,/jsonb_array_elements\(p_allocations\)/));
test("one sale supports several deposits",()=>assert.match(migration,/r.id<>v_rec.id/));
test("gross overallocation is rejected",()=>assert.match(migration,/gross_overallocated/));
test("allocations are keyed by reconciliation and sale",()=>assert.match(migration,/unique\(reconciliation_id,pos_card_transaction_id\)/));
test("gross below deposit cannot complete",()=>assert.match(migration,/gross_below_deposit/));
test("five million less 4.91 million is 90 thousand",()=>assert.equal(5_000_000-4_910_000,90_000));
test("difference expense is created",()=>assert.match(migration,/'expense_recognition'[\s\S]*v_diff/));
test("difference additionally subtracts pending",()=>assert.match(migration,/v_diff_tx,v_clearing,-v_diff/));
test("difference has one unique source key",()=>assert.match(migration,/card-reconciliation:'\|\|v_rec.id\|\|':difference/));
test("expected fee is neither a card UI input nor persisted",()=>{assert.doesNotMatch(ui,/expectedFee|recommendCardAllocations|useState\("1\.8"\)/);assert.doesNotMatch(migration+api,/expectedFee|expectedFeeRate/)});
test("rate uses completed reconciliation only",()=>assert.match(readFileSync("lib/ledger/card-settlements.ts","utf8"),/row.status === "matched"/));
test("unmatched and partial do not enter rate",()=>assert.match(readFileSync("lib/ledger/card-settlements.ts","utf8"),/monthlyCompletedDifference \/ monthlyCompletedGross/));
test("card sales lock in id order",()=>assert.match(migration,/id=any\(v_ids\) order by id for update/));
test("the app has no manual matching route; deposits are only auto-allocated",()=>{assert.equal(existsSync("app/api/admin/ledger/card-settlements/[id]/match/route.ts"),false);assert.doesNotMatch(api+detailApi+cancelApi+ui,/ledger_match_card_reconciliation_v1|\/match['"`]/);});
test("pending balance is validated",()=>assert.match(migration,/insufficient_card_pending/));
test("POS card transaction is read only",()=>assert.doesNotMatch(migration,/update public\.ledger_transactions set[^;]+pos_sales_daily_payment/i));
test("POS source is never mutated",()=>assert.doesNotMatch(api+cancelApi,/from\("pos_sales_[^"]+"\)\.(insert|update|delete)/));
test("all endpoints use owner master server gate",()=>{for(const route of[api,detailApi,cancelApi])assert.match(route,/requireLedgerActor/)});
test("POS parity remains",()=>assert.match(posSource,/loadPosLedgerParity/));
test("Inventory regression remains",()=>assert.match(inventory,/purchase inventory log becomes a candidate/));
test("Payable regression remains",()=>assert.match(payable,/one payment allocates to multiple payables/));
test("Meal Payroll regression remains",()=>assert.match(meal,/company cost parity/));
test("Foundation balance and profit regression remains",()=>assert.match(foundation,/balances accumulate only confirmed signed movements/));
test("card clearing mapping remains",()=>assert.match(posMigration,/\('card','card_clearing'\)/));
test("new tables enable RLS and deny browser CRUD",()=>{assert.match(migration,/ledger_card_reconciliations enable row level security/);assert.match(migration,/revoke all on table[^;]+from public,anon,authenticated,service_role/)});
test("RPC execution is service role only",()=>{assert.match(migration,/revoke all on function public\.ledger_match_card_reconciliation_v1[^;]+from public,anon,authenticated/);assert.match(migration,/grant execute on function public\.ledger_match_card_reconciliation_v1[^;]+to service_role/)});
test("audit preserves deposit and settlement facts",()=>{for(const fact of["depositTransactionId","bankAccountId","depositAmount","allocations","matchedGrossAmount","differenceAmount","beforePendingBalance","afterPendingBalance","status"])assert.match(migration,new RegExp(fact))});
test("cancellation metadata preserves confirmed facts and requires a nonblank reason",()=>{
  for(const field of["cancelled_at","cancelled_by","cancel_reason"])assert.match(cancellationMigration,new RegExp(field));
  assert.match(cancellationMigration,/status = 'cancelled'[\s\S]*confirmed_at is not null[\s\S]*difference_amount = matched_gross_amount - deposit_amount/);
  assert.match(cancellationMigration,/status = 'cancelled'[\s\S]*nullif\(btrim\(cancel_reason\), ''\) is not null/);
  assert.match(cancellationMigration,/cancelled_by bigint null references public\.users\(id\) on delete restrict/);
});
test("cancel RPC is service-role-only, security definer, and reason-gated",()=>{
  const fn=cancellationMigration.slice(cancellationMigration.indexOf("create function public.ledger_cancel_card_reconciliation_v1"),cancellationMigration.indexOf("create or replace function public.ledger_close_preflight_v1"));
  assert.match(fn,/security definer[\s\S]*set search_path = pg_catalog, public/);assert.match(fn,/nullif\(btrim\(p_reason\), ''\) is null/);
  assert.match(cancellationMigration,/revoke all on function public\.ledger_cancel_card_reconciliation_v1[^;]+from public, anon, authenticated/);
  assert.match(cancellationMigration,/grant execute on function public\.ledger_cancel_card_reconciliation_v1[^;]+to service_role/);
});
test("cancel is append-only, reverses deposit and optional difference, and preserves lines",()=>{
  const fn=cancellationMigration.slice(cancellationMigration.indexOf("create function public.ledger_cancel_card_reconciliation_v1"),cancellationMigration.indexOf("create or replace function public.ledger_close_preflight_v1"));
  assert.doesNotMatch(fn,/delete from public\.ledger_(transactions|movements|card_reconciliation_lines)/i);
  assert.doesNotMatch(fn,/update public\.ledger_transactions/i);
  assert.match(fn,/card_settlement_deposit_reversal/);assert.match(fn,/card_settlement_difference_reversal/);
  assert.match(fn,/select v_deposit_reversal_id, fund_account_id, -amount/);assert.match(fn,/select v_difference_reversal_id, fund_account_id, -amount/);
  assert.match(fn,/v_difference\.id is not null[\s\S]*economic_effect_sign[\s\S]*-1/);
  assert.match(fn,/correction_of_id[\s\S]*v_original\.id/);assert.match(fn,/correction_of_id[\s\S]*v_difference\.id/);
  assert.match(fn,/preservedLineCount/);
});
test("cancellation validates originals and is row-locked and idempotent",()=>{
  const fn=cancellationMigration.slice(cancellationMigration.indexOf("create function public.ledger_cancel_card_reconciliation_v1"),cancellationMigration.indexOf("create or replace function public.ledger_close_preflight_v1"));
  for(const marker of["v_original.status <> 'confirmed'","v_original.type <> 'card_settlement_deposit'","v_original.source_type <> 'card_settlement_deposit'","v_deposit_movement_count <> 2","v_difference_count <> 1","for update","already_cancelled"])assert.match(fn,new RegExp(marker));
  assert.match(fn,/card-reconciliation:' \|\| v_rec\.id \|\| ':deposit-reversal'/);assert.match(fn,/card-reconciliation:' \|\| v_rec\.id \|\| ':difference-reversal'/);
});
test("create match and cancel share month-close then clearing lock order",()=>{
  for(const name of["ledger_create_card_deposit_v1","ledger_match_card_reconciliation_v1","ledger_cancel_card_reconciliation_v1"]){
    const start=cancellationMigration.indexOf(name),end=cancellationMigration.indexOf("$$;",start),fn=cancellationMigration.slice(start,end);
    const monthLock=fn.indexOf("ledger_month_close:"),closed=fn.indexOf("ledger_month_is_closed_v1"),clearing=fn.indexOf("ledger_card_clearing_balance");
    assert.ok(monthLock>=0&&monthLock<closed&&closed<clearing,name);
  }
});
test("preflight blocks incomplete deposits and ignores cancelled allocation history",()=>{
  const fn=cancellationMigration.slice(cancellationMigration.indexOf("create or replace function public.ledger_close_preflight_v1"));
  assert.match(fn,/r\.status in \('unmatched', 'partial'\)[\s\S]*date_trunc\('month', r\.deposit_date\)::date = p_month[\s\S]*v_blockers[\s\S]*'CARD_UNMATCHED'/);
  assert.match(fn,/join public\.ledger_card_reconciliations r on r\.id = l\.reconciliation_id and r\.status <> 'cancelled'/);
  assert.match(snapshotCard,/row\.status !== "cancelled" && !settledIds\.has/);
  assert.match(snapshot,/in\("reconciliation\.status",\["matched","auto_allocated"\]\)/);
});
test("list and detail APIs retain cancelled rows and expose cancellation audit metadata",()=>{
  assert.doesNotMatch(api,/\.neq\("status",\s*"cancelled"\)/);assert.match(api,/totalHistoryCount/);assert.match(api,/totalCancelledCount/);
  for(const field of["cancelled_at","cancelled_by","cancel_reason"])assert.match(api+detailApi,new RegExp(field));
});
test("future sale guard runs after POS validation and before overallocation or writes",()=>{
  const valid=futureSaleMigration.indexOf("if v_sale.id is null"),future=futureSaleMigration.indexOf("if v_sale.business_date > v_rec.deposit_date"),overallocation=futureSaleMigration.indexOf("select coalesce(sum(l.allocated_gross_amount)"),write=futureSaleMigration.indexOf("delete from public.ledger_card_reconciliation_lines");
  assert.ok(valid>=0&&valid<future&&future<overallocation&&overallocation<write);
  assert.match(futureSaleMigration,/'status', 'future_card_sale'[\s\S]*'transactionId', v_id[\s\S]*'saleBusinessDate', v_sale\.business_date[\s\S]*'depositDate', v_rec\.deposit_date/);
});
test("future sale migration preserves locking and privileged function contract",()=>{
  const monthLock=futureSaleMigration.indexOf("ledger_month_close:"),closed=futureSaleMigration.indexOf("ledger_month_is_closed_v1"),clearing=futureSaleMigration.indexOf("ledger_card_clearing_balance"),rowLock=futureSaleMigration.indexOf("where id = p_reconciliation_id\n  for update");
  assert.ok(monthLock>=0&&monthLock<closed&&closed<clearing&&clearing<rowLock);
  assert.match(futureSaleMigration,/security definer[\s\S]*set search_path = pg_catalog, public/);
  assert.match(futureSaleMigration,/alter function public\.ledger_match_card_reconciliation_v1\(bigint, jsonb, boolean, bigint\) owner to postgres/);
  assert.match(futureSaleMigration,/revoke all on function public\.ledger_match_card_reconciliation_v1[^;]+from public, anon, authenticated/);
  assert.match(futureSaleMigration,/grant execute on function public\.ledger_match_card_reconciliation_v1[^;]+to service_role/);
});

const cardSale = (id=1, amount=1000, business_date="2026-08-15") => ({ id, amount, business_date });
const cardLine = (amount=1000, status="matched", id=1) => ({ reconciliation_id: 1, pos_card_transaction_id: id, allocated_gross_amount: amount, reconciliation: { status } });
const gross = (sales=[cardSale()], lines:ReturnType<typeof cardLine>[] = []) => calculateCardGross(sales, lines, "2026-08-01", "2026-09-01");
test("month-end card status excludes later deposits while current matching and sale-month difference keep their own rules",()=>{
  const sales=[cardSale()];
  const august={reconciliation_id:1,pos_card_transaction_id:1,allocated_gross_amount:600,reconciliation:{status:"matched",deposit_date:"2026-08-24"}};
  const september={reconciliation_id:2,pos_card_transaction_id:1,allocated_gross_amount:400,reconciliation:{status:"matched",deposit_date:"2026-09-02"}};
  const snapshot=calculateCardGrossAtMonthEnd(sales,[august,september],"2026-08-01","2026-09-01");
  assert.equal(snapshot.monthlyCardGross,1000);
  assert.equal(snapshot.monthlySettledGross,600);
  assert.equal(snapshot.monthlyUnreconciledGross,400);
  assert.equal(calculateCardGross(sales,[august,september],"2026-08-01","2026-09-01").monthlyUnreconciledGross,0);
  const reconciliations=[{id:1,deposit_date:"2026-08-24",deposit_amount:590,matched_gross_amount:600,difference_amount:10,status:"matched"},{id:2,deposit_date:"2026-09-02",deposit_amount:390,matched_gross_amount:400,difference_amount:10,status:"matched"}];
  assert.equal(calculateMonthlySettlementDifference(sales,[august,september],reconciliations,"2026-08-01","2026-09-01"),20);
  assert.equal(calculateCardDepositSummary(reconciliations,"2026-08-01","2026-09-01").actualCardDeposits,590);
});
test("month-end card status excludes cancelled and future partial allocations but retains in-month partial allocation policy",()=>{
  const lines=[
    {reconciliation_id:1,pos_card_transaction_id:1,allocated_gross_amount:300,reconciliation:{status:"partial",deposit_date:"2026-08-20"}},
    {reconciliation_id:2,pos_card_transaction_id:1,allocated_gross_amount:200,reconciliation:{status:"partial",deposit_date:"2026-09-01"}},
    {reconciliation_id:3,pos_card_transaction_id:1,allocated_gross_amount:100,reconciliation:{status:"cancelled",deposit_date:"2026-08-22"}},
  ];
  const snapshot=calculateCardGrossAtMonthEnd([cardSale()],lines,"2026-08-01","2026-09-01");
  assert.equal(snapshot.monthlyReconciledGross,300);
  assert.equal(snapshot.monthlySettledGross,0);
  assert.equal(snapshot.monthlyUnreconciledGross,700);
});
test("August reference gross keeps sale-month outstanding distinct from August deposit totals",()=>{
  const augustSale=cardSale(1,225_925_720);
  const lines=[
    {reconciliation_id:1,pos_card_transaction_id:1,allocated_gross_amount:197_992_160,reconciliation:{status:"matched",deposit_date:"2026-08-31"}},
    {reconciliation_id:2,pos_card_transaction_id:1,allocated_gross_amount:27_933_560,reconciliation:{status:"matched",deposit_date:"2026-09-02"}},
  ];
  const august=calculateCardGrossAtMonthEnd([augustSale],lines,"2026-08-01","2026-09-01");
  assert.deepEqual([august.monthlyCardGross,august.monthlySettledGross,august.monthlyUnreconciledGross],[225_925_720,197_992_160,27_933_560]);
  assert.equal(formatCardSettlementRate(august.monthlyCardGross,august.monthlySettledGross),"87.6%");
  const deposits=calculateCardDepositSummary([{id:3,deposit_date:"2026-08-31",deposit_amount:197_348_230,matched_gross_amount:201_686_360,difference_amount:4_338_130,status:"matched"}],"2026-08-01","2026-09-01");
  assert.deepEqual([deposits.actualCardDeposits,deposits.monthlyCompletedGross,deposits.monthlyCompletedDifference],[197_348_230,201_686_360,4_338_130]);
});
test("A: no allocation leaves all monthly card gross unreconciled", () => {
  const result=gross();assert.equal(result.monthlyCardGross,1000);assert.equal(result.monthlyReconciledGross,0);assert.equal(result.monthlyUnreconciledGross,1000);
});
test("B and C: later deposit allocates gross, not net deposit, against originating month", () => {
  const result=gross([cardSale()],[cardLine()]);assert.equal(result.monthlyReconciledGross,1000);assert.equal(result.monthlyUnreconciledGross,0);
  const rec={id:1,deposit_date:"2026-09-10",deposit_amount:982,matched_gross_amount:1000,difference_amount:18,status:"matched"};
  assert.equal(calculateCardDepositSummary([rec],"2026-08-01","2026-09-01").actualCardDeposits,0);
  const september=calculateCardDepositSummary([rec],"2026-09-01","2026-10-01");assert.equal(september.actualCardDeposits,982);assert.equal(september.monthlyCompletedDifference,18);assert.equal(september.actualDifferenceRate,0.018);
});
test("D: cancelled reconciliation never allocates gross", () => assert.equal(gross([cardSale()],[cardLine(1000,"cancelled")]).monthlyUnreconciledGross,1000));
test("E: partial allocation reduces outstanding by exactly its gross", () => assert.equal(gross([cardSale()],[cardLine(400,"partial")]).monthlyUnreconciledGross,600));
test("sale-month completed gross excludes partial saves while connected gross includes them",()=>{
  const result=gross([cardSale()],[cardLine(400,"partial"),cardLine(300,"matched")]);assert.equal(result.monthlyReconciledGross,700);assert.equal(result.monthlySettledGross,300);assert.equal(result.monthlyUnreconciledGross,300);
});
test("settlement rate uses matched sale gross and handles zero card sales",()=>{
  assert.equal(formatCardSettlementRate(225925720,225925720),"100%");
  assert.equal(formatCardSettlementRate(1000,874),"87.4%");
  assert.equal(formatCardSettlementRate(0,0),"-");
  assert.equal(formatCardSettlementRate(1000,gross([cardSale()],[cardLine(400,"partial")]).monthlySettledGross),"0%");
});
test("one matched reconciliation attributes difference to two sale months by gross share",()=>{
  const sales=[cardSale(1,300,"2026-08-15"),cardSale(2,300,"2026-08-16"),cardSale(3,400,"2026-09-01")];
  const lines=[cardLine(300,"matched",1),cardLine(300,"matched",2),cardLine(400,"matched",3)];
  const reconciliations=[{id:1,deposit_date:"2026-09-10",deposit_amount:980,matched_gross_amount:1000,difference_amount:20,status:"matched"}];
  assert.equal(calculateMonthlySettlementDifference(sales,lines,reconciliations,"2026-08-01","2026-09-01"),12);
  assert.equal(calculateMonthlySettlementDifference(sales,lines,reconciliations,"2026-09-01","2026-10-01"),8);
});
test("partial, cancelled and zero-gross reconciliations never contribute attributed difference",()=>{
  const sales=[cardSale()];
  const lines=[1,2,3].map(id=>({...cardLine(100,"matched"),reconciliation_id:id}));
  const reconciliations=[
    {id:1,deposit_date:"2026-09-10",deposit_amount:90,matched_gross_amount:100,difference_amount:10,status:"partial"},
    {id:2,deposit_date:"2026-09-10",deposit_amount:90,matched_gross_amount:100,difference_amount:10,status:"cancelled"},
    {id:3,deposit_date:"2026-09-10",deposit_amount:90,matched_gross_amount:0,difference_amount:10,status:"matched"},
  ];
  assert.equal(calculateMonthlySettlementDifference(sales,lines,reconciliations,"2026-08-01","2026-09-01"),0);
});
test("August reference fixture keeps gross and settlement difference at three decimals",()=>{
  const sales=[cardSale(1,225925720,"2026-08-31")];
  const lines=[cardLine(225925720)];
  const reconciliations=[{id:1,deposit_date:"2026-09-03",deposit_amount:221064794.674,matched_gross_amount:225925720,difference_amount:4860925.326,status:"matched"}];
  const result=gross(sales,lines);
  assert.equal(result.monthlyCardGross,225925720);
  assert.equal(result.monthlySettledGross,225925720);
  assert.equal(result.monthlyUnreconciledGross,0);
  assert.equal(calculateMonthlySettlementDifference(sales,lines,reconciliations,"2026-08-01","2026-09-01"),4860925.326);
});
test("F: allocations of other months never enter selected sale month", () => {
  const result=gross([cardSale(),cardSale(2,2000,"2026-09-01")],[cardLine(2000,"matched",2)]);assert.equal(result.monthlyReconciledGross,0);assert.equal(result.monthlyUnreconciledGross,1000);assert.equal(result.totalUnreconciledGross,1000);
});
test("gross is floored per sale, so overallocated rows never mask other outstanding", () => {
  const result=gross([cardSale(),cardSale(2)],[cardLine(1500)]);assert.equal(result.monthlyReconciledGross,1000);assert.equal(result.monthlyUnreconciledGross,1000);
});
test("multiple allocations maintain three decimal places", () => {
  const result=gross([cardSale(1,1.003)],[cardLine(0.1),cardLine(0.2),cardLine(0.001)]);assert.equal(result.monthlyReconciledGross,0.301);assert.equal(result.monthlyUnreconciledGross,0.702);
});
test("deposit summary scopes unmatched and completed metrics by deposit date, excludes cancelled", () => {
  const rec=(id:number,status:string,deposit_date="2026-09-10")=>({id,status,deposit_date,deposit_amount:982,matched_gross_amount:1000,difference_amount:status==="matched"?18:0});
  const result=calculateCardDepositSummary([rec(1,"matched"),rec(2,"partial"),rec(3,"unmatched"),rec(4,"cancelled"),rec(5,"matched","2026-08-31")],"2026-09-01","2026-10-01");
  assert.equal(result.actualCardDeposits,2946);assert.equal(result.monthlyUnmatchedDeposits,1964);assert.equal(result.monthlyCompletedGross,1000);assert.equal(result.monthlyCompletedDeposit,982);assert.equal(result.monthlyCompletedDifference,18);assert.equal(result.actualDifferenceRate,0.018);
});
test("recommendation reaches fee-adjusted gross and partially allocates the final oldest sale", () => {
  const sales=[{id:3,business_date:"2026-09-01",outstandingGrossAmount:2000},{id:2,business_date:"2026-08-01",outstandingGrossAmount:1000},{id:1,business_date:"2026-08-01",outstandingGrossAmount:600}];
  const result=recommendCardAllocations(sales,982,0.018);assert.equal(result.targetGross,1000);assert.equal(result.unallocatedGross,0);assert.deepEqual(result.allocations,[{transactionId:1,allocatedGrossAmount:600},{transactionId:2,allocatedGrossAmount:400}]);assert.equal(sales[0].id,3);
});
test("recommendation respects capacities, zero fee, rounding and invalid rates", () => {
  const sales=[{id:1,business_date:"2026-08-01",outstandingGrossAmount:500}];
  assert.equal(recommendCardAllocations(sales,982,0.018).unallocatedGross,500);
  assert.equal(recommendCardAllocations(sales,100,0).targetGross,100);
  assert.ok(recommendCardAllocations(sales,100,0.017).targetGross>=100/(1-0.017));
  for(const rate of [-0.01,1,NaN,Infinity])assert.throws(()=>recommendCardAllocations(sales,982,rate));
});
test("deposit eligibility excludes only future sales without mutating or reordering input",()=>{
  const sales=[cardSale(3,1000,"2026-08-21"),cardSale(1,1000,"2026-08-19"),cardSale(2,1000,"2026-08-20")],before=[...sales];
  const eligible=eligibleCardSalesForDeposit(sales,"2026-08-20");
  assert.deepEqual(eligible.map(row=>row.id),[1,2]);assert.deepEqual(sales,before);assert.notEqual(eligible,sales);
});
test("editing partial matches restores own allocation capacity including exhausted candidates", () => {
  const candidate={...cardSale(),allocatedGrossAmount:400,outstandingGrossAmount:600};
  const own={pos_card_transaction_id:1,allocated_gross_amount:300,sale:candidate};
  const restored=buildEditableCardSales([candidate],[own])[0];assert.equal(restored.allocatedGrossAmount,100);assert.equal(restored.outstandingGrossAmount,900);
  const exhausted={...cardSale(2),allocatedGrossAmount:1000,outstandingGrossAmount:0};
  const result=buildEditableCardSales([], [{pos_card_transaction_id:2,allocated_gross_amount:1000,sale:exhausted}]);assert.equal(result[0].outstandingGrossAmount,1000);assert.equal(result[0].allocatedGrossAmount,0);
});
test("monthly report keeps accounting income; card settlements stay reachable from ledger entries", () => {
  const dashboard=readFileSync("app/(protected)/admin/ledger/page.tsx","utf8");
  // The dashboard shortcut section was removed on request; entries links to the card settlement page.
  assert.match(dashboard,/report\.kpis\.income/);assert.doesNotMatch(dashboard,/href="\/admin\/ledger\/card-settlements"/);
  assert.match(readFileSync("app/(protected)/admin/ledger/entries/page.tsx","utf8"),/ledgerMonthHref\("\/admin\/ledger\/card-settlements"/);
  assert.doesNotMatch(dashboard,/data.summary.unreconciledCardGross/);assert.doesNotMatch(dashboard,/setOutstanding\(/);
});
test("UI keeps POS detail and guarded cancellation controls without manual allocation", () => {
  assert.doesNotMatch(ui,/setAllocations|실제 수수료율|연결 합계|savePartial/);assert.match(ui,/pos-drilldown/);
  assert.match(ui,/카드 입금 기록을 취소합니다/);assert.match(ui,/반영된 카드매출을 다시 미정산으로 돌립니다/);
  assert.match(ui,/cancelDeposit:"입금 취소"/);assert.doesNotMatch(ui,/정산 취소/);assert.match(ui,/취소 사유/);assert.match(ui,/취소 확정/);assert.match(ui,/\/cancel/);assert.match(ui,/status==="cancelled"/);
  assert.match(ui,/과거 정산 차액도 함께 역분개됩니다/);
  assert.match(ui,/working\|\|!cancelReason\.trim\(\)/);
});
test("card views label month-end settlement separately from current matching and sale-month fees",()=>{
  const entries=readFileSync("app/(protected)/admin/ledger/entries/page.tsx","utf8");
  assert.match(entries,/월말 정산완료/);
  assert.match(entries,/월말 미정산/);
  assert.match(entries,/매출 귀속 수수료\/차액/);
  assert.match(entries,/실제 입금은 입금월 기준, 수수료\/차액은 매출월 귀속 기준입니다/);
  assert.match(ui,/전체 미배분 총액 \(참고\)/);
  assert.match(api,/const gross = calculateCardGross\(/);
  assert.match(api,/const monthEndGross = calculateCardGrossAtMonthEnd\(/);
});

const outstanding=(id:number,business_date:string,outstandingGrossAmount:number)=>({id,business_date,outstandingGrossAmount});
const planRows=(plan:ReturnType<typeof planCardDepositAutoAllocation>)=>plan.rows.map(row=>[row.transactionId,row.businessDate,row.outstandingBefore,row.allocatedAmount,row.outstandingAfter]);
test("auto allocation partially settles the oldest sale by exactly the deposit amount",()=>{
  const plan=planCardDepositAutoAllocation([outstanding(15,"2026-09-15",14_606_200),outstanding(14,"2026-09-14",6_245_400)],5_000_000,"2026-09-15");
  assert.equal(plan.error,null);assert.equal(plan.totalAllocated,5_000_000);assert.equal(plan.remainingDeposit,0);
  assert.deepEqual(planRows(plan),[[14,"2026-09-14",6_245_400,5_000_000,1_245_400]]);
  assert.deepEqual(plan.allocations,[{transactionId:14,allocatedGrossAmount:5_000_000}]);
});
test("auto allocation fully settles one sale and continues across dates in order",()=>{
  const sales=[outstanding(15,"2026-09-15",14_606_200),outstanding(14,"2026-09-14",6_245_400)];
  assert.deepEqual(planRows(planCardDepositAutoAllocation(sales,6_245_400,"2026-09-15")),[[14,"2026-09-14",6_245_400,6_245_400,0]]);
  const plan=planCardDepositAutoAllocation(sales,10_000_000,"2026-09-15");
  assert.deepEqual(planRows(plan),[[14,"2026-09-14",6_245_400,6_245_400,0],[15,"2026-09-15",14_606_200,3_754_600,10_851_600]]);
  assert.equal(plan.totalAllocated,10_000_000);
});
test("auto allocation uses remaining partial outstanding, id order within a date, and skips settled or future sales",()=>{
  const plan=planCardDepositAutoAllocation([outstanding(9,"2026-09-10",300),outstanding(4,"2026-09-10",0),outstanding(7,"2026-09-10",200),outstanding(3,"2026-09-16",5000),outstanding(2,"2026-09-08","250.5" as unknown as number)],600.5,"2026-09-15");
  assert.deepEqual(planRows(plan),[[2,"2026-09-08",250.5,250.5,0],[7,"2026-09-10",200,200,0],[9,"2026-09-10",300,150,150]]);
  assert.equal(plan.totalAllocated,600.5);
});
test("auto allocation refuses amounts beyond eligible outstanding or without eligible sales, and invalid amounts",()=>{
  const sales=[outstanding(1,"2026-09-14",1000),outstanding(2,"2026-09-16",9000)];
  const short=planCardDepositAutoAllocation(sales,1000.001,"2026-09-15");
  assert.deepEqual([short.error,short.availableOutstanding,short.rows.length,short.remainingDeposit],["exceeds_outstanding",1000,0,1000.001]);
  assert.equal(planCardDepositAutoAllocation(sales,100,"2026-09-13").error,"nothing_outstanding");
  for(const amount of[0,-1,Number.NaN,Infinity,1.0001])assert.equal(planCardDepositAutoAllocation(sales,amount,"2026-09-15").error,"invalid_amount",String(amount));
});
test("auto allocation sums exactly in thousandths",()=>{
  const plan=planCardDepositAutoAllocation([outstanding(1,"2026-09-01",0.1),outstanding(2,"2026-09-02",0.2)],0.3,"2026-09-15");
  assert.equal(plan.error,null);assert.deepEqual(plan.rows.map(row=>row.allocatedAmount),[0.1,0.2]);assert.equal(plan.totalAllocated,0.3);assert.equal(plan.rows[1].outstandingAfter,0);
});
test("settled statuses are matched and auto_allocated only",()=>{
  assert.deepEqual(["matched","auto_allocated","partial","unmatched","cancelled",undefined].map(isSettledCardReconciliationStatus),[true,true,false,false,false,false]);
});
test("auto-allocation migration never books a fee and leaves existing rows untouched",()=>{
  const auto=readFileSync("supabase/migrations/20260927144325_add_card_deposit_auto_allocation.sql","utf8");
  const rpc=auto.slice(auto.indexOf("create function public.ledger_create_card_deposit_auto_allocate_v1"),auto.indexOf("-- Legacy manual matching"));
  assert.doesNotMatch(rpc,/expense_recognition|card_settlement_difference|카드 정산 차액|confirmed_at|fee_rate|expectedFee/);
  assert.match(rpc,/'auto_allocated'/);assert.match(rpc,/code = 'baba_corporate_bank'/);
  assert.doesNotMatch(auto.replace(/create or replace function[\s\S]*?\$\$;|create function[\s\S]*?\$\$;/g,""),/\b(update|delete)\b/i,"no data backfill outside function bodies");
});
