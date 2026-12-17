import "server-only";

import { createHash } from "node:crypto";
import { getBusinessMonthEndBoundary } from "@/lib/common/business-time";
import { calculateMonthCloseCardSnapshot, type MonthCloseCardLine } from "@/lib/ledger/month-close-card";
import { type CardDifferenceLine } from "@/lib/ledger/card-difference-attribution";
import { calculateMonthCloseOperatingSummary } from "@/lib/ledger/month-close-operating";
import { fundMovementInScope } from "@/lib/ledger/fund-account-view";
import { isMissingCardSalesView, loadCardRows } from "@/lib/ledger/card-settlement-data";
import { cardFeeRowsAsAllocationLines, cardMoney, type CardFeeAllocationRow } from "@/lib/ledger/card-settlements";
import { supabaseServer } from "@/lib/supabase/server";
import { calculatePayableBalances, type PayableBalanceSource, type DatedPayableAllocation } from "@/lib/ledger/payables";
import { loadPayableBalanceAnchors } from "@/lib/ledger/payable-balance-anchor-data";
import { aggregateEffectiveRevenue, calculateEffectiveReceipts, type RevenueReclassProjection } from "./effective-revenue";
import { computeReceivedIncome } from "./summary";
import { calculateMonthCloseRevenue } from "./month-close-revenue";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
export const validCloseMonth = (value: unknown): value is string => typeof value === "string" && MONTH.test(value);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

export function snapshotHash(snapshot: unknown) {
  return createHash("sha256").update(canonical(snapshot)).digest("hex");
}

type Tx = { id:number; type:string; business_date:string; recognition_month:string|null; amount:number|string; economic_effect_sign:number; source_type:string; source_key:string|null; category:{name:string}|null; movements:Array<{fund_account_id:number;amount:number|string}> };

async function loadSnapshotRows<T>(query: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
  return { data: await loadCardRows(query), error: null };
}

export async function buildMonthCloseSnapshot(month: string, projections: readonly RevenueReclassProjection[] | null = null, onRecognizedPayroll?: (amount: number) => void) {
  const monthStart = `${month}-01`, { businessDateExclusive: endExclusive, cutoffAt: endAt } = getBusinessMonthEndBoundary(month);
  const [transactionsResult, accountsResult, payableResult, allocationResult, cardResult, cardLineResult, cardFeeLineResult, reserveResult, reserveEntryResult, payrollResult, recurringResult, candidateResult,ownerCapacityResult,ownerInvestmentResult,ownerAllocationResult,anchorResult] = await Promise.all([
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_transactions").select("id,type,business_date,recognition_month,amount,economic_effect_sign,source_type,source_key,category:ledger_categories(name),movements:ledger_movements(fund_account_id,amount)").eq("status","confirmed").or(`recognition_month.eq.${monthStart},business_date.lt.${endExclusive}`).order("id").range(from,to)),
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_fund_accounts").select("id,code,type,display_name,is_active").order("sort_order").order("id").range(from,to)),
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_payables").select("id,party_id,original_amount,status,expense:ledger_transactions!inner(id,type,source_type,source_key,business_date,status,source_snapshot),party:ledger_parties(name)").neq("status","cancelled").eq("expense.status","confirmed").lt("expense.business_date",endExclusive).order("id").range(from,to)),
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_payable_allocations").select("id,payable_id,allocated_amount,created_at,payment:ledger_transactions!inner(business_date,status,source_snapshot)").eq("payment.status","confirmed").lt("payment.business_date",endExclusive).order("id").range(from,to)),
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_card_reconciliations").select("id,status,deposit_date,deposit_amount,matched_gross_amount,difference_amount").lt("deposit_date",endExclusive).order("id").range(from,to)),
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_card_reconciliation_lines").select("id,reconciliation_id,pos_card_transaction_id,allocated_gross_amount,reconciliation:ledger_card_reconciliations!inner(deposit_date,status)").in("reconciliation.status",["matched","auto_allocated"]).lt("reconciliation.deposit_date",endExclusive).order("id").range(from,to)),
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_card_reconciliation_lines").select("id,reconciliation_id,allocated_gross_amount,sale:ledger_transactions!inner(business_date),reconciliation:ledger_card_reconciliations!inner(status,matched_gross_amount,difference_amount)").eq("reconciliation.status","matched").order("id").range(from,to)),
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_reserve_plans").select("id,name,target_amount,target_date,is_active,fund_account_id,linked_recurring_plan:ledger_recurring_expense_plans(source_key_prefix)").eq("is_active",true).order("id").range(from,to)),
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_reserve_entries").select("id,reserve_plan_id,entry_type,amount,occurred_at").lt("occurred_at",endAt).order("id").range(from,to)),
    supabaseServer.from("payroll_payment_batches").select("id,payroll_month,status,actual_company_cost_total").eq("payroll_month",monthStart).maybeSingle(),
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_recurring_expense_plans").select("id,name,amount,effective_from,effective_to").eq("is_active",true).lte("effective_from",monthStart).or(`effective_to.is.null,effective_to.gte.${monthStart}`).order("id").range(from,to)),
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_candidates").select("id,candidate_type,status").eq("proposed_recognition_month",monthStart).order("id").range(from,to)),
    supabaseServer.rpc("ledger_owner_financial_capacity_v1",{p_through_month:monthStart}),
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_owner_investments").select("id,participant_id,signed_amount").order("id").range(from,to)),
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_owner_settlement_allocations").select("id,participant_id,recovery_amount,recovery_paid_amount,assigned_amount,paid_amount").order("id").range(from,to)),
    loadPayableBalanceAnchors(),
  ]);
  const errors=[transactionsResult,accountsResult,payableResult,allocationResult,cardResult,cardLineResult,cardFeeLineResult,reserveResult,reserveEntryResult,payrollResult,recurringResult,candidateResult,ownerCapacityResult,ownerInvestmentResult,ownerAllocationResult].map(result=>result.error).filter(Boolean);
  if(errors.length) throw errors[0];
  if(anchorResult.error)throw new Error("PAYABLE_BALANCE_ANCHOR_LOAD_FAILED");
  // Legacy fees retain their month-end date; automatic fees consume clearing on
  // the actual finalization day, preserving the previous close's asset balances.
  const [monthEndFeeLineResult, feeClosureResult, manualCardSales] = await Promise.all([
    loadSnapshotRows((from,to)=>supabaseServer.from("ledger_card_fee_allocation_lines").select("id,closure_id,pos_card_transaction_id,allocated_fee_amount,closure:ledger_card_fee_closures!inner(status,fee_month,finalization_business_date)").neq("closure.status","cancelled").lt("closure.fee_month",endExclusive).order("id").range(from,to)),
    supabaseServer.from("ledger_card_fee_closures").select("id,fee_month,fee_amount,status,confirmed_at,confirmed_by,expense_transaction_id,finalization_business_date").eq("fee_month",monthStart).eq("status","confirmed").maybeSingle(),
    loadCardRows((from,to)=>supabaseServer.from("ledger_card_sales_v1").select("id,business_date,amount")
      .eq("source_type","manual").lt("business_date",endExclusive).order("id").range(from,to))
      .catch(error => {
        if (isMissingCardSalesView(error)) return [];
        throw error;
      }),
  ]);
  if(monthEndFeeLineResult.error) throw monthEndFeeLineResult.error;
  if(feeClosureResult.error) throw feeClosureResult.error;
  const allCardFeeLines = cardFeeLineResult.data ?? [];
  const txs=(transactionsResult.data??[]) as unknown as Tx[];
  const recognized=txs.filter(tx=>tx.recognition_month===monthStart);
  const cardFeeLines = allCardFeeLines.map((line): CardDifferenceLine => {
    const sale = line.sale as unknown as {business_date:string};
    const reconciliation = line.reconciliation as unknown as {matched_gross_amount:number|string;difference_amount:number|string};
    return {reconciliationId:Number(line.reconciliation_id),businessDate:sale.business_date,allocatedGrossAmount:line.allocated_gross_amount,matchedGrossAmount:reconciliation.matched_gross_amount,differenceAmount:reconciliation.difference_amount};
  });
  const effective = projections === null ? undefined : aggregateEffectiveRevenue(month, projections);
  const { revenue, expense, operatingResult } = effective
    ? calculateMonthCloseOperatingSummary(month, recognized, cardFeeLines, effective)
    : calculateMonthCloseOperatingSummary(month, recognized, cardFeeLines);
  const signed=(tx:Tx)=>Number(tx.amount)*Number(tx.economic_effect_sign??1);
  if (onRecognizedPayroll) onRecognizedPayroll(cardMoney(recognized.filter(tx => tx.type === "expense_recognition" && tx.source_type === "payroll_completed_batch").reduce((sum, tx) => sum + signed(tx), 0)));
  const accountCodes = new Map((accountsResult.data ?? []).map(account => [Number(account.id), account.code]));
  const fundBalances = new Map<number, number>();
  for (const tx of txs) {
    if (tx.business_date >= endExclusive) continue;
    for (const movement of tx.movements ?? []) {
      const accountId = Number(movement.fund_account_id);
      if (!fundMovementInScope(accountCodes.get(accountId), tx.business_date, month)) continue;
      fundBalances.set(accountId, (fundBalances.get(accountId) ?? 0) + Number(movement.amount));
    }
  }
  const accounts=(accountsResult.data??[]).map(account=>({...account,balance:fundBalances.get(Number(account.id))??0}));
  const allocationByPayable=new Map<number,number>();for(const row of allocationResult.data??[])allocationByPayable.set(Number(row.payable_id),(allocationByPayable.get(Number(row.payable_id))??0)+Number(row.allocated_amount));
  const verificationPayables=(payableResult.data??[]).filter(row=>(row.expense as unknown as {source_snapshot?:Record<string,unknown>|null}|null)?.source_snapshot?.paymentVerification==="pending");
  const verificationPayableIds=new Set(verificationPayables.map(row=>Number(row.id)));
  const verificationOutstanding=verificationPayables.map(row=>Math.max(0,Number(row.original_amount)-(allocationByPayable.get(Number(row.id))??0)));
  const payables=(payableResult.data??[]).filter(row=>!verificationPayableIds.has(Number(row.id))).map(row=>({partyId:row.party_id,partyName:(row.party as {name?:string}|null)?.name??"미지정",outstanding:Math.max(0,Number(row.original_amount)-(allocationByPayable.get(Number(row.id))??0))}));
  const payableParties=Object.values(payables.reduce<Record<string,{partyId:number|null;partyName:string;outstanding:number}>>((map,row)=>{const key=String(row.partyId);map[key]??={partyId:row.partyId,partyName:row.partyName,outstanding:0};map[key].outstanding+=row.outstanding;return map},{}));
  const payableBalances=calculatePayableBalances(
    (payableResult.data??[]).filter(row=>!verificationPayableIds.has(Number(row.id))) as unknown as PayableBalanceSource[],
    (allocationResult.data??[]) as unknown as DatedPayableAllocation[],month,anchorResult.data);
  // Share the dashboard/detail balance, preserving historical snapshot shape.
  for(const party of payableParties)party.outstanding=payableBalances.partySummaries?.find(p=>p.partyId===Number(party.partyId))?.closingOutstanding??0;
  const reserveAmounts=new Map<number,number>();for(const entry of reserveEntryResult.data??[]){const sign=entry.entry_type==="allocate"?1:entry.entry_type==="release"||entry.entry_type==="consume"?-1:1;reserveAmounts.set(Number(entry.reserve_plan_id),(reserveAmounts.get(Number(entry.reserve_plan_id))??0)+sign*Number(entry.amount))}
  const reserves=(reserveResult.data??[]).map(plan=>({...plan,currentAmount:reserveAmounts.get(Number(plan.id))??0}));
  const protectedReserve=reserves.reduce((sum,row)=>sum+row.currentAmount,0),liquidFunds=accounts.filter(account=>["cash","bank","personal_custody"].includes(account.type)&&account.code!=="card_clearing").reduce((sum,row)=>sum+row.balance,0);
  const cards=cardResult.data??[],cardLines:MonthCloseCardLine[]=[...(cardLineResult.data??[]) as unknown as MonthCloseCardLine[],...cardFeeRowsAsAllocationLines((monthEndFeeLineResult.data??[]) as unknown as CardFeeAllocationRow[]) as MonthCloseCardLine[]];
  const feeClosure=feeClosureResult.data as {id:number;fee_amount:number|string;confirmed_at:string;confirmed_by:number;expense_transaction_id:number|null;finalization_business_date?:string|null}|null;
  const cardSales = [...txs.filter(tx=>tx.source_type==="pos_sales_daily_payment"&&tx.source_key?.endsWith(":card")&&tx.business_date<endExclusive), ...manualCardSales];
  let revenueReclassification;
  if (effective) {
    const businessRows = txs.filter(tx => tx.business_date >= monthStart && tx.business_date < endExclusive);
    const businessRevenue = calculateMonthCloseRevenue(businessRows);
    const deposits = cards.filter(row => row.status !== "cancelled" && row.deposit_date >= monthStart).reduce((sum, row) => sum + Number(row.deposit_amount), 0);
    const manualCardGross = manualCardSales.filter(sale => sale.business_date >= monthStart)
      .reduce((sum, sale) => sum + Number(sale.amount), 0);
    const baseIncome = businessRows.reduce((sum, tx) => tx.type === "income" ? sum + signed(tx) : sum, 0) - manualCardGross;
    const receipts = calculateEffectiveReceipts(computeReceivedIncome(businessRevenue.total, businessRevenue.card, deposits), baseIncome, effective);
    revenueReclassification = {
      salesAmount: effective.reclassifiedSales,
      paymentSwitchAmount: effective.paymentSwitchReceipts,
      balanceAdjustmentRemainder: effective.balanceAdjustmentRemainder,
      otherIncomeReduction: effective.otherIncomeReduction,
      ...receipts,
    };
  }
  const candidateCounts=(candidateResult.data??[]).reduce<Record<string,number>>((counts,row)=>{const key=`${row.candidate_type}:${row.status}`;counts[key]=(counts[key]??0)+1;return counts},{});
  // finalConfirmedFee = historical matched differences attributed to this sale month + this month's closure.
  const monthEndFee=feeClosure?cardMoney(Number(feeClosure.fee_amount)):0;
  const card={feeStatus:feeClosure?"confirmed":"pending",...calculateMonthCloseCardSnapshot(cards,cardLines,cardSales,endExclusive),
    feeClosure:feeClosure?{id:Number(feeClosure.id),feeAmount:monthEndFee,...(feeClosure.finalization_business_date?{autoConfirmed:true}:{}),confirmedAt:feeClosure.confirmed_at,confirmedBy:Number(feeClosure.confirmed_by),expenseTransactionId:feeClosure.expense_transaction_id===null?null:Number(feeClosure.expense_transaction_id)}:null,
    historicalConfirmedFee:expense.attributedCardDifference,
    finalConfirmedFee:cardMoney(expense.attributedCardDifference+monthEndFee)};
  return {month,revenue,expense,operatingResult,funds:{accounts,liquidFunds,cardClearing:accounts.find(account=>account.code==="card_clearing")?.balance??0},...(revenueReclassification ? {revenueReclassification} : {}),payables:{byParty:payableParties,totalOutstanding:payableBalances.totalOutstanding,...(payableBalances.balanceAnchors?.length?{balanceAnchors:payableBalances.balanceAnchors}:{})},...(verificationPayables.length ? {paymentVerification:{count:verificationOutstanding.filter(amount=>amount>0).length,totalOutstanding:verificationOutstanding.reduce((sum,amount)=>sum+amount,0)}} : {}),card,reserve:{plans:reserves,totalProtectedReserve:protectedReserve,freeCash:liquidFunds-protectedReserve},payroll:payrollResult.data,recurring:(recurringResult.data??[]).map(plan=>({...plan,recognizedAmount:recognized.filter(tx=>tx.source_key===`recurring:${plan.id}:${month}`).reduce((sum,tx)=>sum+signed(tx),0)})),candidate:{counts:candidateCounts},owners:{capacity:ownerCapacityResult.data,investmentBasis:(ownerInvestmentResult.data??[]).reduce((sum,row)=>sum+Number(row.signed_amount),0),recoveryAllocated:(ownerAllocationResult.data??[]).reduce((sum,row)=>sum+Number(row.recovery_amount),0),recoveryPaid:(ownerAllocationResult.data??[]).reduce((sum,row)=>sum+Number(row.assigned_amount)-Number(row.paid_amount),0)}};
}
