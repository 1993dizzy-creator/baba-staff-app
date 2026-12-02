import { isCustomReceiptLine } from "./custom-receipt-line.ts";
import { getReceiptContentFingerprintCanonical, type ReceiptContentFingerprintInput } from "./inventory-deduction-fingerprint-core.ts";

type BaselineLine = {
  item_id: string | null; item_code: string | null; ref_detail_id: string | null;
  parent_ref_detail_id: string | null; quantity: number | string | null;
  is_option: boolean | null; is_excluded: boolean | null; is_canceled: boolean | null;
  ref_detail_type: number | null; inventory_item_type: number | null; raw_json: unknown;
};

/** Reconstruct the *old*, unmodified v2 input; never rewrite audit fingerprints. */
export function resolveCustomInventoryBaseline(value: unknown, current: ReceiptContentFingerprintInput) {
  if (!value || typeof value !== "object") return null;
  const baseline = value as { receipt?: { id: number; ref_id: string | null; source: string | null; payment_status: number | null; is_canceled: boolean | null }; lines?: BaselineLine[] };
  if (!baseline.receipt || !Array.isArray(baseline.lines)) return null;
  const old: ReceiptContentFingerprintInput = {
    receiptId: Number(baseline.receipt.id), refId: baseline.receipt.ref_id,
    source: baseline.receipt.source, paymentStatus: baseline.receipt.payment_status,
    isCanceled: baseline.receipt.is_canceled,
    lines: baseline.lines.map(line => {
      const raw = line.raw_json as Record<string, unknown> | null;
      const optionIdentity = ["InventoryItemAdditionID", "InventoryItemAdditionId", "AdditionID", "AdditionId", "OptionID", "OptionId", "additionId"]
        .map(key => raw?.[key]).find(value => typeof value === "string" && value.trim());
      return { itemId: line.item_id, itemCode: line.item_code,
        refDetailId: line.ref_detail_id, parentRefDetailId: line.parent_ref_detail_id,
        quantity: line.quantity, isOption: line.is_option, isExcluded: line.is_excluded,
        isCanceled: line.is_canceled, refDetailType: line.ref_detail_type,
        inventoryItemType: line.inventory_item_type, raw_json: line.raw_json,
        optionIdentity: typeof optionIdentity === "string" ? optionIdentity.trim() : null };
    }),
  };
  const inventoryInput = (input: ReceiptContentFingerprintInput) => ({ ...input,
    lines: input.lines.filter(line => !isCustomReceiptLine({
      ref_detail_type: line.refDetailType, inventory_item_type: line.inventoryItemType,
      parent_ref_detail_id: line.parentRefDetailId, item_id: line.itemId, item_code: line.itemCode,
      is_option: line.isOption, raw_json: (line as { raw_json?: unknown }).raw_json,
    })),
  });
  return getReceiptContentFingerprintCanonical(inventoryInput(old)) ===
    getReceiptContentFingerprintCanonical(inventoryInput(current)) ? old : null;
}
