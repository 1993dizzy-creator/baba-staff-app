import "server-only";
import { supabaseServer } from "@/lib/supabase/server";

export function activePendingReserveSchedules<Query extends string>(columns: Query, options?: { count?: "exact"; head?: boolean }) {
  return supabaseServer.from("ledger_reserve_scheduled_allocations").select(columns, options)
    .eq("status", "pending").eq("plan.is_active", true);
}
