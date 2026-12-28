// 급여 검토 배너의 사유별 한 줄 표시. 새 판정을 만들지 않고 이미 계산된 검토 기록(reviews)의 날짜를 사유별로 센다.
// 날짜를 확인할 수 없으면 일수를 만들어 내거나 0으로 쓰지 않고 사유만 표시한다.
import { getStaffDetailUrl } from "../attendance/staff-navigation.ts";
import { employeePayrollSettingsHref } from "./employee-settings-href.ts";
import { payrollReviewCategoryForCode, payrollReviewCategoryHref } from "./review-reasons.ts";
import { reviewLabel, type PayrollUiLang } from "./ui-labels.ts";

/** 검토 코드별 영업일(중복 없음). null: 날짜 없는 기록이 섞여 일수를 확정할 수 없다. */
export type PayrollReviewDates = Record<string, string[] | null>;

export function payrollReviewDates(reviews: readonly { warningCode: string; businessDate: string | null }[]): PayrollReviewDates {
  const byCode = new Map<string, Set<string> | null>();
  for (const { warningCode, businessDate } of reviews) {
    const dates = byCode.get(warningCode);
    if (dates === null) continue;
    byCode.set(warningCode, businessDate ? (dates ?? new Set<string>()).add(businessDate) : null);
  }
  return Object.fromEntries([...byCode].map(([code, dates]) => [code, dates && [...dates].sort()]));
}

type LineKind = "contract" | "schedule" | "level" | "missingIn" | "missingOut" | "workTime" | "late" | "earlyLeave" | "leave" | "attendance" | "extraWork";
const ORDER: readonly LineKind[] = ["contract", "schedule", "level", "missingIn", "missingOut", "workTime", "late", "earlyLeave", "leave", "attendance", "extraWork"];

const CODE_KIND: Record<string, LineKind> = {
  SCHEDULE_HISTORY_UNAVAILABLE: "schedule",
  MISSING_CHECK_IN: "missingIn",
  MISSING_CHECK_OUT: "missingOut",
  INVALID_TIME_RANGE: "workTime",
  STORED_STATUS_POLICY_MISMATCH: "workTime",
  STORED_LATE_MINUTES_MISMATCH: "workTime",
  STORED_EARLY_LEAVE_MINUTES_MISMATCH: "workTime",
  STORED_WORK_MINUTES_MISMATCH: "workTime",
  LATE_POLICY_REVIEW: "late",
  EARLY_LEAVE_POLICY_REVIEW: "earlyLeave",
  EARLY_LEAVE_REVIEW_REQUIRED: "earlyLeave",
  PENDING_LEAVE_APPROVAL: "leave",
  LEAVE_PAYROLL_TREATMENT_UNSPECIFIED: "leave",
};

const TEXT: Record<LineKind, { ko: string; vi: string; unit?: "day" | "item" }> = {
  contract: { ko: "급여계약 확인 필요", vi: "Cần kiểm tra hợp đồng lương" },
  schedule: { ko: "근무 일정 확인", vi: "Kiểm tra lịch làm việc", unit: "day" },
  level: { ko: "레벨 기준일 확인 필요", vi: "Cần kiểm tra ngày cơ sở cấp" },
  missingIn: { ko: "출근기록 없음", vi: "Không có giờ vào", unit: "day" },
  missingOut: { ko: "퇴근기록 누락", vi: "Thiếu giờ ra", unit: "day" },
  workTime: { ko: "근무시간 확인", vi: "Kiểm tra giờ làm", unit: "day" },
  late: { ko: "지각 처리 확인", vi: "Kiểm tra đi muộn", unit: "day" },
  earlyLeave: { ko: "조퇴 확인", vi: "Kiểm tra về sớm", unit: "day" },
  leave: { ko: "휴무 확인", vi: "Kiểm tra ngày nghỉ", unit: "item" },
  attendance: { ko: "근태 확인", vi: "Kiểm tra chấm công", unit: "day" },
  extraWork: { ko: "추가근무 검토", vi: "Duyệt làm thêm giờ", unit: "item" },
};
const UNIT = { ko: { day: "일", item: "건" }, vi: { day: " ngày", item: " mục" } } as const;
const SHOWN_DATES = 3;

/** href: 해당 화면으로 이동. extraWork·card는 화면 안에서 연다(검토 창·급여 카드). */
export type PayrollReviewLine = { key: string; label: string; href: string | null; target: "link" | "extraWork" | "card" };

const kindOf = (code: string): LineKind | null => {
  if (CODE_KIND[code]) return CODE_KIND[code];
  const category = payrollReviewCategoryForCode(code);
  return category === "contract" || category === "level" || category === "attendance" || category === "extraWork" ? category : null;
};

export function payrollReviewLines({ userId, month, codes, dates, extraWorkCount, extraWorkStale = 0, lang }: {
  userId: number; month: string; codes: Iterable<string>; dates: ReadonlyMap<string, readonly string[] | null>;
  /** 검토 창에서 결정할 추가근무 건수. 0이면 창을 열 자료가 없어 급여 카드로 보낸다. */
  extraWorkCount: number; /** 그중 값이 바뀌어 다시 결정할 건수. */ extraWorkStale?: number; lang: PayrollUiLang;
}): PayrollReviewLine[] {
  const known = (code: string) => {
    const value = dates.get(code);
    return Array.isArray(value) && value.length > 0 && value.every(date => /^\d{4}-\d{2}-\d{2}$/.test(date) && date.startsWith(`${month}-`)) ? value : null;
  };
  const kinds = new Map<LineKind, string[]>();
  const single: string[] = [];
  for (const code of new Set(codes)) {
    const kind = kindOf(code);
    if (kind) kinds.set(kind, [...(kinds.get(kind) ?? []), code]);
    else single.push(code);
  }
  // 출퇴근 기록이 빠진 날은 저장값도 재계산과 다르게 나온다. 원인 한 가지로만 표시한다.
  const explained = new Set(["MISSING_CHECK_IN", "MISSING_CHECK_OUT"].flatMap(code => known(code) ?? []));
  const lines: PayrollReviewLine[] = [];
  for (const kind of ORDER) {
    const kindCodes = kinds.get(kind);
    if (!kindCodes) continue;
    const text = TEXT[kind];
    const unit = text.unit && UNIT[lang][text.unit];
    if (kind === "extraWork") {
      lines.push({ key: kind, label: extraWorkCount > 0 ? `${text[lang]} ${extraWorkCount}${unit}${extraWorkStale > 0 ? ` (${lang === "vi" ? "cần duyệt lại" : "재검토"} ${extraWorkStale})` : ""}` : text[lang], href: null, target: extraWorkCount > 0 ? "extraWork" : "card" });
      continue;
    }
    const perCode = kindCodes.map(code => known(code)?.filter(date => !code.startsWith("STORED_") || !explained.has(date)) ?? null);
    if (perCode.every(value => value?.length === 0)) continue;
    const days = perCode.includes(null) ? null : [...new Set(perCode.flatMap(value => value ?? []))].sort();
    const shown = days && days.length <= SHOWN_DATES
      ? days.map(date => { const [, m, d] = date.split("-"); return lang === "vi" ? `${d}/${m}` : `${Number(m)}/${Number(d)}`; }).join(", ") : "";
    const label = !unit || !days ? text[lang] : `${text[lang]} ${days.length}${unit}${shown ? ` · ${shown}` : ""}`;
    const href = kind === "contract" || kind === "schedule" ? employeePayrollSettingsHref(userId, "contract")
      : kind === "level" ? payrollReviewCategoryHref("level", userId, month) : getStaffDetailUrl(userId, month, days?.[0]);
    lines.push({ key: kind, label, href, target: "link" });
  }
  for (const code of single) {
    const href = payrollReviewCategoryHref(payrollReviewCategoryForCode(code), userId, month);
    lines.push({ key: code, label: reviewLabel(lang, code), href, target: href ? "link" : "card" });
  }
  return lines;
}
