import type { CSSProperties } from "react";

/** Shared by the windows of the notification center. */
export const detailStyles = {
  overlay: {
    position: "fixed", inset: 0, width: "100%", maxWidth: "none", height: "100dvh", maxHeight: "none", margin: 0, border: 0, boxSizing: "border-box",
    display: "flex", alignItems: "center", justifyContent: "center", padding: "max(12px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom))",
    background: "rgba(15, 23, 42, 0.5)", overscrollBehavior: "contain",
  },
  sheet: {
    width: "100%", maxWidth: 440, maxHeight: "100%", minWidth: 0, boxSizing: "border-box", display: "flex", flexDirection: "column",
    borderRadius: 16, background: "#fff", color: "#111827", overflow: "hidden", overflowWrap: "anywhere",
  },
  header: { flex: "none", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "8px 8px 8px 16px", borderBottom: "1px solid #e5e7eb" },
  title: { margin: 0, fontSize: 16, fontWeight: 800, lineHeight: 1.3 },
  close: { flex: "none", width: 44, height: 44, border: 0, borderRadius: 10, background: "transparent", color: "#64748b", fontSize: 24, cursor: "pointer" },
  body: { minHeight: 0, display: "grid", gap: 10, padding: "12px 16px 16px", overflowY: "auto", overscrollBehavior: "contain" },
  subject: { margin: 0, fontSize: 14.5, fontWeight: 700, lineHeight: 1.4 },
  rows: { margin: 0, display: "grid" },
  row: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, minWidth: 0, padding: "7px 0", borderBottom: "1px solid #f1f5f9" },
  label: { flex: "none", maxWidth: "45%", margin: 0, fontSize: 13, fontWeight: 600, color: "#64748b", lineHeight: 1.4, wordBreak: "keep-all" },
  /** Of a section: the whole width, unlike the label beside a value. */
  heading: { margin: 0, fontSize: 13, fontWeight: 700, color: "#64748b", overflowWrap: "anywhere" },
  value: { minWidth: 0, margin: 0, fontSize: 14.5, fontWeight: 700, lineHeight: 1.4, textAlign: "right", fontVariantNumeric: "tabular-nums", wordBreak: "keep-all", overflowWrap: "anywhere" },
  red: { color: "#dc2626" },
  items: { listStyle: "none", margin: 0, padding: 0 },
  name: { minWidth: 0, fontSize: 14, lineHeight: 1.4, overflowWrap: "anywhere" },
  note: { margin: 0, fontSize: 12.5, color: "#64748b", lineHeight: 1.45, wordBreak: "keep-all", overflowWrap: "anywhere" },
  actions: { flex: "none", display: "flex", gap: 8, padding: "12px 16px", borderTop: "1px solid #e5e7eb" },
  button: {
    flex: 1, minWidth: 0, minHeight: 46, border: "1px solid #cbd5e1", borderRadius: 10, padding: "6px 8px", background: "#fff", color: "#111827",
    fontSize: 14, fontWeight: 750, lineHeight: 1.3, wordBreak: "keep-all", cursor: "pointer",
  },
  primary: { borderColor: "#111827", background: "#111827", color: "#fff" },
} satisfies Record<string, CSSProperties>;
