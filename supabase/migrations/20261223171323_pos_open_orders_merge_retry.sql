-- Read contract 7. One bounded, current-day cohort per collection scope.
-- The member menus remain in the existing quarantined snapshot rows. Only the
-- surviving order's otherwise-lost menu and the complete member set are stored here.
begin;

create table pos_open_orders_private.merge_retry (
  scope text primary key,
  branch_id text not null,
  business_date date not null,
  run_id uuid not null references pos_open_orders_private.runs(id) on delete cascade,
  created_at timestamptz not null default clock_timestamp(),
  version integer not null default 1 check (version = 1),
  target jsonb not null check (jsonb_typeof(target) = 'object' and octet_length(target::text) <= 24576),
  paid_total numeric(18,2) not null check (paid_total >= 0),
  members text[] not null check (cardinality(members) between 1 and 8 and octet_length(members::text) <= 2048),
  tables text[] not null check (cardinality(tables) = cardinality(members) + 1 and octet_length(tables::text) <= 2048)
);
revoke all on table pos_open_orders_private.merge_retry from public, anon, authenticated, service_role;

create function pos_open_orders_private.read_with_merge_retry_v1(p_scope text, p_business_date date)
returns jsonb language sql stable security definer set search_path = '' as $$
  select pos_open_orders_private.read_v1(p_scope, p_business_date)
    || jsonb_build_object('recoveryContractVersion', 7)
    || coalesce((select jsonb_build_object('mergeRetry', jsonb_build_object('target', e.target, 'memberIds', e.members, 'paidTotal', e.paid_total))
      from pos_open_orders_private.merge_retry e
      where e.scope = p_scope and e.business_date = p_business_date
        and e.business_date = public.store_business_date_for_timestamp_v1(statement_timestamp())
        and e.created_at > statement_timestamp() - interval '30 minutes'), '{}'::jsonb)
$$;

-- Called inside the existing commit's writer and receipt locks, after its checks for
-- a single paid receipt, no independent active member receipts and a plain receipt.
-- Never consult the caller for historical target data or select a subset of the cohort.
create function pos_open_orders_private.merge_retry_target_v1(
  p_run pos_open_orders_private.runs, p_target_id text, p_members jsonb,
  p_previous jsonb, p_orders jsonb, p_receipt public.pos_sales_receipts)
returns jsonb language sql volatile set search_path = '' as $$
  select e.target
  from pos_open_orders_private.merge_retry e
  join lateral (select x as row from jsonb_array_elements(p_previous) x where x->>'orderId' = p_target_id) prev on true
  join lateral (select x as row from jsonb_array_elements(p_orders) x where x->>'orderId' = p_target_id) curr on true
  where e.scope = p_run.scope and e.branch_id = p_run.branch_id and e.business_date = p_run.business_date
    and e.created_at > clock_timestamp() - interval '30 minutes'
    and e.business_date = public.store_business_date_for_timestamp_v1(clock_timestamp())
    and e.target->>'orderId' = p_target_id and to_jsonb(e.members) = p_members
    and prev.row->>'status' = '4' and prev.row->'lines' = 'null'::jsonb
    and curr.row->>'status' = '4' and curr.row->'lines' = 'null'::jsonb
    and (prev.row->>'totalAmount')::numeric = e.paid_total and (curr.row->>'totalAmount')::numeric = e.paid_total
    and (prev.row->>'orderDate')::timestamptz = (e.target->>'orderDate')::timestamptz
    and (curr.row->>'orderDate')::timestamptz = (e.target->>'orderDate')::timestamptz
    and (coalesce(curr.row->>'tableName', '') = ''
      or pos_open_orders_private.merge_table_tokens_v1(curr.row->>'tableName') = e.tables)
    and prev.row->>'quarantinedAt' is null and prev.row->>'closureReceiptId' is null
    and curr.row->>'closureReceiptId' is null
    and not exists (select 1 from jsonb_array_elements(p_orders) x
      where x->>'statusClass' in ('open', 'unknown') and x->>'status' is distinct from '5'
        and x->>'closureReceiptId' is null and not (x->>'orderId' = any(e.members))
        and pos_open_orders_private.merge_table_tokens_v1(x->>'tableName') && e.tables)
    and to_jsonb(e.members) = (select jsonb_agg(x->>'orderId' order by x->>'orderId')
      from jsonb_array_elements(p_previous) x where x->>'quarantinedAt' is not null and x->>'mergeTargetOrderId' is null)
    and p_receipt.business_date = e.business_date and p_receipt.is_canceled = false
    and pos_open_orders_private.merge_table_tokens_v1(p_receipt.raw_json->>'TableName') = e.tables
    and p_receipt.ref_date <= clock_timestamp()
    and public.store_business_date_for_timestamp_v1(p_receipt.ref_date) = e.business_date
    and p_receipt.ref_date >= (select max((x->>'orderDate')::timestamptz)
      from jsonb_array_elements(jsonb_build_array(e.target) || p_previous) x
      where x->>'orderId' = any(e.members) or x->>'orderId' = p_target_id)
    and not exists (
      select 1 from public.pos_sales_receipts other
      where other.source = 'cukcuk' and other.branch_id = e.branch_id and other.business_date = e.business_date
        and other.id <> p_receipt.id and other.payment_status = 3 and other.is_canceled is not true
        and pos_open_orders_private.merge_table_tokens_v1(other.raw_json->>'TableName') && e.tables
        and (other.ref_date is null or other.ref_date >= (select min((x->>'orderDate')::timestamptz)
          from jsonb_array_elements(jsonb_build_array(e.target) || p_previous) x
          where x->>'orderId' = any(e.members) or x->>'orderId' = p_target_id)))
$$;

-- Capture exclusively from a recent, complete previous committed snapshot and the
-- transitions approved by the regular commit. No receipt or history supplied by the
-- caller can become stored evidence. Ambiguous cohorts simply get no retry.
create function pos_open_orders_private.capture_merge_retry_v1(
  p_run pos_open_orders_private.runs, p_previous jsonb, p_orders jsonb)
returns void language plpgsql set search_path = '' as $$
declare
  v_members jsonb;
  v_member_ids text[];
  v_targets jsonb;
  v_target jsonb;
  v_tables text[];
begin
  select array_agg(x->>'orderId' order by x->>'orderId') into v_member_ids
    from jsonb_array_elements(p_orders) x where x->>'quarantineReason' = 'vanished_unconfirmed';
  if coalesce(cardinality(v_member_ids), 0) not between 1 and 8 or octet_length(v_member_ids::text) > 2048 then return; end if;

  select jsonb_agg(x) into v_members from jsonb_array_elements(p_previous) x
    where x->>'orderId' = any(v_member_ids) and x->>'statusClass' in ('open', 'unknown')
      and x->>'status' is distinct from '5' and x->>'quarantinedAt' is null
      and x->>'closureReceiptId' is null and x->>'mergeTargetOrderId' is null
      and cardinality(pos_open_orders_private.merge_table_tokens_v1(x->>'tableName')) = 1
      and (x->>'providerObservedAt')::timestamptz >= p_run.started_at - interval '10 minutes'
      and jsonb_array_length(coalesce(nullif(x->'lines', 'null'::jsonb), '[]'::jsonb)) between 1 and 64;
  if coalesce(jsonb_array_length(v_members), 0) <> cardinality(v_member_ids) then return; end if;

  -- Count all first transitions before checking menu or table suitability.
  select jsonb_agg(old) into v_targets from jsonb_array_elements(p_previous) old
    join jsonb_array_elements(p_orders) curr on curr->>'orderId' = old->>'orderId'
    where old->>'status' is distinct from '4' and curr->>'status' = '4';
  if coalesce(jsonb_array_length(v_targets), 0) <> 1 then return; end if;
  v_target := v_targets->0;
  if not coalesce(v_target->>'status' in ('1', '3') and v_target->>'statusClass' = 'open'
    and v_target->>'quarantinedAt' is null and v_target->>'closureReceiptId' is null and v_target->>'mergeTargetOrderId' is null
    and cardinality(pos_open_orders_private.merge_table_tokens_v1(v_target->>'tableName')) = 1
    and (v_target->>'providerObservedAt')::timestamptz >= p_run.started_at - interval '10 minutes'
    and jsonb_array_length(coalesce(nullif(v_target->'lines', 'null'::jsonb), '[]'::jsonb)) between 1 and 64
    and pos_open_orders_private.merge_order_menu_v2(jsonb_build_array(v_target)) <> '[]'::jsonb, false) then return; end if;
  if exists (select 1 from jsonb_array_elements(v_members) x
    where coalesce(pos_open_orders_private.merge_order_menu_v2(jsonb_build_array(x)), '[]'::jsonb) = '[]'::jsonb) then return; end if;

  select pos_open_orders_private.merge_table_tokens_v1(string_agg(x->>'tableName', ',')) into v_tables
    from jsonb_array_elements(jsonb_build_array(v_target) || v_members) x;
  if v_tables is null or cardinality(v_tables) <> cardinality(v_member_ids) + 1 or octet_length(v_tables::text) > 2048
    or not exists (select 1 from jsonb_array_elements(p_orders) x
      where x->>'orderId' = v_target->>'orderId' and x->'lines' = 'null'::jsonb
        and (x->>'orderDate')::timestamptz = (v_target->>'orderDate')::timestamptz
        and (coalesce(x->>'tableName', '') = '' or pos_open_orders_private.merge_table_tokens_v1(x->>'tableName') = v_tables)
        and x->>'closureReceiptId' is null)
    or exists (select 1 from jsonb_array_elements(p_orders) x
      where x->>'statusClass' in ('open', 'unknown') and x->>'status' is distinct from '5'
        and x->>'closureReceiptId' is null and not (x->>'orderId' = any(v_member_ids))
        and pos_open_orders_private.merge_table_tokens_v1(x->>'tableName') && v_tables) then return; end if;

  -- Keep only fields read by the plain-menu proof. The existing snapshot owns member rows.
  v_target := jsonb_build_object('orderId', v_target->'orderId', 'orderDate', v_target->'orderDate',
    'tableName', v_target->'tableName', 'status', v_target->'status', 'statusClass', v_target->'statusClass',
    'providerObservedAt', v_target->'providerObservedAt', 'businessDate', v_target->'businessDate', 'totalAmount', v_target->'totalAmount',
    'lines', (select jsonb_agg(jsonb_build_object('itemId', l->'itemId', 'itemName', l->'itemName',
      'quantity', l->'quantity', 'price', l->'price', 'amount', l->'amount', 'isOption', l->'isOption',
      'isOrphanOption', l->'isOrphanOption', 'parentDetailId', l->'parentDetailId', 'additionId', l->'additionId',
      'isCanceled', l->'isCanceled')) from jsonb_array_elements(v_target->'lines') l));
  if octet_length(v_target::text) > 24576 then return; end if;
  insert into pos_open_orders_private.merge_retry(scope, branch_id, business_date, run_id, target, paid_total, members, tables)
    select p_run.scope, p_run.branch_id, p_run.business_date, p_run.id, v_target, o.total_amount, v_member_ids, v_tables
    from pos_open_orders_private.orders o where o.scope = p_run.scope and o.business_date = p_run.business_date
      and o.order_id = v_target->>'orderId';
end $$;

-- Contract 6 commit body retained. Contract 7 can supply the missing target menu
-- only inside the existing, locked, non-linked exact proof branch.
create or replace function pos_open_orders_private.commit_merge_v1(p_run_id uuid, p_owner_token uuid, p_manifest jsonb, p_orders jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r pos_open_orders_private.runs%rowtype;
  v_previous jsonb; v_payload jsonb := '[]'::jsonb; v_order jsonb; v_old jsonb;
  v_restore jsonb := '[]'::jsonb; v_entry jsonb; v_receipt_id bigint;
  v_active_count integer; v_paid_id bigint; v_result jsonb; v_now timestamptz;
  v_lock_timeout text := current_setting('lock_timeout');
  v_receipt_audit jsonb := '[]'::jsonb; v_cancel_audit jsonb := '[]'::jsonb;
  v_locked boolean := false; v_group record; v_merges jsonb := '{}'::jsonb; v_target_old jsonb;
  v_receipt public.pos_sales_receipts%rowtype; v_receipt_menu jsonb; v_hash text; v_carried boolean; v_group_orders jsonb;
  v_member_orders jsonb; v_tables text[]; v_link boolean; v_retry_target jsonb;
begin
  if p_run_id is null or p_owner_token is null then raise exception 'open_orders_run_conflict' using errcode = '22023'; end if;
  if p_orders is null or p_manifest is null then raise exception 'open_orders_payload_invalid' using errcode = '22023'; end if;
  select * into r from pos_open_orders_private.runs where id = p_run_id;
  if not found or r.owner_token is distinct from p_owner_token then raise exception 'open_orders_run_conflict' using errcode = '22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended('pos_open_orders:' || r.scope, 0));
  select * into r from pos_open_orders_private.runs where id = p_run_id for update;
  if r.status = 'committed' then
    return pos_open_orders_private.commit_snapshot_v1(p_run_id, p_owner_token, p_manifest, p_orders);
  end if;
  v_now := clock_timestamp();
  if r.status <> 'collecting' or r.lease_until <= v_now then raise exception 'open_orders_lease_lost' using errcode = '55000'; end if;
  if jsonb_typeof(p_orders) is distinct from 'array' or jsonb_typeof(p_manifest) is distinct from 'object'
    or exists (select 1 from jsonb_array_elements(p_orders) x where x->>'businessDate' is distinct from r.business_date::text)
    or (select count(distinct x->>'orderId') from jsonb_array_elements(p_orders) x) <> jsonb_array_length(p_orders) then
    raise exception 'open_orders_payload_invalid' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_orders) x
      where (x ? 'closureMergedIntoOrderId' and jsonb_typeof(x->'closureMergedIntoOrderId') not in ('string', 'null'))
        or (jsonb_typeof(x->'closureMergedIntoOrderId') = 'string' and x->>'closureReceiptId' is null)) then
    raise exception 'open_orders_payload_invalid' using errcode = '22023';
  end if;
  v_previous := pos_open_orders_private.read_v1(r.scope, r.business_date)->'orders';

  -- Retain already observed Status 5, including old rows still classified unknown.
  -- Do not make the unchanged old vanished guard ignore an unverified order.
  for v_old in select value from jsonb_array_elements(v_previous) loop
    if v_old->>'status' = '5' and not exists (
      select 1 from jsonb_array_elements(p_orders) x where x->>'orderId' = v_old->>'orderId') then
      v_payload := v_payload || jsonb_build_array(v_old || jsonb_build_object('statusClass', 'canceled', 'closureReceiptId', null));
      v_restore := v_restore || jsonb_build_array(jsonb_build_object('orderId', v_old->>'orderId', 'observedAt', v_old->>'providerObservedAt'));
      v_cancel_audit := v_cancel_audit || jsonb_build_array(jsonb_build_object('orderId', v_old->>'orderId',
        'providerStatus', 5, 'providerObservedAt', v_old->>'providerObservedAt'));
    end if;
  end loop;

  -- Merged-order groups. One receipt proves at most one group with one surviving target;
  -- it can never also be single-order proof. Verified once per commit, independent of
  -- any caller-supplied header/status/lines.
  for v_group in
    select x->>'closureReceiptId' receipt_text,
      count(*) filter (where jsonb_typeof(x->'closureMergedIntoOrderId') = 'string') merged_count, count(*) total_count,
      count(distinct x->>'closureMergedIntoOrderId') target_count, min(lower(btrim(x->>'closureMergedIntoOrderId'))) target,
      jsonb_agg(x->>'orderId' order by x->>'orderId') members
    from jsonb_array_elements(p_orders) x where x->>'closureReceiptId' is not null group by 1
  loop
    continue when v_group.merged_count = 0;
    if v_group.merged_count <> v_group.total_count or v_group.target_count <> 1 then
      raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merged_receipt_reused';
    end if;
    if coalesce(v_group.receipt_text, '') !~ '^[1-9][0-9]{0,17}$' then raise exception 'open_orders_payload_invalid' using errcode = '22023'; end if;
    v_receipt_id := v_group.receipt_text::bigint;
    if current_setting('transaction_isolation') <> 'read committed' then
      raise exception 'open_orders_vanished' using errcode = '55000', detail = 'receipt_evidence_requires_read_committed';
    end if;
    -- The surviving order: previous snapshot of this date, present in this payload, not merged away itself.
    v_target_old := null;
    select value into v_target_old from jsonb_array_elements(v_previous) where value->>'orderId' = v_group.target;
    if v_target_old is null or v_group.members ? v_group.target
      or not exists (select 1 from jsonb_array_elements(p_orders) x
        where x->>'orderId' = v_group.target and jsonb_typeof(x->'closureMergedIntoOrderId') is distinct from 'string') then
      raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merged_target_invalid';
    end if;
    -- Every merged order was unfinished in the previous snapshot.
    if exists (select 1 from jsonb_array_elements_text(v_group.members) m where not exists (
        select 1 from jsonb_array_elements(v_previous) o where o->>'orderId' = m and o->>'statusClass' in ('open', 'unknown'))) then
      raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merged_member_invalid';
    end if;
    if not v_locked then
      perform set_config('lock_timeout', '10s', true);
      begin
        lock table public.pos_sales_receipts in share mode;
      exception when lock_not_available then
        raise exception 'open_orders_vanished' using errcode = '55000';
      end;
      perform set_config('lock_timeout', v_lock_timeout, true);
      v_locked := true;
    end if;
    -- Exactly one active receipt on the surviving order, and it is this paid receipt.
    select count(*)::integer, min(case when payment_status = 3 then id end) into v_active_count, v_paid_id
      from public.pos_sales_receipts
      where source = 'cukcuk' and business_date in (r.business_date, r.business_date + 1)
        and lower(btrim(raw_json->>'OrderId')) = v_group.target
        and is_canceled is not true and (payment_status is null or payment_status not in (4, 5));
    if v_active_count <> 1 or v_paid_id is distinct from v_receipt_id then
      raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merged_receipt_not_single_paid';
    end if;
    -- A merged order with any active receipt of its own is not a merge: its own proof decides.
    if exists (select 1 from public.pos_sales_receipts
        where source = 'cukcuk' and business_date in (r.business_date, r.business_date + 1)
          and lower(btrim(raw_json->>'OrderId')) in (select jsonb_array_elements_text(v_group.members))
          and is_canceled is not true and (payment_status is null or payment_status not in (4, 5))) then
      raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merged_member_has_receipt';
    end if;
    select * into v_receipt from public.pos_sales_receipts where id = v_receipt_id;
    -- Contract 6: identical to v1 for item-only receipts; also exact manual lines.
    v_receipt_menu := pos_open_orders_private.merge_receipt_menu_v2(v_receipt.raw_json);
    -- A merge link verified before payment (every member linked to this very target).
    select jsonb_agg(value) into v_member_orders from jsonb_array_elements(v_previous) where v_group.members ? (value->>'orderId');
    v_link := coalesce(jsonb_array_length(v_member_orders), 0) = jsonb_array_length(v_group.members)
      and not exists (select 1 from jsonb_array_elements(v_member_orders) m
        where lower(btrim(coalesce(m->>'mergeTargetOrderId', ''))) is distinct from v_group.target);
    if v_link then
      v_tables := pos_open_orders_private.merge_table_tokens_v1(v_receipt.raw_json->>'TableName');
      if v_receipt.branch_id is distinct from r.branch_id or v_tables is null or v_receipt.total_amount is null
        or exists (select 1 from jsonb_array_elements(v_member_orders) m
          where coalesce(cardinality(pos_open_orders_private.merge_table_tokens_v1(m->>'tableName')), 0) <> 1
            or not ((pos_open_orders_private.merge_table_tokens_v1(m->>'tableName'))[1] = any(v_tables)))
        or v_receipt.total_amount < (select sum((m->>'totalAmount')::numeric) from jsonb_array_elements(v_member_orders) m)
        -- Payment time: after the target and every merged order started, never in the future.
        or v_receipt.ref_date is null or v_receipt.ref_date > clock_timestamp()
        or v_receipt.ref_date < (v_target_old->>'orderDate')::timestamptz
        or exists (select 1 from jsonb_array_elements(v_member_orders) m where v_receipt.ref_date < (m->>'orderDate')::timestamptz) then
        raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merged_link_receipt_invalid';
      end if;
      v_hash := md5(concat_ws('|', 'link', v_receipt_id::text, v_group.target, r.branch_id, v_receipt.business_date::text,
        trim_scale(v_receipt.total_amount)::text, coalesce(v_receipt_menu::text, ''), v_group.members::text));
    else
      if v_receipt.branch_id is distinct from r.branch_id or v_receipt_menu is null
        or coalesce(v_receipt.discount_amount, 0) <> 0
        or not (pos_open_orders_private.merge_zero_v1(v_receipt.raw_json->'DiscountAmount')
          and pos_open_orders_private.merge_zero_v1(v_receipt.raw_json->'PromotionAmount')
          and pos_open_orders_private.merge_zero_v1(v_receipt.raw_json->'PromotionItemsAmount'))
        or v_receipt.total_amount is distinct from (select sum((m->>'amount')::numeric) from jsonb_array_elements(v_receipt_menu) m) then
        raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merged_receipt_not_plain';
      end if;
      v_hash := md5(concat_ws('|', v_receipt_id::text, v_group.target, r.branch_id, v_receipt.business_date::text,
        trim_scale(v_receipt.total_amount)::text, v_receipt_menu::text, v_group.members::text));
    end if;
    -- Later runs: the surviving order is already Status 4 without lines, so the proof is
    -- carried only when every member holds this exact proof and nobody else does.
    select count(*) filter (where o.order_id in (select jsonb_array_elements_text(v_group.members))
          and o.closure_merged_into_order_id = v_group.target and o.closure_evidence_hash = v_hash) = jsonb_array_length(v_group.members)
        and count(*) filter (where o.closure_receipt_id = v_receipt_id and o.closure_merged_into_order_id is not null) = jsonb_array_length(v_group.members)
      into v_carried
      from pos_open_orders_private.orders o where o.scope = r.scope and o.business_date = r.business_date;
    if not v_carried and not v_link then
      select jsonb_agg(value) into v_group_orders from jsonb_array_elements(v_previous)
        where value->>'orderId' = v_group.target or v_group.members ? (value->>'orderId');
      if v_target_old->'lines' = 'null'::jsonb and p_manifest->'mergeRetryVersion' = '1'::jsonb
        and p_manifest->>'mode' = 'full' then
        v_retry_target := pos_open_orders_private.merge_retry_target_v1(
          r, v_group.target, v_group.members, v_previous, p_orders, v_receipt);
        if v_retry_target is not null then
          v_group_orders := jsonb_build_array(v_retry_target) ||
            (select jsonb_agg(value) from jsonb_array_elements(v_previous)
              where v_group.members ? (value->>'orderId'));
        end if;
      end if;
      -- Surviving + merged = receipt (the 20261114161500 proof, now with exact manual lines).
      if pos_open_orders_private.merge_order_menu_v2(v_group_orders) is distinct from v_receipt_menu
        or (select sum((value->>'totalAmount')::numeric) from jsonb_array_elements(v_group_orders)) is distinct from v_receipt.total_amount then
        raise exception 'open_orders_vanished' using errcode = '55000', detail = 'merged_menu_mismatch';
      end if;
    end if;
    v_merges := v_merges || jsonb_build_object(v_receipt_id::text,
      jsonb_build_object('target', v_group.target, 'hash', v_hash, 'carried', v_carried));
  end loop;

  for v_order in select value from jsonb_array_elements(p_orders) loop
    if jsonb_typeof(v_order->'closureMergedIntoOrderId') = 'string' then
      v_receipt_id := (v_order->>'closureReceiptId')::bigint;
      select value into v_old from jsonb_array_elements(v_previous) where value->>'orderId' = v_order->>'orderId';
      if not found then raise exception 'open_orders_payload_invalid' using errcode = '22023'; end if;
      v_now := clock_timestamp();
      v_entry := v_merges->(v_receipt_id::text);
      v_receipt_audit := v_receipt_audit || jsonb_build_array(jsonb_build_object('kind', 'merged_receipt',
        'orderId', v_old->>'orderId', 'receiptId', v_receipt_id, 'mergedIntoOrderId', v_entry->>'target',
        'carried', (v_entry->>'carried')::boolean, 'confirmedAt', v_now, 'previousOrder', v_old));
      v_restore := v_restore || jsonb_build_array(jsonb_build_object('orderId', v_old->>'orderId',
        'observedAt', v_old->>'providerObservedAt', 'receiptId', v_receipt_id, 'confirmedAt', v_now,
        'mergedInto', v_entry->>'target', 'hash', v_entry->>'hash'));
      -- Preserved provider facts only; never a synthesized Status 4.
      v_order := v_old || jsonb_build_object('closureReceiptId', v_receipt_id, 'closureMergedIntoOrderId', v_entry->>'target');
    elsif v_order->>'closureReceiptId' is not null then
      -- A repeatable/serializable snapshot can predate the writer we wait for below.
      if current_setting('transaction_isolation') <> 'read committed' then
        raise exception 'open_orders_vanished' using errcode = '55000', detail = 'receipt_evidence_requires_read_committed';
      end if;
      if coalesce(v_order->>'closureReceiptId', '') !~ '^[1-9][0-9]{0,17}$' then
        raise exception 'open_orders_payload_invalid' using errcode = '22023';
      end if;
      v_receipt_id := (v_order->>'closureReceiptId')::bigint;
      select value into v_old from jsonb_array_elements(v_previous) where value->>'orderId' = v_order->>'orderId';
      if not found then raise exception 'open_orders_payload_invalid' using errcode = '22023'; end if;

      -- Only on receipt fallback: prevent a concurrent cancel/reissue/duplicate insert
      -- from changing the proof between validation and snapshot commit. No receipt DML.
      if not v_locked then
        perform set_config('lock_timeout', '10s', true);
        begin
          lock table public.pos_sales_receipts in share mode;
        exception when lock_not_available then
          raise exception 'open_orders_vanished' using errcode = '55000';
        end;
        perform set_config('lock_timeout', v_lock_timeout, true);
        v_locked := true;
      end if;
      select count(*)::integer, min(case when payment_status = 3 then id end)
        into v_active_count, v_paid_id
        from public.pos_sales_receipts
        where source = 'cukcuk' and business_date in (r.business_date, r.business_date + 1)
          and lower(btrim(raw_json->>'OrderId')) = v_old->>'orderId'
          and is_canceled is not true and (payment_status is null or payment_status not in (4, 5));
      if v_active_count <> 1 or v_paid_id is distinct from v_receipt_id then
        raise exception 'open_orders_vanished' using errcode = '55000';
      end if;
      v_now := clock_timestamp();
      v_receipt_audit := v_receipt_audit || jsonb_build_array(jsonb_build_object('kind', 'paid_receipt',
        'orderId', v_old->>'orderId', 'receiptId', v_receipt_id, 'confirmedAt', v_now, 'previousOrder', v_old));
      v_restore := v_restore || jsonb_build_array(jsonb_build_object('orderId', v_old->>'orderId',
        'observedAt', v_old->>'providerObservedAt', 'receiptId', v_receipt_id, 'confirmedAt', v_now));
      -- Do not trust caller-supplied header/status/lines or synthesize a provider Id.
      v_order := v_old || jsonb_build_object('closureReceiptId', v_receipt_id);
    end if;
    v_payload := v_payload || jsonb_build_array(v_order);
  end loop;

  v_result := pos_open_orders_private.commit_snapshot_v1(p_run_id, p_owner_token,
    p_manifest || jsonb_build_object('receiptClosures', v_receipt_audit, 'retainedCancellations', v_cancel_audit), v_payload);
  for v_entry in select value from jsonb_array_elements(v_restore) loop
    update pos_open_orders_private.orders set observed_at = (v_entry->>'observedAt')::timestamptz,
      closure_receipt_id = (v_entry->>'receiptId')::bigint,
      closure_confirmed_at = (v_entry->>'confirmedAt')::timestamptz,
      closure_merged_into_order_id = v_entry->>'mergedInto',
      closure_evidence_hash = v_entry->>'hash'
      where scope = r.scope and business_date = r.business_date and order_id = v_entry->>'orderId';
  end loop;
  if r.lease_until <= clock_timestamp() then raise exception 'open_orders_lease_lost' using errcode = '55000'; end if;
  return v_result;
end $$;

-- Manage the buffer in the same transaction and under the existing scope fence.
-- A replay never creates a new cohort or refreshes its expiry.
create function pos_open_orders_private.commit_with_merge_retry_v1(
  p_run_id uuid, p_owner_token uuid, p_manifest jsonb, p_orders jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r pos_open_orders_private.runs%rowtype;
  e pos_open_orders_private.merge_retry%rowtype;
  v_previous jsonb;
  v_result jsonb;
begin
  select * into r from pos_open_orders_private.runs where id = p_run_id;
  if not found or r.owner_token is distinct from p_owner_token then
    return pos_open_orders_private.commit_v1(p_run_id, p_owner_token, p_manifest, p_orders);
  end if;
  perform pg_advisory_xact_lock(hashtextextended('pos_open_orders:' || r.scope, 0));
  select * into r from pos_open_orders_private.runs where id = p_run_id for update;
  if r.status <> 'collecting' or r.lease_until <= clock_timestamp() then
    return pos_open_orders_private.commit_v1(p_run_id, p_owner_token, p_manifest, p_orders);
  end if;
  delete from pos_open_orders_private.merge_retry where scope = r.scope
    and (business_date <> r.business_date or branch_id <> r.branch_id or created_at <= clock_timestamp() - interval '30 minutes');
  select * into e from pos_open_orders_private.merge_retry where scope = r.scope;
  if e.scope is null and p_manifest->'mergeRetryVersion' = '1'::jsonb and p_manifest->>'mode' = 'full'
    and p_orders @> '[{"quarantineReason":"vanished_unconfirmed"}]'::jsonb
    and r.business_date = public.store_business_date_for_timestamp_v1(clock_timestamp())
    and exists (select 1 from pos_open_orders_private.sync_state s
      join pos_open_orders_private.runs prev on prev.id = s.last_success_run_id
      where s.scope = r.scope and s.business_date = r.business_date and s.branch_id = r.branch_id
        and s.last_error_code is null and s.last_success_at >= r.started_at - interval '10 minutes'
        and prev.scope = r.scope and prev.business_date = r.business_date and prev.branch_id = r.branch_id
        and prev.status = 'committed' and prev.manifest->>'mode' = 'full') then
    v_previous := pos_open_orders_private.read_v1(r.scope, r.business_date)->'orders';
  end if;

  v_result := pos_open_orders_private.commit_v1(p_run_id, p_owner_token, p_manifest, p_orders);

  if e.scope is not null and (
    not exists (select 1 from pos_open_orders_private.orders o
      where o.scope = r.scope and o.business_date = r.business_date and o.order_id = e.target->>'orderId'
        and o.status = 4 and not o.has_lines and o.order_date = (e.target->>'orderDate')::timestamptz
        and o.total_amount = e.paid_total
        and (coalesce(o.table_name, '') = '' or pos_open_orders_private.merge_table_tokens_v1(o.table_name) = e.tables)
        and o.quarantined_at is null and o.closure_receipt_id is null)
    or e.members is distinct from (select array_agg(o.order_id order by o.order_id)
      from pos_open_orders_private.orders o where o.scope = r.scope and o.business_date = r.business_date
        and o.quarantined_at is not null)
    or exists (select 1 from pos_open_orders_private.orders o where o.scope = r.scope and o.business_date = r.business_date
      and o.status_class in ('open', 'unknown') and o.status is distinct from 5 and o.closure_receipt_id is null
      and o.quarantined_at is null and pos_open_orders_private.merge_table_tokens_v1(o.table_name) && e.tables)
  ) then
    delete from pos_open_orders_private.merge_retry where scope = r.scope;
  elsif v_previous is not null then
    perform pos_open_orders_private.capture_merge_retry_v1(r, v_previous, p_orders);
  end if;
  if r.lease_until <= clock_timestamp() then raise exception 'open_orders_lease_lost' using errcode = '55000'; end if;
  return v_result;
end $$;

revoke all on function pos_open_orders_private.read_with_merge_retry_v1(text, date),
  pos_open_orders_private.commit_with_merge_retry_v1(uuid, uuid, jsonb, jsonb),
  pos_open_orders_private.capture_merge_retry_v1(pos_open_orders_private.runs, jsonb, jsonb),
  pos_open_orders_private.merge_retry_target_v1(pos_open_orders_private.runs, text, jsonb, jsonb, jsonb, public.pos_sales_receipts)
  from public, anon, authenticated, service_role;
grant execute on function pos_open_orders_private.read_with_merge_retry_v1(text, date),
  pos_open_orders_private.commit_with_merge_retry_v1(uuid, uuid, jsonb, jsonb) to service_role;
revoke execute on function pos_open_orders_private.commit_v1(uuid, uuid, jsonb, jsonb) from service_role;

create or replace function public.pos_open_orders_read(p_scope text, p_business_date date)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select pos_open_orders_private.read_with_merge_retry_v1(p_scope, p_business_date)
$$;
create or replace function public.pos_open_orders_commit(p_run_id uuid, p_owner_token uuid, p_manifest jsonb, p_orders jsonb)
returns jsonb language sql volatile security invoker set search_path = '' as $$
  select pos_open_orders_private.commit_with_merge_retry_v1(p_run_id, p_owner_token, p_manifest, p_orders)
$$;

commit;
