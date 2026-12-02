import { CUSTOM_LINE_OPTION_KEYS, isCustomReceiptLine, normalizeCustomItemName } from "@/lib/sales/custom-receipt-line";
import { requireRole } from "@/lib/auth/server-auth";
import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";

// Bound both the indexed date range and transferred rows; never scan all history.
const RECENT_DAYS = 90;
const CANDIDATE_LIMIT = 500;
const RESULT_LIMIT = 5;
const OPTION_SELECT = CUSTOM_LINE_OPTION_KEYS.map((key, index) => `option_${index}:raw_json->${key}`);

function foldVietnamese(value: string) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d");
}

function matchRank(name: string, query: string, foldedQuery: string) {
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (!foldedQuery) return null;
  const folded = foldVietnamese(name);
  if (folded === foldedQuery) return 3;
  if (folded.includes(foldedQuery)) return 4;
  const terms = foldedQuery.split(" ");
  return terms.length > 1 && terms.every((term) => folded.includes(term)) ? 5 : null;
}

export async function GET(req: Request) {
  const auth = await requireRole(["owner", "master", "manager"]);
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.code }, { status: auth.status });
  const q = normalizeCustomItemName(new URL(req.url).searchParams.get("q"));
  const queryLength = Array.from(q).length;
  if (queryLength < 2) return NextResponse.json({ ok: true, items: [] });
  if (queryLength > 100) return NextResponse.json({ ok: false, error: "q must be at most 100 characters." }, { status: 400 });
  try {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
    const since = new Date(`${today}T00:00:00Z`);
    since.setUTCDate(since.getUTCDate() - RECENT_DAYS);
    // Match after normalizing both sides so POS spellings in decomposed Unicode
    // and with unusual whitespace still match. Read only the bounded projection.
    const { data, error } = await supabaseServer.from("pos_sales_receipt_lines")
      .select(`id,ref_detail_type,inventory_item_type,is_option,parent_ref_detail_id,item_id,item_code,item_name,unit_price,tax_rate,ref_date,business_date,sales_category:raw_json->appCustomItem->>salesCategory,${OPTION_SELECT.join(",")},pos_sales_receipts!inner(payment_status,is_canceled)`)
      .gte("business_date", since.toISOString().slice(0, 10)).lte("business_date", today)
      .eq("pos_sales_receipts.payment_status", 3).eq("pos_sales_receipts.is_canceled", false)
      .eq("payment_status", 3).eq("is_canceled", false).eq("is_excluded", false)
      .eq("ref_detail_type", 3).eq("inventory_item_type", 9)
      .eq("is_option", false).is("parent_ref_detail_id", null)
      .is("item_id", null).is("item_code", null)
      .order("business_date", { ascending: false }).order("id", { ascending: false })
      .limit(CANDIDATE_LIMIT);
    if (error) throw error;
    // Receipt time, then line id: deterministic latest price for each normalized name.
    type HistoryRow = Parameters<typeof isCustomReceiptLine>[0] & {
      id: number; item_name: string | null; unit_price: number | string | null;
      tax_rate: number | string | null; ref_date: string | null; business_date: string;
      sales_category: string | null;
    } & Partial<Record<`option_${number}`, unknown>>;
    const rows = ((data || []) as unknown as HistoryRow[]).sort((a, b) =>
      Date.parse(b.ref_date || b.business_date) - Date.parse(a.ref_date || a.business_date) || b.id - a.id);
    const foldedQuery = foldVietnamese(q);
    const seen = new Set<string>();
    const candidates = [];
    for (const row of rows) {
      const raw_json = Object.fromEntries(CUSTOM_LINE_OPTION_KEYS.map((key, index) => [key, row[`option_${index}`]]));
      if (!isCustomReceiptLine({ ...row, raw_json }) || typeof row.item_name !== "string") continue;
      const itemName = row.item_name;
      const key = normalizeCustomItemName(itemName);
      if (!key || seen.has(key)) continue;
      const rank = matchRank(key, q, foldedQuery);
      if (rank === null) continue;
      const unitPrice = Number(row.unit_price);
      if (row.unit_price === null || !Number.isSafeInteger(unitPrice) || unitPrice < 0) continue;
      seen.add(key);
      const category = row.sales_category;
      candidates.push({ rank, item: { itemName, unitPrice, taxRate: row.tax_rate === null ? null : Number(row.tax_rate),
        salesCategory: category === "food" || category === "beverage" ? category : null } });
    }
    const items = candidates.sort((a, b) => a.rank - b.rank).slice(0, RESULT_LIMIT).map(({ item }) => item);
    return NextResponse.json({ ok: true, items });
  } catch (error) {
    console.error("[ADMIN_SALES_CUSTOM_ITEMS_GET_ERROR]", error);
    return NextResponse.json({ ok: false, error: "Failed to fetch custom item history." }, { status: 500 });
  }
}
