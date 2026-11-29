import { unpackInventoryLogNames } from "./log-page-transport";
import { historyQueryKey, type HistoryCursor, type HistoryGroup, type HistoryLog, type HistoryQuery } from "./log-history-model";

export type HistoryDetail = { rows: HistoryLog[]; loading: boolean; error: boolean; loaded: boolean; hasMore: boolean; cursor: HistoryCursor | null };
export type HistoryState = {
  mode: "unknown" | "legacy" | "groups";
  queryKey: string;
  groups: HistoryGroup[];
  totalCount: number;
  groupCount: number;
  hasMore: boolean;
  cursor: HistoryCursor | null;
  legacyLogs: HistoryLog[];
  notes?: Array<Record<string, unknown>>;
  loading: boolean;
  error: boolean;
  details: Record<string, HistoryDetail>;
};

// Request ownership and caches live outside React render closures. Query changes
// invalidate all in-flight requests; detail responses are keyed to their group.
export class InventoryHistoryClient {
  state: HistoryState = { mode: "unknown", queryKey: "", groups: [], totalCount: 0, groupCount: 0,
    hasMore: false, cursor: null, legacyLogs: [], loading: true, error: false, details: {} };
  private version = 0;
  private query: HistoryQuery | null = null;
  private controllers = new Set<AbortController>();
  constructor(private changed: (state: HistoryState) => void, private request: typeof fetch = fetch) {}
  private publish(patch: Partial<HistoryState>) { this.state = { ...this.state, ...patch }; this.changed(this.state); }
  cancel() { this.version++; for (const controller of this.controllers) controller.abort(); this.controllers.clear(); }
  private async read(mode: string, query: HistoryQuery, cursor?: HistoryCursor | null, groupKey?: string) {
    const params = new URLSearchParams({ mode, search: query.search, lang: query.lang, part: query.part, action: query.action });
    if (cursor) params.set("cursor", JSON.stringify(cursor));
    if (groupKey !== undefined) params.set("groupKey", groupKey);
    const controller = new AbortController(); this.controllers.add(controller);
    try {
      const response = await this.request(`/api/inventory/logs?${params}`, { cache: "no-store", signal: controller.signal });
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error("history_read_failed");
      return body;
    } finally { this.controllers.delete(controller); }
  }
  async refresh(query: HistoryQuery, force = false) {
    this.cancel(); const version = this.version; this.query = query;
    // The uninstalled-DB path keeps the full 03B response and filters locally.
    if (this.state.mode === "legacy" && !force) {
      this.publish({ queryKey: historyQueryKey(query), loading: false, error: false }); return;
    }
    this.publish({ loading: true, error: false });
    try {
      const body = await this.read("groups", query);
      if (version !== this.version) return;
      if (body.mode === "legacy") {
        if (body.notesResult?.ok) this.publish({ notes: body.notesResult.data });
        if (!body.logsResult?.ok) throw new Error("history_read_failed");
        this.publish({ mode: "legacy", legacyLogs: unpackInventoryLogNames<HistoryLog>(body.logsResult), details: {},
          queryKey: historyQueryKey(query), loading: false, error: false, ...(body.notesResult?.ok ? { notes: body.notesResult.data } : {}) });
      } else {
        this.publish({ mode: "groups", groups: body.groups, totalCount: body.totalCount, groupCount: body.groupCount,
          hasMore: body.hasMore, cursor: body.nextCursor, details: {}, queryKey: historyQueryKey(query), loading: false, error: false,
          ...(body.notesResult?.ok ? { notes: body.notesResult.data } : {}) });
      }
    } catch { if (version === this.version) this.publish({ loading: false, error: true }); }
  }
  async loadGroups() {
    if (this.state.loading || !this.state.hasMore || !this.query) return;
    const version = this.version; this.publish({ loading: true, error: false });
    try {
      const body = await this.read("groups", this.query, this.state.cursor);
      if (version !== this.version) return;
      if (body.mode !== "groups") throw new Error("history_mode_changed");
      const groups = new Map(this.state.groups.map(group => [group.groupKey, group]));
      for (const group of body.groups as HistoryGroup[]) groups.set(group.groupKey, group);
      this.publish({ groups: [...groups.values()], totalCount: body.totalCount, groupCount: body.groupCount,
        hasMore: body.hasMore, cursor: body.nextCursor, loading: false });
    } catch { if (version === this.version) this.publish({ loading: false, error: true }); }
  }
  async loadDetail(groupKey: string, more = false) {
    if (this.state.mode !== "groups" || this.state.loading || !this.query) return;
    const previous = this.state.details[groupKey];
    if (previous?.loading || (!more && previous?.loaded) || (more && !previous?.hasMore)) return;
    const version = this.version;
    const value: HistoryDetail = { ...(previous ?? { rows: [], loaded: false, hasMore: false, cursor: null }), loading: true, error: false };
    this.publish({ details: { ...this.state.details, [groupKey]: value } });
    try {
      const body = await this.read("groupHistory", this.query, more ? value.cursor : null, groupKey);
      if (version !== this.version) return;
      const rows = new Map((more ? value.rows : []).map(row => [row.id, row]));
      for (const row of body.data as HistoryLog[]) rows.set(row.id, row);
      this.publish({ details: { ...this.state.details, [groupKey]: { rows: [...rows.values()], loaded: true, loading: false,
        error: false, hasMore: body.hasMore, cursor: body.nextCursor } } });
    } catch {
      if (version === this.version) this.publish({ details: { ...this.state.details, [groupKey]: { ...value, loading: false, error: true } } });
    }
  }
  async afterDelete(logId: number) {
    // Reflect the confirmed write even if refresh fails. The next refresh also
    // selects a successor card/removes empty groups and refreshes both counts.
    const group = this.state.groups.find(group => this.state.details[group.groupKey]?.rows.some(row => row.id === logId) || group.latest.id === logId);
    const details = Object.fromEntries(Object.entries(this.state.details).map(([key, value]) => [key, { ...value, rows: value.rows.filter(row => row.id !== logId) }]));
    this.publish({ legacyLogs: this.state.legacyLogs.filter(row => row.id !== logId), details,
      totalCount: Math.max(0, this.state.totalCount - (group ? 1 : 0)),
      groupCount: Math.max(0, this.state.groupCount - (group?.matchCount === 1 ? 1 : 0)),
      groups: this.state.groups.filter(g => g !== group || g.matchCount > 1).map(g => {
        if (g !== group) return g;
        const successor = details[g.groupKey]?.rows[0];
        return { ...g, matchCount: g.matchCount - 1, latest: g.latest.id === logId && successor ? successor : g.latest };
      }) });
    if (this.query) await this.refresh(this.query, true);
  }
}
