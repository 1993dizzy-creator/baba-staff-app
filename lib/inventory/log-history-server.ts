import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { withCurrentInventoryNames } from "./current-item-names-server";
import { fetchPreviousKegSessionSummariesByLogId } from "./keg-replacement-summary";
import { isInventoryRpcMissing } from "./rpc-availability";
import type { HistoryCursor, HistoryGroup, HistoryLog } from "./log-history-model";

export function parseHistoryRequest(params: URLSearchParams) {
  const lang = params.get("lang") ?? "ko", part = params.get("part") ?? "all", action = params.get("action") ?? "all";
  const keyword = (params.get("search") ?? "").trim().toLowerCase();
  const limit = Number(params.get("limit") ?? 100);
  let cursor: HistoryCursor | null = null;
  if (params.has("cursor")) {
    try { cursor = JSON.parse(params.get("cursor")!); } catch { throw new Error("invalid_history_query"); }
    if (!cursor || typeof cursor.at !== "string" || !Number.isFinite(Date.parse(cursor.at)) || !Number.isSafeInteger(cursor.id) || cursor.id <= 0) throw new Error("invalid_history_query");
  }
  if (!["ko", "vi"].includes(lang) || !["all", "create", "update", "delete"].includes(action)
    || keyword.length > 4096 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("invalid_history_query");
  const groupKey = params.get("groupKey");
  if (params.get("mode") === "groupHistory" && (groupKey === null || groupKey.length > 32768)) throw new Error("invalid_history_query");
  return { p_keyword: keyword, p_lang: lang, p_part: part, p_action: action, p_limit: limit,
    p_before_at: cursor?.at ?? null, p_before_id: cursor?.id ?? null, ...(params.get("mode") === "groupHistory" ? { p_group_key: groupKey } : {}) };
}

async function enrich(supabase: SupabaseClient, rows: HistoryLog[]) {
  // At most one page, never the entire historical Keg/session/name set.
  const summaries = await fetchPreviousKegSessionSummariesByLogId(supabase, rows.filter(row => row.source === "keg_replace").map(row => row.id));
  return withCurrentInventoryNames(supabase, rows.map(row => summaries.has(row.id) ? { ...row, previousKegSummary: summaries.get(row.id) } : row));
}

export async function readInventoryHistory(supabase: SupabaseClient, params: URLSearchParams) {
  const args = parseHistoryRequest(params);
  const detail = params.get("mode") === "groupHistory";
  const name = detail ? "inventory_log_group_history_v1" : "inventory_log_groups_v1";
  const result = await supabase.rpc(name, args);
  if (result.error) {
    if (isInventoryRpcMissing(result.error, name)) {
      console.info("[INVENTORY_HISTORY_PATH]", { mode: "legacy", reason: "rpc_missing", rpc: name });
      return { unavailable: true as const };
    }
    console.error("[INVENTORY_HISTORY_RPC_ERROR]", { rpc: name, code: result.error.code });
    throw result.error;
  }
  const data = result.data as { groups?: HistoryGroup[]; data?: HistoryLog[]; totalCount?: number; groupCount?: number; hasMore: boolean; nextCursor: HistoryCursor | null };
  const rows = detail ? data?.data : data?.groups;
  if (!data || !Array.isArray(rows) || rows.length > args.p_limit || typeof data.hasMore !== "boolean"
    || (data.hasMore && (!data.nextCursor || !Number.isSafeInteger(data.nextCursor.id) || !Number.isFinite(Date.parse(data.nextCursor.at))))
    || (!detail && (!Number.isSafeInteger(data.totalCount) || data.totalCount! < 0 || !Number.isSafeInteger(data.groupCount) || data.groupCount! < 0))) throw new Error("invalid_history_rpc_response");
  if (detail) return { unavailable: false as const, mode: "groups" as const, ...data, data: await enrich(supabase, data.data!) };
  const enriched = await enrich(supabase, data.groups!.map(group => group.latest));
  return { unavailable: false as const, mode: "groups" as const, ...data, groups: data.groups!.map((group, i) => ({ ...group, latest: enriched[i] })) };
}
