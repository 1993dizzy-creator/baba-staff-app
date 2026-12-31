export type FixedManualEntry = {
  sourceKey: string;
  type: string;
  occurredAt: string;
  businessDate: string;
  recognitionMonth: string | null;
  amount: number;
  categoryId: number | null;
  partyId: number | null;
  businessPartnerId: number | null;
  fromAccountId: number | null;
  toAccountId: number | null;
  memo: string;
  reason: string;
};

// Use immutable source IDs. Row numbers, amount and edited contents are not identities.
export function fixedManualKeyMatches(entry: FixedManualEntry) {
  const key = entry.sourceKey;
  if (entry.type === "expense" || entry.type === "income" || entry.type === "transfer") {
    const sheet = /^sheet-entry:[\w-]+:[\w-]+:(\d{4}-\d{2}-\d{2}):[\w-]+$/.exec(key);
    return sheet?.[1] === entry.businessDate;
  }
  const pos = /^pos-balance:(\d{4}-\d{2}-\d{2}):([1-9]\d*):daily-close$/.exec(key);
  return entry.type === "balance_adjustment" && pos?.[1] === entry.businessDate
    && Number(pos[2]) === (entry.fromAccountId ?? entry.toAccountId);
}

export type ManualEntryStatus = {
  transaction: {
    id: number; type: string; source_key: string; occurred_at: string; business_date: string;
    recognition_month: string | null; category_id: number | null; party_id: number | null;
    amount: number | string; status: string; memo: string | null; correction_of_id: number | null;
    economic_effect_sign: number;
    movements: { id: number; fund_account_id: number; amount: number | string }[];
  } | null;
  audit?: { id: number; reason: string | null; actor_user_id: number; created_at: string } | null;
  closedMonths?: string[];
  hasCorrection?: boolean;
};

export const ledgerInputText = (value: string) => value.replace(/^ +| +$/g, "") || null;

export function manualEntryMatches(entry: FixedManualEntry, status: ManualEntryStatus) {
  const tx = status.transaction, memo = ledgerInputText(entry.memo);
  if (!tx || tx.status !== "confirmed" || tx.correction_of_id !== null || tx.economic_effect_sign !== 1
    || status.hasCorrection !== false || tx.source_key !== entry.sourceKey || tx.type !== entry.type
    || Date.parse(tx.occurred_at) !== Date.parse(entry.occurredAt) || tx.business_date !== entry.businessDate
    || tx.recognition_month !== entry.recognitionMonth || Number(tx.amount) !== entry.amount
    || tx.category_id !== entry.categoryId || tx.party_id !== entry.partyId || tx.memo !== memo
    || !status.audit || status.audit.reason !== (ledgerInputText(entry.reason) ?? memo)) return false;
  const expected = new Map<number, number>();
  if (entry.fromAccountId !== null) expected.set(entry.fromAccountId, -entry.amount);
  if (entry.toAccountId !== null) expected.set(entry.toAccountId, entry.amount);
  // Separate income is one receipt. A transfer is two different accounts, so its rows net to zero.
  if (entry.type === "income" && (entry.fromAccountId !== null || expected.size !== 1)) return false;
  if (entry.type === "transfer" && expected.size !== 2) return false;
  return tx.movements.length === expected.size && new Set(tx.movements.map(row => row.fund_account_id)).size === expected.size
    && tx.movements.every(row => expected.get(row.fund_account_id) === Number(row.amount));
}
