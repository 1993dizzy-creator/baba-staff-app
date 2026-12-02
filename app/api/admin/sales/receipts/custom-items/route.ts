import { isCustomReceiptLine, normalizeCustomItemName, getCustomSalesCategory } from "@/lib/sales/custom-receipt-line";
import { requireRole } from "@/lib/auth/server-auth";
import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";

// Bound both the indexed date range and transferred rows; never scan all history.
const RECENT_DAYS = 90;
const CANDIDATE_LIMIT = 500;
const RESULT_LIMIT = 30;

export async function GET(req: Request) {
  const auth = await requireRole(["owner", "master", "manager"]);
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.code }, { status: auth.status });
  const q = (new URL(req.url).searchParams.get("q") || "").normalize("NFKC").trim().replace(/\s+/g, " ");
  if (q.length > 100) return NextResponse.json({ ok: false, error: "q must be at most 100 characters." }, { status: 400 });
  try {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
    const since = new Date(`${today}T00:00:00Z`);
    since.setUTCDate(since.getUTCDate() - RECENT_DAYS);
    let query = supabaseServer.from("pos_sales_receipt_lines")
      .select("id,ref_detail_type,inventory_item_type,is_option,parent_ref_detail_id,item_id,item_code,item_name,unit_price,tax_rate,raw_json,ref_date,business_date,pos_sales_receipts!inner(payment_status,is_canceled)")
      .gte("business_date", since.toISOString().slice(0, 10)).lte("business_date", today)
      .eq("pos_sales_receipts.payment_status", 3).eq("pos_sales_receipts.is_canceled", false)
      .eq("payment_status", 3).eq("is_canceled", false).eq("is_excluded", false)
      .eq("ref_detail_type", 3).eq("inventory_item_type", 9)
      .eq("is_option", false).is("parent_ref_detail_id", null)
      .is("item_id", null).is("item_code", null)
      .order("business_date", { ascending: false }).order("id", { ascending: false })
      .limit(CANDIDATE_LIMIT);
    // Escape LIKE wildcards; spaces in normalized names may have differed historically.
    if (q) query = query.ilike("item_name", `%${q.replace(/[\\%_]/g, "\\$&").replace(/ /g, "%")}%`);
    const { data, error } = await query;
    if (error) throw error;
    // Receipt time, then line id: deterministic latest price for each normalized name.
    const rows = (data || []).sort((a, b) => String(b.ref_date || b.business_date).localeCompare(String(a.ref_date || a.business_date)) || b.id - a.id);
    const seen = new Set<string>();
    const items = [];
    for (const row of rows) {
      if (!isCustomReceiptLine(row) || typeof row.item_name !== "string") continue;
      const itemName = row.item_name;
      const key = normalizeCustomItemName(row.item_name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (!key.includes(q.toLocaleLowerCase("vi"))) continue;
      const unitPrice = Number(row.unit_price);
      if (row.unit_price === null || !Number.isSafeInteger(unitPrice) || unitPrice < 0) continue;
      const category = getCustomSalesCategory(row.raw_json);
      items.push({ itemName, unitPrice, taxRate: row.tax_rate === null ? null : Number(row.tax_rate),
        salesCategory: category === "food" || category === "beverage" ? category : null });
      if (items.length === RESULT_LIMIT) break;
    }
    return NextResponse.json({ ok: true, items });
  } catch (error) {
    console.error("[ADMIN_SALES_CUSTOM_ITEMS_GET_ERROR]", error);
    return NextResponse.json({ ok: false, error: "Failed to fetch custom item history." }, { status: 500 });
  }
}
