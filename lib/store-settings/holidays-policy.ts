// BABA 내부 "매장 영업 + 200% 적용" 여부를 판정하는 순수 함수 모음.
//
// 관리자 UI(app/(protected)/admin/settings/store/page.tsx)와 근태 API
// (lib/store-settings/holidays-server.ts의 loadHolidaysForMonth)가 서로 다른
// 기준으로 "이 날짜가 200% 적용일인가"를 판단하지 않도록, 판정 로직을 이 파일
// 하나로만 둔다 — 서버 코드와 클라이언트 코드가 모두 이 함수를 그대로 import해서
// 쓴다(재구현하지 않는다). DB 접근이 전혀 없는 순수 함수라 양쪽에서 안전하게
// 공유할 수 있다.
//
import { FIRST_EXPLICIT_HOLIDAY_YEAR } from "./holidays-data.ts";
//
// 이름에 "법정 지급률"을 암시하는 단어(statutory/legal)를 쓰지 않는다 — 이 200%는
// 어디까지나 BABA 내부 운영 지침이다.

export type HolidayPolicyInput = {
  holidayGroup: string;
  internalPayMultiplier: number | null;
  holidayDate?: string;
  calendarConfirmed?: boolean;
};

export type HolidayConfirmation = {
  status?: string;
  source_url?: string | null;
  source_published_at?: string | null;
  confirmed_at?: string | null;
  confirmed_by?: number | null;
  updated_at?: string | null;
};

export const HOLIDAY_CONFIRMATION_COLUMNS = "status,source_url,source_published_at,confirmed_at,confirmed_by,updated_at";

export function isOfficialHolidayCalendar(calendar: HolidayConfirmation | null | undefined) {
  return Boolean(calendar?.status === "confirmed" && calendar.source_url && calendar.source_published_at &&
    calendar.confirmed_at && calendar.confirmed_by);
}

export function holidayCalendarNeedsReview(calendar: HolidayConfirmation) {
  return !isOfficialHolidayCalendar(calendar) ||
    Boolean(calendar.updated_at && calendar.confirmed_at && Date.parse(calendar.updated_at) > Date.parse(calendar.confirmed_at));
}

export function usesExplicitHolidaySelection(date: string | undefined) {
  return Boolean(date && Number(date.slice(0, 4)) >= FIRST_EXPLICIT_HOLIDAY_YEAR);
}

export function holidayConfirmationEmbed(year: number): string {
  return year < FIRST_EXPLICIT_HOLIDAY_YEAR ? "" : `,store_holiday_calendars(${HOLIDAY_CONFIRMATION_COLUMNS})`;
}

// 그룹 크기는 "그 해에 실제로 존재하는 같은 holiday_group 날짜 수"다. 호출자가
// 연도 전체 holiday 목록에서 미리 계산해 전달한다(이 함수 자체는 목록을 다시
// 조회하지 않는다).
export function countHolidayGroupSizes<T extends { holidayGroup: string }>(
  holidays: readonly T[]
): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const holiday of holidays) {
    sizes.set(holiday.holidayGroup, (sizes.get(holiday.holidayGroup) ?? 0) + 1);
  }
  return sizes;
}

export function isBabaPremiumHoliday(
  holiday: HolidayPolicyInput,
  groupSize: number
): boolean {
  if (usesExplicitHolidaySelection(holiday.holidayDate)) {
    return holiday.calendarConfirmed === true && holiday.internalPayMultiplier === 2;
  }
  if (groupSize === 1) return true;
  if (groupSize >= 2 && holiday.internalPayMultiplier === 2) return true;
  return false;
}

// 적용되지 않으면 null — "몇 배인지 모른다"가 아니라 "적용 자체가 안 됐다"는
// 뜻이다(기본값 1.0을 반환하지 않는다 — 이 필드는 언제나 "적용 여부 + 배율"을
// 함께 표현한다).
export function getEffectiveHolidayMultiplier(
  holiday: HolidayPolicyInput,
  groupSize: number
): number | null {
  return isBabaPremiumHoliday(holiday, groupSize) ? 2 : null;
}
