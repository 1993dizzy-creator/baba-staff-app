import { NextResponse } from "next/server";
import { requireRole } from "@/lib/auth/server-auth";
import { POS_MAPPING_ADMIN_ROLES } from "@/lib/pos/mapping-admin";
import { COST_VERIFY_ROLES, loadMenuCostCoreData } from "@/lib/pos/menu-cost-server";
import { MENU_DISPLAY_ROLES } from "@/lib/pos/menu-display-classification";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const fail = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status });

export async function GET(req: Request) {
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(8000)]);
  try {
    const auth = await requireRole(POS_MAPPING_ADMIN_ROLES, signal);
    if (!auth.ok) return fail(auth.code, auth.status);
    const data = await loadMenuCostCoreData(signal);
    if (!data) return fail("COST_CORE_UNAVAILABLE", 503);
    return NextResponse.json({ ok: true, data: { ...data, canVerify: COST_VERIFY_ROLES.includes(auth.actor.role),
      ...(data.displayClassifications && (MENU_DISPLAY_ROLES as readonly string[]).includes(auth.actor.role)
        ? { canManageDisplayClassifications: true } : {}),
      ...(data.optionPreparations ? { canApproveOptionRelations: auth.actor.role === "owner" } : {}),
    } }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[POS_MENU_COSTS_CORE_GET_ERROR]", error);
    return fail("COST_LOAD_FAILED", 500);
  }
}
