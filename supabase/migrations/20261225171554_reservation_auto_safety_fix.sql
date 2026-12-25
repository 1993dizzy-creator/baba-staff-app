begin;
set local lock_timeout = '5s';

-- For near visits, reuse the arrival horizon and reconcile freshness policy.
-- The shared collector lock does not serialize independent booking readers.
create function reservation_private.pos_available_plan_tables(p_scope text, p_now timestamptz, p_day date)
returns uuid[] language plpgsql set search_path = pg_catalog as $$
declare
  v_run pos_open_orders_private.runs;
  v_impact jsonb;
  v_unresolved boolean;
  v_occupied text[];
  v_available uuid[];
begin
  if p_scope is null or p_scope !~ '^[a-f0-9]{64}:[a-zA-Z0-9-]+$'
    or p_day <> reservation_private.business_date(p_now)
    or current_setting('transaction_isolation') <> 'read committed'
    or not pg_try_advisory_xact_lock_shared(hashtextextended('pos_open_orders:'||p_scope,0)) then
    return null;
  end if;
  select * into v_run from pos_open_orders_private.runs where scope=p_scope
    order by started_at desc limit 1;
  if not found or v_run.branch_id<>split_part(p_scope,':',2) or v_run.business_date<>p_day
    or not reservation_private.pos_scope_run_usable(v_run)
    or v_run.finished_at not between p_now-interval '8 minutes' and p_now
    or exists(select 1 from pos_open_orders_private.runs where scope=p_scope and status='collecting' and lease_until>p_now)
    then return null; end if;

  select impact into v_impact from reservation_private.pos_run_quarantine where run_id=v_run.id;
  if not reservation_private.pos_scope_allows(v_impact,'{}','{}') then return null; end if;
  if v_impact <> '[]'::jsonb then
    lock table public.pos_sales_receipts in share mode nowait;
    v_impact := reservation_private.pos_quarantine_impact(v_run,v_impact);
    if not reservation_private.pos_scope_allows(v_impact,'{}','{}') then return null; end if;
  end if;

  with active as (
    select array[o.table_name,o.last_table_name,o.merge_target_table] locations,
      (o.status_class in ('open','unknown') and nullif(btrim(o.table_name),'') is null) moving_or_unlocated
    from pos_open_orders_private.orders o
    where o.scope=p_scope and o.business_date=p_day and o.quarantined_at is null
      and (o.status_class in ('open','unknown')
        or (o.status_class='paid_candidate' and o.closure_receipt_id is null))
    union all
    select e.tables, false from pos_open_orders_private.merge_retry e
      where e.scope=p_scope and e.business_date=p_day and e.branch_id=v_run.branch_id
  ), located as (
    select a.moving_or_unlocated, tokens.names from active a
    left join lateral (
      select pos_open_orders_private.merge_table_tokens_v1(lower(btrim(n))) names
      from unnest(a.locations) n where nullif(btrim(n),'') is not null
    ) tokens on true
  )
  select coalesce(bool_or(l.moving_or_unlocated or t.name is null or not exists (
    select 1 from table_operations_private.catalog c
    where c.branch_id=v_run.branch_id and lower(btrim(c.table_name))=t.name
  )), false), array_agg(distinct t.name) filter(where t.name is not null)
  into v_unresolved,v_occupied
  from located l left join lateral unnest(l.names) t(name) on true;

  if v_unresolved then return null; end if;
  select coalesce(array_agg(c.id order by c.id),'{}') into v_available
  from reservation_private.table_catalog c
  join table_operations_private.catalog pos on pos.table_id=c.id and pos.branch_id=v_run.branch_id
  where c.display_name<>'3' and lower(c.display_name)=lower(btrim(pos.table_name))
    and not (lower(c.display_name)=any(coalesce(v_occupied,'{}')))
    and reservation_private.pos_scope_allows(v_impact,'{}',array[pos.table_name]);
  return v_available;
exception when lock_not_available or serialization_failure then
  return null;
end $$;

create function reservation_private.try_automatic_plan(p_id bigint, p_names text[], p_bar boolean, p_pos_scope text) returns boolean
language plpgsql set search_path = pg_catalog as $$
declare
  v_res reservation_private.reservations;
  v_range tstzrange;
  v_plan record;
  v_table uuid;
  v_tables uuid[];
  v_size integer;
  v_now timestamptz := statement_timestamp();
  v_near boolean;
  v_available uuid[];
begin
  select * into strict v_res from reservation_private.reservations where id = p_id;
  v_size := v_res.party_size;
  v_near := v_res.reserved_at <= v_now + interval '30 minutes';
  if v_near then
    v_available := reservation_private.pos_available_plan_tables(p_pos_scope,v_now,v_res.business_date);
    if v_available is null then return false; end if;
  end if;
  v_range := tstzrange(v_res.reserved_at, v_res.reserved_at + make_interval(mins => v_res.duration_minutes), '[)');
  if p_bar and (v_size > 11 or (cardinality(p_names) > 0 and cardinality(p_names) <> v_size))
    or (not p_bar and cardinality(p_names) > 1) then return false; end if;

  for v_plan in
    select 0 as priority, p_names names where cardinality(p_names) > 0
    union all
    select seat, array(select 'BAR' || n from generate_series(seat, seat + v_size - 1) n)
      from generate_series(1, 12 - v_size) seat where cardinality(p_names) = 0 and p_bar
    union all
    select ord::integer, array[table_name]
      from unnest(array['1','2','4','5','6','7','8','11','12','13','14','15','16','17','18'])
      with ordinality t(table_name, ord) where cardinality(p_names) = 0 and not p_bar
    order by 1
  loop
    select array_agg(id order by id) into v_tables from reservation_private.table_catalog
      where display_name = any(v_plan.names) and display_name <> '3'
        and (display_name like 'BAR%') = p_bar;
    if cardinality(v_tables) is distinct from cardinality(v_plan.names)
       or (v_near and not (v_tables <@ v_available)) then continue; end if;
    begin
      foreach v_table in array v_tables loop
        perform reservation_private.lock_plan_table(v_table);
        if reservation_private.plan_conflicts(v_table, v_range, p_id) <> '[]'::jsonb then
          raise exception 'planned table unavailable' using errcode = '23P01';
        end if;
      end loop;
      insert into reservation_private.reservation_table_links(reservation_id, table_id, planned_range, automatic_assignment)
        select p_id, t, v_range, true from unnest(v_tables) t;
      update reservation_private.reservations
        set status = 'confirmed', confirmed_at = clock_timestamp(), version = version + 1 where id = p_id;
      perform reservation_private.log_event(p_id, v_res.source_inbox_id, 'reservation_auto_assigned', 'pending', 'confirmed',
        jsonb_build_object('tableIds', v_tables, 'systemActor', 'reservation_auto'), null);
      return true;
    exception when exclusion_violation or serialization_failure or deadlock_detected then
      -- Roll back all candidate seats and their locks before trying the next plan.
      null;
    end;
  end loop;
  return false;
end $$;

create or replace function reservation_private.try_automatic_plan(p_id bigint,p_names text[],p_bar boolean)
returns boolean language sql set search_path = pg_catalog as $$
  select reservation_private.try_automatic_plan(p_id,p_names,p_bar,null)
$$;

create function reservation_private.zalo_ingest_auto(p_entry jsonb,p_candidate jsonb,p_auto_from timestamptz,p_pos_scope text)
returns jsonb language plpgsql set search_path = pg_catalog as $$
declare
  v_saved jsonb;
  v_inbox reservation_private.inbox;
  v_result jsonb;
  v_id bigint;
  v_names text[];
  v_bar boolean;
begin
  v_saved := public.reservation_inbox_ingest_v1(p_entry);
  if v_saved->>'status' is distinct from 'stored' or p_entry->>'status' is distinct from 'received'
    or p_auto_from is null or not isfinite(p_auto_from)
    or jsonb_typeof(p_candidate) is distinct from 'object' then return v_saved; end if;
  select * into strict v_inbox from reservation_private.inbox where id = (v_saved->>'inboxId')::bigint;
  if v_inbox.message_at is null or v_inbox.message_at < p_auto_from or v_inbox.received_at < p_auto_from
    or v_inbox.message_at > clock_timestamp() then return v_saved; end if;

  begin
    if jsonb_typeof(p_candidate->'tableNames') is distinct from 'array'
      or jsonb_array_length(p_candidate->'tableNames') > 11
      or jsonb_typeof(p_candidate->'bar') is distinct from 'boolean'
      or reservation_private.parse_instant(p_candidate->>'reservedAt') <= clock_timestamp() then return v_saved; end if;
    v_names := array(select jsonb_array_elements_text(p_candidate->'tableNames'));
    v_bar := (p_candidate->>'bar')::boolean;
    -- The candidate supplies visit fields only. Source, identity and duration come from the trusted ingestion path.
    v_result := reservation_private.create_reservation(null, jsonb_build_object(
      'sourceInboxId', v_inbox.id, 'customerName', p_candidate->'customerName',
      'partySize', p_candidate->'partySize', 'reservedAt', p_candidate->'reservedAt'), true);
    if v_result->>'status' is distinct from 'ok' then return v_saved; end if;
    v_id := (v_result->'reservation'->>'id')::bigint;
    if not reservation_private.try_automatic_plan(v_id,v_names,v_bar,p_pos_scope) then
      perform reservation_private.log_event(v_id, v_inbox.id, 'reservation_auto_unassigned', 'pending', 'pending',
        jsonb_build_object('systemActor', 'reservation_auto'), null);
    end if;
  exception when others then
    -- Inbox delivery stays available for staff when automation fails. No partial reservation survives.
    perform reservation_private.log_event(null, v_inbox.id, 'reservation_auto_failed', null, null,
      jsonb_build_object('systemActor', 'reservation_auto', 'errorCode', sqlstate), null);
  end;
  return v_saved;
end $$;

create or replace function public.reservation_zalo_ingest_auto_v1(p_entry jsonb,p_candidate jsonb,p_auto_from timestamptz)
returns jsonb language sql security definer set search_path = pg_catalog as $$
  select reservation_private.zalo_ingest_auto(p_entry,p_candidate,p_auto_from,null)
$$;

create function public.reservation_zalo_ingest_auto_v2(p_entry jsonb,p_candidate jsonb,p_auto_from timestamptz,p_pos_scope text)
returns jsonb language sql security definer set search_path = pg_catalog as $$
  select reservation_private.zalo_ingest_auto(p_entry,p_candidate,p_auto_from,p_pos_scope)
$$;

-- Hold completion for anchors captured with multiple seats, even if later
-- reviewed or changed. A single linked order does not attest the entire set.
alter table reservation_private.pos_links add column multiple_seats_at_link boolean not null default false;

create or replace function reservation_private.capture_pos_assignment() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  select id into new.assignment_id from reservation_private.reservation_table_links
    where reservation_id=new.reservation_id and table_id=new.table_id and released_at is null;
  if new.assignment_id is null then
    raise exception 'reservation POS assignment changed' using errcode='40001';
  end if;
  new.multiple_seats_at_link := (select count(*) from reservation_private.reservation_table_links
    where reservation_id=new.reservation_id and released_at is null)>1
    or exists(select 1 from reservation_private.reservations r
      join reservation_private.table_catalog c on c.id=new.table_id
      where r.id=new.reservation_id and r.party_size>1 and c.display_name like 'BAR%')
    or exists(select 1 from reservation_private.pos_links
      where reservation_id=new.reservation_id and multiple_seats_at_link);
  return new;
end $$;

create function reservation_private.pos_bar_group_arrival_allowed(
  p_run pos_open_orders_private.runs, p_impact jsonb, p_previous_impact jsonb,
  p_reservation bigint, p_party_size integer, p_order text
) returns boolean language plpgsql set search_path = pg_catalog as $$
declare v_seat record; v_count integer := 0;
begin
  for v_seat in
    select l.table_id,l.planned_range,r.display_name,pos.table_name
    from reservation_private.reservation_table_links l
    join reservation_private.table_catalog r on r.id=l.table_id
    left join table_operations_private.catalog pos on pos.table_id=l.table_id and pos.branch_id=p_run.branch_id
    where l.reservation_id=p_reservation and l.released_at is null
    order by l.table_id
  loop
    if v_seat.display_name not like 'BAR%' or v_seat.table_name is null
      or lower(v_seat.display_name)<>lower(btrim(v_seat.table_name)) then return false; end if;
    perform reservation_private.lock_plan_table(v_seat.table_id);
    if reservation_private.plan_conflicts(v_seat.table_id,v_seat.planned_range,p_reservation)<>'[]'::jsonb
      or not reservation_private.pos_scope_allows(p_impact,array[p_order],array[v_seat.table_name])
      or not reservation_private.pos_scope_allows(p_previous_impact,array[p_order],array[v_seat.table_name])
      or reservation_private.pos_table_has_other_order(p_run.scope,p_run.business_date,v_seat.table_name,array[p_order])
      or exists(select 1 from reservation_private.pos_links linked
        where linked.scope=p_run.scope and linked.business_date=p_run.business_date
          and linked.table_id=v_seat.table_id and linked.removed_at is null
          and linked.reservation_id<>p_reservation
          and exists(select 1 from reservation_private.reservations r where r.id=linked.reservation_id and r.status='arrived'))
      then return false; end if;
    v_count := v_count+1;
  end loop;
  return v_count>1 and v_count=p_party_size;
exception when lock_not_available or serialization_failure then
  return false;
end $$;

create or replace function reservation_private.pos_arrive(p_run pos_open_orders_private.runs)
returns integer language plpgsql set search_path = pg_catalog as $$
declare
  v_order record; v_match record; v_res reservation_private.reservations;
  v_previous pos_open_orders_private.runs; v_link bigint; v_count integer := 0;
  v_impact jsonb; v_group boolean;
begin
  select impact into v_impact from reservation_private.pos_run_quarantine where run_id=p_run.id;
  if not reservation_private.pos_scope_allows(v_impact,'{}','{}') then return 0; end if;
  if v_impact<>'[]'::jsonb then
    lock table public.pos_sales_receipts in share mode nowait;
    v_impact := reservation_private.pos_quarantine_impact(p_run,v_impact);
  end if;
  select * into v_previous from pos_open_orders_private.runs
    where scope=p_run.scope and started_at<p_run.started_at order by started_at desc limit 1;
  if not reservation_private.pos_scope_run_usable(v_previous) or v_previous.branch_id <> p_run.branch_id
    or v_previous.business_date <> p_run.business_date or v_previous.finished_at > p_run.started_at
    or p_run.started_at - v_previous.finished_at > interval '10 minutes' then return 0; end if;
  for v_order in
    -- Retain the collector's novelty evidence for one healthy retry. Match
    -- the first observed table and creation time again, in the current run.
    with proof_runs as (
      select q.id, q.started_at, q.manifest, e.impact from pos_open_orders_private.runs q
      join reservation_private.pos_run_quarantine e on e.run_id=q.id
      where q.id in (p_run.id,v_previous.id)
    ), proofs as (
      select q.id, item, baseline.finished_at from proof_runs q
      cross join lateral jsonb_array_elements(coalesce(q.manifest->'reservationNewOrders','[]'::jsonb)) item
      cross join lateral (
        select r.* from pos_open_orders_private.runs r where r.scope=p_run.scope and r.started_at<q.started_at
        order by r.started_at desc limit 1
      ) baseline
      join reservation_private.pos_run_quarantine b on b.run_id=baseline.id
      where baseline.finished_at=reservation_private.parse_instant(q.manifest->>'reservationBaselineFinishedAt')
        and reservation_private.pos_scope_allows(q.impact,array[item->>'orderId'],array[item->>'tableName'])
        and reservation_private.pos_scope_allows(b.impact,array[item->>'orderId'],array[item->>'tableName'])
        and baseline.branch_id=p_run.branch_id and baseline.business_date=p_run.business_date
        and reservation_private.pos_scope_run_usable(baseline) and baseline.finished_at<=q.started_at
        and q.started_at-baseline.finished_at<=interval '10 minutes'
    )
    select distinct on (o.order_id) o.order_id, o.order_date, c.table_id, c.table_name, proofs.id as proof_run_id
    from pos_open_orders_private.orders o join table_operations_private.catalog c
      on c.branch_id=p_run.branch_id and lower(c.table_name)=lower(btrim(o.table_name))
    join proofs on proofs.item->>'orderId'=o.order_id and proofs.item->>'tableName'=o.table_name
      and reservation_private.parse_instant(proofs.item->>'orderDate')=o.order_date
    where o.scope=p_run.scope and o.business_date=p_run.business_date and o.run_id=p_run.id
      and reservation_private.pos_scope_allows(v_impact,array[o.order_id],array[o.table_name,o.last_table_name])
      and reservation_private.pos_scope_allows(
        (select impact from reservation_private.pos_run_quarantine where run_id=v_previous.id),
        array[o.order_id],array[o.table_name,o.last_table_name])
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
        and l.reservation_id<>v_res.id and l.table_id=v_order.table_id and l.planned_range && v_match.planned_range)
      or exists(select 1 from reservation_private.reservation_table_links l join reservation_private.reservations r on r.id=l.reservation_id
        where l.table_id=v_order.table_id and l.released_at is null and r.id<>v_res.id
          and r.business_date=p_run.business_date and r.status in ('confirmed','arrived')
          and v_order.order_date between r.reserved_at-interval '30 minutes' and r.reserved_at+interval '60 minutes')
      or exists(select 1 from reservation_private.pos_links l where l.reservation_id=v_res.id and l.removed_at is null)
      or v_order.order_date not between v_res.reserved_at-interval '30 minutes' and v_res.reserved_at+interval '60 minutes' then continue; end if;
    v_group := exists(select 1 from reservation_private.reservation_table_links l
      where l.reservation_id=v_res.id and l.released_at is null and l.id<>v_match.link_id);
    if v_group and not reservation_private.pos_bar_group_arrival_allowed(p_run,v_impact,
      (select impact from reservation_private.pos_run_quarantine where run_id=v_previous.id),
      v_res.id,v_res.party_size,v_order.order_id) then continue; end if;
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

create or replace function reservation_private.pos_complete(
  p_run pos_open_orders_private.runs, p_sales_run public.pos_sales_sync_runs
) returns integer language plpgsql set search_path = pg_catalog as $$
declare
  v_link reservation_private.pos_links; v_res reservation_private.reservations;
  v_order pos_open_orders_private.orders; v_member pos_open_orders_private.orders;
  v_receipt public.pos_sales_receipts; v_receipt_order text; v_related text[];
  v_table_name text; v_receipt_count integer; v_receipt_id bigint; v_released integer; v_count integer := 0;
  v_impact jsonb; v_pos_names text[];
begin
  -- pos_revalidate_day already holds the sales receipt lock.
  select impact into v_impact from reservation_private.pos_run_quarantine where run_id=p_run.id;
  if not reservation_private.pos_scope_allows(v_impact,'{}','{}') then return 0; end if;
  if v_impact<>'[]'::jsonb then
    v_impact := reservation_private.pos_quarantine_impact(p_run,v_impact);
    if not reservation_private.pos_scope_allows(v_impact,'{}','{}') then return 0; end if;
  end if;
  for v_link in select l.* from reservation_private.pos_links l join reservation_private.reservations r on r.id=l.reservation_id
    where l.scope=p_run.scope and l.branch_id=p_run.branch_id and l.business_date=p_run.business_date and l.removed_at is null
      and l.assignment_id is not null and not l.multiple_seats_at_link and r.status='arrived'
      and not exists(select 1 from reservation_private.table_catalog c
        where c.id=l.table_id and c.display_name like 'BAR%' and r.party_size>1) order by l.reservation_id
  loop
    select * into v_res from reservation_private.reservations where id=v_link.reservation_id for update skip locked;
    if not found or v_res.status<>'arrived' or v_res.version>=2147483646
      or not exists(select 1 from reservation_private.pos_links where id=v_link.id and removed_at is null) then continue; end if;
    if not exists(select 1 from reservation_private.reservation_table_links l where l.id=v_link.assignment_id
      and l.reservation_id=v_res.id and l.table_id=v_link.table_id and l.released_at is null) then continue; end if;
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
    if (p_sales_run.request_params->'reservationReceiptVersions'->>v_receipt.id::text)
        is distinct from (select r.xmin::text from public.pos_sales_receipts r where r.id=v_receipt.id)
      or v_receipt.ref_date is null or v_receipt.ref_date<v_order.order_date or v_receipt.ref_date>p_sales_run.finished_at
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
    if v_impact<>'[]'::jsonb then
      select array_agg(n.name) into v_pos_names from pos_open_orders_private.orders o
        cross join lateral unnest(array[o.table_name,o.last_table_name,o.merge_target_table]) n(name)
        where o.scope=v_link.scope and o.business_date=v_link.business_date and o.order_id=any(v_related);
      if not reservation_private.pos_scope_allows(v_impact,v_related,
        array[v_table_name,v_receipt.raw_json->>'TableName'] || v_pos_names,v_receipt_id) then continue; end if;
    end if;
    perform reservation_private.lock_plan_table(v_link.table_id);
    perform 1 from reservation_private.reservation_table_links l where l.id=v_link.assignment_id
      and l.reservation_id=v_res.id and l.table_id=v_link.table_id and l.released_at is null for update nowait;
    if not found then continue; end if;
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
      system_released=true,release_reason='status:completed' where id=v_link.assignment_id and released_at is null;
    get diagnostics v_released = row_count;
    if v_released<>1 then raise exception 'reservation POS assignment changed' using errcode='40001'; end if;
    perform reservation_private.log_event(v_res.id,null,'status_changed','arrived','completed',
      jsonb_build_object('systemActor','reservation_pos','linkId',v_link.id,'orderId',v_link.order_id,
        'receiptOrderId',v_receipt_order,'receiptId',v_receipt_id,'receiptAt',v_receipt.ref_date,
        'runId',p_run.id,'salesRunId',p_sales_run.id,'assignmentId',v_link.assignment_id,'releasedTables',v_released),null);
    v_count := v_count+1;
  end loop;
  return v_count;
end $$;

create or replace function reservation_private.link_table(
  p_actor bigint, p_id bigint, p_version integer, p_table uuid, p_review_token text
) returns jsonb language plpgsql set search_path = pg_catalog as $$
declare
  v_res reservation_private.reservations;
  v_range tstzrange;
  v_link bigint;
  v_conflicts jsonb;
  v_token text;
begin
  if not reservation_private.can(reservation_private.actor_role(p_actor), 'manage') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_table is null or not exists (select 1 from reservation_private.table_catalog where id = p_table)
    or p_version is null or p_version < 1 or p_version >= 2147483647
    or (p_review_token is not null and p_review_token !~ '^[a-f0-9]{64}$') then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  select * into v_res from reservation_private.reservations where id = p_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_res.version is distinct from p_version then
    return jsonb_build_object('status', 'version_conflict', 'currentVersion', v_res.version);
  end if;
  if v_res.status not in ('pending', 'confirmed') or v_res.pii_purged_at is not null then
    return jsonb_build_object('status', 'invalid_transition', 'current', v_res.status);
  end if;
  perform reservation_private.lock_plan_table(p_table);
  if exists (select 1 from reservation_private.reservation_table_links
    where reservation_id = p_id and table_id = p_table and released_at is null) then
    return jsonb_build_object('status', 'ok', 'unchanged', true,
      'reservation', reservation_private.reservation_json(p_id, true));
  end if;
  if exists(select 1 from reservation_private.pos_links where reservation_id=p_id and removed_at is null) then
    return jsonb_build_object('status','pos_order_conflict');
  end if;
  -- Groups must be saved as a complete BAR plan. The existing overlap review still applies to eligible single links.
  if exists(select 1 from reservation_private.table_catalog t where t.id=p_table
    and t.display_name like 'BAR%' and (v_res.party_size<>1
      or exists(select 1 from reservation_private.reservation_table_links where reservation_id=p_id and released_at is null)))
    or exists(select 1 from reservation_private.reservation_table_links l
      join reservation_private.table_catalog t on t.id=l.table_id
      where l.reservation_id=p_id and l.released_at is null and t.display_name like 'BAR%') then
    return jsonb_build_object('status','invalid_transition');
  end if;
  v_range := tstzrange(v_res.reserved_at, v_res.reserved_at + make_interval(mins => v_res.duration_minutes), '[)');
  v_conflicts := reservation_private.plan_conflicts(p_table, v_range, p_id);
  if jsonb_array_length(v_conflicts) between 1 and 20 then
    v_token := encode(sha256(convert_to(jsonb_build_array(p_id, p_version, p_table, v_range, v_conflicts)::text, 'UTF8')), 'hex');
  end if;
  if (v_conflicts <> '[]'::jsonb and v_token is null) or p_review_token is distinct from v_token then
    return jsonb_build_object('status', 'table_conflict', 'conflictReservationId', v_conflicts->0->'reservationId',
      'conflicts', case when v_token is not null then v_conflicts else '[]'::jsonb end, 'reviewToken', v_token);
  end if;
  insert into reservation_private.reservation_table_links (reservation_id, table_id, planned_range, linked_by, overlap_review)
  values (p_id, p_table, v_range, p_actor, nullif(v_conflicts, '[]'::jsonb)) returning id into v_link;
  update reservation_private.reservations set version = version + 1, updated_by = p_actor where id = p_id;
  perform reservation_private.log_event(p_id, null, 'table_linked', v_res.status, v_res.status,
    jsonb_strip_nulls(jsonb_build_object('linkId', v_link, 'tableId', p_table, 'plannedFrom', lower(v_range),
      'plannedTo', upper(v_range), 'overlapReview', nullif(v_conflicts, '[]'::jsonb))), p_actor);
  return jsonb_build_object('status', 'ok', 'unchanged', false,
    'reservation', reservation_private.reservation_json(p_id, true));
end $$;

create or replace function public.reservation_release_table_v1(
  p_actor_user_id bigint, p_reservation_id bigint, p_expected_version integer, p_link_id bigint, p_reason text
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_res reservation_private.reservations;
  v_link reservation_private.reservation_table_links;
begin
  if not reservation_private.can(reservation_private.actor_role(p_actor_user_id), 'manage') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if char_length(p_reason) > 200 then return jsonb_build_object('status', 'invalid_input'); end if;
  if p_expected_version is null or p_expected_version < 1 or p_expected_version >= 2147483647 then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  select * into v_res from reservation_private.reservations where id = p_reservation_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_res.version is distinct from p_expected_version then
    return jsonb_build_object('status', 'version_conflict', 'currentVersion', v_res.version);
  end if;
  if v_res.status not in ('pending','confirmed') then return jsonb_build_object('status','invalid_transition'); end if;
  if exists(select 1 from reservation_private.pos_links where reservation_id=v_res.id and removed_at is null) then
    return jsonb_build_object('status','pos_order_conflict');
  end if;
  select * into v_link from reservation_private.reservation_table_links
  where id = p_link_id and reservation_id = p_reservation_id for update;
  if not found or v_link.released_at is not null then return jsonb_build_object('status', 'not_found'); end if;

  if v_res.party_size > 1 and exists (
    select 1 from reservation_private.table_catalog where id = v_link.table_id and display_name like 'BAR%'
  ) and (select count(*) from reservation_private.reservation_table_links
    where reservation_id = v_res.id and released_at is null) > 1 then
    return jsonb_build_object('status', 'invalid_transition');
  end if;

  update reservation_private.reservation_table_links set
    released_at = now(), released_by = p_actor_user_id, release_reason = coalesce(nullif(btrim(p_reason), ''), 'manual')
  where id = p_link_id;
  update reservation_private.reservations set version = version + 1, updated_by = p_actor_user_id
  where id = p_reservation_id;
  perform reservation_private.log_event(p_reservation_id, null, 'table_released', v_res.status, v_res.status,
    jsonb_build_object('linkId', p_link_id, 'tableId', v_link.table_id,
      'hasReason', nullif(btrim(p_reason), '') is not null), p_actor_user_id);
  return jsonb_build_object('status', 'ok', 'reservation', reservation_private.reservation_json(p_reservation_id, true));
end $$;

create or replace function public.reservation_update_v1(
  p_actor_user_id bigint, p_reservation_id bigint, p_expected_version integer, p_input jsonb
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_old reservation_private.reservations;
  v_new reservation_private.reservations;
  v_reserved_at timestamptz;
  v_fields text[] := '{}';
  v_before jsonb := '{}'; v_after jsonb := '{}';
begin
  if not reservation_private.can(reservation_private.actor_role(p_actor_user_id), 'manage') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if jsonb_typeof(p_input) is distinct from 'object' then return jsonb_build_object('status', 'invalid_input'); end if;
  if p_expected_version is null or p_expected_version < 1 or p_expected_version >= 2147483647 then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  select * into v_old from reservation_private.reservations where id = p_reservation_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_old.version is distinct from p_expected_version then
    return jsonb_build_object('status', 'version_conflict', 'currentVersion', v_old.version);
  end if;
  if v_old.status not in ('pending', 'confirmed') or v_old.pii_purged_at is not null then
    return jsonb_build_object('status', 'invalid_transition', 'current', v_old.status);
  end if;

  v_new := v_old;
  if p_input ? 'reservedAt' then
    v_reserved_at := reservation_private.parse_instant(p_input->>'reservedAt');
    if v_reserved_at is null then return jsonb_build_object('status', 'invalid_input'); end if;
    v_new.reserved_at := v_reserved_at;
  end if;
  begin
    if p_input ? 'customerName' then v_new.customer_name := btrim(p_input->>'customerName'); end if;
    if p_input ? 'customerContact' then v_new.customer_contact := nullif(btrim(p_input->>'customerContact'), ''); end if;
    if p_input ? 'partySize' then v_new.party_size := (p_input->>'partySize')::integer; end if;
    if p_input ? 'durationMinutes' then v_new.duration_minutes := (p_input->>'durationMinutes')::integer; end if;
    if p_input ? 'note' then v_new.note := nullif(btrim(p_input->>'note'), ''); end if;
  exception when invalid_text_representation or numeric_value_out_of_range then
    return jsonb_build_object('status', 'invalid_input');
  end;

  if v_new.party_size is distinct from v_old.party_size and exists (
    select 1 from reservation_private.reservation_table_links l
    join reservation_private.table_catalog t on t.id=l.table_id
    where l.reservation_id=v_old.id and l.released_at is null and t.display_name like 'BAR%'
  ) then return jsonb_build_object('status','bar_plan_required'); end if;
  -- Personal fields are recorded by name only.
  if v_new.customer_name is distinct from v_old.customer_name then v_fields := array_append(v_fields, 'customerName'); end if;
  if v_new.customer_contact is distinct from v_old.customer_contact then v_fields := array_append(v_fields, 'customerContact'); end if;
  if v_new.note is distinct from v_old.note then v_fields := array_append(v_fields, 'note'); end if;
  if v_new.party_size is distinct from v_old.party_size then
    v_fields := array_append(v_fields, 'partySize');
    v_before := v_before || jsonb_build_object('partySize', v_old.party_size);
    v_after := v_after || jsonb_build_object('partySize', v_new.party_size);
  end if;
  if v_new.reserved_at is distinct from v_old.reserved_at then
    v_fields := array_append(v_fields, 'reservedAt');
    v_before := v_before || jsonb_build_object('reservedAt', v_old.reserved_at, 'businessDate', v_old.business_date);
    v_after := v_after || jsonb_build_object('reservedAt', v_new.reserved_at,
      'businessDate', reservation_private.business_date(v_new.reserved_at));
  end if;
  if v_new.duration_minutes is distinct from v_old.duration_minutes then
    v_fields := array_append(v_fields, 'durationMinutes');
    v_before := v_before || jsonb_build_object('durationMinutes', v_old.duration_minutes);
    v_after := v_after || jsonb_build_object('durationMinutes', v_new.duration_minutes);
  end if;
  if cardinality(v_fields) = 0 then
    return jsonb_build_object('status', 'ok', 'unchanged', true,
      'reservation', reservation_private.reservation_json(p_reservation_id, true));
  end if;

  begin
    update reservation_private.reservations set
      customer_name = v_new.customer_name, customer_contact = v_new.customer_contact,
      party_size = v_new.party_size, reserved_at = v_new.reserved_at,
      duration_minutes = v_new.duration_minutes, note = v_new.note,
      version = version + 1, updated_by = p_actor_user_id
    where id = p_reservation_id;
    update reservation_private.reservation_table_links set
      planned_range = tstzrange(v_new.reserved_at, v_new.reserved_at + make_interval(mins => v_new.duration_minutes), '[)')
    where reservation_id = p_reservation_id and released_at is null;
  exception
    when exclusion_violation then
      return jsonb_build_object('status', 'table_conflict');
    when not_null_violation or check_violation then
      return jsonb_build_object('status', 'invalid_input');
  end;

  perform reservation_private.log_event(p_reservation_id, null, 'reservation_updated', v_old.status, v_old.status,
    jsonb_build_object('fields', to_jsonb(v_fields), 'before', v_before, 'after', v_after), p_actor_user_id);
  return jsonb_build_object('status', 'ok', 'unchanged', false,
    'reservation', reservation_private.reservation_json(p_reservation_id, true));
end $$;

create function reservation_private.replace_tables(
  p_actor_user_id bigint, p_reservation_id bigint, p_expected_version integer, p_table_ids uuid[], p_party_size integer
) returns jsonb language plpgsql set search_path = pg_catalog as $$
declare
  v_res reservation_private.reservations;
  v_before uuid[];
  v_after uuid[];
  v_pos boolean;
  v_bar_count integer;
  v_party_size integer;
  v_had_bar boolean;
  v_table uuid;
  v_range tstzrange;
begin
  if not reservation_private.can(reservation_private.actor_role(p_actor_user_id), 'manage') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_expected_version is null or p_expected_version < 1 or p_expected_version >= 2147483647
    or coalesce(cardinality(p_table_ids),0) not between 1 and 26 then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  select array_agg(id order by id), count(*) filter (where display_name like 'BAR%')
    into v_after, v_bar_count
    from reservation_private.table_catalog where id = any(p_table_ids) and display_name <> '3';
  if cardinality(v_after) is distinct from cardinality(p_table_ids) then
    return jsonb_build_object('status', 'invalid_input');
  end if;

  select * into v_res from reservation_private.reservations where id = p_reservation_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_res.version is distinct from p_expected_version then
    return jsonb_build_object('status', 'version_conflict', 'currentVersion', v_res.version);
  end if;
  if v_res.status not in ('pending','confirmed') or v_res.pii_purged_at is not null then
    return jsonb_build_object('status', 'invalid_transition');
  end if;
  select exists(select 1 from reservation_private.pos_links where reservation_id = v_res.id and removed_at is null) into v_pos;
  if v_pos then return jsonb_build_object('status', 'pos_order_conflict'); end if;

  select coalesce(array_agg(table_id order by table_id),'{}') into v_before
    from reservation_private.reservation_table_links where reservation_id = v_res.id and released_at is null;
  v_party_size := coalesce(p_party_size,v_res.party_size);
  select exists(select 1 from reservation_private.table_catalog where id=any(v_before) and display_name like 'BAR%') into v_had_bar;
  if v_party_size not between 1 and 200 or (p_party_size is not null and not v_had_bar and v_bar_count=0) then
    return jsonb_build_object('status','invalid_input');
  end if;
  if v_before = v_after and v_party_size=v_res.party_size then
    return jsonb_build_object('status','ok','reservation',reservation_private.reservation_json(v_res.id,true));
  end if;
  if v_bar_count > 0 and (v_bar_count <> cardinality(v_after) or v_bar_count <> v_party_size) then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  v_range := tstzrange(v_res.reserved_at,v_res.reserved_at + make_interval(mins => v_res.duration_minutes),'[)');
  for v_table in select distinct t from unnest(v_before || v_after) t order by t loop
    perform reservation_private.lock_plan_table(v_table);
    if v_table = any(v_after) and not (v_table = any(v_before))
      and reservation_private.plan_conflicts(v_table,v_range,v_res.id) <> '[]'::jsonb then
      return jsonb_build_object('status','table_conflict');
    end if;
  end loop;

  update reservation_private.reservation_table_links
    set released_at = clock_timestamp(), released_by = p_actor_user_id, release_reason = 'table_replaced'
    where reservation_id = v_res.id and released_at is null and not (table_id = any(v_after));
  insert into reservation_private.reservation_table_links(reservation_id,table_id,planned_range,linked_by)
    select v_res.id,t,v_range,p_actor_user_id from unnest(v_after) t where not (t = any(v_before));
  update reservation_private.reservations set party_size=v_party_size, version = version + 1, updated_by = p_actor_user_id where id = v_res.id;
  perform reservation_private.log_event(v_res.id, null, 'tables_replaced', v_res.status, v_res.status,
    jsonb_build_object('previousTableIds',v_before,'tableIds',v_after,'beforePartySize',v_res.party_size,'partySize',v_party_size), p_actor_user_id);
  return jsonb_build_object('status','ok','reservation',reservation_private.reservation_json(v_res.id,true));
end $$;

create or replace function public.reservation_replace_tables_v1(p_actor_user_id bigint,p_reservation_id bigint,p_expected_version integer,p_table_ids uuid[])
returns jsonb language sql security definer set search_path = pg_catalog as $$
  select reservation_private.replace_tables(p_actor_user_id,p_reservation_id,p_expected_version,p_table_ids,null)
$$;

create function public.reservation_replace_tables_party_v1(p_actor_user_id bigint,p_reservation_id bigint,p_expected_version integer,p_table_ids uuid[],p_party_size integer)
returns jsonb language sql security definer set search_path = pg_catalog as $$
  select reservation_private.replace_tables(p_actor_user_id,p_reservation_id,p_expected_version,p_table_ids,p_party_size)
$$;

revoke all on function reservation_private.pos_available_plan_tables(text,timestamptz,date),
  reservation_private.try_automatic_plan(bigint,text[],boolean,text),
  reservation_private.zalo_ingest_auto(jsonb,jsonb,timestamptz,text),
  reservation_private.pos_bar_group_arrival_allowed(pos_open_orders_private.runs,jsonb,jsonb,bigint,integer,text),
  reservation_private.replace_tables(bigint,bigint,integer,uuid[],integer) from public, anon, authenticated, service_role;
revoke all on function public.reservation_zalo_ingest_auto_v2(jsonb,jsonb,timestamptz,text),
  public.reservation_replace_tables_party_v1(bigint,bigint,integer,uuid[],integer) from public, anon, authenticated;
grant execute on function public.reservation_zalo_ingest_auto_v2(jsonb,jsonb,timestamptz,text),
  public.reservation_replace_tables_party_v1(bigint,bigint,integer,uuid[],integer) to service_role;

commit;
