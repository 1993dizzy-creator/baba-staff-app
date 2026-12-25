begin;
set local lock_timeout = '5s';

-- Immutable evidence from the final collector state. It expires with the existing run history.
create table reservation_private.pos_run_quarantine (
  run_id uuid primary key references pos_open_orders_private.runs(id) on delete cascade,
  impact jsonb not null
);
alter table reservation_private.pos_run_quarantine enable row level security;
revoke all on reservation_private.pos_run_quarantine from public, anon, authenticated, service_role;

-- Build one component per quarantined order. Include explicit merge edges in both
-- directions and match receipts by exact id or provider OrderId for this branch/day.
-- A component without verified location or with an unresolved edge holds the entire run.
create function reservation_private.pos_quarantine_impact(p_run pos_open_orders_private.runs, p_retained jsonb)
returns jsonb language sql stable set search_path = pg_catalog as $$
  with recursive seeds as materialized (
    select o.order_id, a->'previousOrder' prior, a->'releasedClosure' released, k.retained,
      coalesce(a->>'carried' = 'true', true) carried
    from pos_open_orders_private.orders o
    left join lateral (
      select a from jsonb_array_elements(coalesce(p_run.manifest->'quarantinedOrders','[]'::jsonb)) a
      where a->>'orderId'=o.order_id
    ) audit on true
    left join lateral (
      select retained from jsonb_array_elements(coalesce(p_retained,'[]'::jsonb)) retained
      where retained->>'seed'=o.order_id
    ) k on true
    where o.scope=p_run.scope and o.business_date=p_run.business_date and o.quarantined_at is not null
  ), orders as materialized (
    select o.order_id, o.table_name, o.last_table_name, o.merge_target_table,
      o.merge_target_order_id, o.closure_merged_into_order_id, o.closure_receipt_id
    from pos_open_orders_private.orders o
    where exists(select 1 from seeds) and o.scope=p_run.scope and o.business_date=p_run.business_date
  ), retry as materialized (
    select e.target->>'orderId' target, array(select lower(t) from unnest(e.tables) t) tables,
      unnest(e.members) member
    from pos_open_orders_private.merge_retry e
    where e.scope=p_run.scope and e.business_date=p_run.business_date and e.branch_id=p_run.branch_id
  ), receipts as materialized (
    select x.id, nullif(lower(btrim(x.raw_json->>'OrderId')),'') order_id, x.raw_json->>'TableName' table_name
    from public.pos_sales_receipts x
    where exists(select 1 from seeds) and x.source='cukcuk' and x.branch_id=p_run.branch_id
      and x.business_date between p_run.business_date and p_run.business_date+1
  ), pairs as (
    select 'o:'||o.order_id a, 'o:'||o.merge_target_order_id b from orders o
    union all select 'o:'||o.order_id, 'o:'||o.closure_merged_into_order_id from orders o
    union all select 'o:'||o.order_id, 'r:'||o.closure_receipt_id from orders o
    union all select 'o:'||x.order_id, 'r:'||x.id from receipts x
    union all select 'o:'||r.member, 'o:'||r.target from retry r
    union all select 'o:'||s.order_id, 'o:'||(s.prior->>'mergeTargetOrderId') from seeds s
    union all select 'o:'||s.order_id, 'o:'||coalesce(s.released->>'mergedIntoOrderId',s.prior->>'closureMergedIntoOrderId') from seeds s
    union all select 'o:'||s.order_id, 'r:'||coalesce(s.released->>'receiptId',s.prior->>'closureReceiptId') from seeds s
    union all select 'o:'||s.order_id, n from seeds s
      cross join lateral jsonb_array_elements_text(coalesce(s.retained->'nodes','[]'::jsonb)) n
  ), edges as materialized (
    select a,b from pairs where b is not null union select b,a from pairs where b is not null
  ), component(seed,node) as (
    select s.order_id,'o:'||s.order_id from seeds s
    union
    select c.seed,e.b from component c join edges e on e.a=c.node
  ), locations(node, tables) as (
    select 'o:'||o.order_id, n.tables from orders o cross join lateral (
      select pos_open_orders_private.merge_table_tokens_v1(lower(nullif(btrim(name),''))) tables
      from unnest(array[o.table_name,o.last_table_name,o.merge_target_table]) name
      where nullif(btrim(name),'') is not null
    ) n
    union all select 'o:'||o.order_id,null from orders o
      where coalesce(nullif(btrim(o.table_name),''),nullif(btrim(o.last_table_name),'')) is null
    union all select 'o:'||s.order_id,pos_open_orders_private.merge_table_tokens_v1(lower(name)) from seeds s
      cross join lateral unnest(array[s.prior->>'tableName',s.prior->>'lastTableName',s.prior->>'mergeTargetTable']) name
      where nullif(btrim(name),'') is not null
    union all select 'o:'||r.target,r.tables from retry r
    union all select 'r:'||x.id,case when x.order_id is not null
      then pos_open_orders_private.merge_table_tokens_v1(lower(x.table_name)) end from receipts x
  ), per_seed as (
    select s.order_id, array_agg(distinct c.node order by c.node) nodes,
      array_agg(distinct t.name order by t.name) filter(where t.name is not null) tables,
      bool_or(t.name is null or not exists (
        select 1 from table_operations_private.catalog cat
        where cat.branch_id=p_run.branch_id and lower(btrim(cat.table_name))=t.name
      )) or (s.carried and s.retained is null) or s.retained->'tables' = 'null'::jsonb as unresolved
    from seeds s join component c on c.seed=s.order_id
    left join locations loc on loc.node=c.node
    left join lateral unnest(loc.tables) t(name) on true
    group by s.order_id,s.carried,s.retained
  )
  select coalesce(jsonb_agg(jsonb_build_object('seed',s.order_id,'nodes',s.nodes,'tables',case when not coalesce(s.unresolved,false)
    then (select array_agg(distinct name order by name) from (
      select unnest(s.tables) name union all
      select jsonb_array_elements_text(coalesce(nullif(k.retained->'tables','null'::jsonb),'[]'::jsonb))
    ) names) end) order by s.order_id),'[]'::jsonb)
  from per_seed s join seeds k on k.order_id=s.order_id
$$;

create function reservation_private.pos_scope_allows(p_impact jsonb, p_orders text[], p_names text[], p_receipt bigint default null)
returns boolean language sql stable set search_path = pg_catalog as $$
  select case when p_impact is null then false when p_impact='[]'::jsonb then true else
    not exists (
      select 1 from jsonb_array_elements(p_impact) q
      where q->'tables'='null'::jsonb or q->'nodes' ?| array(
        select 'o:'||o from unnest(p_orders) o union all select 'r:'||p_receipt where p_receipt is not null
      ) or exists (
        select 1 from unnest(p_names) name
        cross join lateral (select pos_open_orders_private.merge_table_tokens_v1(lower(name)) tokens) t
        where name is not null and (t.tokens is null or q->'tables' ?| t.tokens)
      )
    ) end
$$;

create function reservation_private.pos_scope_run_usable(p_run pos_open_orders_private.runs)
returns boolean language sql stable set search_path = pg_catalog as $$
  select coalesce(p_run.status='committed' and p_run.finished_at is not null and p_run.manifest->>'mode'='full'
    and exists(select 1 from reservation_private.pos_run_quarantine q where q.run_id=p_run.id), false)
$$;

-- Run after the last-table, merge/retry and quarantine steps have all finished,
-- under their existing scope lock. Client counts and pre-commit scope are never
-- used as evidence. Replays cannot overwrite the attestation.
create function pos_open_orders_private.commit_with_reservation_scope_v1(
  p_run_id uuid, p_owner_token uuid, p_manifest jsonb, p_orders jsonb
) returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  v_result jsonb;
  v_run pos_open_orders_private.runs;
  v_prior jsonb;
  v_impact jsonb;
begin
  v_result := pos_open_orders_private.commit_with_merge_retry_v1(p_run_id,p_owner_token,p_manifest,p_orders);
  if p_manifest->'reservationScopeVersion' is distinct from '1'::jsonb
    or v_result->>'status'<>'committed' or v_result->'replay'='true'::jsonb then return v_result; end if;

  -- An unavailable proof defers reservation processing while leaving the committed POS facts intact.
  begin
    select * into strict v_run from pos_open_orders_private.runs where id=p_run_id and status='committed';
    if v_run.manifest->>'mode' is distinct from 'full' then return v_result; end if;
    select q.impact into v_prior from (
      select id from pos_open_orders_private.runs where scope=v_run.scope and branch_id=v_run.branch_id
        and business_date=v_run.business_date and status='committed' and started_at<v_run.started_at
      order by started_at desc limit 1
    ) r join reservation_private.pos_run_quarantine q on q.run_id=r.id;
    v_impact := reservation_private.pos_quarantine_impact(v_run,v_prior);
    if jsonb_array_length(v_impact) <> coalesce((v_result->>'quarantined')::integer,0) then return v_result; end if;
    insert into reservation_private.pos_run_quarantine values(v_run.id,v_impact);
    return v_result || jsonb_build_object('reservationScopeReady',
      reservation_private.pos_scope_allows(v_impact,'{}','{}'));
  exception when query_canceled or assert_failure or others then
    -- OTHERS excludes cancellation and assertion failures. This subtransaction
    -- rolls back the optional attestation only, including any partial insert.
    return v_result;
  end;
end $$;

revoke all on function reservation_private.pos_quarantine_impact(pos_open_orders_private.runs,jsonb),
  reservation_private.pos_scope_allows(jsonb,text[],text[],bigint),
  reservation_private.pos_scope_run_usable(pos_open_orders_private.runs),
  pos_open_orders_private.commit_with_reservation_scope_v1(uuid,uuid,jsonb,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function pos_open_orders_private.commit_with_reservation_scope_v1(uuid,uuid,jsonb,jsonb) to service_role;

create or replace function public.pos_open_orders_read(p_scope text, p_business_date date)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select pos_open_orders_private.read_with_merge_retry_v1(p_scope,p_business_date)
    || jsonb_build_object('reservationScopeVersion',1)
$$;

create or replace function public.pos_open_orders_commit(p_run_id uuid, p_owner_token uuid, p_manifest jsonb, p_orders jsonb)
returns jsonb language sql volatile security invoker set search_path = '' as $$
  select pos_open_orders_private.commit_with_reservation_scope_v1(p_run_id,p_owner_token,p_manifest,p_orders)
$$;

create or replace function reservation_private.pos_arrive(p_run pos_open_orders_private.runs)
returns integer language plpgsql set search_path = pg_catalog as $$
declare
  v_order record; v_match record; v_res reservation_private.reservations;
  v_previous pos_open_orders_private.runs; v_link bigint; v_count integer := 0;
  v_impact jsonb;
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
      and l.assignment_id is not null and r.status='arrived' order by l.reservation_id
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
create or replace function reservation_private.pos_revalidate_day(p_scope text,p_day date,p_now timestamptz)
returns integer language plpgsql set search_path=pg_catalog as $$
declare
  v_run pos_open_orders_private.runs;
  v_sale public.pos_sales_sync_runs;
  v_branch text := split_part(p_scope,':',2);
  v_today date := reservation_private.business_date(p_now);
  v_cutoff timestamptz := (p_day+1+time '03:00') at time zone 'Asia/Ho_Chi_Minh';
begin
  if p_day not in (v_today,v_today-1)
    or not exists(select 1 from reservation_private.pos_links l
      join reservation_private.reservations r on r.id=l.reservation_id
      where l.scope=p_scope and l.branch_id=v_branch and l.business_date=p_day
        and l.removed_at is null and l.assignment_id is not null and r.status='arrived') then return 0; end if;

  -- Acquire in the same order every time and defer if either writer is active.
  -- The exception block releases any partial locks and changes on deferral.
  lock table pos_ingest_private.runs, public.pos_sales_sync_runs, public.pos_sales_receipts in share mode nowait;
  if exists(select 1 from public.pos_sales_sync_runs s where s.source='cukcuk'
    and s.branch_id=v_branch and s.business_date between p_day and p_day+1 and s.status='running') then return 0; end if;
  select * into v_sale from public.pos_sales_sync_runs s where s.source='cukcuk'
    and s.branch_id=v_branch and s.business_date=p_day order by s.id desc limit 1;
  if not found or v_sale.status is distinct from 'success' or v_sale.source_complete is not true
    or v_sale.error_message is not null or v_sale.finished_at is null or v_sale.finished_at>p_now
    or jsonb_typeof(v_sale.request_params->'reservationReceiptVersions') is distinct from 'object' then return 0; end if;
  -- The alternate ingestion engine may be fetching before it publishes a sales
  -- run. Its newer or active claims cannot certify the earlier paging evidence.
  if exists(select 1 from pos_ingest_private.runs i where i.branch_id=v_branch
    and i.business_date between p_day and p_day+1
    and ((i.status='collecting' and i.lease_until>p_now)
      or (i.business_date=p_day and i.started_at>=v_sale.started_at))) then return 0; end if;

  select * into v_run from pos_open_orders_private.runs r where r.scope=p_scope and r.business_date=p_day
    order by r.started_at desc limit 1;
  if not found or not reservation_private.pos_scope_run_usable(v_run)
    or v_run.branch_id<>v_branch or v_run.finished_at>p_now then return 0; end if;
  if p_day=v_today then
    if v_run.finished_at<p_now-interval '10 minutes' or v_sale.finished_at<p_now-interval '10 minutes'
      or v_run.finished_at not between v_sale.finished_at-interval '10 minutes' and v_sale.finished_at+interval '10 minutes'
      then return 0; end if;
  elsif v_run.finished_at not between v_cutoff-interval '25 minutes' and v_cutoff
    or v_sale.started_at is null or v_sale.started_at not between v_cutoff-interval '4 minutes' and v_cutoff+interval '15 minutes'
    or v_sale.finished_at not between v_cutoff and v_cutoff+interval '30 minutes' then return 0;
  end if;

  return reservation_private.pos_complete(v_run,v_sale);
exception when lock_not_available or serialization_failure then
  return 0;
end $$;
create or replace function public.reservation_pos_reconcile_v1(p_scope text,p_order_run uuid,p_sales_run bigint)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  v_run pos_open_orders_private.runs;
  v_now timestamptz := statement_timestamp();
  v_today date := reservation_private.business_date(v_now);
  v_count integer := 0;
begin
  if p_scope is null or p_scope !~ '^[a-f0-9]{64}:[a-zA-Z0-9-]+$'
    or ((p_order_run is null)=(p_sales_run is null)) then return jsonb_build_object('status','invalid_input'); end if;
  if current_setting('transaction_isolation')<>'read committed' then return jsonb_build_object('status','stale'); end if;
  if p_order_run is not null then
    select * into v_run from pos_open_orders_private.runs where id=p_order_run and scope=p_scope
      and branch_id=split_part(p_scope,':',2) and business_date=v_today;
    if not found then return jsonb_build_object('status','idle'); end if;
  elsif not exists(select 1 from public.pos_sales_sync_runs s where s.id=p_sales_run and s.source='cukcuk'
    and s.branch_id=split_part(p_scope,':',2) and s.business_date in (v_today,v_today-1)
    and s.status='success') then return jsonb_build_object('status','idle');
  end if;
  if not pg_try_advisory_xact_lock(hashtextextended('pos_open_orders:'||p_scope,0))
    or exists(select 1 from pos_open_orders_private.runs r where r.scope=p_scope and r.status='collecting'
      and r.lease_until>v_now) then return jsonb_build_object('status','stale'); end if;

  if p_order_run is not null and reservation_private.pos_scope_run_usable(v_run)
    and v_run.finished_at between v_now-interval '8 minutes' and v_now
    and not exists(select 1 from pos_open_orders_private.runs r where r.scope=p_scope
      and r.business_date=v_today and r.started_at>v_run.started_at)
    and exists(select 1 from reservation_private.reservations where business_date=v_today and status in ('confirmed','arrived')) then
    begin
      v_count := reservation_private.pos_arrive(v_run);
    exception when lock_not_available or serialization_failure then
      -- A staff edit may defer arrival. Completion still gets its own attempt.
      null;
    end;
  end if;
  v_count := v_count+reservation_private.pos_revalidate_day(p_scope,v_today,v_now);
  v_count := v_count+reservation_private.pos_revalidate_day(p_scope,v_today-1,v_now);
  return jsonb_build_object('status','ok','changed',v_count);
end $$;

commit;
