import { evaluateLines, metricOf, toManagedQuantity, type CostInventoryItem, type CostMenu } from "./menu-cost.ts";
import type { MenuDeduction } from "./menu-deduction.ts";
import { recipeQuantity } from "./recipe-quantity.ts";

export function menuConnection(menu: CostMenu, deduction: MenuDeduction) {
  if (menu.options.length || menu.children.length) return null;
  const { records, mapping, kegLinks } = deduction.target(menu, null);
  if (!kegLinks.length && !records.some((record) => !record.archived && record.type === "direct")) return null;

  const kind = kegLinks.length ? "keg" : "direct";
  const supported = deduction.statusFor(menu);
  const keg = kegLinks.length === 1 ? kegLinks[0] : undefined;
  const valid = supported === kind && (mapping?.targetType === undefined || mapping?.targetType === "product")
    && (kind !== "keg" || Boolean(keg && keg.quantity > 0 && Number.isFinite(keg.quantity)));
  const status = valid ? kind : supported === "unknown" ? "unknown" : "review";
  const direct = mapping?.type === "direct" ? mapping : undefined;
  return {
    kind, status, mapping, keg,
    inventoryItemId: kind === "keg" ? keg?.inventoryItemId : direct?.inventoryItemId,
    sourceQuantity: kind === "keg" ? keg?.quantity : direct?.sourceQuantity ?? direct?.multiplier,
    sourceUnit: kind === "keg" ? keg?.unit : direct?.sourceUnit,
    managedQuantity: kind === "direct" ? direct?.multiplier : null,
  } as const;
}

export const isKegItem = (item: CostInventoryItem) =>
  item.unit.trim().toLowerCase() === "keg" && item.contentUnit?.trim().toLowerCase() === "ml"
  && item.contentQuantity !== null && Number.isFinite(item.contentQuantity) && item.contentQuantity > 0;

export function connectionUnits(item: CostInventoryItem, kind: "direct" | "keg") {
  if (kind === "keg") return isKegItem(item) ? ["ml"] : [];
  const pack = item.contentUnit?.trim().toLowerCase();
  const content = item.contentQuantity != null && item.contentQuantity > 0
    ? pack === "ml" ? ["ml", "L"] : pack === "g" ? ["g", "kg"] : [] : [];
  return [...new Set([item.unit, ...content])].filter((unit) => unit.trim());
}

// Storage quantity for a product direct link. Cost estimates continue to use
// the unrounded source quantity and the existing cost engine.
export function directConnectionQuantity(quantity: number | string, unit: string, managedUnit: string, pack: number | string | null, packUnit: string | null) {
  const used = unit.trim().toLowerCase();
  const native = managedUnit.trim().toLowerCase();
  if (!used || !native) return null;
  const basis = packUnit?.trim().toLowerCase();
  const managedMetric = metricOf(native), packMetric = metricOf(basis);
  if (managedMetric && packMetric && Number(pack) > 0
    && (managedMetric.kind !== packMetric.kind || managedMetric.base !== packMetric.base * Number(pack))) return null;
  if (used === native) return recipeQuantity(quantity);
  const source = used === "l" ? "ml" : used === "kg" ? "g" : used;
  if ((basis !== "ml" && basis !== "g") || source !== basis) return null;
  const factor = used === "l" || used === "kg" ? 1000 : 1;
  return Number(quantity) > Number.MAX_SAFE_INTEGER / factor ? null : recipeQuantity(quantity, pack, factor);
}

export const formatDirectConnectionQuantity = (value: number) => value.toLocaleString("en-US", {
  minimumFractionDigits: Number.isInteger(value) ? 0 : 4, maximumFractionDigits: 4,
});

export function plainConnectionQuantity(value: number) {
  const [mantissa, exponent] = String(value).split("e");
  if (exponent === undefined) return mantissa;
  const [whole, fraction = ""] = mantissa.split(".");
  const digits = whole + fraction, decimal = whole.length + Number(exponent);
  if (decimal <= 0) return `0.${"0".repeat(-decimal)}${digits}`;
  if (decimal >= digits.length) return digits.padEnd(decimal, "0");
  return `${digits.slice(0, decimal)}.${digits.slice(decimal)}`;
}

export const ambiguousConnectionQuantity = (value: string) => /^\d{1,3},\d{3}$/.test(value.trim());

function normalizedConnectionQuantity(value: string) {
  const input = value.trim();
  if (ambiguousConnectionQuantity(input)) return null;
  if (/^\d*,\d+$/.test(input)) return input.replace(",", ".");
  if (/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(input) || /^\.\d+$/.test(input)) return input.replaceAll(",", "");
  return null;
}

// Match the whole input before interpreting separators or converting to a number.
export function connectionQuantity(value: string) {
  const input = normalizedConnectionQuantity(value);
  if (input === null) return null;
  const [whole, fraction = ""] = input.split(".");
  const decimal = fraction.replace(/0+$/, "");
  const canonical = (whole.replace(/^0+/, "") || "0") + (decimal ? `.${decimal}` : "");
  const parsed = Number(canonical);
  return Number.isFinite(parsed) && parsed > 0 && plainConnectionQuantity(parsed) === canonical ? parsed : null;
}

export function displayConnectionQuantity(value: string) {
  if (connectionQuantity(value) === null) return value;
  const [whole, fraction] = normalizedConnectionQuantity(value)!.split(".");
  return (whole || "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction === undefined ? "" : `.${fraction}`);
}

export function previewConnection(item: CostInventoryItem, quantity: number, unit: string, items: ReadonlyMap<number, CostInventoryItem>) {
  const managed = toManagedQuantity(quantity, unit, item);
  if (managed === null || !Number.isFinite(managed) || managed <= 0 || !item.isActive) return null;
  const { lines, total } = evaluateLines([{ inventoryItemId: item.id, quantity, unit }], items);
  if (lines[0]?.issue === "package_conflict") return null;
  return { managed, estimate: total !== null && Number.isFinite(total) ? total : null };
}

export function kegNameVolume(menu: CostMenu) {
  for (const name of [menu.name, menu.nameVi]) {
    const match = name?.match(/(?:^|[^\d.,])(\d+(?:\.\d+)?)\s*(?:cc|ml)\b/i);
    if (match) return Number(match[1]);
  }
  return null;
}
