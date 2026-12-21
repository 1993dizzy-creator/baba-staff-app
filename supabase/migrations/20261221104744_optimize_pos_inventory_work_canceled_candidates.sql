begin;

-- Keep the receipt-ID lookup indexed and reuse the legacy invoice-ref match set.
create or replace function public.pos_inventory_work_snapshot_v1() returns jsonb
language sql stable security invoker set search_path = pg_catalog, public as $$
  with reprocess_holds as materialized (
    -- A recorded execution hold is evidence even when the receipt queue flags are absent.
    -- Ignore previews and failures superseded by a successful workflow.
    select distinct on (w.receipt_id) w.id, w.receipt_id, w.receipt_content_fingerprint,
      w.error_message
    from public.pos_inventory_deduction_receipts w
    where w.workflow_type = 'reprocess_modified'
      and w.status in ('failed', 'needs_check')
      and w.receipt_content_fingerprint is not null
      and w.error_message in ('legacy_metadata_missing', 'inventory_item_missing',
        'insufficient_stock_after_reversal', 'stock_check_boundary_requires_review')
      and not exists (
        select 1 from public.pos_inventory_deduction_receipts done
        where done.receipt_id = w.receipt_id and done.status = 'applied'
          and (done.id > w.id or done.applied_at > coalesce(w.updated_at, w.created_at))
      )
    order by w.receipt_id, w.id desc
  ), candidates as materialized (
    select id, ref_id, ref_no, business_date, ref_date, source, payment_status, is_canceled,
      is_modified, inventory_deduction_processing_paused, inventory_deduction_processing_error,
      inventory_deduction_reprocess_required, inventory_deduction_pending_status,
      inventory_deduction_pending_fingerprint, inventory_deduction_last_checked_at, updated_at,
      receipt_work,
      to_jsonb(r)->'inventory_deduction_custom_edit_baseline' as inventory_deduction_custom_edit_baseline
    from public.pos_sales_receipts r
    cross join lateral (select (
      ((payment_status is not distinct from 3 or is_canceled is true) and (
      inventory_deduction_auto_eligible_at is not null
      or inventory_deduction_pending_status is not null
      or inventory_deduction_reprocess_required is true))
      or inventory_deduction_processing_error is not null
      or inventory_deduction_processing_paused is true) as receipt_work) flags
    where flags.receipt_work
      or (payment_status = 3 and id in (select receipt_id from reprocess_holds))
      or (is_canceled is true and (
        -- Avoid building a match set from modern deductions for all historical receipts.
        exists (
          select 1 from public.pos_inventory_deductions d
          where d.receipt_id = r.id
            and d.operation_type is distinct from 'revert'
            and (d.status in ('applied', 'success') or d.applied_at is not null or d.inventory_log_id is not null)
            and not exists (
              select 1 from public.pos_inventory_deductions reversal
              where reversal.reversal_of_deduction_id = d.id and reversal.operation_type = 'revert'
                and (reversal.status in ('applied', 'success') or reversal.applied_at is not null or reversal.inventory_log_id is not null)
            )
          offset 0
        )
        -- Legacy rows can be looked up as one set of active invoice refs.
        or r.ref_id in (
          select d.invoice_ref_id from public.pos_inventory_deductions d
          where d.receipt_id is null
            and d.operation_type is distinct from 'revert'
            and (d.status in ('applied', 'success') or d.applied_at is not null or d.inventory_log_id is not null)
            and not exists (
              select 1 from public.pos_inventory_deductions reversal
              where reversal.reversal_of_deduction_id = d.id and reversal.operation_type = 'revert'
                and (reversal.status in ('applied', 'success') or reversal.applied_at is not null or reversal.inventory_log_id is not null)
            )
        )
      ))
    order by id
    limit 5001
  ), bounded as materialized (
    select * from candidates where (select count(*) from candidates) <= 5000
  ), lines as materialized (
    select l.id, l.receipt_id, l.ref_detail_id, l.parent_ref_detail_id, l.sort_order,
      l.item_id, l.item_code, l.item_name, l.unit_name, l.quantity, l.ref_detail_type,
      l.inventory_item_type, l.is_option, l.is_excluded, l.is_canceled, l.mapping_status,
      l.ref_date, l.synced_at, l.updated_at,
      jsonb_strip_nulls(jsonb_build_object(
        'InventoryItemAdditionID', l.raw_json->'InventoryItemAdditionID',
        'InventoryItemAdditionId', l.raw_json->'InventoryItemAdditionId',
        'AdditionID', l.raw_json->'AdditionID', 'AdditionId', l.raw_json->'AdditionId',
        'OptionID', l.raw_json->'OptionID', 'OptionId', l.raw_json->'OptionId',
        'ParentID', l.raw_json->'ParentID', 'additionId', l.raw_json->'additionId'
      )) raw_json
    -- Keep this an indexed lookup per bounded receipt. A large estimate for the
    -- materialized CTE otherwise favors reading historical lines before joining.
    from bounded r cross join lateral (
      select * from public.pos_sales_receipt_lines l where l.receipt_id = r.id offset 0
    ) l
  ), deductions as materialized (
    select d.id, coalesce(d.receipt_id, r.id) receipt_id, d.invoice_ref_id, d.receipt_line_id,
      d.inventory_item_id, d.mapping_id, d.recipe_id, d.status, d.operation_type,
      d.applied_at, d.updated_at, d.inventory_log_id, d.reversal_of_deduction_id,
      d.batch_receipt_id, d.deduct_quantity_total, d.deduct_quantity
    from bounded r join public.pos_inventory_deductions d
      on d.receipt_id = r.id or (d.receipt_id is null and d.invoice_ref_id = r.ref_id)
    where d.status in ('applied', 'success') or d.applied_at is not null or d.inventory_log_id is not null
  ), workflows as materialized (
    select w.id, w.receipt_id, w.status, w.workflow_type, w.receipt_content_fingerprint,
      w.applied_at, w.updated_at, w.created_at
    from bounded r join public.pos_inventory_deduction_receipts w on w.receipt_id = r.id
    where w.status = 'applied'
  ), product_keys as (
    select distinct l.item_id, btrim(l.item_code, E' \t\r\n') code
    from lines l join bounded r on r.id = l.receipt_id
    where r.payment_status = 3 and r.is_canceled is not true
  ), roots as materialized (
    select p.* from public.pos_products p
    where p.source = 'cukcuk' and exists (
      select 1 from product_keys k
      where k.item_id in (p.item_id, p.pos_item_id)
        or nullif(k.code, '') = btrim(p.item_code, E' \t\r\n')
    )
  ), children as (
    select distinct btrim(coalesce(nullif(btrim(child->>'Id'), ''), child->>'InventoryItemID')) item_id,
      btrim(child->>'Code', E' \t\r\n') code
    from roots p cross join lateral (
      select coalesce(nullif(p.raw_json->'Children', 'null'::jsonb), p.raw_json#>'{Detail,Children}') items
    ) c cross join lateral jsonb_array_elements(case when jsonb_typeof(c.items) = 'array' then c.items else '[]'::jsonb end) child
  ), products as materialized (
    select id, source, branch_id, pos_item_id, item_id, item_code, item_name, item_name_vi,
      category_name, unit_name, is_active, is_sold,
      jsonb_build_object('Children', coalesce(nullif(raw_json->'Children', 'null'::jsonb), raw_json#>'{Detail,Children}')) raw_json
    from public.pos_products p
    where p.id in (select id from roots)
      or (p.source = 'cukcuk' and p.is_active is true and exists (
        select 1 from children c where c.item_id = p.pos_item_id or nullif(c.code, '') = btrim(p.item_code, E' \t\r\n')
      ))
  ), mappings as materialized (
    select m.id, m.pos_item_code, m.pos_item_name, m.pos_unit_name, m.mapping_type,
      m.inventory_item_id, m.quantity_multiplier, m.is_active, m.pos_product_id, m.target_type,
      m.pos_option_id, m.pos_product_code_snapshot, m.pos_product_name_snapshot,
      m.pos_option_name_snapshot, m.mapping_version, m.last_reconciled_at, m.updated_at,
      m.updated_by, m.archived_at, m.archived_by, m.archive_reason
    from products p join public.pos_item_mappings m on m.pos_product_id = p.id
    where m.is_active is true and m.archived_at is null
  ), recipes as materialized (
    select r.id, r.mapping_id, r.inventory_item_id, r.quantity_per_pos_unit,
      r.is_active, r.is_required, r.version
    from mappings m join public.pos_item_mapping_recipes r on r.mapping_id = m.id
  ), kegs as materialized (
    select k.id, k.inventory_item_id, k.target_type, k.pos_product_id, k.quantity_per_pos_unit, k.unit, k.is_active
    from products p join public.inventory_keg_tracking_mappings k on k.pos_product_id = p.id
    where k.is_active is true and k.target_type = 'product'
  ), sessions as (
    select s.id, s.inventory_item_id, s.started_at, s.status from public.inventory_keg_sessions s
    where s.status = 'active' and s.inventory_item_id in (select inventory_item_id from kegs)
  ), targets as (
    select inventory_item_id from mappings
    union select inventory_item_id from recipes
    union select inventory_item_id from kegs
    union select inventory_item_id from deductions
  ), items as (
    select i.id, i.item_name, i.item_name_vi, i.code, i.unit, i.quantity, i.part
    from targets t join public.inventory i on i.id = t.inventory_item_id
  )
  select case when (select count(*) from candidates) > 5000
    or (select count(*) from lines) > 50000
    or (select count(*) from deductions) > 50000
    or (select count(*) from workflows) > 20000 then jsonb_build_object('status', 'overflow')
  else jsonb_build_object('status', 'ok',
    'receipts', coalesce((select jsonb_agg(r order by r.business_date, r.id) from bounded r), '[]'),
    'lines', coalesce((select jsonb_agg(l order by l.receipt_id, l.sort_order, l.id) from lines l), '[]'),
    'deductions', coalesce((select jsonb_agg(d order by d.id) from deductions d), '[]'),
    'workflows', coalesce((select jsonb_agg(w order by w.id) from workflows w), '[]'),
    'reprocessHolds', coalesce((select jsonb_agg(h order by h.id)
      from reprocess_holds h join bounded r on r.id = h.receipt_id), '[]'),
    'products', coalesce((select jsonb_agg(p order by p.id) from products p), '[]'),
    'mappings', coalesce((select jsonb_agg(m order by m.id) from mappings m), '[]'),
    'recipes', coalesce((select jsonb_agg(r order by r.id) from recipes r), '[]'),
    'kegTrackingMappings', coalesce((select jsonb_agg(k order by k.id) from kegs k), '[]'),
    'activeKegSessions', coalesce((select jsonb_agg(s order by s.id) from sessions s), '[]'),
    'inventoryRows', coalesce((select jsonb_agg(i order by i.id) from items i), '[]'))
  end
$$;

commit;
