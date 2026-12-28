export const reservationStatuses = ["pending", "confirmed", "arrived", "completed", "cancelled", "no_show"] as const;
export type ReservationStatus = typeof reservationStatuses[number];
export const inboxStatuses = ["received", "quarantined", "linked", "dismissed"] as const;
export type InboxStatus = typeof inboxStatuses[number];
export type ReservationPermissions = { view: boolean; manage: boolean; inbox: boolean; reveal: boolean; confirm: boolean };
export type ReservationTable = { id: string; name: string; area: string };
export type ReservationTableReview = {
  tableId: string; token: string;
  conflicts: { reservationId: number; status: ReservationStatus; from: string; to: string }[];
};
export type Reservation = {
  source?: "zalo";
  registrationMode?: "automatic" | "manual";
  id: number; status: ReservationStatus; partySize: number; reservedAt: string; businessDate: string;
  durationMinutes: number; version: number; confirmedBy: number | null; confirmedAt: string | null;
  piiPurged: boolean; tables: { linkId: number; tableId: string; automatic?: boolean }[];
  customerName?: string; customerContact?: string | null; contactMasked?: boolean;
  note?: string | null; cancelReason?: string | null;
};
export type ReservationEvent = { id: number; type: string; fromStatus: string | null; toStatus: string | null;
  actorUserId: number | null; createdAt: string; changes: Record<string, unknown> };
export type ReservationDetail = { reservation: Reservation; events: ReservationEvent[];
  posLink?: { orderId: string; linkedAt: string; automatic: boolean } | null;
  tableHistory: { linkId: number; tableId: string; plannedFrom: string; plannedTo: string;
    linkedAt: string; releasedAt: string | null; releaseReason?: string | null }[] };
export type ReservationList = { items: Reservation[]; today: string; permissions: ReservationPermissions; tables: ReservationTable[];
  summary: { total: number; pending: number; guests: number }; truncated: boolean };
export type InboxReservationSummary = { piiPurged: true } | {
  customerName: string; reservedAt: string; businessDate: string; partySize: number; status: ReservationStatus; tableIds: string[];
};
export type InboxCandidateSummary = {
  customerName: string | null; visitDate: string | null; visitTime: string | null; partySize: number | null;
  requestedTables: string[];
};
export type InboxItem = { id: number; status: InboxStatus; quarantineReason: string | null;
  senderName?: string | null; messageText?: string | null; originalText?: string | null;
  messageAt: string | null; receivedAt: string; businessDate: string; deliveryCount: number;
  payloadMismatchCount: number; reprocessCount: number; piiPurged: boolean; reservationIds: number[];
  reviewNote?: string | null; reservationSummary?: InboxReservationSummary; candidateSummary?: InboxCandidateSummary };
export type InboxDetail = { item: InboxItem; linkedReservations: ReservationDetail[];
  linkedTablesIncomplete?: boolean; processingHistoryAvailable: false };
