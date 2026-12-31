import "server-only";
import { createHash } from "node:crypto";
import { supabaseServer } from "@/lib/supabase/server";
import { findDuplicatePartner } from "./duplicate-partner.ts";
import { judgeCandidate, receiptEvidence, recommendCandidate, supplierKey, type CandidateItem, type CandidateReceiptLog, type SupplierCandidate } from "./candidate-recommendation.ts";

/** PostgREST answers at most this many rows: a full answer may be cut, so it proves nothing. */
const MAX_ROWS = 1000;
function rows<T>({ data, error }: { data: T[] | null; error: unknown }): T[] {
  if (error || !data || data.length >= MAX_ROWS) throw new Error("SUPPLIER_CANDIDATE_READ");
  return data;
}
const LOG_COLUMNS = "id,item_id,reason,change_quantity,new_supplier,purchase_supplier_partner_id,correction_of_inventory_log_id";
type LogRow = { id: number; item_id: number | null; reason: string | null; change_quantity: number | string | null; new_supplier: string | null;
  purchase_supplier_partner_id: number | null; correction_of_inventory_log_id: number | null };
const toLog = (row: LogRow): CandidateReceiptLog => ({ id: Number(row.id), itemId: row.item_id === null ? null : Number(row.item_id), reason: row.reason,
  change: row.change_quantity === null ? null : Number(row.change_quantity), supplier: row.new_supplier,
  partnerId: row.purchase_supplier_partner_id === null ? null : Number(row.purchase_supplier_partner_id),
  rootId: row.correction_of_inventory_log_id === null ? null : Number(row.correction_of_inventory_log_id) });
/** A PostgREST or() value: LIKE wildcards of the name are escaped, then the quoted string. "*" stays a wildcard; the names are compared again here. */
const containing = (name: string) => `new_supplier.ilike."${`%${name.replace(/[\\%_]/g, "\\$&")}%`.replace(/[\\"]/g, "\\$&")}"`;

/**
 * The pending supplier names given by id: what they are and whether one confirmation may register them. A fixed number of
 * reads whatever the number of ids, never one per name. Throws when anything could not be read completely.
 */
export async function readSupplierCandidates(ids: readonly number[], signal?: AbortSignal): Promise<Map<number, SupplierCandidate>> {
  const limit = <T extends { abortSignal(signal: AbortSignal): T }>(query: T) => (signal ? query.abortSignal(signal) : query);
  if (!ids.length) return new Map();
  const aliases = rows(await limit(supabaseServer.from("business_partner_supplier_aliases").select("id,supplier_name").in("id", [...ids]).eq("status", "pending")))
    .map((row) => ({ id: Number(row.id), name: String(row.supplier_name ?? "") })).filter((alias) => supplierKey(alias.name));
  if (!aliases.length) return new Map();
  const [inventory, partners, subtypes, named, audits] = await Promise.all([
    limit(supabaseServer.from("inventory").select("id,supplier,supplier_partner_id,item_name,item_name_vi,part,category,category_vi,is_active").not("supplier", "is", null).order("id")),
    limit(supabaseServer.from("business_partners").select("id,name,is_active")),
    limit(supabaseServer.from("business_partner_subtypes").select("id,code,partner_type,name_ko,name_vi,is_active")),
    limit(supabaseServer.from("inventory_logs").select("id,correction_of_inventory_log_id,new_supplier").eq("reason", "purchase").is("purchase_supplier_partner_id", null)
      .or(aliases.map((alias) => containing(alias.name.trim())).join(","))),
    limit(supabaseServer.from("business_partner_supplier_alias_audit_logs").select("id,supplier_alias_id,action").in("supplier_alias_id", aliases.map((alias) => alias.id)).order("id")),
  ]);
  const keys = new Set(aliases.map((alias) => supplierKey(alias.name)));
  const roots = [...new Set(rows(named).filter((row) => keys.has(supplierKey(row.new_supplier))).map((row) => Number(row.correction_of_inventory_log_id ?? row.id)))];
  const logs = roots.length ? rows(await limit(supabaseServer.from("inventory_logs").select(LOG_COLUMNS)
    .or(`id.in.(${roots.join(",")}),correction_of_inventory_log_id.in.(${roots.join(",")})`))).map((row) => toLog(row as LogRow)) : [];
  const items = rows(inventory), partnerRows = rows(partners), lastAction = new Map(rows(audits).map((row) => [Number(row.supplier_alias_id), row.action]));
  const subtypeRows = rows(subtypes).map((row) => ({ id: Number(row.id), code: String(row.code), partnerType: String(row.partner_type), nameKo: row.name_ko, nameVi: row.name_vi, isActive: row.is_active === true }));
  return new Map(aliases.map((alias) => {
    const used = items.filter((row) => supplierKey(row.supplier) === supplierKey(alias.name));
    const own: CandidateItem[] = used.map((row) => ({ id: Number(row.id), itemName: row.item_name, itemNameVi: row.item_name_vi,
      part: row.part, category: row.category, categoryVi: row.category_vi, isActive: row.is_active !== false }));
    const duplicatePartner = findDuplicatePartner(partnerRows, alias.name);
    const recommendation = recommendCandidate(own, subtypeRows);
    const state = judgeCandidate({ items: own, recommendation, duplicate: duplicatePartner !== null, conflict: used.some((row) => row.supplier_partner_id !== null), receipts: receiptEvidence(alias.name, logs), reopened: lastAction.get(alias.id) === "candidate_reopened" });
    const version = createHash("sha256").update(JSON.stringify([alias.id, alias.name, state, recommendation?.subtypeId ?? null, own.map((item) => [item.id, item.isActive])])).digest("hex").slice(0, 32);
    return [alias.id, { name: alias.name.trim(), state, recommendation, items: own, duplicatePartner, version }] as const;
  }));
}
