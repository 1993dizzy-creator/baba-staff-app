// Only the named, top-level RPC being absent permits the legacy read. An
// undefined function *inside* an installed RPC (also 42883) is a real error.
export function isInventoryRpcMissing(error: unknown, name: string): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: string; message?: string };
  const text = message ?? "";
  if (code === "PGRST202") return text.includes(`public.${name}(`) || text.includes(`public.${name} `);
  return code === "42883" && new RegExp(`^function (?:public\\.)?${name}\\([^)]*\\) does not exist$`).test(text);
}
