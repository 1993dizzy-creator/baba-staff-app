begin;

-- One MVCC snapshot. JSON arrays are independent of the PostgREST row cap.
-- Refuse an oversized backlog explicitly so a partial response cannot look resolved.
create function public.pos_inventory_work_snapshot_v1() returns jsonb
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
      or (is_canceled is true and exists (
        select 1 from public.pos_inventory_deductions d
        where (d.receipt_id = r.id or (d.receipt_id is null and d.invoice_ref_id = r.ref_id))
          and d.operation_type is distinct from 'revert'
          and (d.status in ('applied', 'success') or d.applied_at is not null or d.inventory_log_id is not null)
          and not exists (
            select 1 from public.pos_inventory_deductions reversal
            where reversal.reversal_of_deduction_id = d.id and reversal.operation_type = 'revert'
              and (reversal.status in ('applied', 'success') or reversal.applied_at is not null or reversal.inventory_log_id is not null)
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

revoke all on function public.pos_inventory_work_snapshot_v1() from public, anon, authenticated;
grant execute on function public.pos_inventory_work_snapshot_v1() to service_role;

-- Scope is captured for new occurrences only. The existing event id, payload, audit,
-- read state and dedupe key remain authoritative.
alter table notification_private.notifications
  add column pos_inventory_scope jsonb not null default '{}'::jsonb;

create function notification_private.pos_inventory_scope(p_targets jsonb) returns jsonb
language sql stable set search_path = pg_catalog, public as $$
  select coalesce(jsonb_object_agg(i.id::text, notification_private.norm(i.part::text)), '{}')
  from public.inventory i
  where notification_private.norm(i.part::text) in ('hall', 'bar', 'kitchen', 'etc')
    and exists (select 1 from jsonb_array_elements(coalesce(p_targets, '[]')) t
      where i.id = case when t->>'id' ~ '^[1-9][0-9]{0,15}$' then (t->>'id')::bigint end
        and notification_private.norm(t->>'part') = notification_private.norm(i.part::text))
$$;

create function notification_private.pos_inventory_event_allowed(
  p_id bigint, p_type text, p_role text, p_part text
) returns boolean language sql stable set search_path = pg_catalog, public as $$
  select case when p_type <> 'inventory.pos_deduction_pending' then true
    when p_role in ('owner', 'master', 'manager') then true
    when p_role = 'leader' and p_part in ('hall', 'bar', 'kitchen', 'etc') then exists (
      select 1 from notification_private.notifications n
      cross join lateral jsonb_each_text(n.pos_inventory_scope) s
      join public.inventory i on i.id = s.key::bigint
      where n.id = p_id and s.value = p_part and notification_private.norm(i.part::text) = p_part
    ) else false end
$$;

create function notification_private.pos_inventory_event_item(p_item jsonb, p_role text) returns jsonb
language sql immutable set search_path = pg_catalog as $$
  select case when p_role = 'leader' and p_item->>'typeCode' = 'inventory.pos_deduction_pending'
    then p_item || jsonb_build_object(
      'titleKo', '담당 파트 POS 재고 미차감',
      'titleVi', 'POS chưa trừ kho của bộ phận',
      'bodyKo', '월간매출에서 담당 파트의 재고차감 현황을 확인하세요.',
      'bodyVi', 'Xem tình trạng trừ kho của bộ phận trong doanh thu tháng.',
      'subjectType', null, 'subjectId', null, 'href', '/admin/sales/monthly#pos-inventory-work')
    else p_item end
$$;

-- Extend the installed notification functions at exactly one matching anchor per change.
-- Keep the existing dedupe, policy history, paging, push lease and generation logic.
do $patch$
declare
  change record;
  definition text;
  target regprocedure;
  definitions jsonb := '{}';
begin
  for change in select * from (values
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)', $old$'subjectType', 'subjectId', 'href'))$old$,
      $new$'subjectType', 'subjectId', 'href', 'inventoryTargets'))$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)', $old$e where jsonb_typeof(e.value) not in ('string', 'null'))$old$,
      $new$e where case when e.key = 'inventoryTargets' then
        case when p_type_code = 'inventory.pos_deduction_pending' and jsonb_typeof(e.value) = 'array'
          then jsonb_array_length(e.value) > 1000 else true end
        else jsonb_typeof(e.value) not in ('string', 'null') end)$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)', $old$href, policy_revision, occurred_at)$old$,
      $new$href, policy_revision, occurred_at, pos_inventory_scope)$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)', $old$least(p_occurred_at, now()) end)$old$,
      $new$least(p_occurred_at, now()) end,
      notification_private.pos_inventory_scope(p_payload->'inventoryTargets'))$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)', $old$a.id, a.role, a.part);
  get diagnostics$old$,
      $new$a.id, a.role, a.part)
    and notification_private.pos_inventory_event_allowed(v_id, p_type_code, a.role, a.part);
  get diagnostics$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)', $old$and (p_before_id is null$old$,
      $new$and notification_private.pos_inventory_event_allowed(n.id, n.type_code, v_actor.role, v_actor.part)
      and (p_before_id is null$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)', $old$jsonb_agg(jsonb_build_object('id', id$old$,
      $new$jsonb_agg(notification_private.pos_inventory_event_item(jsonb_build_object('id', id$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)', $old$'readAt', read_at) order by$old$,
      $new$'readAt', read_at), v_actor.role) order by$new$),
    ('public.notification_unread_count_v1(bigint)', $old$where r.user_id = v_actor.id and r.read_at is null$old$,
      $new$where r.user_id = v_actor.id and r.read_at is null
      and notification_private.pos_inventory_event_allowed(n.id, n.type_code, v_actor.role, v_actor.part)$new$),
    ('public.notification_mark_read_v1(bigint,bigint)', $old$where r.notification_id = p_notification_id and r.user_id = v_actor.id;$old$,
      $new$where r.notification_id = p_notification_id and r.user_id = v_actor.id
    and notification_private.pos_inventory_event_allowed(n.id, n.type_code, v_actor.role, v_actor.part);$new$),
    ('public.notification_mark_read_v1(bigint,bigint)', $old$notification_private.item_json(p_notification_id, v_actor.id));$old$,
      $new$notification_private.pos_inventory_event_item(notification_private.item_json(p_notification_id, v_actor.id), v_actor.role));$new$),
    ('public.notification_mark_all_read_v1(bigint,bigint)', $old$and n.id = r.notification_id and t.code = n.type_code and p.type_code = n.type_code$old$,
      $new$and n.id = r.notification_id and t.code = n.type_code and p.type_code = n.type_code
    and notification_private.pos_inventory_event_allowed(n.id, n.type_code, v_actor.role, v_actor.part)$new$),
    ('public.notification_push_open_v1(bigint,bigint)', $old$select n.href,$old$,
      $new$select case when n.type_code = 'inventory.pos_deduction_pending' and v_actor.role = 'leader'
      then '/admin/sales/monthly#pos-inventory-work' else n.href end,$new$),
    ('public.notification_push_open_v1(bigint,bigint)', $old$where r.notification_id = p_notification_id and r.user_id = v_actor.id;$old$,
      $new$where r.notification_id = p_notification_id and r.user_id = v_actor.id
    and notification_private.pos_inventory_event_allowed(n.id, n.type_code, v_actor.role, v_actor.part);$new$),
    ('notification_private.enqueue_push_deliveries()', $old$and notification_private.push_scopes_steady_since$old$,
      $new$and notification_private.pos_inventory_event_allowed(n.id, n.type_code, a.role, a.part)
    and notification_private.push_scopes_steady_since$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)', $old$when g.scope_ok is not true then 'push_scope_off'$old$,
      $new$when g.scope_ok is not true then 'push_scope_off'
      when not notification_private.pos_inventory_event_allowed(r.notification_id, g.type_code, a.role, a.part) then 'not_allowed'$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)', $old$where rr.user_id = a.id and rr.read_at is null$old$,
      $new$where rr.user_id = a.id and rr.read_at is null
          and notification_private.pos_inventory_event_allowed(nn.id, nn.type_code, a.role, a.part)$new$)
  ) as patch(signature, anchor, replacement)
  loop
    target := to_regprocedure(change.signature);
    definition := coalesce(definitions->>change.signature, replace(pg_get_functiondef(target), E'\r\n', E'\n'));
    if definition is null or
      length(definition) - length(replace(definition, change.anchor, '')) <> length(change.anchor) then
      raise exception 'Unexpected definition for % (anchor %)', change.signature, change.anchor;
    end if;
    definitions := definitions || jsonb_build_object(change.signature, replace(definition, change.anchor, change.replacement));
  end loop;
  for definition in select value from jsonb_each_text(definitions) loop
    execute definition;
  end loop;
end
$patch$;

revoke all on function notification_private.pos_inventory_scope(jsonb),
  notification_private.pos_inventory_event_allowed(bigint, text, text, text),
  notification_private.pos_inventory_event_item(jsonb, text) from public, anon, authenticated, service_role;

commit;
