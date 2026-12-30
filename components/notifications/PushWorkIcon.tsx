import type { ReactNode } from "react";
import { workIcons, workSheetCheck, workSheetOutline } from "@/components/work-banner/WorkIcons";
import type { NotificationWorkFilter } from "@/lib/notifications/types";

const bell = <path d="M18 16V10a6 6 0 0 0-12 0v6l-2 2h16l-2-2Zm-8 4a2 2 0 0 0 4 0" />;

const icons = new Map<string, ReactNode>([
  ["attendance.leave_request_pending", workIcons.leave],
  ["partner.supplier_registration_pending", workIcons.supplier],
  ["inventory.pos_deduction_pending", <path d="M4 8l8-4 8 4v8l-8 4-8-4V8Zm0 0 8 4 8-4m-8 4v8m-4-14 8 4" />],
  ["ledger.inventory_projection_failed", <path d="M8 4h11v16H8a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Zm0 0v16m3-11h5m-5 4h5" />],
  ["sales.payment_mismatch", workIcons.reserves],
  ["ledger.reserve_allocation_pending", workIcons.reserves],
  ["sales.business_day_close_blocked", <path d={`${workSheetOutline}M8 4v4m8-4v4M5 10h14m-7 3v3m0 2h.01`} />],
  // 09-EXPANSION
  ["attendance.early_leave_review", <g key="attendance.early_leave_review"><circle cx="12" cy="12" r="8" /><path d="M12 8v4l-3 2" /></g>],
  ["attendance.missing_checkout", <path key="attendance.missing_checkout" d="M10 5H6v14h4m4-11 4 4-4 4m4-4H10" />],
  ["ledger.inventory_purchase_pending", <path key="ledger.inventory_purchase_pending" d={`M8 4h11v16H8a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Zm0 0v16${workSheetCheck}`} />],
  ["ledger.inventory_purchase_review", <path key="ledger.inventory_purchase_review" d="M8 4h11v16H8a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Zm0 0v16m6-12v5m0 3h.01" />],
  ["inventory.low_stock", <path key="inventory.low_stock" d="M4 8l8-4 8 4v8l-8 4-8-4V8Zm8 1v4m0 3h.01" />],
  ["sales.pos_unpaid_long", <g key="sales.pos_unpaid_long"><rect x="4" y="6" width="16" height="13" rx="2" /><path d="M4 10h16m-8 3v3l2 1" /></g>],
  ["partner.supplier_payment_unconfirmed", <g key="partner.supplier_payment_unconfirmed"><rect x="4" y="6" width="16" height="13" rx="2" /><path d="M4 10h16m-6 4h.01M9 14h2" /></g>],
  ["bar.keeping_expiry", workIcons.bar],
  ["system.holiday_unprepared", workIcons.holidays],
  // 10E
  ["payroll.extra_work_review", <g key="payroll.extra_work_review"><circle cx="11" cy="12" r="7" /><path d="M11 8v4l2 2m5-9v4m-2-2h4" /></g>],
]);

/** The work filter: the icon of a type of that work (the bell for all of them, a sheet of the day for the store). */
const workCodes: Partial<Record<NotificationWorkFilter, string>> = {
  attendance: "attendance.leave_request_pending", payroll: "payroll.extra_work_review", inventory: "inventory.pos_deduction_pending",
  partner: "partner.supplier_registration_pending", ledger: "ledger.inventory_projection_failed", bar: "bar.keeping_expiry", store: "sales.business_day_close_blocked",
};
const settings = <path d="M4 8h9m5 0h2M4 16h2m5 0h9M13 8a2.5 2.5 0 1 0 5 0 2.5 2.5 0 0 0-5 0ZM6 16a2.5 2.5 0 1 0 5 0 2.5 2.5 0 0 0-5 0Z" />;
export function NotificationWorkIcon({ work, color }: { work: NotificationWorkFilter; color: string }) {
  return work === "settings" ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
    strokeLinejoin="round" aria-hidden="true" focusable="false" style={{ flex: "none", color }}>{settings}</svg> : <PushWorkIcon code={workCodes[work]} color={color} />;
}

export default function PushWorkIcon({ code, color = "#64748b" }: { code?: string; color?: string }) {
  const icon = code ? icons.get(code) : undefined;
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"
    data-push-icon={icon ? code : "bell"} style={{ flex: "none", verticalAlign: "middle", color }}>
    {icon ?? bell}
  </svg>;
}
