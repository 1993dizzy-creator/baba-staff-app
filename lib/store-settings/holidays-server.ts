import "server-only";

import { supabaseServer } from "@/lib/supabase/server";
import {
  countHolidayGroupSizes,
  getEffectiveHolidayMultiplier,
  holidayCalendarNeedsReview,
  isBabaPremiumHoliday,
  isOfficialHolidayCalendar,
  type HolidayConfirmation,
} from "@/lib/store-settings/holidays-policy";
import { FIRST_EXPLICIT_HOLIDAY_YEAR, type BabaHolidaySelection, type buildHolidayManifest } from "@/lib/store-settings/holidays-data";

export type StoreHolidayCalendar = {
  year: number;
  countryCode: string;
  confirmed: boolean;
  draft: boolean;
  needsReview: boolean;
  sourceUrl: string | null;
  sourcePublishedAt: string | null;
  confirmedBy: number | null;
  confirmedAt: string | null;
  revision: string | null;
  babaSelection?: BabaHolidaySelection;
};

export type StoreHoliday = {
  id: number;
  holidayDate: string;
  holidayCode: string;
  nameKo: string;
  nameVi: string;
  holidayGroup: string;
  isPaidHoliday: boolean;
  isEmployerSelected: boolean;
  /** Stored BABA selection. The shared policy derives effective eligibility. */
  internalPayMultiplier: number | null;
  calendarConfirmed?: boolean;
};

type CalendarRow = HolidayConfirmation & {
  year: number;
  country_code: string;
  baba_selection?: BabaHolidaySelection | null;
};

type PolicyEmbed = { internal_pay_multiplier: number } | { internal_pay_multiplier: number }[] | null;

type HolidayRow = {
  id: number;
  holiday_date: string;
  holiday_code: string;
  name_ko: string;
  name_vi: string;
  holiday_group: string;
  is_paid_holiday: boolean;
  is_employer_selected: boolean;
  store_holiday_operation_policies?: PolicyEmbed;
};

function mapCalendar(row: CalendarRow): StoreHolidayCalendar {
  const year = Number(row.year);
  const managed = year >= FIRST_EXPLICIT_HOLIDAY_YEAR;
  return {
    year, countryCode: row.country_code,
    confirmed: managed ? isOfficialHolidayCalendar(row) : row.status === "confirmed",
    draft: row.status === "draft",
    needsReview: managed && holidayCalendarNeedsReview(row),
    sourceUrl: row.source_url ?? null, sourcePublishedAt: row.source_published_at ?? null,
    confirmedBy: row.confirmed_by ?? null, confirmedAt: row.confirmed_at ?? null,
    revision: row.updated_at ?? null,
    ...(row.baba_selection ? { babaSelection: row.baba_selection } : {}),
  };
}

// PostgREST가 1:0..1 관계를 단일 객체로 임베드하든 배열로 임베드하든(카디널리티
// 감지 방식은 버전에 따라 달라질 수 있다) 항상 안전하게 처리한다.
function extractMultiplier(raw: PolicyEmbed | undefined): number | null {
  if (!raw) return null;
  const policy = Array.isArray(raw) ? raw[0] ?? null : raw;
  return policy ? Number(policy.internal_pay_multiplier) : null;
}

function mapHoliday(row: HolidayRow, calendarConfirmed = false): StoreHoliday {
  return {
    id: Number(row.id),
    holidayDate: row.holiday_date,
    holidayCode: row.holiday_code,
    nameKo: row.name_ko,
    nameVi: row.name_vi,
    holidayGroup: row.holiday_group,
    isPaidHoliday: Boolean(row.is_paid_holiday),
    isEmployerSelected: Boolean(row.is_employer_selected),
    internalPayMultiplier: extractMultiplier(row.store_holiday_operation_policies),
    calendarConfirmed,
  };
}

const HOLIDAY_COLUMNS =
  "id,holiday_date,holiday_code,name_ko,name_vi,holiday_group,is_paid_holiday,is_employer_selected";
const HOLIDAY_WITH_POLICY_COLUMNS = `${HOLIDAY_COLUMNS},store_holiday_operation_policies(internal_pay_multiplier)`;

// Attendance and payroll share the same unfiltered year rows and policy mapper.
type HolidayPayDay = Omit<StoreHoliday, "id"> & { id: number | null };

async function loadYearHolidays(year: number): Promise<HolidayPayDay[]> {
  if (year >= FIRST_EXPLICIT_HOLIDAY_YEAR) {
    const { calendar, holidays } = await loadHolidayCalendar(year);
    const baba = calendar?.babaSelection;
    if (!baba) return holidays;
    const officialByDate = new Map(holidays.map(row => [row.holidayDate, row]));
    const selected = new Set(baba.premiumDates);
    return baba.rows.map(row => {
      const official = officialByDate.get(row.date);
      return {
        id: official?.id ?? null, holidayDate: row.date, holidayCode: row.code,
        nameKo: row.nameKo, nameVi: row.nameVi, holidayGroup: row.code,
        isPaidHoliday: official?.isPaidHoliday ?? false, isEmployerSelected: official?.isEmployerSelected ?? false,
        calendarConfirmed: calendar?.confirmed === true, internalPayMultiplier: selected.has(row.date) ? 2 : null,
      };
    });
  }
  const { data, error } = await supabaseServer
    .from("store_holidays")
    .select<string, HolidayRow>(HOLIDAY_WITH_POLICY_COLUMNS)
    .eq("calendar_year", year)
    .order("holiday_date", { ascending: true });
  if (error) throw new Error(`Failed to load holidays: ${error.message}`);
  return (data ?? []).map(row => mapHoliday(row));
}

// /admin/settings/store 공휴일 탭 — 연도 단위 조회(owner/master/manager/leader).
// calendar가 null이면 그 연도가 아직 준비되지 않았다는 뜻이다(store_holidays는
// store_holiday_calendars(year)를 FK로 참조하므로 calendar가 없으면 holidays도
// 항상 빈 배열이다).
export async function loadHolidayCalendar(year: number) {
  // The editor submits this revision with the dates it saw. Read both, and
  // their optional pay policies, in the same PostgREST statement.
  const { data, error } = await supabaseServer.from("store_holiday_calendars")
    .select<string, CalendarRow & { holidays: HolidayRow[] }>(
      `*,holidays:store_holidays(${HOLIDAY_WITH_POLICY_COLUMNS})`
    )
    .eq("year", year)
    .order("holiday_date", { referencedTable: "holidays", ascending: true })
    .maybeSingle();
  if (error) throw new Error(`Failed to load holiday calendar: ${error.message}`);
  if (!data) return { calendar: null, holidays: [] };

  const calendar = mapCalendar(data);
  return {
    calendar,
    holidays: data.holidays.map(row => mapHoliday(row, year >= FIRST_EXPLICIT_HOLIDAY_YEAR && calendar.confirmed)),
  };
}

export type HolidayReview = {
  id: number;
  source_url: string;
  source_published_at: string;
  official_dates: string[];
  calculated_dates: string[];
  verified_at: string;
  verified_by: number;
  outcome: "confirmed" | "difference";
};

export async function loadHolidayReviews(year: number) {
  const { data, error } = await supabaseServer.from("store_holiday_official_reviews")
    .select("id,source_url,source_published_at,official_dates,calculated_dates,verified_at,verified_by,outcome")
    .eq("calendar_year", year).order("id", { ascending: false }).limit(20);
  if (error?.code === "PGRST205" || error?.code === "42P01") return { available: false, reviews: [] };
  if (error) throw new Error(`Failed to load holiday reviews: ${error.message}`);
  return { available: true, reviews: (data ?? []) as HolidayReview[] };
}

export async function reviewHolidayCalendar(
  year: number, sourceUrl: string, publishedAt: string, dates: string[], revision: string | null, actorId: number,
  officialRows?: ReturnType<typeof buildHolidayManifest> | null, calculatedDates?: string[]
) {
  const args = {
    p_year: year, p_source_url: sourceUrl, p_source_published_at: publishedAt,
    p_official_dates: dates, p_expected_revision: revision, p_actor_user_id: actorId,
  };
  if (officialRows !== undefined) {
    const initial = await supabaseServer.rpc("store_confirm_baba_holiday_calendar_v1", {
      ...args, p_rows: officialRows, ...(calculatedDates ? { p_calculated_dates: calculatedDates } : {}),
    });
    if (initial.error && initial.error.code !== "PGRST202" && initial.error.code !== "42883") {
      throw new Error(`Failed to confirm legal holidays: ${initial.error.message}`);
    }
    if (!initial.error) {
      const status = (initial.data as { status: string }).status;
      if (status !== "not_found") return status;
    }
  }
  const { data, error } = await supabaseServer.rpc("store_review_holiday_calendar_v1", args);
  if (error?.code === "PGRST202" || error?.code === "42883") return "schema_unavailable";
  if (error) throw new Error(`Failed to review holiday calendar: ${error.message}`);
  return (data as { status: string }).status;
}

export async function saveBabaHolidaySelection(
  year: number, selection: BabaHolidaySelection, revision: string | null, actorId: number, create: boolean
) {
  const { data, error } = await supabaseServer.rpc("store_save_baba_holiday_selection_v1", {
    p_year: year, p_selection: selection, p_expected_revision: revision, p_actor_user_id: actorId, p_create: create,
  });
  if (error?.code === "PGRST202" || error?.code === "42883") return "schema_unavailable";
  if (error) throw new Error(`Failed to save BABA holiday selection: ${error.message}`);
  return (data as { status: string }).status;
}

export async function toggleBabaHolidayPremium(year: number, date: string, selected: boolean, actorId: number) {
  const { data, error } = await supabaseServer.rpc("store_toggle_baba_holiday_premium_v1", {
    p_year: year, p_date: date, p_selected: selected, p_actor_user_id: actorId,
  });
  if (error?.code === "PGRST202" || error?.code === "42883") return "schema_unavailable";
  if (error) throw new Error(`Failed to toggle BABA holiday premium: ${error.message}`);
  return (data as { status: string }).status;
}

export type ToggleHolidayOperationPolicyResult =
  | { status: "ok"; holidayId: number; selected: boolean; internalPayMultiplier: number | null }
  | { status: "forbidden" | "not_found" | "invalid_request" };

// The existing owner/master RPC changes only the selected day's internal policy.
export async function toggleHolidayOperationPolicy(
  holidayId: number,
  selected: boolean,
  actorUserId: number
): Promise<ToggleHolidayOperationPolicyResult> {
  const { data, error } = await supabaseServer.rpc("store_toggle_holiday_operation_policy_v1", {
    p_holiday_id: holidayId,
    p_selected: selected,
    p_actor_user_id: actorUserId,
  });
  if (error) throw new Error(`Failed to toggle holiday operation policy: ${error.message}`);
  const result = data as {
    status: string;
    holidayId?: number;
    selected?: boolean;
    internalPayMultiplier?: number | null;
  };
  if (result.status !== "ok") {
    return { status: result.status as "forbidden" | "not_found" | "invalid_request" };
  }
  return {
    status: "ok",
    holidayId: Number(result.holidayId),
    selected: Boolean(result.selected),
    internalPayMultiplier:
      result.internalPayMultiplier === null || result.internalPayMultiplier === undefined
        ? null
        : Number(result.internalPayMultiplier),
  };
}

// /attendance/holidays — 로그인한 정상 사용자 누구나 조회 가능한 가벼운 월간 읽기.
// 그 해 전체 공휴일을 가져온 뒤(그룹 크기를 알아야 판정할 수 있으므로) holidays-
// policy.ts의 공통 판정 함수로 "실제 200% 적용일"만 걸러내고, 마지막에 요청된
// 달로 좁힌다 — 클라이언트는 이 결과를 그대로 믿고 추가로 재판정하지 않는다.
export async function loadHolidaysForMonth(month: string): Promise<HolidayPayDay[]> {
  const year = Number(month.slice(0, 4));
  const start = `${month}-01`;
  const next = new Date(`${start}T00:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const endExclusive = next.toISOString().slice(0, 10);

  const yearHolidays = await loadYearHolidays(year);
  const groupSizes = countHolidayGroupSizes(yearHolidays);

  return yearHolidays.filter(
    (holiday) =>
      holiday.holidayDate >= start &&
      holiday.holidayDate < endExclusive &&
      isBabaPremiumHoliday(holiday, groupSizes.get(holiday.holidayGroup) ?? 0)
  );
}

export type PayrollHolidayPremiumPolicy = HolidayPayDay & {
  holidayGroupSize: number;
  effectivePayMultiplier: number;
};

// payroll 월 snapshot 전용 읽기. 연도 전체 목록을 한 번만 읽어 기존 effective
// 판정 함수를 적용한 뒤 월 범위로 좁힌다. null multiplier는 오류가 아니며,
// 여러 날짜 그룹의 미선택일은 자연스럽게 결과에서 제외된다.
export async function loadPayrollHolidayPremiumPoliciesForMonth(
  month: string
): Promise<PayrollHolidayPremiumPolicy[]> {
  const year = Number(month.slice(0, 4));
  const start = `${month}-01`;
  const next = new Date(`${start}T00:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const endExclusive = next.toISOString().slice(0, 10);
  const yearHolidays = await loadYearHolidays(year);
  const groupSizes = countHolidayGroupSizes(yearHolidays);

  return yearHolidays.flatMap((holiday) => {
    if (holiday.holidayDate < start || holiday.holidayDate >= endExclusive) return [];
    const holidayGroupSize = groupSizes.get(holiday.holidayGroup) ?? 0;
    const effectivePayMultiplier = getEffectiveHolidayMultiplier(holiday, holidayGroupSize);
    return effectivePayMultiplier === null
      ? []
      : [{ ...holiday, holidayGroupSize, effectivePayMultiplier }];
  });
}

export type PrepareHolidayCalendarInput = {
  year: number;
  hungKingsDate: string;
  tetDates: string[];
  nationalDayAdjacentDate: string;
  sourceUrl: string | null;
  sourcePublishedAt: string | null;
};

export type PrepareHolidayCalendarResult =
  | { status: "ok"; year: number }
  | {
      status:
        | "forbidden"
        | "invalid_year"
        | "year_already_exists"
        | "invalid_dates"
        | "invalid_national_day_adjacent";
    };

// The historical route retains the original RPC contract.
export async function prepareHolidayCalendar(
  input: PrepareHolidayCalendarInput,
  actorUserId: number
): Promise<PrepareHolidayCalendarResult> {
  const { data, error } = await supabaseServer.rpc("store_prepare_holiday_calendar_v1", {
    p_year: input.year,
    p_hung_kings_date: input.hungKingsDate,
    p_tet_dates: input.tetDates,
    p_national_day_adjacent_date: input.nationalDayAdjacentDate,
    p_source_url: input.sourceUrl,
    p_source_published_at: input.sourcePublishedAt,
    p_actor_user_id: actorUserId,
  });
  if (error) throw new Error(`Failed to prepare holiday calendar: ${error.message}`);
  const result = data as { status: string; year?: number };
  if (result.status !== "ok") {
    return {
      status: result.status as
        | "forbidden"
        | "invalid_year"
        | "year_already_exists"
        | "invalid_dates"
        | "invalid_national_day_adjacent",
    };
  }
  return { status: "ok", year: Number(result.year) };
}

export async function prepareHolidayManifest(
  year: number, rows: ReturnType<typeof buildHolidayManifest>, actorId: number, premiumDates: string[] = []
) {
  const args = {
    p_year: year, p_rows: rows, p_actor_user_id: actorId,
  };
  const { data, error } = premiumDates.length > 0
    ? await supabaseServer.rpc("store_prepare_holiday_calendar_with_premiums_v1", { ...args, p_premium_dates: premiumDates })
    : await supabaseServer.rpc("store_prepare_holiday_calendar_v2", args);
  if (error?.code === "PGRST202" || error?.code === "42883") return "schema_unavailable";
  if (error) throw new Error(`Failed to prepare holiday manifest: ${error.message}`);
  return (data as { status: string }).status;
}

export async function reviseHolidayManifest(
  year: number, rows: ReturnType<typeof buildHolidayManifest>, revision: string | null, actorId: number
) {
  const { data, error } = await supabaseServer.rpc("store_revise_draft_holiday_calendar_v1", {
    p_year: year, p_rows: rows, p_expected_revision: revision, p_actor_user_id: actorId,
  });
  if (error?.code === "PGRST202" || error?.code === "42883") return "schema_unavailable";
  if (error) throw new Error(`Failed to revise holiday calendar: ${error.message}`);
  return (data as { status: string }).status;
}
