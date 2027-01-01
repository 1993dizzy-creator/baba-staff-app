// Common notification contracts (01-A in-app center; 01-B Web Push reuses ids, recipients,
// type codes, dedupe keys and the internal href contract).

import type { CandidateState } from "../partners/candidate-recommendation";
import type { PartnerType } from "../partners/policy";

export const NOTIFICATION_SEVERITIES = ["urgent", "warning", "normal"] as const;
export type NotificationSeverity = (typeof NOTIFICATION_SEVERITIES)[number];

export const NOTIFICATION_FILTERS = ["all", "unread", "open", "resolved"] as const;
export type NotificationFilter = (typeof NOTIFICATION_FILTERS)[number];

export const NOTIFICATION_DOMAINS = [
  "attendance", "inventory", "sales", "pos", "tables", "reservations", "payroll", "ledger", "system", "partner", "bar",
] as const;
export type NotificationDomain = (typeof NOTIFICATION_DOMAINS)[number];
export const SUPPLIER_ALIAS_NOTIFICATION_TYPE = "partner.supplier_registration_pending";
export const SUPPLIER_PAYMENT_NOTIFICATION_TYPE = "partner.supplier_payment_unconfirmed";
/** 10E (20261224065000): extra work of one attendance record waiting for an approval or a refusal. */
export const EXTRA_WORK_NOTIFICATION_TYPE = "payroll.extra_work_review";
/** 20261228134928: an active keeping that expired, expires within 14 days or has no usable date; a year without saved BABA holidays. */
export const KEEPING_NOTIFICATION_TYPE = "bar.keeping_expiry";
export const HOLIDAY_NOTIFICATION_TYPE = "system.holiday_unprepared";
export const DAILY_RESERVATION_NOTIFICATION_TYPE = "reservations.due_today";
export const RESERVATION_WORK_TYPES = [
  "reservations.zalo_registered", DAILY_RESERVATION_NOTIFICATION_TYPE, "reservations.inbox_review",
] as const;
export const isReservationNotification = (code: string) => (RESERVATION_WORK_TYPES as readonly string[]).includes(code);
/**
 * 09-EXPANSION-REFINE: a retired type is never configured, created or pushed. Its past notifications and
 * audit stay readable (labels are kept). The DB enforces the same (types.retired_at, 20261222083500 and
 * 20261223110500); this list keeps it out of the screens and paths while a migration is not applied.
 */
export const RETIRED_NOTIFICATION_TYPES = ["sales.pos_unpaid_long", "ledger.inventory_purchase_pending"] as const;
export const isRetiredNotification = (typeCode: string) => (RETIRED_NOTIFICATION_TYPES as readonly string[]).includes(typeCode);
/**
 * 09-EXPANSION work types synchronized by notification_work_sync_v1 (20261221150929, 20261222083500). The DB decides
 * occurrence and resolution from the existing business rules; the app only triggers bounded sweeps.
 */
export const WORK_NOTIFICATION_TYPES = [
  "attendance.early_leave_review", "attendance.missing_checkout",
  "ledger.inventory_purchase_review", "inventory.low_stock", SUPPLIER_PAYMENT_NOTIFICATION_TYPE,
  EXTRA_WORK_NOTIFICATION_TYPE, KEEPING_NOTIFICATION_TYPE, HOLIDAY_NOTIFICATION_TYPE,
  ...RESERVATION_WORK_TYPES,
] as const;
export const isWorkNotification = (typeCode: string) => (WORK_NOTIFICATION_TYPES as readonly string[]).includes(typeCode);
export const isSalesWorkNotification = (typeCode: string) =>
  typeCode === "sales.payment_mismatch" || typeCode === "sales.business_day_close_blocked";

/**
 * 10E-UI: the only types an owner/master may confirm by hand (the DB enforces the same list). Confirming records who
 * saw it; the ledger difference or the held deduction stays exactly as it is.
 */
export const MANUAL_CHECK_TYPES = ["ledger.inventory_purchase_review", "inventory.pos_deduction_pending"] as const;
/** Read and confirmed in the detail window of the center. */
export const isCheckWindowType = (typeCode: string) => (MANUAL_CHECK_TYPES as readonly string[]).includes(typeCode);
/** KEEPING-01: a keeping is confirmed on its card and on the BAR banner, also by the leader of BAR. */
export const isManualCheckType = (typeCode: string) => isCheckWindowType(typeCode) || typeCode === KEEPING_NOTIFICATION_TYPE;

export const NOTIFICATION_PAGE_SIZE = 30;
export const NOTIFICATION_UNREAD_CAP = 100;

export type NotificationItem = {
  id: number;
  typeCode: string;
  domain: NotificationDomain | string;
  severity: NotificationSeverity;
  titleKo: string;
  titleVi: string;
  bodyKo: string | null;
  bodyVi: string | null;
  subjectType: string | null;
  subjectId: string | null;
  href: string | null;
  status: "open" | "resolved";
  firstObservedAt: string;
  lastObservedAt: string;
  resolvedAt: string | null;
  readAt: string | null;
  /** 10E-UI facts taken when the event was written; null = not known, absent = the DB does not provide them yet. */
  detail?: NotificationDetail | null;
  /** Confirmed by an administrator (status is then "resolved" for the screen, resolvedAt stays null). */
  check?: { at: string; by: string } | null;
  /** Present only when this user may confirm the event as it is shown. */
  checkVersion?: string | null;
  /** KEEPING-01: the customer of an unfinished keeping notification, read for this screen only and never stored or pushed. */
  customerName?: string;
  /** UI-QA: what the source of an unresolved event says now, read for this screen only; null = could not be read. */
  current?: NotificationCurrent | null;
  /** UI-QA-FIX-03: when the POS receipt of a shortage was paid, read for this screen only; null = could not be confirmed. */
  paidAt?: string | null;
};

export type NotificationCurrent =
  /** Minutes judged as early leave (after the grace time). */
  | { kind: "early_leave"; minutes: number }
  /** The unpaid purchases of this supplier that the notification is about (24 hours after receipt), never all its unpaid ones. */
  | { kind: "supplier_payment"; count: number; amount: number; /** The received item, only when it is the one purchase. */ item?: { ko: string; vi: string } }
  /** FINAL-QA-FIX-01: what a supplier waiting for registration most likely is, and whether it is still one. */
  | { kind: "supplier_candidate"; state: CandidateState; partnerType?: PartnerType; subtype?: { ko: string; vi: string } }
  | { kind: "low_stock"; quantity: number; threshold: number; unit: string };

/** required / stock: what the receipt needed and what was there; absent = only in the text. */
export type PosShortageItem = { name: string; unit: string | null; shortage: number; required?: number; stock?: number };

/** What the checking run said about one difference; none of it is derived on the screen. */
export type LedgerReviewProcessing = { status: string; reason: string; note?: string; at?: string; attempts?: { at: string; result: string; requestId?: string; ref?: string }[] };
export type LedgerReviewInfo = {
  /** basis: "app" = the ledger has this very party; otherwise it is what the check reported. */
  description?: string; party?: { kind: string; id: string | number; name: string; basis?: string }; source?: string; evidence?: string[];
  /** The latest state of the automatic posting, and an earlier different one. */
  processing?: LedgerReviewProcessing; previous?: LedgerReviewProcessing;
};
/** All ledger reviews of one audited day this user may see, as the DB counts them. changedAt: the last time one of them moved. */
export type LedgerDaySummary = { date: string; open: number; total: number; severity: NotificationItem["severity"] | null; latestAt: string | null; changedAt: string | null };
/** One account as that run compared it, up to the end of `through`. reason: the split could not be proven. */
export type LedgerReviewBalance = { account: string; sheet: number; app: number; explained?: number; residual?: number; reason?: string; through: string; at: string };

export type NotificationDetail =
  | {
    source: "sheet"; kind: "transaction" | "account" | "check"; area: string | null; date: string; party: string | null;
    /** Fund account codes ("a>b" for a transfer); null = not known. */
    account: { sheet: string | null; app: string | null } | null;
    accountNames: Record<string, string> | null;
    /** A transaction: both sides of every compared value that differs, and its amounts. */
    facts?: { kind?: string; differences?: Record<string, { sheet?: unknown; app?: unknown }>; amount?: { sheet: number | null; app: number | null } | null; residual?: number | null };
    /** UI-REFINE-01-A (20270101162014), each absent when the run did not state it or the event is older. */
    info?: LedgerReviewInfo; balances?: LedgerReviewBalance[]; attempt?: { at?: string; requestId?: string; ref?: string };
    /** The related ledger entries as they were then (up to 10 of entryCount). */
    entries?: { id: number; date?: string; ko?: string; vi?: string; party?: string; amount?: number }[]; entryCount?: number;
  }
  /** itemCount: all short items, also those not listed. */
  | { source: "pos"; table: string | null; itemCount: number | null; items: PosShortageItem[] | null;
    /** The figures the event began with; null = not known, absent = the DB does not provide them. */
    first?: { at: string; itemCount: number | null; items: PosShortageItem[]; } | null }
  /** expiresAt: the date the text is about; null = no usable date. */
  | { source: "keeping"; keepingId: number; expiresAt: string | null }
  /** Nothing could be read when the event was written. */
  | { source?: undefined };

export type NotificationTypePolicy = {
  code: string;
  domain: string;
  accessRoles: string[];
  defaultSeverity: NotificationSeverity;
  enabled: boolean;
  inAppEnabled: boolean;
  /** 01-B device push channel; absent while the push migration is not applied. */
  pushEnabled?: boolean;
  rules: { groups: Array<{ roles: string[]; parts: string[] }>; userIds: number[] };
  revision: number;
  updatedAt: string;
  updatedByName: string | null;
  matchedUserIds: number[];
};

/**
 * 04A fixed business areas (Notion function areas; NOT the technical types.domain). "ALL" is the
 * store-wide business push switch. The DB (push_scopes / type_push_areas) is the source of truth for
 * enforcement; NOTIFICATION_TYPE_AREAS mirrors the migration seed only to group the settings screen
 * while the 04A DB is not applied.
 */
export const NOTIFICATION_PUSH_AREAS = [
  "SALES", "LEDGER", "INV", "PARTNER", "PAYROLL", "ATT", "STAFF", "BAR", "STORE", "AUTH",
] as const;
export type NotificationPushArea = (typeof NOTIFICATION_PUSH_AREAS)[number];
export type NotificationPushScopeCode = "ALL" | NotificationPushArea;
export const isNotificationPushScopeCode = (value: unknown): value is NotificationPushScopeCode =>
  value === "ALL" || NOTIFICATION_PUSH_AREAS.includes(value as NotificationPushArea);
export const NOTIFICATION_TYPE_AREAS: Record<string, NotificationPushArea> = {
  "attendance.leave_request_pending": "ATT",
  "inventory.pos_deduction_pending": "INV",
  "sales.payment_mismatch": "SALES",
  "sales.business_day_close_blocked": "SALES",
  "ledger.inventory_projection_failed": "LEDGER",
  "ledger.reserve_allocation_pending": "LEDGER",
  [SUPPLIER_ALIAS_NOTIFICATION_TYPE]: "PARTNER",
  // 09-EXPANSION (20261221150929).
  "attendance.early_leave_review": "ATT",
  "attendance.missing_checkout": "ATT",
  "ledger.inventory_purchase_review": "LEDGER",
  "inventory.low_stock": "INV",
  [SUPPLIER_PAYMENT_NOTIFICATION_TYPE]: "PARTNER",
  [EXTRA_WORK_NOTIFICATION_TYPE]: "PAYROLL",
  [KEEPING_NOTIFICATION_TYPE]: "BAR",
  [HOLIDAY_NOTIFICATION_TYPE]: "STORE",
  "reservations.zalo_registered": "SALES",
  "reservations.due_today": "SALES",
  "reservations.inbox_review": "SALES",
};

/** The work filter of the notification center: the areas above, with sales and reservations as one and the settings together. */
export const NOTIFICATION_WORK_FILTERS = ["all", "attendance", "payroll", "inventory", "partner", "ledger", "bar", "store", "settings"] as const;
export type NotificationWorkFilter = (typeof NOTIFICATION_WORK_FILTERS)[number];
const AREA_WORK: Record<NotificationPushArea, Exclude<NotificationWorkFilter, "all">> = {
  ATT: "attendance", PAYROLL: "payroll", INV: "inventory", PARTNER: "partner", LEDGER: "ledger", BAR: "bar", SALES: "store",
  STORE: "settings", STAFF: "settings", AUTH: "settings",
};
const DOMAIN_WORK: Record<NotificationDomain, Exclude<NotificationWorkFilter, "all">> = {
  attendance: "attendance", payroll: "payroll", inventory: "inventory", partner: "partner", ledger: "ledger", bar: "bar",
  sales: "store", pos: "store", tables: "store", reservations: "store", system: "settings",
};
/** Every notification has exactly one work: a type without an area goes by its domain, anything else to the settings. */
export function notificationWork(item: Pick<NotificationItem, "typeCode" | "domain">): Exclude<NotificationWorkFilter, "all"> {
  const area = Object.hasOwn(NOTIFICATION_TYPE_AREAS, item.typeCode) ? NOTIFICATION_TYPE_AREAS[item.typeCode] : null;
  if (area) return AREA_WORK[area];
  return Object.hasOwn(DOMAIN_WORK, item.domain) ? DOMAIN_WORK[item.domain as NotificationDomain] : "settings";
}

/** The ledger party of a supplier payment notification. */
export function supplierPaymentParty(item: Pick<NotificationItem, "typeCode" | "subjectType" | "subjectId">): number | null {
  if (item.typeCode !== SUPPLIER_PAYMENT_NOTIFICATION_TYPE || item.subjectType !== "ledger_party" || !/^[1-9]\d{0,14}$/.test(item.subjectId ?? "")) return null;
  return Number(item.subjectId);
}
/** The unregistered supplier name of a registration notification. */
export function supplierCandidateId(item: Pick<NotificationItem, "typeCode" | "subjectType" | "subjectId">): number | null {
  return item.typeCode === SUPPLIER_ALIAS_NOTIFICATION_TYPE && item.subjectType === "supplier_alias" && /^[1-9]\d{0,14}$/.test(item.subjectId ?? "") ? Number(item.subjectId) : null;
}
/** Where a notification leads. A supplier payment opens that supplier on the ledger page; its stored address stays the old list. */
export const notificationHref = (item: Pick<NotificationItem, "typeCode" | "subjectType" | "subjectId" | "href">): string | null => {
  const party = supplierPaymentParty(item);
  return party === null ? item.href : `/admin/ledger/entries?payableParty=${party}`;
};

export type NotificationPushScope = {
  code: NotificationPushScopeCode;
  pushEnabled: boolean;
  revision: number;
  updatedAt: string;
  updatedByName: string | null;
};
export type NotificationPushScopeAudit = {
  id: number;
  scopeCode: NotificationPushScopeCode;
  revision: number;
  pushEnabled: boolean;
  changedAt: string;
  actorName: string | null;
};
/** Settings payload for the upper push switches; available=false while the 04A DB is not applied. */
export type NotificationPushScopes =
  | { available: true; scopes: NotificationPushScope[]; typeAreas: Array<{ typeCode: string; areaCode: NotificationPushArea | null }>; audit: NotificationPushScopeAudit[] }
  | { available: false; reason: "not_installed" | "failed" };

/**
 * The two supplier types got their push channel with 20261222083500, which maps them to the PARTNER area.
 * Without that mapping (migration not applied, or the areas could not be read) their push can be neither
 * saved nor sent, so it must not be offered.
 */
export function isPushChannelReady(typeCode: string, scopes: NotificationPushScopes) {
  if (typeCode !== SUPPLIER_ALIAS_NOTIFICATION_TYPE && typeCode !== SUPPLIER_PAYMENT_NOTIFICATION_TYPE) return true;
  return scopes.available && scopes.typeAreas.some((entry) => entry.typeCode === typeCode && entry.areaCode !== null);
}

/**
 * Turning the supplier payment type ON needs the 24-hour supplier rule of 20261222083500; an older DB would
 * notify per purchase at once. The PARTNER mapping of that migration is the proof; unread counts as missing.
 */
export function isNotificationActivationReady(typeCode: string, scopes: NotificationPushScopes) {
  return typeCode !== SUPPLIER_PAYMENT_NOTIFICATION_TYPE || isPushChannelReady(typeCode, scopes);
}

/** Count saved type settings independently of the upper switches so either switch can be restored first. */
export function configuredPushCounts(
  types: NotificationTypePolicy[], typeAreas: Extract<NotificationPushScopes, { available: true }>["typeAreas"],
) {
  const counts = new Map<NotificationPushScopeCode, number>();
  const areas = new Map(typeAreas.map(({ typeCode, areaCode }) => [typeCode, areaCode]));
  for (const type of types) {
    const area = areas.get(type.code);
    if (!area || !type.enabled || type.pushEnabled !== true || isRetiredNotification(type.code)) continue;
    counts.set(area, (counts.get(area) ?? 0) + 1);
    counts.set("ALL", (counts.get("ALL") ?? 0) + 1);
  }
  return counts;
}

export type NotificationStaff = {
  id: number;
  name: string;
  role: string | null;
  part: string | null;
};

export type NotificationPolicyAudit = {
  id: number;
  typeCode: string;
  revision: number;
  changedAt: string;
  actorName: string | null;
};

const TYPE_CODE = /^[a-z][a-z0-9_]{0,39}(\.[a-z][a-z0-9_]{0,59})+$/;
const DEDUPE_KEY = /^[A-Za-z0-9:_./-]{1,200}$/;
const HREF = /^\/[A-Za-z0-9/_.~%=&?#-]*$/;

export const isNotificationTypeCode = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 100 && TYPE_CODE.test(value);
export const isNotificationDedupeKey = (value: unknown): value is string =>
  typeof value === "string" && DEDUPE_KEY.test(value);
export const isNotificationFilter = (value: unknown): value is NotificationFilter =>
  NOTIFICATION_FILTERS.includes(value as NotificationFilter);
/** FIX-01: the notifications of one audited day (GET /api/notifications?filter=ledger_day:YYYY-MM-DD). */
export const ledgerDayFilter = (date: string) => `ledger_day:${date}`;
export const isLedgerDayFilter = (value: string) => {
  const date = /^ledger_day:(\d{4}-\d{2}-\d{2})$/.exec(value)?.[1];
  return date !== undefined && new Date(`${date}T00:00:00Z`).toJSON()?.slice(0, 10) === date;
};
/** The day the text begins with (the same rule as notification_private.ledger_sheet_review_day); "" = not stated. undefined = no such notification. */
export function ledgerReviewDay(item: Pick<NotificationItem, "typeCode" | "subjectType" | "bodyKo">): string | undefined {
  if (item.typeCode !== "ledger.inventory_purchase_review" || item.subjectType !== "ledger_sheet_review") return undefined;
  return /^(\d{4}-\d{2}-\d{2}) · /.exec(item.bodyKo ?? "")?.[1] ?? "";
}
export const isNotificationId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * Internal app path only (same rule as the DB check constraint): starts with a single "/",
 * no scheme/host, no "//", no "..", no backslash or whitespace, at most 300 characters.
 */
export function isSafeInternalHref(value: unknown): value is string {
  return typeof value === "string" && value.length <= 300 && HREF.test(value)
    && !value.includes("//") && !value.includes("..");
}

/** Count shown on the bell: hidden at 0, "99+" from 100 (the server caps at 100). */
export function formatUnreadBadge(count: number | null | undefined) {
  if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return null;
  return count > 99 ? "99+" : String(Math.floor(count));
}
