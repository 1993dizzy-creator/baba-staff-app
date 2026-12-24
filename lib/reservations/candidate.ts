import { isDateKey, localVisit } from "./policy.ts";

/** Visit details only. Source identity and permission to register belong to the caller. */
export type ReservationCandidate = {
  customerName: string | null;
  visitDate: string | null;
  visitTime: string | null;
  partySize: number | null;
};

export function normalizeReservationCandidate(fields: Partial<ReservationCandidate>): ReservationCandidate {
  const name = fields.customerName?.trim();
  const party = fields.partySize;
  return {
    customerName: name && name.length <= 120 ? name : null,
    visitDate: isDateKey(fields.visitDate) ? fields.visitDate : null,
    visitTime: fields.visitTime && localVisit("2000-01-01", fields.visitTime) ? fields.visitTime : null,
    partySize: typeof party === "number" && Number.isInteger(party) && party >= 1 && party <= 200 ? party : null,
  };
}
