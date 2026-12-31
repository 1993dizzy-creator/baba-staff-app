import crypto from "crypto";
import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import {
  buildUnifiedInventoryDeductionPreview,
  type StockShortageItem,
} from "@/lib/sales/inventory-deduction-unified-preview";
import { executeUnifiedInventoryDeductions } from "@/lib/sales/inventory-deduction-unified-execute";
import {
  isShortagePendingStatus,
  syncPosDeductionShortageNotifications,
  type ShortageMarker,
  type TerminalWrite,
} from "@/lib/notifications/pos-deduction-shortage";

type SkippedReceipt = { receiptId: number; reason: string };
type FailedReceipt = { receiptId: number; error: string };

function safeEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function getBearerToken(req: Request) {
  const authorization = req.headers.get("authorization")?.trim() || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);

  return match?.[1]?.trim() || "";
}

// Shared by /api/cron/sales-deductions (current business date) and
// /api/cron/sales-deductions-final (previous, just-closed business date).
export function authorizeCron(req: Request) {
  const expected = process.env.CRON_SECRET?.trim();

  if (!expected) {
    return NextResponse.json(
      { ok: false, error: "CRON_SECRET is not configured." },
      { status: 403 }
    );
  }

  const actual =
    getBearerToken(req) || req.headers.get("x-cron-secret")?.trim() || "";

  if (!actual || !safeEqual(actual, expected)) {
    return NextResponse.json(
      { ok: false, error: "Unauthorized cron request." },
      { status: 401 }
    );
  }

  return null;
}

export async function getCronActor() {
  const actorUsername = process.env.SALES_DEDUCTION_CRON_ACTOR_USERNAME?.trim();

  if (!actorUsername) {
    return {
      errorResponse: NextResponse.json(
        {
          ok: false,
          error: "SALES_DEDUCTION_CRON_ACTOR_USERNAME is not configured.",
        },
        { status: 403 }
      ),
    };
  }

  const { data, error } = await supabaseServer
    .from("users")
    .select("id, username, role, is_active")
    .eq("username", actorUsername)
    .eq("is_active", true)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to verify sales deduction cron actor: ${error.message}`);
  }

  if (!data || (data.role !== "owner" && data.role !== "master")) {
    return {
      errorResponse: NextResponse.json(
        {
          ok: false,
          error:
            "Sales deduction cron actor was not found or lacks owner/master role.",
        },
        { status: 403 }
      ),
    };
  }

  return { actor: { id: Number(data.id), username: String(data.username) } };
}

// 02-A-FINAL recovery marker (migration 20261201170428). Until that migration is applied the column
// does not exist: the candidate read falls back to the previous column list and the finalize write
// leaves the marker out, so the deduction cron behaves exactly as before.
const SHORTAGE_MARKER_COLUMN = "inventory_deduction_shortage_detected_at";
const CANDIDATE_COLUMNS = "id, business_date, inventory_deduction_pending_status";
let markerColumnMissingUntil = 0;

function isMissingColumnError(error: { code?: string; message?: string } | null) {
  return (
    (error?.code === "42703" || error?.code === "PGRST204") &&
    String(error?.message ?? "").includes(SHORTAGE_MARKER_COLUMN)
  );
}

type CandidateRow = {
  id: number;
  business_date?: string | null;
  inventory_deduction_pending_status?: string | null;
  inventory_deduction_shortage_detected_at?: string | null;
};

async function getDeductionCandidateReceiptIds() {
  const withMarker = Date.now() >= markerColumnMissingUntil;
  let result = await selectDeductionCandidates(
    withMarker ? `${CANDIDATE_COLUMNS}, ${SHORTAGE_MARKER_COLUMN}` : CANDIDATE_COLUMNS
  );
  let markerSupported = withMarker;
  if (withMarker && isMissingColumnError(result.error)) {
    markerColumnMissingUntil = Date.now() + 30 * 60 * 1000;
    markerSupported = false;
    result = await selectDeductionCandidates(CANDIDATE_COLUMNS);
  }
  const { data, error } = result;

  if (error) {
    throw new Error(`Failed to fetch sales deduction candidates: ${error.message}`);
  }

  const rows = (data || []) as unknown as CandidateRow[];
  return {
    ids: rows.map((row) => Number(row.id)),
    rowById: new Map(rows.map((row) => [Number(row.id), row])),
    markerSupported,
  };
}

async function selectDeductionCandidates(columns: string) {
  const retryBefore = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  return supabaseServer
    .from("pos_sales_receipts")
    // The previous pending status and recovery marker (same query, no extra call) tell a first
    // stock-shortage detection apart from a repeat observation of the same hold (02-A).
    .select(columns)
    .not("inventory_deduction_auto_eligible_at", "is", null)
    .eq("inventory_deduction_processing_paused", false)
    // A physical-count conflict waits for administrator review, not a timed retry.
    .or("inventory_deduction_processing_error.is.null,inventory_deduction_processing_error.neq.stock_check_boundary_requires_review")
    .or(
      `inventory_deduction_last_checked_at.is.null,inventory_deduction_last_checked_at.lt.${retryBefore}`
    )
    .or("payment_status.eq.3,is_canceled.eq.true")
    .order("inventory_deduction_auto_eligible_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(200);
}

async function recoverStaleReceiptEditPauses() {
  const staleBefore = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const { error } = await supabaseServer
    .from("pos_sales_receipts")
    .update({
      inventory_deduction_auto_eligible_at: null,
      inventory_deduction_processing_paused: false,
      inventory_deduction_processing_paused_at: null,
      inventory_deduction_processing_error: "stale_admin_edit",
    })
    .eq("inventory_deduction_processing_paused", true)
    .lt("inventory_deduction_processing_paused_at", staleBefore);

  if (error) {
    throw new Error(`Failed to recover stale receipt edit pauses: ${error.message}`);
  }
}

async function finalizeDeductionCandidate(params: {
  receiptId: number;
  terminal: boolean;
  expectedUpdatedAt: string;
  fingerprint: string | null;
  pendingStatus: string;
  /** Recovery marker: a time = first shortage detection, null = clear, undefined = leave as is. */
  shortageDetectedAt?: string | null;
}) {
  const checkedAt = new Date().toISOString();
  const update: Record<string, unknown> = params.terminal
    ? {
        inventory_deduction_auto_eligible_at: null,
        inventory_deduction_last_checked_at: checkedAt,
        inventory_deduction_reprocess_required: false,
        inventory_deduction_pending_fingerprint: null,
        inventory_deduction_pending_status: null,
      }
    : {
        inventory_deduction_last_checked_at: checkedAt,
        inventory_deduction_pending_fingerprint: params.fingerprint,
        inventory_deduction_pending_status: params.pendingStatus,
      };
  if (params.shortageDetectedAt !== undefined) {
    update[SHORTAGE_MARKER_COLUMN] = params.shortageDetectedAt;
  }
  // Same single request; the returned row confirms the conditional write actually happened and
  // carries the receipt's own business date (never the cron's businessDate argument) and the
  // updated_at this write produced (DB trigger), the freshness token of the notification phase.
  const write = (values: Record<string, unknown>) =>
    supabaseServer
      .from("pos_sales_receipts")
      .update(values)
      .eq("id", params.receiptId)
      .eq("updated_at", params.expectedUpdatedAt)
      .eq("inventory_deduction_processing_paused", false)
      .select("id, business_date, updated_at");
  let { data, error } = await write(update);
  if (SHORTAGE_MARKER_COLUMN in update && isMissingColumnError(error)) {
    // Schema cache not refreshed yet: the deduction state is written exactly as before.
    markerColumnMissingUntil = Date.now() + 30 * 60 * 1000;
    delete update[SHORTAGE_MARKER_COLUMN];
    ({ data, error } = await write(update));
  }

  if (error) {
    throw new Error(`Failed to finalize deduction candidate: ${error.message}`);
  }

  const row = Array.isArray(data)
    ? (data[0] as { business_date?: string | null; updated_at?: string | null } | undefined)
    : undefined;
  return row ? { businessDate: row.business_date ?? null, updatedAt: row.updated_at ?? null } : null;
}

const EXECUTE_SHORTAGE_REASONS = new Set([
  "insufficient_stock_after_reversal",
  "not_ready:insufficient_stock",
]);

async function applyReceiptDeduction(params: {
  receiptId: number;
  businessDate: string;
  actorUsername: string;
}) {
  const preview = await buildUnifiedInventoryDeductionPreview({
    businessDateFrom: params.businessDate,
    businessDateTo: params.businessDate,
    receiptIds: [params.receiptId],
  });

  const receiptPreview = preview.receipts[0];
  // 02-A: shortage hold flag (structured) + display data of this run's preview; a repeat or stale
  // detection is filtered later.
  const previewFacts = {
    stockShortage: false,
    refNo: receiptPreview?.refNo ?? null,
    shortageItems: [] as StockShortageItem[],
    // Successful deduction workflows this preview saw (a manual deduction does not write the receipt).
    appliedWorkflowIds: receiptPreview?.successfulWorkflowReceiptIds ?? [],
    // The stock movement exists after a terminal write (resolution reason only).
    leavesActiveDeduction: false,
  };

  if (!receiptPreview) {
    return {
      outcome: "skipped" as const,
      reason: "preview_receipt_not_found",
      terminal: false,
      expectedUpdatedAt: null,
      fingerprint: null,
      ...NO_SHORTAGE,
    };
  }

  if (!receiptPreview.canExecute) {
    return {
      outcome: "skipped" as const,
      terminal: receiptPreview.operationType === "no_op",
      expectedUpdatedAt: receiptPreview.updatedAt,
      fingerprint: receiptPreview.currentFingerprint,
      reason: [
        receiptPreview.operationType,
        receiptPreview.rawPreviewStatus,
        ...receiptPreview.blockingReasons,
      ]
        .filter(Boolean)
        .join(":"),
      ...previewFacts,
      stockShortage: receiptPreview.stockShortage === true,
      shortageItems: receiptPreview.stockShortage === true ? receiptPreview.stockShortageItems ?? [] : [],
      leavesActiveDeduction: (receiptPreview.activeDeductionCount ?? 0) > 0,
    };
  }

  const executed = await executeUnifiedInventoryDeductions({
    actorUsername: params.actorUsername,
    executionId: `cron:${params.businessDate}:${params.receiptId}`,
    items: [
      {
        receiptId: params.receiptId,
        expectedOperationType: receiptPreview.operationType,
        expectedFingerprint: receiptPreview.currentFingerprint,
        expectedInventoryAffectingHash:
          receiptPreview.inventoryAffectingHash,
        expectedReceiptUpdatedAt: receiptPreview.updatedAt,
      },
    ],
  });
  const result = executed.results[0];

  if (!result) {
    return {
      outcome: "failed" as const,
      error: "Unified deduction execution returned no receipt result.",
      batchId: null,
      code: null,
      terminal: false,
      expectedUpdatedAt: receiptPreview.updatedAt,
      fingerprint: receiptPreview.currentFingerprint,
      ...previewFacts,
    };
  }

  if (result.result === "applied" || result.result === "already_processed") {
    return {
      outcome: "applied" as const,
      batchId: result.batchId,
      terminal: true,
      expectedUpdatedAt: receiptPreview.updatedAt,
      fingerprint: receiptPreview.currentFingerprint,
      ...previewFacts,
      leavesActiveDeduction: receiptPreview.operationType !== "rollback_canceled",
    };
  }

  if (
    result.result === "no_op" ||
    result.result === "needs_check" ||
    result.result === "stale_preview"
  ) {
    return {
      outcome: "skipped" as const,
      terminal: result.result === "no_op",
      expectedUpdatedAt: receiptPreview.updatedAt,
      fingerprint: receiptPreview.currentFingerprint,
      reason: `${result.result}:${result.failureReason || "no_reason"}`,
      ...previewFacts,
      // Execute-time shortage (reprocess reversal, or stock moved after the preview).
      stockShortage:
        result.result === "needs_check" &&
        EXECUTE_SHORTAGE_REASONS.has(result.failureReason || ""),
    };
  }

  return {
    outcome: "failed" as const,
    error: result.failureReason || result.result,
    batchId: result.batchId,
    code: result.result,
    terminal: false,
    expectedUpdatedAt: receiptPreview.updatedAt,
    fingerprint: receiptPreview.currentFingerprint,
    ...previewFacts,
  };
}

const NO_SHORTAGE = {
  stockShortage: false,
  refNo: null,
  shortageItems: [] as StockShortageItem[],
  appliedWorkflowIds: [] as number[],
  leavesActiveDeduction: false,
};

// Core loop shared by the normal and final sales-deductions crons. businessDate
// is only used for logging and for the (currently unused-for-filtering)
// buildUnifiedInventoryDeductionPreview businessDateFrom/To metadata — actual
// candidate selection is entirely receipt-flag driven (see
// getDeductionCandidateReceiptIds), not businessDate driven.
export async function runSalesDeductionCron(params: {
  businessDate: string;
  actor: { id: number; username: string };
}) {
  const startedAt = Date.now();

  console.log(
    "[SALES_DEDUCTION_CRON_START]",
    JSON.stringify({ businessDate: params.businessDate, actorUsername: params.actor.username })
  );

  try {
    await recoverStaleReceiptEditPauses();
    const candidates = await getDeductionCandidateReceiptIds();
    const candidateReceiptIds = candidates.ids;
    // 02-A notification facts, reported after the loop; never part of the deduction decision.
    const shortageMarkers: ShortageMarker[] = [];
    const terminalWrites: TerminalWrite[] = [];

    const appliedReceiptIds: number[] = [];
    const skipped: SkippedReceipt[] = [];
    const failed: FailedReceipt[] = [];

    for (const receiptId of candidateReceiptIds) {
      try {
        const result = await applyReceiptDeduction({
          receiptId,
          businessDate: params.businessDate,
          actorUsername: params.actor.username,
        });
        if (result.expectedUpdatedAt) {
          const candidate = candidates.rowById.get(receiptId);
          const previousMarker = candidate?.inventory_deduction_shortage_detected_at ?? null;
          const firstShortage =
            result.stockShortage === true &&
            !isShortagePendingStatus(candidate?.inventory_deduction_pending_status);
          // Marker: set at the first detection of a shortage hold, kept while the same hold is
          // observed again, cleared once the receipt is in any other state (same UPDATE).
          const shortageDetectedAt = !candidates.markerSupported
            ? undefined
            : firstShortage
              ? new Date().toISOString()
              : result.stockShortage === true
                ? undefined
                : previousMarker !== null
                  ? null
                  : undefined;
          const written = await finalizeDeductionCandidate({
            receiptId,
            terminal: result.terminal === true,
            expectedUpdatedAt: result.expectedUpdatedAt,
            fingerprint: result.fingerprint,
            pendingStatus:
              result.outcome === "skipped"
                ? result.reason
                : result.outcome,
            shortageDetectedAt,
          });
          // Only a confirmed write (this run won the updated_at check) reports a fact.
          if (written && written.updatedAt) {
            if (result.terminal === true) {
              terminalWrites.push({
                receiptId,
                writtenAt: written.updatedAt,
                applied: result.leavesActiveDeduction === true,
              });
            } else if (result.stockShortage === true) {
              const detectedAt =
                typeof shortageDetectedAt === "string" ? shortageDetectedAt : previousMarker;
              // No marker = a hold that predates the marker (or the migration): never back-filled.
              if (detectedAt) {
                shortageMarkers.push({
                  receiptId,
                  detectedAt,
                  firstDetection: typeof shortageDetectedAt === "string",
                  businessDate: written.businessDate,
                  observedUpdatedAt: written.updatedAt,
                  refNo: result.refNo ?? null,
                  items: result.shortageItems ?? [],
                  observedAppliedWorkflowIds: result.appliedWorkflowIds ?? [],
                });
              }
            }
          }
        }

        if (result.outcome === "applied") {
          appliedReceiptIds.push(receiptId);
        } else if (result.outcome === "skipped") {
          skipped.push({ receiptId, reason: result.reason });
        } else {
          failed.push({ receiptId, error: result.error });
          console.error(
            "[SALES_DEDUCTION_CRON_RECEIPT_FAILED]",
            JSON.stringify({
              receiptId,
              batchId: result.batchId,
              error: result.error,
              code: result.code,
            })
          );
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown sales deduction error";
        failed.push({ receiptId, error: message });
        console.error(
          "[SALES_DEDUCTION_CRON_RECEIPT_FAILED]",
          JSON.stringify({ receiptId, error: message })
        );
      }
    }

    // After every receipt is settled: notification work can neither delay nor change a deduction.
    const notificationStartedAt = Date.now();
    try {
      const notification = await syncPosDeductionShortageNotifications({
        shortages: shortageMarkers,
        clearedReceiptIds: [],
        terminalWrites,
        handledReceiptIds: candidateReceiptIds,
      });
      if (notification.rpcCalls > 0) {
        console.log(
          "[SALES_DEDUCTION_NOTIFICATION_RESULT]",
          JSON.stringify({ ...notification, elapsedMs: Date.now() - notificationStartedAt })
        );
      }
    } catch (error) {
      console.error(
        "[SALES_DEDUCTION_NOTIFICATION_RESULT]",
        JSON.stringify({ ok: false, name: error instanceof Error ? error.name : "unknown" })
      );
    }

    const responseBody = {
      ok: true,
      businessDate: params.businessDate,
      candidateCount: candidateReceiptIds.length,
      appliedCount: appliedReceiptIds.length,
      skippedCount: skipped.length,
      failedCount: failed.length,
      appliedReceiptIds,
      skipped,
      failed,
    };

    console.log(
      "[SALES_DEDUCTION_CRON_RESULT]",
      JSON.stringify({ ...responseBody, elapsedMs: Date.now() - startedAt })
    );

    return { status: 200, body: responseBody };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to run sales deduction cron.";

    console.error(
      "[SALES_DEDUCTION_CRON_RESULT]",
      JSON.stringify({
        ok: false,
        businessDate: params.businessDate,
        error: message,
        elapsedMs: Date.now() - startedAt,
      })
    );

    return {
      status: 500,
      body: { ok: false, businessDate: params.businessDate, error: message },
    };
  }
}
