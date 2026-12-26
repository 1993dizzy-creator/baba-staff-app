import type { ReservationCopy } from "@/lib/text/reservations";
import type { ReservationTableReview } from "@/lib/reservations/types";
export class ReservationRequestError extends Error {
  constructor(readonly status: number, readonly code: string, readonly reservationId?: number,
    readonly review?: Omit<ReservationTableReview, "tableId">) { super(code); }
}
export function tableReview(error: unknown, tableId: string): ReservationTableReview | null {
  return error instanceof ReservationRequestError && error.review ? { ...error.review, tableId } : null;
}
export async function reservationRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch("/api/tables/reservations" + path, { ...init, cache: "no-store",
    signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
    headers: { "Content-Type": "application/json", ...init?.headers } });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.ok) throw new ReservationRequestError(response.status, body?.code ?? "unavailable", body?.reservationId,
    body?.code === "table_conflict" && typeof body.reviewToken === "string" && Array.isArray(body.conflicts)
      ? { token: body.reviewToken, conflicts: body.conflicts } : undefined);
  return body as T;
}
export function errorText(error: unknown, t: ReservationCopy) {
  if (!(error instanceof ReservationRequestError)) return t.unavailable;
  if (error.code === "bar_plan_required") return t.barPlanRequired;
  if (error.status === 409) return error.code === "source_conflict" ? t.sourceConflict : error.code === "pos_order_conflict" ? t.posConflict : t.conflict;
  if (error.status === 403) return t.denied;
  if (error.status === 400) return t.invalid;
  return t.unavailable;
}
export const stamp = (v: string | null | undefined, lang: "ko" | "vi") => v && Number.isFinite(Date.parse(v))
  ? new Intl.DateTimeFormat(lang === "ko" ? "ko-KR" : "vi-VN", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(v)) : "—";
export const clock = (v: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(v));
export const tableLabel = (name: string, t: ReservationCopy) => /^\d+$/.test(name) ? t.numberedTable.replace("{number}", name) : name;
