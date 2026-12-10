import "server-only";
import { after } from "next/server";
import type { PosBusinessDaySource } from "@/lib/ledger/pos-sales-source";
import { supabaseServer } from "@/lib/supabase/server";

type CloseFence = { closureId: string; snapshot: string };

export async function loadSalesCloseNotificationFence(actorId: number, date: string): Promise<CloseFence | null> {
  try {
    const { data, error } = await supabaseServer.rpc("sales_work_close_fence_v1", {
      p_actor: actorId, p_date: date,
    }).abortSignal(AbortSignal.timeout(250));
    if (error || typeof data?.snapshot !== "string" || !/^[1-9]\d{0,18}$/.test(data?.closureId ?? "")) return null;
    return { closureId: data.closureId, snapshot: data.snapshot };
  } catch {
    // Also covers a deployment in which the optional migration is pending.
    return null;
  }
}

export function scheduleSalesCloseNotificationObservation(
  actorId: number, date: string, fence: CloseFence, source: PosBusinessDaySource,
) {
  const { receiptTotal, totalsByBucket, payments } = source.sourceSnapshot;
  if (payments.length > 512) return;
  try {
    after(async () => {
      try {
        await supabaseServer.rpc("sales_work_close_observe_v1", {
          p_actor: actorId, p_date: date, p_close: fence.closureId, p_fence: fence.snapshot,
          p_source: {
            receiptTotal, totalsByBucket,
            payments: payments.map(({ receiptId, paymentType, paymentName, cardName, amount }) =>
              ({ receiptId, paymentType, paymentName, cardName, amount })),
          },
        }).abortSignal(AbortSignal.timeout(350));
      } catch { /* A later eligible close view can retry. */ }
    });
  } catch {
    // No request context. The close status response still succeeds.
  }
}
