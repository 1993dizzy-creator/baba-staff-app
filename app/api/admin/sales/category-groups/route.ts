import { NextResponse } from "next/server";
import { requireRole } from "@/lib/auth/server-auth";
import { supabaseServer } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type JsonObject = Record<string, unknown>;
type CategoryGroupType = "food" | "drink" | "uncategorized";

const CATEGORY_GROUP_TYPES = new Set<CategoryGroupType>([
  "food",
  "drink",
  "uncategorized",
]);

const CATEGORY_GROUP_MANAGER_ROLES = ["owner", "master", "manager"] as const;

function getString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function isCategoryGroupType(value: string): value is CategoryGroupType {
  return CATEGORY_GROUP_TYPES.has(value as CategoryGroupType);
}

function isMissingCategoryGroupTableError(error: unknown) {
  if (!error || typeof error !== "object") return false;

  const value = error as {
    code?: unknown;
    message?: unknown;
    details?: unknown;
    hint?: unknown;
  };
  const code = typeof value.code === "string" ? value.code : "";
  const message = [value.message, value.details, value.hint]
    .filter((item): item is string => typeof item === "string")
    .join(" ")
    .toLowerCase();

  return (
    code === "PGRST205" ||
    code === "42P01" ||
    message.includes("schema cache") ||
    message.includes("relation") && message.includes("does not exist") ||
    message.includes("could not find the table")
  );
}

function missingCategoryGroupTableResponse() {
  return NextResponse.json(
    {
      ok: false,
      error:
        "category group mapping table is missing; run the Supabase migration first.",
    },
    { status: 503 }
  );
}

export async function GET() {
  try {
    const auth = await requireRole(CATEGORY_GROUP_MANAGER_ROLES);
    if (!auth.ok) {
      return NextResponse.json(
        { ok: false, error: auth.code, code: auth.code },
        { status: auth.status }
      );
    }

    const { data, error } = await supabaseServer
      .from("pos_category_group_mappings")
      .select(
        "id, category_name, group_type, display_name, note, created_at, updated_at, updated_by"
      )
      .order("category_name", { ascending: true });

    if (error) {
      if (isMissingCategoryGroupTableError(error)) {
        return missingCategoryGroupTableResponse();
      }
      throw error;
    }

    return NextResponse.json({
      ok: true,
      mappings: data || [],
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to load category group mappings.",
      },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  try {
    const auth = await requireRole(CATEGORY_GROUP_MANAGER_ROLES);
    if (!auth.ok) {
      return NextResponse.json(
        { ok: false, error: auth.code, code: auth.code },
        { status: auth.status }
      );
    }
    const actor = auth.actor;

    const body = (await req.json().catch(() => ({}))) as JsonObject;
    const categoryName = getString(body.categoryName);
    const groupType = getString(body.groupType);

    if (!categoryName || categoryName.length > 200) {
      return NextResponse.json(
        { ok: false, error: "categoryName is required." },
        { status: 400 }
      );
    }

    if (!isCategoryGroupType(groupType)) {
      return NextResponse.json(
        { ok: false, error: "Invalid groupType." },
        { status: 400 }
      );
    }

    const now = new Date().toISOString();
    const { data, error } = await supabaseServer
      .from("pos_category_group_mappings")
      .upsert(
        {
          category_name: categoryName,
          group_type: groupType,
          updated_at: now,
          updated_by: actor.username,
        },
        { onConflict: "category_name" }
      )
      .select(
        "id, category_name, group_type, display_name, note, created_at, updated_at, updated_by"
      )
      .single();

    if (error) {
      if (isMissingCategoryGroupTableError(error)) {
        return missingCategoryGroupTableResponse();
      }
      throw error;
    }

    return NextResponse.json({
      ok: true,
      mapping: data,
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to save category group mapping.",
      },
      { status: 500 }
    );
  }
}
