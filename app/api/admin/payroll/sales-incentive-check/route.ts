import { payrollJson, requirePayrollActor } from "@/lib/payroll/server";
import { validPayrollMonth } from "@/lib/payroll/monthly-run";
import { QUYEN_MENU_SALES_INCENTIVE_POLICY } from "@/lib/payroll/quyen-menu-sales-incentive";
import { previewQuyenMenuSalesIncentive } from "@/lib/payroll/quyen-menu-sales-incentive-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Read-only check used before paying payroll: latest POS-derived automatic
 * sales incentive vs the registered adjustment. It never writes; corrections
 * still go through the existing monthly job or an approved manual adjustment.
 */
export async function GET(request: Request) {
  const auth = await requirePayrollActor();
  if (auth.response) return auth.response;
  const month = validPayrollMonth(new URL(request.url).searchParams.get("month"));
  if (!month) return payrollJson({ ok: false, code: "INVALID_MONTH" }, 400);
  if (month < QUYEN_MENU_SALES_INCENTIVE_POLICY.effectiveFromMonth) {
    return payrollJson({ ok: false, code: "BEFORE_EFFECTIVE_MONTH" }, 400);
  }
  try {
    return payrollJson({ ok: true, check: await previewQuyenMenuSalesIncentive(month) });
  } catch (error) {
    console.error("[PAYROLL_SALES_INCENTIVE_CHECK_FAILED]", error);
    return payrollJson({ ok: false, code: "PAYROLL_SALES_INCENTIVE_CHECK_FAILED" }, 500);
  }
}
