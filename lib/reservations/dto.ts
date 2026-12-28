import { isDateKey, isTableId } from "./policy.ts";
import { reservationStatuses, inboxStatuses, type Reservation, type ReservationDetail, type ReservationPermissions,
  type InboxItem, type InboxReservationSummary } from "./types.ts";
import { analyzeZaloReservation } from "./zalo-candidate.ts";

type Row = Record<string, unknown>;
export const record = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
const text = (v: unknown) => typeof v === "string" ? v : null;
const number = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) ? v : null;
const array = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const mask = (v: unknown) => {
  if (typeof v !== "string") return null;
  const digits = v.replace(/\D/g, "");
  return v.startsWith("***") && /^\*{3}(\d{3})?$/.test(v) ? v : digits.length >= 4 ? "***" + digits.slice(-3) : "***";
};
export function reservationDto(value: unknown, p: ReservationPermissions, detail = false, reveal = false): Reservation {
  const r = record(value);
  if (!number(r.id) || !reservationStatuses.includes(r.status as Reservation["status"]) || !number(r.version)
    || !number(r.partySize) || !text(r.reservedAt) || !text(r.businessDate)
    || !Number.isFinite(Date.parse(String(r.reservedAt)))) throw Error("bad_rpc_result");
  const out: Reservation = {
    ...(r.registrationMode === "automatic" || r.registrationMode === "manual" ? { registrationMode: r.registrationMode } : {}),
    id: r.id as number, status: r.status as Reservation["status"], partySize: r.partySize as number,
    reservedAt: r.reservedAt as string, businessDate: r.businessDate as string, version: r.version as number,
    durationMinutes: number(r.durationMinutes) ?? 120, confirmedBy: number(r.confirmedBy), confirmedAt: text(r.confirmedAt),
    piiPurged: r.piiPurged === true, tables: array(r.tables).flatMap(v => {
      const t = record(v); return number(t.linkId) && isTableId(t.tableId) ? [{
        linkId: t.linkId as number, tableId: t.tableId, ...(t.automatic === true ? { automatic: true } : {}),
      }] : [];
    }),
  };
  if (p.manage) {
    // The existing reservation inbox accepts only Zalo. Staff projections omit this link.
    const sourceInboxId = number(r.sourceInboxId);
    if (sourceInboxId !== null && sourceInboxId > 0) out.source = "zalo";
    out.customerName = text(r.customerName) ?? "";
    if (detail) {
      out.customerContact = reveal && p.reveal ? text(r.customerContact) : mask(r.customerContact);
      out.contactMasked = !reveal && r.customerContact != null;
      out.note = text(r.note); out.cancelReason = text(r.cancelReason);
    }
  }
  return out;
}
const safeChanges = (v: unknown) => {
  const r = record(v); const out: Row = {};
  for (const k of ["partySize", "durationMinutes", "releasedTables", "deliveryCount", "linkId", "reservationId", "duplicateOf"]) {
    if (number(r[k]) != null) out[k] = r[k];
  }
  for (const k of ["hasReason", "hasContact", "payloadMismatch"]) if (typeof r[k] === "boolean") out[k] = r[k];
  if (typeof r.confirmedAt === "string" && Number.isFinite(Date.parse(r.confirmedAt))) out.confirmedAt = r.confirmedAt;
  if (r.systemActor === "reservation_pos" || r.systemActor === "reservation_auto") out.systemActor = r.systemActor;
  for (const key of ["previousTableIds", "tableIds"]) {
    if (Array.isArray(r[key]) && r[key].length <= 26 && r[key].every(isTableId)) out[key] = r[key];
  }
  if (typeof r.orderId === "string" && /^[a-z0-9_-]{1,64}$/.test(r.orderId)) out.orderId = r.orderId;
  if (number(r.receiptId) !== null) out.receiptId = r.receiptId;
  const fields = array(r.fields).filter(v => ["customerName", "customerContact", "note", "partySize", "reservedAt", "durationMinutes"].includes(String(v)));
  if (fields.length) out.fields = fields;
  return out;
};
export function detailDto(value: unknown, p: ReservationPermissions, reveal = false): ReservationDetail {
  const r = record(value);
  const pos = record(r.posLink);
  const posLink = typeof pos.orderId === "string" && /^[a-z0-9_-]{1,64}$/.test(pos.orderId) && typeof pos.linkedAt === "string"
    ? { orderId: pos.orderId, linkedAt: pos.linkedAt, automatic: pos.automatic === true } : null;
  return { reservation: reservationDto(r.reservation, p, true, reveal),
    ...(p.manage && "posLink" in r ? { posLink } : {}), events: array(r.events).map(v => {
    const e = record(v);
    return { id: number(e.id) ?? 0, type: text(e.type) ?? "", fromStatus: text(e.fromStatus), toStatus: text(e.toStatus),
      actorUserId: number(e.actorUserId), createdAt: text(e.createdAt) ?? "", changes: p.manage ? safeChanges(e.changes) : {} };
  }), tableHistory: array(r.tableHistory).flatMap(v => {
    const l = record(v); if (!isTableId(l.tableId)) return [];
    return [{ linkId: number(l.linkId) ?? 0, tableId: l.tableId, plannedFrom: text(l.plannedFrom) ?? "",
      plannedTo: text(l.plannedTo) ?? "", linkedAt: text(l.linkedAt) ?? "", releasedAt: text(l.releasedAt),
      ...(p.manage ? { releaseReason: text(l.releaseReason) } : {}) }];
  }) };
}
export function inboxDto(value: unknown, detail = false): InboxItem {
  const r = record(value);
  if (!number(r.id) || !inboxStatuses.includes(r.status as InboxItem["status"])) throw Error("bad_rpc_result");
  const includeText = detail && r.piiPurged !== true;
  const originalText = includeText ? text(r.messageText) ?? text(r.rawBody)
    ?? (r.rawPayload == null ? null : JSON.stringify(r.rawPayload)) : null;
  return { id: r.id as number, status: r.status as InboxItem["status"], quarantineReason: text(r.quarantineReason),
    messageAt: text(r.messageAt), receivedAt: text(r.receivedAt) ?? "", businessDate: text(r.businessDate) ?? "",
    deliveryCount: number(r.deliveryCount) ?? 1, payloadMismatchCount: number(r.payloadMismatchCount) ?? 0,
    reprocessCount: number(r.reprocessCount) ?? 0, piiPurged: r.piiPurged === true,
    reservationIds: array(r.reservationIds).filter(v => number(v) != null) as number[],
    ...(includeText ? { senderName: text(r.senderName), messageText: text(r.messageText),
      originalText, reviewNote: text(r.reviewNote) } : {}) };
}

function inboxReservationSummary(value: unknown): InboxReservationSummary | undefined {
  const r = record(value);
  if (r.piiPurged === true) return { piiPurged: true };
  const customerName = text(r.customerName), reservedAt = text(r.reservedAt), partySize = number(r.partySize);
  const status = reservationStatuses.find(s => s === r.status);
  if (!customerName?.trim() || !reservedAt || !Number.isFinite(Date.parse(reservedAt)) || !isDateKey(r.businessDate)
    || partySize === null || partySize < 1 || partySize > 200 || !status
    || !Array.isArray(r.tableIds) || !r.tableIds.every(isTableId)) return;
  return { customerName, reservedAt, businessDate: r.businessDate, partySize, status, tableIds: r.tableIds };
}

export function inboxListDto(value: unknown): InboxItem {
  const item = inboxDto(value);
  if (item.piiPurged) return item;
  if (item.status === "linked") {
    const summary = inboxReservationSummary(record(value).reservationSummary);
    if (summary) item.reservationSummary = summary;
  }
  if (item.status === "received" && !item.reservationIds.length) {
    const messageText = text(record(value).messageText);
    if (messageText?.trim()) {
      const { intent, candidate, tables } = analyzeZaloReservation({ ...item, messageText });
      if (intent === "new" && "fields" in candidate) item.candidateSummary = {
        ...candidate.fields, requestedTables: tables.unsafe ? [] : tables.tableNames.length ? tables.tableNames : tables.bar ? ["BAR"] : [],
      };
    }
  }
  return item;
}
