// BABA-NOTIFICATION-UI-REFINE-01-A: the ledger review notifications of one audited business day as one card, and its
// accounts. Display only: every notification keeps its own id, state, confirmation, push and place in the badge.
// Amounts are those of the check, taken from one balance each; amounts of several notifications are never added up.
import { ACCOUNT_VI, notificationCardText, notificationDetailView, type CardLang, type NotificationDetailView, type SheetDetail } from "./card.ts";
import type { LedgerReviewBalance, NotificationFilter, NotificationItem } from "./types";

/** The day the text begins with (the same rule as notification_private.ledger_sheet_review_day); "" = not stated. undefined = no such notification. */
export function ledgerReviewDay(item: Pick<NotificationItem, "typeCode" | "subjectType" | "bodyKo">): string | undefined {
  if (item.typeCode !== "ledger.inventory_purchase_review" || item.subjectType !== "ledger_sheet_review") return undefined;
  return /^(\d{4}-\d{2}-\d{2}) · /.exec(item.bodyKo ?? "")?.[1] ?? "";
}

export type LedgerDay = { key: string; date: string | null; items: NotificationItem[] };
/** By day, newest notification first. One without a day stands alone: nothing says what it belongs to. */
export function ledgerDays(loaded: NotificationItem[], related: NotificationItem[]): Map<string, LedgerDay> {
  const days = new Map<string, LedgerDay>(), seen = new Set<number>();
  // A loaded one wins over its copy beside another page.
  for (const item of [...loaded, ...related]) {
    const date = ledgerReviewDay(item);
    if (date === undefined || seen.has(item.id)) continue;
    seen.add(item.id);
    const key = ledgerDayKey(item)!;
    const day = days.get(key) ?? { key, date: date || null, items: [] };
    day.items.push(item);
    days.set(key, day);
  }
  for (const day of days.values()) day.items.sort((a, b) => b.id - a.id);
  return days;
}
export const ledgerDayKey = (item: NotificationItem): string | null => {
  const date = ledgerReviewDay(item);
  return date === undefined ? null : date || `id:${item.id}`;
};

/** open / total of a day; total null = the resolved ones are not all known, atLeast = there may be more unresolved ones. */
export function ledgerDayCounts(day: LedgerDay, list: { filter: NotificationFilter; complete: boolean; more: boolean }) {
  const open = day.items.filter((item) => item.status === "open").length;
  if (day.date === null || list.complete) return { open, total: day.items.length, atLeast: false };
  return { open, total: list.filter === "all" && !list.more ? day.items.length : null, atLeast: list.filter === "resolved" || list.more };
}

export type LedgerSection = {
  key: string; kind: "account" | "pair" | "check" | "unknown";
  /** Account names; for a pair both, for a check and an unknown account none. */
  name: string | null; items: NotificationItem[];
  balance: { sheet: number; app: number; total: number; explained: number | null; residual: number | null; reason: string | null; through: string | null; at: string } | null;
};
const sheetOf = (item: NotificationItem): SheetDetail | null => (item.detail?.source === "sheet" ? item.detail : null);
const exact = (value: number) => Math.round(value * 1000) / 1000;

/** An older balance notification has no stored comparison: both sides are in its own text, the unexplained part in its facts. */
function storedBalance(item: NotificationItem): LedgerReviewBalance | null {
  const detail = sheetOf(item), account = detail?.account?.sheet;
  const amounts = /\n시트 (-?[\d,.]+)₫ \/ APP (-?[\d,.]+)₫ · 미확인 차액 [+-][\d,.]+₫$/.exec(item.bodyKo ?? "");
  const residual = detail?.facts?.residual;
  if (detail?.kind !== "account" || !account || !amounts || typeof residual !== "number") return null;
  const [sheet, app] = [amounts[1], amounts[2]].map((text) => Number(text.replaceAll(",", "")));
  if (!Number.isFinite(sheet) || !Number.isFinite(app)) return null;
  // total = explained + unexplained is how the check defines them (20261223111500).
  return { account, sheet, app, residual, explained: exact(sheet - app - residual), through: detail.date, at: item.lastObservedAt };
}

/** The accounts of a day, each notification in exactly one of them. */
export function ledgerSections(day: LedgerDay, lang: CardLang): LedgerSection[] {
  const balances = new Map<string, LedgerReviewBalance>(), names: Record<string, string> = {};
  for (const item of day.items) {
    const detail = sheetOf(item);
    Object.assign(names, detail?.accountNames);
    for (const balance of detail?.balances ?? [storedBalance(item)]) {
      // The latest check of an account; never two of them together.
      const known = balance && balances.get(balance.account);
      if (balance && (!known || Date.parse(balance.at) > Date.parse(known.at))) balances.set(balance.account, balance);
    }
  }
  const name = (codes: string) => codes.split(">").map((code) => (lang === "vi" ? ACCOUNT_VI[code] : undefined) ?? names[code] ?? code).join("→");
  const sections = new Map<string, LedgerSection>();
  for (const item of day.items) {
    const detail = sheetOf(item), pair = detail?.account, one = pair?.sheet ?? pair?.app;
    const [sheet, app] = [pair?.sheet ?? one, pair?.app ?? one];
    const kind = detail?.kind === "check" ? "check" : !sheet || !app ? "unknown" : sheet !== app || sheet.includes(">") ? "pair" : "account";
    const key = kind === "check" || kind === "unknown" ? `${kind}:` : `${kind}:${sheet}|${app}`;
    let section = sections.get(key);
    if (!section) {
      const found = kind === "account" ? balances.get(sheet!) : undefined;
      section = { key, kind, name: kind === "account" ? name(sheet!) : kind !== "pair" ? null
        : sheet === app ? name(sheet!) : `${lang === "vi" ? "Sheet" : "시트"} ${name(sheet!)} / APP ${name(app!)}`, items: [],
        balance: found ? { sheet: found.sheet, app: found.app, total: exact(found.sheet - found.app), explained: found.explained ?? null, residual: found.residual ?? null,
          reason: found.reason ?? null, through: found.through ?? null, at: found.at } : null };
      sections.set(key, section);
    }
    section.items.push(item);
  }
  const order = { account: 0, pair: 1, unknown: 2, check: 3 };
  return [...sections.values()].sort((a, b) => order[a.kind] - order[b.kind] || Number(!a.balance) - Number(!b.balance) || a.key.localeCompare(b.key));
}

/** One notification inside its account: the rows of its own window without the account, which is the heading. */
export function ledgerItemRows(item: NotificationItem, lang: CardLang): { rows: NotificationDetailView["rows"]; text: string | null } {
  const view = notificationDetailView(item, lang);
  return { rows: view.rows.filter((row) => row.key !== "account"), text: view.rows.length ? null : view.text ?? notificationCardText(item, lang).detail };
}
/** A transaction whose run said nothing about its automatic processing. */
export const processingUnknown = (item: NotificationItem) => { const detail = sheetOf(item); return !detail || (detail.kind === "transaction" && !detail.info?.processing && !detail.attempt); };
