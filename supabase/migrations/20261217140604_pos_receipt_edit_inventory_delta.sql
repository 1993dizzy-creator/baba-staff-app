-- BABA-POS-01: receipt edits apply only their own inventory delta.
--
-- Owner policy (2026-12-17):
--  * Saving a receipt edit never depends on the inventory outcome.
--  * Only the edit's own inventory difference is deducted or restored, immediately and atomically.
--  * A failed delta is rolled back completely and kept only as diagnostic evidence: no automatic
--    retry, no work-list flag, no notification, no carry-over into a later edit.
--  * The Owner may close past unsettled receipts (waiver) without any inventory change.
--
-- Existing engines, editor, P0/P0-B guards, cron and P1 reprocess gate are unchanged. The editor
-- admin_update_paid_sales_receipt keeps its OID, body, grants and request idempotency; the new
-- wrapper calls it and then settles inventory in a subtransaction.
begin;

do $preflight$
begin
  if to_regprocedure('public.admin_update_paid_sales_receipt(bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb,numeric)') is null
    or to_regprocedure('inventory_writer_private.enter_rpc(text,uuid)') is null
    or to_regprocedure('inventory_writer_private.enter(boolean)') is null
    or to_regclass('inventory_writer_private.rpc_contracts') is null
    or to_regclass('pos_signed_private.handoffs') is null
    or to_regprocedure('public.custom_receipt_inventory_projection(jsonb)') is null then
    raise exception 'POS_RECEIPT_EDIT_DELTA_PREREQUISITE_MISSING';
  end if;
  if not exists (
    select 1 from pg_trigger
    where tgrelid = 'public.inventory_logs'::regclass
      and tgname = 'inventory_logs_pos_stock_check_boundary'
      and not tgisinternal and tgenabled = 'O'
  ) then
    raise exception 'POS_RECEIPT_EDIT_DELTA_P0_GUARD_MISSING';
  end if;
end;
$preflight$;

create schema if not exists pos_inventory_settlement_private;
revoke all on schema pos_inventory_settlement_private from public, anon, authenticated, service_role;

-- Append-only settlement evidence. Any row marks the receipt as settled by edit deltas or by the
-- Owner waiver: the full-content cron/manual/P1 paths no longer recompute it.
create table public.pos_inventory_receipt_settlements (
  id bigint generated always as identity primary key,
  receipt_id bigint not null references public.pos_sales_receipts(id) on delete restrict,
  kind text not null check (kind in (
    'edit_delta_applied', 'edit_delta_noop', 'edit_delta_failed', 'owner_waiver')),
  request_id uuid not null,
  revision_before bigint,
  revision_after bigint,
  batch_id bigint references public.pos_inventory_deduction_batches(id) on delete restrict,
  requested_changes jsonb not null default '[]'::jsonb,
  applied_changes jsonb not null default '[]'::jsonb,
  failure_code text,
  failure_sqlstate text,
  failure_message text,
  receipt_state_before jsonb not null,
  active_deductions_before jsonb not null default '[]'::jsonb,
  actor_username text not null,
  reason text,
  created_at timestamptz not null default clock_timestamp(),
  unique (receipt_id, request_id),
  check ((kind = 'edit_delta_failed') = (failure_code is not null)),
  check (kind <> 'owner_waiver' or length(btrim(coalesce(reason, ''))) >= 10)
);
create index pos_inventory_receipt_settlements_request_idx
  on public.pos_inventory_receipt_settlements(request_id);

create function pos_inventory_settlement_private.immutable() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'POS_INVENTORY_SETTLEMENT_APPEND_ONLY' using errcode = '55000';
end $$;
create trigger pos_inventory_receipt_settlements_immutable
  before update or delete on public.pos_inventory_receipt_settlements
  for each row execute function pos_inventory_settlement_private.immutable();
create trigger pos_inventory_receipt_settlements_no_truncate
  before truncate on public.pos_inventory_receipt_settlements
  for each statement execute function pos_inventory_settlement_private.immutable();

alter table public.pos_inventory_receipt_settlements enable row level security;
revoke all on table public.pos_inventory_receipt_settlements from public, anon, authenticated, service_role;
grant select on table public.pos_inventory_receipt_settlements to service_role;

create function pos_inventory_settlement_private.receipt_state(p_receipt public.pos_sales_receipts)
returns jsonb language sql immutable set search_path = pg_catalog as $$
  select jsonb_build_object(
    'revision', p_receipt.revision,
    'updatedAt', p_receipt.updated_at,
    'isModified', p_receipt.is_modified,
    'paymentStatus', p_receipt.payment_status,
    'isCanceled', p_receipt.is_canceled,
    'autoEligibleAt', p_receipt.inventory_deduction_auto_eligible_at,
    'reprocessRequired', p_receipt.inventory_deduction_reprocess_required,
    'pendingStatus', p_receipt.inventory_deduction_pending_status,
    'pendingFingerprint', p_receipt.inventory_deduction_pending_fingerprint,
    'processingError', p_receipt.inventory_deduction_processing_error,
    'processingPaused', p_receipt.inventory_deduction_processing_paused,
    'lastCheckedAt', p_receipt.inventory_deduction_last_checked_at)
$$;

-- Same "active" definition as rollback_canceled_sales_inventory_deduction_receipt.
create function pos_inventory_settlement_private.active_deductions(p_receipt_id bigint)
returns jsonb language sql stable set search_path = pg_catalog, public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'inventoryItemId', item_id, 'quantity', quantity, 'rowCount', row_count)
    order by item_id), '[]'::jsonb)
  from (
    select d.inventory_item_id item_id, sum(coalesce(d.deduct_quantity_total, 0)) quantity,
      count(*) row_count
    from public.pos_inventory_deductions d
    where d.receipt_id = p_receipt_id
      and coalesce(d.operation_type, 'deduction') <> 'revert'
      and (d.status in ('applied', 'success') or d.applied_at is not null or d.inventory_log_id is not null)
      and not exists (
        select 1 from public.pos_inventory_deductions r
        where r.reversal_of_deduction_id = d.id and r.operation_type = 'revert'
          and (r.status in ('applied', 'success', 'reverted') or r.applied_at is not null or r.inventory_log_id is not null))
    group by d.inventory_item_id
  ) active
$$;

-- Defense in depth: once settled, a receipt's stock is moved only by the delta writer, or by the
-- real cancel rollback of a canceled receipt (which reverts only rows actually applied). The full
-- content engines (initial apply, P1 reprocess incl. rollback_only) are refused. Preview rows stay.
create function pos_inventory_settlement_private.settled_write_allowed(p_receipt_id bigint)
returns boolean language sql stable set search_path = pg_catalog, public as $$
  select not exists (select 1 from public.pos_inventory_receipt_settlements s where s.receipt_id = p_receipt_id)
    or coalesce(nullif(current_setting('baba.inventory_writer_context', true), '')::jsonb->>'operation', '')
      = 'admin_update_paid_sales_receipt_with_inventory_v1'
    or (coalesce(nullif(current_setting('baba.inventory_writer_context', true), '')::jsonb->>'operation', '')
        = 'rollback_canceled_sales_inventory_deduction_receipt'
      and exists (select 1 from public.pos_sales_receipts r where r.id = p_receipt_id and r.is_canceled is true))
$$;

create function pos_inventory_settlement_private.guard_settled_deduction() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_success boolean;
  v_old_success boolean := false;
begin
  if new.receipt_id is null then
    return new;
  end if;
  v_success := new.status in ('applied', 'success') or new.applied_at is not null or new.inventory_log_id is not null;
  if not v_success then return new; end if;
  if tg_op = 'UPDATE' then
    v_old_success := coalesce(old.operation_type, 'deduction') = coalesce(new.operation_type, 'deduction')
      and (old.status in ('applied', 'success') or old.applied_at is not null or old.inventory_log_id is not null);
    if v_old_success then return new; end if;
  end if;
  if not pos_inventory_settlement_private.settled_write_allowed(new.receipt_id) then
    raise exception 'POS_RECEIPT_INVENTORY_SETTLED' using errcode = '55000',
      detail = jsonb_build_object('receiptId', new.receipt_id, 'operationType', new.operation_type)::text;
  end if;
  return new;
end $$;

create function pos_inventory_settlement_private.guard_settled_workflow() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if new.receipt_id is null or new.workflow_type is null
    or new.workflow_type not in ('initial_apply', 'reprocess_modified', 'rollback_canceled')
    or new.status is distinct from 'applied'
    or (tg_op = 'UPDATE' and old.status is not distinct from 'applied') then
    return new;
  end if;
  if not pos_inventory_settlement_private.settled_write_allowed(new.receipt_id) then
    raise exception 'POS_RECEIPT_INVENTORY_SETTLED' using errcode = '55000',
      detail = jsonb_build_object('receiptId', new.receipt_id, 'workflowType', new.workflow_type)::text;
  end if;
  return new;
end $$;
create trigger pos_inventory_deduction_receipts_settled_guard
  before insert or update of status, workflow_type
  on public.pos_inventory_deduction_receipts
  for each row execute function pos_inventory_settlement_private.guard_settled_workflow();
create trigger pos_inventory_deductions_settled_guard
  before insert or update of status, operation_type, applied_at, inventory_log_id
  on public.pos_inventory_deductions
  for each row execute function pos_inventory_settlement_private.guard_settled_deduction();

-- The delta was computed from these mapping/recipe rows. Verify (and share-lock until commit) that
-- they are still current; an unmapped product must still have no active product mapping.
create function pos_inventory_settlement_private.catalog_matches(p_catalog jsonb)
returns boolean language plpgsql set search_path = pg_catalog, public as $$
declare
  v_entry jsonb;
  v_current jsonb;
begin
  for v_entry in select value from jsonb_array_elements(p_catalog) loop
    if v_entry->>'kind' = 'mapping' then
      select jsonb_build_object('type', m.mapping_type, 'inventoryItemId', m.inventory_item_id,
          'multiplier', m.quantity_multiplier, 'version', coalesce(m.mapping_version, 1))
        into v_current
      from public.pos_item_mappings m
      where m.id = (v_entry->>'id')::bigint and m.is_active is true and m.archived_at is null
      for share;
      if v_current is null or v_current is distinct from (v_entry - 'kind' - 'id') then return false; end if;
    elsif v_entry->>'kind' = 'recipes' then
      perform r.id from public.pos_item_mapping_recipes r
      where r.mapping_id = (v_entry->>'mappingId')::bigint order by r.id for share;
      select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'inventoryItemId', r.inventory_item_id,
          'quantity', r.quantity_per_pos_unit, 'version', r.version) order by r.id), '[]'::jsonb)
        into v_current
      from public.pos_item_mapping_recipes r
      where r.mapping_id = (v_entry->>'mappingId')::bigint and r.is_active is true;
      if v_current is distinct from coalesce(v_entry->'rows', '[]'::jsonb) then return false; end if;
    elsif v_entry->>'kind' = 'unmapped' then
      if exists (
        select 1 from public.pos_item_mappings m
        where m.pos_product_id = (v_entry->>'productId')::bigint and m.target_type = 'product'
          and m.is_active is true and m.archived_at is null
      ) then return false; end if;
    else
      return false;
    end if;
  end loop;
  return true;
end $$;

create function public.admin_update_paid_sales_receipt_with_inventory_v1(
  p_receipt_id bigint, p_expected_revision bigint, p_request_id uuid, p_actor_username text,
  p_modification_note text, p_tax_override_mode text, p_final_amount_override numeric,
  p_payment_method text, p_cash_received_amount numeric, p_lines jsonb, p_split_cash_amount numeric,
  p_inventory jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
  v_receipt public.pos_sales_receipts%rowtype;
  v_existing jsonb;
  v_settlement public.pos_inventory_receipt_settlements%rowtype;
  v_result jsonb;
  v_basis jsonb;
  v_changes jsonb;
  v_has_history boolean;
  v_settled boolean;
  v_kind text;
  v_failure_code text;
  v_failure_state text;
  v_failure_message text;
  v_failure_detail text;
  v_applied jsonb := '[]'::jsonb;
  v_state_before jsonb;
  v_active_before jsonb;
  v_now timestamptz;
  v_actor_name text;
  v_batch_id bigint;
  v_batch_receipt_id bigint;
  v_change record;
  v_row record;
  v_line_id bigint;
  v_item_id bigint;
  v_quantity numeric;
  v_remaining numeric;
  v_reverted numeric;
  v_available numeric;
  v_previous numeric;
  v_new numeric;
  v_deduction_id bigint;
  v_log_id bigint;
  v_seq integer := 0;
  v_last record;
  v_hash text;
  v_ref text;
  v_ref_line_id bigint;
begin
  -- The receipt edit itself never waits for the global inventory writer lock: only a concurrent
  -- edit of the same receipt (row lock, revision) can reject it. The inventory phase enters the
  -- writer later through inventory_writer_private.enter_rpc, whose existing lock-order rule
  -- (transaction already holds locks -> try-lock, 40001 on contention) fails only that phase.
  perform set_config('lock_timeout', '3s', true);

  if p_request_id is null then raise exception 'receipt_request_id_required'; end if;
  if jsonb_typeof(p_inventory) is distinct from 'object'
    or jsonb_typeof(p_inventory->'basis') is distinct from 'array'
    or jsonb_typeof(p_inventory->'changes') is distinct from 'array'
    or jsonb_typeof(coalesce(p_inventory->'catalog', '[]'::jsonb)) is distinct from 'array'
    or jsonb_array_length(p_inventory->'changes') > 500 then
    raise exception 'receipt_inventory_payload_invalid' using errcode = '22023';
  end if;

  select m.result into v_existing from public.pos_sales_receipt_modifications m
  where m.receipt_id = p_receipt_id and m.request_id = p_request_id;
  if v_existing is null then
    select * into v_receipt from public.pos_sales_receipts where id = p_receipt_id for update;
    if not found then raise exception 'receipt_not_found'; end if;
    select m.result into v_existing from public.pos_sales_receipt_modifications m
    where m.receipt_id = p_receipt_id and m.request_id = p_request_id;
  end if;
  if v_existing is not null then
    -- A lost response is answered from stored evidence; inventory is never executed twice.
    select * into v_settlement from public.pos_inventory_receipt_settlements s
    where s.receipt_id = p_receipt_id and s.request_id = p_request_id;
    return v_existing || jsonb_build_object('inventoryDelta', jsonb_build_object(
      'replayed', true,
      'result', coalesce(v_settlement.kind, 'not_recorded'),
      'failureCode', v_settlement.failure_code,
      'settlementId', v_settlement.id));
  end if;

  v_state_before := pos_inventory_settlement_private.receipt_state(v_receipt);
  v_settled := exists (select 1 from public.pos_inventory_receipt_settlements s where s.receipt_id = p_receipt_id);
  v_has_history :=
    exists (
      select 1 from public.pos_inventory_deductions d
      where d.receipt_id = p_receipt_id
        and (d.status in ('applied', 'success') or d.applied_at is not null or d.inventory_log_id is not null))
    or exists (
      select 1 from public.pos_inventory_deduction_receipts w
      where w.receipt_id = p_receipt_id and w.status = 'applied'
        and w.workflow_type in ('initial_apply', 'reprocess_modified', 'rollback_canceled'));
  -- Same inventory fields as public.custom_receipt_inventory_projection, per line id.
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', l.id, 'ref', l.ref_detail_id, 'parent', l.parent_ref_detail_id,
      'item', l.item_id, 'code', l.item_code, 'quantity', round(l.quantity::numeric, 6),
      'type', (to_jsonb(l)->>'ref_detail_type')::integer,
      'inventoryType', (to_jsonb(l)->>'inventory_item_type')::integer,
      'option', coalesce(l.is_option, false), 'excluded', coalesce(l.is_excluded, false),
      'canceled', coalesce(l.is_canceled, false),
      'rawParent', l.raw_json->>'ParentID',
      'optionIdentity', coalesce(nullif(btrim(l.raw_json->>'InventoryItemAdditionID'), ''),
        nullif(btrim(l.raw_json->>'InventoryItemAdditionId'), ''), nullif(btrim(l.raw_json->>'AdditionID'), ''),
        nullif(btrim(l.raw_json->>'AdditionId'), ''), nullif(btrim(l.raw_json->>'OptionID'), ''),
        nullif(btrim(l.raw_json->>'OptionId'), ''), nullif(btrim(l.raw_json->>'additionId'), '')))
      order by l.id), '[]'::jsonb)
    into v_basis
  from public.pos_sales_receipt_lines l where l.receipt_id = p_receipt_id;
  v_active_before := pos_inventory_settlement_private.active_deductions(p_receipt_id);

  -- Unchanged editor: revision, request idempotency, money, payments and audit row.
  v_result := public.admin_update_paid_sales_receipt(
    p_receipt_id, p_expected_revision, p_request_id, p_actor_username, p_modification_note,
    p_tax_override_mode, p_final_amount_override, p_payment_method, p_cash_received_amount,
    p_lines, p_split_cash_amount);

  if coalesce((v_result->>'inventoryContentChanged')::boolean, false) is not true then
    return v_result || jsonb_build_object('inventoryDelta', jsonb_build_object('result', 'not_inventory_change'));
  end if;
  if exists (select 1 from pos_signed_private.handoffs h where h.receipt_id = p_receipt_id) then
    -- Signed receipts keep their own route; the editor's normal hand-off flags remain.
    return v_result || jsonb_build_object('inventoryDelta', jsonb_build_object('result', 'signed_handoff'));
  end if;
  if not v_has_history and not v_settled then
    -- Never processed: the existing automatic initial apply deducts the whole saved content.
    return v_result || jsonb_build_object('inventoryDelta', jsonb_build_object('result', 'initial_apply_pending'));
  end if;

  v_changes := p_inventory->'changes';
  if v_basis is distinct from p_inventory->'basis'
    -- The editor's projection saw an inventory change the app's line comparison did not.
    or (p_inventory ? 'contentChanged' and (p_inventory->>'contentChanged')::boolean is false) then
    v_kind := 'edit_delta_failed';
    v_failure_code := 'delta_basis_mismatch';
  elsif nullif(btrim(coalesce(p_inventory->>'blockedReason', '')), '') is not null then
    v_kind := 'edit_delta_failed';
    v_failure_code := 'delta_blocked';
    v_failure_message := left(p_inventory->>'blockedReason', 500);
  else
    begin
      v_now := clock_timestamp();
      -- Inside the subtransaction: a lock wait or timeout here never undoes the saved edit.
      -- The catalog is verified even for a zero result: a mapping that appeared or changed since
      -- the app computed "no stock effect" must not be recorded as a settled no-op.
      -- Every mapped change must carry the mapping evidence it was computed from.
      if exists (
          select 1 from jsonb_array_elements(v_changes) c
          where nullif(c->>'mappingId', '') is not null
            and not exists (
              select 1 from jsonb_array_elements(coalesce(p_inventory->'catalog', '[]'::jsonb)) e
              where e->>'kind' = 'mapping' and e->>'id' = c->>'mappingId'))
        or not pos_inventory_settlement_private.catalog_matches(coalesce(p_inventory->'catalog', '[]'::jsonb)) then
        -- The mapping/recipe basis the app used is no longer current: apply nothing.
        raise exception 'RECEIPT_INVENTORY_CATALOG_CHANGED' using errcode = '22023';
      end if;
      if jsonb_array_length(v_changes) = 0 then
        v_kind := 'edit_delta_noop';
      else
      -- Existing writer prelude, entered after the edit holds its receipt lock: on contention with
      -- another inventory writer it raises 40001 (try-lock) instead of waiting in inverse order.
      perform inventory_writer_private.enter_rpc('admin_update_paid_sales_receipt_with_inventory_v1', p_request_id); -- INVENTORY_WRITER_P1_2E
      if exists (
        select 1 from jsonb_array_elements(v_changes) c
        where jsonb_typeof(c) is distinct from 'object'
          or coalesce(c->>'inventoryItemId', '') !~ '^[1-9][0-9]{0,17}$'
          or coalesce(c->>'quantity', '') !~ '^-?[0-9]+([.][0-9]+)?$'
          or (c->>'quantity')::numeric = 0
          or abs((c->>'quantity')::numeric) > 1000000
          or coalesce(c->>'mappingType', '') not in ('direct', 'recipe', 'combo')
          or nullif(btrim(coalesce(c->>'refDetailId', '')), '') is null
          or (c ? 'mappingId' and jsonb_typeof(c->'mappingId') <> 'null' and coalesce(c->>'mappingId', '') !~ '^[1-9][0-9]{0,17}$')
          or (c ? 'recipeId' and jsonb_typeof(c->'recipeId') <> 'null' and coalesce(c->>'recipeId', '') !~ '^[1-9][0-9]{0,17}$')
      ) then
        raise exception 'RECEIPT_INVENTORY_DELTA_INVALID' using errcode = '22023';
      end if;

      select coalesce(nullif(u.name, ''), u.username) into v_actor_name
      from public.users u where u.username = p_actor_username limit 1;
      v_actor_name := coalesce(v_actor_name, p_actor_username);

      -- Same item lock order as the existing engines.
      perform i.id from public.inventory i
      where i.id in (select distinct (c->>'inventoryItemId')::bigint from jsonb_array_elements(v_changes) c)
      order by i.id for update;
      if exists (
        select 1 from jsonb_array_elements(v_changes) c
        where not exists (select 1 from public.inventory i where i.id = (c->>'inventoryItemId')::bigint)
      ) then
        raise exception 'RECEIPT_INVENTORY_ITEM_MISSING' using errcode = '22023';
      end if;

      v_hash := md5(v_changes::text);
      insert into public.pos_inventory_deduction_batches (
        flow_version, business_date_from, business_date_to, source, status,
        receipt_count, ready_receipt_count, created_by, created_at, previewed_at, note, metadata, updated_at
      ) values (
        'sales_db_v1', v_receipt.business_date, v_receipt.business_date, 'receipt_edit_delta', 'previewed',
        1, 1, p_actor_username, v_now, v_now, 'receipt_edit_delta',
        jsonb_build_object('workflowType', 'receipt_edit_delta', 'receiptId', p_receipt_id,
          'requestId', p_request_id, 'revisionAfter', v_result->'revision'),
        v_now
      ) returning id into v_batch_id;
      insert into public.pos_inventory_deduction_receipts (
        batch_id, receipt_id, receipt_ref_no, business_date, status, inventory_affecting_hash, amount_hash,
        previewed_receipt_updated_at, blocked_reasons, line_summary, selected_for_apply, workflow_type,
        created_at, updated_at
      ) values (
        v_batch_id, p_receipt_id, v_receipt.ref_no, v_receipt.business_date, 'ready', v_hash, v_hash,
        v_receipt.updated_at, '[]'::jsonb,
        jsonb_build_object('workflowType', 'receipt_edit_delta', 'requestId', p_request_id,
          'changeCount', jsonb_array_length(v_changes)),
        true, null, v_now, v_now
      ) returning id into v_batch_receipt_id;

      -- Restores first, so a moved quantity never dips below zero in between.
      for v_change in
        select c.value, c.ordinality
        from jsonb_array_elements(v_changes) with ordinality c
        order by ((c.value->>'quantity')::numeric > 0), (c.value->>'inventoryItemId')::bigint, c.ordinality
      loop
        v_item_id := (v_change.value->>'inventoryItemId')::bigint;
        v_quantity := (v_change.value->>'quantity')::numeric;
        select l.id into v_line_id from public.pos_sales_receipt_lines l
        where l.receipt_id = p_receipt_id and l.ref_detail_id = v_change.value->>'refDetailId'
        order by l.id limit 1;

        if v_quantity < 0 then
          -- Only this line's own applied deductions can be restored (operating rows always carry the
          -- line's ref). Another line's history never stands in for a waived or failed gap.
          v_ref := v_change.value->>'refDetailId';
          v_ref_line_id := case when v_ref ~ '^line:[0-9]{1,18}$' then substr(v_ref, 6)::bigint end;
          v_remaining := -v_quantity;
          select coalesce(sum(d.deduct_quantity_total), 0) into v_available
          from public.pos_inventory_deductions d
          where d.receipt_id = p_receipt_id and d.inventory_item_id = v_item_id
            and (d.ref_detail_id = v_ref or (v_ref_line_id is not null and d.ref_detail_id is null and d.receipt_line_id = v_ref_line_id))
            and coalesce(d.operation_type, 'deduction') <> 'revert'
            and (d.status in ('applied', 'success') or d.applied_at is not null or d.inventory_log_id is not null)
            and not exists (
              select 1 from public.pos_inventory_deductions r
              where r.reversal_of_deduction_id = d.id and r.operation_type = 'revert'
                and (r.status in ('applied', 'success', 'reverted') or r.applied_at is not null or r.inventory_log_id is not null));
          if v_available < v_remaining or exists (
            select 1 from public.pos_inventory_deductions d
            where d.receipt_id = p_receipt_id and d.inventory_item_id = v_item_id
              and (d.ref_detail_id = v_ref or (v_ref_line_id is not null and d.ref_detail_id is null and d.receipt_line_id = v_ref_line_id))
              and coalesce(d.operation_type, 'deduction') <> 'revert'
              and (d.status in ('applied', 'success') or d.applied_at is not null or d.inventory_log_id is not null)
              and coalesce(d.deduct_quantity_total, 0) <= 0) then
            -- Never restore what this receipt does not currently hold (e.g. an abandoned gap).
            raise exception 'RECEIPT_INVENTORY_RESTORE_EXCEEDS_ACTIVE' using errcode = '22023';
          end if;

          v_reverted := 0;
          v_last := null;
          for v_row in
            select d.* from public.pos_inventory_deductions d
            where d.receipt_id = p_receipt_id and d.inventory_item_id = v_item_id
              and (d.ref_detail_id = v_ref or (v_ref_line_id is not null and d.ref_detail_id is null and d.receipt_line_id = v_ref_line_id))
              and coalesce(d.operation_type, 'deduction') <> 'revert'
              and (d.status in ('applied', 'success') or d.applied_at is not null or d.inventory_log_id is not null)
              and not exists (
                select 1 from public.pos_inventory_deductions r
                where r.reversal_of_deduction_id = d.id and r.operation_type = 'revert'
                  and (r.status in ('applied', 'success', 'reverted') or r.applied_at is not null or r.inventory_log_id is not null))
            order by d.id desc
            for update of d
          loop
            exit when v_reverted >= v_remaining;
            v_seq := v_seq + 1;
            select i.quantity into v_previous from public.inventory i where i.id = v_item_id;
            v_new := v_previous + v_row.deduct_quantity_total;
            update public.inventory set quantity = v_new, updated_at = v_now where id = v_item_id;
            insert into public.pos_inventory_deductions (
              invoice_ref_id, ref_detail_id, pos_item_code, pos_item_name, pos_quantity, mapping_type,
              inventory_item_id, deduct_quantity, status, applied_at, flow_version, batch_id, batch_receipt_id,
              receipt_id, receipt_line_id, receipt_ref_no, business_date, mapping_id, recipe_id, operation_type,
              mapping_snapshot, inventory_affecting_hash, amount_hash, idempotency_key, quantity_sold,
              deduct_quantity_per_unit, deduct_quantity_total, current_quantity_snapshot, after_quantity_snapshot,
              reversal_of_deduction_id, updated_at
            ) values (
              v_row.invoice_ref_id, v_row.ref_detail_id, v_row.pos_item_code, v_row.pos_item_name, v_row.pos_quantity,
              v_row.mapping_type, v_item_id, v_row.deduct_quantity, 'applied', v_now, 'sales_db_v1', v_batch_id,
              v_batch_receipt_id, p_receipt_id, v_row.receipt_line_id, v_receipt.ref_no, v_receipt.business_date,
              v_row.mapping_id, v_row.recipe_id, 'revert',
              coalesce(v_row.mapping_snapshot, '{}'::jsonb) || jsonb_build_object(
                'workflowType', 'receipt_edit_delta', 'requestId', p_request_id, 'reversalOfDeductionId', v_row.id),
              v_hash, v_hash, format('receipt_edit_delta:%s:%s:%s', p_receipt_id, p_request_id, v_seq),
              v_row.quantity_sold, v_row.deduct_quantity_per_unit, v_row.deduct_quantity_total, v_previous, v_new,
              v_row.id, v_now
            ) returning id into v_deduction_id;
            insert into public.inventory_logs (
              item_id, item_name, item_name_vi, action, part, category, category_vi,
              prev_quantity, new_quantity, change_quantity, prev_note, new_note,
              prev_supplier, new_supplier, prev_code, new_code, prev_unit, new_unit,
              prev_category, new_category, prev_category_vi, new_category_vi,
              prev_part, new_part, unit, code, prev_purchase_price, new_purchase_price,
              actor_name, actor_username, reason, source, business_date,
              related_receipt_id, related_receipt_line_id, related_deduction_id, related_batch_id
            )
            select i.id, i.item_name, i.item_name_vi, 'update', i.part, i.category, i.category_vi,
              v_previous, v_new, v_row.deduct_quantity_total, i.note, i.note, i.supplier, i.supplier,
              i.code, i.code, i.unit, i.unit, i.category, i.category, i.category_vi, i.category_vi,
              i.part, i.part, i.unit, i.code, i.purchase_price, i.purchase_price,
              v_actor_name, p_actor_username, 'sale_deduction', 'pos_sales', v_receipt.business_date,
              p_receipt_id, v_row.receipt_line_id, v_deduction_id, v_batch_id
            from public.inventory i where i.id = v_item_id
            returning id into v_log_id;
            update public.pos_inventory_deductions set inventory_log_id = v_log_id, updated_at = v_now
            where id = v_deduction_id;
            v_applied := v_applied || jsonb_build_array(jsonb_build_object(
              'operation', 'revert', 'inventoryItemId', v_item_id, 'quantity', v_row.deduct_quantity_total,
              'deductionId', v_deduction_id, 'reversalOfDeductionId', v_row.id));
            v_reverted := v_reverted + v_row.deduct_quantity_total;
            v_last := v_row;
          end loop;

          if v_reverted > v_remaining then
            -- Keep the part of the last reverted row that the edit did not remove.
            v_quantity := v_reverted - v_remaining;
            v_seq := v_seq + 1;
            select i.quantity into v_previous from public.inventory i where i.id = v_item_id;
            v_new := v_previous - v_quantity;
            if v_new < 0 then raise exception 'RECEIPT_INVENTORY_INSUFFICIENT_STOCK' using errcode = '22023'; end if;
            update public.inventory set quantity = v_new, updated_at = v_now where id = v_item_id;
            insert into public.pos_inventory_deductions (
              invoice_ref_id, ref_detail_id, pos_item_code, pos_item_name, pos_quantity, mapping_type,
              inventory_item_id, deduct_quantity, status, applied_at, flow_version, batch_id, batch_receipt_id,
              receipt_id, receipt_line_id, receipt_ref_no, business_date, mapping_id, recipe_id, operation_type,
              mapping_snapshot, inventory_affecting_hash, amount_hash, idempotency_key, quantity_sold,
              deduct_quantity_per_unit, deduct_quantity_total, current_quantity_snapshot, after_quantity_snapshot,
              updated_at
            ) values (
              v_last.invoice_ref_id, v_last.ref_detail_id, v_last.pos_item_code, v_last.pos_item_name,
              v_last.pos_quantity, v_last.mapping_type, v_item_id, v_quantity, 'applied', v_now, 'sales_db_v1',
              v_batch_id, v_batch_receipt_id, p_receipt_id, v_last.receipt_line_id, v_receipt.ref_no,
              v_receipt.business_date, v_last.mapping_id, v_last.recipe_id, 'deduction',
              coalesce(v_last.mapping_snapshot, '{}'::jsonb) || jsonb_build_object(
                'workflowType', 'receipt_edit_delta', 'requestId', p_request_id, 'retainedFromDeductionId', v_last.id),
              v_hash, v_hash, format('receipt_edit_delta:%s:%s:%s', p_receipt_id, p_request_id, v_seq),
              null, v_last.deduct_quantity_per_unit, v_quantity, v_previous, v_new, v_now
            ) returning id into v_deduction_id;
            insert into public.inventory_logs (
              item_id, item_name, item_name_vi, action, part, category, category_vi,
              prev_quantity, new_quantity, change_quantity, prev_note, new_note,
              prev_supplier, new_supplier, prev_code, new_code, prev_unit, new_unit,
              prev_category, new_category, prev_category_vi, new_category_vi,
              prev_part, new_part, unit, code, prev_purchase_price, new_purchase_price,
              actor_name, actor_username, reason, source, business_date,
              related_receipt_id, related_receipt_line_id, related_deduction_id, related_batch_id
            )
            select i.id, i.item_name, i.item_name_vi, 'update', i.part, i.category, i.category_vi,
              v_previous, v_new, -v_quantity, i.note, i.note, i.supplier, i.supplier,
              i.code, i.code, i.unit, i.unit, i.category, i.category, i.category_vi, i.category_vi,
              i.part, i.part, i.unit, i.code, i.purchase_price, i.purchase_price,
              v_actor_name, p_actor_username, 'sale_deduction', 'pos_sales', v_receipt.business_date,
              p_receipt_id, v_last.receipt_line_id, v_deduction_id, v_batch_id
            from public.inventory i where i.id = v_item_id
            returning id into v_log_id;
            update public.pos_inventory_deductions set inventory_log_id = v_log_id, updated_at = v_now
            where id = v_deduction_id;
            v_applied := v_applied || jsonb_build_array(jsonb_build_object(
              'operation', 'deduction', 'inventoryItemId', v_item_id, 'quantity', v_quantity,
              'deductionId', v_deduction_id, 'retainedFromDeductionId', v_last.id));
          end if;
        else
          v_seq := v_seq + 1;
          select i.quantity into v_previous from public.inventory i where i.id = v_item_id;
          v_new := v_previous - v_quantity;
          if v_new < 0 then raise exception 'RECEIPT_INVENTORY_INSUFFICIENT_STOCK' using errcode = '22023'; end if;
          update public.inventory set quantity = v_new, updated_at = v_now where id = v_item_id;
          insert into public.pos_inventory_deductions (
            invoice_ref_id, ref_detail_id, pos_item_code, pos_item_name, pos_quantity, mapping_type,
            inventory_item_id, deduct_quantity, status, applied_at, flow_version, batch_id, batch_receipt_id,
            receipt_id, receipt_line_id, receipt_ref_no, business_date, mapping_id, recipe_id, operation_type,
            mapping_snapshot, inventory_affecting_hash, amount_hash, idempotency_key, quantity_sold,
            deduct_quantity_per_unit, deduct_quantity_total, current_quantity_snapshot, after_quantity_snapshot,
            updated_at
          ) values (
            v_receipt.ref_id, v_change.value->>'refDetailId', v_change.value->>'posItemCode',
            v_change.value->>'posItemName', nullif(v_change.value->>'quantitySold', '')::numeric,
            v_change.value->>'mappingType', v_item_id, v_quantity, 'applied', v_now, 'sales_db_v1',
            v_batch_id, v_batch_receipt_id, p_receipt_id, v_line_id, v_receipt.ref_no, v_receipt.business_date,
            nullif(v_change.value->>'mappingId', '')::bigint, nullif(v_change.value->>'recipeId', '')::bigint,
            'deduction',
            (case when jsonb_typeof(v_change.value->'mappingSnapshot') = 'object'
              then v_change.value->'mappingSnapshot' else '{}'::jsonb end)
              || jsonb_build_object('workflowType', 'receipt_edit_delta', 'requestId', p_request_id),
            v_hash, v_hash, format('receipt_edit_delta:%s:%s:%s', p_receipt_id, p_request_id, v_seq),
            nullif(v_change.value->>'quantitySold', '')::numeric,
            nullif(v_change.value->>'deductQuantityPerUnit', '')::numeric, v_quantity, v_previous, v_new, v_now
          ) returning id into v_deduction_id;
          insert into public.inventory_logs (
            item_id, item_name, item_name_vi, action, part, category, category_vi,
            prev_quantity, new_quantity, change_quantity, prev_note, new_note,
            prev_supplier, new_supplier, prev_code, new_code, prev_unit, new_unit,
            prev_category, new_category, prev_category_vi, new_category_vi,
            prev_part, new_part, unit, code, prev_purchase_price, new_purchase_price,
            actor_name, actor_username, reason, source, business_date,
            related_receipt_id, related_receipt_line_id, related_deduction_id, related_batch_id
          )
          select i.id, i.item_name, i.item_name_vi, 'update', i.part, i.category, i.category_vi,
            v_previous, v_new, -v_quantity, i.note, i.note, i.supplier, i.supplier,
            i.code, i.code, i.unit, i.unit, i.category, i.category, i.category_vi, i.category_vi,
            i.part, i.part, i.unit, i.code, i.purchase_price, i.purchase_price,
            v_actor_name, p_actor_username, 'sale_deduction', 'pos_sales', v_receipt.business_date,
            p_receipt_id, v_line_id, v_deduction_id, v_batch_id
          from public.inventory i where i.id = v_item_id
          returning id into v_log_id;
          update public.pos_inventory_deductions set inventory_log_id = v_log_id, updated_at = v_now
          where id = v_deduction_id;
          v_applied := v_applied || jsonb_build_array(jsonb_build_object(
            'operation', 'deduction', 'inventoryItemId', v_item_id, 'quantity', v_quantity,
            'deductionId', v_deduction_id));
        end if;
      end loop;

      update public.pos_inventory_deduction_receipts
      set status = 'applied', applied_at = v_now, applied_by = p_actor_username, updated_at = v_now
      where id = v_batch_receipt_id;
      update public.pos_inventory_deduction_batches
      set status = 'applied', applied_receipt_count = 1, confirmed_by = p_actor_username, confirmed_at = v_now,
          metadata = metadata || jsonb_build_object('appliedChangeCount', jsonb_array_length(v_applied)),
          updated_at = v_now
      where id = v_batch_id;
      v_kind := 'edit_delta_applied';
      end if;
    exception when query_canceled or others then
      -- Everything in this block (stock, deductions, logs, batch) is rolled back; the edit stays.
      -- query_canceled (statement_timeout) is named explicitly: OTHERS does not trap it.
      get stacked diagnostics v_failure_state = returned_sqlstate, v_failure_message = message_text,
        v_failure_detail = pg_exception_detail;
      v_kind := 'edit_delta_failed';
      v_applied := '[]'::jsonb;
      v_batch_id := null;
      v_failure_code := case
        when v_failure_state = '57014' then 'inventory_timeout'
        when v_failure_state = '55P03' then 'inventory_lock_timeout'
        when v_failure_message = 'INVENTORY_WRITER_RETRY_LOCK_ORDER' then 'inventory_writer_busy'
        when v_failure_state in ('40001', '40P01') then 'inventory_concurrency_conflict'
        when v_failure_state = 'P0S01' then 'stock_check_boundary_requires_review'
        when v_failure_message = 'RECEIPT_INVENTORY_INSUFFICIENT_STOCK' then 'insufficient_stock'
        when v_failure_message = 'INVENTORY_PHYSICAL_QUANTITY_INVALID' then 'insufficient_stock'
        when v_failure_message = 'RECEIPT_INVENTORY_RESTORE_EXCEEDS_ACTIVE' then 'restore_exceeds_active_deduction'
        when v_failure_message = 'RECEIPT_INVENTORY_ITEM_MISSING' then 'inventory_item_missing'
        when v_failure_message = 'RECEIPT_INVENTORY_DELTA_INVALID' then 'delta_payload_invalid'
        when v_failure_message = 'RECEIPT_INVENTORY_CATALOG_CHANGED' then 'delta_catalog_changed'
        else 'database_error' end;
      v_failure_message := left(concat_ws(' | ', v_failure_message, v_failure_detail), 1000);
    end;
  end if;

  insert into public.pos_inventory_receipt_settlements (
    receipt_id, kind, request_id, revision_before, revision_after, batch_id, requested_changes,
    applied_changes, failure_code, failure_sqlstate, failure_message, receipt_state_before,
    active_deductions_before, actor_username
  ) values (
    p_receipt_id, v_kind, p_request_id, v_receipt.revision, (v_result->>'revision')::bigint, v_batch_id,
    v_changes, v_applied, v_failure_code, v_failure_state, v_failure_message, v_state_before,
    v_active_before, p_actor_username
  ) returning * into v_settlement;

  -- The delta is final either way: nothing is queued for the full-content cron or P1 reprocess.
  update public.pos_sales_receipts set
    inventory_deduction_auto_eligible_at = null,
    inventory_deduction_reprocess_required = false,
    inventory_deduction_pending_status = null,
    inventory_deduction_pending_fingerprint = null,
    inventory_deduction_last_checked_at = clock_timestamp()
  where id = p_receipt_id;

  return v_result || jsonb_build_object('inventoryDelta', jsonb_build_object(
    'result', v_kind, 'failureCode', v_failure_code, 'settlementId', v_settlement.id,
    'appliedChangeCount', jsonb_array_length(v_applied)));
end;
$function$;

alter function public.admin_update_paid_sales_receipt_with_inventory_v1(
  bigint, bigint, uuid, text, text, text, numeric, text, numeric, jsonb, numeric, jsonb) owner to postgres;
revoke all on function public.admin_update_paid_sales_receipt_with_inventory_v1(
  bigint, bigint, uuid, text, text, text, numeric, text, numeric, jsonb, numeric, jsonb)
  from public, anon, authenticated;
grant execute on function public.admin_update_paid_sales_receipt_with_inventory_v1(
  bigint, bigint, uuid, text, text, text, numeric, text, numeric, jsonb, numeric, jsonb) to service_role;

-- Register the reviewed body as a writer, exactly as installed (no prelude rewrite needed).
insert into inventory_writer_private.rpc_contracts(
  function_oid, signature, name, original_definition, original_body, installed_body)
select p.oid, p.oid::regprocedure::text, p.proname, pg_get_functiondef(p.oid), p.prosrc, p.prosrc
from pg_proc p
where p.oid = 'public.admin_update_paid_sales_receipt_with_inventory_v1(bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb,numeric,jsonb)'::regprocedure;

-- Owner waiver for receipts whose past inventory difference will never be settled.
-- No inventory, deduction, log, line, payment, money or ledger row is written. Only the
-- processing queue flags (the same columns the cron finalizer writes) are cleared; their previous
-- values and the active deductions are preserved in the immutable settlement row.
create function public.pos_inventory_settlement_waive_v1(
  p_receipt_ids bigint[], p_request_id uuid, p_actor_username text, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
  v_ids bigint[];
  v_existing bigint[];
  v_receipt public.pos_sales_receipts%rowtype;
  v_waived jsonb := '[]'::jsonb;
  v_settlement_id bigint;
begin
  -- Serialize with every inventory writer (cron apply/reprocess/rollback), without writing stock.
  perform inventory_writer_private.enter(true);
  if p_request_id is null then raise exception 'POS_WAIVER_REQUEST_ID_REQUIRED' using errcode = '22023'; end if;
  if length(btrim(coalesce(p_reason, ''))) < 10 then
    raise exception 'POS_WAIVER_REASON_REQUIRED' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.users u
    where u.username = nullif(btrim(p_actor_username), '') and u.is_active = true
      and u.role in ('owner', 'master')
  ) then
    raise exception 'POS_WAIVER_FORBIDDEN' using errcode = '42501';
  end if;
  select array_agg(distinct x order by x) into v_ids from unnest(p_receipt_ids) x where x is not null;
  if v_ids is null or cardinality(v_ids) = 0 or cardinality(v_ids) > 100
    or cardinality(v_ids) <> cardinality(p_receipt_ids) then
    raise exception 'POS_WAIVER_RECEIPTS_INVALID' using errcode = '22023';
  end if;

  select array_agg(s.receipt_id order by s.receipt_id) into v_existing
  from public.pos_inventory_receipt_settlements s where s.request_id = p_request_id;
  if v_existing is not null then
    if v_existing is distinct from v_ids or exists (
      select 1 from public.pos_inventory_receipt_settlements s
      where s.request_id = p_request_id and s.kind <> 'owner_waiver') then
      raise exception 'POS_WAIVER_IDEMPOTENCY_CONFLICT' using errcode = '22023';
    end if;
    return jsonb_build_object('result', 'already_waived', 'requestId', p_request_id,
      'receiptIds', to_jsonb(v_ids));
  end if;

  for v_receipt in
    select * from public.pos_sales_receipts r where r.id = any(v_ids) order by r.id for update
  loop
    if v_receipt.payment_status is distinct from 3 or v_receipt.is_canceled is true then
      raise exception 'POS_WAIVER_RECEIPT_NOT_PAID_ACTIVE: %', v_receipt.id using errcode = '22023';
    end if;
    if exists (select 1 from public.pos_inventory_receipt_settlements s where s.receipt_id = v_receipt.id) then
      raise exception 'POS_WAIVER_RECEIPT_ALREADY_SETTLED: %', v_receipt.id using errcode = '22023';
    end if;
    if exists (select 1 from pos_signed_private.handoffs h where h.receipt_id = v_receipt.id) then
      raise exception 'POS_WAIVER_SIGNED_RECEIPT: %', v_receipt.id using errcode = '22023';
    end if;
    insert into public.pos_inventory_receipt_settlements (
      receipt_id, kind, request_id, revision_before, revision_after, receipt_state_before,
      active_deductions_before, actor_username, reason
    ) values (
      v_receipt.id, 'owner_waiver', p_request_id, v_receipt.revision, v_receipt.revision,
      pos_inventory_settlement_private.receipt_state(v_receipt),
      pos_inventory_settlement_private.active_deductions(v_receipt.id),
      btrim(p_actor_username), btrim(p_reason)
    ) returning id into v_settlement_id;
    update public.pos_sales_receipts set
      inventory_deduction_auto_eligible_at = null,
      inventory_deduction_reprocess_required = false,
      inventory_deduction_pending_status = null,
      inventory_deduction_pending_fingerprint = null,
      inventory_deduction_last_checked_at = clock_timestamp()
    where id = v_receipt.id;
    v_waived := v_waived || jsonb_build_array(jsonb_build_object(
      'receiptId', v_receipt.id, 'settlementId', v_settlement_id));
  end loop;
  if jsonb_array_length(v_waived) <> cardinality(v_ids) then
    raise exception 'POS_WAIVER_RECEIPT_NOT_FOUND' using errcode = '22023';
  end if;
  return jsonb_build_object('result', 'waived', 'requestId', p_request_id, 'receipts', v_waived);
end;
$function$;

alter function public.pos_inventory_settlement_waive_v1(bigint[], uuid, text, text) owner to postgres;
revoke all on function public.pos_inventory_settlement_waive_v1(bigint[], uuid, text, text)
  from public, anon, authenticated, service_role;

revoke all on all functions in schema pos_inventory_settlement_private from public, anon, authenticated, service_role;

do $postflight$
begin
  if not exists (
    select 1 from inventory_writer_private.rpc_contracts c join pg_proc p on p.oid = c.function_oid
    where c.name = 'admin_update_paid_sales_receipt_with_inventory_v1'
      and p.prosecdef and pg_get_userbyid(p.proowner) = 'postgres'
      and p.prosrc = pos_signed_private.current_rpc_body(c.function_oid)
  ) then
    raise exception 'POS_RECEIPT_EDIT_DELTA_WRITER_NOT_REGISTERED';
  end if;
end;
$postflight$;

commit;
