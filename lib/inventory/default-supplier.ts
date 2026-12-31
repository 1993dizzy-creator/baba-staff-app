// BABA-NOTIFICATION-FINAL-QA-FIX-01: a corrected receipt and the item's default supplier stay separate. This decides whether
// the default may follow the receipt when the user asked for it in the same edit. Pure: the caller reads and writes.
export type SupplierRef = { name: string | null; partnerId: number | null };
export type LaterItemLog = { reason: string | null; source: string | null; change_quantity: number | string | null; correction_of_inventory_log_id: number | null;
  prev_supplier: string | null; new_supplier: string | null };
/** changed: written. newer_receipt / edited_elsewhere: left as it is, on purpose. failed: the result is not known to be saved. */
export type DefaultSupplierResult = "changed" | "newer_receipt" | "edited_elsewhere" | "failed";

const key = (name: string | null | undefined) => String(name ?? "").normalize("NFC").trim().toLowerCase();
export const sameSupplier = (left: SupplierRef, right: SupplierRef) => key(left.name) === key(right.name) && (left.partnerId ?? null) === (right.partnerId ?? null);

/** The default is still the one this receipt brought: null = it may be changed. */
export function defaultSupplierBlock(input: {
  /** The default now, after the receipt was saved. */ item: SupplierRef;
  /** The supplier of the receipt before this edit. */ previous: SupplierRef;
  /** Every log of the item written after the receipt. */ later: readonly LaterItemLog[];
}): Extract<DefaultSupplierResult, "newer_receipt" | "edited_elsewhere"> | null {
  if (!key(input.previous.name) || !sameSupplier(input.item, input.previous)) return "edited_elsewhere";
  if (input.later.some((log) => log.reason === "purchase" && log.correction_of_inventory_log_id === null && Number(log.change_quantity) > 0)) return "newer_receipt";
  // Somebody set the supplier of the item by hand since, even if it is this very name again.
  if (input.later.some((log) => log.reason !== "purchase" && (log.source === "edit_form" || log.source === "quick_save") && key(log.prev_supplier) !== key(log.new_supplier))) return "edited_elsewhere";
  return null;
}

export function defaultSupplierNotice(result: unknown, vi: boolean): string {
  if (result === "changed") return vi ? "Đã sửa lô nhập và đổi nhà cung cấp mặc định của mặt hàng." : "입고를 정정하고 품목 기본 거래처도 변경했습니다.";
  const saved = vi ? "Đã sửa lô nhập. " : "입고는 정정되었습니다. ";
  if (result === "newer_receipt") return saved + (vi ? "Nhà cung cấp mặc định giữ nguyên vì có lô nhập mới hơn." : "이후 입고가 있어 기본 거래처는 바꾸지 않았습니다.");
  if (result === "edited_elsewhere") return saved + (vi ? "Nhà cung cấp mặc định giữ nguyên vì đã được sửa riêng." : "기본 거래처가 따로 수정되어 있어 바꾸지 않았습니다.");
  return saved + (vi ? "Chưa xác nhận được việc đổi nhà cung cấp mặc định; vui lòng kiểm tra mặt hàng." : "기본 거래처 변경 결과는 확인하지 못했습니다. 품목에서 확인해 주세요.");
}
