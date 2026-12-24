import { NextResponse } from "next/server";
import { loginCukcuk } from "@/lib/pos/cukcuk/auth";
import { requirePosAdminSecret } from "@/lib/pos/api-guard";
import {
  getBusinessDate,
  getBusinessWindowByBusinessDate,
} from "@/lib/common/business-time";
import {
  loadBusinessTimeAdapter,
  loadBusinessTimeSnapshotsForDates,
} from "@/lib/store-settings/business-time-adapter";
import { buildPosCollectionWindow } from "@/lib/store-settings/business-time-adapter-core";
import { supabaseServer } from "@/lib/supabase/server";
import {
  SOURCE,
  CUKCUK_BASE_URL,
  buildCukcukHeaders,
  fetchSaInvoiceDetail,
  fetchSaInvoicesPagingWithDetail,
  getInvoiceRefId,
  getInvoiceDate,
  getDetailsFromInvoicePayload,
  getPaymentsFromInvoicePayload,
  getPaymentSnapshotFromInvoicePayload,
  buildReceiptRow,
  buildLineRow,
  buildPaymentRow,
  saveReceipts,
  saveLines,
  savePayments,
  markReceiptsInventoryDeductionEligible,
  stripRawJson,
  type JsonObject,
  type CukcukInvoice,
} from "@/lib/pos/cukcuk/sales-receipt-sync";

import { isSalesSyncSourceComplete, syncRunCompletionEvidence } from "@/lib/pos/cukcuk/sales-sync-completeness";
import { loadPosBusinessDaySource } from "@/lib/ledger/pos-sales";
import { reservationPosEnabled } from "@/lib/reservations/pos-reconciliation-server";

export const runtime = "nodejs";

const DEFAULT_BRANCH_ID = "c39228ba-a452-4cf9-bf34-424ffb151fb8";
const SYNC_LOCK_TIMEOUT_MS = 15 * 60 * 1000;
const RECENT_SUCCESS_SKIP_WINDOW_MS = 3 * 60 * 1000;
const CUKCUK_LIMIT_REACHED_WARNING =
  "CUKCUK 응답이 limit에 도달했습니다. 해당 businessDate 데이터가 일부 누락됐을 수 있으니 POS 원본 매출과 검산하세요.";

type SyncContext = {
  businessDate: string;
  branchId: string;
  requestParams: JsonObject;
};

type RunningSyncRun = {
  id: number;
  started_at: string | null;
};

class SyncAlreadyRunningError extends Error {
  businessDate: string;
  runningSyncRunId: number | null;
  startedAt: string | null;

  constructor(params: {
    businessDate: string;
    runningSyncRunId: number | null;
    startedAt: string | null;
  }) {
    super("해당 날짜 동기화가 이미 진행 중입니다.");
    this.name = "SyncAlreadyRunningError";
    this.businessDate = params.businessDate;
    this.runningSyncRunId = params.runningSyncRunId;
    this.startedAt = params.startedAt;
  }
}

function isValidBusinessDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function getNextDateKey(dateKey: string) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + 1);

  return date.toISOString().slice(0, 10);
}

function getCukcukBusinessDateRange(businessDate: string) {
  return {
    fromDate: `${businessDate}T16:00:00+07:00`,
    toDate: `${getNextDateKey(businessDate)}T03:00:00+07:00`,
  };
}

type ResolvedSyncWindow = {
  businessDate: string;
  collectionFrom: string;
  collectionTo: string;
  revision: number;
  isFallback: boolean;
  settingSource: "configured" | "error_fallback";
};

// Resolves the processing business date and its POS collection window from the
// store settings adapter once per sync run (never per receipt). A missing
// settings row already resolves to the adapter's own fallback snapshot without
// throwing; this only falls back to the legacy fixed 16:00~03:00 calculation
// when the settings lookup itself fails (DB/network error).
async function resolveSyncWindow(
  requestedBusinessDate: string
): Promise<ResolvedSyncWindow> {
  try {
    if (requestedBusinessDate) {
      const snapshots = await loadBusinessTimeSnapshotsForDates([requestedBusinessDate]);
      const snapshot = snapshots.get(requestedBusinessDate);
      if (!snapshot) throw new Error("STORE_SETTING_LOOKUP_FAILED");

      const window = buildPosCollectionWindow(requestedBusinessDate, snapshot);
      if (!window.collectionFrom) throw new Error("STORE_SETTING_WINDOW_UNAVAILABLE");

      return {
        businessDate: requestedBusinessDate,
        collectionFrom: window.collectionFrom,
        collectionTo: window.collectionTo,
        revision: snapshot.revision,
        isFallback: snapshot.isFallback,
        settingSource: "configured",
      };
    }

    const adapter = await loadBusinessTimeAdapter(new Date());
    const window = buildPosCollectionWindow(adapter.databaseBusinessDate, adapter.snapshot);
    if (!window.collectionFrom) throw new Error("STORE_SETTING_WINDOW_UNAVAILABLE");

    return {
      businessDate: adapter.databaseBusinessDate,
      collectionFrom: window.collectionFrom,
      collectionTo: window.collectionTo,
      revision: adapter.snapshot.revision,
      isFallback: adapter.snapshot.isFallback,
      settingSource: "configured",
    };
  } catch (error) {
    console.error(
      "[SALES_SYNC_STORE_SETTING_LOOKUP_FAILED]",
      JSON.stringify({
        requestedBusinessDate: requestedBusinessDate || null,
        error: error instanceof Error ? error.message : String(error),
      })
    );

    const businessDate = requestedBusinessDate || getBusinessDate();
    const legacyWindow = getBusinessWindowByBusinessDate(businessDate);

    return {
      businessDate,
      collectionFrom: legacyWindow.start.toISOString(),
      collectionTo: legacyWindow.end.toISOString(),
      revision: 0,
      isFallback: true,
      settingSource: "error_fallback",
    };
  }
}

function toTimestamp(value: string | null) {
  if (!value) return null;

  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

function isInvoiceInRequestedRange(params: {
  invoiceDate: string | null;
  fromDate: string;
  toDate: string;
}) {
  const invoiceTime = toTimestamp(params.invoiceDate);
  const fromTime = toTimestamp(params.fromDate);
  const toTime = toTimestamp(params.toDate);

  if (invoiceTime === null || fromTime === null || toTime === null) {
    return false;
  }

  return invoiceTime >= fromTime && invoiceTime < toTime;
}

function getCukcukDataArray(json: JsonObject) {
  const data = json.Data;

  if (Array.isArray(data)) return data as CukcukInvoice[];

  if (data && typeof data === "object") {
    const dataObject = data as JsonObject;

    if (Array.isArray(dataObject.Data)) return dataObject.Data as CukcukInvoice[];
    if (Array.isArray(dataObject.Items)) return dataObject.Items as CukcukInvoice[];
  }

  return [];
}

async function fetchSaInvoicesPaging(params: {
  accessToken: string;
  companyCode: string;
  branchId: string;
  fromDate: string;
  limit: number;
}) {
  const body = {
    Page: 1,
    Limit: params.limit,
    BranchId: params.branchId,
    LastSyncDate: params.fromDate,
  };

  const response = await fetch(`${CUKCUK_BASE_URL}/api/v1/sainvoices/paging`, {
    method: "POST",
    headers: buildCukcukHeaders(params.accessToken, params.companyCode),
    body: JSON.stringify(body),
    cache: "no-store",
  });

  const json = (await response.json()) as JsonObject;

  if (!response.ok || json.Success === false) {
    throw new Error(
      `sainvoices/paging failed: ${JSON.stringify(json).slice(0, 500)}`
    );
  }

  return getCukcukDataArray(json);
}

async function createSyncRun(params: {
  businessDate: string;
  branchId: string;
  requestParams: JsonObject;
}) {
  const { data, error } = await supabaseServer
    .from("pos_sales_sync_runs")
    .insert({
      source: SOURCE,
      business_date: params.businessDate,
      branch_id: params.branchId,
      status: "running",
      request_params: params.requestParams,
    })
    .select("id")
    .single();

  if (error) {
    throw new Error(`Failed to create sales sync run: ${error.message}`);
  }

  return Number(data.id);
}

async function expireStaleSyncRuns(params: {
  businessDate: string;
  branchId: string;
}) {
  const now = new Date();
  const expiresBefore = new Date(
    now.getTime() - SYNC_LOCK_TIMEOUT_MS
  ).toISOString();

  const { error } = await supabaseServer
    .from("pos_sales_sync_runs")
    .update({
      status: "failed",
      source_complete: false,
      finished_at: now.toISOString(),
      error_message: "Sync lock expired before this request started.",
    })
    .eq("source", SOURCE)
    .eq("business_date", params.businessDate)
    .eq("branch_id", params.branchId)
    .eq("status", "running")
    .lt("started_at", expiresBefore);

  if (error) {
    throw new Error(`Failed to expire stale sales sync runs: ${error.message}`);
  }
}

async function getRunningSyncRun(params: {
  businessDate: string;
  branchId: string;
}) {
  const { data, error } = await supabaseServer
    .from("pos_sales_sync_runs")
    .select("id, started_at")
    .eq("source", SOURCE)
    .eq("business_date", params.businessDate)
    .eq("branch_id", params.branchId)
    .eq("status", "running")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to fetch running sales sync run: ${error.message}`);
  }

  if (!data) return null;

  return {
    id: Number((data as RunningSyncRun).id),
    started_at: (data as RunningSyncRun).started_at,
  };
}

// Step 1 perf improvement: if the same source/businessDate/branchId synced
// successfully within RECENT_SUCCESS_SKIP_WINDOW_MS, a plain (non-force)
// sync request can skip CUKCUK entirely and just report that prior result.
// Read-only — does not touch acquireSyncRun's running-lock behavior.
async function getRecentSuccessfulSyncRun(params: {
  businessDate: string;
  branchId: string;
}) {
  const sinceIso = new Date(
    Date.now() - RECENT_SUCCESS_SKIP_WINDOW_MS
  ).toISOString();

  const { data, error } = await supabaseServer
    .from("pos_sales_sync_runs")
    .select(
      "id, finished_at, receipt_count, line_count, created_count, updated_count, canceled_count"
    )
    .eq("source", SOURCE)
    .eq("business_date", params.businessDate)
    .eq("branch_id", params.branchId)
    .eq("status", "success")
    .gte("finished_at", sinceIso)
    .order("finished_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error(
      `Failed to fetch recent successful sales sync run: ${error.message}`
    );
  }

  return data as {
    id: number;
    finished_at: string;
    receipt_count: number | null;
    line_count: number | null;
    created_count: number | null;
    updated_count: number | null;
    canceled_count: number | null;
  } | null;
}

function isDuplicateKeyError(error: unknown) {
  if (typeof error !== "object" || error === null || !("message" in error)) {
    return false;
  }

  return String(error.message).includes("duplicate key");
}

async function acquireSyncRun(params: {
  businessDate: string;
  branchId: string;
  requestParams: JsonObject;
}) {
  const acquireStartedAt = Date.now();
  let cleanupMs = 0;

  try {
    const insertStartedAt = Date.now();
    const syncRunId = await createSyncRun(params);
    const insertMs = Date.now() - insertStartedAt;

    return {
      syncRunId,
      timing: {
        totalMs: Date.now() - acquireStartedAt,
        cleanupMs,
        insertMs,
      },
    };
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      const cleanupStartedAt = Date.now();
      await expireStaleSyncRuns(params);
      cleanupMs = Date.now() - cleanupStartedAt;

      try {
        const retryInsertStartedAt = Date.now();
        const syncRunId = await createSyncRun(params);
        const insertMs = Date.now() - retryInsertStartedAt;

        return {
          syncRunId,
          timing: {
            totalMs: Date.now() - acquireStartedAt,
            cleanupMs,
            insertMs,
          },
        };
      } catch (retryError) {
        if (!isDuplicateKeyError(retryError)) {
          throw retryError;
        }
      }

      const conflictLookupStartedAt = Date.now();
      const running = await getRunningSyncRun(params);
      const conflictLookupMs = Date.now() - conflictLookupStartedAt;

      console.warn("[SALES_SYNC_CONFLICT]", {
        businessDate: params.businessDate,
        branchId: params.branchId,
        cleanupMs,
        conflictLookupMs,
      });

      throw new SyncAlreadyRunningError({
        businessDate: params.businessDate,
        runningSyncRunId: running?.id ?? null,
        startedAt: running?.started_at ?? null,
      });
    }

    throw error;
  }
}

async function finishSyncRun(params: {
  runId: number;
  status: "success" | "failed";
  sourceComplete?: boolean;
  requestParams?: JsonObject;
  receiptCount?: number;
  lineCount?: number;
  createdCount?: number;
  updatedCount?: number;
  canceledCount?: number;
  errorMessage?: string;
}) {
  const { error } = await supabaseServer
    .from("pos_sales_sync_runs")
    .update({
      status: params.status,
      ...syncRunCompletionEvidence(params.status, params.sourceComplete, params.errorMessage),
      ...(params.requestParams ? { request_params: params.requestParams } : {}),
      finished_at: new Date().toISOString(),
      receipt_count: params.receiptCount ?? 0,
      line_count: params.lineCount ?? 0,
      created_count: params.createdCount ?? 0,
      updated_count: params.updatedCount ?? 0,
      canceled_count: params.canceledCount ?? 0,
    })
    .eq("id", params.runId);

  if (error) {
    throw new Error(`Failed to update sales sync run: ${error.message}`);
  }
}

export async function POST(req: Request) {
  let syncRunId: number | null = null;
  let syncContext: SyncContext | null = null;

  try {
    const guardResponse = requirePosAdminSecret(req);
    if (guardResponse) return guardResponse;

    // Staged activation requires the P1-2D migration first. Legacy callers keep
    // their current close/response contract until the explicit cutover review.
    if (process.env.POS_CUKCUK_RELIABLE_INGESTION === "enabled") {
      const { handleReliableSalesSync } = await import("@/lib/pos/cukcuk/reliable-ingestion-server");
      return handleReliableSalesSync(req, resolveSyncWindow);
    }

    const body = (await req.json().catch(() => ({}))) as JsonObject;
    const requestedBusinessDate =
      typeof body.businessDate === "string" ? body.businessDate.trim() : "";
    const branchId =
      typeof body.branchId === "string" && body.branchId.trim()
        ? body.branchId.trim()
        : DEFAULT_BRANCH_ID;
    const limit = Math.min(Math.max(Number(body.limit || 100), 1), 100);
    const includeReceipts = body.includeReceipts === true;
    const includeLines = body.includeLines === true;
    const force = body.force === true || body.force === "true";

    if (requestedBusinessDate && !isValidBusinessDate(requestedBusinessDate)) {
      return NextResponse.json(
        {
          ok: false,
          error: "businessDate must use YYYY-MM-DD format.",
          example: {
            businessDate: "2026-05-09",
            branchId: DEFAULT_BRANCH_ID,
            limit: 100,
          },
        },
        { status: 400 }
      );
    }

    // Single store-settings lookup for this sync run (never per-receipt).
    const resolvedWindow = await resolveSyncWindow(requestedBusinessDate);
    const businessDate = resolvedWindow.businessDate;
    const filterFromDate = resolvedWindow.collectionFrom;
    const filterToDate = resolvedWindow.collectionTo;

    // Temporary shadow comparison: log only when the legacy fixed calculation
    // and the configured store-settings calculation disagree. Silent when they
    // match, which is the expected case at the current settings revision.
    if (resolvedWindow.settingSource === "configured") {
      const legacyBusinessWindow = getBusinessWindowByBusinessDate(businessDate);
      const legacyRequestRange = getCukcukBusinessDateRange(businessDate);
      const legacyFromDate = legacyBusinessWindow.start.toISOString();
      const legacyToDate = legacyBusinessWindow.end.toISOString();

      if (legacyFromDate !== filterFromDate || legacyToDate !== filterToDate) {
        console.warn(
          "[SALES_SYNC_STORE_SETTINGS_MISMATCH]",
          JSON.stringify({
            businessDate,
            legacyCollectionFrom: legacyRequestRange.fromDate,
            configuredCollectionFrom: filterFromDate,
            legacyCollectionTo: legacyRequestRange.toDate,
            configuredCollectionTo: filterToDate,
            revision: resolvedWindow.revision,
            isFallback: resolvedWindow.isFallback,
          })
        );
      }
    }

    const requestParams = {
      businessDate,
      branchId,
      limit,
      cukcukFromDate: filterFromDate,
      cukcukToDate: filterToDate,
      filterFromDate,
      filterToDate,
    };

    if (!force) {
      const recentSuccess = await getRecentSuccessfulSyncRun({
        businessDate,
        branchId,
      });

      if (recentSuccess) {
        return NextResponse.json({
          ok: true,
          skipped: true,
          reason: "recent_success",
          businessDate,
          branchId,
          lastSyncRunId: Number(recentSuccess.id),
          lastSyncedAt: recentSuccess.finished_at,
          receiptCount: recentSuccess.receipt_count ?? 0,
          lineCount: recentSuccess.line_count ?? 0,
          createdCount: recentSuccess.created_count ?? 0,
          updatedCount: recentSuccess.updated_count ?? 0,
          canceledCount: recentSuccess.canceled_count ?? 0,
        });
      }
    }

    syncContext = {
      businessDate,
      branchId,
      requestParams,
    };
    const syncStartedAt = Date.now();
    const acquireResult = await acquireSyncRun(syncContext);
    syncRunId = acquireResult.syncRunId;
    const acquireTiming = acquireResult.timing;

    // Step 2/2.5 perf instrumentation: one summary log line per full sync
    // (never logged on the skipped-early-return path above), split into the
    // phases that matter for diagnosing where sync time actually goes.
    let phaseStartedAt = Date.now();
    const timingsMs: Record<string, number> = {};
    const markPhase = (label: string) => {
      const now = Date.now();
      timingsMs[label] = now - phaseStartedAt;
      phaseStartedAt = now;
    };

    const login = await loginCukcuk();
    markPhase("loginMs");

    // Off by default. "enabled" reads paging-with-detail (all pages by Total; any
    // inconsistency throws and fails the run). Unset/any other value keeps the
    // legacy list + per-receipt detail read below for immediate rollback.
    const usePagingWithDetail = process.env.POS_CUKCUK_PAGING_WITH_DETAIL === "enabled";
    const collectionSource = usePagingWithDetail ? "paging-with-detail" : "paging+detail";
    const invoices = usePagingWithDetail
      ? (await fetchSaInvoicesPagingWithDetail({
          accessToken: login.accessToken,
          companyCode: login.companyCode,
          branchId,
          fromDate: filterFromDate,
          toDate: filterToDate,
          limit,
        })).invoices
      : await fetchSaInvoicesPaging({
          accessToken: login.accessToken,
          companyCode: login.companyCode,
          branchId,
          fromDate: filterFromDate,
          limit,
        });
    markPhase("invoiceListMs");
    // Complete Total-driven paging cannot be truncated by the page limit.
    const limitReached = !usePagingWithDetail && invoices.length >= limit;
    const warning = limitReached ? CUKCUK_LIMIT_REACHED_WARNING : undefined;

    const invoicesInRange = invoices.filter((invoice) =>
      isInvoiceInRequestedRange({
        invoiceDate: getInvoiceDate(invoice),
        fromDate: filterFromDate,
        toDate: filterToDate,
      })
    );

    const detailPayloads = usePagingWithDetail
      // Each paging-with-detail receipt already carries its lines and payments,
      // so it is both the list invoice and the detail payload for the unchanged builders.
      ? invoicesInRange.map((invoice) => ({
          invoice,
          refId: getInvoiceRefId(invoice),
          detailPayload: invoice as JsonObject | null,
          error: null as string | null,
        }))
      : await Promise.all(
      invoicesInRange.map(async (invoice) => {
        const refId = getInvoiceRefId(invoice);

        if (!refId) {
          return {
            invoice,
            refId,
            detailPayload: null,
            error: "Missing invoice refId",
          };
        }

        let detailPayload: JsonObject;
        try {
          detailPayload = await fetchSaInvoiceDetail({
            accessToken: login.accessToken,
            companyCode: login.companyCode,
            refId,
          });
        } catch {
          // Isolate a single POS failure. Do not log auth responses/payloads.
          return { invoice, refId, detailPayload: null, error: "Invoice detail lookup failed" };
        }
        if (getInvoiceRefId(detailPayload) !== refId) {
          return {
            invoice,
            refId,
            detailPayload: null,
            error: "Invoice detail refId mismatch",
          };
        }

        return {
          invoice,
          refId,
          detailPayload,
          error: null,
        };
      })
    );
    markPhase("invoiceDetailMs");

    const failedDetails = detailPayloads.filter((item) => item.error);
    const validDetails = detailPayloads.filter(
      (
        item
      ): item is {
        invoice: CukcukInvoice;
        refId: string;
        detailPayload: JsonObject;
        error: null;
      } => Boolean(item.refId && item.detailPayload && !item.error)
    );

    const syncedAt = new Date().toISOString();
    const receiptRows = validDetails.map((item) =>
      buildReceiptRow({
        invoice: item.invoice,
        detailPayload: item.detailPayload,
        businessDate,
        syncedAt,
      })
    );

    // paging-with-detail only: a raw_json shape difference alone never rewrites an
    // existing receipt/line (keeps updated_at and the ledger source fingerprint).
    const saveOptions = { ignoreRawJsonOnlyChanges: usePagingWithDetail };
    const receiptSaveResult = await saveReceipts(receiptRows, saveOptions);
    markPhase("saveReceiptsMs");

    const lineRows = validDetails.flatMap((item) => {
      const receiptId = receiptSaveResult.receiptIdMap.get(item.refId) ?? null;
      const receiptRow = receiptRows.find((row) => row.ref_id === item.refId);
      const details = getDetailsFromInvoicePayload(item.detailPayload);

      return details.map((detail, index) =>
        buildLineRow({
          receiptId,
          receiptRefId: item.refId,
          detail,
          businessDate,
          refDate: receiptRow?.ref_date ?? null,
          paymentStatus: receiptRow?.payment_status ?? null,
          isCanceled: receiptRow?.is_canceled ?? false,
          sortOrder: index + 1,
          syncedAt,
        })
      );
    });

    const lineSaveResult = await saveLines(lineRows, saveOptions);
    markPhase("saveLinesMs");
    const buildPaymentRowsStartedAt = Date.now();
    // Only real paid sales require a payment snapshot for close completeness.
    // Keep the save set separate: any available snapshot (including an empty
    // canceled/unpaid snapshot) remains authoritative for payment reconciliation.
    const paymentRequiredDetails = validDetails.filter((item) => {
      const receipt = receiptRows.find((row) => row.ref_id === item.refId);
      return receipt?.payment_status === 3 && receipt.is_canceled !== true;
    });
    const paymentRequiredRefIds = new Set(paymentRequiredDetails.map((item) => item.refId));
    const authoritativePaymentDetails = validDetails.filter((item) => {
      const snapshot = getPaymentSnapshotFromInvoicePayload(item.detailPayload);
      if (snapshot.available) return true;
      if (paymentRequiredRefIds.has(item.refId)) {
        console.warn("[SALES_SYNC_PAYMENT_SNAPSHOT_UNAVAILABLE]", {
          businessDate,
          syncRunId,
          refId: item.refId,
          refNo: receiptRows.find((row) => row.ref_id === item.refId)?.ref_no,
          failureType: "payment_snapshot_unavailable",
          identityEvent: "snapshot_invalid",
          field: snapshot.field,
        });
      }
      return false;
    });
    const authoritativePaymentRefIds = new Set(authoritativePaymentDetails.map((item) => item.refId));
    const paymentSnapshotUnavailableCount = paymentRequiredDetails.filter(
      (item) => !authoritativePaymentRefIds.has(item.refId)
    ).length;
    const detailPaymentRows = authoritativePaymentDetails.flatMap((item) => {
      const receiptId = receiptSaveResult.receiptIdMap.get(item.refId) ?? null;
      const receiptRow = receiptRows.find((row) => row.ref_id === item.refId);
      const payments = getPaymentsFromInvoicePayload(item.detailPayload);

      return payments.map((payment) =>
        buildPaymentRow({
          receiptId,
          receiptRefId: item.refId,
          businessDate,
          refDate: receiptRow?.ref_date ?? null,
          payment,
          syncedAt,
        })
      );
    });
    const buildPaymentRowsMs = Date.now() - buildPaymentRowsStartedAt;

    const getReceiptPaymentSourcesMs = 0;
    const paymentRows = detailPaymentRows;
    const invoiceDetailsComplete = validDetails.length === invoicesInRange.length
      && receiptRows.length === validDetails.length
      && validDetails.every((item) => receiptSaveResult.receiptIdMap.has(item.refId))
      && paymentSnapshotUnavailableCount === 0;

    const paymentSaveResult = await savePayments(
      paymentRows,
      authoritativePaymentDetails.map((item) => item.refId),
      {
        syncRunId,
        collectionComplete: !limitReached && failedDetails.length === 0 && invoiceDetailsComplete,
        retainedPaymentHeaders: receiptSaveResult.retainedPaymentHeaders,
      }
    );
    await markReceiptsInventoryDeductionEligible(
      Array.from(
        new Set([
          ...receiptSaveResult.autoEligibleReceiptIds,
          ...lineSaveResult.inventoryChangedReceiptIds,
        ])
      ),
      syncedAt,
      lineSaveResult.inventoryChangedReceiptIds
    );
    markPhase("savePaymentsMs");
    const changedCount =
      receiptSaveResult.createdCount +
      receiptSaveResult.updatedCount +
      lineSaveResult.createdCount +
      lineSaveResult.updatedCount +
      lineSaveResult.staleExcludedCount +
      paymentSaveResult.createdCount +
      paymentSaveResult.updatedCount +
      paymentSaveResult.staleDeletedCount;
    const statusChangedCount =
      receiptSaveResult.statusChangedCount + lineSaveResult.statusChangedCount;
    const canceledCount = statusChangedCount;
    const noChange =
      changedCount === 0 && statusChangedCount === 0 && failedDetails.length === 0;

    let receiptPaymentSourceComplete = invoiceDetailsComplete;
    if (receiptPaymentSourceComplete && !limitReached) {
      try {
        // Reuse the counted/paginated close source and its receipt/payment/bucket checks.
        // Reading source never projects Ledger or closes the day.
        await loadPosBusinessDaySource(businessDate);
      } catch {
        receiptPaymentSourceComplete = false;
        console.warn("[SALES_SYNC_CLOSE_SOURCE_INCOMPLETE]", { businessDate, syncRunId });
      }
    }
    const sourceComplete = isSalesSyncSourceComplete({
      status: "success",
      limitReached,
      skippedDetailCount: failedDetails.length,
      paymentSnapshotUnavailableCount,
      receiptPaymentSourceComplete,
      partial: failedDetails.length > 0 || paymentSnapshotUnavailableCount > 0,
      errorMessage: failedDetails.length > 0 ? "INVOICE_DETAIL_SKIPPED" : null,
    });
    const finishStartedAt = Date.now();
    const captureReservationEvidence = sourceComplete && reservationPosEnabled();
    const runWrittenReceipts = captureReservationEvidence ? new Set(receiptSaveResult.changedReceiptIds) : null;
    const reservationReceiptObservations = runWrittenReceipts
      ? receiptRows.flatMap(row => {
        const id = receiptSaveResult.receiptIdMap.get(row.ref_id);
        const orderId = row.raw_json.OrderId;
        const tableName = row.raw_json.TableName;
        if (!id || row.payment_status !== 3 || row.is_canceled || !row.ref_date
          || typeof orderId !== "string" || !/^[a-z0-9_-]{1,64}$/i.test(orderId.trim())) return [];
        return [{ id, ref_id: row.ref_id, ref_date: row.ref_date, final_amount: row.final_amount,
          order_id: orderId.trim().toLowerCase(), table_name: typeof tableName === "string" ? tableName : null,
          written_by_run: runWrittenReceipts.has(id) }];
      }) : [];
    await finishSyncRun({
      runId: syncRunId,
      status: "success",
      sourceComplete,
      requestParams: reservationReceiptObservations.length
        ? { ...requestParams, reservationReceiptObservedAt: syncedAt, reservationReceiptObservations }
        : undefined,
      receiptCount: receiptRows.length,
      lineCount: lineRows.length,
      createdCount:
        receiptSaveResult.createdCount +
        lineSaveResult.createdCount +
        paymentSaveResult.createdCount,
      updatedCount:
        receiptSaveResult.updatedCount +
        lineSaveResult.updatedCount +
        lineSaveResult.staleExcludedCount +
        paymentSaveResult.updatedCount +
        paymentSaveResult.staleDeletedCount,
      canceledCount,
      errorMessage:
        failedDetails.length > 0
          ? `${failedDetails.length} invoice detail payload(s) skipped.`
          : undefined,
    });
    const finishMs = Date.now() - finishStartedAt;

    console.log(
      "[SALES_SYNC_TIMING]",
      JSON.stringify({
        syncRunId,
        businessDate,
        branchId,
        collectionSource,
        invoiceCount: receiptRows.length,
        lineCount: lineRows.length,
        totalMs: Date.now() - syncStartedAt,
        acquireMs: acquireTiming.totalMs,
        acquireDetail: {
          cleanupMs: acquireTiming.cleanupMs,
          insertMs: acquireTiming.insertMs,
        },
        loginMs: timingsMs.loginMs,
        invoiceListMs: timingsMs.invoiceListMs,
        invoiceDetailMs: timingsMs.invoiceDetailMs,
        saveReceiptsMs: timingsMs.saveReceiptsMs,
        saveReceiptsDetail: receiptSaveResult.timing,
        saveLinesMs: timingsMs.saveLinesMs,
        saveLinesDetail: lineSaveResult.timing,
        savePaymentsMs: timingsMs.savePaymentsMs,
        savePaymentsDetail: {
          getReceiptPaymentSourcesMs,
          buildPaymentRowsMs,
          ...paymentSaveResult.timing,
        },
        finishMs,
      })
    );

    return NextResponse.json({
      ok: true,
      ...(warning ? { warning } : {}),
      request: requestParams,
      result: {
        noChange,
        ...(warning ? { warning } : {}),
        syncRunId,
        collectionSource,
        fetchedInvoiceCount: invoices.length,
        invoiceCount: receiptRows.length,
        lineCount: lineRows.length,
        skippedDetailCount: failedDetails.length,
        receiptCreatedCount: receiptSaveResult.createdCount,
        receiptUpdatedCount: receiptSaveResult.updatedCount,
        lineCreatedCount: lineSaveResult.createdCount,
        lineUpdatedCount: lineSaveResult.updatedCount,
        lineFallbackMatchedCount: lineSaveResult.fallbackMatchedCount,
        lineFallbackSkippedCount: lineSaveResult.fallbackSkippedCount,
        lineStaleCandidateCount: lineSaveResult.staleCandidateCount,
        lineStaleExcludedCount: lineSaveResult.staleExcludedCount,
        lineStaleSkippedCount: lineSaveResult.staleSkippedCount,
        paymentSourceReceiptCount: authoritativePaymentDetails.length,
        paymentRowsFromDetailPayloadCount: detailPaymentRows.length,
        paymentRowsFromStoredReceiptCount: 0,
        paymentRowsBuiltCount: paymentRows.length,
        paymentSnapshotUnavailableCount,
        paymentCreatedCount: paymentSaveResult.createdCount,
        paymentUpdatedCount: paymentSaveResult.updatedCount,
        paymentStaleDeletedCount: paymentSaveResult.staleDeletedCount,
        paymentUpsertedCount:
          paymentSaveResult.createdCount + paymentSaveResult.updatedCount,
        taxLineUpdatedCount: lineSaveResult.taxLineChangedCount,
        canceledCount,
        statusChangedCount,
        partial: failedDetails.length > 0 || paymentSnapshotUnavailableCount > 0,
        ...(includeReceipts ? { receipts: receiptRows.map(stripRawJson) } : {}),
        ...(includeLines ? { lines: lineRows.map(stripRawJson) } : {}),
      },
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unknown sales sync error";

    if (error instanceof SyncAlreadyRunningError) {
      return NextResponse.json(
        {
          ok: false,
          code: "sync_already_running",
          message: error.message,
          error: error.message,
          businessDate: error.businessDate,
          runningSyncRunId: error.runningSyncRunId,
          startedAt: error.startedAt,
        },
        { status: 409 }
      );
    }

    console.error(error);

    try {
      if (syncRunId) {
        const finishFailedStartedAt = Date.now();
        await finishSyncRun({
          runId: syncRunId,
          status: "failed",
          errorMessage: message,
        });
        console.warn("[SALES_SYNC_TIMING_FAILED]", {
          syncRunId,
          finishMs: Date.now() - finishFailedStartedAt,
        });
      }
    } catch (syncRunError) {
      console.error(syncRunError);
    }

    return NextResponse.json(
      {
        ok: false,
        error: message,
      },
      { status: 500 }
    );
  }
}
