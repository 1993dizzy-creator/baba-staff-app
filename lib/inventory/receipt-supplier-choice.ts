// BABA-NOTIFICATION-FINAL-QA-FIX-02: the supplier choice of the receipt edit, from the answer of the item GET. Pure.
import type { PartnerSelectOption } from "../partners/select-options";
import { partnerNameKey } from "../partners/duplicate-partner.ts";
import type { SupplierRef } from "./default-supplier.ts";

export type ReceiptSupplierAlias = { id: number; supplierName: string; status: "pending" | "linked" | "ignored"; /** An active partner has this name: that partner is chosen instead. */ registered?: boolean };
type Lists = { partners: readonly PartnerSelectOption[]; aliases: readonly ReceiptSupplierAlias[] };

const key = (name: string | null | undefined) => String(name ?? "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();

/** null = not a complete answer: nothing may be chosen from it. */
export function receiptSuppliers(json: unknown): { partners: PartnerSelectOption[]; aliases: ReceiptSupplierAlias[]; itemSupplier: SupplierRef } | null {
  const body = json as { ok?: unknown; data?: { supplier?: string | null; supplier_partner_id?: number | null }[]; supplierPartners?: PartnerSelectOption[]; supplierAliases?: ReceiptSupplierAlias[] } | null;
  const item = body?.ok === true ? body.data?.[0] : null;
  if (!item || !Array.isArray(body?.supplierPartners) || !Array.isArray(body.supplierAliases)) return null;
  const active = new Set(body.supplierPartners.filter((partner) => partner.isActive !== false).map((partner) => partnerNameKey(partner.name)));
  return { partners: body.supplierPartners, aliases: body.supplierAliases.map((alias) => (active.has(partnerNameKey(alias.supplierName)) ? { ...alias, registered: true } : alias)),
    itemSupplier: { name: item.supplier ?? null, partnerId: item.supplier_partner_id ?? null } };
}

/** The entry behind partner:{id} / alias:{id}. null = keep the present supplier, or no longer there. */
export function findReceiptSupplier(lists: Lists, value: string): { kind: "partner" | "alias"; id: number; name: string; partnerId: number | null } | null {
  const match = /^(partner|alias):([1-9]\d*)$/.exec(value);
  if (!match) return null;
  const id = Number(match[2]);
  if (match[1] === "partner") {
    const partner = lists.partners.find((entry) => entry.id === id && entry.isActive !== false);
    return partner ? { kind: "partner", id, name: partner.name, partnerId: id } : null;
  }
  const alias = lists.aliases.find((entry) => Number(entry.id) === id && entry.status === "pending" && !entry.registered);
  return alias ? { kind: "alias", id, name: alias.supplierName, partnerId: null } : null;
}

/** What is said beside a supplier that is not a registered partner; null = registered, or no supplier. */
export function receiptSupplierStatus(supplier: SupplierRef, aliases: readonly ReceiptSupplierAlias[], vi: boolean): string | null {
  if (supplier.partnerId !== null || !key(supplier.name)) return null;
  const alias = aliases.find((entry) => key(entry.supplierName) === key(supplier.name));
  if (alias?.status === "linked") return null;
  return alias?.status === "pending" ? (vi ? "Chờ đăng ký" : "등록대기") : vi ? "Chưa đăng ký" : "미등록";
}
