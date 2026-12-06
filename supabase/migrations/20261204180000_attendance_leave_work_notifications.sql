begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public.attendance_records
  add column leave_state_version uuid,
  add column leave_pending_since timestamptz,
  add column leave_pending_context jsonb;

-- Existing rows remain unstamped. Only an actual transition into pending is an occurrence.
create function notification_private.stamp_leave_state() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
declare previous_approval text;
begin
  if tg_op = 'UPDATE' then
    if old.status is distinct from 'leave' and new.status is distinct from 'leave' then return new; end if;
    if (old.status,coalesce(old.approval_status,'pending'),old.user_id,old.work_date)
       is not distinct from (new.status,coalesce(new.approval_status,'pending'),new.user_id,new.work_date) then
      new.leave_state_version := old.leave_state_version;
      new.leave_pending_since := old.leave_pending_since;
      new.leave_pending_context := old.leave_pending_context;
      return new;
    end if;
    if old.status = 'leave' then previous_approval := old.approval_status; end if;
  elsif new.status is distinct from 'leave' then
    return new;
  end if;

  new.leave_state_version := gen_random_uuid();
  new.leave_pending_since := null;
  new.leave_pending_context := null;
  if new.status = 'leave' and (new.approval_status = 'pending' or new.approval_status is null) then
    new.leave_pending_since := clock_timestamp();
    -- Capture the committed settings visible to this write. No policy or notification
    -- row locks are taken on the payroll/attendance writer path.
    select jsonb_build_object('revision',p.revision,'enabled',p.enabled,'push',p.push_enabled,
      'all',case when ga.push_enabled then ga.off_generation end,
      'att',case when sa.push_enabled then sa.off_generation end,
      'reopened',previous_approval is not distinct from 'approved')
    into new.leave_pending_context
    from notification_private.policies p
    left join notification_private.push_scopes ga on ga.code = 'ALL'
    left join notification_private.push_scopes sa on sa.code = 'ATT'
    where p.type_code = 'attendance.leave_request_pending';
  end if;
  return new;
end $$;

create trigger attendance_leave_state_stamp
before insert or update on public.attendance_records
for each row execute function notification_private.stamp_leave_state();

-- These RPCs take month -> employee -> row. Legacy UPDATE takes the row before
-- its payroll trigger takes the advisory locks. Never wait on that row here.
create function public.attendance_change_leave_v1(
  p_record_id bigint,p_version uuid,p_approval text,p_actor_user_id bigint,p_action text
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  r public.attendance_records;
  changed public.attendance_records;
  actor_role text;
  actor_name text;
begin
  select a.role,coalesce(nullif(u.name,''),nullif(u.full_name,''),u.username)
    into actor_role,actor_name
  from notification_private.actor(p_actor_user_id) a join public.users u on u.id = a.id;
  if actor_role is null or actor_role not in ('owner','master','manager','leader','staff')
    or (p_action is distinct from 'cancel' and actor_role not in ('owner','master')) then
    return jsonb_build_object('status','forbidden');
  end if;
  if p_action is null or p_action not in ('approve','cancel-approval','cancel-request','cancel') then
    return jsonb_build_object('status','invalid_input');
  end if;
  select * into r from public.attendance_records where id = p_record_id and status = 'leave';
  if not found then return jsonb_build_object('status','record_changed'); end if;
  if p_action = 'cancel' and r.user_id <> p_actor_user_id then return jsonb_build_object('status','forbidden'); end if;
  begin
    perform pg_advisory_xact_lock(82118,extract(year from r.work_date)::integer * 100 + extract(month from r.work_date)::integer);
    perform pg_advisory_xact_lock(82119,r.user_id::integer);
    select * into changed from public.attendance_records where id = r.id and user_id = r.user_id
      and work_date = r.work_date and status = 'leave' for update nowait;
  exception when lock_not_available then
    return jsonb_build_object('status','record_changed');
  end;
  if not found or changed.leave_state_version is distinct from p_version or changed.approval_status is distinct from p_approval
    or (p_action in ('approve','cancel-request') and p_approval is not null and p_approval <> 'pending')
    or (p_action = 'cancel-approval' and p_approval is distinct from 'approved') then
    return jsonb_build_object('status','record_changed');
  end if;
  if p_action in ('cancel','cancel-request') then
    delete from public.attendance_records where id = r.id;
  else
    update public.attendance_records set
      approval_status = case when p_action = 'approve' then 'approved' else 'pending' end,
      approved_by = case when p_action = 'approve' then actor_name end,
      approved_at = case when p_action = 'approve' then now() end
    where id = r.id returning * into changed;
  end if;
  return jsonb_build_object('status','ok','record',jsonb_build_object(
    'id',changed.id,'user_id',changed.user_id,'work_date',changed.work_date,'status',changed.status,
    'note',changed.note,'approval_status',changed.approval_status,'approved_by',changed.approved_by,
    'approved_at',changed.approved_at,'created_at',changed.created_at,'updated_at',changed.updated_at,
    'leave_state_version',changed.leave_state_version
  ));
end $$;

-- Keep the existing cancellation RPC's payroll and audit contract. Acquire the
-- same month -> employee locks before checking the expected record/version.
create function public.attendance_admin_cancel_leave_v2(
  p_record_id bigint,p_version uuid,p_target_user_id bigint,p_work_date date,p_actor_user_id bigint,p_reason text
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare r public.attendance_records;
begin
  if not notification_private.is_policy_admin(p_actor_user_id) then
    return jsonb_build_object('status','forbidden');
  end if;
  begin
    perform pg_advisory_xact_lock(82118,extract(year from p_work_date)::integer * 100 + extract(month from p_work_date)::integer);
    perform pg_advisory_xact_lock(82119,p_target_user_id::integer);
    select * into r from public.attendance_records where id = p_record_id
      and user_id = p_target_user_id and work_date = p_work_date for update nowait;
  exception when lock_not_available then
    return jsonb_build_object('status','record_changed');
  end;
  if not found or r.leave_state_version is distinct from p_version then
    return jsonb_build_object('status','record_changed');
  end if;
  return public.attendance_admin_cancel_record_v1('cancel_leave',p_target_user_id,p_work_date,p_actor_user_id,p_reason);
end $$;

-- Revisions capture the exact OFF -> ON interval, independently of timestamp precision.
create function notification_private.leave_policy_steady(p_context jsonb, p_push boolean) returns boolean
language sql stable set search_path = pg_catalog as $$
  select coalesce(p_context->>'enabled' = 'true' and p.enabled and
    (p_context->>'revision')::integer <= p.revision and
    not exists (
      select 1 from notification_private.policy_audit a
      where a.type_code = p.type_code and a.revision > (p_context->>'revision')::integer
        and (a.after_policy->>'enabled' is distinct from 'true'
          or (p_push and a.after_policy->>'pushEnabled' is distinct from 'true'))
    ) and (not p_push or (p_context->>'push' = 'true' and p.push_enabled
      and ga.push_enabled and sa.push_enabled
      and (p_context->>'all')::bigint = ga.off_generation
      and (p_context->>'att')::bigint = sa.off_generation)),false)
  from notification_private.policies p
  left join notification_private.push_scopes ga on ga.code = 'ALL'
  left join notification_private.push_scopes sa on sa.code = 'ATT'
  where p.type_code = 'attendance.leave_request_pending'
$$;

create function notification_private.leave_event_key(p_id bigint,p_version uuid) returns text
language sql immutable strict set search_path = pg_catalog as $$
  select 'leave:' || p_id || ':' || p_version
$$;

create function notification_private.leave_push_current(p_type text,p_key text,p_subject text,p_at timestamptz)
returns boolean language sql stable set search_path = pg_catalog, public as $$
  select case when p_type is distinct from 'attendance.leave_request_pending' then true
    else p_at is not null and p_at > now() - interval '1 hour' and exists (
      select 1 from public.attendance_records r
      where r.id = case when p_subject ~ '^[1-9][0-9]{0,15}$' then p_subject::bigint end
        and r.status = 'leave' and (r.approval_status = 'pending' or r.approval_status is null)
        and r.leave_pending_since = p_at
        and notification_private.leave_event_key(r.id,r.leave_state_version) = p_key
        and notification_private.leave_policy_steady(r.leave_pending_context,true)
    ) end
$$;

-- A single occurrence per RPC. The record lock serializes with approval/deletion;
-- this transaction uses no payroll locks and makes no network calls.
create function public.attendance_sync_leave_notification_v1(p_record_id bigint,p_version uuid)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public
set lock_timeout = '400ms' as $$
declare
  r public.attendance_records;
  v_key text := notification_private.leave_event_key(p_record_id,p_version);
  v_type constant text := 'attendance.leave_request_pending';
  v_event_id bigint;
  v_name text;
  v_reopened boolean;
begin
  if p_record_id is null or p_record_id < 1 or p_version is null then return jsonb_build_object('status','invalid_input'); end if;
  select * into r from public.attendance_records where id = p_record_id for no key update nowait;
  if r.id is null or r.leave_state_version is distinct from p_version or r.status is distinct from 'leave'
    or (r.approval_status is not null and r.approval_status <> 'pending') or r.leave_pending_since is null then
    select id into v_event_id from notification_private.notifications
      where type_code = v_type and dedupe_key = v_key and status = 'open';
    if v_event_id is null then return jsonb_build_object('status','obsolete'); end if;
    return public.notification_resolve_v1(v_event_id,v_type,v_key,'leave_no_longer_pending',null);
  end if;

  -- A resolved occurrence of this version is never recreated, even if its row survives.
  select id into v_event_id from notification_private.notifications
    where type_code = v_type and dedupe_key = v_key order by id limit 1;
  if found then return jsonb_build_object('status','observed','id',v_event_id); end if;

  perform 1 from notification_private.policies where type_code = v_type for share nowait;
  if notification_private.leave_policy_steady(r.leave_pending_context,false) is not true then
    return jsonb_build_object('status','disabled');
  end if;
  perform 1 from notification_private.push_scopes where code in ('ALL','ATT') order by code for share nowait;
  select left(coalesce(nullif(btrim(u.name),''),nullif(btrim(u.full_name),''),u.username),80)
    into v_name from public.users u where u.id = r.user_id;
  v_name := coalesce(regexp_replace(v_name,'[[:cntrl:]]',' ','g'),'#' || r.user_id);
  v_reopened := r.leave_pending_context->>'reopened' = 'true';
  return public.notification_upsert_v2(v_type,v_key,jsonb_build_object(
    'titleKo',case when v_reopened then '휴무 승인 취소 · 재확인 필요' else '새로운 휴무 신청' end,
    'titleVi',case when v_reopened then 'Đơn nghỉ cần duyệt lại' else 'Có đơn xin nghỉ mới' end,
    'bodyKo',v_name || ' · ' || r.work_date || E'\n휴무 신청이 승인 대기 중입니다.',
    'bodyVi',v_name || ' · ' || r.work_date || E'\nĐơn nghỉ đang chờ duyệt.',
    'subjectType','attendance_leave','subjectId',r.id::text,
    'href','/attendance/leave?date=' || r.work_date || '&recordId=' || r.id
  ),r.leave_pending_since);
exception when lock_not_available then
  return jsonb_build_object('status','busy');
end $$;

-- Recovery discovery only. No old unstamped rows, and at most four items per existing
-- recovery run. The caller advances each cursor even when a candidate is busy.
create function public.attendance_leave_notification_candidates_v1(
  p_after_missing bigint default 0, p_after_obsolete bigint default 0
) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  with missing as (
    select r.id, r.leave_state_version version from public.attendance_records r
    where r.id > p_after_missing
      and r.status = 'leave' and (r.approval_status = 'pending' or r.approval_status is null)
      and r.leave_pending_since is not null and r.leave_state_version is not null
      and exists (select 1 from notification_private.policies
        where type_code = 'attendance.leave_request_pending' and enabled)
      and notification_private.leave_policy_steady(r.leave_pending_context,false)
      and not exists (select 1 from notification_private.notifications n
        where n.type_code = 'attendance.leave_request_pending'
          and n.dedupe_key = notification_private.leave_event_key(r.id,r.leave_state_version))
    order by r.id limit 2
  ), obsolete as (
    select split_part(n.dedupe_key,':',2)::bigint id,split_part(n.dedupe_key,':',3)::uuid version,n.id cursor
    from notification_private.notifications n
    where n.id > p_after_obsolete and n.type_code = 'attendance.leave_request_pending' and n.status = 'open'
      and n.dedupe_key ~ '^leave:[1-9][0-9]{0,15}:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
      and not exists (
        select 1 from public.attendance_records r
        where r.id = case when n.subject_id ~ '^[1-9][0-9]{0,15}$' then n.subject_id::bigint end
          and r.status = 'leave' and (r.approval_status = 'pending' or r.approval_status is null)
          and n.dedupe_key = notification_private.leave_event_key(r.id,r.leave_state_version))
    order by n.id limit 2
  )
  select jsonb_build_object(
    'items',coalesce((select jsonb_agg(to_jsonb(c))
      from (select id,version from obsolete union all select id,version from missing) c),'[]'),
    'afterMissing',coalesce((select max(id) from missing),0),
    'afterObsolete',coalesce((select max(cursor) from obsolete),0)
  );
$$;

-- A leave delivery is checked once more right before the network call. No client-supplied
-- identity or generation is used; validate the recorded claim and current DB facts.
create function public.notification_leave_push_ready_v1(p_delivery_id bigint,p_claim_token uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  select jsonb_build_object('send',exists (
    select 1 from notification_private.push_deliveries d
    join notification_private.notifications n on n.id = d.notification_id
    join notification_private.types t on t.code = n.type_code
    join notification_private.policies p on p.type_code = n.type_code
    join notification_private.push_subscriptions s on s.id = d.subscription_id
    left join notification_private.push_devices dv on dv.device_hash = s.device_hash
    cross join lateral notification_private.actor(d.user_id) a
    where d.id = p_delivery_id and d.claim_token = p_claim_token and d.status = 'sending'
      and d.expires_at > now() + interval '5 seconds' and n.status = 'open'
      and n.type_code = 'attendance.leave_request_pending' and s.status = 'active'
      and s.user_id = d.user_id and s.expires_at > now() and dv.retired_at is null
      and not coalesce(dv.generation > s.device_generation and dv.user_id is distinct from s.user_id,false)
      and notification_private.can_push(t.access_roles,p.enabled,p.push_enabled,p.rules,a.id,a.role,a.part)
      and notification_private.leave_push_current(n.type_code,n.dedupe_key,n.subject_id,n.occurred_at)
  ));
$$;

update notification_private.type_push_areas set requires_occurred_at = true
where type_code = 'attendance.leave_request_pending' and area_code = 'ATT';

-- Preserve the applied 04A/02B functions and their grants. Refuse a mismatched baseline.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('notification_private.enqueue_push_deliveries()', $old$and notification_private.push_scopes_steady_since$old$,
      $new$and notification_private.leave_push_current(n.type_code,n.dedupe_key,n.subject_id,n.occurred_at)
    and notification_private.push_scopes_steady_since$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)', $old$when g.n_status is distinct from 'open' then 'resolved'$old$,
      $new$when g.n_status is distinct from 'open' or (g.type_code = 'attendance.leave_request_pending' and not exists (
        select 1 from notification_private.notifications ln where ln.id = r.notification_id
          and notification_private.leave_push_current(ln.type_code,ln.dedupe_key,ln.subject_id,ln.occurred_at)
      )) then 'resolved'$new$)
  ) p(signature,anchor,replacement) loop
    definition := pg_get_functiondef(to_regprocedure(change.signature));
    if definition is null or length(definition) - length(replace(definition,change.anchor,'')) <> length(change.anchor) then
      raise exception 'Unexpected notification baseline for %',change.signature;
    end if;
    execute replace(definition,change.anchor,change.replacement);
  end loop;
end
$patch$;

revoke all on function notification_private.stamp_leave_state(),
  notification_private.leave_policy_steady(jsonb,boolean),
  notification_private.leave_event_key(bigint,uuid),
  notification_private.leave_push_current(text,text,text,timestamptz)
  from public,anon,authenticated,service_role;
revoke all on function public.attendance_sync_leave_notification_v1(bigint,uuid),
  public.attendance_change_leave_v1(bigint,uuid,text,bigint,text),
  public.attendance_leave_notification_candidates_v1(bigint,bigint),
  public.attendance_admin_cancel_leave_v2(bigint,uuid,bigint,date,bigint,text),
  public.notification_leave_push_ready_v1(bigint,uuid) from public,anon,authenticated;
grant execute on function public.attendance_sync_leave_notification_v1(bigint,uuid),
  public.attendance_change_leave_v1(bigint,uuid,text,bigint,text),
  public.attendance_leave_notification_candidates_v1(bigint,bigint),
  public.attendance_admin_cancel_leave_v2(bigint,uuid,bigint,date,bigint,text),
  public.notification_leave_push_ready_v1(bigint,uuid) to service_role;

commit;
