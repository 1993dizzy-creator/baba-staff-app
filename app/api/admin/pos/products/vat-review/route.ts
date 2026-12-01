import { NextResponse } from "next/server";
import { requireRole } from "@/lib/auth/server-auth";
import { supabaseServer } from "@/lib/supabase/server";

// Read-only review surface. Operational confirmation stays with GPT/Owner.
export async function GET() {
  const auth = await requireRole(["owner", "master"]);
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.code }, { status: auth.status });
  const { data, error } = await supabaseServer.from("pos_products")
    .select("id,branch_id,pos_item_id,item_code,item_name,tax_rate,tax_rate_source,tax_rate_updated_at,tax_rate_conflict")
    .eq("source", "cukcuk").eq("tax_rate_conflict", true).order("id");
  if (error) return NextResponse.json({ ok: false, error: "VAT review unavailable" }, { status: 503 });
  const ids = (data ?? []).map(row => row.id);
  if (!ids.length) return NextResponse.json({ ok: true, products: [], evidence: [] });
  const evidence = await supabaseServer.from("pos_product_vat_evidence")
    .select("id,product_id,receipt_ref_id,observed_at,rates,captured_at")
    .in("product_id", ids).order("observed_at", { ascending: false }).limit(500);
  if (evidence.error) return NextResponse.json({ ok: false, error: "VAT evidence unavailable" }, { status: 503 });
  return NextResponse.json({ ok: true, products: data, evidence: evidence.data, evidenceLimit: 500 });
}
