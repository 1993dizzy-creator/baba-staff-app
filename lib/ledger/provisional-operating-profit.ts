import { cardMoney } from "./card-settlements.ts";
import type { LedgerPayrollCost } from "./payroll-cost";

export type ProvisionalLedgerSummary = {
  income: number;
  expense: number;
  operatingProfit: number;
  otherIncome?: number;
  cardFeePending?: boolean;
  cardAttributionAdjustment?: number | null;
  recognizedPayroll?: number;
};

export type CardSettlementSource = {
  monthlyCardGross?: unknown;
  monthlySettledGross?: unknown;
  monthlySettlementDifference?: unknown;
  actualDifferenceRate?: unknown;
  hasFifo?: boolean;
  feeFinalized?: boolean;
};

export type ProvisionalOperatingProfitInput = {
  isCurrentMonth: boolean;
  summary: ProvisionalLedgerSummary;
  payroll: LedgerPayrollCost | null;
  payrollLoading?: boolean;
  currentCard: CardSettlementSource | null;
  previousCard: CardSettlementSource | null;
};

export const MAX_PLAUSIBLE_CARD_FEE_RATE = 0.1;
const finite = (value: unknown) => typeof value === "number" || (typeof value === "string" && value.trim())
  ? Number.isFinite(Number(value)) ? Number(value) : null
  : null;
const plausibleRate = (rate: number | null) =>
  rate !== null && rate >= 0 && rate <= MAX_PLAUSIBLE_CARD_FEE_RATE ? rate : null;

export function currentCardFeeRate(card: CardSettlementSource) {
  const settled = finite(card.monthlySettledGross);
  const fee = finite(card.monthlySettlementDifference);
  return settled !== null && settled > 0 && fee !== null && !card.hasFifo ? plausibleRate(fee / settled) : null;
}

export function previousCardFeeRate(card: CardSettlementSource) {
  return card.hasFifo ? null : plausibleRate(finite(card.actualDifferenceRate));
}

function cardPart({ isCurrentMonth, currentCard, previousCard, summary }: ProvisionalOperatingProfitInput) {
  const result = { estimatedCardFee: null as number | null, cardFeeRate: null as number | null, cardFeeRateSource: null as "current" | "previous" | "unavailable" | null, unsettledCardGross: 0 };
  if (!isCurrentMonth) return { ...result, cardStatus: summary.cardFeePending ? "past_unconfirmed" as const : "settled" as const };
  const gross = finite(currentCard?.monthlyCardGross);
  const settled = finite(currentCard?.monthlySettledGross);
  if (!currentCard || gross === null || settled === null) return { ...result, cardStatus: "unavailable" as const };
  const unsettledCardGross = cardMoney(Math.max(0, gross - settled));
  if (currentCard.feeFinalized || gross === 0) return { ...result, cardStatus: "settled" as const };
  // FIFO consumes deposit principal. Its remainder and settled gross cannot supply a fee rate.
  if (currentCard.hasFifo) return { ...result, unsettledCardGross, cardStatus: "fifo_unconfirmed" as const };
  if (unsettledCardGross === 0) return { ...result, cardStatus: "settled" as const };
  const currentRate = currentCardFeeRate(currentCard);
  const rate = currentRate ?? (previousCard ? previousCardFeeRate(previousCard) : null);
  if (rate === null) return { ...result, unsettledCardGross, cardFeeRateSource: "unavailable" as const, cardStatus: "rate_unavailable" as const };
  return { ...result, unsettledCardGross, estimatedCardFee: Math.round(unsettledCardGross * rate), cardFeeRate: rate,
    cardFeeRateSource: currentRate === null ? "previous" as const : "current" as const, cardStatus: "estimated" as const };
}

export function buildProvisionalOperatingProfit(input: ProvisionalOperatingProfitInput) {
  const { summary, payroll } = input;
  const card = cardPart(input);
  const recognizedAmount = summary.recognizedPayroll ?? payroll?.recognizedAmount ?? null;
  const recognitionChanged = payroll?.recognizedAmount != null && recognizedAmount !== payroll.recognizedAmount;
  const adjustment = recognitionChanged && payroll.amount !== null && recognizedAmount !== null && payroll.adjustment !== null
    ? cardMoney(Math.max(0, payroll.amount - recognizedAmount))
    : payroll?.adjustment ?? null;
  const status = input.payrollLoading ? "loading" : recognitionChanged ? "review_required" : payroll?.status ?? "unavailable";
  const cardAttributionAdjustment = summary.cardAttributionAdjustment === undefined ? 0 : summary.cardAttributionAdjustment;
  const recognizedExpense = cardAttributionAdjustment === null ? null : cardMoney(summary.expense + cardAttributionAdjustment);
  const ledgerProfit = recognizedExpense === null ? null : cardMoney(summary.income - recognizedExpense);
  const provisionalExpense = recognizedExpense === null || adjustment === null ? null : cardMoney(recognizedExpense + adjustment + (card.estimatedCardFee ?? 0));
  const warnings = [
    ...(status === "loading" ? ["PAYROLL_LOADING" as const] : status === "unavailable" ? ["PAYROLL_UNAVAILABLE" as const] : []),
    ...(card.cardStatus === "past_unconfirmed" ? ["CARD_FEE_PENDING" as const] : []),
    ...(card.cardStatus === "unavailable" ? ["CARD_SETTLEMENTS_UNAVAILABLE" as const] : []),
    ...(card.cardStatus === "rate_unavailable" ? ["CARD_FEE_RATE_UNAVAILABLE" as const] : []),
  ];
  const needsCheck = provisionalExpense === null || status === "review_required" || card.cardStatus === "unavailable" || card.cardStatus === "rate_unavailable";
  return {
    ...card,
    payroll: { status, amount: payroll?.amount ?? null, recognizedAmount, batchStatus: payroll?.batchStatus, reviewCount: payroll?.reviewCount, reason: payroll?.reason },
    payrollAdjustment: adjustment,
    recognizedRevenue: summary.income,
    otherIncome: summary.otherIncome ?? 0,
    bookedExpense: summary.expense,
    recognizedExpense,
    cardAttributionAdjustment,
    salesLedgerProfit: ledgerProfit === null ? null : cardMoney(ledgerProfit - (summary.otherIncome ?? 0)),
    ledgerProfit,
    provisionalExpense,
    operatingProfit: provisionalExpense === null ? null : cardMoney(summary.income - provisionalExpense),
    needsCheck,
    mode: !needsCheck && (status === "finalized" || status === "not_tracked") && card.cardStatus === "settled" ? "final" as const : "provisional" as const,
    warnings,
  };
}

export type ProvisionalOperatingProfit = ReturnType<typeof buildProvisionalOperatingProfit>;
