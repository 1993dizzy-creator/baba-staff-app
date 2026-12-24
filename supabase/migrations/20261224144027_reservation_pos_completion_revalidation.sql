begin;
set local lock_timeout = '5s';

-- Historical links have no trustworthy assignment identity. Leave them for
-- staff review instead of inferring the assignment from the current table.
alter table reservation_private.pos_links
  add column assignment_id bigint references reservation_private.reservation_table_links(id);
create index reservation_pos_ingest_branch_date_idx on pos_ingest_private.runs(branch_id,business_date,started_at desc);

create function reservation_private.capture_pos_assignment() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  select id into new.assignment_id from reservation_private.reservation_table_links
    where reservation_id=new.reservation_id and table_id=new.table_id and released_at is null;
  if new.assignment_id is null then
    raise exception 'reservation POS assignment changed' using errcode='40001';
  end if;
  return new;
end $$;
create trigger capture_pos_assignment before insert on reservation_private.pos_links
for each row execute function reservation_private.capture_pos_assignment();

-- The existing sales run update carries the observed paid headers, never raw
-- receipts. Keep only the exact stored row versions that match the observations.
-- Any failed capture drops the evidence without failing the original sales run.
create function reservation_private.capture_pos_receipt_versions() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare
  v_observed_at timestamptz;
  v_observations jsonb := new.request_params->'reservationReceiptObservations';
  v_versions jsonb;
begin
  new.request_params := new.request_params
    - 'reservationReceiptObservations' - 'reservationReceiptVersions';
  v_observed_at := reservation_private.parse_instant(new.request_params->>'reservationReceiptObservedAt');
  new.request_params := new.request_params - 'reservationReceiptObservedAt';
  if old.status is distinct from 'running' or new.status is distinct from 'success'
    or new.source is distinct from 'cukcuk' or new.source_complete is not true or new.error_message is not null
    or v_observed_at is null or new.started_at is null or new.finished_at is null
    or v_observed_at not between new.started_at and new.finished_at
    or jsonb_typeof(v_observations) is distinct from 'array'
    or not exists(select 1 from reservation_private.reservations r where r.business_date=new.business_date
      and r.status in ('confirmed','arrived')) then return new; end if;

  select jsonb_object_agg(q.id,q.row_version) into v_versions from (
    select r.id::text id,min(r.xmin::text) row_version
    from jsonb_to_recordset(v_observations) as o(id bigint, ref_id text,
      ref_date timestamptz, final_amount numeric, order_id text, table_name text, written_by_run boolean)
    join public.pos_sales_receipts r on r.id=o.id and r.ref_id=o.ref_id
    where r.source=new.source and r.branch_id=new.branch_id and r.business_date=new.business_date
      and r.ref_date=o.ref_date and r.final_amount=o.final_amount
      and r.payment_status=3 and r.is_canceled=false and r.is_modified is not true
      and lower(btrim(r.raw_json->>'OrderId'))=o.order_id
      and (r.raw_json->>'TableName') is not distinct from o.table_name
      and r.synced_at<=v_observed_at
      -- The receipt update trigger also stamps inventory metadata writes. Allow
      -- a later stamp only for this run's saved generation and payment state.
      and (r.updated_at<=v_observed_at or (
        o.written_by_run is true and r.synced_at=v_observed_at and r.updated_at<=new.finished_at
        and (r.status_changed_at is null or r.status_changed_at<=v_observed_at)))
    group by r.id having count(*)=1
  ) q;
  if v_versions is not null then
    new.request_params := new.request_params || jsonb_build_object('reservationReceiptVersions',v_versions);
  end if;
  return new;
exception when others then
  new.request_params := new.request_params
    - 'reservationReceiptObservations' - 'reservationReceiptObservedAt' - 'reservationReceiptVersions';
  return new;
end $$;

create trigger capture_reservation_receipt_versions before update of status on public.pos_sales_sync_runs
for each row when (new.request_params ? 'reservationReceiptObservations')
execute function reservation_private.capture_pos_receipt_versions();

create or replace function reservation_private.pos_complete(
  p_run pos_open_orders_private.runs, p_sales_run public.pos_sales_sync_runs
) returns integer language plpgsql set search_path = pg_catalog as $$
declare
  v_link reservation_private.pos_links; v_res reservation_private.reservations;
  v_order pos_open_orders_private.orders; v_member pos_open_orders_private.orders;
  v_receipt public.pos_sales_receipts; v_receipt_order text; v_related text[];
  v_table_name text; v_receipt_count integer; v_receipt_id bigint; v_released integer; v_count integer := 0;
begin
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

-- Re-read the latest sales and order evidence together, whichever existing
-- collector wakes us. On rollover only a near-cutoff full snapshot and a
-- completed final sales run for the just-closed day may be retried.
create function reservation_private.pos_revalidate_day(p_scope text,p_day date,p_now timestamptz)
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
  if not found or not reservation_private.pos_run_usable(v_run)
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

  if p_order_run is not null and reservation_private.pos_run_usable(v_run)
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

revoke all on function reservation_private.capture_pos_assignment(),
  reservation_private.capture_pos_receipt_versions(),
  reservation_private.pos_revalidate_day(text,date,timestamptz)
  from public,anon,authenticated,service_role;

commit;
