import "server-only";
import { loadEarlyLeaveReviewContexts } from "@/lib/attendance/early-leave-review-server";
import { sumPayableAmounts } from "@/lib/ledger/payables";
import { supabaseServer } from "@/lib/supabase/server";
import { readSupplierCandidates } from "@/lib/partners/candidate-server";
import { supplierCandidateId, supplierPaymentParty, type NotificationCurrent, type NotificationItem } from "./types.ts";

const LIMIT_MS = 2000;
/** PostgREST answers at most this many rows: a full answer may be cut, so it proves no total. */
const MAX_ROWS = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PURCHASES = ["inventory_purchase_candidate", "inventory_purchase_log", "inventory_purchase_rebook"];
type Values = Map<number, NotificationCurrent>;
type Source = { subject: (item: NotificationItem) => number | null; read: (ids: number[], items: NotificationItem[]) => Promise<Values> };

const subjectOf = (type: string, subjectType: string) => (item: NotificationItem) => (
  item.typeCode === type && item.subjectType === subjectType && /^[1-9]\d{0,14}$/.test(item.subjectId ?? "") ? Number(item.subjectId) : null);
function rows<T>({ data, error }: { data: T[] | null; error: unknown }): T[] {
  if (error || !data || data.length >= MAX_ROWS) throw new Error("CURRENT_VALUES");
  return data;
}

const early: Source = {
  subject: subjectOf("attendance.early_leave_review", "attendance_record"),
  async read(ids, items) {
    // The business dates are in the text of the events; without one the record is not looked for.
    const dates = items.flatMap((item) => / · (\d{4}-\d{2}-\d{2}) · /.exec(item.bodyKo ?? "")?.[1] ?? []).sort();
    if (!dates.length) return new Map();
    const contexts = await loadEarlyLeaveReviewContexts(dates[0], dates[dates.length - 1]);
    return new Map(ids.flatMap((id) => {
      const minutes = contexts.get(id)?.effectiveEarlyLeaveMinutes;
      return typeof minutes === "number" ? [[id, { kind: "early_leave", minutes }] as const] : [];
    }));
  },
};

const lowStock: Source = {
  subject: subjectOf("inventory.low_stock", "inventory_item"),
  async read(ids) {
    const data = rows(await supabaseServer.from("inventory").select("id,quantity,low_stock_threshold,unit").in("id", ids).abortSignal(AbortSignal.timeout(LIMIT_MS)));
    return new Map(data.flatMap((row) => (row.low_stock_threshold === null ? [] : [[Number(row.id), { kind: "low_stock",
      quantity: Number(row.quantity ?? 0), threshold: Number(row.low_stock_threshold), unit: typeof row.unit === "string" ? row.unit.trim() : "" }] as const])));
  },
};

/**
 * The rule of notification_private.supplier_payment_pending / _due (20261222083500): booked purchases whose payment is
 * not confirmed, received at least 24 hours ago, with an amount left. A purchase that the DB keeps out of this occurrence
 * is only known in its private table and cannot be told apart here.
 */
type PayableRow = { id: number; party_id: number; original_amount: number | string;
  expense: { party_id: number | null; log: string | null; partner: string | null };
  allocations: { allocated_amount: number | string; payment: { status: string } | null }[] };
const supplierPayment: Source = {
  subject: supplierPaymentParty,
  async read(parties) {
    const signal = AbortSignal.timeout(LIMIT_MS);
    const [payables, links] = await Promise.all([
      supabaseServer.from("ledger_payables")
        .select("id,party_id,original_amount,expense:ledger_transactions!inner(party_id,log:source_snapshot->>inventory_log_id,partner:source_snapshot->>purchase_supplier_partner_id),allocations:ledger_payable_allocations(allocated_amount,payment:ledger_transactions!payment_transaction_id(status))")
        .in("party_id", parties).in("status", ["unpaid", "partially_paid"]).eq("expense.status", "confirmed")
        .eq("expense.source_snapshot->>paymentVerification", "pending").in("expense.source_type", PURCHASES).abortSignal(signal),
      supabaseServer.from("business_partner_ledger_parties").select("business_partner_id,ledger_party_id").in("ledger_party_id", parties).abortSignal(signal),
    ]);
    const partners = new Set(rows(links).map((row) => `${row.ledger_party_id}:${row.business_partner_id}`));
    const linked = new Set(rows(links).map((row) => Number(row.ledger_party_id)));
    const open = (rows(payables) as unknown as PayableRow[]).filter(({ party_id: party, expense }) => Number(expense.party_id) === Number(party) && linked.has(Number(party))
      && /^[1-9]\d{0,15}$/.test(expense.log ?? "") && (expense.partner === null || partners.has(`${party}:${expense.partner}`)));
    const logs = [...new Set(open.map(({ expense }) => Number(expense.log)))];
    const due = new Map(!logs.length ? [] : rows(await supabaseServer.from("inventory_logs").select("id,item_name,item_name_vi").in("id", logs).eq("reason", "purchase")
      .is("correction_of_inventory_log_id", null).lte("created_at", new Date(Date.now() - DAY_MS).toISOString()).abortSignal(signal))
      .map((row) => [Number(row.id), { ko: String(row.item_name ?? "").trim(), vi: String(row.item_name_vi ?? "").trim() }] as const));
    const left = new Map<number, { amount: number; item: { ko: string; vi: string } }[]>(parties.map((party) => [party, []]));
    for (const row of open) {
      const item = due.get(Number(row.expense.log));
      if (!item) continue;
      const amount = sumPayableAmounts([row.original_amount, ...row.allocations.filter((entry) => entry.payment?.status === "confirmed").map((entry) => -Number(entry.allocated_amount))]);
      if (amount > 0) left.get(Number(row.party_id))?.push({ amount, item });
    }
    return new Map([...left].map(([party, own]) => [party, { kind: "supplier_payment", count: own.length, amount: sumPayableAmounts(own.map(({ amount }) => amount)),
      ...(own.length === 1 ? { item: own[0].item } : null) }]));
  },
};

/** FINAL-QA-FIX-01: the names waiting for registration of the page, in a fixed number of reads. One that is no longer pending has no value. */
const supplierCandidate: Source = {
  subject: supplierCandidateId,
  async read(aliases) {
    const candidates = await readSupplierCandidates(aliases, AbortSignal.timeout(LIMIT_MS));
    return new Map([...candidates].map(([id, { state, recommendation }]) => [id, { kind: "supplier_candidate", state,
      ...(recommendation ? { partnerType: recommendation.partnerType, mixed: recommendation.mixed,
        subtype: { ko: recommendation.nameKo || recommendation.nameVi || "", vi: recommendation.nameVi || recommendation.nameKo || "" } } : null) }]));
  },
};

/**
 * UI-QA-FIX-03: when the receipts of the POS shortage events of ONE page were paid, by notification id: one read by primary
 * key, none without such an event. The DB gives the receipt only to those who see the whole event (a part leader has none).
 * A fact of the receipt, so also for a resolved event; null = not read, not a paid receipt, or not of the business day of the event.
 */
export async function readPaidTimes(value: unknown): Promise<Map<number, string | null>> {
  const subject = subjectOf("inventory.pos_deduction_pending", "pos_receipt");
  const items = Array.isArray(value) ? (value as NotificationItem[]).filter((item) => item && subject(item) !== null) : [];
  const found = new Map<number, string | null>(items.map((item) => [item.id, null]));
  if (!items.length) return found;
  try {
    const read = async () => rows(await supabaseServer.from("pos_sales_receipts").select("id,business_date,ref_date,payment_status")
      .in("id", [...new Set(items.map((item) => subject(item)!))]).abortSignal(AbortSignal.timeout(LIMIT_MS)));
    const receipts = new Map((await limited(read())).map((row) => [Number(row.id), row]));
    for (const item of items) {
      const row = receipts.get(subject(item)!);
      const day = /^영업일 (\d{4}-\d{2}-\d{2}) · /.exec(item.bodyKo ?? "")?.[1];
      if (row?.payment_status === 3 && day && row.business_date === day && Number.isFinite(Date.parse(row.ref_date ?? ""))) found.set(item.id, row.ref_date);
    }
  } catch { console.warn("[NOTIFICATION_PAID_TIMES_UNAVAILABLE]"); }
  return found;
}

/** At most two seconds, whatever a read is waiting for. */
function limited<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("CURRENT_VALUES_TIMEOUT")), LIMIT_MS); })])
    .finally(() => clearTimeout(timer));
}

/**
 * UI-QA: the present values of the unresolved events of ONE page that the DB listed for this user, by notification id: one
 * read per type, never one per card. null = could not be read. A resolved event has none: its stored text is what is known.
 */
export async function readCurrentValues(value: unknown): Promise<Map<number, NotificationCurrent | null>> {
  const items = Array.isArray(value) ? (value as NotificationItem[]).filter((item) => item?.status === "open") : [];
  const found = new Map<number, NotificationCurrent | null>();
  await Promise.all([early, lowStock, supplierPayment, supplierCandidate].map(async (source) => {
    const own = items.filter((item) => source.subject(item) !== null);
    if (!own.length) return;
    let values: Values = new Map();
    try { values = await limited(source.read([...new Set(own.map((item) => source.subject(item)!))], own)); }
    catch { console.warn("[NOTIFICATION_CURRENT_VALUES_UNAVAILABLE]", { type: own[0].typeCode }); }
    for (const item of own) found.set(item.id, values.get(source.subject(item)!) ?? null);
  }));
  return found;
}
