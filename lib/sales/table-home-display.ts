import type { ReservationList } from "../reservations/types";
import type { TableOrder, TableOverview } from "./table-overview";

export function tableHomeReservations(list: ReservationList, businessDate: string, serverNow: string) {
  if (list.today !== businessDate || list.truncated || !list.permissions.view) return null;
  const now = Date.parse(serverNow);
  if (!Number.isFinite(now)) return null;
  const upcoming = list.items
    .filter(item => item.businessDate === businessDate && (item.status === "confirmed" || item.status === "pending")
      && Number.isFinite(Date.parse(item.reservedAt)) && Date.parse(item.reservedAt) >= now)
    .sort((a, b) => Date.parse(a.reservedAt) - Date.parse(b.reservedAt) || a.id - b.id);
  const byTable = new Map<string, { reservedAt: string; partySize: number; count: number }>();
  const tableIds = new Set(list.tables.map(table => table.id));
  let review = 0;
  for (const item of upcoming) {
    const assigned = new Set(item.tables.map(link => link.tableId).filter(id => tableIds.has(id)));
    if (item.status !== "confirmed" || assigned.size === 0) {
      review++;
      continue;
    }
    for (const id of assigned) {
      const next = byTable.get(id);
      if (next) next.count++;
      else byTable.set(id, { reservedAt: item.reservedAt, partySize: item.partySize, count: 1 });
    }
  }
  return { byTable, review };
}

export function tableHomeOrders(overview: TableOverview) {
  if (overview.snapshotStatus !== "ok" || overview.catalogStatus !== "ok") return [];
  const current = new Map<string, TableOrder>();
  const uncertain = new Set<string>();
  const consider = (order: TableOrder) => {
    if (!order.verifiedOpen || order.quarantined || order.mergedInto) return;
    const previous = current.get(order.id);
    if (!previous) current.set(order.id, order);
    else if (previous.collectedAt !== order.collectedAt || previous.detailsNeedReview !== order.detailsNeedReview
      || JSON.stringify(previous.lines) !== JSON.stringify(order.lines)) uncertain.add(order.id);
  };
  for (const table of overview.tables) {
    if (table.state === "occupied" && table.merge?.role !== "member") table.orders.forEach(consider);
  }
  overview.unlinked.forEach(consider);
  return [...current.values()].map(order => {
    const candidates = order.lines ?? [];
    const needsReview = uncertain.has(order.id) || order.detailsNeedReview || !order.lines || !candidates.length
      || new Set(candidates.map(line => line.id)).size !== candidates.length;
    const lines = needsReview ? [] : candidates.filter(line => !line.canceled && Number.isFinite(line.quantity) && line.quantity > 0);
    return { order, lines, needsReview: needsReview || lines.length !== candidates.length };
  });
}
