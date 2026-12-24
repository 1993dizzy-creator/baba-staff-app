-- BABA-TABLE-HOME-01-PARTIAL-FIX-03. NOT APPLIED: production apply needs separate approval.
--
-- An order whose ending was proven by a receipt could never be quarantined again. When that evidence
-- ended (merged bill canceled, reissued or edited, a bill of the merged order itself), the collector
-- asked to keep only that order as unproven, commit_quarantine_v1 refused (quarantine_member_invalid)
-- or commit_merge_v1 refused the carried proof, and EVERY later collection of the day failed: after 10
-- minutes no table of the store could be verified, cleaned or returned.
--
-- commit_quarantine_v1 now judges the earlier evidence itself, by the current receipts and inside the
-- same transaction, with the same conditions commit_merge_v1 proves it with (closure_void_v1):
--   still valid  -> giving it up is refused exactly as before;
--   ended        -> this order alone loses the closure and is quarantined with its preserved facts; the
--                   earlier closure and the reason stay in the run's manifest (quarantinedOrders).
-- A merge linked before payment (GPT review) had the same store-wide failure when its bill was edited below
-- the merged amount, no longer named a merged table, was dated before the orders, or a merged order got its
-- own bill. commit_v1 now reopens such a closure to its preserved link (payment confirmation) by the same
-- judgement. merge_receipt_conflict_v1 uses it too, so the merged payment loses its keys, timers and
-- paid display at once instead of at the next collection. The proof conditions themselves are unchanged.
-- No status is invented and no order or receipt fact is changed. Everything else is unchanged: writer
-- and receipt locks, lease, replay, manifest count, limit of 20, merge proof, links, merge retry,
-- signature, owner and grants. The app needs no change and either order of deployment is safe.
-- Requires 20261224161754 and 20261224163653 (checked below); apply after them (file order).
begin;
set local lock_timeout = '5s';

do $$ begin
  if to_regprocedure('pos_open_orders_private.merge_receipt_menu_v2(jsonb)') is null
    or to_regprocedure('pos_open_orders_private.merge_zero_v1(jsonb)') is null then
    raise exception 'closure_release_dependency_missing'; end if;
  if exists (select 1 from (values
      ('pos_open_orders_private.commit_quarantine_v1(uuid,uuid,jsonb,jsonb)', '7e53e5f6119015945380f1798af5d9f0'),
      ('pos_open_orders_private.commit_v1(uuid,uuid,jsonb,jsonb)', 'beac5224ddaa631733d47cc3060b89ab'),
      ('table_operations_private.merge_receipt_conflict_v1(text,date,bigint)', '287c7f4f6f0bc33974c06f8707686462')) v(signature, body_md5)
      where (select md5(replace(p.prosrc, E'\r\n', E'\n')) from pg_proc p where p.oid = to_regprocedure(v.signature)) is distinct from v.body_md5) then
    raise exception 'closure_release_source_mismatch'; end if;
end $$;

-- Null while the stored ending of this order is still proven, otherwise why it is not (audit facts only).
--   closed by its own receipt: that receipt is still the order's single active, paid one.
--   merged: the target's single active, paid receipt is still that one and no order of the group has an
--   active receipt of its own; linked before payment: also the payment conditions of the link (branch,
--   tables, amount, time) as in commit_merge_v1; without a prior link: the unchanged plain bill (hash).
create function pos_open_orders_private.closure_void_v1(p_scope text, p_day date, p_order_id text)
returns jsonb language sql stable set search_path = '' as $$
  with o as (
    select c.*, lower(coalesce(c.closure_merged_into_order_id, c.order_id)) payer
    from pos_open_orders_private.orders c where c.scope = p_scope and c.business_date = p_day and c.order_id = p_order_id
      and c.closure_receipt_id is not null
  ), g as (
    select jsonb_agg(m.order_id order by m.order_id) members, count(distinct m.closure_evidence_hash) = 1 and count(*) = count(m.closure_evidence_hash) same,
      bool_and(m.merge_target_order_id is not distinct from m.closure_merged_into_order_id) linked,
      sum(m.total_amount) amount, max(m.order_date) started, array_agg(m.table_name) names
    from o join pos_open_orders_private.orders m on m.scope = p_scope and m.business_date = p_day
      and m.closure_receipt_id = o.closure_receipt_id and m.closure_merged_into_order_id = o.closure_merged_into_order_id
  ), a as (
    select x.id, x.payment_status, lower(btrim(x.raw_json->>'OrderId')) order_id
    from public.pos_sales_receipts x where x.source = 'cukcuk' and x.business_date in (p_day, p_day + 1)
      and x.is_canceled is not true and (x.payment_status is null or x.payment_status not in (4, 5))
  ), judged as (
    select o.*, case
      when (select count(*) from a where a.order_id = o.payer) <> 1
        or not exists (select 1 from a where a.order_id = o.payer and a.id = o.closure_receipt_id and a.payment_status = 3) then 'receipt_not_single_paid'
      when o.closure_merged_into_order_id is null then null
      when exists (select 1 from a where g.members ? a.order_id) then 'merged_order_has_receipt'
      when g.linked then case when not exists (select 1 from public.pos_sales_receipts x
          cross join lateral (select pos_open_orders_private.merge_table_tokens_v1(x.raw_json->>'TableName') tables) k
          where x.id = o.closure_receipt_id and x.branch_id = split_part(p_scope, ':', 2) and k.tables is not null
            and x.total_amount >= g.amount and x.ref_date <= clock_timestamp() and x.ref_date >= g.started
            and not exists (select 1 from pos_open_orders_private.orders t where t.scope = p_scope and t.business_date = p_day
              and lower(t.order_id) = o.payer and x.ref_date < t.order_date)
            and not exists (select 1 from unnest(g.names) n where coalesce(cardinality(pos_open_orders_private.merge_table_tokens_v1(n)), 0) <> 1
              or not ((pos_open_orders_private.merge_table_tokens_v1(n))[1] = any(k.tables)))) then 'link_receipt_invalid' end
      when not exists (select 1 from public.pos_sales_receipts x
          cross join lateral (select pos_open_orders_private.merge_receipt_menu_v2(x.raw_json) menu) b
          where x.id = o.closure_receipt_id and g.same and b.menu is not null and coalesce(x.discount_amount, 0) = 0
            and pos_open_orders_private.merge_zero_v1(x.raw_json->'DiscountAmount')
            and pos_open_orders_private.merge_zero_v1(x.raw_json->'PromotionAmount')
            and pos_open_orders_private.merge_zero_v1(x.raw_json->'PromotionItemsAmount')
            and o.closure_evidence_hash = md5(concat_ws('|', x.id::text, o.payer, x.branch_id, x.business_date::text,
              trim_scale(x.total_amount)::text, b.menu::text, g.members::text))) then 'receipt_content_changed'
      end reason
    from o cross join g
  )
  select jsonb_build_object('reason', j.reason, 'receiptId', j.closure_receipt_id, 'mergedIntoOrderId', j.closure_merged_into_order_id,
    'closureConfirmedAt', j.closure_confirmed_at, 'evidenceHash', j.closure_evidence_hash,
    'receiptState', (select jsonb_build_object('paymentStatus', x.payment_status, 'isCanceled', x.is_canceled)
      from public.pos_sales_receipts x where x.id = j.closure_receipt_id),
    'activeReceiptIds', coalesce((select jsonb_agg(a.id order by a.id) from a cross join g
      where a.order_id = j.payer or a.order_id = j.order_id or g.members ? a.order_id), '[]'::jsonb))
  from judged j where j.reason is not null
$$;
alter function pos_open_orders_private.closure_void_v1(text, date, text) owner to postgres;
revoke all on function pos_open_orders_private.closure_void_v1(text, date, text) from public, anon, authenticated, service_role;

create or replace function pos_open_orders_private.commit_quarantine_v1(p_run_id uuid, p_owner_token uuid, p_manifest jsonb, p_orders jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r pos_open_orders_private.runs%rowtype;
  v_previous jsonb; v_payload jsonb := '[]'::jsonb; v_order jsonb; v_old jsonb; v_entry jsonb;
  v_restore jsonb := '[]'::jsonb; v_audit jsonb := '[]'::jsonb; v_ids jsonb := '[]'::jsonb;
  v_count integer; v_result jsonb; v_now timestamptz;
  v_void jsonb := '{}'::jsonb; v_lock_timeout text := current_setting('lock_timeout');
begin
  if p_run_id is null or p_owner_token is null then raise exception 'open_orders_run_conflict' using errcode = '22023'; end if;
  if p_orders is null or p_manifest is null then raise exception 'open_orders_payload_invalid' using errcode = '22023'; end if;
  select * into r from pos_open_orders_private.runs where id = p_run_id;
  if not found or r.owner_token is distinct from p_owner_token then raise exception 'open_orders_run_conflict' using errcode = '22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended('pos_open_orders:' || r.scope, 0));
  select * into r from pos_open_orders_private.runs where id = p_run_id for update;
  if jsonb_typeof(p_orders) is distinct from 'array' or jsonb_typeof(p_manifest) is distinct from 'object' then
    raise exception 'open_orders_payload_invalid' using errcode = '22023';
  end if;
  select count(*)::integer into v_count from jsonb_array_elements(p_orders) x where x ? 'quarantineReason';
  -- The manifest must state exactly what the payload quarantines (absent means none).
  if coalesce(p_manifest->'quarantinedCount', '0'::jsonb) is distinct from to_jsonb(v_count) then
    raise exception 'open_orders_payload_invalid' using errcode = '22023';
  end if;
  -- Endings proven earlier that this payload carries or gives up: judged again here, by the receipts
  -- themselves, under the locks commit_merge_v1 takes. The caller never decides this.
  if r.status = 'collecting' and r.lease_until > clock_timestamp()
    and exists (select 1 from jsonb_array_elements(p_orders) x join pos_open_orders_private.orders o
      on o.scope = r.scope and o.business_date = r.business_date and o.order_id = x->>'orderId' and o.closure_receipt_id is not null
      where x ? 'quarantineReason' or jsonb_typeof(x->'closureMergedIntoOrderId') = 'string') then
    if current_setting('transaction_isolation') <> 'read committed' then
      raise exception 'open_orders_vanished' using errcode = '55000', detail = 'receipt_evidence_requires_read_committed';
    end if;
    perform set_config('lock_timeout', '10s', true);
    begin
      lock table public.pos_sales_receipts in share mode;
    exception when lock_not_available then
      raise exception 'open_orders_vanished' using errcode = '55000';
    end;
    perform set_config('lock_timeout', v_lock_timeout, true);
    select coalesce(jsonb_object_agg(e.order_id, e.void), '{}'::jsonb) into v_void from (
      select o.order_id, pos_open_orders_private.closure_void_v1(r.scope, r.business_date, o.order_id) void
      from jsonb_array_elements(p_orders) x join pos_open_orders_private.orders o
        on o.scope = r.scope and o.business_date = r.business_date and o.order_id = x->>'orderId' and o.closure_receipt_id is not null
      where x ? 'quarantineReason'
        -- Resent as still merged by the same receipt. A verified link is rechecked by commit_merge_v1
        -- itself and returns to its pending link, never to quarantine.
        or (jsonb_typeof(x->'closureMergedIntoOrderId') = 'string' and x->>'closureReceiptId' = o.closure_receipt_id::text
          and lower(btrim(x->>'closureMergedIntoOrderId')) = lower(o.closure_merged_into_order_id)
          and o.merge_target_order_id is distinct from o.closure_merged_into_order_id)) e
      where e.void is not null;
    v_count := v_count + (select count(*)::integer from jsonb_array_elements(p_orders) x
      where not x ? 'quarantineReason' and v_void ? (x->>'orderId'));
  end if;
  -- Replay, lease loss and ordinary full snapshots: the unchanged commit decides.
  if v_count = 0 or r.status <> 'collecting' or r.lease_until <= clock_timestamp() then
    return pos_open_orders_private.commit_merge_v1(p_run_id, p_owner_token, p_manifest, p_orders);
  end if;
  -- Same bound as the collector's vanished re-read limit.
  if v_count > 20 then raise exception 'open_orders_vanished' using errcode = '55000', detail = 'quarantine_limit'; end if;
  v_previous := pos_open_orders_private.read_v1(r.scope, r.business_date)->'orders';

  for v_order in select value from jsonb_array_elements(p_orders) loop
    if v_order ? 'quarantineReason' or v_void ? (v_order->>'orderId') then
      if v_order ? 'quarantineReason' and (jsonb_typeof(v_order->'quarantineReason') is distinct from 'string' or v_order->>'quarantineReason' <> 'vanished_unconfirmed'
        or jsonb_typeof(v_order->'orderId') is distinct from 'string'
        or coalesce(jsonb_typeof(v_order->'closureReceiptId'), 'null') <> 'null'
        or coalesce(jsonb_typeof(v_order->'closureMergedIntoOrderId'), 'null') <> 'null') then
        raise exception 'open_orders_payload_invalid' using errcode = '22023';
      end if;
      v_old := null;
      select value into v_old from jsonb_array_elements(v_previous) where value->>'orderId' = v_order->>'orderId';
      -- Only an order this date's current snapshot holds as unfinished and not already
      -- closed by receipt/merge evidence that still holds may be quarantined.
      if v_old is null or v_old->>'statusClass' not in ('open', 'unknown') or v_old->>'status' = '5'
        or (v_old->>'closureReceiptId' is not null or v_old->>'closureMergedIntoOrderId' is not null)
          and not v_void ? (v_old->>'orderId') then
        raise exception 'open_orders_vanished' using errcode = '55000', detail = 'quarantine_member_invalid';
      end if;
      v_now := clock_timestamp();
      v_ids := v_ids || to_jsonb(v_old->>'orderId');
      v_restore := v_restore || jsonb_build_array(jsonb_build_object('orderId', v_old->>'orderId',
        'observedAt', v_old->>'providerObservedAt', 'quarantinedAt', coalesce(v_old->>'quarantinedAt', v_now::text)));
      v_audit := v_audit || jsonb_build_array(jsonb_build_object('orderId', v_old->>'orderId', 'reason', 'vanished_unconfirmed',
        'quarantinedAt', coalesce(v_old->>'quarantinedAt', v_now::text), 'carried', v_old->>'quarantinedAt' is not null,
        'confirmedAt', v_now, 'previousOrder', v_old)
        || case when v_void ? (v_old->>'orderId') then jsonb_build_object('releasedClosure', v_void->(v_old->>'orderId')) else '{}'::jsonb end);
      -- Preserved provider facts only: caller-supplied header/status/lines are never stored.
      v_order := v_old - 'quarantinedAt' - 'quarantineReason'
        || jsonb_build_object('closureReceiptId', null, 'closureMergedIntoOrderId', null, 'closureConfirmedAt', null);
    end if;
    v_payload := v_payload || jsonb_build_array(v_order);
  end loop;
  -- A quarantined order is not a surviving merge target (that needs a current listing).
  if exists (select 1 from jsonb_array_elements(p_orders) x
      where jsonb_typeof(x->'closureMergedIntoOrderId') = 'string' and v_ids ? lower(btrim(x->>'closureMergedIntoOrderId'))) then
    raise exception 'open_orders_vanished' using errcode = '55000', detail = 'quarantine_merge_target';
  end if;

  v_result := pos_open_orders_private.commit_merge_v1(p_run_id, p_owner_token, p_manifest, v_payload);
  for v_entry in select value from jsonb_array_elements(v_restore) loop
    update pos_open_orders_private.orders set observed_at = (v_entry->>'observedAt')::timestamptz,
      quarantined_at = (v_entry->>'quarantinedAt')::timestamptz, quarantine_reason = 'vanished_unconfirmed'
      where scope = r.scope and business_date = r.business_date and order_id = v_entry->>'orderId';
    if not found then raise exception 'open_orders_payload_invalid' using errcode = '22023'; end if;
  end loop;
  update pos_open_orders_private.runs set manifest = manifest || jsonb_build_object('quarantinedOrders', v_audit) where id = r.id;
  if r.lease_until <= clock_timestamp() then raise exception 'open_orders_lease_lost' using errcode = '55000'; end if;
  return v_result || jsonb_build_object('quarantined', v_count);
end $$;

-- Links: only the reopening of a closed link changes (see v_void).
create or replace function pos_open_orders_private.commit_v1(p_run_id uuid, p_owner_token uuid, p_manifest jsonb, p_orders jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r pos_open_orders_private.runs%rowtype;
  v_previous jsonb; v_payload jsonb := '[]'::jsonb; v_order jsonb; v_old jsonb; v_target jsonb; v_target_old jsonb;
  v_links jsonb := '[]'::jsonb; v_history jsonb; v_group record; v_new jsonb; v_carried jsonb; v_m jsonb;
  v_tables text[]; v_old_tables text[]; v_new_tables text[]; v_result jsonb; v_now timestamptz; v_entry jsonb;
  v_void jsonb := '{}'::jsonb; v_lock_timeout text := current_setting('lock_timeout');
begin
  select * into r from pos_open_orders_private.runs where id = p_run_id;
  -- Unknown run, malformed payload, nothing linked now or before: the unchanged commit decides.
  if not found or p_orders is null or jsonb_typeof(p_orders) is distinct from 'array' then
    return pos_open_orders_private.commit_last_table_v1(p_run_id, p_owner_token, p_manifest, p_orders);
  end if;
  if not exists (select 1 from jsonb_array_elements(p_orders) x where x ? 'mergeTargetOrderId')
    and not exists (select 1 from pos_open_orders_private.orders o
      where o.scope = r.scope and o.business_date = r.business_date and o.merge_target_order_id is not null) then
    return pos_open_orders_private.commit_last_table_v1(p_run_id, p_owner_token, p_manifest, p_orders);
  end if;
  -- Same writer lock the inner commits take (re-entrant).
  perform pg_advisory_xact_lock(hashtextextended('pos_open_orders:' || r.scope, 0));
  select * into r from pos_open_orders_private.runs where id = p_run_id for update;
  -- Replay, owner conflict and lease loss: the unchanged commit decides (and raises).
  if r.owner_token is distinct from p_owner_token or r.status <> 'collecting' or r.lease_until <= clock_timestamp()
    or p_manifest is null or jsonb_typeof(p_manifest) is distinct from 'object' then
    return pos_open_orders_private.commit_last_table_v1(p_run_id, p_owner_token, p_manifest, p_orders);
  end if;
  v_previous := pos_open_orders_private.read_v1(r.scope, r.business_date)->'orders';
  select coalesce(jsonb_agg(value), '[]'::jsonb) into v_history from jsonb_array_elements(v_previous) where value->>'mergeTargetOrderId' is not null;
  -- Links closed by a receipt: judged again by the current receipts under commit_merge_v1's lock. When
  -- that ending no longer holds, the order only loses the closure and keeps its link (payment confirmation).
  if exists (select 1 from jsonb_array_elements(p_orders) x join jsonb_array_elements(v_history) o on o->>'orderId' = x->>'orderId'
      where o->>'closureReceiptId' is not null) then
    if current_setting('transaction_isolation') <> 'read committed' then
      raise exception 'open_orders_vanished' using errcode = '55000', detail = 'receipt_evidence_requires_read_committed';
    end if;
    perform set_config('lock_timeout', '10s', true);
    begin
      lock table public.pos_sales_receipts in share mode;
    exception when lock_not_available then
      raise exception 'open_orders_vanished' using errcode = '55000';
    end;
    perform set_config('lock_timeout', v_lock_timeout, true);
    select coalesce(jsonb_object_agg(e.id, e.void), '{}'::jsonb) into v_void from (
      select o->>'orderId' id, pos_open_orders_private.closure_void_v1(r.scope, r.business_date, o->>'orderId') void
      from jsonb_array_elements(p_orders) x join jsonb_array_elements(v_history) o on o->>'orderId' = x->>'orderId'
      where o->>'closureReceiptId' is not null and o->>'mergeTargetOrderId' = o->>'closureMergedIntoOrderId') e
      where e.void is not null;
    -- Resent as still closed by that very receipt.
    select jsonb_agg(case when v_void ? (x.value->>'orderId') and jsonb_typeof(x.value->'closureMergedIntoOrderId') = 'string'
        and x.value->>'closureReceiptId' = v_void->(x.value->>'orderId')->>'receiptId' and not x.value ? 'quarantineReason'
        then x.value || jsonb_build_object('closureReceiptId', null, 'closureMergedIntoOrderId', null,
          'mergeTargetOrderId', v_void->(x.value->>'orderId')->>'mergedIntoOrderId')
        else x.value end order by x.ordinality) into p_orders from jsonb_array_elements(p_orders) with ordinality x;
  end if;

  if exists (select 1 from jsonb_array_elements(p_orders) x where x ? 'mergeTargetOrderId' and (
      jsonb_typeof(x->'mergeTargetOrderId') is distinct from 'string' or jsonb_typeof(x->'orderId') is distinct from 'string'
      or x ? 'quarantineReason' or coalesce(jsonb_typeof(x->'closureReceiptId'), 'null') <> 'null'
      or coalesce(jsonb_typeof(x->'closureMergedIntoOrderId'), 'null') <> 'null'
      or lower(btrim(x->>'mergeTargetOrderId')) = x->>'orderId')) then
    raise exception 'open_orders_payload_invalid' using errcode = '22023';
  end if;
  if (select count(distinct x->>'orderId') from jsonb_array_elements(p_orders) x) <> jsonb_array_length(p_orders) then
    raise exception 'open_orders_payload_invalid' using errcode = '22023';
  end if;

  for v_group in
    select lower(btrim(x->>'mergeTargetOrderId')) target, jsonb_agg(x->>'orderId' order by x->>'orderId') members
    from jsonb_array_elements(p_orders) x where x ? 'mergeTargetOrderId' group by 1
  loop
    -- The target: a plain row of this payload (not linked, merged away or quarantined itself).
    v_target := null;
    select value into v_target from jsonb_array_elements(p_orders) where value->>'orderId' = v_group.target;
    if v_target is null or v_target ? 'mergeTargetOrderId' or v_target ? 'quarantineReason'
      or jsonb_typeof(v_target->'closureMergedIntoOrderId') = 'string' then
      raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merge_target_invalid';
    end if;
    -- Members: unfinished rows of this date's snapshot, never quarantined/closed, one single table.
    if exists (select 1 from jsonb_array_elements_text(v_group.members) id where not exists (
        select 1 from jsonb_array_elements(v_previous) o where o->>'orderId' = id
          and o->>'statusClass' in ('open', 'unknown') and o->>'status' is distinct from '5'
          and o->>'quarantinedAt' is null and jsonb_typeof(o->'lines') = 'array'
          -- A link closed by this target's receipt reopens only when that ending no longer holds
          -- (closure_void_v1 above: canceled, unpaid, duplicated, edited or an own bill): payment confirmation.
          and (o->>'closureReceiptId' is null or (o->>'mergeTargetOrderId' is not null
            and lower(btrim(o->>'closureMergedIntoOrderId')) = v_group.target
            and v_void ? (o->>'orderId')))
          and cardinality(pos_open_orders_private.merge_table_tokens_v1(o->>'tableName')) = 1
          and (o->>'mergeTargetOrderId' is null or lower(btrim(o->>'mergeTargetOrderId')) = v_group.target))) then
      raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merge_member_invalid';
    end if;
    select coalesce(jsonb_agg(o) filter (where o->>'mergeTargetOrderId' is null), '[]'::jsonb),
        coalesce(jsonb_agg(o) filter (where o->>'mergeTargetOrderId' is not null), '[]'::jsonb)
      into v_new, v_carried
      from jsonb_array_elements(v_previous) o where v_group.members ? (o->>'orderId');
    -- Carried links, as ONE group per target: target still open with every member's table and the
    -- members' SUMMED menu inside its menu (two members with the same item need both quantities),
    -- or a payment candidate. Never checked member by member.
    if jsonb_array_length(v_carried) > 0 and not coalesce(case when jsonb_typeof(v_target->'lines') = 'array' then
        v_target->>'statusClass' in ('open', 'unknown') and v_target->>'status' is distinct from '5'
        and not exists (select 1 from jsonb_array_elements(v_carried) m
          where not ((pos_open_orders_private.merge_table_tokens_v1(m->>'tableName'))[1]
            = any(coalesce(pos_open_orders_private.merge_table_tokens_v1(v_target->>'tableName'), '{}'::text[]))))
        and pos_open_orders_private.merge_menu_within_v1(pos_open_orders_private.merge_order_menu_v2(v_carried),
          pos_open_orders_private.merge_order_menu_v2(jsonb_build_array(v_target)))
      else v_target->>'status' = '4' end, false) then
      raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merge_link_invalid';
    end if;
    -- New links: re-verified from the previous snapshot and this payload only.
    if jsonb_array_length(v_new) > 0 then
      v_tables := pos_open_orders_private.merge_table_tokens_v1(v_target->>'tableName');
      select pos_open_orders_private.merge_table_tokens_v1(string_agg((pos_open_orders_private.merge_table_tokens_v1(m->>'tableName'))[1], ','))
        into v_new_tables from jsonb_array_elements(v_new) m;
      v_target_old := null;
      select value into v_target_old from jsonb_array_elements(v_previous) where value->>'orderId' = v_group.target;
      if jsonb_typeof(v_target->'lines') is distinct from 'array' or coalesce(v_target->>'statusClass' not in ('open', 'unknown'), true)
        or v_target->>'status' = '5' or coalesce(cardinality(v_tables), 0) < 2
        or v_new_tables is null or cardinality(v_new_tables) <> jsonb_array_length(v_new) or not (v_new_tables <@ v_tables) then
        raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merge_link_tables';
      end if;
      if v_target_old is not null then
        -- B: an existing order newly adds the members' tables and exactly their menus.
        v_old_tables := pos_open_orders_private.merge_table_tokens_v1(v_target_old->>'tableName');
        if coalesce((v_target_old->>'orderDate')::timestamptz is distinct from (v_target->>'orderDate')::timestamptz
          or v_target_old->>'statusClass' not in ('open', 'unknown') or v_target_old->>'status' = '5'
          or jsonb_typeof(v_target_old->'lines') is distinct from 'array'
          or v_target_old->>'closureReceiptId' is not null or v_target_old->>'quarantinedAt' is not null
          or v_target_old->>'mergeTargetOrderId' is not null
          or v_old_tables is null or not (v_old_tables <@ v_tables) or v_new_tables && v_old_tables
          or pos_open_orders_private.merge_order_menu_v2(jsonb_build_array(v_target_old) || v_new)
            is distinct from pos_open_orders_private.merge_order_menu_v2(jsonb_build_array(v_target))
          or pos_open_orders_private.merge_order_menu_v2(jsonb_build_array(v_target)) is null
          or (v_target_old->>'totalAmount')::numeric + (select sum((m->>'totalAmount')::numeric) from jsonb_array_elements(v_new) m)
            is distinct from (v_target->>'totalAmount')::numeric, true) then
          raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merge_link_mismatch';
        end if;
      else
        -- C: a new order is exactly >= 2 vanished orders, one per table, started after them.
        if coalesce(jsonb_array_length(v_carried) > 0 or jsonb_array_length(v_new) < 2 or v_new_tables is distinct from v_tables
          or pos_open_orders_private.merge_order_menu_v2(v_new) is distinct from pos_open_orders_private.merge_order_menu_v2(jsonb_build_array(v_target))
          or pos_open_orders_private.merge_order_menu_v2(v_new) is null
          or (select sum((m->>'totalAmount')::numeric) from jsonb_array_elements(v_new) m) is distinct from (v_target->>'totalAmount')::numeric
          or exists (select 1 from jsonb_array_elements(v_new) m where (m->>'orderDate')::timestamptz > (v_target->>'orderDate')::timestamptz), true) then
          raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merge_link_mismatch';
        end if;
      end if;
      -- No other order that vanished in this run (quarantined, receipt-closed or linked elsewhere)
      -- sat on a newly merged table: which one merged would be ambiguous.
      if exists (select 1 from jsonb_array_elements(p_orders) x join jsonb_array_elements(v_previous) o on o->>'orderId' = x->>'orderId'
          where not (v_group.members ? (x->>'orderId'))
            and (x ? 'quarantineReason' or x->>'closureReceiptId' is not null or x ? 'mergeTargetOrderId')
            and o->>'quarantinedAt' is null and o->>'mergeTargetOrderId' is null and o->>'closureReceiptId' is null
            and o->>'closureMergedIntoOrderId' is null
            and coalesce(pos_open_orders_private.merge_table_tokens_v1(o->>'tableName'), '{}'::text[]) && v_new_tables) then
        raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merge_link_ambiguous';
      end if;
    end if;
    v_now := clock_timestamp();
    for v_m in select value from jsonb_array_elements(v_new || v_carried) loop
      v_links := v_links || jsonb_build_array(jsonb_build_object('orderId', v_m->>'orderId', 'target', v_group.target,
        'linkedAt', coalesce(v_m->>'mergeLinkedAt', v_now::text), 'table', coalesce(v_m->>'mergeTargetTable', v_target->>'tableName'),
        'observedAt', v_m->>'providerObservedAt', 'carried', v_m->>'mergeTargetOrderId' is not null)
        || case when v_void ? (v_m->>'orderId') then jsonb_build_object('releasedClosure', v_void->(v_m->>'orderId')) else '{}'::jsonb end);
    end loop;
  end loop;

  for v_order in select value from jsonb_array_elements(p_orders) loop
    if v_order ? 'mergeTargetOrderId' then
      select value into v_old from jsonb_array_elements(v_previous) where value->>'orderId' = v_order->>'orderId';
      -- Preserved provider facts only: caller-supplied header/status/lines are never stored.
      v_order := v_old - 'mergeTargetOrderId' - 'mergeLinkedAt' - 'mergeTargetTable' - 'quarantinedAt' - 'quarantineReason'
        || jsonb_build_object('closureReceiptId', null, 'closureMergedIntoOrderId', null, 'closureConfirmedAt', null);
    end if;
    v_payload := v_payload || jsonb_build_array(v_order);
  end loop;

  v_result := pos_open_orders_private.commit_last_table_v1(p_run_id, p_owner_token,
    case when jsonb_array_length(v_links) > 0 then p_manifest || jsonb_build_object('mergeLinks', v_links) else p_manifest end, v_payload);
  for v_entry in select value from jsonb_array_elements(v_links) loop
    update pos_open_orders_private.orders set observed_at = (v_entry->>'observedAt')::timestamptz,
      merge_target_order_id = v_entry->>'target', merge_linked_at = (v_entry->>'linkedAt')::timestamptz,
      merge_target_table = v_entry->>'table'
      where scope = r.scope and business_date = r.business_date and order_id = v_entry->>'orderId'
        and closure_receipt_id is null and quarantined_at is null;
    if not found then raise exception 'open_orders_payload_invalid' using errcode = '22023'; end if;
  end loop;
  -- A link closed by its target's receipt keeps the link as history of the same merge.
  update pos_open_orders_private.orders o set merge_target_order_id = h.value->>'mergeTargetOrderId',
      merge_linked_at = (h.value->>'mergeLinkedAt')::timestamptz, merge_target_table = h.value->>'mergeTargetTable'
    from jsonb_array_elements(v_history) h
    where o.scope = r.scope and o.business_date = r.business_date and o.order_id = h.value->>'orderId'
      and o.merge_target_order_id is null and o.closure_merged_into_order_id = h.value->>'mergeTargetOrderId';
  if r.lease_until <= clock_timestamp() then raise exception 'open_orders_lease_lost' using errcode = '55000'; end if;
  return v_result;
end $$;

-- Tables: a merge whose evidence ended gives no key, timer or paid display, also before the next collection.
create or replace function table_operations_private.merge_receipt_conflict_v1(p_scope text,p_day date,p_receipt bigint)
returns boolean language sql stable set search_path='' as $$
 with closed as (select m.order_id id,lower(m.order_id) order_id,lower(m.closure_merged_into_order_id) target,m.closure_confirmed_at confirmed
   from pos_open_orders_private.orders m where m.scope=p_scope and m.business_date=p_day
    and m.closure_receipt_id=p_receipt and m.closure_merged_into_order_id is not null)
 select exists(select 1 from closed) and (exists(select 1 from (
   select x.id,lower(btrim(x.raw_json->>'OrderId')) order_id,x.status_changed_at changed,
    x.is_canceled is not true and (x.payment_status is null or x.payment_status not in(4,5)) active
   from public.pos_sales_receipts x where x.source='cukcuk' and x.business_date in(p_day,p_day+1)) x
  join closed m on x.order_id in(m.order_id,m.target)
  where x.active and x.id<>p_receipt or x.changed>m.confirmed and (x.id=p_receipt or x.order_id=m.order_id))
  -- The whole merge is judged as one group: any member gives the answer.
  or pos_open_orders_private.closure_void_v1(p_scope,p_day,(select min(id) from closed)) is not null)
$$;

do $$ begin
  if (select count(*) from (values
      ('pos_open_orders_private.commit_quarantine_v1(uuid,uuid,jsonb,jsonb)', 'bf0366e5c66a04259a1b39fb6d5ae9be', true, 'v'),
      ('pos_open_orders_private.commit_v1(uuid,uuid,jsonb,jsonb)', '494c1b133b77c4b07bbc8ca0b8ce2652', true, 'v'),
      ('table_operations_private.merge_receipt_conflict_v1(text,date,bigint)', '1165d7636b6d5871f1e011ebb19c3cb8', false, 's')) v(signature, body_md5, definer, volatility)
      join pg_proc p on p.oid = to_regprocedure(v.signature)
      where md5(replace(p.prosrc, E'\r\n', E'\n')) = v.body_md5 and p.prosecdef = v.definer and p.provolatile = v.volatility::"char" and p.proconfig @> array['search_path=""']
        and not has_function_privilege('service_role', p.oid, 'EXECUTE') and not has_function_privilege('anon', p.oid, 'EXECUTE')
        and not has_function_privilege('authenticated', p.oid, 'EXECUTE')) <> 3
    or has_function_privilege('service_role', 'pos_open_orders_private.closure_void_v1(text,date,text)', 'EXECUTE')
    or has_function_privilege('anon', 'pos_open_orders_private.closure_void_v1(text,date,text)', 'EXECUTE')
    or has_function_privilege('authenticated', 'pos_open_orders_private.closure_void_v1(text,date,text)', 'EXECUTE') then
    raise exception 'closure_release_postcheck_failed'; end if;
end $$;
commit;
