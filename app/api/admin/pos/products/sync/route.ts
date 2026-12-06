import { NextResponse } from "next/server";
import { requireRole } from "@/lib/auth/server-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type JsonObject = Record<string, unknown>;

async function readJson(res: Response) {
  return (await res.json().catch(() => null)) as JsonObject | null;
}

export async function POST(req: Request) {
  try {
    const auth = await requireRole(["owner", "master", "manager"]);
    if (!auth.ok) {
      return NextResponse.json(
        { ok: false, error: auth.code, code: auth.code },
        { status: auth.status }
      );
    }
    const actor = auth.actor;

    const secret = process.env.POS_ADMIN_SECRET?.trim();

    if (!secret) {
      return NextResponse.json(
        { ok: false, error: "POS_ADMIN_SECRET is not configured." },
        { status: 403 }
      );
    }

    const origin = new URL(req.url).origin;
    const syncRes = await fetch(
      `${origin}/api/pos/products/sync-from-cukcuk`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-pos-admin-secret": secret,
        },
        body: JSON.stringify({
          actorUsername: actor.username,
          syncAll: true,
          maxPages: 20,
          includeInactive: true,
          includeDetails: true,
          forceDetailRefresh: true,
        }),
        cache: "no-store",
      }
    );
    const syncJson = await readJson(syncRes);

    if (!syncRes.ok || syncJson?.ok === false) {
      return NextResponse.json(
        syncJson ?? {
          ok: false,
          error: `product sync failed: HTTP ${syncRes.status}`,
        },
        { status: syncRes.status }
      );
    }

    return NextResponse.json(syncJson);
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to run product sync.",
      },
      { status: 500 }
    );
  }
}
