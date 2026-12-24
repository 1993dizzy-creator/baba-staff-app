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
-- No status is invented and no order or receipt fact is changed. Everything else is unchanged: writer
-- and receipt locks, lease, replay, manifest count, limit of 20, merge proof, links, merge retry,
-- signature, owner and grants. The app needs no change and either order of deployment is safe.
-- Independent of 20261224161754 and 20261224163653; apply after them (file order).
begin;
set local lock_timeout = '5s';

do $$ begin
  if to_regprocedure('pos_open_orders_private.merge_receipt_menu_v2(jsonb)') is null
    or to_regprocedure('pos_open_orders_private.merge_zero_v1(jsonb)') is null then
    raise exception 'closure_release_dependency_missing'; end if;
  if (select md5(replace(p.prosrc, E'\r\n', E'\n')) from pg_proc p
      where p.oid = to_regprocedure('pos_open_orders_private.commit_quarantine_v1(uuid,uuid,jsonb,jsonb)'))
    is distinct from '7e53e5f6119015945380f1798af5d9f0' then
    raise exception 'closure_release_source_mismatch'; end if;
end $$;

-- Null while the stored ending of this order is still proven, otherwise why it is not (audit facts only).
--   closed by its own receipt: that receipt is still the order's single active, paid one.
--   merged: the target's single active, paid receipt is still that one and no order of the group has an
--   active receipt of its own; without a prior link also the unchanged plain bill (evidence hash).
create function pos_open_orders_private.closure_void_v1(p_scope text, p_day date, p_order_id text)
returns jsonb language sql stable set search_path = '' as $$
  with o as (
    select c.*, lower(coalesce(c.closure_merged_into_order_id, c.order_id)) payer
    from pos_open_orders_private.orders c where c.scope = p_scope and c.business_date = p_day and c.order_id = p_order_id
      and c.closure_receipt_id is not null
  ), g as (
    select jsonb_agg(m.order_id order by m.order_id) members, count(distinct m.closure_evidence_hash) = 1 and count(*) = count(m.closure_evidence_hash) same,
      bool_and(m.merge_target_order_id is not distinct from m.closure_merged_into_order_id) linked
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
      when g.linked then null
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

do $$ begin
  if not exists (select 1 from pg_proc p where p.oid = to_regprocedure('pos_open_orders_private.commit_quarantine_v1(uuid,uuid,jsonb,jsonb)')
      and md5(replace(p.prosrc, E'\r\n', E'\n')) = 'bf0366e5c66a04259a1b39fb6d5ae9be' and p.prosecdef and p.provolatile = 'v' and p.proconfig @> array['search_path=""']
      and not has_function_privilege('service_role', p.oid, 'EXECUTE') and not has_function_privilege('anon', p.oid, 'EXECUTE')
      and not has_function_privilege('authenticated', p.oid, 'EXECUTE'))
    or has_function_privilege('service_role', 'pos_open_orders_private.closure_void_v1(text,date,text)', 'EXECUTE')
    or has_function_privilege('anon', 'pos_open_orders_private.closure_void_v1(text,date,text)', 'EXECUTE')
    or has_function_privilege('authenticated', 'pos_open_orders_private.closure_void_v1(text,date,text)', 'EXECUTE') then
    raise exception 'closure_release_postcheck_failed'; end if;
end $$;
commit;
