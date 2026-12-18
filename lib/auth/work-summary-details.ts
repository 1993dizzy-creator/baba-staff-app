export const WORK_DETAIL_LIMIT = 8;

export type WorkDetail =
  | { kind: "supplier"; id: number; name: string; unlinked: boolean }
  | { kind: "reserves"; id: number; name: string | null; month: string; amount: number }
  | { kind: "bar"; id: number; name: string; product: string; expiresAt: string | null };

export type LeaveWorkDetail = { id: number; userId: number; name: string | null; date: string };

export function validWorkDetailCount(values: unknown, count: number): values is Record<string, unknown>[] {
  return Array.isArray(values) && values.length === Math.min(count, WORK_DETAIL_LIMIT) &&
    values.every(item => item && typeof item === "object" && Number.isSafeInteger(item.id) && item.id > 0);
}

export function readWorkDetails(value: unknown, count: number, kind: string): WorkDetail[] | undefined {
  if (!validWorkDetailCount(value, count)) return;
  const valid = value.every(item => item.kind === kind && (
    (kind === "supplier" && typeof item.name === "string" && typeof item.unlinked === "boolean") ||
    (kind === "reserves" && (item.name === null || typeof item.name === "string") &&
      typeof item.month === "string" && /^\d{4}-\d{2}-01$/.test(item.month) &&
      typeof item.amount === "number" && Number.isFinite(item.amount)) ||
    (kind === "bar" && typeof item.name === "string" && typeof item.product === "string" &&
      (item.expiresAt === null || typeof item.expiresAt === "string"))
  ));
  return valid ? value as WorkDetail[] : undefined;
}
