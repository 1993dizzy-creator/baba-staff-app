import { NextResponse } from "next/server";
import { isInventoryRpcMissing } from "@/lib/inventory/rpc-availability";
import { getMappingAdminActor, getSupabaseErrorCode, isMappingWriteConflict } from "@/lib/pos/mapping-admin";
import {
  isMenuDisplay, isMenuDisplaySaveResult, isMenuDisplaySnapshotList, MAX_MENU_DISPLAY_BATCH, MENU_DISPLAY_ROLES,
} from "@/lib/pos/menu-display-classification";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status });

export async function POST(req: Request) {
  const auth = await getMappingAdminActor(MENU_DISPLAY_ROLES);
  if (!auth.ok) return fail(auth.code, auth.status);
  const body = await req.json().catch(() => null);
  if (!body || body.confirmed !== true || typeof body.requestId !== "string" || !UUID.test(body.requestId)
    || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > MAX_MENU_DISPLAY_BATCH
    || !isMenuDisplaySnapshotList(body.items) || (body.destination !== null && !isMenuDisplay(body.destination))) {
    return fail("POS_DISPLAY_INVALID", 400);
  }
  const rpc = "pos_save_menu_display_classification_v1";
  try {
    const { data, error } = await supabaseServer.rpc(rpc, {
      p_actor_id: auth.actor.id, p_request_id: body.requestId,
      p_change: { items: body.items, destination: body.destination, confirmed: true },
    }).abortSignal(AbortSignal.any([req.signal, AbortSignal.timeout(8000)]));
    if (!error && isMenuDisplaySaveResult(data)) {
      return NextResponse.json({ ok: true, ...data }, { headers: { "Cache-Control": "no-store" } });
    }
    if (isInventoryRpcMissing(error, rpc)) return fail("POS_DISPLAY_UNAVAILABLE", 503);
    const code = getSupabaseErrorCode(error);
    if (isMappingWriteConflict(error) || code === "23505") return fail("POS_DISPLAY_CONFLICT", 409);
    if (code === "42501") return fail("FORBIDDEN", 403);
    if (code.startsWith("22")) return fail("POS_DISPLAY_INVALID", 400);
    throw error ?? new Error("Invalid menu display save result");
  } catch (error) {
    console.error("[POS_MENU_DISPLAY_SAVE_ERROR]", getSupabaseErrorCode(error));
    return fail("POS_DISPLAY_FAILED", 500);
  }
}
