import { allocateCardDifferenceBySaleMonth, type CardDifferenceLine } from "./card-difference-attribution.ts";
import { cardMoney } from "./card-settlements.ts";
import { calculateMonthCloseRevenue } from "./month-close-revenue.ts";
import type { aggregateEffectiveRevenue } from "./effective-revenue.ts";

type RecognizedTransaction = {
  type: string;
  source_type: string;
  source_key: string | null;
  amount: number | string;
  economic_effect_sign: number;
  category: { name: string } | null;
};

export function calculateMonthCloseOperatingSummary(month: string, recognized: RecognizedTransaction[], cardFeeLines: CardDifferenceLine[], effective?: ReturnType<typeof aggregateEffectiveRevenue>) {
  const revenue = calculateMonthCloseRevenue(recognized);
  const reclassifiedSales = effective?.reclassifiedSales ?? 0;
  const totalRevenue = reclassifiedSales ? cardMoney(revenue.total + reclassifiedSales) : revenue.total;
  const expenseRows = recognized.filter(tx => tx.type === "expense" || tx.type === "expense_recognition");
  const signed = (tx: RecognizedTransaction) => Number(tx.amount) * Number(tx.economic_effect_sign ?? 1);
  const byCategory: Record<string, number> = {};
  for (const tx of expenseRows) {
    const name = tx.category?.name ?? "미분류";
    byCategory[name] = (byCategory[name] ?? 0) + signed(tx);
  }
  const attributedCardDifference = allocateCardDifferenceBySaleMonth(cardFeeLines)[month] ?? 0;
  const depositMonthRecognizedDifference = cardMoney(expenseRows.filter(tx => tx.source_type === "card_settlement_difference" || tx.source_type === "card_settlement_difference_reversal").reduce((sum, tx) => sum + signed(tx), 0));
  const cardAttributionAdjustment = cardMoney(attributedCardDifference - depositMonthRecognizedDifference);
  if (cardAttributionAdjustment) byCategory["카드 정산 차액 · 매출월 귀속"] = cardMoney((byCategory["카드 정산 차액 · 매출월 귀속"] ?? 0) + cardAttributionAdjustment);
  const totalExpense = cardMoney(Object.values(byCategory).reduce((sum, value) => sum + value, 0));
  const operatingProfit = cardMoney(totalRevenue - totalExpense);
  const otherIncome = effective && cardMoney(recognized.reduce((sum, tx) => tx.type === "income" ? sum + signed(tx) : sum, 0) - effective.otherIncomeReduction);
  return {
    revenue: effective ? { ...revenue, reclassifiedSales, total: totalRevenue } : revenue,
    expense: { byCategory, total: totalExpense, attributedCardDifference, depositMonthRecognizedDifference, cardAttributionAdjustment },
    operatingResult: { revenue: totalRevenue, expense: totalExpense, operatingProfit,
      ...(otherIncome === undefined ? {} : { otherIncome, incomeInclusiveProfit: cardMoney(operatingProfit + otherIncome) }) },
  };
}

type RevenueSnapshot = {
  revenue?: { total?: number; reclassifiedSales?: number };
  operatingResult?: { otherIncome?: number; incomeInclusiveProfit?: number };
  revenueReclassification?: unknown;
};

export function normalizeLegacyCloseRevenue<T extends RevenueSnapshot>(current: T, stored: RevenueSnapshot): T {
  const normalized = structuredClone(current);
  if (!stored?.revenueReclassification) delete normalized.revenueReclassification;
  if (normalized.revenue && stored?.revenue?.reclassifiedSales === undefined) delete normalized.revenue.reclassifiedSales;
  if (normalized.operatingResult && stored?.operatingResult?.otherIncome === undefined) delete normalized.operatingResult.otherIncome;
  if (normalized.operatingResult && stored?.operatingResult?.incomeInclusiveProfit === undefined) delete normalized.operatingResult.incomeInclusiveProfit;
  return normalized;
}
