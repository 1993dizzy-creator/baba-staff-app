-- BABA-POS-01 / 13 unsettled receipts — POSTFLIGHT (read-only).

-- 1. Exactly 13 owner_waiver rows, one per receipt, with the pre-waiver state preserved.
select s.receipt_id, s.kind, s.request_id, s.actor_username, s.revision_before, s.revision_after,
  s.receipt_state_before->>'pendingStatus' as pending_before,
  s.receipt_state_before->>'reprocessRequired' as reprocess_before,
  s.active_deductions_before, s.created_at
from public.pos_inventory_receipt_settlements s
where s.receipt_id in (7692, 8797, 8836, 8840, 8978, 9078, 9171, 9233, 9406, 9422, 9453, 9457, 9505)
order by s.receipt_id;

-- 2. Out of the automatic queue and the work snapshot (expect all null/false).
select r.id, r.inventory_deduction_auto_eligible_at, r.inventory_deduction_reprocess_required,
  r.inventory_deduction_pending_status, r.inventory_deduction_processing_error, r.revision
from public.pos_sales_receipts r
where r.id in (7692, 8797, 8836, 8840, 8978, 9078, 9171, 9233, 9406, 9422, 9453, 9457, 9505)
order by r.id;

-- 3. Protection: run preflight query 4 again; every value must equal the preflight output
--    (inventory sum/checksum, log max id, deduction/batch counts, lines/payments/money hashes).

-- 4. Active deductions unchanged: run preflight query 3 again; output must be identical.
