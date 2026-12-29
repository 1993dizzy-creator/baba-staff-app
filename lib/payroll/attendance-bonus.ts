import type { MonthlyAttendanceStanding } from "@/lib/attendance/monthly-standing";

export type AttendanceBonusPolicyVersion = {
  id: number;
  effectiveMonth: string;
  minimumActualWorkdays: number;
  allowedLateCount: number;
  allowedEarlyLeaveCount: number;
  bonusAmount: number;
  revision: number;
};

export type AttendanceBonusEligibilityVersion = {
  id: number;
  userId: number;
  isEligible: boolean;
  effectiveMonth: string;
  revision: number;
};

export function selectAttendanceBonusPolicyAt(
  versions: readonly AttendanceBonusPolicyVersion[], month: string,
) {
  return [...versions].filter((row) => row.effectiveMonth <= month)
    .sort((a, b) => b.effectiveMonth.localeCompare(a.effectiveMonth) || b.revision - a.revision)[0] ?? null;
}

export function selectAttendanceBonusEligibilityAt(
  versions: readonly AttendanceBonusEligibilityVersion[], month: string,
) {
  return [...versions].filter((row) => row.effectiveMonth <= month)
    .sort((a, b) => b.effectiveMonth.localeCompare(a.effectiveMonth) || b.revision - a.revision)[0] ?? null;
}

/** For the icon only, never for a payment: a target whose month can no longer reach the policy's minimum is not shown as one.
 *  Without a policy or a count nothing is certain, so the target stays. */
export function isAttendanceBonusIconTarget(input: {
  eligibility: AttendanceBonusEligibilityVersion | null;
  policy: AttendanceBonusPolicyVersion | null;
  attainableWorkDays: number | undefined;
}) {
  const { eligibility, policy, attainableWorkDays } = input;
  return eligibility?.isEligible === true &&
    (!policy || attainableWorkDays === undefined || attainableWorkDays >= policy.minimumActualWorkdays);
}

export function shouldShowAttendancePerfectScoreBadge(
  isEligible: boolean,
  perfectAttendanceCurrent: boolean,
) {
  return isEligible && perfectAttendanceCurrent;
}

export function attendanceBonusProgressIcon(
  isEligible: boolean,
  perfectAttendanceCurrent: boolean,
) {
  if (!isEligible) return null;
  return perfectAttendanceCurrent ? "perfect" : "eligible";
}

export function qualifiesForAttendanceBonus(input: {
  monthClosed: boolean;
  attendanceTrackingEnabled: boolean;
  policy: AttendanceBonusPolicyVersion | null;
  eligibility: AttendanceBonusEligibilityVersion | null;
  standing: MonthlyAttendanceStanding;
}) {
  const { policy, eligibility, standing } = input;
  return Boolean(input.monthClosed && input.attendanceTrackingEnabled && policy &&
    eligibility?.isEligible === true && standing.actualWorkDays >= policy.minimumActualWorkdays &&
    standing.lateCount <= policy.allowedLateCount &&
    standing.earlyLeaveCount <= policy.allowedEarlyLeaveCount &&
    standing.unauthorizedAbsenceCount === 0 && standing.blockingCount === 0);
}
