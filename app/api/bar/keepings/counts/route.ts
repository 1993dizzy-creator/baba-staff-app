import { NextResponse } from "next/server";
import { KEEPING_MAX_EXPIRY_DATE, keepingExpiryState, keepingExpiryWindow } from "@/lib/bar/keeping";
import { keepingInventoryNames } from "@/lib/bar/keeping-server";
import type { KeepingExpiryCheck, KeepingExpiryItem } from "@/lib/bar/keeping-types";
import { canManageBarKeeping, canReactivateBarKeeping, canViewBar } from "@/lib/bar/permissions";
import { getBarServerActor } from "@/lib/bar/server-auth";
import { readKeepingNotifications, type KeepingNotification } from "@/lib/notifications/server";
import { supabaseServer } from "@/lib/supabase/server";

/** One read of the due keepings; more than this cannot be listed and is reported as unknown, never cut off silently. */
const MAX_DUE = 1000;

export async function GET() {
  try {
    const { actor, response } = await getBarServerActor();
    if (response || !actor) return response;
    if (!canViewBar(actor)) return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
    const manage = canManageBarKeeping(actor);
    const [activeResult, closedResult, due, checks] = await Promise.all([
      supabaseServer.from("bar_keepings").select("id", { count: "exact", head: true }).eq("status", "active"),
      supabaseServer.from("bar_keepings").select("id", { count: "exact", head: true }).eq("status", "closed"),
      manage ? loadDueKeepings() : undefined,
      // Only those who may confirm: BAR staff keep the plain list and learn nothing about confirmations.
      canReactivateBarKeeping(actor) ? readKeepingNotifications(actor.id) : undefined,
    ]);
    if (activeResult.error) throw activeResult.error;
    if (closedResult.error) throw closedResult.error;
    const counts = { active: activeResult.count ?? 0, closed: closedResult.count ?? 0 };
    if (!manage) return NextResponse.json({ ok: true, counts });
    // These reads can see separate snapshots. Reject an impossible total without retrying.
    if (!due || activeResult.count === null || due.items.length > activeResult.count) {
      return NextResponse.json({ ok: true, counts, expiryWork: null });
    }
    const expiryCheck: KeepingExpiryCheck = checks?.status ?? "none";
    return NextResponse.json({
      ok: true, counts,
      // What is really due, confirmed or not; expiryItems is what still has to be checked.
      expiryWork: due.work, expiryItems: toCheck(due.items, checks?.items), expiryCheck,
    });
  } catch (error) {
    console.error("[KEEPING_COUNTS_ERROR]", error);
    return NextResponse.json({ ok: false, error: "Failed to load keeping counts" }, { status: 500 });
  }
}

/** A keeping leaves the list only when the confirmation of its open notification is about the date it has now. */
function toCheck(items: KeepingExpiryItem[], checks: Map<number, KeepingNotification> | undefined) {
  return items.flatMap((item) => {
    const notification = checks?.get(item.id);
    if (!notification || !item.expiresAt || notification.expiresAt !== item.expiresAt) return [item];
    if (notification.checked) return [];
    return [notification.version ? { ...item, confirm: { id: notification.id, version: notification.version } } : item];
  });
}

async function loadDueKeepings() {
  try {
    const { today, through } = keepingExpiryWindow();
    const { data, error, count } = await supabaseServer.from("bar_keepings")
      .select("id,customer_name,liquor_name,liquor_source,inventory_item_id,expires_at", { count: "exact" })
      .eq("status", "active")
      .or(`expires_at.is.null,expires_at.lte.${through},expires_at.gt.${KEEPING_MAX_EXPIRY_DATE}`)
      .order("expires_at", { ascending: true, nullsFirst: false }).order("id", { ascending: true })
      .range(0, MAX_DUE - 1).abortSignal(AbortSignal.timeout(2500));
    if (error || !data || count === null || count !== data.length) throw new Error("Incomplete due keepings");
    // Only a nicer product name: the stored one is shown without it.
    const names = await keepingInventoryNames(data.map((row) => row.inventory_item_id)).catch(() => null);
    const work = { expired: 0, soon: 0, unknown: 0 };
    const items = data.map((row): KeepingExpiryItem => {
      const state = keepingExpiryState(row.expires_at, today);
      work[state.remainingDays === null ? "unknown" : state.isExpired ? "expired" : "soon"] += 1;
      const name = names?.get(Number(row.inventory_item_id));
      return {
        id: Number(row.id), customerName: row.customer_name, liquorName: row.liquor_name, liquorNameKo: name?.ko ?? null, liquorNameVi: name?.vi ?? null,
        liquorSource: row.liquor_source, expiresAt: state.remainingDays === null ? null : row.expires_at,
      };
    });
    return { work, items };
  } catch {
    console.warn("[KEEPING_EXPIRY_COUNTS_ERROR]");
    return null;
  }
}
