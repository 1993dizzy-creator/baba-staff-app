import type { MenuSalesItem } from "@/lib/sales/menu-sales";

/**
 * BABA-specific employment agreement, not a general payroll configuration.
 *
 * Quyen receives 3% of the monthly sales amount of designated menus as the
 * kitchen-lead incentive. There is exactly one employee and one policy, so a
 * settings screen or policy table would create unnecessary operational
 * surface area. The employee is resolved by username (never by a production
 * numeric id), and the rate is expressed in basis points to avoid ambiguous
 * floating-point policy constants.
 *
 * Single-menu sales MUST come from the same menu-sales projection used by
 * /admin/sales/monthly, including option amounts attributed to their parent
 * menu. Payroll never adds this number directly: the monthly job persists one
 * payroll_monthly_adjustments row, protected by source_type/source_key
 * uniqueness and the existing paid-payroll lock.
 *
 * If BABA adds more employees, menu sets, or incentive formulas, migrate this
 * source-level agreement to a general policy system instead of growing a list
 * of special cases here.
 */
export const QUYEN_MENU_SALES_INCENTIVE_POLICY = {
  username: "quyen",
  rateBasisPoints: 300,
  effectiveFromMonth: "2026-09",
  sourceType: "sales_menu_incentive",
  // Part of the persisted source_key. It identifies the monthly adjustment
  // slot, not the rule version below: changing it would orphan the existing
  // rows (#19/#38/#56) and allow a second automatic row for the same month.
  sourceVersion: "v1",
} as const;

export type QuyenIncentiveComboRule = {
  comboCode: string;
  /** POS list price of one combo; any other unit price means the combo changed. */
  listUnitPrice: number;
  /** Sum of the regular prices of everything inside one combo. */
  normalTotalPrice: number;
  /** Incentive menus inside the combo (non-incentive components only count in normalTotalPrice). */
  components: ReadonlyArray<{ itemCode: string; quantity: number; normalUnitPrice: number }>;
  /**
   * Full POS catalog composition (Children) the allocation was approved for.
   * The current catalog must match it exactly; it is never refreshed from the
   * catalog. A different composition needs a new rule version.
   */
  children: ReadonlyArray<{ code: string; quantity: number; unitPrice: number }>;
};

/** A combo product as the POS catalog currently describes it (pos_products Children). */
export type QuyenComboCatalogEntry = {
  itemCode: string;
  isActive: boolean;
  children: ReadonlyArray<{ code: string | null; quantity: number; unitPrice: number; isActive: boolean }>;
};

export type QuyenIncentiveRuleVersion = {
  id: string;
  effectiveFromMonth: string;
  noteFormat: "legacy_ko" | "vi_combo";
  items: ReadonlyArray<{ itemCode: string; nameVi: string }>;
  combos: ReadonlyArray<QuyenIncentiveComboRule>;
};

/**
 * Rule history. A month is always calculated with the version in effect for
 * that month, so re-running a past month reproduces the composition and
 * prices that applied at the time. Never edit an existing version: append a
 * new one with the first month it applies to.
 *
 * - 2026-09: C5/J7/J8 single sales only (Sep/Oct were paid with this rule).
 * - 2026-11: owner-approved extension with E5 and the J7/J8 portion of combos.
 *   A combo is sold as one POS line without component lines, so its actual
 *   (discounted) sales amount is split by regular price × component quantity:
 *   CB2 contains J8 270,000 of 790,000, CB4 contains J7 270,000 of 650,000.
 *   The combo list price and component regular prices are checked against the
 *   month's POS lines; any difference stops the automatic write for review
 *   instead of guessing a new composition.
 */
export const QUYEN_INCENTIVE_RULE_VERSIONS: readonly QuyenIncentiveRuleVersion[] = [
  {
    id: "2026-09",
    effectiveFromMonth: "2026-09",
    noteFormat: "legacy_ko",
    items: [
      { itemCode: "C5", nameVi: "Khoai tây lát sốt kem" },
      { itemCode: "J7", nameVi: "Gà xào phô mai" },
      { itemCode: "J8", nameVi: "Mực xào cay" },
    ],
    combos: [],
  },
  {
    id: "2026-11",
    effectiveFromMonth: "2026-11",
    noteFormat: "vi_combo",
    items: [
      { itemCode: "C5", nameVi: "Khoai tây lát sốt kem" },
      { itemCode: "J7", nameVi: "Gà xào phô mai" },
      { itemCode: "J8", nameVi: "Mực xào cay" },
      { itemCode: "E5", nameVi: "Salad trái cây" },
    ],
    combos: [
      {
        comboCode: "CB2", listUnitPrice: 750_000, normalTotalPrice: 790_000,
        components: [{ itemCode: "J8", quantity: 1, normalUnitPrice: 270_000 }],
        children: [{ code: "E3", quantity: 1, unitPrice: 270_000 }, { code: "J8", quantity: 1, unitPrice: 270_000 }, { code: "A4", quantity: 1, unitPrice: 250_000 }],
      },
      {
        comboCode: "CB4", listUnitPrice: 600_000, normalTotalPrice: 650_000,
        components: [{ itemCode: "J7", quantity: 1, normalUnitPrice: 270_000 }],
        children: [{ code: "J7", quantity: 1, unitPrice: 270_000 }, { code: "E2", quantity: 1, unitPrice: 270_000 }, { code: "D6", quantity: 1, unitPrice: 110_000 }],
      },
    ],
  },
];

export function resolveQuyenIncentiveRuleVersion(month: string): QuyenIncentiveRuleVersion {
  let selected = QUYEN_INCENTIVE_RULE_VERSIONS[0];
  for (const version of QUYEN_INCENTIVE_RULE_VERSIONS) {
    if (version.effectiveFromMonth <= month) selected = version;
  }
  return selected;
}

export type QuyenIncentiveItemCalculation = {
  itemCode: string;
  nameVi: string;
  singleQuantity: number;
  singleAmount: number;
  combos: Array<{ comboCode: string; quantity: number; allocatedAmount: number }>;
  /** singleQuantity + combo component quantity */
  quantity: number;
  /** singleAmount + unrounded combo allocation */
  amount: number;
};

export type QuyenMenuSalesIncentiveCalculation = {
  month: string;
  ruleVersion: string;
  items: QuyenIncentiveItemCalculation[];
  totalQuantity: number;
  totalSalesAmount: number;
  singleQuantity: number;
  comboQuantity: number;
  rateBasisPoints: number;
  incentiveAmount: number;
  singleIncentiveAmount: number;
  comboIncentiveAmount: number;
  /** Non-empty means the POS data no longer matches the rule; nothing is written. */
  reviewIssues: string[];
  reason: string;
  note: string;
  businessDate: string;
  sourceType: typeof QUYEN_MENU_SALES_INCENTIVE_POLICY.sourceType;
  sourceKey: string;
};

/** List-price evidence from the month's paid, non-option POS sales lines. */
export type QuyenIncentivePriceObservation = { itemCode: string; unitPrice: number };

export type ExistingSalesMenuIncentiveAdjustment = {
  id: number;
  amount: number;
  businessDate: string;
  reason: string;
  note: string | null;
  cancelledAt: string | null;
};

export type SalesMenuIncentiveAdjustmentInput = {
  userId: number;
  payrollMonth: string;
  kind: "incentive";
  category: "sales";
  amount: number;
  businessDate: string;
  reason: string;
  note: string;
  sourceType: typeof QUYEN_MENU_SALES_INCENTIVE_POLICY.sourceType;
  sourceKey: string;
  createdBy: number;
};

export interface QuyenMenuSalesIncentiveRepository {
  resolveUserId(username: string, systemAccount: boolean): Promise<number | null>;
  isPayrollPaid(month: string, userId: number): Promise<boolean>;
  findAdjustment(sourceType: string, sourceKey: string): Promise<ExistingSalesMenuIncentiveAdjustment | null>;
  createAdjustment(input: SalesMenuIncentiveAdjustmentInput): Promise<void>;
  updateAdjustment(id: number, input: SalesMenuIncentiveAdjustmentInput): Promise<void>;
}

function formatQuantity(value: number) {
  return Number.isInteger(value)
    ? value.toLocaleString("en-US")
    : value.toLocaleString("en-US", { maximumFractionDigits: 3 });
}

function formatAmount(value: number) {
  return Math.round(value).toLocaleString("en-US");
}

export function getPayrollMonthLastDate(month: string) {
  const [year, monthNumber] = month.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  return `${month}-${String(lastDay).padStart(2, "0")}`;
}

export function getQuyenMenuSalesIncentiveSourceKey(month: string) {
  return `quyen-menu-sales-incentive:${month}:${QUYEN_MENU_SALES_INCENTIVE_POLICY.sourceVersion}`;
}

function formatVndVi(value: number) {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

/**
 * Splits an already-rounded integer total across fractional parts so the
 * displayed parts always add up to the total (largest remainder; ties keep
 * list order). Used for menu rows and single/combo split, never for the
 * payable amount itself, which is rounded once on the monthly total.
 */
export function allocateRoundedTotal(total: number, parts: readonly number[]) {
  const floors = parts.map((part) => Math.floor(part));
  let remainder = total - floors.reduce((sum, value) => sum + value, 0);
  const order = parts
    .map((part, index) => ({ index, fraction: part - Math.floor(part) }))
    .sort((left, right) => right.fraction - left.fraction || left.index - right.index);
  const result = [...floors];
  for (let i = 0; remainder > 0 && order.length > 0; i = (i + 1) % order.length, remainder--) {
    result[order[i].index] += 1;
  }
  for (let i = order.length - 1; remainder < 0 && order.length > 0; i = (i - 1 + order.length) % order.length, remainder++) {
    result[order[i].index] -= 1;
  }
  return result;
}

const PAID_PAYMENT_STATUS = 3;

/**
 * Collects unit-price evidence for the combo and combo-component menus from
 * the month's raw POS lines. Only paid, uncancelled, non-excluded top-level
 * sales lines count; option lines legitimately carry other prices.
 */
export function collectQuyenIncentivePriceObservations(
  receipts: ReadonlyArray<{ id: number; payment_status: number | null; is_canceled: boolean | null }>,
  lines: ReadonlyArray<{
    receipt_id: number | null;
    item_code: string | null;
    unit_price?: number | string | null;
    payment_status: number | null;
    is_canceled: boolean | null;
    is_excluded: boolean | null;
    is_option: boolean | null;
    ref_detail_type: number | null;
    parent_ref_detail_id: string | null;
  }>
): QuyenIncentivePriceObservation[] {
  const paidReceiptIds = new Set(
    receipts
      .filter((receipt) => receipt.payment_status === PAID_PAYMENT_STATUS && receipt.is_canceled !== true)
      .map((receipt) => receipt.id)
  );
  const observed = new Map<string, QuyenIncentivePriceObservation>();
  for (const line of lines) {
    const itemCode = line.item_code?.trim().toUpperCase();
    const unitPrice = Number(line.unit_price);
    if (!itemCode || !Number.isFinite(unitPrice)) continue;
    if (line.receipt_id === null || !paidReceiptIds.has(line.receipt_id)) continue;
    if (line.payment_status !== PAID_PAYMENT_STATUS || line.is_canceled === true || line.is_excluded === true) continue;
    if (line.is_option === true || line.ref_detail_type !== 1 || line.parent_ref_detail_id) continue;
    observed.set(`${itemCode}:${unitPrice}`, { itemCode, unitPrice });
  }
  return Array.from(observed.values());
}

function findPriceIssues(version: QuyenIncentiveRuleVersion, observations: readonly QuyenIncentivePriceObservation[]) {
  const expected = new Map<string, { kind: "COMBO" | "COMPONENT"; price: number }>();
  for (const combo of version.combos) {
    expected.set(combo.comboCode, { kind: "COMBO", price: combo.listUnitPrice });
    for (const component of combo.components) {
      expected.set(component.itemCode, { kind: "COMPONENT", price: component.normalUnitPrice });
    }
  }
  const issues = new Set<string>();
  for (const observation of observations) {
    const rule = expected.get(observation.itemCode);
    if (rule && rule.price !== observation.unitPrice) {
      issues.add(`${rule.kind}_PRICE_CHANGED:${observation.itemCode}:${observation.unitPrice}`);
    }
  }
  return Array.from(issues).sort();
}

function childKey(child: { code: string | null; quantity: number; unitPrice: number }) {
  return `${(child.code ?? "").trim().toUpperCase()}×${child.quantity}@${child.unitPrice}`;
}

/**
 * Compares the current POS catalog (combo Children) with the rule snapshot.
 * - A rule combo whose active composition, quantities or child prices differ
 *   (even with the same selling price) -> COMBO_COMPOSITION_CHANGED.
 * - A rule combo missing from the active catalog while sold this month, or
 *   listed more than once -> COMBO_CATALOG_MISSING / COMBO_CATALOG_AMBIGUOUS.
 * - Any other combo containing an incentive menu that is active or sold this
 *   month -> COMBO_NOT_IN_POLICY, so its J7/J8/... share is not silently lost.
 * Only the latest rule version is checked: the catalog describes today, so it
 * must never re-judge a month already governed by an older rule.
 */
export function findQuyenComboCatalogIssues(
  version: QuyenIncentiveRuleVersion,
  catalog: readonly QuyenComboCatalogEntry[],
  soldItemCodes: ReadonlySet<string>
) {
  const issues = new Set<string>();
  const incentiveCodes = new Set(version.items.map((item) => item.itemCode));
  const ruleCodes = new Set(version.combos.map((combo) => combo.comboCode));
  const normalized = catalog.map((entry) => ({ ...entry, itemCode: entry.itemCode.trim().toUpperCase() }));
  for (const combo of version.combos) {
    const active = normalized.filter((entry) => entry.itemCode === combo.comboCode && entry.isActive);
    if (active.length === 0) {
      if (soldItemCodes.has(combo.comboCode)) issues.add(`COMBO_CATALOG_MISSING:${combo.comboCode}`);
      continue;
    }
    if (active.length > 1) {
      issues.add(`COMBO_CATALOG_AMBIGUOUS:${combo.comboCode}`);
      continue;
    }
    const actual = active[0].children.filter((child) => child.isActive).map(childKey).sort();
    const expected = combo.children.map(childKey).sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
      issues.add(`COMBO_COMPOSITION_CHANGED:${combo.comboCode}`);
    }
  }
  for (const entry of normalized) {
    if (ruleCodes.has(entry.itemCode)) continue;
    if (!entry.isActive && !soldItemCodes.has(entry.itemCode)) continue;
    const included = entry.children.some((child) => child.isActive && incentiveCodes.has((child.code ?? "").trim().toUpperCase()));
    if (included) issues.add(`COMBO_NOT_IN_POLICY:${entry.itemCode}`);
  }
  return Array.from(issues).sort();
}

function calculateLegacy(month: string, version: QuyenIncentiveRuleVersion, menuSalesItems: readonly MenuSalesItem[]): QuyenMenuSalesIncentiveCalculation {
  const itemCodes = version.items.map((item) => item.itemCode);
  const sums = new Map(version.items.map((item) => [item.itemCode, { ...item, quantity: 0, amount: 0 }]));

  for (const item of menuSalesItems) {
    const itemCode = item.itemCode?.trim().toUpperCase();
    if (!itemCode || !sums.has(itemCode)) continue;
    const sum = sums.get(itemCode)!;
    sum.quantity += Number(item.quantity || 0);
    sum.amount += Number(item.amount || 0);
  }

  const items = itemCodes.map((itemCode) => sums.get(itemCode)!);
  const totalQuantity = items.reduce((total, item) => total + item.quantity, 0);
  const totalSalesAmount = items.reduce((total, item) => total + item.amount, 0);
  const incentiveAmount = Math.round(
    totalSalesAmount * QUYEN_MENU_SALES_INCENTIVE_POLICY.rateBasisPoints / 10_000
  );
  const ratePercent = QUYEN_MENU_SALES_INCENTIVE_POLICY.rateBasisPoints / 100;
  const itemNotes = items.map(
    (item) => `${item.itemCode}: ${formatQuantity(item.quantity)}개 / ${formatAmount(item.amount)} VND`
  );

  return {
    month,
    ruleVersion: version.id,
    items: items.map((item) => ({
      itemCode: item.itemCode,
      nameVi: item.nameVi,
      singleQuantity: item.quantity,
      singleAmount: item.amount,
      combos: [],
      quantity: item.quantity,
      amount: item.amount,
    })),
    totalQuantity,
    totalSalesAmount,
    singleQuantity: totalQuantity,
    comboQuantity: 0,
    rateBasisPoints: QUYEN_MENU_SALES_INCENTIVE_POLICY.rateBasisPoints,
    incentiveAmount,
    singleIncentiveAmount: incentiveAmount,
    comboIncentiveAmount: 0,
    reviewIssues: [],
    reason: `Quyen ${itemCodes.join("/")} 메뉴 판매 인센티브 ${ratePercent}%`,
    note: [
      ...itemNotes,
      `합계: ${formatQuantity(totalQuantity)}개 / ${formatAmount(totalSalesAmount)} VND`,
      `비율: ${ratePercent}%`,
      `인센티브: ${formatAmount(incentiveAmount)} VND`,
    ].join("\n"),
    businessDate: getPayrollMonthLastDate(month),
    sourceType: QUYEN_MENU_SALES_INCENTIVE_POLICY.sourceType,
    sourceKey: getQuyenMenuSalesIncentiveSourceKey(month),
  };
}

function calculateWithCombos(
  month: string,
  version: QuyenIncentiveRuleVersion,
  menuSalesItems: readonly MenuSalesItem[],
  priceObservations: readonly QuyenIncentivePriceObservation[] | undefined,
  comboCatalog: readonly QuyenComboCatalogEntry[] | undefined
): QuyenMenuSalesIncentiveCalculation {
  const rate = QUYEN_MENU_SALES_INCENTIVE_POLICY.rateBasisPoints / 10_000;
  const ratePercent = QUYEN_MENU_SALES_INCENTIVE_POLICY.rateBasisPoints / 100;
  const reviewIssues: string[] = [];
  for (const combo of version.combos) {
    const componentTotal = combo.components.reduce((sum, component) => sum + component.normalUnitPrice * component.quantity, 0);
    if (!(combo.normalTotalPrice > 0) || componentTotal > combo.normalTotalPrice) {
      reviewIssues.push(`COMBO_RULE_INVALID:${combo.comboCode}`);
    }
    const childTotal = combo.children.reduce((sum, child) => sum + child.unitPrice * child.quantity, 0);
    const componentsListed = combo.components.every((component) => combo.children.some((child) => child.code === component.itemCode && child.quantity === component.quantity && child.unitPrice === component.normalUnitPrice));
    if (childTotal !== combo.normalTotalPrice || !componentsListed) reviewIssues.push(`COMBO_RULE_INVALID:${combo.comboCode}`);
  }
  if (priceObservations) reviewIssues.push(...findPriceIssues(version, priceObservations));
  const latestVersion = QUYEN_INCENTIVE_RULE_VERSIONS[QUYEN_INCENTIVE_RULE_VERSIONS.length - 1];
  if (comboCatalog && version.id === latestVersion.id) {
    const sold = new Set(menuSalesItems.map((item) => item.itemCode?.trim().toUpperCase()).filter((code): code is string => Boolean(code)));
    reviewIssues.push(...findQuyenComboCatalogIssues(version, comboCatalog, sold));
  }

  const rows = new Map<string, QuyenIncentiveItemCalculation>(
    version.items.map((item) => [item.itemCode, {
      itemCode: item.itemCode,
      nameVi: item.nameVi,
      singleQuantity: 0,
      singleAmount: 0,
      combos: [],
      quantity: 0,
      amount: 0,
    }])
  );
  const combosByCode = new Map(version.combos.map((combo) => [combo.comboCode, combo]));
  // Each menu-sales item already has its options attributed to it (single
  // menu or combo), so every POS amount is counted exactly once here.
  const comboSales = new Map<string, { quantity: number; amount: number }>();
  for (const item of menuSalesItems) {
    const itemCode = item.itemCode?.trim().toUpperCase();
    if (!itemCode) continue;
    const row = rows.get(itemCode);
    if (row) {
      row.singleQuantity += Number(item.quantity || 0);
      row.singleAmount += Number(item.amount || 0);
      continue;
    }
    if (combosByCode.has(itemCode)) {
      const sum = comboSales.get(itemCode) || { quantity: 0, amount: 0 };
      sum.quantity += Number(item.quantity || 0);
      sum.amount += Number(item.amount || 0);
      comboSales.set(itemCode, sum);
    }
  }
  for (const combo of version.combos) {
    const sale = comboSales.get(combo.comboCode);
    if (!sale || (sale.quantity === 0 && sale.amount === 0)) continue;
    for (const component of combo.components) {
      const row = rows.get(component.itemCode);
      if (!row) {
        reviewIssues.push(`COMBO_COMPONENT_NOT_IN_POLICY:${combo.comboCode}:${component.itemCode}`);
        continue;
      }
      row.combos.push({
        comboCode: combo.comboCode,
        quantity: sale.quantity * component.quantity,
        allocatedAmount: sale.amount * component.normalUnitPrice * component.quantity / combo.normalTotalPrice,
      });
    }
  }

  const items = version.items.map((item) => {
    const row = rows.get(item.itemCode)!;
    const comboQuantity = row.combos.reduce((sum, combo) => sum + combo.quantity, 0);
    const comboAmount = row.combos.reduce((sum, combo) => sum + combo.allocatedAmount, 0);
    return { ...row, quantity: row.singleQuantity + comboQuantity, amount: row.singleAmount + comboAmount };
  });
  const singleQuantity = items.reduce((sum, item) => sum + item.singleQuantity, 0);
  const comboQuantity = items.reduce((sum, item) => sum + item.combos.reduce((inner, combo) => inner + combo.quantity, 0), 0);
  const singleSalesAmount = items.reduce((sum, item) => sum + item.singleAmount, 0);
  const comboSalesAmount = items.reduce((sum, item) => sum + item.combos.reduce((inner, combo) => inner + combo.allocatedAmount, 0), 0);
  const totalSalesAmount = singleSalesAmount + comboSalesAmount;
  // The payable amount is rounded exactly once, on the monthly total.
  const incentiveAmount = Math.round(totalSalesAmount * rate);
  const [singleIncentiveAmount, comboIncentiveAmount] = allocateRoundedTotal(
    incentiveAmount,
    [singleSalesAmount * rate, comboSalesAmount * rate]
  );
  const displayedTotalSales = Math.round(totalSalesAmount);
  const displayedItemSales = allocateRoundedTotal(displayedTotalSales, items.map((item) => item.amount));

  const [year, monthNumber] = month.split("-").map(Number);
  const itemNotes = items.map((item, index) => {
    const comboText = item.combos.map((combo) => ` + ${formatQuantity(combo.quantity)} combo ${combo.comboCode}`).join("");
    return `${item.itemCode} - ${item.nameVi}: ${formatQuantity(item.singleQuantity)} bán lẻ${comboText} | ${formatVndVi(displayedItemSales[index])} ₫`;
  });
  const basis = version.combos.map((combo) => {
    const label = combo.components.map((component) => component.quantity === 1 ? component.itemCode : `${component.itemCode}×${component.quantity}`).join("+");
    const share = combo.components.reduce((sum, component) => sum + component.normalUnitPrice * component.quantity, 0);
    return `${combo.comboCode} ${label} ${formatVndVi(share)}/${formatVndVi(combo.normalTotalPrice)}`;
  }).join("; ");

  return {
    month,
    ruleVersion: version.id,
    items,
    totalQuantity: singleQuantity + comboQuantity,
    totalSalesAmount,
    singleQuantity,
    comboQuantity,
    rateBasisPoints: QUYEN_MENU_SALES_INCENTIVE_POLICY.rateBasisPoints,
    incentiveAmount,
    singleIncentiveAmount,
    comboIncentiveAmount,
    reviewIssues: Array.from(new Set(reviewIssues)),
    reason: `Thưởng doanh số tháng ${monthNumber}/${year} (${ratePercent}%)`,
    note: [
      ...itemNotes,
      `Tổng: ${formatQuantity(singleQuantity)} bán lẻ + ${formatQuantity(comboQuantity)} combo = ${formatQuantity(singleQuantity + comboQuantity)} suất | ${formatVndVi(displayedTotalSales)} ₫`,
      `Thưởng bán lẻ: ${formatVndVi(singleIncentiveAmount)} ₫; thưởng combo: ${formatVndVi(comboIncentiveAmount)} ₫`,
      `Tổng thưởng: ${formatVndVi(incentiveAmount)} ₫ (${ratePercent}%). Doanh số combo phân bổ theo tỷ lệ giá bán lẻ; làm tròn tổng tháng.`,
      ...(basis ? [`Căn cứ: ${basis}.`] : []),
    ].join("\n"),
    businessDate: getPayrollMonthLastDate(month),
    sourceType: QUYEN_MENU_SALES_INCENTIVE_POLICY.sourceType,
    sourceKey: getQuyenMenuSalesIncentiveSourceKey(month),
  };
}

export function calculateQuyenMenuSalesIncentive(
  month: string,
  menuSalesItems: readonly MenuSalesItem[],
  options: {
    priceObservations?: readonly QuyenIncentivePriceObservation[];
    /** Current POS combo catalog; checked only for the latest rule version. */
    comboCatalog?: readonly QuyenComboCatalogEntry[];
  } = {}
): QuyenMenuSalesIncentiveCalculation {
  const version = resolveQuyenIncentiveRuleVersion(month);
  const eligibleItems = menuSalesItems.filter((item) => !item.isCustom && !item.key.startsWith("custom:"));
  return version.noteFormat === "legacy_ko"
    ? calculateLegacy(month, version, eligibleItems)
    : calculateWithCombos(month, version, eligibleItems, options.priceObservations, options.comboCatalog);
}

export function resolveQuyenMenuSalesIncentiveCronTarget(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const value = (type: "year" | "month" | "day") =>
    Number(parts.find((part) => part.type === type)?.value);
  const year = value("year");
  const month = value("month");
  const day = value("day");
  if (day !== 1) return { ok: false as const, reason: "not_first_day" as const };

  const target = new Date(Date.UTC(year, month - 2, 1));
  const targetMonth = `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, "0")}`;
  if (targetMonth < QUYEN_MENU_SALES_INCENTIVE_POLICY.effectiveFromMonth) {
    return { ok: false as const, reason: "before_effective_month" as const, targetMonth };
  }
  return { ok: true as const, targetMonth };
}

function sameAdjustment(
  existing: ExistingSalesMenuIncentiveAdjustment,
  calculation: QuyenMenuSalesIncentiveCalculation
) {
  return existing.cancelledAt === null
    && existing.amount === calculation.incentiveAmount
    && existing.businessDate === calculation.businessDate
    && existing.reason === calculation.reason
    && isGeneratedNotePrefix(existing.note, calculation.note);
}

/**
 * The generated note must match exactly; only text an approver appended
 * after it (on the same last line or new lines) is tolerated, so an
 * owner-approved row such as 2026-11 #56 is recognized as unchanged instead
 * of being rewritten with identical numbers.
 */
function isGeneratedNotePrefix(existingNote: string | null, generatedNote: string) {
  if (existingNote === null) return false;
  if (existingNote === generatedNote) return true;
  return existingNote.startsWith(generatedNote) && /^\s/.test(existingNote.slice(generatedNote.length));
}

/**
 * Persists exactly one automatic adjustment for the month. source_key is
 * deterministic, so retries converge on the same row; an unpaid row may be
 * refreshed after late POS corrections, while the existing database paid-lock
 * remains authoritative once Quyen's payroll has been paid. This is why the
 * calculation is kept out of the payroll engine itself: the adjustment ledger
 * is the auditable boundary between final POS sales and salary calculation.
 */
export async function syncQuyenMenuSalesIncentive(params: {
  calculation: QuyenMenuSalesIncentiveCalculation;
  repository: QuyenMenuSalesIncentiveRepository;
}) {
  const { calculation, repository } = params;
  // POS price/composition evidence no longer matches the rule: never guess.
  if (calculation.reviewIssues.length > 0) {
    return { status: "review_required" as const, month: calculation.month, issues: calculation.reviewIssues };
  }
  if (calculation.incentiveAmount <= 0) {
    return { status: "no_sales" as const, month: calculation.month };
  }

  const [userId, createdBy] = await Promise.all([
    repository.resolveUserId(QUYEN_MENU_SALES_INCENTIVE_POLICY.username, false),
    repository.resolveUserId("pos", true),
  ]);
  if (!userId) return { status: "target_user_not_found" as const, month: calculation.month };
  if (!createdBy) return { status: "system_actor_not_found" as const, month: calculation.month };
  if (await repository.isPayrollPaid(calculation.month, userId)) {
    return { status: "locked" as const, month: calculation.month };
  }

  const input: SalesMenuIncentiveAdjustmentInput = {
    userId,
    payrollMonth: `${calculation.month}-01`,
    kind: "incentive",
    category: "sales",
    amount: calculation.incentiveAmount,
    businessDate: calculation.businessDate,
    reason: calculation.reason,
    note: calculation.note,
    sourceType: calculation.sourceType,
    sourceKey: calculation.sourceKey,
    createdBy,
  };
  const existing = await repository.findAdjustment(calculation.sourceType, calculation.sourceKey);
  if (!existing) {
    await repository.createAdjustment(input);
    return { status: "created" as const, month: calculation.month, amount: calculation.incentiveAmount };
  }
  if (sameAdjustment(existing, calculation)) {
    return { status: "unchanged" as const, month: calculation.month, amount: calculation.incentiveAmount };
  }

  await repository.updateAdjustment(existing.id, input);
  return { status: "updated" as const, month: calculation.month, amount: calculation.incentiveAmount };
}
