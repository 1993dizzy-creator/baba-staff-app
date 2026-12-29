import {
  attendanceAuthFailure,
  attendanceJson,
  requireAttendanceActor,
} from "@/lib/attendance/server-api";
import { supabaseServer } from "@/lib/supabase/server";
import { getAttendanceWorkDate } from "@/lib/attendance/time";
import { isAttendanceAdminRole, parsePositiveUserId } from "@/lib/attendance/api-policy";
import { sameNameLabels } from "@/lib/common/employee-display-name";
import {
  isEmployedOn,
  shouldIncludeLeaveMonthlyEmployee,
  shouldIncludeMonthlyEmployee,
} from "@/lib/employment/eligibility";
import { applyEmployeeLevelProgramVersion, loadEmployeeLevelProgramVersions, withEmployeeLevelInfo, type EmployeeLevelUser } from "@/lib/employee-level/server";

const BASE_USER_FIELDS =
  "id,username,name,role,is_active,part,position,work_start_time,work_end_time,hire_date,termination_date,is_system_account,level_program_enabled,level_base_date_override,level_base_mode,attendance_tracking_enabled";
const USER_FIELDS_WITH_BIRTH_DATE = `${BASE_USER_FIELDS},birth_date`;
// The full name only makes the labels of same-named employees here; it never leaves this route as a field.
const LIST_USER_FIELDS = `${USER_FIELDS_WITH_BIRTH_DATE},full_name`;
type AttendanceUserRow = EmployeeLevelUser & {
  id: number;
  is_active: boolean;
  attendance_tracking_enabled: boolean;
  birth_date: string | null;
};

function birthdayMonthDay(value: unknown): string | null {
  return typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])-([012]\d|3[01])$/.test(value)
    ? value.slice(5)
    : null;
}

export async function GET(request: Request) {
  try {
    const auth = await requireAttendanceActor();
    if (!auth.ok) return attendanceAuthFailure(auth);

    const canViewFullBirthDate = auth.actor.role === "owner" || auth.actor.role === "master";
    const withLevels = async (users: AttendanceUserRow[], asOfDate: string) => {
      const versions = await loadEmployeeLevelProgramVersions(users.map((user) => Number(user.id)), asOfDate);
      return users.map((user) => withEmployeeLevelInfo(applyEmployeeLevelProgramVersion(user, versions.get(Number(user.id))), asOfDate));
    };
    const serializeUsers = async (users: AttendanceUserRow[], asOfDate: string) => {
      const leveled = await withLevels(users, asOfDate);
      return leveled.map((user) => {
        const monthDay = birthdayMonthDay(user.birth_date);
        if (canViewFullBirthDate) return { ...user, birthdayMonthDay: monthDay };
        const { birth_date: _privateBirthDate, ...publicUser } = user;
        void _privateBirthDate;
        return { ...publicUser, birthdayMonthDay: monthDay };
      });
    };
    const search = new URL(request.url).searchParams;
    const requestedMode = search.get("mode");
    const mode = requestedMode === "month" || requestedMode === "leave_month" || requestedMode === "admin_user_month"
      ? requestedMode
      : "current";
    const month = search.get("month");
    if (mode !== "current" && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month || "")) {
      return attendanceJson({ ok: false, code: "INVALID_MONTH" }, 400);
    }
    const first = mode === "current" ? "" : `${month}-01`;
    const next = first ? new Date(`${first}T00:00:00Z`) : null;
    next?.setUTCMonth(next.getUTCMonth() + 1);
    next?.setUTCDate(0);
    const last = next?.toISOString().slice(0, 10) ?? "";
    if (mode === "admin_user_month") {
      if (!isAttendanceAdminRole(auth.actor.role)) {
        return attendanceJson({ ok: false, code: "FORBIDDEN" }, 403);
      }
      const targetUserId = parsePositiveUserId(search.get("user_id"));
      if (!targetUserId) {
        return attendanceJson({ ok: false, code: "INVALID_USER_ID" }, 400);
      }
      const [targetResult, attendanceResult] = await Promise.all([
        supabaseServer
          .from("users")
          .select(USER_FIELDS_WITH_BIRTH_DATE)
          .eq("id", targetUserId)
          .eq("is_system_account", false)
          .maybeSingle(),
        supabaseServer
          .from("attendance_records")
          .select("id")
          .eq("user_id", targetUserId)
          .gte("work_date", first)
          .lte("work_date", last)
          .limit(1),
      ]);
      if (targetResult.error) throw new Error(`Failed to load attendance target user: ${targetResult.error.message}`);
      if (attendanceResult.error) throw new Error(`Failed to check target monthly attendance: ${attendanceResult.error.message}`);
      if (!targetResult.data) return attendanceJson({ ok: true, user: null });
      const target = targetResult.data as unknown as AttendanceUserRow;
      const included = shouldIncludeMonthlyEmployee(
        target,
        month!,
        (attendanceResult.data ?? []).length > 0,
      );
      const serialized = included ? await serializeUsers([target], last) : [];
      return attendanceJson({ ok: true, user: serialized[0] ?? null });
    }
    const usersQuery = supabaseServer
      .from("users")
      .select(LIST_USER_FIELDS)
      .eq("is_system_account", false)
      .order("part", { ascending: true })
      .order("position", { ascending: true })
      .order("name", { ascending: true });
    const leaveIdsQuery = mode === "leave_month"
      ? supabaseServer
          .from("attendance_records")
          .select("user_id")
          .gte("work_date", first)
          .lte("work_date", last)
          .eq("status", "leave")
      : null;
    const [usersResult, leaveIdsResult] = leaveIdsQuery
      ? await Promise.all([usersQuery, leaveIdsQuery])
      : [await usersQuery, null];
    const { data, error } = usersResult;

    if (error) {
      console.error("attendance users error:", error);
      return attendanceJson(
        {
          ok: false,
          message: "직원 목록 조회 중 오류가 발생했습니다.",
        },
        500
      );
    }

    const listed = (data ?? []) as unknown as (AttendanceUserRow & { name: string | null; username: string | null; full_name?: string | null })[];
    // By ID from every employee read, so a label does not change with the month or the filter. Only owner/master may
    // see full names (as in employee management); they also get the labels of people outside this list, for open reviews.
    const labels = sameNameLabels(listed, { fullName: canViewFullBirthDate });
    const displayNamesOf = (users: readonly { id: number }[]) => Object.fromEntries(
      canViewFullBirthDate ? labels : [...labels].filter(([id]) => users.some((user) => Number(user.id) === id)),
    );
    const rows = listed.map(({ full_name: _privateFullName, ...user }): AttendanceUserRow => {
      void _privateFullName;
      return user;
    });
    const levelAsOfDate = getAttendanceWorkDate();
    if (mode === "current") {
      const date = levelAsOfDate;
      // 근태 신규 처리 대상 목록(출근명부·근태현황·관리자 대상자 선택)이므로 근태
      // 미사용 직원은 여기서 제외한다. 과거 기록 조회는 mode=month가 별도로 처리한다.
      const users = rows.filter(
        (user) =>
          user.is_active === true &&
          user.attendance_tracking_enabled === true &&
          isEmployedOn(user, date)
      );
      return attendanceJson({ ok: true, users: await serializeUsers(users, date), displayNames: displayNamesOf(users) });
    }
    const attendanceResult = leaveIdsResult ?? await supabaseServer
      .from("attendance_records")
      .select("user_id")
      .gte("work_date", first)
      .lte("work_date", last);
    const { data: attendance, error: attendanceError } = attendanceResult;
    if (attendanceError) throw new Error(`Failed to load monthly attendance users: ${attendanceError.message}`);
    const recordedIds = new Set((attendance ?? []).map(row => Number(row.user_id)));
    const includeEmployee = mode === "leave_month"
      ? shouldIncludeLeaveMonthlyEmployee
      : shouldIncludeMonthlyEmployee;
    const users = rows.filter(user => includeEmployee(user, month!, recordedIds.has(Number(user.id))));
    return attendanceJson({ ok: true, users: await serializeUsers(users, last), displayNames: displayNamesOf(users) });
  } catch (err) {
    console.error("attendance users exception:", err);
    return attendanceJson(
      {
        ok: false,
        message: "직원 목록 처리 중 오류가 발생했습니다.",
      },
      500
    );
  }
}
