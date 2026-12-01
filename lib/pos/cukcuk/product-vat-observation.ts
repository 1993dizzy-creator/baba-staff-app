// VAT review is additive: an unapplied migration must not stop receipt ingestion.
export async function observeProductVat(
  client: { rpc: (name: string, args: { p_lines: unknown[] }) => PromiseLike<{ error: { code?: string; message: string } | null }> },
  lines: unknown[],
): Promise<"recorded" | "migration_pending" | "failed"> {
  try {
    const { error } = await client.rpc("observe_pos_product_vat", { p_lines: lines });
    if (!error) return "recorded";
    if (error.code === "PGRST202" || error.code === "42883") return "migration_pending";
    console.error("[POS_PRODUCT_VAT_OBSERVATION_FAILED]", error.code);
  } catch {
    console.error("[POS_PRODUCT_VAT_OBSERVATION_FAILED] transport");
  }
  return "failed";
}
