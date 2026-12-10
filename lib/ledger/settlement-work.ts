import { sumPayableAmounts } from "./payables.ts";
import { isPeriodPolicy, type SettlementPeriod, type SettlementPolicyValue } from "./settlement-periods.ts";

type SettlementWorkParty = {
  partyId: number;
  partyName: string;
  closingOutstanding: number;
  settlementAsOf?: string;
  settlementMonth?: string;
  settlementPolicy?: SettlementPolicyValue | null;
  settlementPeriods?: readonly SettlementPeriod[] | null;
  balanceAnchors?: readonly unknown[];
};

export type SettlementWorkItem = {
  partyId: number;
  partyName: string;
  periodKey: string;
  referenceDate: string;
};

export function settlementWorkForMonth(parties: readonly SettlementWorkParty[], month: string, businessDate: string) {
  const work: Record<"today" | "passed" | "upcoming", SettlementWorkItem[]> = { today: [], passed: [], upcoming: [] };
  if (month !== businessDate.slice(0, 7)) return work;

  const seen = new Set<number>();
  for (const party of parties) {
    if (seen.has(party.partyId) || party.settlementMonth !== month || party.settlementAsOf !== businessDate ||
        !isPeriodPolicy(party.settlementPolicy) || !party.settlementPeriods?.length ||
        !Array.isArray(party.balanceAnchors) || party.balanceAnchors.length ||
        !Number.isFinite(party.closingOutstanding) || party.closingOutstanding <= 0) continue;
    const periods = [...new Map(party.settlementPeriods.map(period => [period.key, period])).values()];
    // The API has no period attribution for balance anchors. Reconcile ordinary
    // periods to the existing party balance before using them as work items.
    if (periods.some(period => !Number.isFinite(period.remainingAmount) || period.remainingAmount < 0) ||
        sumPayableAmounts(periods.map(period => period.remainingAmount)) !== party.closingOutstanding) continue;
    seen.add(party.partyId);
    for (const period of periods) {
      const { referenceDate } = period;
      if (period.kind !== "period" || period.position === "unknown" || !referenceDate ||
          !period.start || period.start > businessDate || period.remainingAmount <= 0) continue;
      const bucket = referenceDate === businessDate ? "today" : referenceDate < businessDate ? "passed" : "upcoming";
      work[bucket].push({ partyId: party.partyId, partyName: party.partyName, periodKey: period.key, referenceDate });
    }
  }
  for (const group of Object.values(work)) group.sort((a, b) => a.referenceDate.localeCompare(b.referenceDate) || a.partyId - b.partyId);
  return work;
}
