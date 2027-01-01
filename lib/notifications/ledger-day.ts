// BABA-NOTIFICATION-UI-REFINE-01-A: the ledger review notifications of one audited business day as one card, and its
// accounts. Display only: every notification keeps its own id, state, confirmation, push and place in the badge.
// Amounts are those of the check, taken from one balance each; amounts of several notifications are never added up.
import { ACCOUNT_VI, notificationCardText, notificationDetailView, type CardLang, type NotificationDetailView, type SheetDetail } from "./card.ts";
import { ledgerReviewDay, type LedgerDaySummary, type LedgerReviewBalance, type NotificationFilter, type NotificationItem } from "./types.ts";

export const ledgerDayKey = (item: NotificationItem): string | null => {
  const date = ledgerReviewDay(item);
  // One without a day stands alone: nothing says what it belongs to.
  return date === undefined ? null : date || `id:${item.id}`;
};
export const ofLedgerDay = (items: NotificationItem[], key: string) => items.filter((item) => ledgerDayKey(item) === key);

/** total null = the resolved ones are not all known; atLeast = there may be more unresolved ones. Both false only with the DB's own numbers or the whole list. */
export type LedgerDayCounts = { open: number; total: number | null; atLeast: boolean };
/** Without the numbers of the DB (older than 20270101162014): only what the loaded notifications prove. */
export function loadedDayCounts(key: string, items: NotificationItem[], list: { filter: NotificationFilter; more: boolean }): LedgerDayCounts {
  const open = items.filter((item) => item.status === "open").length;
  if (key.startsWith("id:")) return { open, total: items.length, atLeast: false };
  return { open, total: list.filter === "all" && !list.more ? items.length : null, atLeast: (list.filter !== "open" && list.filter !== "all") || list.more };
}
/** What a day may be called. unknown: no unresolved one is known, and nothing says there is none. */
export const dayState = ({ open, atLeast }: LedgerDayCounts): "open" | "resolved" | "unknown" => (open ? "open" : atLeast ? "unknown" : "resolved");

/** One read page into the loaded ones of a day: it replaces what it covers, [its last id, before), and nothing else. */
export function mergeDayPage(loaded: NotificationItem[], page: { items: NotificationItem[]; next: number | null }, before: number | null): NotificationItem[] {
  const low = page.next ?? 0, read = new Set(page.items.map((item) => item.id));
  return [...loaded.filter((item) => !read.has(item.id) && ((before !== null && item.id >= before) || item.id < low)), ...page.items].sort((a, b) => b.id - a.id);
}
export const sameDaySummary = (a: LedgerDaySummary, b: LedgerDaySummary) => a.open === b.open && a.total === b.total
  && (a.changedAt === b.changedAt || Date.parse(a.changedAt ?? "") === Date.parse(b.changedAt ?? ""));
/**
 * FIX-02: what an open day may claim against the list as it was read last. latest = the day's numbers in it; a day that is
 * missing there proves nothing by itself: it may be resolved, moved, or only out of the loaded pages.
 * noneOpen: the list has every unresolved one that this day could have, so a day read as resolved still is.
 */
export function dayFreshness(day: { known: LedgerDaySummary | null; absent: boolean; unsure: boolean }, latest: LedgerDaySummary | undefined, noneOpen: boolean): "current" | "changed" | "unverified" {
  if (day.unsure) return "unverified";
  if (latest) return day.absent || (day.known && !sameDaySummary(day.known, latest)) ? "changed" : "current";
  return day.absent || (day.known?.open === 0 && noneOpen) ? "current" : "unverified";
}
/** After this user confirmed one that was unresolved. */
export const confirmedInDay = (day: LedgerDaySummary, at: string | undefined): LedgerDaySummary => ({ ...day, open: Math.max(0, day.open - 1),
  changedAt: at && !(Date.parse(at) <= Date.parse(day.changedAt ?? "")) ? at : day.changedAt });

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

/** The accounts of the loaded notifications of a day, each notification in exactly one of them. */
export function ledgerSections(items: NotificationItem[], lang: CardLang): LedgerSection[] {
  const balances = new Map<string, LedgerReviewBalance>(), names: Record<string, string> = {};
  for (const item of items) {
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
  for (const item of items) {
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
export const processingUnknown = (item: NotificationItem) => { const detail = sheetOf(item); return !detail || (detail.kind === "transaction" && !detail.info?.processing && !detail.info?.previous && !detail.attempt); };
