/**
 * Read-only presentation of sales incentive adjustments in the payroll
 * incentive modal. The adjustment ledger only stores reason/note text (no
 * structured columns, no migration), so this parses the known note formats:
 *
 * - automatic rule 2026-11+ (VI):  "J7 - Gà xào phô mai: 12 bán lẻ + 5 combo CB4 | 4.736.154 ₫"
 * - automatic rule 2026-09 (KO):   "C5: 10개 / 1,500,000 VND"
 * - designated retro (manual):     "Tháng 9: E5 47 suất / 225.600 ₫; ... Tổng 363.379 ₫."
 *
 * Any line it does not fully understand is returned untouched in
 * `extraLines`, so the original text is never lost even if an operator
 * writes a different format. Nothing here affects payroll amounts.
 */

export type SalesIncentiveDisplayKind = "sales" | "retro";

export type SalesIncentiveDisplayRow = {
  code: string;
  name: string | null;
  singleQuantity: number;
  combos: Array<{ quantity: number; comboCode: string | null }>;
  salesAmount: number | null;
  /** Display share of the adjustment amount; rows always add up to it. */
  incentiveAmount: number | null;
};

export type SalesIncentiveRetroMonth = {
  month: number;
  segments: Array<{ label: string; amount: number | null }>;
  totalAmount: number | null;
};

export type SalesIncentiveDisplay = {
  kind: SalesIncentiveDisplayKind;
  ratePercent: number | null;
  rows: SalesIncentiveDisplayRow[];
  totalSalesAmount: number | null;
  singleQuantity: number;
  comboQuantity: number;
  retroMonths: SalesIncentiveRetroMonth[];
  extraLines: string[];
};

type AdjustmentLike = {
  amount: number;
  reason: string;
  note: string | null;
  sourceType: string;
  sourceKey: string | null;
};

const AMOUNT = String.raw`(\d{1,3}(?:[.,]\d{3})+|\d+)`;
const QTY = String.raw`(\d+(?:[.,]\d+)?)`;

function parseAmount(text: string) {
  const value = Number(text.replace(/[.,]/g, ""));
  return Number.isSafeInteger(value) ? value : null;
}

function parseQuantity(text: string) {
  const value = Number(text.replace(",", "."));
  return Number.isFinite(value) ? value : 0;
}

/** Designated retro incentive rows are manual rows carrying a `*-retro:` source key. */
export function isRetroSalesIncentive(adjustment: Pick<AdjustmentLike, "sourceType" | "sourceKey">) {
  return adjustment.sourceType === "manual" && /-retro:/i.test(adjustment.sourceKey ?? "");
}

export function isAutomaticSalesIncentive(adjustment: Pick<AdjustmentLike, "sourceType">) {
  return adjustment.sourceType === "sales_menu_incentive";
}

function parseRatePercent(...texts: Array<string | null>) {
  for (const text of texts) {
    const match = text?.match(/(\d+(?:[.,]\d+)?)\s*%/);
    if (match) return parseQuantity(match[1]);
  }
  return null;
}

/** Splits an integer total over fractional parts so the parts add up exactly. */
function allocate(total: number, parts: number[]) {
  const floors = parts.map((part) => Math.floor(part));
  let remainder = total - floors.reduce((sum, value) => sum + value, 0);
  const order = parts
    .map((part, index) => ({ index, fraction: part - Math.floor(part) }))
    .sort((left, right) => right.fraction - left.fraction || left.index - right.index);
  for (let i = 0; remainder > 0 && order.length > 0; i = (i + 1) % order.length, remainder--) floors[order[i].index] += 1;
  for (let i = order.length - 1; remainder < 0 && order.length > 0; i = (i - 1 + order.length) % order.length, remainder++) floors[order[i].index] -= 1;
  return floors;
}

const VI_ITEM = new RegExp(String.raw`^([A-Z]{1,3}\d{1,3})\s*-\s*(.+?):\s*${QTY}\s*bán lẻ((?:\s*\+\s*${QTY}\s*combo(?:\s+[A-Z]{1,3}\d{1,3})?)*)\s*\|\s*${AMOUNT}\s*₫\s*$`);
const VI_COMBO_PART = new RegExp(String.raw`\+\s*${QTY}\s*combo(?:\s+([A-Z]{1,3}\d{1,3}))?`, "g");
const VI_TOTAL = new RegExp(String.raw`^Tổng:\s*${QTY}\s*bán lẻ\s*\+\s*${QTY}\s*combo\s*=\s*${QTY}\s*suất\s*\|\s*${AMOUNT}\s*₫\s*$`);
const VI_SPLIT = new RegExp(String.raw`^Thưởng bán lẻ:\s*${AMOUNT}\s*₫;\s*thưởng combo:\s*${AMOUNT}\s*₫\s*$`);
const KO_ITEM = new RegExp(String.raw`^([A-Z]{1,3}\d{1,3}):\s*${QTY}개\s*/\s*${AMOUNT}\s*VND\s*$`);
const KO_TOTAL = new RegExp(String.raw`^합계:\s*${QTY}개\s*/\s*${AMOUNT}\s*VND\s*$`);
const KO_RATE = /^비율:\s*\d+(?:[.,]\d+)?%\s*$/;
const KO_INCENTIVE = new RegExp(String.raw`^인센티브:\s*${AMOUNT}\s*VND\s*$`);
const RETRO_MONTH = /^Tháng\s+(\d{1,2})\s*:\s*(.+)$/;

function parseSalesNote(adjustment: AdjustmentLike): SalesIncentiveDisplay {
  const rows: SalesIncentiveDisplayRow[] = [];
  const extraLines: string[] = [];
  let totalSalesAmount: number | null = null;
  let totalSingle: number | null = null;
  let totalCombo: number | null = null;
  for (const rawLine of (adjustment.note ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let match = line.match(VI_ITEM);
    if (match) {
      const combos = Array.from(match[4].matchAll(VI_COMBO_PART)).map((part) => ({ quantity: parseQuantity(part[1]), comboCode: part[2] ?? null }));
      rows.push({ code: match[1], name: match[2].trim(), singleQuantity: parseQuantity(match[3]), combos, salesAmount: parseAmount(match[match.length - 1]), incentiveAmount: null });
      continue;
    }
    match = line.match(KO_ITEM);
    if (match) {
      rows.push({ code: match[1], name: null, singleQuantity: parseQuantity(match[2]), combos: [], salesAmount: parseAmount(match[3]), incentiveAmount: null });
      continue;
    }
    match = line.match(VI_TOTAL);
    if (match) {
      totalSingle = parseQuantity(match[1]);
      totalCombo = parseQuantity(match[2]);
      totalSalesAmount = parseAmount(match[4]);
      continue;
    }
    match = line.match(KO_TOTAL);
    if (match) {
      totalSingle = parseQuantity(match[1]);
      totalCombo = 0;
      totalSalesAmount = parseAmount(match[2]);
      continue;
    }
    // Fully redundant with the rows/total above, so they are not repeated.
    if (VI_SPLIT.test(line) || KO_RATE.test(line) || KO_INCENTIVE.test(line)) continue;
    extraLines.push(line);
  }
  const ratePercent = parseRatePercent(adjustment.reason, adjustment.note);
  if (rows.length > 0 && ratePercent !== null && rows.every((row) => row.salesAmount !== null)) {
    const shares = allocate(adjustment.amount, rows.map((row) => (row.salesAmount as number) * ratePercent / 100));
    rows.forEach((row, index) => { row.incentiveAmount = shares[index]; });
  }
  const sumSingle = rows.reduce((sum, row) => sum + row.singleQuantity, 0);
  const sumCombo = rows.reduce((sum, row) => sum + row.combos.reduce((inner, combo) => inner + combo.quantity, 0), 0);
  return {
    kind: "sales",
    ratePercent,
    rows,
    totalSalesAmount: totalSalesAmount ?? (rows.length > 0 && rows.every((row) => row.salesAmount !== null) ? rows.reduce((sum, row) => sum + (row.salesAmount as number), 0) : null),
    singleQuantity: totalSingle ?? sumSingle,
    comboQuantity: totalCombo ?? sumCombo,
    retroMonths: [],
    extraLines,
  };
}

function parseRetroNote(adjustment: AdjustmentLike): SalesIncentiveDisplay {
  const retroMonths: SalesIncentiveRetroMonth[] = [];
  const extraLines: string[] = [];
  for (const rawLine of (adjustment.note ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(RETRO_MONTH);
    if (!match) {
      extraLines.push(line);
      continue;
    }
    let body = match[2].trim();
    let totalAmount: number | null = null;
    const total = body.match(new RegExp(String.raw`[.;]?\s*Tổng\s+${AMOUNT}\s*₫\.?\s*$`));
    if (total && total.index !== undefined) {
      totalAmount = parseAmount(total[1]);
      body = body.slice(0, total.index).trim();
    }
    const segments = body.split(/;\s*/).map((segment) => segment.trim()).filter(Boolean).map((segment) => {
      const amount = segment.match(new RegExp(String.raw`\s*/\s*${AMOUNT}\s*₫\s*\.?$`));
      return amount && amount.index !== undefined
        ? { label: segment.slice(0, amount.index).trim(), amount: parseAmount(amount[1]) }
        : { label: segment, amount: null };
    });
    retroMonths.push({ month: Number(match[1]), segments, totalAmount });
  }
  if (retroMonths.length === 0) {
    // Unknown wording: keep the original text visible, months from the reason if present.
    for (const month of (adjustment.reason.match(/tháng\s+(\d{1,2})\s*[–-]\s*(\d{1,2})/i) ?? []).slice(1)) {
      retroMonths.push({ month: Number(month), segments: [], totalAmount: null });
    }
  }
  return {
    kind: "retro",
    ratePercent: parseRatePercent(adjustment.reason, adjustment.note),
    rows: [],
    totalSalesAmount: null,
    singleQuantity: 0,
    comboQuantity: 0,
    retroMonths,
    extraLines,
  };
}

export function buildSalesIncentiveDisplay(adjustment: AdjustmentLike): SalesIncentiveDisplay | null {
  if (isAutomaticSalesIncentive(adjustment)) return parseSalesNote(adjustment);
  if (isRetroSalesIncentive(adjustment)) return parseRetroNote(adjustment);
  return null;
}

export function salesIncentiveTitle(display: SalesIncentiveDisplay, lang: "ko" | "vi") {
  const rate = display.ratePercent !== null ? ` (${display.ratePercent}%)` : "";
  if (display.kind === "sales") return lang === "vi" ? `🎁 Thưởng doanh số${rate}` : `🎁 판매 인센티브${rate}`;
  const months = display.retroMonths.map((month) => month.month);
  const range = months.length === 0
    ? ""
    : months.length === 1 ? String(months[0]) : `${months[0]}–${months[months.length - 1]}`;
  if (lang === "vi") return range ? `🧾 Truy lĩnh T${range.replace("–", "–T")}` : "🧾 Truy lĩnh";
  return range ? `🧾 소급 인센티브 ${range}월` : "🧾 소급 인센티브";
}

export function salesIncentiveSummary(display: SalesIncentiveDisplay, lang: "ko" | "vi") {
  if (display.kind === "retro") {
    const months = display.retroMonths.map((month) => month.month);
    if (months.length === 0) return lang === "vi" ? "Truy lĩnh theo chỉ định" : "지정 소급분";
    return lang === "vi"
      ? `Tháng áp dụng: ${months.map((month) => `T${month}`).join(" · ")}`
      : `소급 대상: ${months.map((month) => `${month}월`).join(" · ")}`;
  }
  const total = display.singleQuantity + display.comboQuantity;
  return lang === "vi"
    ? `Bán lẻ ${display.singleQuantity} · Combo ${display.comboQuantity} · Tổng ${total} suất`
    : `단품 ${display.singleQuantity} · 콤보 ${display.comboQuantity} · 합계 ${total}개`;
}
