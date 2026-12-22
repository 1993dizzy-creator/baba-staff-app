export const CARD_DEPOSIT_DETAIL_SELECT = "id,deposit_transaction_id,deposit_date,deposit_amount,matched_gross_amount,difference_amount,status,confirmed_at,confirmed_by,cancelled_at,cancelled_by,cancel_reason,memo,destination:ledger_fund_accounts(id,code,display_name),deposit:ledger_transactions!inner(occurred_at,status,source_type,source_key,movements:ledger_movements(id,amount,fund_account:ledger_fund_accounts(id,code,display_name))),lines:ledger_card_reconciliation_lines(id,pos_card_transaction_id,allocated_gross_amount,sale:ledger_transactions(id,business_date,amount,source_key,source_type,memo))";

export type CardDepositRequest = {
  depositAt: string; businessDate: string; amount: number; memo: string;
  allocations: { transactionId: number; allocatedAmount: number }[];
};

export type CardDepositEvidence = {
  id: number; deposit_transaction_id: number; deposit_date: string; deposit_amount: number | string;
  matched_gross_amount: number | string; difference_amount: number | string; status: string; memo: string | null;
  destination: { id: number; code: string; display_name: string } | null;
  deposit: {
    occurred_at: string; status: string; source_type: string; source_key: string | null;
    movements: { id: number; amount: number | string; fund_account: { id: number; code: string; display_name: string } | null }[];
  };
  lines: { id: number; pos_card_transaction_id: number; allocated_gross_amount: number | string }[];
  audit?: { id: number; actor_user_id: number; created_at: string } | null;
};

export function cardDepositMatches(request: CardDepositRequest, row: CardDepositEvidence) {
  if (row.status !== "auto_allocated" || row.deposit.status !== "confirmed" || row.deposit.source_type !== "card_settlement_deposit"
    || !row.audit || row.destination?.code !== "baba_corporate_bank" || row.deposit_date !== request.businessDate
    || Date.parse(row.deposit.occurred_at) !== Date.parse(request.depositAt)
    || Number(row.deposit_amount) !== request.amount || Number(row.matched_gross_amount) !== request.amount
    || Number(row.difference_amount) !== 0 || row.memo !== (request.memo.replace(/^ +| +$/g, "") || null)) return false;
  const moves = row.deposit.movements;
  if (moves.length !== 2 || !moves.some(move => move.fund_account?.id === row.destination?.id && Number(move.amount) === request.amount)
    || !moves.some(move => move.fund_account?.code === "card_clearing" && Number(move.amount) === -request.amount)) return false;
  const allocations = new Map(request.allocations.map(line => [line.transactionId, line.allocatedAmount]));
  return row.lines.length === allocations.size && new Set(row.lines.map(line => line.pos_card_transaction_id)).size === allocations.size
    && row.lines.every(line => allocations.get(line.pos_card_transaction_id) === Number(line.allocated_gross_amount));
}
