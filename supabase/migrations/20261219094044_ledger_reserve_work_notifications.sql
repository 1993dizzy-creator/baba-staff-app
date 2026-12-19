-- BABA-NOTIFICATION-08-C: reserve allocation awaiting confirmation -> common notification system.
-- Work definition = the existing admin work summary: a pending scheduled allocation of an active
-- plan whose scheduled month <= the current business month (Vietnam, 03:00 boundary).
-- No reserve/ledger function body, amount, balance or posting is changed. Business tables only get
-- AFTER triggers that close an open notification and never fail the business write.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

insert into notification_private.types(code,domain,access_roles,default_severity)
values ('ledger.reserve_allocation_pending','ledger',array['owner','master'],'warning');
-- Registered OFF (in-app ON / push OFF once enabled), like every new type.
insert into notification_private.policies(type_code,enabled,in_app_enabled,push_enabled,rules)
values ('ledger.reserve_allocation_pending',false,true,false,
  '{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}'::jsonb);
insert into notification_private.type_push_areas(type_code,area_code,requires_occurred_at)
values ('ledger.reserve_allocation_pending','LEDGER',true);

-- One row per allocation decided as work. 'disabled' = it became work while the type was OFF (or
-- before its latest policy change): never sent later, even after the type is turned ON.
-- 'created' keeps the policy revision of that decision; push requires it to be unchanged.
-- A transient failure leaves no row, so the next sweep retries it.
create table notification_private.reserve_work_occurrences (
  allocation_id bigint primary key,
  occurred_at timestamptz not null,
  state text not null check (state in ('disabled','created')),
  policy_revision integer,
  notification_id bigint references notification_private.notifications(id),
  recorded_at timestamptz not null default now(),
  constraint reserve_work_occurrences_created_check check (state <> 'created' or policy_revision is not null)
);
alter table notification_private.reserve_work_occurrences enable row level security;
revoke all on notification_private.reserve_work_occurrences from public,anon,authenticated,service_role;

-- Business month of an instant: Vietnam calendar minus the 03:00 business-day boundary
-- (same rule as getBusinessDate and the reserve RPCs).
create function notification_private.reserve_business_month(p_at timestamptz) returns date
language sql stable set search_path = pg_catalog as $$
  select date_trunc('month',((p_at at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours'))::date
$$;

-- The instant a scheduled month becomes the business month (day 1, 03:00 Vietnam).
create function notification_private.reserve_month_due_at(p_month date) returns timestamptz
language sql stable set search_path = pg_catalog as $$
  select (p_month::timestamp + interval '3 hours') at time zone 'Asia/Ho_Chi_Minh'
$$;

create function notification_private.reserve_work_due(p_allocation bigint) returns boolean
language sql stable set search_path = pg_catalog, public as $$
  select exists (
    select 1 from public.ledger_reserve_scheduled_allocations s
    join public.ledger_reserve_plans p on p.id = s.reserve_plan_id
    where s.id = p_allocation and s.status = 'pending' and p.is_active
      and s.scheduled_month <= notification_private.reserve_business_month(now()))
$$;

-- Push only while the work is still current, recent, and decided under the policy revision that is
-- still in force (any later policy change, including push OFF -> ON, stops it: same rule as sales).
create function notification_private.reserve_push_current(p_type text,p_key text,p_subject text,p_at timestamptz)
returns boolean language sql stable set search_path = pg_catalog, public as $$
  select case when p_type is distinct from 'ledger.reserve_allocation_pending' then true
    else p_at is not null and p_at > now() - interval '1 hour'
      and p_subject ~ '^[1-9][0-9]{0,15}$' and p_key = 'reserve-allocation:' || p_subject
      and notification_private.reserve_work_due(p_subject::bigint)
      and exists (select 1 from notification_private.reserve_work_occurrences o
        join notification_private.policies p on p.type_code = p_type and p.revision = o.policy_revision
        where o.allocation_id = p_subject::bigint and o.state = 'created' and o.occurred_at = p_at)
    end
$$;

-- One allocation per call. Shares the allocation and plan rows, so confirm/skip/deactivation
-- (FOR UPDATE / UPDATE) either finishes first (-> resolve) or waits for this short write and then
-- closes the notification in its own trigger. Never waits on a business row.
create function public.ledger_reserve_work_sync_v1(p_allocation_id bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public set lock_timeout = '400ms' as $$
declare
  a record;
  v_type constant text := 'ledger.reserve_allocation_pending';
  v_key text;
  v_event bigint;
  v_state text;
  v_at timestamptz;
  v_policy record;
  v_name text;
  v_amount text;
  v_result jsonb;
begin
  if p_allocation_id is null or p_allocation_id < 1 then return jsonb_build_object('status','invalid_input'); end if;
  v_key := 'reserve-allocation:' || p_allocation_id;
  select s.id,s.status,s.scheduled_month,s.planned_amount,s.created_at,p.is_active,p.name into a
  from public.ledger_reserve_scheduled_allocations s
  join public.ledger_reserve_plans p on p.id = s.reserve_plan_id
  where s.id = p_allocation_id
  for share of s, p nowait;
  if a.id is null or a.status <> 'pending' or not a.is_active
    or a.scheduled_month > notification_private.reserve_business_month(now()) then
    select id into v_event from notification_private.notifications
      where type_code = v_type and dedupe_key = v_key and status = 'open';
    if v_event is null then return jsonb_build_object('status','obsolete'); end if;
    return public.notification_resolve_v1(v_event,v_type,v_key,'reserve_allocation_no_longer_pending',null);
  end if;

  -- One occurrence per allocation: a resolved one is never recreated.
  select id into v_event from notification_private.notifications
    where type_code = v_type and dedupe_key = v_key order by id limit 1;
  if v_event is not null then return jsonb_build_object('status','observed','id',v_event); end if;
  select state into v_state from notification_private.reserve_work_occurrences
    where allocation_id = p_allocation_id for update nowait;
  if v_state is not null then return jsonb_build_object('status','disabled'); end if;

  v_at := greatest(a.created_at, notification_private.reserve_month_due_at(a.scheduled_month));
  -- Same rule as sales: eligible only if the type was already ON, with no later policy change,
  -- when the work occurred (the policy row is shared until this decision commits).
  select enabled,revision,updated_at into v_policy from notification_private.policies
    where type_code = v_type for share nowait;
  if not coalesce(v_policy.enabled and v_policy.updated_at <= v_at, false) then
    insert into notification_private.reserve_work_occurrences(allocation_id,occurred_at,state)
    values (p_allocation_id,v_at,'disabled') on conflict (allocation_id) do nothing;
    return jsonb_build_object('status','disabled');
  end if;
  perform 1 from notification_private.push_scopes where code in ('ALL','LEDGER') order by code for share nowait;

  -- Recorded before the upsert: the push enqueue trigger (same statement) checks this row.
  insert into notification_private.reserve_work_occurrences(allocation_id,occurred_at,state,policy_revision)
  values (p_allocation_id,v_at,'created',v_policy.revision);
  v_name := left(coalesce(regexp_replace(nullif(btrim(a.name),''),'[[:cntrl:]]',' ','g'),'#' || p_allocation_id),60);
  v_amount := to_char(round(a.planned_amount),'FM999,999,999,999,990');
  v_result := public.notification_upsert_v2(v_type,v_key,jsonb_build_object(
    'titleKo','준비금 확정대기','titleVi','Khoản dự phòng chờ xác nhận',
    'bodyKo',v_name || ' · ' || to_char(a.scheduled_month,'YYYY-MM') || ' · ' || v_amount
      || E'\n예정 배정을 확정하거나 건너뛰어 주세요.',
    'bodyVi',v_name || ' · ' || to_char(a.scheduled_month,'YYYY-MM') || ' · ' || v_amount
      || E'\nVui lòng xác nhận hoặc bỏ qua khoản phân bổ dự kiến.',
    'subjectType','reserve_allocation','subjectId',p_allocation_id::text,
    'href','/admin/ledger/settings?tab=reserves'
  ),v_at);
  if v_result->>'status' in ('created','observed') then
    update notification_private.reserve_work_occurrences set notification_id = (v_result->>'id')::bigint
    where allocation_id = p_allocation_id;
  elsif v_result->>'status' = 'disabled' then
    -- Policy OFF: final.
    update notification_private.reserve_work_occurrences set state = 'disabled', policy_revision = null
    where allocation_id = p_allocation_id;
  else
    -- Any other answer is not a decision: no record, the next sweep retries.
    delete from notification_private.reserve_work_occurrences where allocation_id = p_allocation_id;
    return v_result || jsonb_build_object('retry',true);
  end if;
  return v_result;
exception when lock_not_available then
  return jsonb_build_object('status','busy');
end $$;

-- Bounded discovery for the existing reserve cron and the manual generation route:
-- new work (only while the type is ON) and open notifications whose allocation is no longer work.
create function public.ledger_reserve_work_candidates_v1(p_limit integer default 20) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  with due as (
    select s.id from public.ledger_reserve_scheduled_allocations s
    join public.ledger_reserve_plans p on p.id = s.reserve_plan_id
    where s.status = 'pending' and p.is_active
      and s.scheduled_month <= notification_private.reserve_business_month(now())
      and exists (select 1 from notification_private.policies
        where type_code = 'ledger.reserve_allocation_pending' and enabled)
      and not exists (select 1 from notification_private.reserve_work_occurrences o where o.allocation_id = s.id)
      and not exists (select 1 from notification_private.notifications n
        where n.type_code = 'ledger.reserve_allocation_pending' and n.dedupe_key = 'reserve-allocation:' || s.id)
    order by s.id limit least(greatest(coalesce(p_limit,20),1),50)
  ), stale as (
    select substring(n.dedupe_key from 20)::bigint id from notification_private.notifications n
    where n.type_code = 'ledger.reserve_allocation_pending' and n.status = 'open'
      and n.dedupe_key ~ '^reserve-allocation:[1-9][0-9]{0,15}$'
      and not notification_private.reserve_work_due(substring(n.dedupe_key from 20)::bigint)
    order by n.id limit least(greatest(coalesce(p_limit,20),1),50)
  )
  select jsonb_build_object('items',coalesce((select jsonb_agg(id order by id)
    from (select id from due union select id from stale) x),'[]'::jsonb))
$$;

-- Work already due at install is never sent, whenever the type is turned ON later. Future-month
-- allocations are not stamped: they notify normally when their business month begins.
insert into notification_private.reserve_work_occurrences(allocation_id,occurred_at,state)
select s.id,now(),'disabled' from public.ledger_reserve_scheduled_allocations s
join public.ledger_reserve_plans p on p.id = s.reserve_plan_id
where s.status = 'pending' and p.is_active
  and s.scheduled_month <= notification_private.reserve_business_month(now());

-- Pre-send check (claim -> send window), with the same upper-switch protection as sales:
-- ALL and LEDGER ON with the generations the row was enqueued under, no upper change since the work
-- occurred, still recent, plus type, recipient, device and open-work checks.
create function public.notification_reserve_push_ready_v1(p_delivery_id bigint,p_claim_token uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  select jsonb_build_object('send',exists (
    select 1 from notification_private.push_deliveries d
    join notification_private.notifications n on n.id = d.notification_id and n.status = 'open'
    join notification_private.types t on t.code = n.type_code
    join notification_private.policies p on p.type_code = n.type_code
    join notification_private.push_subscriptions s on s.id = d.subscription_id
      and s.status = 'active' and s.user_id = d.user_id and s.expires_at > now()
    join notification_private.push_scopes ga on ga.code = 'ALL' and ga.push_enabled and ga.off_generation = d.scope_all_generation
    join notification_private.push_scopes sa on sa.code = 'LEDGER' and sa.push_enabled and sa.off_generation = d.scope_area_generation
    left join notification_private.push_devices dv on dv.device_hash = s.device_hash
    cross join lateral notification_private.actor(d.user_id) a
    where d.id = p_delivery_id and d.claim_token = p_claim_token and d.status = 'sending'
      and d.scope_area_code = 'LEDGER' and d.expires_at > now() + interval '5 seconds'
      and n.type_code = 'ledger.reserve_allocation_pending'
      and dv.retired_at is null and not coalesce(dv.generation > s.device_generation and dv.user_id is distinct from s.user_id,false)
      and notification_private.can_push(t.access_roles,p.enabled,p.push_enabled,p.rules,a.id,a.role,a.part)
      and n.occurred_at > now() - interval '1 hour'
      and notification_private.push_scopes_steady_since('LEDGER',n.occurred_at)
      and notification_private.reserve_push_current(n.type_code,n.dedupe_key,n.subject_id,n.occurred_at)
  ))
$$;

-- Confirm / skip / supersede / plan deactivation close the open notification in the same
-- transaction. Best effort only: any failure is a warning, never an error of the business write
-- (the cron sweep and the push gates re-check the current state).
create function notification_private.resolve_reserve_work() returns trigger
language plpgsql security definer set search_path = pg_catalog, public set lock_timeout = '200ms' as $$
declare n record;
begin
  for n in
    select e.id,e.dedupe_key from notification_private.notifications e
    where e.type_code = 'ledger.reserve_allocation_pending' and e.status = 'open'
      and e.dedupe_key in (
        select 'reserve-allocation:' || s.id from public.ledger_reserve_scheduled_allocations s
        where (tg_table_name = 'ledger_reserve_scheduled_allocations' and s.id = new.id)
           or (tg_table_name = 'ledger_reserve_plans' and s.reserve_plan_id = new.id and s.status = 'pending'))
  loop
    perform public.notification_resolve_v1(n.id,'ledger.reserve_allocation_pending',n.dedupe_key,
      'reserve_allocation_no_longer_pending',null);
  end loop;
  return null;
exception when others then
  raise warning 'Reserve work notification not resolved (%)', SQLSTATE;
  return null;
end $$;

create trigger ledger_reserve_allocation_work_resolve
after update of status on public.ledger_reserve_scheduled_allocations
for each row when (old.status = 'pending' and new.status is distinct from 'pending')
execute function notification_private.resolve_reserve_work();
create trigger ledger_reserve_plan_work_resolve
after update of is_active on public.ledger_reserve_plans
for each row when (old.is_active and not new.is_active)
execute function notification_private.resolve_reserve_work();

-- Keep the applied common gates and their grants; add one reserve guard at each. Refuse a mismatched baseline.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('notification_private.enqueue_push_deliveries()',
      $old$and notification_private.push_scopes_steady_since(ta.area_code, n.occurred_at)$old$,
      $new$and notification_private.reserve_push_current(n.type_code,n.dedupe_key,n.subject_id,n.occurred_at)
    and notification_private.push_scopes_steady_since(ta.area_code, n.occurred_at)$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)', $old$when a.id is null then 'recipient_inactive'$old$,
      $new$when g.type_code='ledger.reserve_allocation_pending' and not exists (
        select 1 from notification_private.notifications rn where rn.id=r.notification_id
          and notification_private.reserve_push_current(rn.type_code,rn.dedupe_key,rn.subject_id,rn.occurred_at)
      ) then 'resolved'
      when a.id is null then 'recipient_inactive'$new$),
    ('public.notification_push_device_preference_ready_v1(bigint,uuid)',
      $old$    else return jsonb_build_object('send', v_type is not null);$old$,
      $new$    when 'ledger.reserve_allocation_pending' then
      return public.notification_reserve_push_ready_v1(p_delivery_id, p_claim_token);
    else return jsonb_build_object('send', v_type is not null);$new$)
  ) p(signature,anchor,replacement) loop
    definition := replace(pg_get_functiondef(to_regprocedure(change.signature)),chr(13),'');
    if definition is null or length(definition)-length(replace(definition,change.anchor,'')) <> length(change.anchor) then
      raise exception 'Unexpected reserve notification baseline: %',change.signature;
    end if;
    execute replace(definition,change.anchor,change.replacement);
  end loop;
end
$patch$;

revoke all on function notification_private.reserve_business_month(timestamptz),
  notification_private.reserve_month_due_at(date),notification_private.reserve_work_due(bigint),
  notification_private.reserve_push_current(text,text,text,timestamptz),
  notification_private.resolve_reserve_work()
from public,anon,authenticated,service_role;
revoke all on function public.ledger_reserve_work_sync_v1(bigint),public.ledger_reserve_work_candidates_v1(integer),
  public.notification_reserve_push_ready_v1(bigint,uuid)
from public,anon,authenticated;
grant execute on function public.ledger_reserve_work_sync_v1(bigint),public.ledger_reserve_work_candidates_v1(integer),
  public.notification_reserve_push_ready_v1(bigint,uuid)
to service_role;

commit;
