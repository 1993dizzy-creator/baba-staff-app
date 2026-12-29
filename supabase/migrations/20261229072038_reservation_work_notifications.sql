-- Phase D. The existing work sweep decides the three reservation types from committed writes.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

insert into notification_private.types(code,domain,access_roles,default_severity) values
  ('reservations.zalo_registered','reservations',array['owner','master','manager','leader'],'normal'),
  ('reservations.due_today','reservations',array['owner','master','manager','leader'],'normal'),
  ('reservations.inbox_review','reservations',array['owner','master','manager','leader'],'warning');

insert into notification_private.policies(type_code,enabled,in_app_enabled,push_enabled,rules)
select code,false,false,false,
  '{"groups":[{"roles":["owner","master"],"parts":[]},{"roles":["manager","leader"],"parts":["hall"]}],"userIds":[]}'::jsonb
from notification_private.types where code in ('reservations.zalo_registered','reservations.due_today','reservations.inbox_review');

insert into notification_private.type_push_areas(type_code,area_code,requires_occurred_at) values
  ('reservations.zalo_registered','SALES',true),('reservations.due_today','SALES',true),('reservations.inbox_review','SALES',true);

create index reservation_work_expiry_idx on notification_private.work_subjects(type_code,occurred_at,subject_id)
where active and type_code in ('reservations.zalo_registered','reservations.due_today');
create index reservation_work_queue_idx on notification_private.work_marks(id) include (type_code,subject_id,marked_at)
where type_code in ('reservations.zalo_registered','reservations.due_today','reservations.inbox_review');

-- Durable fallback only when a write could not append its normal mark. The evidence is recorded
-- in the source transaction, carries the original fact time and never copies customer data.
create table notification_private.reservation_work_recovery (
  id bigint generated always as identity primary key,
  type_code text not null check (type_code in ('reservations.zalo_registered','reservations.due_today','reservations.inbox_review')),
  subject_id bigint not null,
  edge text not null check (edge in ('open','clear','change')),
  marked_at timestamptz not null,
  review_intent text check (review_intent in ('new','change','cancel')),
  check ((review_intent is not null) = (type_code = 'reservations.inbox_review' and edge = 'open'))
);
create index reservation_work_recovery_subject_idx on notification_private.reservation_work_recovery(type_code,subject_id,id);
alter table notification_private.reservation_work_recovery enable row level security;
revoke all on notification_private.reservation_work_recovery from public,anon,authenticated,service_role;

create function notification_private.reservation_record_mark(
  p_type text,p_id bigint,p_edge text,p_at timestamptz,p_intent text default null
) returns void language plpgsql set search_path = pg_catalog set lock_timeout = '100ms' as $$
begin
  insert into notification_private.work_marks(type_code,subject_id,edge,marked_at) values (p_type,p_id,p_edge,p_at);
exception when others then
  raise warning 'Reservation notification mark deferred (%)', SQLSTATE;
  begin
    insert into notification_private.reservation_work_recovery(type_code,subject_id,edge,marked_at,review_intent)
      values (p_type,p_id,p_edge,p_at,p_intent);
  exception when others then
    raise warning 'Reservation notification recovery evidence unavailable (%)', SQLSTATE;
  end;
end $$;

-- Run under the common subject lock. Delete and replay one bounded page atomically. A failed
-- replay leaves the evidence in place. The common evaluator still checks committed source state.
create function notification_private.reservation_replay_marks(p_type text,p_id bigint) returns boolean
language plpgsql set search_path = pg_catalog as $$
begin
  if not exists (select 1 from notification_private.reservation_work_recovery r
    where r.type_code = p_type and r.subject_id = p_id) then return true; end if;
  with picked as (
    select r.id from notification_private.reservation_work_recovery r
    where r.type_code = p_type and r.subject_id = p_id order by r.id limit 20
  ), replay as (
    delete from notification_private.reservation_work_recovery r using picked p where r.id = p.id
    returning r.id,r.type_code,r.subject_id,r.edge,r.marked_at
  )
  insert into notification_private.work_marks(type_code,subject_id,edge,marked_at)
  select type_code,subject_id,edge,marked_at from replay order by id;
  return not exists (select 1 from notification_private.reservation_work_recovery r
    where r.type_code = p_type and r.subject_id = p_id);
exception when others then
  raise warning 'Reservation notification recovery deferred (%)', SQLSTATE;
  return false;
end $$;

-- Only the clock-driven current-day seed and rollover need discovery. Writes that happen after the seed leave marks.
create table notification_private.reservation_work_scan (
  id integer primary key check (id = 1),
  business_date date not null,
  daily_revision bigint not null
);
alter table notification_private.reservation_work_scan enable row level security;
revoke all on notification_private.reservation_work_scan from public,anon,authenticated,service_role;

create function notification_private.reservation_work_on(p_type text,p_at timestamptz) returns boolean
language sql stable set search_path = pg_catalog as $$
  select exists (select 1 from notification_private.policies p
    where p.type_code = p_type and p.enabled and p.updated_at <= p_at and
      (p.in_app_enabled or (p.push_enabled and p_type <> 'reservations.due_today')))
$$;

create function notification_private.reservation_work_known(p_type text,p_id bigint) returns boolean
language sql stable set search_path = pg_catalog as $$
  select exists (select 1 from notification_private.work_subjects s
      where s.type_code = p_type and s.subject_id = p_id and s.active)
    or exists (select 1 from notification_private.work_marks m where m.type_code = p_type and m.subject_id = p_id)
    or exists (select 1 from notification_private.reservation_work_recovery r where r.type_code = p_type and r.subject_id = p_id)
$$;

-- The ingestion RPC supplies a small server classification in its existing JSON argument. Only a first
-- insert can leave an open mark. If auto registration succeeds, the same transaction links the inbox row.
-- Committed state is evaluated after the transaction, so no review is raised for a successful auto insert.
create function notification_private.reservation_review_mark(p_id bigint,p_intent text,p_message_at timestamptz) returns text
language plpgsql set search_path = pg_catalog set lock_timeout = '100ms' as $$
begin
  if p_intent in ('new','change','cancel') and (p_message_at is null or p_message_at <= now())
    and notification_private.reservation_work_on('reservations.inbox_review',coalesce(p_message_at,now())) then
    perform notification_private.reservation_record_mark('reservations.inbox_review',p_id,'open',now(),p_intent);
    return p_intent;
  end if;
  return null;
exception when others then
  raise warning 'Reservation notification review mark skipped (%)', SQLSTATE;
  return null;
end $$;

create function notification_private.reservation_event_mark() returns trigger
language plpgsql security definer set search_path = pg_catalog set lock_timeout = '100ms' as $$
begin
  if notification_private.reservation_work_on('reservations.zalo_registered',new.created_at) then
    perform notification_private.reservation_record_mark('reservations.zalo_registered',new.reservation_id,'open',new.created_at);
  end if;
  return null;
exception when others then
  raise warning 'Reservation notification creation mark skipped (%)', SQLSTATE;
  return null;
end $$;
create trigger reservation_notification_auto_created
after insert on reservation_private.reservation_events
for each row when (new.event_type = 'reservation_auto_created' and new.reservation_id is not null)
execute function notification_private.reservation_event_mark();

create function notification_private.reservation_inbox_close_mark() returns trigger
language plpgsql security definer set search_path = pg_catalog set lock_timeout = '100ms' as $$
begin
  if exists (select 1 from reservation_private.reservation_events e
    where e.inbox_id = old.id and e.event_type = 'inbox_received'
      and e.changes->>'notificationReviewIntent' in ('new','change','cancel')) then
    perform notification_private.reservation_record_mark('reservations.inbox_review',old.id,'clear',now());
  end if;
  return null;
exception when others then
  raise warning 'Reservation notification inbox close mark skipped (%)', SQLSTATE;
  return null;
end $$;
create trigger reservation_notification_inbox_close
after update of status,pii_purged_at on reservation_private.inbox
for each row when (old.status = 'received' and old.pii_purged_at is null
  and (new.status <> 'received' or new.pii_purged_at is not null))
execute function notification_private.reservation_inbox_close_mark();
create trigger reservation_notification_inbox_delete
after delete on reservation_private.inbox
for each row when (old.status = 'received' and old.pii_purged_at is null)
execute function notification_private.reservation_inbox_close_mark();

create function notification_private.reservation_row_mark() returns trigger
language plpgsql security definer set search_path = pg_catalog set lock_timeout = '100ms' as $$
declare
  v_day date := reservation_private.business_date(now());
  v_id bigint;
  v_old_due boolean := false;
  v_due boolean := false;
  v_before boolean := false;
  v_after boolean := false;
begin
  if tg_op <> 'INSERT' then
    v_id := old.id;
    v_before := old.status in ('pending','confirmed') and old.pii_purged_at is null;
    v_old_due := v_before and old.business_date = v_day;
  end if;
  if tg_op <> 'DELETE' then
    v_id := new.id;
    v_after := new.status in ('pending','confirmed') and new.pii_purged_at is null;
    v_due := v_after and new.business_date = v_day;
  end if;
  if v_before and old.registration_mode = 'automatic' and reservation_private.business_date(old.created_at) = v_day
    and (notification_private.reservation_work_on('reservations.zalo_registered',old.created_at)
      or exists (select 1 from notification_private.work_subjects s
        where s.type_code = 'reservations.zalo_registered' and s.subject_id = v_id and s.active)) then
    perform notification_private.reservation_record_mark('reservations.zalo_registered',v_id,
      case when v_after then 'change' else 'clear' end,now());
  end if;
  if (v_due or v_old_due) and (notification_private.reservation_work_on('reservations.due_today',now())
    or exists (select 1 from notification_private.work_subjects s
      where s.type_code = 'reservations.due_today' and s.subject_id = v_id and s.active)) then
    perform notification_private.reservation_record_mark('reservations.due_today',v_id,
      case when not v_due then 'clear' when v_old_due then 'change' else 'open' end,now());
  end if;
  return null;
exception when others then
  raise warning 'Reservation notification row mark skipped (%)', SQLSTATE;
  return null;
end $$;
create trigger reservation_notification_insert_delete
after insert or delete on reservation_private.reservations
for each row execute function notification_private.reservation_row_mark();
create trigger reservation_notification_update
after update of status,reserved_at,party_size,version,pii_purged_at on reservation_private.reservations
for each row when (old.status is distinct from new.status or old.reserved_at is distinct from new.reserved_at
  or old.party_size is distinct from new.party_size or old.version is distinct from new.version
  or old.pii_purged_at is distinct from new.pii_purged_at)
execute function notification_private.reservation_row_mark();

create function notification_private.reservation_work_scan_day(p_day date) returns void
language plpgsql set search_path = pg_catalog set lock_timeout = '100ms' as $$
declare v_revision bigint;
begin
  select case when p.enabled and p.in_app_enabled then p.revision else 0 end into v_revision
    from notification_private.policies p where p.type_code = 'reservations.due_today';
  if exists (select 1 from notification_private.reservation_work_scan s
    where s.id = 1 and s.business_date = p_day and s.daily_revision = v_revision) then return; end if;
  if not pg_try_advisory_xact_lock(20261229,1) then return; end if;
  insert into notification_private.reservation_work_scan as s(id,business_date,daily_revision)
  values (1,p_day,v_revision)
  on conflict (id) do update set business_date = excluded.business_date,daily_revision = excluded.daily_revision
  where (s.business_date,s.daily_revision) is distinct from (excluded.business_date,excluded.daily_revision);
  if not found then return; end if;

  insert into notification_private.work_marks(type_code,subject_id,edge)
  select s.type_code,s.subject_id,'change'
  from notification_private.work_subjects s
  where s.active and s.type_code in ('reservations.zalo_registered','reservations.due_today')
    and s.occurred_at < (p_day + time '03:00') at time zone 'Asia/Ho_Chi_Minh'
    and not exists (select 1 from notification_private.work_marks m where m.type_code = s.type_code and m.subject_id = s.subject_id);

  if v_revision > 0 then
    insert into notification_private.work_marks(type_code,subject_id,edge)
    select 'reservations.due_today',r.id,'open' from reservation_private.reservations r
    where r.business_date = p_day and r.status in ('pending','confirmed') and r.pii_purged_at is null
      and not exists (select 1 from notification_private.work_marks m
        where m.type_code = 'reservations.due_today' and m.subject_id = r.id)
      and not exists (select 1 from notification_private.work_subjects s
        where s.type_code = 'reservations.due_today' and s.subject_id = r.id and s.state = 'created' and s.active
          and s.occurred_at >= (p_day + time '03:00') at time zone 'Asia/Ho_Chi_Minh');
  end if;
exception when others then
  raise warning 'Reservation notification daily seed skipped (%)', SQLSTATE;
end $$;

create function notification_private.reservation_work_eval(p_type text,p_id bigint)
returns table(state text,occurred_at timestamptz,payload jsonb)
language plpgsql stable set search_path = pg_catalog as $$
declare
  v_day date := reservation_private.business_date(now());
  r record;
  v_tables text;
  v_ko text;
  v_vi text;
  v_title_ko text;
  v_title_vi text;
begin
  state := 'clear';
  if p_type = 'reservations.inbox_review' then
    select i.received_at into occurred_at from reservation_private.inbox i
    where i.id = p_id and i.status = 'received' and i.pii_purged_at is null and i.quarantine_reason is null;
    if found and notification_private.reservation_work_known(p_type,p_id) then
      state := 'open';
      payload := jsonb_build_object('titleKo','예약 확인 필요','titleVi','Cần kiểm tra đặt bàn',
        'bodyKo','Zalo 수신함에서 예약 요청을 확인해 주세요.',
        'bodyVi','Vui lòng kiểm tra yêu cầu trong hộp thư Zalo.',
        'subjectType','reservation_inbox','subjectId',p_id::text,'href','/tables/reservations?inboxId=' || p_id);
    end if;
    return next; return;
  end if;

  select x.id,x.created_at,x.business_date,x.reserved_at,x.party_size,x.status,x.registration_mode into r
  from reservation_private.reservations x
  where x.id = p_id and x.status in ('pending','confirmed') and x.pii_purged_at is null;
  if not found then return next; return; end if;
  if p_type = 'reservations.zalo_registered' then
    if r.registration_mode <> 'automatic' or reservation_private.business_date(r.created_at) <> v_day
      or not notification_private.reservation_work_known(p_type,p_id) then return next; return; end if;
    occurred_at := r.created_at;
    v_title_ko := '신규 예약 등록'; v_title_vi := 'Đã đăng ký đặt bàn mới';
  else
    if r.business_date <> v_day or not notification_private.reservation_work_on(p_type,now())
      then return next; return; end if;
    occurred_at := now();
    v_title_ko := '당일 예약'; v_title_vi := 'Đặt bàn trong ngày';
  end if;
  state := 'open';
  select string_agg(c.display_name, ', ' order by c.display_name) into v_tables
  from reservation_private.reservation_table_links l
  join reservation_private.table_catalog c on c.id = l.table_id
  where l.reservation_id = p_id and l.released_at is null and c.display_name ~ '^(BAR)?[0-9]{1,2}$';
  v_ko := to_char(r.reserved_at at time zone 'Asia/Ho_Chi_Minh','YYYY-MM-DD HH24:MI')
    || ' · ' || r.party_size || '명' || E'\n' || coalesce(v_tables,'미배정') || ' · '
    || case when r.status = 'pending' then '확인 대기' else '확정' end;
  v_vi := to_char(r.reserved_at at time zone 'Asia/Ho_Chi_Minh','DD/MM/YYYY HH24:MI')
    || ' · ' || r.party_size || ' khách' || E'\n' || coalesce(v_tables,'Chưa xếp bàn') || ' · '
    || case when r.status = 'pending' then 'Chờ xác nhận' else 'Đã xác nhận' end;
  payload := jsonb_build_object('titleKo',v_title_ko,'titleVi',v_title_vi,'bodyKo',v_ko,'bodyVi',v_vi,
    'subjectType','reservation','subjectId',p_id::text,'href','/tables/reservations?reservationId=' || p_id);
  return next;
end $$;

-- The daily card keeps its own audience snapshot. Current APP visibility of the new card
-- suppresses the open daily card per recipient at read time, so switching either way preserves
-- the original daily card and read state without another occurrence, fan-out or source scan.
create function notification_private.reservation_daily_covered(p_id text,p_user bigint,p_role text,p_part text)
returns boolean language sql stable set search_path = pg_catalog as $$
  select exists (
    select 1 from notification_private.work_subjects s
    join notification_private.notifications n on n.id = s.notification_id and n.status = 'open'
    join notification_private.recipients r on r.notification_id = n.id and r.user_id = p_user
    join notification_private.types t on t.code = s.type_code
    join notification_private.policies p on p.type_code = t.code
    where s.type_code = 'reservations.zalo_registered' and s.subject_id =
      case when p_id ~ '^[1-9][0-9]{0,15}$' then p_id::bigint end
      and s.active and reservation_private.business_date(s.occurred_at) = reservation_private.business_date(now())
      and notification_private.can_see(t.access_roles,p.enabled,p.in_app_enabled,p.rules,p_user,p_role,p_part))
$$;

-- Freeze the covering registration and policy at daily resolution. The registration may
-- already have closed in the same sweep, or in an earlier attempt if this closure retried.
create function notification_private.reservation_daily_resolution_evidence(p_id bigint)
returns jsonb language sql stable set search_path = pg_catalog as $$
  select jsonb_build_object('newRegistrationId',n.id,'newPolicyRevision',p.revision,
    'newPolicyAuditId',case when a.revision = p.revision then a.id end)
  from notification_private.notifications d
  join notification_private.work_subjects s on s.type_code = 'reservations.zalo_registered'
    and s.subject_id = case when d.subject_id ~ '^[1-9][0-9]{0,15}$' then d.subject_id::bigint end
  join notification_private.notifications n on n.id = s.notification_id
  join notification_private.policies p on p.type_code = s.type_code and p.enabled and p.in_app_enabled
  left join lateral (
    select a.id,a.revision from notification_private.policy_audit a
    where a.type_code = s.type_code order by a.id desc limit 1
  ) a on true
  where d.id = p_id and d.type_code = 'reservations.due_today'
    and reservation_private.business_date(n.occurred_at) = reservation_private.business_date(d.occurred_at)
    and n.first_observed_at <= d.first_observed_at
    and (n.resolved_at is null or n.resolved_at >= d.last_observed_at)
$$;

-- Only unread shadow recipients reach this check. Preserve legitimate daily history if
-- the registration did not cover this recipient at closure or during an earlier APP policy.
create function notification_private.reservation_daily_closed_covered(
  p_evidence jsonb,p_opened timestamptz,p_closed timestamptz,p_user bigint,p_role text,p_part text
) returns boolean language sql stable set search_path = pg_catalog as $$
  select exists (
    select 1 from notification_private.notifications n
    join notification_private.recipients r on r.notification_id = n.id and r.user_id = p_user
    join notification_private.types t on t.code = n.type_code
    join notification_private.policies p on p.type_code = t.code
    left join notification_private.policy_audit a on a.id =
      case when p_evidence->>'newPolicyAuditId' ~ '^[1-9][0-9]{0,17}$' then (p_evidence->>'newPolicyAuditId')::bigint end
      and a.type_code = t.code and to_jsonb(a.revision) = p_evidence->'newPolicyRevision'
    where n.id = case when p_evidence->>'newRegistrationId' ~ '^[1-9][0-9]{0,15}$'
      then (p_evidence->>'newRegistrationId')::bigint end
      and n.type_code = 'reservations.zalo_registered'
      and case when to_jsonb(p.revision) = p_evidence->'newPolicyRevision'
        then notification_private.can_see(t.access_roles,p.enabled,p.in_app_enabled,p.rules,p_user,p_role,p_part)
        else notification_private.can_see(t.access_roles,(a.after_policy->>'enabled')::boolean,
          (a.after_policy->>'inAppEnabled')::boolean,a.after_policy->'rules',p_user,p_role,p_part) end
      and not exists (
        select 1 from notification_private.policy_audit h where h.type_code = t.code and h.id <= a.id
          and h.revision > n.policy_revision and h.changed_at >= p_opened and h.changed_at <= p_closed
          and not notification_private.can_see(t.access_roles,(h.before_policy->>'enabled')::boolean,
            (h.before_policy->>'inAppEnabled')::boolean,h.before_policy->'rules',p_user,p_role,p_part)
      )
  )
$$;

-- Extend the existing functions in place so their signatures and ACLs stay intact.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('public.reservation_inbox_ingest_v1(jsonb)',
      $old$  v_id bigint; v_inserted boolean; v_deliveries integer; v_mismatch boolean;$old$,
      $new$  v_id bigint; v_inserted boolean; v_deliveries integer; v_mismatch boolean;
  v_review_intent text;$new$),
    ('public.reservation_inbox_ingest_v1(jsonb)',
      $old$  if v_inserted then
    perform reservation_private.log_event$old$,
      $new$  if v_inserted then
    if v_status = 'received' then
      v_review_intent := notification_private.reservation_review_mark(v_id,p_entry->>'notification_review_intent',v_message_at);
    end if;
    perform reservation_private.log_event$new$),
    ('public.reservation_inbox_ingest_v1(jsonb)',
      $old$jsonb_strip_nulls(jsonb_build_object('reason', v_reason)), null);$old$,
      $new$jsonb_strip_nulls(jsonb_build_object('reason', v_reason, 'notificationReviewIntent', v_review_intent)), null);$new$),
    ('notification_private.is_work_type(text)',
      $old$'bar.keeping_expiry','system.holiday_unprepared'),false)$old$,
      $new$'bar.keeping_expiry','system.holiday_unprepared','reservations.zalo_registered','reservations.due_today','reservations.inbox_review'),false)$new$),
    ('notification_private.work_check_key(text)',
      $old$else p_type end$old$,
      $new$when p_type = 'reservations.due_today' then 'reservations.zalo_registered' else p_type end$new$),
    ('notification_private.pos_inventory_event_allowed(bigint,text,text,text)',
      $old$    when p_type <> 'inventory.pos_deduction_pending' then true$old$,
      $new$    when p_type in ('reservations.zalo_registered','reservations.due_today','reservations.inbox_review') then
      reservation_private.can(p_role,'manage') and (p_role in ('owner','master') or p_part = 'hall')
    when p_type <> 'inventory.pos_deduction_pending' then true$new$),
    ('public.notification_policy_list_v1(bigint)',
      $old$where notification_private.can_see(t.access_roles, true, true, p.rules, a.id, a.role, a.part)), '[]'::jsonb))$old$,
      $new$where notification_private.can_see(t.access_roles, true, true, p.rules, a.id, a.role, a.part)
              and (t.domain <> 'reservations' or notification_private.pos_inventory_event_allowed(0,t.code,a.role,a.part))), '[]'::jsonb))$new$),
    ('notification_private.work_eval(text,bigint)',
      $old$  if p_type = 'bar.keeping_expiry' then$old$,
      $new$  if p_type in ('reservations.zalo_registered','reservations.due_today','reservations.inbox_review') then
    return query select * from notification_private.reservation_work_eval(p_type,p_subject); return;
  end if;
  if p_type = 'bar.keeping_expiry' then$new$),
    ('notification_private.work_close(text,bigint,timestamptz)',
      $old$    'work_no_longer_pending',null);$old$,
      $new$    'work_no_longer_pending',case when p_type = 'reservations.due_today'
      then notification_private.reservation_daily_resolution_evidence(s.notification_id) end);$new$),
    ('notification_private.work_sync_one(text,bigint)',
      $old$  v_adopt boolean := false;
begin$old$,
      $new$  v_adopt boolean := false;
  v_day date;
begin$new$),
    ('notification_private.work_sync_one(text,bigint)',
      $old$  -- Transitions recorded since the last decision, in their recorded order (id). Only these ids are$old$,
      $new$  if p_type in ('reservations.zalo_registered','reservations.due_today','reservations.inbox_review')
    and not notification_private.reservation_replay_marks(p_type,p_subject) then
    return jsonb_build_object('status','retry','type',p_type,'reason','reservation_mark_recovery');
  end if;
  -- Transitions recorded since the last decision, in their recorded order (id). Only these ids are$new$),
    ('notification_private.work_sync_one(text,bigint)',
      $old$    -- The current occurrence ended between two sweeps (a clear transition after its fact time).$old$,
      $new$    if p_type = 'reservations.due_today' then v_day := reservation_private.business_date(now()); end if;
    if p_type = 'reservations.due_today' and coalesce(s.active,false) then
      if reservation_private.business_date(s.occurred_at) < v_day then
        v_previous := notification_private.work_close(p_type,p_subject,now());
        s.active := false;
      elsif s.state = 'disabled' and w.state = 'open' then
        s.active := false;
      end if;
    end if;
    -- The current occurrence ended between two sweeps (a clear transition after its fact time).$new$),
    ('notification_private.work_sync_one(text,bigint)',
      $old$    if w.state = 'clear' then$old$,
      $new$    if w.state = 'clear' or (p_type in ('reservations.zalo_registered','reservations.inbox_review')
      and (v_clear_id is not null or (s.generation is not null and not s.active))) then$new$),
    ('notification_private.work_sync_one(text,bigint)',
      $old$    elsif coalesce(s.active,false) then
      if s.state = 'created' and p_type = 'bar.keeping_expiry' then$old$,
      $new$    elsif p_type = 'reservations.due_today' and not coalesce(s.active,false) and s.notification_id is not null
      and reservation_private.business_date(s.occurred_at) = v_day then
      -- Re-entry on the same business day reopens its original card, retaining recipients and read state.
      update notification_private.notifications set status = 'open', resolved_at = null, resolution_reason = null,
        resolution_evidence = null, last_observed_at = greatest(last_observed_at,now()),
        body_ko = w.payload->>'bodyKo',body_vi = w.payload->>'bodyVi'
        where id = s.notification_id;
      update notification_private.work_subjects set active = true, cleared_at = null
        where type_code = p_type and subject_id = p_subject;
      v_result := jsonb_build_object('status','observed','id',s.notification_id);
    elsif coalesce(s.active,false) then
      if s.state = 'created' and p_type in ('bar.keeping_expiry','reservations.zalo_registered','reservations.due_today') then$new$),
    ('notification_private.work_sync_one(text,bigint)',
      $old$        when s.cleared_at is not null and v_open_at is null and v_at <= s.cleared_at then 'fact_time_not_after_resolution'$old$,
      $new$        when p_type <> 'reservations.due_today' and s.cleared_at is not null
          and v_open_at is null and v_at <= s.cleared_at then 'fact_time_not_after_resolution'$new$),
    ('public.notification_work_sync_v1(text,bigint)',
      $old$else p_type end;$old$,
      $new$when p_type in ('reservations.zalo_registered','reservations.due_today') then 'reservations.visit' else p_type end;$new$),
    ('public.notification_work_sync_v1(text,bigint)',
      $old$else array[p_type] end) loop$old$,
      $new$when v_group = 'reservations.visit' then array['reservations.zalo_registered','reservations.due_today']
      else array[p_type] end) loop$new$),
    ('public.notification_work_sync_v1(text,bigint)',
      $old$    v_decided := v_decided and v_result->>'status' not in ('retry','unknown');$old$,
      $new$    v_decided := v_decided and v_result->>'status' not in ('retry','unknown');
    -- A not-yet-decided new occurrence cannot be treated as an absent APP card.
    exit when v_group = 'reservations.visit' and not v_decided;$new$),
    ('notification_private.work_push_current(text,text,text,timestamptz)',
      $old$  if not notification_private.is_work_type(p_type) then return true; end if;$old$,
      $new$  if p_type = 'reservations.due_today' then return false; end if;
  if not notification_private.is_work_type(p_type) then return true; end if;$new$),
    ('notification_private.work_push_current(text,text,text,timestamptz)',
      $old$  -- A recorded clear transition not yet consumed also stops it.$old$,
      $new$  if p_type in ('reservations.zalo_registered','reservations.inbox_review') and exists (
    select 1 from notification_private.reservation_work_recovery r where r.type_code = p_type
      and r.subject_id = p_subject::bigint and r.edge = 'clear' and r.marked_at >= p_at
  ) then return false; end if;
  -- A recorded clear transition not yet consumed also stops it.$new$),
    ('public.notification_push_device_preference_ready_v1(bigint,uuid)',
      $old$'bar.keeping_expiry', 'system.holiday_unprepared', 'ledger.inventory_purchase_pending',$old$,
      $new$'bar.keeping_expiry', 'system.holiday_unprepared', 'reservations.zalo_registered', 'reservations.due_today',
      'reservations.inbox_review', 'ledger.inventory_purchase_pending',$new$),
    ('public.notification_policy_update_v1(bigint,text,integer,jsonb)',
      $old$  v_rules := notification_private.normalize_rules(p_policy -> 'rules');$old$,
      $new$  if p_type_code = 'reservations.due_today' and p_policy->>'pushEnabled' = 'true' then
    return jsonb_build_object('status','invalid_input');
  end if;
  v_rules := notification_private.normalize_rules(p_policy -> 'rules');$new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$  with enabled as ($old$,
      $new$  if p_types is null then perform notification_private.reservation_work_scan_day(v_today); end if;
  with enabled as ($new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$      where x.type_code = any(v_types)$old$,
      $new$      where x.type_code = any(v_types)
        and x.type_code not in ('reservations.zalo_registered','reservations.due_today','reservations.inbox_review')$new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$  ), current_work as ($old$,
      $new$  ), reservation_work as (
    -- One interleaved lane in the cron, capped at four slots. A reservation-only write uses its normal batch.
    select min(m.type_code),m.subject_id,row_number() over (order by min(m.marked_at),min(m.id),m.subject_id),9
    from (
      (select x.id,x.type_code,x.subject_id,x.marked_at from notification_private.work_marks x
        where x.type_code in ('reservations.zalo_registered','reservations.due_today','reservations.inbox_review')
          and (p_types is null or x.type_code = any(p_types))
          and not exists (select 1 from notification_private.work_checks c
            where c.type_code = notification_private.work_check_key(x.type_code) and c.subject_id = x.subject_id
              and c.failures > 0 and c.checked_at >= x.marked_at
              and not notification_private.work_retry_due(c.failures,c.checked_at))
        order by x.id limit v_limit * 4)
      union all
      (select x.id,x.type_code,x.subject_id,x.marked_at from notification_private.reservation_work_recovery x
        where (p_types is null or x.type_code = any(p_types))
          and not exists (select 1 from notification_private.work_checks c
            where c.type_code = notification_private.work_check_key(x.type_code) and c.subject_id = x.subject_id
              and c.failures > 0 and c.checked_at >= x.marked_at
              and not notification_private.work_retry_due(c.failures,c.checked_at))
        order by x.id limit v_limit * 4)
    ) m
    group by notification_private.work_check_key(m.type_code),m.subject_id order by min(m.marked_at),min(m.id),m.subject_id
    limit case when p_types is null then least(4,v_limit) else v_limit end
  ), current_work as ($new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$union all select * from daily union all$old$,
      $new$union all select * from daily union all select * from reservation_work union all$new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$    where s.active and s.type_code = any(v_types)$old$,
      $new$    where s.active and s.type_code = any(v_types)
      and s.type_code not in ('reservations.zalo_registered','reservations.due_today','reservations.inbox_review')$new$)
  ) p(signature,anchor,replacement) loop
    definition := replace(pg_get_functiondef(to_regprocedure(change.signature)),chr(13),'');
    if definition is null or length(definition)-length(replace(definition,change.anchor,'')) <> length(change.anchor) then
      raise exception 'Unexpected reservation notification baseline: % (%)',change.signature,left(change.anchor,75);
    end if;
    execute replace(definition,change.anchor,change.replacement);
  end loop;
end
$patch$;

-- Apply the same recipient-specific check to list, badge, read and notification links.
-- The CASE guards existing types from the reservation lookup.
do $visibility$
declare change record; definition text; anchor text; gate text;
begin
  for change in select * from (values
    ('public.notification_list_v1(bigint,text,bigint,integer)','n','v_actor','r',1),
    ('public.notification_unread_count_v1(bigint)','n','v_actor','r',2),
    ('public.notification_mark_read_v1(bigint,bigint)','n','v_actor','r',1),
    ('public.notification_mark_all_read_v1(bigint,bigint)','n','v_actor','r',1),
    ('public.notification_push_open_v1(bigint,bigint)','n','v_actor','r',1),
    ('public.notification_push_claim_v1(bigint,integer,integer)','nn','a','rr',2)
  ) p(signature,event_alias,actor_alias,recipient_alias,expected) loop
    definition := replace(pg_get_functiondef(to_regprocedure(change.signature)),chr(13),'');
    anchor := format('notification_private.pos_inventory_event_allowed(%1$s.id, %1$s.type_code, %2$s.role, %2$s.part)',
      change.event_alias,change.actor_alias);
    gate := format($gate$(%3$s and case when %1$s.type_code = 'reservations.due_today' and %1$s.status = 'open'
      then reservation_private.business_date(%1$s.occurred_at) = reservation_private.business_date(now())
        and not notification_private.reservation_daily_covered(%1$s.subject_id,%2$s.id,%2$s.role,%2$s.part)
      when %1$s.type_code = 'reservations.due_today' and %4$s.read_at is null
        and %1$s.resolution_evidence ? 'newRegistrationId'
      then not notification_private.reservation_daily_closed_covered(%1$s.resolution_evidence,
        %1$s.first_observed_at,%1$s.resolved_at,%2$s.id,%2$s.role,%2$s.part)
      else true end)$gate$,change.event_alias,change.actor_alias,anchor,change.recipient_alias);
    if definition is null or length(definition)-length(replace(definition,anchor,'')) <> change.expected * length(anchor) then
      raise exception 'Unexpected reservation visibility baseline: %',change.signature;
    end if;
    execute replace(definition,anchor,gate);
  end loop;
end
$visibility$;

revoke all on function
  notification_private.reservation_record_mark(text,bigint,text,timestamptz,text),
  notification_private.reservation_replay_marks(text,bigint),
  notification_private.reservation_work_on(text,timestamptz),
  notification_private.reservation_work_known(text,bigint),
  notification_private.reservation_review_mark(bigint,text,timestamptz),
  notification_private.reservation_event_mark(),
  notification_private.reservation_inbox_close_mark(),
  notification_private.reservation_row_mark(),
  notification_private.reservation_work_scan_day(date),
  notification_private.reservation_work_eval(text,bigint),
  notification_private.reservation_daily_covered(text,bigint,text,text),
  notification_private.reservation_daily_resolution_evidence(bigint),
  notification_private.reservation_daily_closed_covered(jsonb,timestamptz,timestamptz,bigint,text,text)
from public,anon,authenticated,service_role;
commit;
