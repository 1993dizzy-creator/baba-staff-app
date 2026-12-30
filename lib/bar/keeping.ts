export const KEEPING_EXPIRY_WARNING_DAYS = 14;
export const KEEPING_MIN_EXPIRY_DATE = "0001-01-01";
export const KEEPING_MAX_EXPIRY_DATE = "9999-12-31";
export const KEEPING_LIST_LIMIT = 20;
export const KEEPING_LIST_MAX_LIMIT = 50;
export const KEEPING_DETAIL_IMAGE_MAX_BYTES = 900 * 1024;
export const KEEPING_THUMBNAIL_MAX_BYTES = 100 * 1024;

export const KEEPING_CLOSE_REASONS = ["finished", "returned", "discarded", "expired", "other"] as const;
export const KEEPING_SORTS = ["recent_activity", "old_activity", "recent_created", "customer_name", "zone", "expiry_soon"] as const;
export type KeepingCloseReason = typeof KEEPING_CLOSE_REASONS[number];
export type KeepingSort = typeof KEEPING_SORTS[number];
export type KeepingStatus = "active" | "closed";

export const isKeepingCloseReason = (value: unknown): value is KeepingCloseReason =>
  typeof value === "string" && (KEEPING_CLOSE_REASONS as readonly string[]).includes(value);
export const isKeepingSort = (value: unknown): value is KeepingSort =>
  typeof value === "string" && (KEEPING_SORTS as readonly string[]).includes(value);

export function maskCustomerIdentifier(value: string | null) {
  if (!value) return null;
  const trimmed = value.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length >= 7) return `···· ${digits.slice(-4)}`;
  return trimmed.length > 16 ? `${trimmed.slice(0, 16)}…` : trimmed;
}

export function keepingExpiryState(expiresAt: string | null, today = vietnamToday()) {
  const remainingDays = keepingRemainingDays(expiresAt, today);
  return {
    remainingDays,
    isExpired: remainingDays !== null && remainingDays < 0,
    isExpirySoon: remainingDays !== null && remainingDays >= 0 && remainingDays <= KEEPING_EXPIRY_WARNING_DAYS,
  };
}

const vietnamCalendar = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
});

export function vietnamToday(now = new Date()) {
  const parts = vietnamCalendar.formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function keepingExpiryWindow(today = vietnamToday()) {
  const end = new Date(`${today}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + KEEPING_EXPIRY_WARNING_DAYS);
  return { today, through: end.toISOString().slice(0, 10) };
}

/** The range of the BAR expiry work, as in the DB (keeping_expiry_due): expired, within 14 days, or no usable date. */
export function keepingExpiryDue(expiresAt: string | null | undefined, today = vietnamToday()) {
  return !expiresAt || expiresAt <= keepingExpiryWindow(today).through || expiresAt > KEEPING_MAX_EXPIRY_DATE;
}

/** The DB stores the expiry as three months (at least 89 days) after this date: false only when it cannot be due yet. */
export function keepingStoredDateMayBeDue(storedAt: string | null | undefined, today = vietnamToday()) {
  const days = keepingRemainingDays(storedAt ?? null, today);
  return days === null || days + 89 <= KEEPING_EXPIRY_WARNING_DAYS;
}

function calendarTime(value: string | null) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < KEEPING_MIN_EXPIRY_DATE) return NaN;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(`${value}T`) ? time : NaN;
}

export function keepingRemainingDays(expiresAt: string | null, today = vietnamToday()) {
  const days = (calendarTime(expiresAt) - calendarTime(today)) / 86_400_000;
  return Number.isFinite(days) ? days : null;
}

const EXPIRY_WORDS = {
  ko: { check: "만료일 확인 필요", expired: "만료", today: "오늘 만료", left: (days: number) => `${days}일 남음` },
  vi: { check: "Cần kiểm tra hạn", expired: "Đã hết hạn", today: "Hết hạn hôm nay", left: (days: number) => `còn ${days} ngày` },
} as const;
/** One line of a phone, under a title that says "expired" or "due soon" already. */
const EXPIRY_SHORT_VI = { ...EXPIRY_WORDS.vi, expired: "Hết hạn", today: "Hôm nay" } as const;

/** "date · state" of today, the same on the BAR banner and the notification card. state: false = the date alone. */
export function keepingExpiryLabel(expiresAt: string | null | undefined, lang: "ko" | "vi", { state = true, short = false, today = vietnamToday() } = {}) {
  const words = short && lang === "vi" ? EXPIRY_SHORT_VI : EXPIRY_WORDS[lang];
  const days = expiresAt && expiresAt <= KEEPING_MAX_EXPIRY_DATE ? keepingRemainingDays(expiresAt, today) : null;
  if (!expiresAt || days === null) return words.check;
  const date = lang === "vi" ? expiresAt.slice(short ? 2 : 0).split("-").reverse().join("/") : expiresAt.slice(2);
  return state ? `${date} · ${days < 0 ? words.expired : days === 0 ? words.today : words.left(days)}` : date;
}

export function safeKeepingReturnPath(value: string | null | undefined) {
  if (!value || !/^\/bar\/keeping(?:\?[^#]*)?$/.test(value)) return "/bar/keeping";
  try {
    const url = new URL(value, "https://baba.local");
    return url.origin === "https://baba.local" && url.pathname === "/bar/keeping" ? `${url.pathname}${url.search}` : "/bar/keeping";
  } catch { return "/bar/keeping"; }
}
