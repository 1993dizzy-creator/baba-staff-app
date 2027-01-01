import {
  buildOpenOrderKpi, classifyOrdersForBusinessDate, classifyOrderStatus,
  DEFAULT_STALE_AFTER_MS, mergeTableTokens, singlePaidOrderReceipt, type CollectedOrder, type OpenOrderSyncState,
} from "../pos/cukcuk/open-orders-core.ts";

import { addStoreDays, calculateStoreBusinessDate } from "../store-settings/business-time-core.ts";
import type { BusinessTimeSnapshot } from "../store-settings/business-time-adapter-core.ts";
import { tableCollectionTiming, type TableCollectionState, type TableCollectionHealth } from "./table-collection-policy.ts";
import { activeBill, billReviewOrder, orderBillEvidence, paidBelowOrder, paidBill, paidCoverOrder, type BillReceipt, type BillRow, type OrderBill } from "./table-bill-evidence.ts";
import { projectPaidCumulative, type PaidCumulativeEvidence } from "./table-paid-cumulative.ts";

export type TableReceipt = BillReceipt;
export type TableState = "idle" | "unknown" | "occupied" | "reserved" | "paid" | "free";
export type CatalogTable = { id: string; name: string; areaId: string; areaName: string; available: boolean | null;
  displayArea?: "bar" | "floor1" | "floor2" };
export type TableCatalog = { status: "ok" | "not_enabled" | "unavailable"; collectedAt: string | null; tables: CatalogTable[];
  kind?: "verified_static" };
export type TableOrder = {
  id: string; number: string | null; tableName: string | null; startedAt: string; collectedAt: string | null;
  amount: number; verifiedOpen: boolean; detailsNeedReview: boolean;
  /** Vanished from the POS without a provable ending; last facts only, never current or paid.
   * Its table stays unknown unless a clearly newer, independently verified order supersedes it. */
  quarantined?: boolean;
  quarantinedAt?: string;
  /** Pending merge link (contract 6): merged in POS into that order, not paid; never summed or occupying. */
  mergedInto?: { orderId: string; table: string | null };
  /** Status 2, or a Status 1/3 its paid bill is not proven to cover: compared with its bill. Never a payment or an ending. */
  bill?: OrderBill;
  /** Tables this order is placed at: one, or several when a composite name is explained by its merge links. */
  locations?: string[];
  lines: { id: string; name: string; quantity: number; price: number; amount: number; option: boolean; canceled: boolean }[] | null;
};
export type TableTile = CatalogTable & { state: TableState; orders: TableOrder[]; lastPaidAt: string | null; area: string;
  detailEvidence?: string;
  /** Unknown only because an order of this table waits for its paid receipt (display label). */
  paymentPending?: boolean;
  paymentObservation?: { receiptId: number; firstVerifiedAt: string; expiresAt: string; expired: boolean };
  /**
   * Display only: this table's current (or last paid) order spans several tables through verified
   * merge links. target = the surviving order's own table; member = a table merged into it.
   */
  merge?: { role: "target" | "member"; tables: string[]; targetTable: string | null; paid: boolean } };
export type TableOverview = {
  beforeOpening?: boolean;
  collection?: TableCollectionState;
  businessDate: string; serverNow: string; snapshotAt: string | null; catalogAt: string | null;
  catalogStatus: TableCatalog["status"]; snapshotStatus: string; unlinkedReceiptCount: number;
  tables: TableTile[]; unlinked: TableOrder[];
  summary: { total: number | null; occupied: number | null; reserved: null; paid: number | null; free: null; unknown: number;
    occupiedConfirmed?: number | null; occupiedPartial?: boolean;
    paidCumulative: number | null; paidCumulativeEvidence: PaidCumulativeEvidence };
};

const nameKey = (value: string) => value.normalize("NFC").trim().toLocaleLowerCase("vi-VN");
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= 200;

/** Official Tables envelope, fail closed on malformed/duplicate identities. No sample inventory. */
export function parseTableCatalog(value: unknown, collectedAt: string): TableCatalog {
  if (!object(value) || value.Success !== true || value.Code !== 200 || (value.ErrorType != null && value.ErrorType !== 0)) throw Error("TABLES_INVALID");
  let data: unknown = value.Data;
  if (typeof data === "string") data = JSON.parse(data);
  if (!object(data) || !Array.isArray(data.ListTable) || data.ListTable.length > 2000) throw Error("TABLES_INVALID");
  const ids = new Set<string>();
  const tables = data.ListTable.map((row: unknown): CatalogTable => {
    if (!object(row) || !text(row.MapObjectID) || !uuid.test(row.MapObjectID) || !text(row.MapObjectName)
      || !text(row.AreaID) || !uuid.test(row.AreaID) || !text(row.AreaName) || typeof row.IsAvailable !== "boolean") throw Error("TABLES_INVALID");
    const id = row.MapObjectID.toLowerCase();
    if (ids.has(id)) throw Error("TABLES_DUPLICATE_ID");
    ids.add(id);
    return { id, name: row.MapObjectName.trim(), areaId: row.AreaID.toLowerCase(), areaName: row.AreaName.trim(), available: row.IsAvailable };
  });
  return { status: "ok", collectedAt, tables };
}

/** Only literal area labels are recognized; unfamiliar source areas remain visible under their own name. */
export function tableArea(name: string) {
  const key = nameKey(name);
  if (key === "bar") return "bar";
  if (["1층", "tầng 1", "floor 1"].includes(key)) return "floor1";
  if (["2층", "tầng 2", "floor 2"].includes(key)) return "floor2";
  return "other:" + name;
}

export function buildTableOverview(input: {
  businessDate: string; now: Date; catalog: TableCatalog; sync: OpenOrderSyncState | null;
  orders: CollectedOrder[]; receipts: TableReceipt[]; enabled: boolean; readFailed?: boolean;
  cutoff?: string; businessTime?: BusinessTimeSnapshot;
  receiptVersions?: Record<number, string>;
  /** Verified bills (readVerifiedBills) of the orders billReceiptIds names. A missing one keeps its order unknown. */
  bills?: BillRow[];
}): TableOverview {
  const { businessDate, now, catalog, sync } = input;
  const sameBusinessDay = calculateStoreBusinessDate(now, input.cutoff ?? input.businessTime?.cutoff) === businessDate;
  const canonicalReceipts = new Map<number, TableReceipt>();
  let receiptConflict = false;
  for (const row of input.receipts) {
    if (row.businessDate && ![businessDate, addStoreDays(businessDate, 1)].includes(row.businessDate)) continue;
    const receipt = { orderId: row.orderId.trim().toLowerCase(), receiptId: row.receiptId,
      paymentStatus: row.paymentStatus, isCanceled: row.isCanceled, businessDate: row.businessDate,
      tableName: row.tableName?.trim() || null, paidAt: row.paidAt ?? null, itemTotal: row.itemTotal ?? null };
    const previous = canonicalReceipts.get(receipt.receiptId);
    if (!Number.isSafeInteger(receipt.receiptId) || receipt.receiptId <= 0 ||
      previous && JSON.stringify(previous) !== JSON.stringify(receipt)) receiptConflict = true;
    else canonicalReceipts.set(receipt.receiptId, receipt);
  }
  const receipts = [...canonicalReceipts.values()];
  const byId = new Map<string, CollectedOrder>();
  let conflict = false;
  for (const order of input.orders) {
    const id = order.orderId.trim().toLowerCase();
    const normalized = { ...order, orderId: id, raw: {} };
    const previous = byId.get(id);
    if (!id || (previous && JSON.stringify(previous) !== JSON.stringify(normalized))) conflict = true;
    else byId.set(id, normalized);
  }
  const orders = [...byId.values()];
  const nameCounts = new Map<string, number>();
  for (const table of catalog.tables) nameCounts.set(nameKey(table.name), (nameCounts.get(nameKey(table.name)) ?? 0) + 1);
  const uniqueName = (name: string | null | undefined) => !!name && nameCounts.get(nameKey(name)) === 1;
  const catalogName = new Map(catalog.tables.map(table => [nameKey(table.name), table.name]));
  // Verified merge relations of this date: pending links and links/merges closed by a receipt.
  const membersByTarget = new Map<string, CollectedOrder[]>();
  for (const order of orders) {
    const target = order.mergeTargetOrderId?.trim().toLowerCase() || (order.closureReceiptId ? order.closureMergedIntoOrderId?.trim().toLowerCase() : "");
    if (order.businessDate !== businessDate || !target || order.quarantinedAt) continue;
    membersByTarget.set(target, [...(membersByTarget.get(target) ?? []), order]);
  }
  const memberTablesOf = (orderId: string) => (membersByTarget.get(orderId) ?? []).map(member => mergeTableTokens(member.tableName))
    .filter((parts): parts is string[] => parts?.length === 1).map(parts => nameKey(parts[0]));
  /**
   * Tables a POS TableName places an order at. A single catalog name as before. A composite name
   * ("BAR9, 2") only when every part is a catalog table and all parts but at most one (the
   * surviving order's own table) are the single tables of orders verified as merged into it.
   * Anything else stays unlocated (never split by guess).
   */
  const locate = (name: string | null | undefined, orderId: string): string[] | null => {
    if (!name?.trim()) return null;
    if (uniqueName(name)) return [nameKey(name)];
    const tokens = mergeTableTokens(name);
    if (!tokens || tokens.length < 2 || !tokens.every(uniqueName)) return null;
    const memberTables = memberTablesOf(orderId);
    const keys = tokens.map(nameKey);
    const own = keys.filter(table => !memberTables.includes(table));
    return own.length <= 1 && own.length < keys.length ? keys : null;
  };
  const primaryOf = (name: string | null | undefined, orderId: string) => {
    const keys = locate(name, orderId);
    if (!keys || keys.length < 2) return null;
    const memberTables = memberTablesOf(orderId);
    return keys.find(table => !memberTables.includes(table)) ?? null;
  };
  const classified = classifyOrdersForBusinessDate(orders, receipts, businessDate);
  const kpi = buildOpenOrderKpi({ enabled: input.enabled, businessDate, now, sync,
    classified: conflict ? null : classified, isLiveBusinessDay: true, isClosed: false, paid: { amount: 0, receiptCount: 0 } });
  // A failed latest attempt or a future timestamp cannot certify a current physical seat.
  const currentSync = sameBusinessDay && sync?.businessDate === businessDate ? sync : null;
  const age = currentSync?.lastSuccessAt ? now.getTime() - Date.parse(currentSync.lastSuccessAt) : NaN;
  const snapshotOk = sameBusinessDay && kpi.status === "ok" && !sync?.lastErrorCode && age >= 0 && !input.readFailed && !receiptConflict;
  const timing = tableCollectionTiming(now, businessDate, input.businessTime);
  const hasSuccess = !!currentSync?.lastSuccessAt;
  let health: TableCollectionHealth = !input.enabled ? "disabled" : input.readFailed ? "read_failed"
    : !sameBusinessDay ? "unavailable"
    : currentSync?.lastErrorCode ? "collection_failed" : conflict || receiptConflict ? "evidence_conflict"
    : !Number.isFinite(now.getTime()) || hasSuccess && (!Number.isFinite(age) || age < 0) ? "unavailable"
    : snapshotOk ? "healthy" : hasSuccess && age > DEFAULT_STALE_AFTER_MS ? "stale"
    : hasSuccess ? "unavailable" : timing.beforeFirstDeadline ? "waiting" : "delayed";
  const waiting = health === "waiting";
  const globalFailure = !snapshotOk && !waiting;
  const catalogAge = catalog.collectedAt ? now.getTime() - Date.parse(catalog.collectedAt) : NaN;
  // Verified static identities do not expire like live availability. Order freshness still gates occupancy.
  const catalogOk = catalog.status === "ok" && (catalog.kind === "verified_static" || catalogAge >= 0 && catalogAge <= DEFAULT_STALE_AFTER_MS);
  const openIds = new Set(classified.open.map(order => order.orderId));
  // Status 2: decided only by its bill, item by item. Status 1/3: only when worth more than its paid bill, or
  // still listed after it; every other one keeps the existing rule. The shared sales classification is unchanged.
  const billRows = new Map((input.bills ?? []).map(bill => [bill.receiptId, bill]));
  const orderBills = new Map<string, OrderBill>();
  /** Paid, but not proven to be the end of the order: its table is neither paid nor cleanable. */
  const unsettledIds = new Set<string>();
  for (const order of orders) {
    const below = paidBelowOrder(order, receipts, businessDate);
    const cover = !below && paidCoverOrder(order, orders, receipts, businessDate);
    if (!below && !cover && !billReviewOrder(order, businessDate)) continue;
    // An unpaid merged or unlocated order keeps its own rules; a paid one must still prove its ending.
    const paid = paidBill(order, receipts);
    if (!paid && (membersByTarget.has(order.orderId) || !uniqueName(order.tableName))) continue;
    const bill = orderBillEvidence({ order, receipts, bills: billRows, businessDate, now, cover,
      sameTable: name => !!name && (order.tableName?.trim() ? nameKey(name) === nameKey(order.tableName) : paid),
      sameDay: at => calculateStoreBusinessDate(at, input.cutoff) === businessDate })
      // A bill whose lines agree while its total does not is contradictory, not settled.
      ?? (below ? { relation: "review" as const, reason: "paid_unverified" as const } : null);
    if (bill) orderBills.set(order.orderId, bill);
    if (bill && paid) unsettledIds.add(order.orderId);
  }
  // Reuse the same receipt policy for each excluded order: confirmed paid predecessors
  // are history, not competing occupancy candidates. Unknown/conflicting orders still block.
  const convertedIds = new Set(orders.filter(order => order.businessDate === businessDate && !openIds.has(order.orderId)
    && classifyOrdersForBusinessDate([order], receipts, businessDate).converted === 1).map(order => order.orderId));
  // Merged in POS into another order with a verified single paid receipt: history, not occupancy.
  const mergedIds = new Set(orders.filter(order => order.businessDate === businessDate
    && classifyOrdersForBusinessDate([order], receipts, businessDate).merged === 1).map(order => order.orderId));
  const revokedIds = new Set(orders.filter(order => order.businessDate === businessDate
    && classifyOrderStatus(order.status) === "paid_candidate"
    && classifyOrdersForBusinessDate([order], receipts, businessDate).receiptCanceled === 1).map(order => order.orderId));
  // Canceled payment of a merged group: nothing proves how any of its tables ended.
  const canceledGroupAt = new Map<string, number>();
  const paidByOrder = new Map<string, TableReceipt>();
  const currentPaid = receipts.filter(receipt => receipt.businessDate === businessDate
    && receipt.paymentStatus === 3 && receipt.isCanceled === false);
  for (const receipt of currentPaid) {
    const single = singlePaidOrderReceipt(receipt.orderId, businessDate, receipts);
    const paidTime = receipt.paidAt ? Date.parse(receipt.paidAt) : NaN;
    const sourceOrder = byId.get(receipt.orderId);
    if (single?.receiptId === receipt.receiptId && receipt.orderId && receipt.tableName && Number.isFinite(paidTime)
      && (!sourceOrder || Date.parse(sourceOrder.orderDate) <= paidTime)
      && paidTime <= now.getTime() && calculateStoreBusinessDate(new Date(paidTime), input.cutoff) === businessDate) {
      paidByOrder.set(receipt.orderId, receipt);
    }
  }
  // POS drops the table name once an order reaches Status 4, but the receipt collector may
  // still hold that order's receipt as pending for up to one run. Its single active receipt
  // still names the table: place the order there (that table stays unknown) rather than
  // leaving it unlocated, which would mark every other table unknown until the next run.
  // With no receipt at all yet, the DB's last provider-listed table for this same order and
  // date places it (that table only is unknown, shown as payment confirmation). It is never a
  // current location: a receipt naming another table makes both tables unknown.
  const pendingTableByOrder = new Map<string, string>();
  const locationConflicts = new Set<string>();
  for (const order of orders) {
    if (order.businessDate !== businessDate || order.tableName?.trim() || paidByOrder.has(order.orderId)
      || classifyOrderStatus(order.status) !== "paid_candidate") continue;
    const active = receipts.filter(receipt => receipt.orderId === order.orderId
      && !(receipt.isCanceled === true || receipt.paymentStatus === 4 || receipt.paymentStatus === 5));
    const seenAt = order.lastTableObservedAt ? Date.parse(order.lastTableObservedAt) : NaN;
    const lastTable = order.lastTableName?.trim() && Number.isFinite(seenAt) && Date.parse(order.orderDate) <= seenAt
      && seenAt <= now.getTime() && (!order.providerObservedAt || seenAt <= Date.parse(order.providerObservedAt))
      && calculateStoreBusinessDate(new Date(seenAt), input.cutoff) === businessDate ? order.lastTableName.trim() : null;
    if (active.length === 1 && active[0].tableName) {
      pendingTableByOrder.set(order.orderId, active[0].tableName);
      if (lastTable && nameKey(lastTable) !== nameKey(active[0].tableName)) {
        for (const name of [lastTable, active[0].tableName]) {
          locationConflicts.add(nameKey(name));
          for (const part of mergeTableTokens(name) ?? []) locationConflicts.add(nameKey(part));
        }
      }
    } else if (active.length === 0 && lastTable) pendingTableByOrder.set(order.orderId, lastTable);
    else if (active.length > 1 && lastTable && active.every(receipt => mergeTableTokens(receipt.tableName)?.every(uniqueName))
      && active.some(receipt => mergeTableTokens(receipt.tableName)!.length > 1)) {
      // A merged bill and another active one on the same order: every table they name is unknown, not the
      // whole store. Ordinary orders keep the existing conflict rule (unlocated).
      pendingTableByOrder.set(order.orderId, lastTable);
      for (const name of [lastTable, ...active.map(receipt => receipt.tableName!)])
        for (const part of mergeTableTokens(name) ?? [name]) locationConflicts.add(nameKey(part));
    }
  }
  const reviewIds = new Set(kpi.detailWarnings?.map(review => review.orderId) ?? []);
  /** Status 2 orders that hold exactly what their bill lists: waiting for the payment, still unknown. */
  const billPendingIds = new Set<string>();
  const projected = orders.filter(order => order.businessDate === businessDate && classifyOrderStatus(order.status) !== "canceled").map((order): TableOrder => {
    const observedAge = order.providerObservedAt ? now.getTime() - Date.parse(order.providerObservedAt) : NaN;
    const bill = orderBills.get(order.orderId);
    const fresh = snapshotOk && observedAge >= 0 && observedAge <= DEFAULT_STALE_AFTER_MS
      && Date.parse(order.providerObservedAt!) <= Date.parse(sync!.lastSuccessAt!)
      && Date.parse(order.orderDate) <= Date.parse(order.providerObservedAt!)
      && Date.parse(order.orderDate) <= now.getTime()
      && calculateStoreBusinessDate(order.orderDate, input.cutoff) === businessDate;
    if (bill?.relation === "same" && fresh) billPendingIds.add(order.orderId);
    return { id: order.orderId, number: order.orderNo, tableName: order.tableName?.trim() || paidByOrder.get(order.orderId)?.tableName
      || pendingTableByOrder.get(order.orderId) || null,
      startedAt: order.orderDate, collectedAt: order.providerObservedAt ?? null, amount: order.totalAmount,
      // Still listed at its table with items no bill covers: in progress, like Status 1/3.
      verifiedOpen: fresh && (openIds.has(order.orderId) || bill?.relation === "unbilled"),
      detailsNeedReview: reviewIds.has(order.orderId) || !order.lines,
      ...(bill ? { bill } : {}),
      ...(order.quarantinedAt ? { quarantined: true, quarantinedAt: order.quarantinedAt } : {}),
      ...(order.mergeTargetOrderId && !order.closureReceiptId ? { mergedInto: { orderId: order.mergeTargetOrderId.trim().toLowerCase(),
        table: order.mergeTargetTable?.trim() || null } } : {}),
      lines: order.lines?.map(line => ({ id: line.detailId, name: line.itemName, quantity: line.quantity, price: line.price,
        amount: line.amount, option: line.isOption, canceled: line.isCanceled })) ?? null };
  });
  const contradictoryNames = new Set<string>();
  for (const order of orders) {
    const receipt = paidByOrder.get(order.orderId);
    if (order.businessDate === businessDate && order.tableName?.trim() && receipt
      && nameKey(order.tableName) !== nameKey(receipt.tableName!)) {
      contradictoryNames.add(nameKey(order.tableName));
      contradictoryNames.add(nameKey(receipt.tableName!));
    }
  }
  // A quarantined order's own last composite TableName ("BAR6, BAR4") whose every part is exactly one
  // catalog table: its unknown is confined to those tables instead of every table of the store. Last
  // facts only: never a merge relation, a current seat, a payment or a receipt link.
  const quarantineOnly = new Set<string>();
  const quarantinedComposite = (order: TableOrder) => {
    const name = order.quarantined ? byId.get(order.id)?.tableName : null;
    const tokens = mergeTableTokens(name);
    return tokens && tokens.length > 1 && tokens.every(uniqueName) ? tokens.map(nameKey) : null;
  };
  for (const order of projected) {
    let keys = locate(order.tableName, order.id);
    if (!keys && (keys = quarantinedComposite(order))) quarantineOnly.add(order.id);
    if (keys) order.locations = keys.map(key => catalogName.get(key) ?? key);
    // Every table its order or its paid bill names stays unknown, also when only the bill names a merged one.
    // A canceled bill of the same order names where it was, not where it is: other guests may sit there now.
    if (unsettledIds.has(order.id)) for (const name of [order.tableName, receipts.find(receipt => receipt.orderId === order.id && activeBill(receipt))?.tableName])
      for (const part of mergeTableTokens(name) ?? []) locationConflicts.add(nameKey(part));
  }
  const locationKeys = (order: TableOrder) => order.locations?.map(nameKey) ?? [];
  const projectedById = new Map(projected.map(order => [order.id, order]));
  // A pending link is shown through its target only while the target is placed at the member's
  // table. Otherwise the member stays an ordinary unverified order of its table (unknown).
  const linkedIds = new Set(projected.filter(order => {
    if (!order.mergedInto || quarantineOnly.has(order.mergedInto.orderId)) return false;
    const target = projectedById.get(order.mergedInto.orderId);
    const table = mergeTableTokens(order.tableName);
    return !!target && table?.length === 1 && locationKeys(target).includes(nameKey(table[0]));
  }).map(order => order.id));
  const assigned = new Set(projected.filter(order => order.locations?.length).map(order => order.id));
  const unlinked = projected.filter(order => !assigned.has(order.id));
  const unlocatedOrder = unlinked.some(order => !convertedIds.has(order.id) && !revokedIds.has(order.id) && !mergedIds.has(order.id) && !linkedIds.has(order.id));
  const receiptTables = (receipt: TableReceipt) => locate(receipt.tableName, receipt.orderId) ?? [];
  // Tables a canceled bill names, also after its members were released (no relation left to locate by):
  // another order at one of them started before the bill and was not settled by an earlier payment.
  const billTables = (receipt: TableReceipt) => {
    const tokens = mergeTableTokens(receipt.tableName);
    if (!tokens?.every(uniqueName)) return [];
    const keys = tokens.map(nameKey), at = receipt.paidAt ? Date.parse(receipt.paidAt) : Infinity;
    return tokens.length === 1 || projected.some(order => order.id !== receipt.orderId && locationKeys(order).some(key => keys.includes(key))
      && Date.parse(order.startedAt) <= at && !(Date.parse(paidByOrder.get(order.id)?.paidAt ?? "") <= at)) ? keys : [];
  };
  for (const id of revokedIds) {
    const canceled = receipts.filter(receipt => receipt.orderId === id);
    // The next collection releases or quarantines the members; the canceled bill still names the group.
    if (!membersByTarget.has(id) && !canceled.some(receipt => billTables(receipt).length > 1)) continue;
    const at = Math.max(...canceled.map(receipt => receipt.paidAt ? Date.parse(receipt.paidAt) : NaN));
    // Only the group's own tables; the rest of the board keeps its state.
    for (const key of [...canceled.flatMap(billTables), ...memberTablesOf(id), ...(locate(byId.get(id)?.lastTableName, id) ?? [])]) {
      const previous = canceledGroupAt.get(key);
      canceledGroupAt.set(key, Math.max(previous ?? -Infinity, Number.isFinite(at) ? at : Infinity));
    }
  }
  const unlinkedReceiptCount = currentPaid.filter(receipt => !paidByOrder.has(receipt.orderId)
    || !receiptTables(receipt).length).length;
  const tables = catalog.tables.map((table): TableTile => {
    const unique = nameCounts.get(nameKey(table.name)) === 1;
    const here = nameKey(table.name);
    const matches = unique ? projected.filter(order => locationKeys(order).includes(here)) : [];
    const candidates = matches.filter(order => (!convertedIds.has(order.id) || unsettledIds.has(order.id)) && !revokedIds.has(order.id) && !mergedIds.has(order.id)
      && !linkedIds.has(order.id));
    const settlements = [...paidByOrder.values()].filter(receipt => unique && receiptTables(receipt).includes(here));
    const last = settlements.sort((a, b) => Date.parse(b.paidAt!) - Date.parse(a.paidAt!))[0];
    const issues = receipts.filter(receipt => receipt.businessDate === businessDate && receipt.tableName
      && (nameKey(receipt.tableName) === here || receiptTables(receipt).includes(here)) && !paidByOrder.has(receipt.orderId)
      && !(receipt.isCanceled === true || receipt.paymentStatus === 4 || receipt.paymentStatus === 5));
    const receiptIssue = issues.length > 0;
    const mismatchedReceipt = matches.some(order => {
      const receipt = paidByOrder.get(order.id);
      return receipt && !receiptTables(receipt).includes(here);
    });
    // A quarantined order is superseded only by a later generation: every remaining order at
    // this table started strictly after the latest quarantine commit (so none of them can be the
    // merge target A vanished into) and is either verified open or settled by its own single
    // paid receipt. A itself is never closed or paid; anything weaker keeps the table unknown.
    const quarantined = candidates.filter(order => order.quarantined);
    const live = candidates.filter(order => !order.quarantined);
    const cutoff = quarantined.length ? Math.max(...quarantined.map(order => Date.parse(order.quarantinedAt ?? ""))) : NaN;
    const newer = (order: TableOrder) => Number.isFinite(cutoff) && Date.parse(order.startedAt) > cutoff;
    const lastSuccessor = last ? matches.find(order => order.id === last.orderId) : undefined;
    const superseded = quarantined.length > 0 && Number.isFinite(cutoff) && snapshotOk && !receiptIssue
      && quarantined.every(order => Date.parse(order.collectedAt ?? "") <= Date.parse(order.quarantinedAt!))
      && live.every(order => order.verifiedOpen && newer(order))
      && (live.length > 0 || !!lastSuccessor && !lastSuccessor.quarantined && newer(lastSuccessor));
    const current = superseded ? live : candidates;
    let state: TableState = "idle", paymentPending = false;
    if (!catalogOk || globalFailure || !unique || conflict || receiptConflict || mismatchedReceipt || contradictoryNames.has(nameKey(table.name))
      || locationConflicts.has(nameKey(table.name))) state = "unknown";
    else if (current.length) {
      state = snapshotOk && current.every(order => order.verifiedOpen) ? "occupied" : "unknown";
      // Display only: still unknown (no paid, idle, cleaning or auto-normal), but the sole
      // reason is an order of this table waiting for its paid receipt.
      paymentPending = state === "unknown" && snapshotOk
        && issues.every(receipt => current.some(order => order.id === receipt.orderId && (pendingTableByOrder.has(order.id) || billPendingIds.has(order.id) || order.verifiedOpen && !!order.bill)))
        && current.every(order => order.verifiedOpen || (pendingTableByOrder.has(order.id) || billPendingIds.has(order.id)) && !order.quarantined);
    }
    else if (unlocatedOrder || receiptIssue || matches.some(order => convertedIds.has(order.id) && !paidByOrder.has(order.id))) state = "unknown";
    else if (snapshotOk && last) state = "paid";
    // A later payment of this table alone supersedes a canceled merged payment; an older one does not.
    const canceledAt = canceledGroupAt.get(here);
    if (canceledAt !== undefined && (state === "idle" || state === "paid" && !(Date.parse(last!.paidAt!) > canceledAt))) state = "unknown";
    // Before the first collection, an open shop's unobserved seats are never certified idle.
    if (waiting && !timing.beforeOpening && state === "idle") state = "unknown";
    // Merge display only (no own state or color). A newer order placed at this table alone takes
    // precedence over a merge that merely covers it.
    let merge: TableTile["merge"];
    const spanning = state === "occupied" || state === "unknown" && paymentPending
      ? current.find(order => (order.locations?.length ?? 0) > 1 && !quarantineOnly.has(order.id))
      : state === "paid" && last ? projectedById.get(last.orderId) : undefined;
    const spanTables = state === "paid" && last ? receiptTables(last) : spanning ? locationKeys(spanning) : [];
    if (spanning && spanTables.length > 1 && spanTables.includes(here)) {
      const primary = primaryOf(state === "paid" ? last!.tableName : spanning.tableName, spanning.id);
      const role = primary === here ? "target" as const : "member" as const;
      const ownNewer = state === "occupied" && current.some(order => order !== spanning && locationKeys(order).length === 1);
      if (role === "target" || !ownNewer) merge = { role, paid: state === "paid", targetTable: primary ? catalogName.get(primary) ?? primary : null,
        tables: spanTables.filter(key => key !== here).map(key => catalogName.get(key) ?? key) };
    }
    return { ...table, area: table.displayArea ?? tableArea(table.areaName), state, orders: matches,
      ...(paymentPending ? { paymentPending: true } : {}), ...(merge ? { merge } : {}),
      // Include receipt/closure changes that may leave the displayed state and paid time unchanged.
      // Explicit fields only: never expose provider raw/customer data or collection timestamps.
      detailEvidence: JSON.stringify([
        orders.filter(order => matches.some(match => match.id === order.orderId)).map(order =>
          [order.orderId, order.status, order.closureReceiptId, order.closureMergedIntoOrderId,
            ...(order.quarantinedAt ? [order.quarantinedAt] : []), ...(order.mergeTargetOrderId ? [order.mergeTargetOrderId] : [])]).sort(),
        receipts.filter(receipt => receipt.tableName && nameKey(receipt.tableName) === nameKey(table.name)
          || matches.some(match => match.id === receipt.orderId)).map(receipt =>
          [receipt.receiptId, receipt.orderId, receipt.paymentStatus, receipt.isCanceled, receipt.businessDate, receipt.tableName, receipt.paidAt,
            input.receiptVersions?.[receipt.receiptId]]).sort(),
        ...(matches.some(match => match.bill) ? [matches.flatMap(match => match.bill ? [[match.id, match.bill]] : [])] : []),
      ]),
      lastPaidAt: last?.paidAt ?? null };
  });
  const unknown = tables.filter(table => table.state === "unknown").length;
  const countable = catalogOk && snapshotOk && unknown === 0 && !unlocatedOrder;
  const paidCumulativeEvidence = projectPaidCumulative({ businessDate, now,
    healthy: snapshotOk && !conflict && !receiptConflict, receipts, cutoff: input.cutoff });
  const hasCurrentEvidence = projected.length > 0 || receipts.some(receipt => receipt.businessDate === businessDate
    && !(receipt.isCanceled === true || receipt.paymentStatus === 4 || receipt.paymentStatus === 5));
  // Partial collection: the latest run committed, but some earlier orders vanished without a
  // provable ending. Their tables (or, when unlocated, every non-occupied table) stay unknown.
  if (health === "healthy" && projected.some(order => order.quarantined)) health = "partial";
  else if (health === "healthy" && (unknown > 0 || unlocatedOrder || unlinkedReceiptCount > 0)
    || health === "waiting" && (hasCurrentEvidence || [...nameCounts.values()].some(count => count !== 1))) health = "evidence_conflict";
  return {
    // Display metadata only. Collection windows, tile states and count contracts stay independent.
    beforeOpening: timing.beforeOpening,
    collection: { phase: timing.phase, health, normalWaiting: health === "waiting" && catalogOk && !hasCurrentEvidence, hasSuccess },
    businessDate, serverNow: now.toISOString(), snapshotAt: kpi.lastSuccessAt, catalogAt: catalog.collectedAt,
    catalogStatus: catalog.status, snapshotStatus: snapshotOk ? "ok" : waiting ? "waiting"
      : kpi.status === "ok" ? "unavailable" : kpi.status,
    tables, unlinked, unlinkedReceiptCount,
    // idle and paid never certify physical vacancy. Unknown totals remain null, not zero.
    summary: { total: catalog.status === "ok" ? tables.length : null,
      occupied: countable ? tables.filter(table => table.state === "occupied").length : null,
      occupiedConfirmed: catalogOk && snapshotOk && !conflict && !receiptConflict ? tables.filter(table => table.state === "occupied").length : null,
      occupiedPartial: catalogOk && snapshotOk && !conflict && !receiptConflict && (unknown > 0 || unlocatedOrder),
      paid: countable && unlinkedReceiptCount === 0 ? tables.filter(table => table.state === "paid").length : null,
      reserved: null, free: null, unknown,
      paidCumulative: paidCumulativeEvidence.count, paidCumulativeEvidence },
  };
}
