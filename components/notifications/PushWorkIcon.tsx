import type { ReactNode } from "react";
import { workIcons, workSheetOutline } from "@/components/work-banner/WorkIcons";

const bell = <path d="M18 16V10a6 6 0 0 0-12 0v6l-2 2h16l-2-2Zm-8 4a2 2 0 0 0 4 0" />;

const icons = new Map<string, ReactNode>([
  ["attendance.leave_request_pending", workIcons.leave],
  ["partner.supplier_registration_pending", workIcons.supplier],
  ["inventory.pos_deduction_pending", <path d="M4 8l8-4 8 4v8l-8 4-8-4V8Zm0 0 8 4 8-4m-8 4v8m-4-14 8 4" />],
  ["ledger.inventory_projection_failed", <path d="M8 4h11v16H8a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Zm0 0v16m3-11h5m-5 4h5" />],
  ["sales.payment_mismatch", workIcons.reserves],
  ["ledger.reserve_allocation_pending", workIcons.reserves],
  ["sales.business_day_close_blocked", <path d={`${workSheetOutline}M8 4v4m8-4v4M5 10h14m-7 3v3m0 2h.01`} />],
]);

export default function PushWorkIcon({ code, color = "#64748b" }: { code?: string; color?: string }) {
  const icon = code ? icons.get(code) : undefined;
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"
    data-push-icon={icon ? code : "bell"} style={{ flex: "none", verticalAlign: "middle", color }}>
    {icon ?? bell}
  </svg>;
}
