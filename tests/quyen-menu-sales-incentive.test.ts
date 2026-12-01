import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { buildMenuSales, MENU_SALES_RAW_JSON_SELECT, restoreMenuSalesRawJson } from "../lib/sales/menu-sales.ts";
import { QUYEN_MENU_SALES_INCENTIVE_POLICY, QUYEN_INCENTIVE_RULE_VERSIONS, allocateRoundedTotal, calculateQuyenMenuSalesIncentive, collectQuyenIncentivePriceObservations, findQuyenComboCatalogIssues, resolveQuyenIncentiveRuleVersion, resolveQuyenMenuSalesIncentiveCronTarget, syncQuyenMenuSalesIncentive } from "../lib/payroll/quyen-menu-sales-incentive.ts";
import { buildSalesIncentiveDisplay, salesIncentiveSummary, salesIncentiveTitle } from "../lib/payroll/sales-incentive-display.ts";
import { calculateManualAdjustmentTotals, calculatePayrollPayoutAmounts, calculateSalesMenuIncentiveTotals } from "../lib/payroll/adjustments.ts";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const receipt = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  ref_no: `R${id}`,
  business_date: "2026-09-30",
  ref_date: null,
  payment_status: 3,
  is_canceled: false,
  ...overrides,
});
const line = (id: number, receiptId: number, itemCode: string, finalAmount: number, overrides: Record<string, unknown> = {}) => ({
  id,
  receipt_id: receiptId,
  ref_detail_id: `L${id}`,
  parent_ref_detail_id: null,
  business_date: "2026-09-30",
  payment_status: 3,
  is_canceled: false,
  item_id: null,
  item_code: itemCode,
  item_name: itemCode,
  quantity: 1,
  final_amount: finalAmount,
  is_option: false,
  ref_detail_type: 1,
  mapping_status: "mapped",
  is_excluded: false,
  raw_json: {},
  ...overrides,
});
const menuItem = (itemCode: string, quantity: number, amount: number) => ({
  key: itemCode,
  itemId: null,
  itemCode,
  itemName: itemCode,
  categoryName: null,
  groupType: "uncategorized" as const,
  quantity,
  amount,
  receiptCount: 1,
  optionAmount: 0,
  options: [],
});

test("monthly menu projection includes only eligible paid C5/J7/J8 sales and attributes options to the parent", () => {
  const receipts = [
    receipt(1),
    receipt(2, { is_canceled: true }),
    receipt(3, { payment_status: 2 }),
  ];
  const lines = [
    line(1, 1, "C5", 1_000, { quantity: 2 }),
    line(2, 1, "OPT", 200, { parent_ref_detail_id: "L1", is_option: true, ref_detail_type: 2 }),
    line(3, 1, "J7", 3_000, { quantity: 3 }),
    line(4, 1, "J8", 1_800, { quantity: 2 }),
    line(5, 1, "C5", 9_000, { is_excluded: true }),
    line(6, 2, "C5", 8_000),
    line(7, 3, "J7", 7_000, { payment_status: 2 }),
    line(8, 1, "OTHER", 4_000),
  ];
  const menuSales = buildMenuSales(receipts, lines, [], []);
  const c5 = menuSales.items.find((item) => item.itemCode === "C5");
  assert.equal(c5?.quantity, 2);
  assert.equal(c5?.amount, 1_200);
  assert.equal(c5?.optionAmount, 200);

  const calculation = calculateQuyenMenuSalesIncentive("2026-09", menuSales.items);
  assert.deepEqual(calculation.items.map(({ itemCode, quantity, amount }) => ({ itemCode, quantity, amount })), [
    { itemCode: "C5", quantity: 2, amount: 1_200 },
    { itemCode: "J7", quantity: 3, amount: 3_000 },
    { itemCode: "J8", quantity: 2, amount: 1_800 },
  ]);
  assert.equal(calculation.totalQuantity, 7);
  assert.equal(calculation.totalSalesAmount, 6_000);
  assert.equal(calculation.incentiveAmount, 180);
  assert.equal(calculation.businessDate, "2026-09-30");
});

test("policy is Quyen-only, uses basis points, rounds VND, and has a deterministic source key", () => {
  assert.deepEqual(resolveQuyenIncentiveRuleVersion("2026-09").items.map((item) => item.itemCode), ["C5", "J7", "J8"]);
  assert.deepEqual(resolveQuyenIncentiveRuleVersion("2026-10").items.map((item) => item.itemCode), ["C5", "J7", "J8"]);
  assert.deepEqual(resolveQuyenIncentiveRuleVersion("2026-11").items.map((item) => item.itemCode), ["C5", "J7", "J8", "E5"]);
  assert.deepEqual(resolveQuyenIncentiveRuleVersion("2027-03").id, "2026-11");
  assert.equal(QUYEN_MENU_SALES_INCENTIVE_POLICY.sourceVersion, "v1");
  assert.equal(QUYEN_MENU_SALES_INCENTIVE_POLICY.username, "quyen");
  assert.equal(QUYEN_MENU_SALES_INCENTIVE_POLICY.rateBasisPoints, 300);
  assert.equal(QUYEN_MENU_SALES_INCENTIVE_POLICY.effectiveFromMonth, "2026-09");
  const result = calculateQuyenMenuSalesIncentive("2026-09", [menuItem("C5", 1, 1_017)]);
  assert.equal(result.incentiveAmount, 31);
  assert.equal(result.sourceKey, "quyen-menu-sales-incentive:2026-09:v1");
});

test("03:15 Vietnam cron runs only on day one for the previous month and respects effective month", () => {
  assert.deepEqual(
    resolveQuyenMenuSalesIncentiveCronTarget(new Date("2026-09-30T20:15:00Z")),
    { ok: true, targetMonth: "2026-09" },
  );
  assert.deepEqual(
    resolveQuyenMenuSalesIncentiveCronTarget(new Date("2026-09-29T20:15:00Z")),
    { ok: false, reason: "not_first_day" },
  );
  assert.deepEqual(
    resolveQuyenMenuSalesIncentiveCronTarget(new Date("2026-08-31T20:15:00Z")),
    { ok: false, reason: "before_effective_month", targetMonth: "2026-08" },
  );
});

class MemoryRepository {
  touchedKeys: string[] = [];
  rows = new Map<string, { id: number; amount: number; businessDate: string; reason: string; note: string | null; cancelledAt: string | null }>();
  paid = false;
  creates = 0;
  updates = 0;
  resolved: Array<[string, boolean]> = [];
  async resolveUserId(username: string, systemAccount: boolean) {
    this.resolved.push([username, systemAccount]);
    return username === "quyen" ? 3 : username === "pos" ? 22 : null;
  }
  async isPayrollPaid() { return this.paid; }
  async findAdjustment(sourceType: string, sourceKey: string) { this.touchedKeys.push(`${sourceType}:${sourceKey}`); return this.rows.get(`${sourceType}:${sourceKey}`) ?? null; }
  async createAdjustment(input: { sourceType: string; sourceKey: string; amount: number; businessDate: string; reason: string; note: string }) {
    this.creates++;
    const key = `${input.sourceType}:${input.sourceKey}`;
    if (!this.rows.has(key)) this.rows.set(key, { id: 1, amount: input.amount, businessDate: input.businessDate, reason: input.reason, note: input.note, cancelledAt: null });
  }
  async updateAdjustment(id: number, input: { sourceType: string; sourceKey: string; amount: number; businessDate: string; reason: string; note: string }) {
    this.updates++;
    this.rows.set(`${input.sourceType}:${input.sourceKey}`, { id, amount: input.amount, businessDate: input.businessDate, reason: input.reason, note: input.note, cancelledAt: null });
  }
}

test("automatic adjustment is idempotent, refreshes unpaid drift, and respects paid lock", async () => {
  const repository = new MemoryRepository();
  const first = calculateQuyenMenuSalesIncentive("2026-09", [menuItem("C5", 8, 1_200_000)]);
  assert.equal((await syncQuyenMenuSalesIncentive({ calculation: first, repository })).status, "created");
  assert.equal((await syncQuyenMenuSalesIncentive({ calculation: first, repository })).status, "unchanged");
  assert.equal(repository.rows.size, 1);
  assert.equal(repository.creates, 1);
  assert.deepEqual(repository.resolved.slice(0, 2), [["quyen", false], ["pos", true]]);

  const changed = calculateQuyenMenuSalesIncentive("2026-09", [menuItem("C5", 9, 1_300_000)]);
  assert.equal((await syncQuyenMenuSalesIncentive({ calculation: changed, repository })).status, "updated");
  assert.equal(repository.updates, 1);
  repository.paid = true;
  const later = calculateQuyenMenuSalesIncentive("2026-09", [menuItem("C5", 10, 1_400_000)]);
  assert.equal((await syncQuyenMenuSalesIncentive({ calculation: later, repository })).status, "locked");
  assert.equal(repository.updates, 1);
});

test("zero sales creates no adjustment", async () => {
  const repository = new MemoryRepository();
  const calculation = calculateQuyenMenuSalesIncentive("2026-09", []);
  assert.equal((await syncQuyenMenuSalesIncentive({ calculation, repository })).status, "no_sales");
  assert.equal(repository.rows.size, 0);
  assert.equal(repository.creates, 0);
});

test("manual and automatic sales incentives are classified separately but both affect payout", () => {
  const rows = [
    { kind: "incentive" as const, amount: 100_000, sourceType: "manual" },
    { kind: "incentive" as const, amount: 174_600, sourceType: "sales_menu_incentive" },
    { kind: "penalty" as const, amount: 20_000, sourceType: "manual" },
  ];
  const manual = calculateManualAdjustmentTotals(rows);
  const automatic = calculateSalesMenuIncentiveTotals(rows);
  assert.equal(manual.manualIncentiveAmount, 100_000);
  assert.equal(manual.manualPenaltyAmount, 20_000);
  assert.equal(automatic.salesMenuIncentiveAmount, 174_600);
  const payout = calculatePayrollPayoutAmounts({ automaticPreInsuranceAmount: 1_000_000, manualIncentiveAmount: manual.manualIncentiveAmount + automatic.salesMenuIncentiveAmount, manualPenaltyAmount: manual.manualPenaltyAmount, employeeInsuranceDeductionAmount: 50_000, employeePitDeductionAmount: 10_000, advanceAmount: 0 });
  assert.equal(payout.preInsurancePayoutAmount, 1_254_600);
  assert.equal(payout.netPayoutAmount, 1_194_600);
});

test("monthly API, payroll overview, readonly KO/VI UI, cron, and schema source contract are wired", () => {
  const monthly = read("app/api/admin/sales/monthly/route.ts");
  const overviewServer = read("lib/payroll/overview-server.ts");
  const overview = read("lib/payroll/overview.ts");
  const card = read("components/payroll/CompensationCard.tsx");
  const adjustmentRoute = read("app/api/admin/payroll/adjustments/route.ts");
  const migration = read("supabase/migrations/20260928122112_allow_payroll_sales_menu_incentive_source.sql");
  const crons = JSON.parse(read("vercel.json")).crons as Array<{ path: string; schedule: string }>;
  assert.match(monthly, /import \{ buildMenuSales, MENU_SALES_RAW_JSON_SELECT, restoreMenuSalesRawJson \} from "@\/lib\/sales\/menu-sales"/);
  assert.doesNotMatch(monthly, /function buildMenuSales/);
  assert.match(overviewServer, /source_type,source_key/);
  assert.match(overview, /payrollAdjustmentIncentiveAmount=manualIncentiveAmount\+salesMenuIncentiveAmount/);
  assert.match(overview, /calculateAccountingTaxableCompensationAmount\(\{preInsurancePayoutAmount/);
  assert.match(card, /자동 판매 인센티브/);
  assert.match(card, /Thưởng doanh số menu tự động/);
  // Automatic sales incentives and ledger advances cannot be cancelled here; ordinary manual adjustments retain cancellation.
  assert.match(card, /!automaticSales && !ledgerAdvance && <button/);
  assert.match(adjustmentRoute, /\.eq\("source_type","manual"\)/);
  assert.match(migration, /source_type in \('manual', 'sales_menu_incentive'\)/);
  assert.deepEqual(crons.find((cron) => cron.path === "/api/cron/payroll-quyen-menu-incentive"), { path: "/api/cron/payroll-quyen-menu-incentive", schedule: "15 20 * * *" });
});

test("menu-sales raw_json key projection yields the same menu sales as the full document", () => {
  const base = { receipt_id: 1, parent_ref_detail_id: null, business_date: "2026-09-30", payment_status: 3, is_canceled: false, is_option: false, ref_detail_type: 1, mapping_status: "mapped", is_excluded: false };
  const full = [
    { ...base, id: 1, ref_detail_id: "P1", item_id: "beer", item_code: "B", item_name: "Beer", quantity: 2, final_amount: 100, raw_json: { CategoryName: "Drinks", Unrelated: "x".repeat(500) } },
    { ...base, id: 2, ref_detail_id: "O1", item_id: "ice", item_code: "I", item_name: "Ice", quantity: 1, final_amount: 10, raw_json: { ParentID: "P1", InventoryItemAdditionID: "add-ice" } },
    { ...base, id: 3, ref_detail_id: "O2", item_id: "x", item_code: "X", item_name: "Orphan", quantity: 1, final_amount: 5, raw_json: { ParentID: 404 } },
    { ...base, id: 4, ref_detail_id: "P2", item_id: "food", item_code: "F", item_name: "Food", quantity: 1, final_amount: 50, raw_json: null },
  ];
  // Mirrors PostgREST `raw_json->Key`: the jsonb value, or null when absent.
  const projected = full.map(({ raw_json, ...line }) => {
    const raw = (raw_json || {}) as Record<string, unknown>;
    return restoreMenuSalesRawJson({ ...line, raw_parent_id: raw.ParentID ?? null, raw_addition_id: raw.InventoryItemAdditionID ?? null, raw_category_name: raw.CategoryName ?? null });
  });
  const receipts = [receipt(1)];
  const products = [{ source: "cukcuk", pos_item_id: null, item_id: "food", item_code: "F", category_name: "Food" }];
  assert.deepEqual(buildMenuSales(receipts, projected, products, []), buildMenuSales(receipts, full, products, []));
  assert.doesNotMatch(MENU_SALES_RAW_JSON_SELECT, /(^|,)\s*raw_json\s*(,|$)/);
  for (const key of ["ParentID", "InventoryItemAdditionID", "CategoryName"]) assert.match(MENU_SALES_RAW_JSON_SELECT, new RegExp(`raw_json->${key}(,|$)`));
  const server = read("lib/payroll/quyen-menu-sales-incentive-server.ts");
  assert.match(server, /is_excluded,\$\{MENU_SALES_RAW_JSON_SELECT\}`\)/);
  assert.match(server, /\(data \|\| \[\]\)\.map\(restoreMenuSalesRawJson\)/);
});

// ---- BABA-PAYROLL-INCENTIVE-02: 2026-11 rule (C5/J7/J8/E5 + CB2/CB4 allocation) ----

const NOV_56_NOTE = [
  "C5 - Khoai tây lát sốt kem: 20 bán lẻ | 3.000.000 ₫",
  "J7 - Gà xào phô mai: 12 bán lẻ + 5 combo CB4 | 4.736.154 ₫",
  "J8 - Mực xào cay: 8 bán lẻ + 10 combo CB2 | 4.723.291 ₫",
  "E5 - Salad trái cây: 44 bán lẻ | 7.040.000 ₫",
  "Tổng: 84 bán lẻ + 15 combo = 99 suất | 19.499.445 ₫",
  "Thưởng bán lẻ: 470.700 ₫; thưởng combo: 114.283 ₫",
  "Tổng thưởng: 584.983 ₫ (3%). Doanh số combo phân bổ theo tỷ lệ giá bán lẻ; làm tròn tổng tháng.",
  "Căn cứ: CB2 J8 270.000/790.000; CB4 J7 270.000/650.000. Chủ duyệt điều chỉnh tháng 11; giữ nguyên khóa nguồn v1.",
].join("\n");
const NOV_57 = {
  id: 57,
  amount: 767_409,
  reason: "Truy lĩnh thưởng doanh số tháng 9–10/2026 (3%)",
  note: [
    "Tháng 9: E5 47 suất / 225.600 ₫; CB2 (J8) 15 suất + CB4 (J7) 3 suất / 137.779 ₫. Tổng 363.379 ₫.",
    "Tháng 10: E5 54 suất / 259.200 ₫; CB2 (J8) 13 suất + CB4 (J7) 6 suất / 144.830 ₫. Tổng 404.030 ₫.",
    "Tổng truy lĩnh một lần: 767.409 ₫ (E5 484.800 ₫ + combo 282.609 ₫).",
    "Doanh số combo phân bổ theo tỷ lệ giá bán lẻ: CB2 270.000/790.000; CB4 J7 270.000/650.000. Chủ duyệt cộng vào lương tháng 11; không sửa lương đã trả T9–T10. Giữ khóa nguồn E5 ban đầu để tránh chi trùng.",
  ].join("\n"),
  sourceType: "manual",
  sourceKey: "quyen-e5-retro:2026-09:2026-10:2026-11:v1",
};

/** POS lines shaped like production 2026-11 (combos are single lines without components). */
function novemberFixture() {
  const receipts = [receipt(1, { business_date: "2026-11-15" }), receipt(2, { business_date: "2026-11-15", is_canceled: true }), receipt(3, { business_date: "2026-11-15", payment_status: 5 })];
  const lines: Array<Record<string, unknown>> = [];
  let id = 1;
  const add = (receiptId: number, itemCode: string, unitPrice: number, count: number, overrides: Record<string, unknown> = {}) => {
    for (let i = 0; i < count; i++) {
      lines.push(line(id, receiptId, itemCode, unitPrice, { business_date: "2026-11-15", unit_price: unitPrice, ...overrides }));
      id++;
    }
  };
  add(1, "C5", 150_000, 20);
  add(1, "J7", 270_000, 12);
  // Option attributed to its J7 parent (production J7 options total 250,000).
  lines.push(line(id++, 1, "OPTJ7", 250_000, { business_date: "2026-11-15", parent_ref_detail_id: lines.find((row) => row.item_code === "J7")!.ref_detail_id, is_option: true, ref_detail_type: 2, unit_price: 50_000 }));
  add(1, "J8", 270_000, 8);
  add(1, "E5", 160_000, 44);
  add(1, "CB2", 750_000, 10);
  add(1, "CB4", 600_000, 5);
  // Never counted: excluded, cancelled receipt, cancelled payment status, other menus.
  add(1, "C5", 150_000, 2, { is_excluded: true });
  add(1, "CB2", 750_000, 1, { is_excluded: true });
  add(2, "J7", 270_000, 3);
  add(3, "CB4", 600_000, 2, { payment_status: 5 });
  add(1, "CB1", 690_000, 1);
  return { receipts, lines: lines as never[] };
}

function novemberCalculation() {
  const { receipts, lines } = novemberFixture();
  const menuSales = buildMenuSales(receipts, lines, [], []);
  return calculateQuyenMenuSalesIncentive("2026-11", menuSales.items, { priceObservations: collectQuyenIncentivePriceObservations(receipts, lines) });
}

test("2026-11 reproduces the approved #56 amounts: single 470,700 + combo 114,283 = 584,983", () => {
  const calculation = novemberCalculation();
  assert.equal(calculation.ruleVersion, "2026-11");
  assert.deepEqual(calculation.reviewIssues, []);
  const byCode = Object.fromEntries(calculation.items.map((item) => [item.itemCode, item]));
  assert.equal(byCode.C5.singleQuantity, 20);
  assert.equal(byCode.J7.singleQuantity, 12);
  assert.equal(byCode.J7.singleAmount, 3_490_000);
  assert.deepEqual(byCode.J7.combos.map(({ comboCode, quantity }) => ({ comboCode, quantity })), [{ comboCode: "CB4", quantity: 5 }]);
  assert.equal(byCode.J8.singleQuantity, 8);
  assert.deepEqual(byCode.J8.combos.map(({ comboCode, quantity }) => ({ comboCode, quantity })), [{ comboCode: "CB2", quantity: 10 }]);
  assert.equal(byCode.E5.singleQuantity, 44);
  assert.equal(calculation.singleQuantity, 84);
  assert.equal(calculation.comboQuantity, 15);
  assert.equal(calculation.singleIncentiveAmount, 470_700);
  assert.equal(calculation.comboIncentiveAmount, 114_283);
  assert.equal(calculation.incentiveAmount, 584_983);
  assert.equal(calculation.reason, "Thưởng doanh số tháng 11/2026 (3%)");
  assert.equal(calculation.sourceKey, "quyen-menu-sales-incentive:2026-11:v1");
  // Generated note is exactly the approved #56 note without the approver's trailing sentence.
  assert.ok(NOV_56_NOTE.startsWith(calculation.note));
  assert.equal(NOV_56_NOTE.slice(calculation.note.length), " Chủ duyệt điều chỉnh tháng 11; giữ nguyên khóa nguồn v1.");
  // Retro included total
  assert.equal(calculation.incentiveAmount + NOV_57.amount, 1_352_392);
});

test("re-running 2026-11 leaves the approved #56 row unchanged and never touches #57", async () => {
  const repository = new MemoryRepository();
  repository.rows.set("sales_menu_incentive:quyen-menu-sales-incentive:2026-11:v1", { id: 56, amount: 584_983, businessDate: "2026-11-30", reason: "Thưởng doanh số tháng 11/2026 (3%)", note: NOV_56_NOTE, cancelledAt: null });
  repository.rows.set(`manual:${NOV_57.sourceKey}`, { id: 57, amount: NOV_57.amount, businessDate: "2026-11-30", reason: NOV_57.reason, note: NOV_57.note, cancelledAt: null });
  const before = JSON.stringify(Array.from(repository.rows.entries()));
  for (let run = 0; run < 3; run++) {
    const result = await syncQuyenMenuSalesIncentive({ calculation: novemberCalculation(), repository });
    assert.equal(result.status, "unchanged");
  }
  assert.equal(repository.creates, 0);
  assert.equal(repository.updates, 0);
  assert.equal(JSON.stringify(Array.from(repository.rows.entries())), before);
  assert.ok(repository.touchedKeys.every((key) => key === "sales_menu_incentive:quyen-menu-sales-incentive:2026-11:v1"));
});

test("same-month re-run creates exactly one row and a paid month stays locked", async () => {
  const repository = new MemoryRepository();
  assert.equal((await syncQuyenMenuSalesIncentive({ calculation: novemberCalculation(), repository })).status, "created");
  assert.equal((await syncQuyenMenuSalesIncentive({ calculation: novemberCalculation(), repository })).status, "unchanged");
  assert.equal(repository.rows.size, 1);
  repository.paid = true;
  const changed = calculateQuyenMenuSalesIncentive("2026-11", [menuItem("E5", 50, 8_000_000)]);
  assert.equal((await syncQuyenMenuSalesIncentive({ calculation: changed, repository })).status, "locked");
  assert.equal(repository.creates, 1);
  assert.equal(repository.updates, 0);
});

test("legacy Sep/Oct months keep the paid rule and reproduce #19/#38 text exactly", () => {
  const sep = calculateQuyenMenuSalesIncentive("2026-09", [menuItem("C5", 10, 1_500_000), menuItem("J7", 15, 4_450_000), menuItem("J8", 9, 2_430_000), menuItem("E5", 47, 7_520_000), menuItem("CB2", 15, 11_250_000)]);
  assert.equal(sep.ruleVersion, "2026-09");
  assert.equal(sep.incentiveAmount, 251_400);
  assert.equal(sep.reason, "Quyen C5/J7/J8 메뉴 판매 인센티브 3%");
  assert.equal(sep.note, "C5: 10개 / 1,500,000 VND\nJ7: 15개 / 4,450,000 VND\nJ8: 9개 / 2,430,000 VND\n합계: 34개 / 8,380,000 VND\n비율: 3%\n인센티브: 251,400 VND");
  const oct = calculateQuyenMenuSalesIncentive("2026-10", [menuItem("C5", 16, 2_400_000), menuItem("J7", 14, 3_880_000), menuItem("J8", 11, 2_970_000), menuItem("CB4", 6, 3_600_000)]);
  assert.equal(oct.incentiveAmount, 277_500);
});

test("combo allocation uses actual discounted sales and attributed options; single/combo never double count", () => {
  const receipts = [receipt(1, { business_date: "2026-12-05" })];
  const lines = [
    // CB2 discounted to 700,000; CB4 two units with a 20,000 option on the combo.
    line(1, 1, "CB2", 700_000, { business_date: "2026-12-05", unit_price: 750_000 }),
    line(2, 1, "CB4", 1_200_000, { business_date: "2026-12-05", unit_price: 600_000, quantity: 2 }),
    line(3, 1, "OPT", 20_000, { business_date: "2026-12-05", parent_ref_detail_id: "L2", is_option: true, ref_detail_type: 2, unit_price: 20_000 }),
    line(4, 1, "J8", 270_000, { business_date: "2026-12-05", unit_price: 270_000 }),
  ] as never[];
  const menuSales = buildMenuSales(receipts, lines, [], []);
  const calculation = calculateQuyenMenuSalesIncentive("2026-12", menuSales.items, { priceObservations: collectQuyenIncentivePriceObservations(receipts, lines) });
  const j8 = calculation.items.find((item) => item.itemCode === "J8")!;
  const j7 = calculation.items.find((item) => item.itemCode === "J7")!;
  assert.equal(j8.singleQuantity, 1);
  assert.equal(j8.singleAmount, 270_000);
  assert.equal(j8.combos[0].quantity, 1);
  assert.ok(Math.abs(j8.combos[0].allocatedAmount - 700_000 * 270 / 790) < 1e-6);
  assert.equal(j7.singleQuantity, 0);
  assert.equal(j7.combos[0].quantity, 2);
  assert.ok(Math.abs(j7.combos[0].allocatedAmount - 1_220_000 * 270 / 650) < 1e-6);
  const expectedTotal = 270_000 + 700_000 * 270 / 790 + 1_220_000 * 270 / 650;
  assert.equal(calculation.incentiveAmount, Math.round(expectedTotal * 0.03));
  assert.equal(calculation.singleIncentiveAmount + calculation.comboIncentiveAmount, calculation.incentiveAmount);
  assert.equal(calculation.reason, "Thưởng doanh số tháng 12/2026 (3%)");
});

test("combo or component price change stops the write instead of guessing a composition", async () => {
  const receipts = [receipt(1, { business_date: "2026-12-05" })];
  const changedCombo = [line(1, 1, "CB2", 800_000, { business_date: "2026-12-05", unit_price: 800_000 })] as never[];
  const comboCalc = calculateQuyenMenuSalesIncentive("2026-12", buildMenuSales(receipts, changedCombo, [], []).items, { priceObservations: collectQuyenIncentivePriceObservations(receipts, changedCombo) });
  assert.deepEqual(comboCalc.reviewIssues, ["COMBO_PRICE_CHANGED:CB2:800000"]);
  const changedComponent = [line(1, 1, "J7", 290_000, { business_date: "2026-12-05", unit_price: 290_000 })] as never[];
  const componentCalc = calculateQuyenMenuSalesIncentive("2026-12", buildMenuSales(receipts, changedComponent, [], []).items, { priceObservations: collectQuyenIncentivePriceObservations(receipts, changedComponent) });
  assert.deepEqual(componentCalc.reviewIssues, ["COMPONENT_PRICE_CHANGED:J7:290000"]);
  // Option lines and excluded lines are not price evidence.
  const optionOnly = [line(1, 1, "J7", 50_000, { business_date: "2026-12-05", unit_price: 50_000, is_option: true, ref_detail_type: 2, parent_ref_detail_id: "X" }), line(2, 1, "CB2", 800_000, { business_date: "2026-12-05", unit_price: 800_000, is_excluded: true })] as never[];
  assert.deepEqual(collectQuyenIncentivePriceObservations(receipts, optionOnly), []);

  const repository = new MemoryRepository();
  const result = await syncQuyenMenuSalesIncentive({ calculation: comboCalc, repository });
  assert.equal(result.status, "review_required");
  assert.equal(repository.creates + repository.updates, 0);
  assert.deepEqual(repository.resolved, []);
});

test("rule history is append-only and every combo share is within its regular total", () => {
  const ids = QUYEN_INCENTIVE_RULE_VERSIONS.map((version) => version.effectiveFromMonth);
  assert.deepEqual(ids, [...ids].sort());
  const nov = resolveQuyenIncentiveRuleVersion("2026-11");
  assert.deepEqual(nov.combos.map((combo) => [combo.comboCode, combo.listUnitPrice, combo.normalTotalPrice, combo.components.map((c) => `${c.itemCode}:${c.normalUnitPrice}`).join()]), [
    ["CB2", 750_000, 790_000, "J8:270000"],
    ["CB4", 600_000, 650_000, "J7:270000"],
  ]);
});

test("display rounding parts always add up to the rounded total", () => {
  assert.deepEqual(allocateRoundedTotal(10, [3.4, 3.3, 3.3]), [4, 3, 3]);
  assert.deepEqual(allocateRoundedTotal(584_983, [470_700, 114_283.35]), [470_700, 114_283]);
  const parts = [0.5, 0.5, 0.5, 0.5];
  assert.equal(allocateRoundedTotal(2, parts).reduce((a, b) => a + b, 0), 2);
});

test("compact UI parser: #56 sales rows, #57 retro months, legacy KO note, and unknown text is preserved", () => {
  const nov56 = buildSalesIncentiveDisplay({ amount: 584_983, reason: "Thưởng doanh số tháng 11/2026 (3%)", note: NOV_56_NOTE, sourceType: "sales_menu_incentive", sourceKey: "quyen-menu-sales-incentive:2026-11:v1" })!;
  assert.equal(nov56.kind, "sales");
  assert.equal(nov56.ratePercent, 3);
  assert.deepEqual(nov56.rows.map((row) => [row.code, row.name, row.singleQuantity, row.combos.map((c) => `${c.quantity}${c.comboCode}`).join(), row.salesAmount]), [
    ["C5", "Khoai tây lát sốt kem", 20, "", 3_000_000],
    ["J7", "Gà xào phô mai", 12, "5CB4", 4_736_154],
    ["J8", "Mực xào cay", 8, "10CB2", 4_723_291],
    ["E5", "Salad trái cây", 44, "", 7_040_000],
  ]);
  assert.equal(nov56.rows.reduce((sum, row) => sum + (row.incentiveAmount ?? 0), 0), 584_983);
  assert.equal(nov56.totalSalesAmount, 19_499_445);
  assert.equal(nov56.singleQuantity, 84);
  assert.equal(nov56.comboQuantity, 15);
  assert.equal(nov56.extraLines.length, 2);
  assert.match(nov56.extraLines.join("\n"), /Chủ duyệt điều chỉnh tháng 11/);
  assert.equal(salesIncentiveTitle(nov56, "vi"), "🎁 Thưởng doanh số (3%)");
  assert.equal(salesIncentiveTitle(nov56, "ko"), "🎁 판매 인센티브 (3%)");
  assert.equal(salesIncentiveSummary(nov56, "ko"), "단품 84 · 콤보 15 · 합계 99개");
  assert.equal(salesIncentiveSummary(nov56, "vi"), "Bán lẻ 84 · Combo 15 · Tổng 99 suất");

  const retro = buildSalesIncentiveDisplay(NOV_57)!;
  assert.equal(retro.kind, "retro");
  assert.deepEqual(retro.retroMonths.map((month) => [month.month, month.totalAmount, month.segments.map((s) => `${s.label}=${s.amount}`)]), [
    [9, 363_379, ["E5 47 suất=225600", "CB2 (J8) 15 suất + CB4 (J7) 3 suất=137779"]],
    [10, 404_030, ["E5 54 suất=259200", "CB2 (J8) 13 suất + CB4 (J7) 6 suất=144830"]],
  ]);
  assert.equal(retro.extraLines.length, 2);
  assert.equal(salesIncentiveTitle(retro, "vi"), "🧾 Truy lĩnh T9–T10");
  assert.equal(salesIncentiveTitle(retro, "ko"), "🧾 소급 인센티브 9–10월");
  assert.equal(salesIncentiveSummary(retro, "ko"), "소급 대상: 9월 · 10월");

  const legacy = buildSalesIncentiveDisplay({ amount: 251_400, reason: "Quyen C5/J7/J8 메뉴 판매 인센티브 3%", note: "C5: 10개 / 1,500,000 VND\nJ7: 15개 / 4,450,000 VND\nJ8: 9개 / 2,430,000 VND\n합계: 34개 / 8,380,000 VND\n비율: 3%\n인센티브: 251,400 VND", sourceType: "sales_menu_incentive", sourceKey: "quyen-menu-sales-incentive:2026-09:v1" })!;
  assert.equal(legacy.rows.length, 3);
  assert.equal(legacy.rows.reduce((sum, row) => sum + (row.incentiveAmount ?? 0), 0), 251_400);
  assert.equal(legacy.totalSalesAmount, 8_380_000);
  assert.deepEqual(legacy.extraLines, []);

  const odd = buildSalesIncentiveDisplay({ amount: 1_000, reason: "free text", note: "nội dung khác\nC5 something", sourceType: "sales_menu_incentive", sourceKey: null })!;
  assert.deepEqual(odd.rows, []);
  assert.deepEqual(odd.extraLines, ["nội dung khác", "C5 something"]);
  // Plain manual incentives keep the existing row rendering.
  assert.equal(buildSalesIncentiveDisplay({ amount: 1, reason: "x", note: null, sourceType: "manual", sourceKey: null }), null);
});

test("incentive UI keeps the modal contract and adds a read-only latest-sales check", () => {
  const card = read("components/payroll/CompensationCard.tsx");
  const checkRoute = read("app/api/admin/payroll/sales-incentive-check/route.ts");
  assert.match(card, /<SalesIncentiveItem key=\{item\.id\}/);
  assert.match(card, /aria-expanded=\{open\}/);
  assert.match(card, /useState\(false\);const detailId=useId\(\)/);
  assert.match(card, /\/api\/admin\/payroll\/sales-incentive-check\?month=/);
  assert.match(checkRoute, /requirePayrollActor/);
  assert.doesNotMatch(checkRoute, /\.(insert|update|delete|upsert)\(/);
  assert.doesNotMatch(read("lib/payroll/quyen-menu-sales-incentive-server.ts").split("export async function previewQuyenMenuSalesIncentive")[1], /createAdjustment|updateAdjustment/);
});

// ---- BABA-PAYROLL-INCENTIVE-02-FINAL: POS catalog Children composition check ----

const child = (code: string, unitPrice: number, quantity = 1, isActive = true) => ({ code, quantity, unitPrice, isActive });
/** Production pos_products Children as of 2026-12-01 (item_type 4, cukcuk). */
function currentCatalog() {
  return [
    { itemCode: "CB1", isActive: true, children: [child("A5", 280_000), child("B1", 190_000), child("F5", 90_000)] },
    { itemCode: "CB2", isActive: true, children: [child("E3", 270_000), child("J8", 270_000), child("A4", 250_000)] },
    { itemCode: "CB3", isActive: true, children: [child("F4", 160_000), child("E4", 270_000), child("J9", 350_000)] },
    { itemCode: "CB4", isActive: true, children: [child("J7", 270_000), child("E2", 270_000), child("D6", 110_000)] },
    { itemCode: "CB2-OLD", isActive: false, children: [child("J3", 400_000), child("J5", 300_000)] },
    { itemCode: "CB5", isActive: false, children: [child("B2", 200_000), child("A4", 250_000)] },
  ];
}
function novemberWithCatalog(catalog: ReturnType<typeof currentCatalog>) {
  const { receipts, lines } = novemberFixture();
  return calculateQuyenMenuSalesIncentive("2026-11", buildMenuSales(receipts, lines, [], []).items, { priceObservations: collectQuyenIncentivePriceObservations(receipts, lines), comboCatalog: catalog });
}

test("current POS catalog matches the 2026-11 rule; #56 amounts and note stay unchanged", async () => {
  const calculation = novemberWithCatalog(currentCatalog());
  assert.deepEqual(calculation.reviewIssues, []);
  assert.equal(calculation.incentiveAmount, 584_983);
  assert.ok(NOV_56_NOTE.startsWith(calculation.note));
  const repository = new MemoryRepository();
  repository.rows.set("sales_menu_incentive:quyen-menu-sales-incentive:2026-11:v1", { id: 56, amount: 584_983, businessDate: "2026-11-30", reason: calculation.reason, note: NOV_56_NOTE, cancelledAt: null });
  assert.equal((await syncQuyenMenuSalesIncentive({ calculation, repository })).status, "unchanged");
  assert.equal(repository.creates + repository.updates, 0);
  // Rule snapshot is internally consistent with its allocation basis.
  for (const combo of resolveQuyenIncentiveRuleVersion("2026-11").combos) {
    assert.equal(combo.children.reduce((sum, c) => sum + c.unitPrice * c.quantity, 0), combo.normalTotalPrice);
  }
});

test("same selling price but changed composition, child quantity or child price -> review_required, nothing written", async () => {
  const swapped = currentCatalog();
  swapped[1].children[2] = child("A5", 250_000); // A4 -> A5, CB2 price unchanged
  const qty = currentCatalog();
  qty[3].children[0] = child("J7", 270_000, 2);
  const price = currentCatalog();
  price[1].children[1] = child("J8", 290_000); // allocation basis price changed
  const added = currentCatalog();
  added[3].children.push(child("O2", 30_000));
  const deactivated = currentCatalog();
  deactivated[3].children[2] = child("D6", 110_000, 1, false);
  for (const [catalog, issue] of [[swapped, "COMBO_COMPOSITION_CHANGED:CB2"], [qty, "COMBO_COMPOSITION_CHANGED:CB4"], [price, "COMBO_COMPOSITION_CHANGED:CB2"], [added, "COMBO_COMPOSITION_CHANGED:CB4"], [deactivated, "COMBO_COMPOSITION_CHANGED:CB4"]] as const) {
    const calculation = novemberWithCatalog(catalog as ReturnType<typeof currentCatalog>);
    assert.deepEqual(calculation.reviewIssues, [issue]);
    const repository = new MemoryRepository();
    assert.equal((await syncQuyenMenuSalesIncentive({ calculation, repository })).status, "review_required");
    assert.equal(repository.creates + repository.updates, 0);
  }
});

test("a combo with an incentive menu that is not in the policy is flagged instead of settling without it", () => {
  const withNew = currentCatalog();
  withNew.push({ itemCode: "CB6", isActive: true, children: [child("E5", 160_000), child("O2", 30_000)] });
  assert.deepEqual(novemberWithCatalog(withNew).reviewIssues, ["COMBO_NOT_IN_POLICY:CB6"]);
  // Inactive and unsold: ignored. Inactive but sold this month: flagged.
  const inactive = currentCatalog();
  inactive.push({ itemCode: "CB7", isActive: false, children: [child("J8", 270_000)] });
  assert.deepEqual(novemberWithCatalog(inactive).reviewIssues, []);
  const version = resolveQuyenIncentiveRuleVersion("2026-11");
  assert.deepEqual(findQuyenComboCatalogIssues(version, inactive, new Set(["CB7"])), ["COMBO_NOT_IN_POLICY:CB7"]);
  // Rule combo removed from the active catalog: flagged only when it was sold.
  const missing = currentCatalog().filter((entry) => entry.itemCode !== "CB4");
  assert.deepEqual(findQuyenComboCatalogIssues(version, missing, new Set()), []);
  assert.deepEqual(findQuyenComboCatalogIssues(version, missing, new Set(["CB4"])), ["COMBO_CATALOG_MISSING:CB4"]);
  const duplicated = [...currentCatalog(), { itemCode: "CB2", isActive: true, children: [child("E3", 270_000), child("J8", 270_000), child("A4", 250_000)] }];
  assert.deepEqual(findQuyenComboCatalogIssues(version, duplicated, new Set()), ["COMBO_CATALOG_AMBIGUOUS:CB2"]);
});

test("today's catalog never re-judges a month governed by an older rule (no retroactive change)", () => {
  const changed = currentCatalog();
  changed[3].children[0] = child("J7", 300_000);
  changed.push({ itemCode: "CB6", isActive: true, children: [child("C5", 150_000)] });
  const sep = calculateQuyenMenuSalesIncentive("2026-09", [menuItem("C5", 10, 1_500_000), menuItem("J7", 15, 4_450_000), menuItem("J8", 9, 2_430_000)], { comboCatalog: changed });
  assert.deepEqual(sep.reviewIssues, []);
  assert.equal(sep.incentiveAmount, 251_400);
  // The rule snapshot itself is not refreshed from the catalog.
  assert.equal(resolveQuyenIncentiveRuleVersion("2026-11").combos.find((c) => c.comboCode === "CB4")!.children[0].unitPrice, 270_000);
});

test("server reads combo Children with the shared catalog reader only inside the existing job/check paths", () => {
  const server = read("lib/payroll/quyen-menu-sales-incentive-server.ts");
  assert.match(server, /import \{ extractProductChildren, type PosProductRow \} from "@\/lib\/pos\/mapping-catalog"/);
  assert.match(server, /\.from\("pos_products"\)[\s\S]*?\.eq\("item_type", 4\)/);
  assert.match(server, /calculateQuyenMenuSalesIncentive\(month, menuSales\.items, \{ priceObservations, comboCatalog \}\)/);
  assert.doesNotMatch(server.split("async function loadComboCatalog")[1].split("async function calculateMonth")[0], /\.(insert|update|upsert|delete)\(/);
  const crons = JSON.parse(read("vercel.json")).crons as Array<{ path: string }>;
  assert.equal(crons.filter((cron) => cron.path.includes("quyen")).length, 1);
});
