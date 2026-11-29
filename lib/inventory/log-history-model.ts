export type HistoryLog = {
  id: number;
  item_id?: number | null;
  created_at?: string | null;
  [key: string]: unknown;
};
export type HistoryQuery = { search: string; lang: string; part: string; action: string };
export type HistoryCursor = { at: string; id: number };
export type HistoryGroup = { groupKey: string; matchCount: number; latest: HistoryLog };
export const historyQueryKey = (query: HistoryQuery) => JSON.stringify([query.search.trim().toLowerCase(), query.lang, query.part, query.action]);

export function inventoryHistoryGroupKey(log: HistoryLog) {
  return log.item_id != null ? `item-${log.item_id}`
    : [log.part || "", log.code || "", log.item_name || "", log.item_name_vi || ""].join("|");
}

// Same millisecond + submillisecond + ID ordering as the original audit page.
export function compareHistoryLogs(a: HistoryLog, b: HistoryLog) {
  const time = (s: unknown) => s ? new Date(String(s)).getTime() : 0;
  const fraction = (s: unknown) => Number((String(s ?? "").match(/\.(\d+)/)?.[1] || "").slice(3).padEnd(6, "0"));
  return time(b.created_at) - time(a.created_at) || fraction(b.created_at) - fraction(a.created_at) || b.id - a.id;
}

export function filterHistoryLogs(logs: HistoryLog[], query: HistoryQuery) {
  const keyword = query.search.trim().toLowerCase();
  return logs.filter(log => {
    const name = String(query.lang === "vi" ? log.item_name_vi || log.item_name || "-" : log.item_name || log.item_name_vi || "-").toLowerCase();
    const category = String(query.lang === "vi" ? log.category_vi || log.category || "-" : log.category || log.category_vi || "-").toLowerCase();
    return (query.action === "all" || log.action === query.action || (query.action === "update" && log.action === "receipt_edit"))
      && (query.part === "all" || log.part === query.part)
      && (!keyword || name.includes(keyword) || category.includes(keyword) || String(log.code || "").toLowerCase().includes(keyword));
  }).sort(compareHistoryLogs);
}
