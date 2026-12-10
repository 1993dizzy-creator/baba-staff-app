import { NextResponse } from "next/server";
import { KEEPING_MAX_EXPIRY_DATE, KEEPING_MIN_EXPIRY_DATE, keepingExpiryWindow } from "@/lib/bar/keeping";
import { canManageBarKeeping, canViewBar } from "@/lib/bar/permissions";
import { getBarServerActor } from "@/lib/bar/server-auth";
import { supabaseServer } from "@/lib/supabase/server";

export async function GET() {
  try {
    const { actor, response } = await getBarServerActor();
    if (response || !actor) return response;
    if (!canViewBar(actor)) return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
    const [activeResult, closedResult, expiryCounts] = await Promise.all([
      supabaseServer.from("bar_keepings").select("id", { count: "exact", head: true }).eq("status", "active"),
      supabaseServer.from("bar_keepings").select("id", { count: "exact", head: true }).eq("status", "closed"),
      canManageBarKeeping(actor) ? loadExpiryWork() : undefined,
    ]);
    if (activeResult.error) throw activeResult.error;
    if (closedResult.error) throw closedResult.error;
    // These reads can see separate snapshots. Reject an impossible total without retrying.
    const expiryWork = expiryCounts && (activeResult.count === null ||
      expiryCounts.expired + expiryCounts.soon + expiryCounts.unknown > activeResult.count) ? null : expiryCounts;
    return NextResponse.json({ ok: true, counts: { active: activeResult.count ?? 0, closed: closedResult.count ?? 0 }, expiryWork });
  } catch (error) {
    console.error("[KEEPING_COUNTS_ERROR]", error);
    return NextResponse.json({ ok: false, error: "Failed to load keeping counts" }, { status: 500 });
  }
}

async function loadExpiryWork() {
  try {
    const { today, through } = keepingExpiryWindow();
    const signal = AbortSignal.timeout(2500);
    const active = () => supabaseServer.from("bar_keepings").select("id", { count: "exact", head: true })
      .eq("status", "active").abortSignal(signal);
    const [expired, soon, unknown] = await Promise.all([
      active().gte("expires_at", KEEPING_MIN_EXPIRY_DATE).lt("expires_at", today),
      active().gte("expires_at", today).lte("expires_at", through),
      active().or(`expires_at.is.null,expires_at.lt.${KEEPING_MIN_EXPIRY_DATE},expires_at.gt.${KEEPING_MAX_EXPIRY_DATE}`),
    ]);
    if (expired.error || soon.error || unknown.error || expired.count === null || soon.count === null || unknown.count === null) {
      throw new Error("Incomplete keeping expiry counts");
    }
    return { expired: expired.count, soon: soon.count, unknown: unknown.count };
  } catch {
    console.warn("[KEEPING_EXPIRY_COUNTS_ERROR]");
    return null;
  }
}
