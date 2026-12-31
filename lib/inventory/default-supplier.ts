// BABA-NOTIFICATION-FINAL-QA-FIX-01: a corrected receipt and the item's default supplier stay separate. This decides whether
// the default may follow the receipt when the user asked for it in the same edit. Pure: the caller reads and writes.
export type SupplierRef = { name: string | null; partnerId: number | null };
export type LaterItemLog = { id: number; reason: string | null; source: string | null; change_quantity: number | string | null; correction_of_inventory_log_id: number | null;
  prev_supplier: string | null; new_supplier: string | null };
/** changed: written. newer_receipt / edited_elsewhere / receipt_changed: left as it is, on purpose. failed: not known to be saved. */
export type DefaultSupplierResult = "changed" | "newer_receipt" | "edited_elsewhere" | "receipt_changed" | "failed";

const key = (name: string | null | undefined) => String(name ?? "").normalize("NFC").trim().toLowerCase();
export const sameSupplier = (left: SupplierRef, right: SupplierRef) => key(left.name) === key(right.name) && (left.partnerId ?? null) === (right.partnerId ?? null);

/**
 * The default is still the one this receipt brought: null = it may be changed. FIX-02: the item must have been read BEFORE the
 * logs. Every stock write changes inventory.updated_at in the transaction of its log, so what was committed before the item was
 * read is in the logs, and what came after it is refused by the writer, which compares the item under its row lock.
 */
export function defaultSupplierBlock(input: {
  /** The default now, after the receipt was saved. */ item: SupplierRef;
  /** The supplier of the receipt before this edit. */ previous: SupplierRef;
  /** Every log of the item written after the receipt, read after the item. */ later: readonly LaterItemLog[];
  /** The receipt and the log this very edit wrote: still its latest state. */ rootId: number; editedLogId: number;
}): Extract<DefaultSupplierResult, "newer_receipt" | "edited_elsewhere" | "receipt_changed"> | null {
  const own = input.later.filter((log) => Number(log.correction_of_inventory_log_id) === input.rootId).map((log) => Number(log.id));
  if (!own.length || Math.max(...own) !== input.editedLogId) return "receipt_changed";
  if (!key(input.previous.name) || !sameSupplier(input.item, input.previous)) return "edited_elsewhere";
  if (input.later.some((log) => log.reason === "purchase" && log.correction_of_inventory_log_id === null && Number(log.change_quantity) > 0)) return "newer_receipt";
  // Somebody set the supplier of the item by hand since, whatever the reason given, even if it is this very name again.
  if (input.later.some((log) => log.correction_of_inventory_log_id === null && (log.source === "edit_form" || log.source === "quick_save") && key(log.prev_supplier) !== key(log.new_supplier))) return "edited_elsewhere";
  return null;
}

/** The line about the default supplier; the receipt has its own line. */
export function defaultSupplierNotice(result: unknown, vi: boolean): string {
  const kept = vi ? "Nhà cung cấp mặc định: giữ nguyên" : "기본 거래처: 변경 안 함";
  switch (result) {
    case "changed": return vi ? "Nhà cung cấp mặc định: đã đổi." : "기본 거래처: 변경했습니다.";
    case "newer_receipt": return `${kept} ${vi ? "(có lô nhập mới hơn)" : "(이후 입고가 있음)"}`;
    case "edited_elsewhere": return `${kept} ${vi ? "(đã được sửa riêng hoặc vừa có thay đổi khác)" : "(따로 수정되었거나 다른 변경이 있었음)"}`;
    case "receipt_changed": return `${kept} ${vi ? "(lô nhập này vừa được sửa lại)" : "(이 입고가 다시 수정됨)"}`;
    default: return vi ? "Nhà cung cấp mặc định: chưa xác nhận được kết quả. Vui lòng kiểm tra mặt hàng." : "기본 거래처: 변경 결과를 확인하지 못했습니다. 품목에서 확인해 주세요.";
  }
}
