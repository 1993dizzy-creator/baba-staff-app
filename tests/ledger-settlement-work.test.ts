import assert from "node:assert/strict";
import test from "node:test";
import { getBusinessDate } from "../lib/common/business-time.ts";
import { calculatePurchaseSettlement, type PayablePayment } from "../lib/ledger/payables.ts";
import { buildSettlementPeriods, type SettlementPolicyValue } from "../lib/ledger/settlement-periods.ts";
import { settlementWorkForMonth } from "../lib/ledger/settlement-work.ts";

const day = "2026-11-15", month = "2026-11";
const monthly: SettlementPolicyValue = {
  paymentMode: "postpaid", settlementMode: "scheduled", settlementRule: "monthly_twice",
  settlementDays: [15, 0], defaultPaymentTermDays: null,
};
const weekly = { ...monthly, settlementRule: "weekly", settlementDays: [2] };
function purchase(id: number, businessDate: string, originalAmount: number, paidAmount = 0, status = "confirmed") {
  const payments = paidAmount ? [{
    payable_id: id, allocated_amount: paidAmount,
    payment: { status, business_date: day, type: "payable_payment" },
  }] : [];
  return { id, businessDate, originalAmount, settlement: calculatePurchaseSettlement(originalAmount, payments) };
}
function party(partyId: number, policy: SettlementPolicyValue, rows: ReturnType<typeof purchase>[], asOf = day) {
  return {
    partyId, partyName: `Fixture ${partyId}`, settlementPolicy: policy, settlementMonth: month, settlementAsOf: asOf,
    closingOutstanding: rows.reduce((sum, row) => sum + row.settlement.remainingAmount, 0),
    settlementPeriods: buildSettlementPeriods(policy, rows, asOf), balanceAnchors: [],
  };
}

test("today, carry-over and upcoming settlement use the existing monthly and weekly term outputs", () => {
  const first = party(7, monthly, [
    purchase(1, "2026-10-26", 100, 20), purchase(2, "2026-11-12", 40),
    purchase(3, "2026-11-13", 40, 40), purchase(4, "2026-11-20", 25),
  ]);
  const next = party(8, weekly, [purchase(5, "2026-11-10", 50)]);
  const work = settlementWorkForMonth([first, next], month, day);
  assert.deepEqual(work.today.map(item => item.periodKey), ["2026-11-01~2026-11-15"]);
  assert.deepEqual(work.passed.map(item => item.periodKey), ["2026-10-16~2026-10-31"]);
  assert.deepEqual(work.upcoming.map(item => item.referenceDate), ["2026-11-17"]);
  assert.deepEqual(settlementWorkForMonth([first], "2026-10", day).today, []);
  assert.deepEqual(settlementWorkForMonth([first], month, "2026-11-16").passed, []);
  const before = getBusinessDate(new Date("2026-11-14T19:59:59Z"));
  const after = getBusinessDate(new Date("2026-11-14T20:00:00Z"));
  assert.equal(before, "2026-11-14");
  assert.equal(after, day);
  assert.equal(settlementWorkForMonth([party(7, monthly, [purchase(1, "2026-11-12", 40)], before)], month, before).upcoming.length, 1);
  assert.equal(settlementWorkForMonth([first], month, after).today.length, 1);
  const monthEnd = party(9, monthly, [purchase(6, "2026-11-23", 55)], "2026-11-30");
  assert.equal(settlementWorkForMonth([monthEnd], month, "2026-11-30").today[0]?.referenceDate, "2026-11-30");
});

test("work holds duplicate targets, anchor attribution, missing terms and unreconciled balances within their evidence limits", () => {
  const ordinary = party(7, monthly, [purchase(1, "2026-11-12", 40)]);
  const period = ordinary.settlementPeriods![0];
  const duplicates = { ...ordinary, settlementPeriods: [period, period] };
  const anchored = { ...ordinary, partyId: 8, balanceAnchors: [{ id: 1 }] };
  const unresolved = { ...ordinary, partyId: 9, closingOutstanding: 50 };
  const missing = { ...ordinary, partyId: 10, settlementPolicy: null };
  const noAnchorEvidence = { ...ordinary, partyId: 11, balanceAnchors: undefined };
  const cancelledPayment = party(12, monthly, [purchase(6, "2026-11-12", 40, 40, "cancelled")]);
  const paid = party(13, monthly, [purchase(7, "2026-11-12", 40, 40)]);
  assert.deepEqual(settlementWorkForMonth([
    ordinary, duplicates, anchored, unresolved, missing, noAnchorEvidence, cancelledPayment, paid,
  ], month, day).today.map(item => item.partyId), [7, 12]);
  assert.equal(settlementWorkForMonth([duplicates], month, day).today.length, 1);
});

test("a confirmed non-cash offset removes the work only when the existing settlement is fully covered", () => {
  const writeoff: PayablePayment = {
    id: 5, type: "expense", source_type: "ledger_correction", economic_effect_sign: -1,
    business_date: day, status: "confirmed", source_key: "payable-small-diff:2026-11:1",
    movements: [{ amount: 0 }],
    source_snapshot: { adjustmentType: "payable_small_difference_writeoff", nonCash: true, cashMovementAmount: 0,
      payableId: 1, originalTransactionId: 2, originalAmount: 800, writeoffAmount: 300 },
    amount: 300,
  };
  const row = purchase(1, "2026-11-12", 800);
  const allocated = [{ payable_id: 1, allocated_amount: 300, payment: writeoff }];
  const partiallyOffset = { ...row, settlement: calculatePurchaseSettlement(800, allocated) };
  const fullyOffset = { ...row, settlement: calculatePurchaseSettlement(800, [
    ...allocated, { allocated_amount: 500, payment: { business_date: day, status: "confirmed", type: "payable_payment" } },
  ]) };
  assert.equal(partiallyOffset.settlement.adjustmentAmount, -300);
  assert.equal(partiallyOffset.settlement.remainingAmount, 500);
  assert.deepEqual(settlementWorkForMonth([
    party(7, monthly, [partiallyOffset]), party(8, monthly, [fullyOffset]),
  ], month, day).today.map(item => item.partyId), [7]);
});
