begin;
set local lock_timeout = '5s';

create table reservation_private.pos_links (
  id bigint generated always as identity primary key,
  reservation_id bigint not null references reservation_private.reservations(id),
  scope text not null,
  branch_id text not null,
  business_date date not null,
  order_id text not null check (order_id ~ '^[a-z0-9_-]{1,64}$'),
  table_id uuid not null references reservation_private.table_catalog(id),
  order_date timestamptz not null,
  linked_at timestamptz not null default now(),
  linked_by bigint references public.users(id),
  run_id uuid not null,
  auto_arrival_version integer,
  removed_at timestamptz,
  removed_by bigint references public.users(id),
  check ((removed_at is null) = (removed_by is null))
);
alter table reservation_private.pos_links enable row level security;
revoke all on reservation_private.pos_links from public, anon, authenticated, service_role;
revoke all on sequence reservation_private.pos_links_id_seq from public, anon, authenticated, service_role;
create unique index reservation_pos_one_active_order on reservation_private.pos_links(scope, branch_id, business_date, order_id)
  where removed_at is null;
create unique index reservation_pos_one_active_link on reservation_private.pos_links(reservation_id) where removed_at is null;
create index reservation_pos_review_history on reservation_private.pos_links(scope, branch_id, business_date, order_id, reservation_id);
create index reservation_pos_candidates on reservation_private.reservations(business_date, reserved_at, id)
  where status in ('confirmed', 'arrived');

alter table reservation_private.reservations alter column updated_by drop not null;
alter table reservation_private.reservations add constraint reservations_update_actor
  check (updated_by is not null or status in ('arrived', 'completed'));
alter table reservation_private.reservation_table_links
  add column system_released boolean not null default false,
  drop constraint reservation_table_links_release_shape,
  add constraint reservation_table_links_release_shape check (
    (released_at is null and released_by is null and not system_released)
    or (released_at is not null and (released_by is null) = system_released));
alter table reservation_private.reservation_events drop constraint reservation_events_type_check,
  add constraint reservation_events_type_check check (event_type in (
    'inbox_received', 'inbox_quarantined', 'inbox_duplicate', 'inbox_reprocessed', 'inbox_dismissed',
    'inbox_linked', 'reservation_created', 'reservation_updated', 'status_changed', 'table_linked',
    'table_released', 'contact_viewed', 'pii_purged', 'pos_linked', 'pos_unlinked'));

-- Normally latest-run checks are index-backed by scope/start time. Require an
-- uninterrupted full snapshot, not merely the collector's "committed" result.
create function reservation_private.pos_run_usable(p_run pos_open_orders_private.runs)
returns boolean language sql stable set search_path = pg_catalog as $$
  select coalesce(p_run.status = 'committed' and p_run.finished_at is not null
    and p_run.manifest->>'mode' = 'full' and p_run.manifest->>'quarantinedCount' = '0'
    and not exists (select 1 from pos_open_orders_private.orders o where o.scope = p_run.scope
      and o.business_date = p_run.business_date and o.quarantined_at is not null), false)
$$;

create function reservation_private.pos_table_has_other_order(
  p_scope text, p_day date, p_table text, p_allowed text[]
) returns boolean language sql stable set search_path = pg_catalog as $$
  select exists (select 1 from pos_open_orders_private.orders o where o.scope=p_scope and o.business_date=p_day
    and o.order_id <> all(p_allowed) and (o.status_class in ('open','unknown') or o.quarantined_at is not null)
    and (lower(p_table) = any(pos_open_orders_private.merge_table_tokens_v1(lower(o.table_name)))
      or lower(p_table) = any(pos_open_orders_private.merge_table_tokens_v1(lower(o.last_table_name)))))
$$;

create function reservation_private.pos_arrive(p_run pos_open_orders_private.runs)
returns integer language plpgsql set search_path = pg_catalog as $$
declare
  v_order record; v_match record; v_res reservation_private.reservations;
  v_previous pos_open_orders_private.runs; v_link bigint; v_count integer := 0;
begin
  select * into v_previous from pos_open_orders_private.runs
    where scope=p_run.scope and started_at<p_run.started_at order by started_at desc limit 1;
  if not reservation_private.pos_run_usable(v_previous) or v_previous.branch_id <> p_run.branch_id
    or v_previous.business_date <> p_run.business_date or v_previous.finished_at > p_run.started_at
    or p_run.started_at - v_previous.finished_at > interval '10 minutes' then return 0; end if;
  for v_order in
    -- Retain the collector's novelty evidence for one healthy retry. Match
    -- the first observed table and creation time again, in the current run.
    with proof_runs as (
      select q.id, q.started_at, q.manifest from pos_open_orders_private.runs q where q.id in (p_run.id,v_previous.id)
    ), proofs as (
      select q.id, item, baseline.finished_at from proof_runs q
      cross join lateral jsonb_array_elements(coalesce(q.manifest->'reservationNewOrders','[]'::jsonb)) item
      cross join lateral (
        select r.* from pos_open_orders_private.runs r where r.scope=p_run.scope and r.started_at<q.started_at
        order by r.started_at desc limit 1
      ) baseline
      where baseline.branch_id=p_run.branch_id and baseline.business_date=p_run.business_date
        and reservation_private.pos_run_usable(baseline) and baseline.finished_at<=q.started_at
        and q.started_at-baseline.finished_at<=interval '10 minutes'
    )
    select distinct on (o.order_id) o.order_id, o.order_date, c.table_id, c.table_name, proofs.id as proof_run_id
    from pos_open_orders_private.orders o join table_operations_private.catalog c
      on c.branch_id=p_run.branch_id and lower(c.table_name)=lower(btrim(o.table_name))
    join proofs on proofs.item->>'orderId'=o.order_id and proofs.item->>'tableName'=o.table_name
      and reservation_private.parse_instant(proofs.item->>'orderDate')=o.order_date
    where o.scope=p_run.scope and o.business_date=p_run.business_date and o.run_id=p_run.id
      and o.order_id ~ '^[a-z0-9_-]{1,64}$' and o.status_class='open'
      and o.order_date>proofs.finished_at and o.order_date<=o.observed_at
      and reservation_private.business_date(o.order_date)=p_run.business_date
      and o.quarantined_at is null and o.closure_receipt_id is null and o.merge_target_order_id is null
      and exists(select 1 from reservation_private.reservation_table_links l
        join reservation_private.reservations r on r.id=l.reservation_id
        where l.table_id=c.table_id and l.released_at is null and r.business_date=p_run.business_date
          and r.status in ('confirmed','arrived')
          and o.order_date between r.reserved_at-interval '30 minutes' and r.reserved_at+interval '60 minutes')
    order by o.order_id
  loop
    if reservation_private.pos_table_has_other_order(p_run.scope,p_run.business_date,v_order.table_name,array[v_order.order_id])
      or exists(select 1 from reservation_private.pos_links h where h.scope=p_run.scope
        and h.branch_id=p_run.branch_id and h.business_date=p_run.business_date and h.order_id=v_order.order_id) then continue; end if;
    perform reservation_private.lock_plan_table(v_order.table_id);
    -- Compare the appointment window independently of the suggested stay.
    select r.id, l.id as link_id, l.planned_range into v_match
    from reservation_private.reservation_table_links l join reservation_private.reservations r on r.id=l.reservation_id
    where l.table_id=v_order.table_id and l.released_at is null and r.business_date=p_run.business_date
      and r.status in ('confirmed','arrived') and r.confirmed_at<=v_order.order_date and l.linked_at<=v_order.order_date
      and v_order.order_date between r.reserved_at-interval '30 minutes' and r.reserved_at+interval '60 minutes'
    order by r.id limit 1;
    if not found then continue; end if;
    -- Lock without waiting for an existing staff operation holding the reservation.
    select * into v_res from reservation_private.reservations where id=v_match.id for update skip locked;
    if not found or v_res.status not in ('confirmed','arrived') or v_res.version>=2147483646
      or not exists(select 1 from reservation_private.reservation_table_links l where l.id=v_match.link_id and l.released_at is null)
      or exists(select 1 from reservation_private.reservation_table_links l where l.released_at is null and l.id<>v_match.link_id
        and (l.reservation_id=v_res.id or (l.table_id=v_order.table_id and l.planned_range && v_match.planned_range)))
      or exists(select 1 from reservation_private.reservation_table_links l join reservation_private.reservations r on r.id=l.reservation_id
        where l.table_id=v_order.table_id and l.released_at is null and r.id<>v_res.id
          and r.business_date=p_run.business_date and r.status in ('confirmed','arrived')
          and v_order.order_date between r.reserved_at-interval '30 minutes' and r.reserved_at+interval '60 minutes')
      or exists(select 1 from reservation_private.pos_links l where l.reservation_id=v_res.id and l.removed_at is null)
      or v_order.order_date not between v_res.reserved_at-interval '30 minutes' and v_res.reserved_at+interval '60 minutes' then continue; end if;
    insert into reservation_private.pos_links (reservation_id,scope,branch_id,business_date,order_id,table_id,order_date,run_id,auto_arrival_version)
      values(v_res.id,p_run.scope,p_run.branch_id,p_run.business_date,v_order.order_id,v_order.table_id,v_order.order_date,p_run.id,
        case when v_res.status='confirmed' then v_res.version+1 end)
      returning id into v_link;
    update reservation_private.reservations set status='arrived',version=version+1,updated_by=null where id=v_res.id;
    perform reservation_private.log_event(v_res.id,null,'pos_linked',v_res.status,'arrived',
      jsonb_build_object('systemActor','reservation_pos','linkId',v_link,'runId',p_run.id,'proofRunId',v_order.proof_run_id,
        'orderId',v_order.order_id,'tableId',v_order.table_id,'orderDate',v_order.order_date),null);
    v_count := v_count+1;
  end loop;
  return v_count;
end $$;

create function reservation_private.pos_complete(
  p_run pos_open_orders_private.runs, p_sales_run public.pos_sales_sync_runs
) returns integer language plpgsql set search_path = pg_catalog as $$
declare
  v_link reservation_private.pos_links; v_res reservation_private.reservations;
  v_order pos_open_orders_private.orders; v_member pos_open_orders_private.orders;
  v_receipt public.pos_sales_receipts; v_receipt_order text; v_related text[];
  v_table_name text; v_receipt_count integer; v_receipt_id bigint; v_released integer; v_count integer := 0;
begin
  if not exists(select 1 from reservation_private.pos_links l join reservation_private.reservations r on r.id=l.reservation_id
    where l.scope=p_run.scope and l.business_date=p_run.business_date and l.removed_at is null and r.status='arrived') then return 0; end if;
  -- The collector also uses SHARE for replayable receipt assertions. NOWAIT lets sales
  -- writers win; any active relevant candidates are tried again on a later success.
  lock table public.pos_sales_receipts in share mode nowait;
  for v_link in select l.* from reservation_private.pos_links l join reservation_private.reservations r on r.id=l.reservation_id
    where l.scope=p_run.scope and l.branch_id=p_run.branch_id and l.business_date=p_run.business_date and l.removed_at is null
      and r.status='arrived' order by l.reservation_id
  loop
    select * into v_res from reservation_private.reservations where id=v_link.reservation_id for update skip locked;
    if not found or v_res.status<>'arrived' or v_res.version>=2147483646
      or not exists(select 1 from reservation_private.pos_links where id=v_link.id and removed_at is null) then continue; end if;
    select * into v_order from pos_open_orders_private.orders where scope=v_link.scope and business_date=v_link.business_date and order_id=v_link.order_id;
    if not found or v_order.order_date<>v_link.order_date or v_order.quarantined_at is not null or v_order.status is not distinct from 5
      or v_order.status_class='unknown' then continue; end if;

    v_receipt_order := v_order.order_id;
    if v_order.merge_target_order_id is not null then
      if v_order.closure_merged_into_order_id is distinct from v_order.merge_target_order_id
        or v_order.closure_receipt_id is null then continue; end if;
      v_receipt_order := v_order.merge_target_order_id;
    end if;
    v_related := array[v_receipt_order];
    -- At most one verified member and one reservation. Proof-only or unfinished merges remain manual.
    select * into v_member from pos_open_orders_private.orders m where m.scope=v_link.scope and m.business_date=v_link.business_date
      and (m.merge_target_order_id=v_receipt_order or m.closure_merged_into_order_id=v_receipt_order)
      order by m.order_id limit 1;
    if found then
      if v_member.merge_target_order_id is distinct from v_receipt_order
        or v_member.closure_merged_into_order_id is distinct from v_receipt_order or v_member.closure_receipt_id is null
        or exists(select 1 from pos_open_orders_private.orders m where m.scope=v_link.scope and m.business_date=v_link.business_date
          and (m.merge_target_order_id=v_receipt_order or m.closure_merged_into_order_id=v_receipt_order)
          and m.order_id<>v_member.order_id) then continue; end if;
      v_related := v_related || v_member.order_id;
    end if;
    if not v_link.order_id=any(v_related) or exists(select 1 from reservation_private.pos_links l where
      l.scope=v_link.scope and l.branch_id=v_link.branch_id and l.business_date=v_link.business_date
      and l.reservation_id<>v_res.id and l.removed_at is null and l.order_id=any(v_related)) then continue; end if;

    -- Count all provider evidence for the exact identity. A void/reissue pair,
    -- another active invoice or an unpaid successor is an explicit ambiguity.
    select count(*), min(id) filter(where payment_status=3 and is_canceled=false)
      into v_receipt_count,v_receipt_id from public.pos_sales_receipts
      where source='cukcuk' and branch_id=v_link.branch_id and business_date between v_link.business_date and v_link.business_date+1
        and lower(btrim(raw_json->>'OrderId'))=any(v_related);
    if v_receipt_count<>1 or v_receipt_id is null then continue; end if;
    select * into v_receipt from public.pos_sales_receipts where id=v_receipt_id;
    if v_receipt.ref_date is null or v_receipt.ref_date<v_order.order_date or v_receipt.ref_date>p_sales_run.finished_at
      or (v_order.status_class='open' and v_receipt.ref_date<v_order.observed_at)
      or v_receipt.final_amount is null or v_receipt.final_amount<0
      or public.store_business_date_for_timestamp_v1(v_receipt.ref_date)::date<>v_link.business_date
      or lower(btrim(v_receipt.raw_json->>'OrderId')) is distinct from v_receipt_order
      or (v_order.closure_receipt_id is not null and v_order.closure_receipt_id<>v_receipt_id) then continue; end if;
    select table_name into v_table_name from table_operations_private.catalog where table_id=v_link.table_id and branch_id=v_link.branch_id;
    if not found then continue; end if;
    if cardinality(v_related)=2 and (v_member.closure_receipt_id<>v_receipt_id or v_receipt.ref_date<v_member.order_date
      or not exists(select 1 from pos_open_orders_private.orders target
        where target.scope=v_link.scope and target.business_date=v_link.business_date and target.order_id=v_receipt_order
          and target.status_class in ('open','paid_candidate') and target.quarantined_at is null
          and target.merge_target_order_id is null and target.order_date<=v_receipt.ref_date
          and (target.closure_receipt_id is null or target.closure_receipt_id=v_receipt_id)
          and (target.status_class<>'open' or target.observed_at<=v_receipt.ref_date))
      or not coalesce(table_operations_private.merge_link_receipt_v1(v_link.scope,v_link.business_date,v_receipt_id,v_table_name),false)) then continue; end if;
    -- Keep the linked id through table moves. Both the booked table and the current
    -- or last verified table must be free of other unresolved provider orders.
    if reservation_private.pos_table_has_other_order(v_link.scope,v_link.business_date,v_table_name,v_related)
      or reservation_private.pos_table_has_other_order(v_link.scope,v_link.business_date,
        coalesce(v_order.table_name,v_order.last_table_name,v_table_name),v_related)
      or exists(select 1 from public.pos_sales_receipts x where x.source='cukcuk' and x.branch_id=v_link.branch_id
        and x.business_date between v_link.business_date and v_link.business_date+1 and x.ref_date>=v_link.order_date
        and x.is_canceled is not true and (x.payment_status is null or x.payment_status not in (3,4,5))
        and (lower(v_table_name)=any(pos_open_orders_private.merge_table_tokens_v1(lower(x.raw_json->>'TableName')))
          or lower(coalesce(v_order.table_name,v_order.last_table_name,v_table_name))=
              any(pos_open_orders_private.merge_table_tokens_v1(lower(x.raw_json->>'TableName')))))
      or exists(select 1 from reservation_private.reservation_table_links l
        join reservation_private.reservation_table_links other on other.released_at is null
          and other.reservation_id<>v_res.id and other.planned_range && l.planned_range
        join table_operations_private.catalog c on c.table_id=other.table_id and c.branch_id=v_link.branch_id
        where l.reservation_id=v_res.id and l.released_at is null
          and (other.table_id=l.table_id or lower(c.table_name)=any(
            pos_open_orders_private.merge_table_tokens_v1(lower(v_receipt.raw_json->>'TableName')))
            or lower(c.table_name)=any(pos_open_orders_private.merge_table_tokens_v1(lower(
              coalesce(v_order.table_name,v_order.last_table_name,v_table_name))))))
      or (select count(*) from reservation_private.reservation_table_links l where l.reservation_id=v_res.id and l.released_at is null)<>1 then continue; end if;

    update reservation_private.reservations set status='completed',version=version+1,updated_by=null where id=v_res.id;
    update reservation_private.reservation_table_links set released_at=now(),released_by=null,
      system_released=true,release_reason='status:completed' where reservation_id=v_res.id and released_at is null;
    get diagnostics v_released = row_count;
    perform reservation_private.log_event(v_res.id,null,'status_changed','arrived','completed',
      jsonb_build_object('systemActor','reservation_pos','linkId',v_link.id,'orderId',v_link.order_id,
        'receiptOrderId',v_receipt_order,'receiptId',v_receipt_id,'receiptAt',v_receipt.ref_date,
        'runId',p_run.id,'salesRunId',p_sales_run.id,'releasedTables',v_released),null);
    v_count := v_count+1;
  end loop;
  return v_count;
end $$;

create function public.reservation_pos_link_v1(
  p_actor_user_id bigint, p_reservation_id bigint, p_expected_version integer, p_scope text, p_action text, p_order_id text
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_res reservation_private.reservations; v_link reservation_private.pos_links;
  v_order pos_open_orders_private.orders; v_run pos_open_orders_private.runs;
  v_table uuid; v_new_status text; v_link_id bigint;
begin
  if not reservation_private.can(reservation_private.actor_role(p_actor_user_id),'manage') then
    return jsonb_build_object('status','forbidden');
  end if;
  if p_scope is null or p_scope !~ '^[a-f0-9]{64}:[a-zA-Z0-9-]+$'
    or p_action is null or p_action not in ('link','unlink')
    or p_expected_version is null or p_expected_version not between 1 and 2147483646
    or (p_action='link' and (p_order_id is null or p_order_id !~ '^[a-z0-9_-]{1,64}$')) then
    return jsonb_build_object('status','invalid_input');
  end if;
  select * into v_res from reservation_private.reservations where id=p_reservation_id for update;
  if not found then return jsonb_build_object('status','not_found'); end if;
  if v_res.version<>p_expected_version then
    return jsonb_build_object('status','version_conflict','currentVersion',v_res.version);
  end if;
  select * into v_link from reservation_private.pos_links where reservation_id=v_res.id and removed_at is null;
  if p_action='unlink' then
    if not found or v_link.scope<>p_scope then return jsonb_build_object('status','not_found'); end if;
    update reservation_private.pos_links set removed_at=now(),removed_by=p_actor_user_id where id=v_link.id;
    v_new_status := case when v_res.status='arrived' and v_link.auto_arrival_version=v_res.version then 'confirmed' else v_res.status end;
    update reservation_private.reservations set status=v_new_status,version=version+1,updated_by=p_actor_user_id where id=v_res.id;
    perform reservation_private.log_event(v_res.id,null,'pos_unlinked',v_res.status,v_new_status,
      jsonb_build_object('linkId',v_link.id,'orderId',v_link.order_id,'runId',v_link.run_id),p_actor_user_id);
  else
    if v_link.id is not null or v_res.status not in ('confirmed','arrived') or v_res.pii_purged_at is not null
      or v_res.business_date<>reservation_private.business_date(now()) then
      return jsonb_build_object('status','invalid_transition');
    end if;
    if not pg_try_advisory_xact_lock(hashtextextended('pos_open_orders:' || p_scope,0)) then
      raise exception 'reservation POS snapshot changed' using errcode='40001';
    end if;
    select * into v_run from pos_open_orders_private.runs where scope=p_scope and business_date=v_res.business_date
      order by started_at desc limit 1;
    if not found or not reservation_private.pos_run_usable(v_run)
      or v_run.finished_at not between now()-interval '10 minutes' and now() then
      return jsonb_build_object('status','invalid_transition');
    end if;
    select * into v_order from pos_open_orders_private.orders where scope=p_scope and business_date=v_res.business_date
      and order_id=p_order_id and run_id=v_run.id and status_class='open'
      and quarantined_at is null and closure_receipt_id is null and merge_target_order_id is null;
    if not found then return jsonb_build_object('status','not_found'); end if;
    select l.table_id into v_table from reservation_private.reservation_table_links l
      join table_operations_private.catalog c on c.table_id=l.table_id and c.branch_id=v_run.branch_id
      where l.reservation_id=v_res.id and l.released_at is null
      and lower(c.table_name)=any(pos_open_orders_private.merge_table_tokens_v1(lower(v_order.table_name)))
      order by l.table_id limit 1;
    if not found then return jsonb_build_object('status','invalid_transition'); end if;
    perform reservation_private.lock_plan_table(v_table);
    if exists(select 1 from reservation_private.pos_links where scope=p_scope and branch_id=v_run.branch_id
      and business_date=v_run.business_date and order_id=p_order_id and removed_at is null) then
      return jsonb_build_object('status','pos_order_conflict');
    end if;
    insert into reservation_private.pos_links (reservation_id,scope,branch_id,business_date,order_id,table_id,order_date,linked_by,run_id)
      values(v_res.id,p_scope,v_run.branch_id,v_run.business_date,p_order_id,v_table,v_order.order_date,p_actor_user_id,v_run.id)
      returning id into v_link_id;
    update reservation_private.reservations set status='arrived',version=version+1,updated_by=p_actor_user_id where id=v_res.id;
    perform reservation_private.log_event(v_res.id,null,'pos_linked',v_res.status,'arrived',
      jsonb_build_object('linkId',v_link_id,'orderId',p_order_id,'runId',v_run.id,'tableId',v_table),p_actor_user_id);
  end if;
  return jsonb_build_object('status','ok','reservation',reservation_private.reservation_json(v_res.id,true));
end $$;

create function public.reservation_pos_reconcile_v1(p_scope text, p_order_run uuid, p_sales_run bigint)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_run pos_open_orders_private.runs; v_sale public.pos_sales_sync_runs;
  v_count integer := 0; v_day date;
begin
  if p_scope is null or p_scope !~ '^[a-f0-9]{64}:[a-zA-Z0-9-]+$' or
    ((p_order_run is null) = (p_sales_run is null)) then return jsonb_build_object('status','invalid_input'); end if;
  if p_order_run is not null then
    select * into v_run from pos_open_orders_private.runs where id=p_order_run and scope=p_scope;
    if not found or v_run.business_date <> reservation_private.business_date(now())
      or not exists(select 1 from reservation_private.reservations where business_date=v_run.business_date and status in ('confirmed','arrived'))
      then return jsonb_build_object('status','idle'); end if;
  else
    select * into v_sale from public.pos_sales_sync_runs where id=p_sales_run and source='cukcuk'
      and branch_id=split_part(p_scope,':',2) and status='success' and source_complete and error_message is null;
    if not found or v_sale.finished_at is null or v_sale.finished_at not between now()-interval '10 minutes' and now()
      or not exists(select 1 from reservation_private.pos_links l join reservation_private.reservations r on r.id=l.reservation_id
        where l.scope=p_scope and l.business_date=v_sale.business_date and l.removed_at is null and r.status='arrived')
      then return jsonb_build_object('status','idle'); end if;
    v_day := reservation_private.business_date(now());
    if v_sale.business_date not in (v_day,v_day-1) then return jsonb_build_object('status','stale'); end if;
    if exists(select 1 from public.pos_sales_sync_runs s where s.source='cukcuk' and s.branch_id=v_sale.branch_id
      and s.business_date=v_sale.business_date and s.id>v_sale.id) then return jsonb_build_object('status','stale'); end if;
    select * into v_run from pos_open_orders_private.runs where scope=p_scope and business_date=v_sale.business_date
      order by started_at desc limit 1;
    if not found or v_run.finished_at not between v_sale.finished_at
        - (case when v_sale.business_date=v_day then interval '10 minutes' else interval '25 minutes' end) and now()
      then return jsonb_build_object('status','stale'); end if;
  end if;
  if not pg_try_advisory_xact_lock(hashtextextended('pos_open_orders:' || p_scope, 0))
    or not reservation_private.pos_run_usable(v_run) or v_run.branch_id<>split_part(p_scope,':',2)
    or exists(select 1 from pos_open_orders_private.runs r where r.scope=p_scope
      and r.business_date=v_run.business_date and r.started_at>v_run.started_at)
    or exists(select 1 from pos_open_orders_private.runs r where r.scope=p_scope and r.status='collecting'
      and r.lease_until>now()) then return jsonb_build_object('status','stale'); end if;
  if p_order_run is not null then
    if v_run.finished_at not between now()-interval '8 minutes' and now() then return jsonb_build_object('status','stale'); end if;
    v_count := reservation_private.pos_arrive(v_run);
  else
    v_count := reservation_private.pos_complete(v_run,v_sale);
  end if;
  return jsonb_build_object('status','ok','changed',v_count);
end $$;

create or replace function public.reservation_get_v1(p_actor_user_id bigint, p_reservation_id bigint, p_reveal_contact boolean)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_role text := reservation_private.actor_role(p_actor_user_id);
  v_reveal boolean := coalesce(p_reveal_contact, false);
  v_contact text;
begin
  if not reservation_private.can(v_role, 'view') then return jsonb_build_object('status', 'forbidden'); end if;
  if v_reveal and not reservation_private.can(v_role, 'manage') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  select customer_contact into v_contact from reservation_private.reservations where id = p_reservation_id;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_reveal and v_contact is not null then
    perform reservation_private.log_event(p_reservation_id, null, 'contact_viewed', null, null, '{}'::jsonb, p_actor_user_id);
  end if;
  return jsonb_build_object('status', 'ok',
    'reservation', case when v_role = 'staff' then reservation_private.staff_reservation_json(p_reservation_id)
      else reservation_private.reservation_json(p_reservation_id, v_reveal) end,
    'events', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'type', e.event_type,
        'fromStatus', e.from_status, 'toStatus', e.to_status, 'changes', case when v_role = 'staff' then '{}'::jsonb else e.changes end,
        'actorUserId', e.actor_user_id, 'createdAt', e.created_at) order by e.id)
      from reservation_private.reservation_events e where e.reservation_id = p_reservation_id), '[]'::jsonb),
    'posLink', case when reservation_private.can(v_role,'manage') then
      (select jsonb_build_object('orderId',l.order_id,'linkedAt',l.linked_at,'automatic',l.linked_by is null)
       from reservation_private.pos_links l where l.reservation_id=p_reservation_id and l.removed_at is null) end,
    'tableHistory', coalesce((select jsonb_agg(jsonb_build_object('linkId', l.id, 'tableId', l.table_id,
        'plannedFrom', lower(l.planned_range), 'plannedTo', upper(l.planned_range), 'linkedAt', l.linked_at,
        'releasedAt', l.released_at, 'releaseReason', case when v_role <> 'staff' then l.release_reason end) order by l.id)
      from reservation_private.reservation_table_links l where l.reservation_id = p_reservation_id), '[]'::jsonb));
end $$;

revoke all on function reservation_private.pos_run_usable(pos_open_orders_private.runs),
  reservation_private.pos_table_has_other_order(text, date, text, text[]),
  reservation_private.pos_arrive(pos_open_orders_private.runs),
  reservation_private.pos_complete(pos_open_orders_private.runs, public.pos_sales_sync_runs)
  from public, anon, authenticated, service_role;
revoke all on function public.reservation_pos_reconcile_v1(text,uuid,bigint),
  public.reservation_pos_link_v1(bigint,bigint,integer,text,text,text) from public, anon, authenticated;
grant execute on function public.reservation_pos_reconcile_v1(text,uuid,bigint),
  public.reservation_pos_link_v1(bigint,bigint,integer,text,text,text) to service_role;
commit;
