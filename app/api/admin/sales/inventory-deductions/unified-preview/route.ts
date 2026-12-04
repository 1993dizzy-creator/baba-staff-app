import { NextResponse } from "next/server";
import { requireRole } from "@/lib/auth/server-auth";
import { buildUnifiedInventoryDeductionPreview } from "@/lib/sales/inventory-deduction-unified-preview";
import { buildInventoryDeductionPreview } from "@/lib/sales/inventory-deduction-preview";
import { inventoryWorkAdminRoles } from "@/lib/sales/inventory-work-status";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type JsonObject = Record<string, unknown>;

function isBusinessDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function getReceiptIds(value: unknown) {
  if (value === undefined || value === null) return [] as number[];
  if (!Array.isArray(value)) return null;

  const ids = Array.from(
    new Set(
      value.map(Number).filter((id) => Number.isInteger(id) && id > 0)
    )
  );
  return ids.length === value.length ? ids : null;
}

export async function POST(req: Request) {
  let rawPreviewPromise: ReturnType<typeof buildInventoryDeductionPreview> | null = null;
  try {
    const auth = await requireRole(inventoryWorkAdminRoles);
    if (!auth.ok) {
      return NextResponse.json(
        { ok: false, error: auth.code, code: auth.code },
        { status: auth.status }
      );
    }

    const body = (await req.json().catch(() => ({}))) as JsonObject;

    const receiptIds = getReceiptIds(body.receiptIds);
    const businessDate = body.businessDate;
    const businessDateFrom = isBusinessDate(body.businessDateFrom)
      ? body.businessDateFrom
      : isBusinessDate(businessDate)
        ? businessDate
        : null;
    const businessDateTo = isBusinessDate(body.businessDateTo)
      ? body.businessDateTo
      : isBusinessDate(businessDate)
        ? businessDate
        : null;

    if (receiptIds === null) {
      return NextResponse.json(
        { ok: false, error: "receiptIds must contain positive integer ids." },
        { status: 400 }
      );
    }

    if (receiptIds.length === 0 && (!businessDateFrom || !businessDateTo)) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "businessDate, or businessDateFrom and businessDateTo, must use YYYY-MM-DD format.",
        },
        { status: 400 }
      );
    }

    const dateFrom = businessDateFrom ?? "1970-01-01";
    const dateTo = businessDateTo ?? "2999-12-31";
    if (dateFrom > dateTo) {
      throw new Error("businessDateFrom cannot be later than businessDateTo.");
    }
    const includeRawReceiptPreview = body.includeRawReceiptPreview === true;
    if (includeRawReceiptPreview) {
      rawPreviewPromise = buildInventoryDeductionPreview({
        businessDateFrom: dateFrom,
        businessDateTo: dateTo,
        receiptIds,
      });
      void rawPreviewPromise.catch(() => undefined);
    }

    const preview = await buildUnifiedInventoryDeductionPreview({
      businessDateFrom: dateFrom,
      businessDateTo: dateTo,
      receiptIds,
    }, rawPreviewPromise ? { rawPreview: rawPreviewPromise } : undefined);

    return NextResponse.json({
      ok: true,
      preview,
      ...(rawPreviewPromise
        ? { rawPreviewReceipts: (await rawPreviewPromise).receipts }
        : {}),
    });
  } catch (error) {
    console.error("[ADMIN_SALES_UNIFIED_INVENTORY_PREVIEW_ERROR]", error);
    const rawPreviewReceipts = rawPreviewPromise
      ? await rawPreviewPromise.then((preview) => preview.receipts).catch(() => null)
      : null;
    return NextResponse.json(
      {
        ok: false,
        error: "Failed to build unified inventory deduction preview.",
        ...(rawPreviewReceipts ? { rawPreviewReceipts } : {}),
      },
      { status: 500 }
    );
  }
}
