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
  if (overview.snapshotStatus !== "ok" || overview.catalogStatus !== "ok") return { orders: [], partial: false };
  const current = new Map<string, { order: TableOrder; locations: string[] | null }>();
  const uncertain = new Set<string>();
  const occupied = new Map(overview.tables.filter(table => table.state === "occupied").map(table => [table.name, table]));
  const consider = (order: TableOrder, locations: string[] | null) => {
    if (!order.verifiedOpen || order.quarantined || order.mergedInto) return;
    const previous = current.get(order.id);
    if (!previous) current.set(order.id, { order, locations });
    else {
      if (JSON.stringify(previous.locations) !== JSON.stringify(locations)) previous.locations = null;
      if (previous.order.collectedAt !== order.collectedAt || previous.order.detailsNeedReview !== order.detailsNeedReview
        || JSON.stringify(previous.order.lines) !== JSON.stringify(order.lines)) uncertain.add(order.id);
    }
  };
  for (const table of occupied.values()) {
    if (table.merge?.role === "member") continue;
    for (const order of table.orders) {
      const locations = order.locations;
      consider(order, locations?.includes(table.name) && locations.every(name =>
        occupied.get(name)?.orders.some(candidate => candidate.id === order.id && candidate.verifiedOpen && !candidate.quarantined && !candidate.mergedInto))
        ? locations : null);
    }
  }
  overview.unlinked.forEach(order => consider(order, null));
  const orders = [...current.values()].map(({ order, locations }) => {
    const candidates = order.lines ?? [];
    const needsReview = uncertain.has(order.id) || order.detailsNeedReview || !order.lines || !candidates.length
      || new Set(candidates.map(line => line.id)).size !== candidates.length;
    const lines = needsReview ? [] : candidates.filter(line => !line.canceled && Number.isFinite(line.quantity) && line.quantity > 0);
    return { order, locations, lines, needsReview: needsReview || lines.length !== candidates.length };
  });
  const partial = overview.collection?.health === "partial" || overview.tables.some(table => table.state === "unknown")
    || overview.unlinkedReceiptCount > 0 || orders.some(order => !order.locations || order.needsReview);
  return { orders, partial };
}
