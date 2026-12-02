import { roundLedgerMoney } from "./cash-outflow.ts";

export type RevenueReclassProjection = {
  id: number | string;
  transactionId: number | string;
  originalType: string;
  businessDate: string;
  recognitionMonth: string;
  originalRecognitionMonth?: string | null;
  sourceRecognitionMonth?: string | null;
  salesAmount: number | string;
  paymentSwitchAmount: number | string;
  remainingAmount: number | string;
  reconciliationDifference?: number | string;
  evidence: unknown;
  linked?: readonly { transactionId: number | string; salesAmount?: number | string }[];
};

export function aggregateEffectiveRevenue(month: string, projections: readonly RevenueReclassProjection[]) {
  let reclassifiedSales = 0;
  let salesReceipts = 0;
  let paymentSwitchReceipts = 0;
  let reclassifiedFundSales = 0;
  let balanceAdjustmentRemainder = 0;
  let otherIncomeReduction = 0;
  let otherCashIncomeReduction = 0;
  const cashIncomeRemainders = new Map<string, number>();
  const reclassifiedFundTransactionIds = new Set<string>();
  for (const row of projections) {
    const sales = Number(row.salesAmount);
    const paymentSwitch = Number(row.paymentSwitchAmount);
    if (row.recognitionMonth.slice(0, 7) === month) reclassifiedSales += sales;
    const isIncome = row.originalType === "income";
    const sourceMonth = row.originalRecognitionMonth !== undefined ? row.originalRecognitionMonth
      : row.sourceRecognitionMonth !== undefined ? row.sourceRecognitionMonth : row.recognitionMonth;
    // The original income row is still in the ledger and only its sales share moves.
    if (isIncome && sourceMonth?.slice(0, 7) === month) {
      otherIncomeReduction += sales;
    }
    if (row.businessDate.slice(0, 7) === month) {
      salesReceipts += sales;
      paymentSwitchReceipts += Math.max(0, paymentSwitch);
      if (isIncome) {
        otherCashIncomeReduction += sales;
        cashIncomeRemainders.set(String(row.transactionId), Number(row.remainingAmount));
      } else if (row.originalType === "balance_adjustment") {
        // Reconcile the original signed movements as a group. Linked sales are already in salesAmount.
        reclassifiedFundSales += sales;
        reclassifiedFundTransactionIds.add(String(row.transactionId));
        for (const leg of row.linked ?? []) reclassifiedFundTransactionIds.add(String(leg.transactionId));
        balanceAdjustmentRemainder += Number(row.reconciliationDifference ?? row.remainingAmount);
      }
    }
  }
  return {
    reclassifiedSales: roundLedgerMoney(reclassifiedSales),
    salesReceipts: roundLedgerMoney(salesReceipts),
    paymentSwitchReceipts: roundLedgerMoney(paymentSwitchReceipts),
    reclassifiedFundSales: roundLedgerMoney(reclassifiedFundSales),
    balanceAdjustmentRemainder: roundLedgerMoney(balanceAdjustmentRemainder),
    otherIncomeReduction: roundLedgerMoney(otherIncomeReduction),
    otherCashIncomeReduction: roundLedgerMoney(otherCashIncomeReduction),
    cashIncomeRemainders,
    reclassifiedFundTransactionIds,
  };
}

export function calculateEffectiveReceipts(baseSalesReceipts: number, baseCashIncome: number, effective: ReturnType<typeof aggregateEffectiveRevenue>) {
  const salesReceipts = roundLedgerMoney(baseSalesReceipts + effective.salesReceipts);
  const otherCashIncome = roundLedgerMoney(baseCashIncome - effective.otherCashIncomeReduction);
  return { salesReceipts, otherCashIncome, netReceipts: roundLedgerMoney(salesReceipts + otherCashIncome) };
}
