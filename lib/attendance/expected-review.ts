// BABA-NOTIFICATION-10D: the values an administrator saw before deciding, compared with what the server has
// just read and calculated. They only refuse a stale decision; they are never used as input to a calculation.
export type ReviewFacts = {
  userId: number;
  workDate: string;
  checkInAt?: string | null;
  /** Early leave: the recorded check-out. Missing check-out: the check-out about to be written. */
  checkOutAt: string | null;
  rawMinutes?: number;
  effectiveMinutes?: number;
};

const sameInstant = (left: unknown, right: string | null | undefined) =>
  typeof left === "string" && typeof right === "string"
  && Number.isFinite(Date.parse(left)) && Date.parse(left) === Date.parse(right);

/** Every fact of `current` must be present and equal; anything missing or malformed is a mismatch. */
export function matchesExpectedReview(expected: unknown, current: ReviewFacts): boolean {
  if (!expected || typeof expected !== "object") return false;
  const seen = expected as Record<string, unknown>;
  return seen.userId === current.userId && seen.workDate === current.workDate
    && sameInstant(seen.checkOutAt, current.checkOutAt)
    && (!("checkInAt" in current) || sameInstant(seen.checkInAt, current.checkInAt))
    && (!("rawMinutes" in current) || (typeof seen.rawMinutes === "number" && seen.rawMinutes === current.rawMinutes))
    && (!("effectiveMinutes" in current)
      || (typeof seen.effectiveMinutes === "number" && seen.effectiveMinutes === current.effectiveMinutes));
}
