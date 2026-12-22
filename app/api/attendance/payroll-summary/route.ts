import {
  attendanceAuthFailure,
  attendanceJson,
  requireAttendanceActor,
} from "@/lib/attendance/server-api";
import { selectAttendancePayrollSummary } from "@/lib/payroll/attendance-self-summary";
import { validPayrollMonth } from "@/lib/payroll/monthly-run";
import { loadPayrollAccounting, resolvePayrollAccounting } from "@/lib/payroll/accounting-server";
import { isClosedPayrollMonth } from "@/lib/payroll/payment-period";
import { loadPayrollOverview } from "@/lib/payroll/overview-server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await requireAttendanceActor();
  if (!auth.ok) return attendanceAuthFailure(auth);

  const month = validPayrollMonth(new URL(request.url).searchParams.get("month"));
  if (!month) return attendanceJson({ ok: false, code: "INVALID_MONTH" }, 400);

  try {
    // 회계확정은 종료된 월에만 있으므로 진행 중인 월은 추가로 조회하지 않는다.
    const [overview, accounting] = await Promise.all([
      loadPayrollOverview(month, {
        userId: auth.actor.id,
      }),
      isClosedPayrollMonth(month) ? loadPayrollAccounting(month, auth.actor.id) : undefined,
    ]);
    const self = overview.employees.find((employee) => employee.userId === auth.actor.id);
    const data = selectAttendancePayrollSummary(
      overview.employees,
      auth.actor.id,
      self && accounting ? resolvePayrollAccounting(self, overview.rawByUser.get(self.userId), accounting) : undefined,
    );

    return attendanceJson({
      ok: true,
      month,
      perfectAttendanceCurrent: data?.perfectAttendanceCurrent ?? false,
      attendanceBonusEligible:
        overview.attendanceBonusEligibleUserIds?.includes(auth.actor.id) === true,
      summary: data?.summary ?? null,
      incentives: data?.incentives ?? [],
      penalties: data?.penalties ?? [],
      advances: data?.advances ?? [],
      sourceReadiness: data?.sourceReadiness ?? null,
    });
  } catch (error) {
    console.error("attendance payroll summary exception:", error);
    return attendanceJson(
      { ok: false, code: "ATTENDANCE_PAYROLL_SUMMARY_READ_FAILED" },
      500,
    );
  }
}
