import { NextResponse } from "next/server";
import { getMappingAdminActor, getPositiveInteger } from "@/lib/pos/mapping-admin";
import { POST as saveConnection } from "@/app/api/admin/pos/menu-connection/route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function forward(req: Request, context: { params: Promise<{ id: string }> }, action: "edit" | "disable") {
  const auth = await getMappingAdminActor();
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.code, code: auth.code }, { status: auth.status });
  const id = getPositiveInteger((await context.params).id);
  if (!id) return NextResponse.json({ ok: false, error: "Mapping id is required." }, { status: 400 });
  const body = await req.clone().json().catch(() => null);
  if (!body || body.kind !== "keg" || body.action !== action || body.kegId !== id || typeof body.kegRevision !== "string") {
    return NextResponse.json({ ok: false, code: "POS_DEDUCTION_CONFLICT", error: "Reload and confirm the connection edit." }, { status: 409 });
  }
  return saveConnection(req);
}

async function mutate(req: Request, context: { params: Promise<{ id: string }> }, action: "edit" | "disable") {
  try {
    return await forward(req, context, action);
  } catch {
    return NextResponse.json({ ok: false, code: "POS_CONNECTION_RETRY" }, { status: 500 });
  }
}

export const PATCH = (req: Request, context: { params: Promise<{ id: string }> }) => mutate(req, context, "edit");
export const DELETE = (req: Request, context: { params: Promise<{ id: string }> }) => mutate(req, context, "disable");
