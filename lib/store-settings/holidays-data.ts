import { getVietnamHolidayChoices } from "./vietnam-holiday-calendar.ts";
import type { NationalDayOption, TetOption } from "./vietnam-holiday-calendar.ts";

// 공휴일 그룹(holiday_group)의 UI 표시용 짧은 이름 표.
//
// store_holidays.name_ko/name_vi는 날짜 하나하나의 공식 명칭("음력설 연휴",
// "베트남 국경일")이라 그룹 헤더("음력설 · 5일")로 쓰기엔 너무 길거나 날짜마다
// 달라질 수 있다. 이 표는 그 그룹 헤더 전용 짧은 라벨만 담는다 — holiday_group은
// DB에서 CHECK로 닫아두지 않은 열린 값이므로(향후 정부 발표로 새 그룹이 늘어날 수
// 있음), 여기 없는 그룹은 호출자가 그룹의 첫 번째 날짜 이름으로 대체 표시한다.
export const HOLIDAY_GROUP_LABELS: Record<string, { ko: string; vi: string }> = {
  TET: { ko: "음력설", vi: "Tết Nguyên Đán" },
  NATIONAL_DAY: { ko: "국경일", vi: "Quốc khánh" },
};

export function getHolidayGroupLabel(
  holidayGroup: string,
  lang: "ko" | "vi",
  fallback: string
): string {
  return HOLIDAY_GROUP_LABELS[holidayGroup]?.[lang] ?? fallback;
}

// Shared by the preview and the server's calendar manifest.
export type FixedHolidayDefinition = {
  code: string;
  nameKo: string;
  nameVi: string;
  // target year 기준 "MM-DD" — 매년 같은 날짜인 고정 공휴일만 여기 있다.
  monthDay: string;
  effectiveFrom?: string;
};

export const FIXED_HOLIDAY_DEFINITIONS: FixedHolidayDefinition[] = [
  { code: "NEW_YEAR", nameKo: "신정", nameVi: "Tết Dương lịch", monthDay: "01-01" },
  {
    code: "REUNIFICATION_DAY",
    nameKo: "통일기념일",
    nameVi: "Ngày Giải phóng miền Nam, thống nhất đất nước",
    monthDay: "04-30",
  },
  { code: "LABOR_DAY", nameKo: "노동절", nameVi: "Ngày Quốc tế Lao động", monthDay: "05-01" },
  { code: "NATIONAL_DAY", nameKo: "베트남 국경일", nameVi: "Quốc khánh Việt Nam", monthDay: "09-02" },
  { code: "NATIONAL_REMEMBRANCE", nameKo: "국가공헌 추모의 날", nameVi: "Ngày Tổ quốc tri ân, Ngày Thương binh, liệt sĩ", monthDay: "07-27", effectiveFrom: "2027-03-01" },
  { code: "VIETNAM_CULTURE_DAY", nameKo: "베트남 문화의 날", nameVi: "Ngày Văn hóa Việt Nam", monthDay: "11-24", effectiveFrom: "2026-07-01" },
];

// 매년 날짜가 바뀌는(관리자가 입력하는) 공휴일의 이름만 — 날짜는 UI에서 입력받는다.
export const HUNG_KINGS_HOLIDAY_NAME = { ko: "흥왕기념일", vi: "Giỗ Tổ Hùng Vương" } as const;
export const TET_HOLIDAY_NAME = { ko: "음력설 연휴", vi: "Nghỉ Tết Nguyên Đán" } as const;
export const NATIONAL_DAY_ADJACENT_HOLIDAY_NAME = {
  ko: "국경일 추가 휴일",
  vi: "Nghỉ lễ Quốc khánh",
} as const;

export const FIRST_EXPLICIT_HOLIDAY_YEAR = 2027;

export function buildHolidayManifest(year: number, tetOption?: TetOption, nationalDayOption?: NationalDayOption) {
  const choices = getVietnamHolidayChoices(year);
  const rows = FIXED_HOLIDAY_DEFINITIONS.flatMap(({ code, nameKo, nameVi, monthDay, effectiveFrom }) => {
    const date = `${year}-${monthDay}`;
    // Historical generation keeps the legacy manifest while retroactive edits are held.
    return effectiveFrom && (year < FIRST_EXPLICIT_HOLIDAY_YEAR || date < effectiveFrom)
      ? [] : [{ date, code, nameKo, nameVi, employerSelected: false }];
  });
  rows.push({ date: choices.hungKingsDate, code: "HUNG_KINGS",
    nameKo: HUNG_KINGS_HOLIDAY_NAME.ko, nameVi: HUNG_KINGS_HOLIDAY_NAME.vi, employerSelected: false });
  for (const date of choices.tetOptions.find(option => option.id === tetOption)?.dates ?? []) {
    rows.push({ date, code: "TET", nameKo: TET_HOLIDAY_NAME.ko, nameVi: TET_HOLIDAY_NAME.vi, employerSelected: false });
  }
  for (const date of choices.nationalDayOptions.find(option => option.id === nationalDayOption)?.dates ?? []) {
    if (date === choices.fixedDates.nationalDay) continue;
    rows.push({ date, code: "NATIONAL_DAY", nameKo: NATIONAL_DAY_ADJACENT_HOLIDAY_NAME.ko,
      nameVi: NATIONAL_DAY_ADJACENT_HOLIDAY_NAME.vi, employerSelected: true });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

export type HolidayManifestRow = ReturnType<typeof buildHolidayManifest>[number];
export type BabaHolidaySelection = { rows: HolidayManifestRow[]; premiumDates: string[] };

export function holidayPreparationStatus(
  calendar: { countryCode: string; babaSelection?: BabaHolidaySelection | null } | null,
  holidayCount: number
) {
  if (!calendar) return holidayCount === 0 ? "missing" : "incomplete";
  if (calendar.countryCode !== "VN") return "incomplete";
  const selection = calendar.babaSelection;
  if (selection != null) {
    return Array.isArray(selection.rows) && Array.isArray(selection.premiumDates) ? "prepared" : "incomplete";
  }
  return holidayCount > 0 ? "prepared" : "incomplete";
}

export function buildBabaHolidaySelection(year: number, tetDates: readonly string[], nationalDates: readonly string[]) {
  const choices = getVietnamHolidayChoices(year);
  const fixed = buildHolidayManifest(year).filter(row => row.code !== "NATIONAL_DAY");
  const candidates = new Map(choices.tetOptions.flatMap(tet => choices.nationalDayOptions.flatMap(national =>
    buildHolidayManifest(year, tet.id, national.id).map(row => [row.date + row.code, row] as const))));
  const variable = [
    ...tetDates.map(date => candidates.get(date + "TET")),
    ...nationalDates.map(date => candidates.get(date + "NATIONAL_DAY")),
  ];
  if (variable.some(row => !row)) return null;
  const rows = [...fixed, ...variable.flatMap(row => row ? [row] : [])].sort((a, b) => a.date.localeCompare(b.date));
  return new Set(rows.map(row => row.date)).size === rows.length ? rows : null;
}

export function parseBabaHolidaySelection(year: number, input: Record<string, unknown>) {
  const { tetDates, nationalDates, premiumDates = [] } = input;
  const validDates = (value: unknown): value is string[] =>
    Array.isArray(value) && value.length <= 366 && value.every(date => typeof date === "string") &&
    new Set(value).size === value.length;
  if (!validDates(tetDates) || !validDates(nationalDates) || !validDates(premiumDates)) return null;
  const rows = buildBabaHolidaySelection(year, tetDates, nationalDates);
  if (!rows || premiumDates.some(date => !rows.some(row => row.date === date))) return null;
  return { rows, premiumDates };
}
