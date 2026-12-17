-- BABA-POS-01 / 13 unsettled receipts — PREFLIGHT (read-only).
-- Run only after migration 20261217140604_pos_receipt_edit_inventory_delta.sql is applied (GPT).
-- Every query is SELECT-only. Save the full output as evidence before the execution step.

-- 1. Migration objects present and the delta writer is registered without drift.
select
  to_regclass('public.pos_inventory_receipt_settlements') is not null as settlement_table,
  to_regprocedure('public.pos_inventory_settlement_waive_v1(bigint[],uuid,text,text)') is not null as waiver_function,
  exists (
    select 1 from inventory_writer_private.rpc_contracts c join pg_proc p on p.oid = c.function_oid
    where c.name = 'admin_update_paid_sales_receipt_with_inventory_v1' and p.prosrc = c.installed_body
  ) as delta_writer_registered;

-- 2. Target receipts: expected 13 rows, all paid (3), not canceled, not paused, no error,
--    none already settled, none signed. 10 modified (initial_apply applied) + 3 never deducted.
select r.id, r.ref_no, r.business_date, r.payment_status, r.is_canceled, r.is_modified, r.revision,
  r.inventory_deduction_auto_eligible_at, r.inventory_deduction_reprocess_required,
  r.inventory_deduction_pending_status, r.inventory_deduction_processing_error,
  r.inventory_deduction_processing_paused,
  exists (select 1 from public.pos_inventory_receipt_settlements s where s.receipt_id = r.id) as already_settled,
  exists (select 1 from pos_signed_private.handoffs h where h.receipt_id = r.id) as signed_handoff,
  (select string_agg(coalesce(w.workflow_type, '-') || ':' || w.status, ',' order by w.id)
     from public.pos_inventory_deduction_receipts w where w.receipt_id = r.id) as workflows
from public.pos_sales_receipts r
where r.id in (7692, 8797, 8836, 8840, 8978, 9078, 9171, 9233, 9406, 9422, 9453, 9457, 9505)
order by r.id;

-- 3. Active deductions that stay exactly as they are (the waiver never touches them).
select d.receipt_id, d.inventory_item_id, sum(d.deduct_quantity_total) as active_quantity, count(*) as active_rows
from public.pos_inventory_deductions d
where d.receipt_id in (7692, 8797, 8836, 8840, 8978, 9078, 9171, 9233, 9406, 9422, 9453, 9457, 9505)
  and coalesce(d.operation_type, 'deduction') <> 'revert'
  and (d.status in ('applied', 'success') or d.applied_at is not null or d.inventory_log_id is not null)
  and not exists (
    select 1 from public.pos_inventory_deductions r
    where r.reversal_of_deduction_id = d.id and r.operation_type = 'revert'
      and (r.status in ('applied', 'success', 'reverted') or r.applied_at is not null or r.inventory_log_id is not null))
group by d.receipt_id, d.inventory_item_id
order by d.receipt_id, d.inventory_item_id;

-- 4. Protection baseline (compare with postflight; must be identical).
select
  (select count(*) from public.inventory) as inventory_count,
  (select coalesce(sum(quantity), 0) from public.inventory) as inventory_quantity_sum,
  (select coalesce(sum(id::numeric * coalesce(quantity, 0)), 0) from public.inventory) as inventory_quantity_checksum,
  (select max(id) from public.inventory_logs) as inventory_log_max_id,
  (select count(*) from public.pos_inventory_deductions) as deduction_count,
  (select count(*) from public.pos_inventory_deduction_batches) as batch_count,
  (select count(*) from public.pos_inventory_deduction_receipts) as batch_receipt_count,
  (select md5(string_agg(to_jsonb(l)::text, '|' order by l.id)) from public.pos_sales_receipt_lines l
    where l.receipt_id in (7692, 8797, 8836, 8840, 8978, 9078, 9171, 9233, 9406, 9422, 9453, 9457, 9505)) as lines_hash,
  (select md5(string_agg(to_jsonb(p)::text, '|' order by p.id)) from public.pos_sales_receipt_payments p
    where p.receipt_id in (7692, 8797, 8836, 8840, 8978, 9078, 9171, 9233, 9406, 9422, 9453, 9457, 9505)) as payments_hash,
  (select md5(string_agg(jsonb_build_array(r.id, r.revision, r.total_amount, r.vat_amount, r.final_amount,
      r.receive_amount, r.return_amount, r.payment_status, r.is_canceled, r.is_modified)::text, '|' order by r.id))
    from public.pos_sales_receipts r
    where r.id in (7692, 8797, 8836, 8840, 8978, 9078, 9171, 9233, 9406, 9422, 9453, 9457, 9505)) as receipt_money_hash;

-- 5. Waiver actor: an active owner/master username (pass it to the execution step).
select username, role from public.users where is_active and role in ('owner', 'master') order by username;
