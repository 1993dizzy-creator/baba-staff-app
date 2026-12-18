/**
 * BABA-LEDGER-BEP-02: management-only estimated BEP (not the precise BEP, not
 * lib/ledger/bep-core.ts, whose recent-3-month variable-cost method is a
 * different policy and stays unconnected).
 *
 * The policy is a versioned constant adopted by the Owner on 2026-12-18 from the
 * 2026-08..2026-11 ledger. It is display-only: it never feeds profit, cash,
 * payroll, card settlement or month-close calculations. A new adoption (for
 * example after the 2027 VAT change review) is a new version, never an automatic
 * change.
 */
export const ESTIMATED_BEP_POLICY = {
  version: 1,
  adoptedOn: "2026-12-18",
  periodFrom: "2026-08",
  periodTo: "2026-11",
  vatIncluded: true,
  /** Management target, VAT included. */
  dailyTarget: 20_000_000,
  /** 30-day standardized management target; never rescaled to 28/29/31 days. */
  standardDays: 30,
  monthlyTarget: 600_000_000,
  /** Values of the estimate formula, shown as the basis of the rounded target. */
  formulaMonthlyBep: 590_155_012,
  formulaDailyBep: 19_671_834,
  /** Monthly BEP on VAT-excluded sales; formulaMonthlyBep = this x vatGrossUpFactor. */
  vatExclusiveMonthlyBep: 541_183_943,
  /** 2026-08..11 effective mixed-VAT estimate (VAT excluded -> included). Not a statutory single rate. */
  vatGrossUpFactor: 1.0904887694,
  /** Contribution margin on VAT-excluded sales. */
  contributionMarginRate: 0.5961,
  /** Monthly fixed, semi-fixed and irregular cost budget (rent 50M included as a cost; 60M reserve separate). */
  fixedCostBudget: 322_609_238,
} as const;

export const ESTIMATED_BEP_POS_SOURCE = "pos_sales_daily_payment";

export type AverageDailySales = {
  /** Only business days that have a registered POS daily ledger posting. */
  basis: "pos_daily_registered";
  /** POS daily sales of the registered days (VAT included). */
  sales: number;
  registeredDays: number;
  /** Calendar business days of the month that ended before the current business date. */
  completedDays: number;
  /** completedDays - registeredDays: not closed, zero-sales or missing; never imputed. */
  unregisteredDays: number;
  /** Exclusive bound of the counted business dates. */
  throughDate: string | null;
  average: number | null;
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function daysBetween(from: string, toExclusive: string) {
  return Math.max(0, Math.round((Date.parse(`${toExclusive}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000));
}

/**
 * Average daily sales from rows the dashboard already loads. Only POS daily
 * postings count: they exist per business day (03:00 ICT boundary) after the day
 * is closed, so today's partial day never enters either the sales or the day
 * count. A closed zero-sales day writes no posting and is indistinguishable from
 * a missing one, so it is reported as unregistered instead of being counted.
 * Manual, reclassified and correction sales are excluded (their business-day
 * attribution is not proven), which keeps numerator and denominator on the same
 * days.
 */
export function buildAverageDailySales(input: {
  month: string;
  currentBusinessDate: string;
  rows: ReadonlyArray<{ type?: string | null; source_type?: string | null; business_date?: string | null; amount: number | string; economic_effect_sign?: number | string | null }>;
}): AverageDailySales {
  const monthStart = `${input.month}-01`;
  const nextMonthDate = new Date(`${monthStart}T00:00:00Z`);
  nextMonthDate.setUTCMonth(nextMonthDate.getUTCMonth() + 1);
  const nextMonth = nextMonthDate.toISOString().slice(0, 10);
  const current = DATE.test(input.currentBusinessDate) ? input.currentBusinessDate : monthStart;
  const throughDate = current < nextMonth ? current : nextMonth;
  const completedDays = throughDate <= monthStart ? 0 : daysBetween(monthStart, throughDate);
  const byDay = new Map<string, number>();
  for (const row of input.rows) {
    const date = row.business_date ?? "";
    if (row.type !== "sales" || row.source_type !== ESTIMATED_BEP_POS_SOURCE || !DATE.test(date)
      || date < monthStart || date >= throughDate) continue;
    const amount = Number(row.amount) * Number(row.economic_effect_sign ?? 1);
    if (!Number.isFinite(amount)) continue;
    byDay.set(date, (byDay.get(date) ?? 0) + amount);
  }
  const sales = [...byDay.values()].reduce((sum, amount) => sum + amount, 0);
  const registeredDays = byDay.size;
  return {
    basis: "pos_daily_registered",
    sales,
    registeredDays,
    completedDays,
    unregisteredDays: Math.max(0, completedDays - registeredDays),
    throughDate: completedDays > 0 ? throughDate : null,
    average: registeredDays > 0 ? sales / registeredDays : null,
  };
}

export type MonthlyBepProgress = {
  sales: number;
  target: number;
  /** Real ratio (may exceed 100 or be negative after corrections). */
  rate: number;
  /** Bar width only: clamped to 0..100. */
  barPercent: number;
  remaining: number;
  /** Sales above the management target. Not profit. */
  excess: number;
};

/** Cumulative comparable sales (VAT included) against the 30-day monthly target. */
export function buildMonthlyBepProgress(sales: number | null | undefined, target: number = ESTIMATED_BEP_POLICY.monthlyTarget): MonthlyBepProgress | null {
  if (sales == null || !Number.isFinite(sales) || !(target > 0)) return null;
  const rate = sales / target * 100;
  return {
    sales,
    target,
    rate,
    barPercent: Math.min(100, Math.max(0, rate)),
    remaining: Math.max(0, target - sales),
    excess: Math.max(0, sales - target),
  };
}

/** Months before the adoption month are compared against today's adopted policy only for reference. */
export function isBepReferenceMonth(month: string, policy: { adoptedOn: string } = ESTIMATED_BEP_POLICY) {
  return month < policy.adoptedOn.slice(0, 7);
}
