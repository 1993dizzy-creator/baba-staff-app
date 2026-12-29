// Persist adapter: Zalo webhook -> public.reservation_inbox_ingest_v1 (service_role RPC).
// The RPC deduplicates on (chat id, message id) and returns stored | duplicate; any error or
// unexpected answer throws ZaloInboxPersistError so the webhook answers 503 (not ACKed).
// Error details from the database are never logged or returned: only a short code.
import {
  ZaloInboxPersistError,
  hasZaloMessageReference,
  type ZaloInboxEntry,
  type ZaloInboxPersist,
  type ZaloInboxPersistResult,
} from "../zalo/webhook-poc.ts";
import { isDateKey, localVisit } from "./policy.ts";
import { analyzeZaloReservation } from "./zalo-candidate.ts";

export type InboxRpcClient = {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { code?: string } | null }>;
};

export const INBOX_INGEST_RPC = "reservation_inbox_ingest_v1";
export const ZALO_AUTO_INGEST_RPC = "reservation_zalo_ingest_auto_v2";

function automaticCandidate(entry: ZaloInboxEntry, autoFrom: string | undefined,
  analysis: ReturnType<typeof analyzeZaloReservation> | null) {
  if (entry.status !== "received" || !entry.message_at || !autoFrom
    || !isDateKey(autoFrom.slice(0, 10))
    || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/.test(autoFrom)) return null;
  if ("raw_payload" in entry && hasZaloMessageReference(entry.raw_payload)) return null;
  const from = Date.parse(autoFrom);
  const sent = Date.parse(entry.message_at);
  if (!Number.isFinite(from) || !Number.isFinite(sent) || sent < from || sent > Date.now()) return null;
  if (!analysis?.ready || !("fields" in analysis.candidate)) return null;
  const { customerName, visitDate, visitTime, partySize } = analysis.candidate.fields;
  const reservedAt = visitDate && visitTime && localVisit(visitDate, visitTime);
  if (!reservedAt || Date.parse(reservedAt) <= Date.now()) return null;
  const { bar, tableNames } = analysis.tables;
  return { customerName, reservedAt, partySize, tableNames, bar: bar || (!tableNames.length && partySize === 1) };
}

export function createZaloInboxPersist(getClient: () => Promise<InboxRpcClient>, autoFrom?: () => string | undefined,
  posScope?: () => string, onStored?: () => void | Promise<void>): ZaloInboxPersist {
  return async (entry: ZaloInboxEntry): Promise<ZaloInboxPersistResult> => {
    let client: InboxRpcClient;
    try {
      client = await getClient();
    } catch {
      throw new ZaloInboxPersistError("client_unavailable");
    }
    let response: { data: unknown; error: { code?: string } | null };
    let notificationCandidate = false;
    try {
      const activation = autoFrom?.();
      const analysis = entry.status === "received" ? analyzeZaloReservation({
        id: 0, status: "received", messageText: entry.message_text, messageAt: entry.message_at,
        receivedAt: "", businessDate: "", quarantineReason: null, piiPurged: false,
        deliveryCount: 1, payloadMismatchCount: 0, reprocessCount: 0, reservationIds: [],
      }) : null;
      const intent = analysis?.intent;
      notificationCandidate = intent === "new" || intent === "change" || intent === "cancel";
      const storedEntry = notificationCandidate
        ? { ...entry, notification_review_intent: intent } : entry;
      const candidate = automaticCandidate(entry, activation, analysis);
      let scope: string | null = null;
      if (candidate && posScope) {
        try { scope = posScope(); } catch { /* A missing scope leaves near-term visits unassigned. */ }
      }
      response = candidate
        ? await client.rpc(ZALO_AUTO_INGEST_RPC, { p_entry: storedEntry, p_candidate: candidate, p_auto_from: activation, p_pos_scope: scope })
        : await client.rpc(INBOX_INGEST_RPC, { p_entry: storedEntry });
      if (candidate && ["PGRST202", "42883"].includes(response.error?.code ?? "")) {
        response = await client.rpc(INBOX_INGEST_RPC, { p_entry: storedEntry });
      }
    } catch {
      throw new ZaloInboxPersistError("rpc_unreachable");
    }
    if (response.error) {
      const code = typeof response.error.code === "string" && /^[A-Z0-9]{5}$/.test(response.error.code)
        ? `pg_${response.error.code}` : "rpc_error";
      throw new ZaloInboxPersistError(code);
    }
    const data = response.data as Record<string, unknown> | null;
    if (!data || (data.status !== "stored" && data.status !== "duplicate")) {
      const status = typeof data?.status === "string" ? data.status : "no_data";
      throw new ZaloInboxPersistError(`rpc_${status}`);
    }
    const inboxId = Number(data.inboxId);
    if (!Number.isSafeInteger(inboxId) || inboxId < 1) throw new ZaloInboxPersistError("rpc_bad_id");
    if (notificationCandidate && data.status === "stored") {
      try { await onStored?.(); } catch { /* The committed marks stay available to the existing sweep. */ }
    }
    return {
      status: data.status,
      inboxId,
      deliveryCount: Number(data.deliveryCount) || 1,
      payloadMismatch: data.payloadMismatch === true,
    };
  };
}
