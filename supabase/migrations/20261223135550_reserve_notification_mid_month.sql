-- BABA-NOTIFICATION-10C: a pending reserve allocation is notified from day 15, 00:00 (Vietnam calendar
-- time) of its scheduled month, instead of day 1, 03:00. By then the payroll of day 10 is paid, so the
-- reserve can be confirmed from the money that is really left.
-- Only when an occurrence starts changes: three function bodies. Kept as they are:
--   * reserve_work_due / reserve_push_current / the resolve triggers: whether a notification is still
--     work (pending, active plan, month reached). An already open one is therefore not closed by the new
--     date, and push still needs an occurrence, which now exists only from day 15 on;
--   * types, policies (the type stays OFF), occurrences, notifications, grants, reserve and ledger data.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Refuse a database whose functions are not the ones this change was written against (08-C).
do $preflight$
declare expected record; actual text;
begin
  for expected in select * from (values
    ('notification_private.reserve_month_due_at(date)','3b47fa4f9545b01cab2a1a6b0ba46e49'),
    ('public.ledger_reserve_work_sync_v1(bigint)','cfa86e7ce1cb19f46b4cd281c5601a33'),
    ('public.ledger_reserve_work_candidates_v1(integer)','fd422be1c375c6cd5ba54bebc4d39772'),
    ('notification_private.reserve_work_due(bigint)','ca3080d24c225c39648e46de7eb6539c'),
    ('notification_private.reserve_push_current(text,text,text,timestamptz)','88f0e899a1d963a369315274a537cb92')
  ) e(signature,body_md5) loop
    select md5(replace(prosrc,chr(13),'')) into actual from pg_proc where oid = to_regprocedure(expected.signature);
    if actual is distinct from expected.body_md5 then
      raise exception 'Unexpected reserve notification baseline: %',expected.signature;
    end if;
  end loop;
end
$preflight$;

-- The instant a pending allocation of a scheduled month becomes work to notify: day 15, 00:00 Vietnam
-- calendar time (not the 03:00 business-day boundary).
create or replace function notification_private.reserve_month_due_at(p_month date) returns timestamptz
language sql stable set search_path = pg_catalog as $$
  select (p_month::timestamp + interval '14 days') at time zone 'Asia/Ho_Chi_Minh'
$$;

-- As before, except that an allocation before its due time gets no decision (status 'not_due').
create or replace function public.ledger_reserve_work_sync_v1(p_allocation_id bigint) returns jsonb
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

  -- Before day 15, 00:00 nothing is decided or recorded: the allocation is found again once it is due.
  if notification_private.reserve_month_due_at(a.scheduled_month) > now() then
    return jsonb_build_object('status','not_due');
  end if;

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

-- As before, except that new work is listed from its due time (which implies its business month).
create or replace function public.ledger_reserve_work_candidates_v1(p_limit integer default 20) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  with due as (
    select s.id from public.ledger_reserve_scheduled_allocations s
    join public.ledger_reserve_plans p on p.id = s.reserve_plan_id
    where s.status = 'pending' and p.is_active
      and notification_private.reserve_month_due_at(s.scheduled_month) <= now()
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

commit;
