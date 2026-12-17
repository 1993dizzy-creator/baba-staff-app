-- BABA-POS-01 / 13 unsettled receipts — EXECUTION (GPT only, after review and a clean preflight).
-- Records the Owner's decision to abandon the past inventory difference of these receipts.
-- Writes: 13 immutable owner_waiver rows in pos_inventory_receipt_settlements, and clears only the
-- processing queue flags (auto_eligible_at / reprocess_required / pending_status /
-- pending_fingerprint / last_checked_at) whose previous values are kept in each waiver row.
-- No inventory, inventory_logs, deduction, batch, receipt line, payment, amount, revision or ledger row
-- is written. Idempotent: re-running with the same request UUID returns 'already_waived'.
--
-- Replace both placeholders before running:
--   :request_id  -> one fixed UUID generated for this execution (keep it in the evidence)
--   :actor       -> the Owner/master username confirmed in preflight query 5
begin;
select public.pos_inventory_settlement_waive_v1(
  array[7692, 8797, 8836, 8840, 8978, 9078, 9171, 9233, 9406, 9422, 9453, 9457, 9505]::bigint[],
  ':request_id'::uuid,
  ':actor',
  'Owner 결정(BABA-POS-01): 과거 미차감 재고 차이 정산 포기. 재고 변경 없음, 자동·수동 재처리 대상 제외.'
) as result;
-- Expect result = 'waived' with 13 receipts; otherwise ROLLBACK and report.
commit;
