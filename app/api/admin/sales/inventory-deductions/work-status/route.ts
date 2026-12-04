import { NextResponse } from "next/server";
import { requireRole } from "@/lib/auth/server-auth";
import { inventoryWorkAdminRoles } from "@/lib/sales/inventory-work-status";
import { evaluateInventoryWork, type InventoryWorkSnapshot } from "@/lib/sales/inventory-work-status-server";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const roles = [...inventoryWorkAdminRoles, "leader"];
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

export async function GET(request: Request) {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  let authRequests = 0;
  let baseRequests = 0;
  const started = performance.now();
  try {
    authRequests++;
    const auth = await requireRole(roles, signal);
    if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code }, { status: auth.status, headers });

    signal.throwIfAborted();
    baseRequests++;
    const dbStarted = performance.now();
    const { data, error } = await supabaseServer.rpc("pos_inventory_work_snapshot_v1").abortSignal(signal);
    const dbMs = performance.now() - dbStarted;
    if (error || data?.status !== "ok") {
      console.warn("[POS_INVENTORY_WORK_READ]", {
        code: signal.aborted ? "aborted" : error?.code || data?.status || "invalid_snapshot",
        authRequests, baseRequests, dbMs: Math.round(dbMs),
      });
      return NextResponse.json({ ok: false, code: "WORK_STATUS_UNAVAILABLE" }, { status: 503, headers });
    }
    const snapshot = data as InventoryWorkSnapshot;
    signal.throwIfAborted();
    const status = evaluateInventoryWork(snapshot, auth.actor.role === "leader"
      ? { scope: "part", part: auth.actor.part } : { scope: "admin" });
    signal.throwIfAborted();
    // A reassignment during the snapshot must not return the previous scope.
    authRequests++;
    const fresh = await requireRole(roles, signal);
    signal.throwIfAborted();
    if (!fresh.ok || fresh.actor.id !== auth.actor.id ||
      fresh.actor.role !== auth.actor.role || fresh.actor.part !== auth.actor.part) {
      return NextResponse.json({ ok: false, code: "WORK_SCOPE_CHANGED" }, { status: 403, headers });
    }
    const body = JSON.stringify({ ok: true, status });
    console.info("[POS_INVENTORY_WORK_READ]", {
      authRequests, baseRequests, additionalRequests: 0,
      dbRows: Object.values(snapshot).reduce((total, value) => total + (Array.isArray(value) ? value.length : 0), 0),
      dbBytes: Buffer.byteLength(JSON.stringify(snapshot)), responseBytes: Buffer.byteLength(body),
      dbMs: Math.round(dbMs), totalMs: Math.round(performance.now() - started),
    });
    return new NextResponse(body, { headers: { ...headers, "Content-Type": "application/json" } });
  } catch (error) {
    console.warn("[POS_INVENTORY_WORK_READ]", { code: signal.aborted ? "aborted" : (error as Error).name, authRequests, baseRequests });
    return NextResponse.json({ ok: false, code: "WORK_STATUS_UNAVAILABLE" }, { status: 503, headers });
  }
}
