-- BABA-NOTIFICATION B. Follows 20261225111647 (applied migrations unchanged). Two more work types of the common
-- notification system, both installed OFF for PUSH and for the app:
--
-- bar.keeping_expiry (subject = keeping id): an active keeping that has expired, expires today to 14 days from now
--   (Vietnam calendar), or has no usable expiry date. Owner/master and the leader of BAR (canReactivateBarKeeping).
--   Closing, deleting or extending it out of that range ends it; nothing left in the bottle alone does not.
--   Never the customer or a contact: only the product and the expiry date are written.
-- system.holiday_unprepared (subject = year): the BABA holidays of this year, and from 1 November of the next year,
--   were never saved. Owner/master. A saved empty selection counts as saved; an incomplete calendar is unknown and
--   neither creates nor resolves anything; a waiting official review is a different matter and is not reported here.
--
-- * Time alone starts this work, once a day at most. The first full sweep of a business day (the existing 03:17 cron;
--   a later one if it failed) compares the source with the known work once and leaves marks for the differences only.
--   Between days nothing is scanned: every change of a source row leaves its own mark in its own transaction.
-- * Occurrence, resolution, recurrence, retry and push are the common ones (work_sync_one). One difference: what is
--   already work when a type is turned on for the first time is taken into the center once ('adopt' marks of its first
--   scan), also if a write had recorded it as 'disabled' before. It keeps its real fact time, so nothing that began
--   more than an hour ago is pushed. Turning the type off and on again later takes nothing over.
-- * A change inside the range updates the text of the open event: no new event, no new push. If the mark of that
--   change was lost, the next daily scan sees the different text and repairs it.
-- * At most 5 of these are handed out per candidate request, so the other types keep their places.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table notification_private.types drop constraint types_domain_check;
alter table notification_private.types add constraint types_domain_check check (domain in
  ('attendance','inventory','sales','pos','tables','reservations','payroll','ledger','system','partner','bar'));

insert into notification_private.types(code,domain,access_roles,default_severity) values
  ('bar.keeping_expiry','bar',array['owner','master','leader'],'normal'),
  ('system.holiday_unprepared','system',array['owner','master'],'warning');
insert into notification_private.policies(type_code,enabled,in_app_enabled,push_enabled,rules) values
  ('bar.keeping_expiry',false,true,false,
    '{"groups":[{"roles":["owner","master"],"parts":[]},{"roles":["leader"],"parts":["bar"]}],"userIds":[]}'::jsonb),
  ('system.holiday_unprepared',false,true,false,'{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}'::jsonb);
insert into notification_private.type_push_areas(type_code,area_code,requires_occurred_at) values
  ('bar.keeping_expiry','BAR',true),
  ('system.holiday_unprepared','STORE',true);

-- 'adopt': work found by the first scan of a type (see above).
alter table notification_private.work_marks drop constraint work_marks_edge_check;
alter table notification_private.work_marks add constraint work_marks_edge_check check (edge in ('open','clear','change','adopt'));

-- The business day each type was last compared with its source. No row: never yet since its first activation.
create table notification_private.daily_work_scans (
  type_code text primary key references notification_private.types(code),
  scanned_for date not null
);
alter table notification_private.daily_work_scans enable row level security;
revoke all on notification_private.daily_work_scans from public,anon,authenticated,service_role;

-- The range of the BAR screens and the main summary (KEEPING_EXPIRY_WARNING_DAYS, KEEPING_MAX_EXPIRY_DATE).
create function notification_private.keeping_expiry_due(p_expires_at date, p_today date) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select p_expires_at is null or p_expires_at <= p_today + 14 or p_expires_at > date '9999-12-31'
$$;

-- When a keeping entered the range: 03:00 of its 14th day before expiry (the business day the daily scan runs in),
-- never before it was stored. Without a usable date: when it was stored.
create function notification_private.keeping_expiry_since(p_expires_at date, p_created_at timestamptz) returns timestamptz
language sql stable set search_path = pg_catalog as $$
  select case when p_expires_at between date '0001-01-01' and date '9999-12-31'
    then greatest((p_expires_at - 14 + time '03:00') at time zone 'Asia/Ho_Chi_Minh',p_created_at) else p_created_at end
$$;

create function notification_private.keeping_expiry_eval(p_subject bigint)
returns table(state text, occurred_at timestamptz, payload jsonb)
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare k record; v_text text;
begin
  select b.id,b.status,b.liquor_name,b.expires_at,b.created_at into k from public.bar_keepings b where b.id = p_subject;
  if k.id is null or k.status is distinct from 'active'
    or not notification_private.keeping_expiry_due(k.expires_at,(now() at time zone 'Asia/Ho_Chi_Minh')::date) then
    state := 'clear'; return next; return;
  end if;
  state := 'open';
  occurred_at := notification_private.keeping_expiry_since(k.expires_at,k.created_at);
  -- The date only: whether it has expired and how many days are left change every day and are worked out when shown.
  v_text := notification_private.work_text(k.liquor_name,'#' || k.id) || ' · '
    || case when k.expires_at between date '0001-01-01' and date '9999-12-31' then to_char(k.expires_at,'YYYY-MM-DD') else '-' end;
  payload := jsonb_build_object('titleKo','BAR 키핑 만료 확인','titleVi','Kiểm tra hạn lưu giữ tại BAR',
    'bodyKo',v_text || E'\n키핑 만료일을 확인해 주세요.',
    'bodyVi',v_text || E'\nVui lòng kiểm tra hạn lưu giữ.',
    'subjectType','bar_keeping','subjectId',k.id::text,'href','/bar/keeping/' || k.id);
  return next;
end $$;

-- The same rule as holidayPreparationStatus (lib/store-settings/holidays-data.ts).
create function notification_private.holiday_unprepared_eval(p_subject bigint)
returns table(state text, occurred_at timestamptz, payload jsonb)
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  c record;
begin
  -- This year, and the next one from 1 November.
  if p_subject not between 2020 and 2100
    or p_subject not in (extract(year from v_today),extract(year from v_today + interval '2 months')) then
    state := 'clear'; return next; return;
  end if;
  select h.country_code,nullif(h.baba_selection,'null'::jsonb) selection,
      exists (select 1 from public.store_holidays d where d.calendar_year = h.year) has_days
    into c from public.store_holiday_calendars h where h.year = p_subject;
  if found then
    state := case when c.country_code is distinct from 'VN' then 'unknown'
      when c.selection is null then case when c.has_days then 'clear' else 'unknown' end
      when jsonb_typeof(c.selection->'rows') = 'array' and jsonb_typeof(c.selection->'premiumDates') = 'array' then 'clear'
      else 'unknown' end;
    return next; return;
  end if;
  state := 'open';
  occurred_at := (make_date(p_subject::integer - 1,11,1) + time '03:00') at time zone 'Asia/Ho_Chi_Minh';
  payload := jsonb_build_object('titleKo','공휴일 미준비','titleVi','Chưa chuẩn bị ngày lễ',
    'bodyKo',p_subject || E'년 BABA 공휴일이 저장되지 않았습니다.\n점포설정에서 공휴일을 준비해 주세요.',
    'bodyVi','Chưa lưu ngày lễ BABA năm ' || p_subject || E'.\nVui lòng chuẩn bị ngày lễ trong cài đặt cửa hàng.',
    'subjectType','holiday_year','subjectId',p_subject::text,'href','/admin/settings/store?tab=holidays&year=' || p_subject);
  return next;
end $$;

-- One mark per change that can matter, in the transaction of the change. It never fails or delays that change.
create function notification_private.daily_work_mark() returns trigger
language plpgsql security definer set search_path = pg_catalog, public set lock_timeout = '100ms' as $$
declare
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_old boolean := false;
  v_new boolean := false;
begin
  if tg_table_name = 'store_holiday_calendars' then
    -- Whether a saved calendar is complete is decided by the evaluation, never assumed here.
    insert into notification_private.work_marks(type_code,subject_id,edge) values ('system.holiday_unprepared',
      case when tg_op = 'DELETE' then old.year else new.year end,case when tg_op = 'DELETE' then 'open' else 'change' end);
    return null;
  end if;
  if tg_op <> 'INSERT' then
    v_old := old.status = 'active' and notification_private.keeping_expiry_due(old.expires_at,v_today);
  end if;
  if tg_op <> 'DELETE' then
    v_new := new.status = 'active' and notification_private.keeping_expiry_due(new.expires_at,v_today);
  end if;
  if v_old or v_new then
    insert into notification_private.work_marks(type_code,subject_id,edge) values ('bar.keeping_expiry',
      case when tg_op = 'DELETE' then old.id else new.id end,
      case when v_old and v_new then 'change' when v_new then 'open' else 'clear' end);
  end if;
  return null;
exception when others then
  raise warning 'Daily work notification mark skipped (%)', SQLSTATE;
  return null;
end $$;

create trigger bar_keeping_expiry_mark_insert after insert on public.bar_keepings
for each row execute function notification_private.daily_work_mark();
create trigger bar_keeping_expiry_mark_update after update of status,expires_at,liquor_name on public.bar_keepings
for each row when (old.status is distinct from new.status or old.expires_at is distinct from new.expires_at
  or old.liquor_name is distinct from new.liquor_name)
execute function notification_private.daily_work_mark();
create trigger bar_keeping_expiry_mark_delete after delete on public.bar_keepings
for each row execute function notification_private.daily_work_mark();
create trigger holiday_unprepared_mark_change after insert or delete on public.store_holiday_calendars
for each row execute function notification_private.daily_work_mark();
create trigger holiday_unprepared_mark_update after update of country_code,baba_selection on public.store_holiday_calendars
for each row when (old.country_code is distinct from new.country_code or old.baba_selection is distinct from new.baba_selection)
execute function notification_private.daily_work_mark();

-- What the source of one type says is work now. Each type reads only its own tables. A scan repeated between midnight
-- and 03:00 leaves out what only starts at 03:00.
create function notification_private.daily_work_source(p_type text, p_today date) returns table(id bigint, since timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, public as $$
begin
  if p_type = 'bar.keeping_expiry' then
    return query select b.id,notification_private.keeping_expiry_since(b.expires_at,b.created_at) from public.bar_keepings b
      where b.status = 'active' and notification_private.keeping_expiry_due(b.expires_at,p_today)
        and notification_private.keeping_expiry_since(b.expires_at,b.created_at) <= now();
  elsif p_type = 'system.holiday_unprepared' then
    return query select y.year,e.occurred_at
      from generate_series(extract(year from p_today)::bigint,extract(year from p_today)::bigint + 1) y(year)
      cross join lateral notification_private.holiday_unprepared_eval(y.year) e
      where e.state = 'open' and e.occurred_at <= now();
  end if;
end $$;

-- Once per business day and enabled type: marks for what the source says and the known work does not. A failure is
-- undone as a whole, reported, and tried again by the next full sweep; it never fails the candidate request.
create function notification_private.daily_work_scan(p_day date) returns void
language plpgsql security definer set search_path = pg_catalog, public set lock_timeout = '100ms' as $$
declare v_type text; v_policy_at timestamptz; v_first boolean; v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
begin
  for v_type,v_policy_at,v_first in select p.type_code,p.updated_at,d.type_code is null from notification_private.policies p
      left join notification_private.daily_work_scans d on d.type_code = p.type_code
      where p.enabled and p.type_code in ('bar.keeping_expiry','system.holiday_unprepared')
        and (d.scanned_for is null or d.scanned_for < p_day) order by p.type_code loop
    begin
      -- Another sweep is doing it now.
      continue when not pg_try_advisory_xact_lock(hashtextextended('notification_daily_scan:' || v_type,20261228));
      insert into notification_private.daily_work_scans as d(type_code,scanned_for) values (v_type,p_day)
        on conflict (type_code) do update set scanned_for = excluded.scanned_for where d.scanned_for < excluded.scanned_for;
      continue when not found;
      insert into notification_private.work_marks(type_code,subject_id,edge)
      select v_type,x.subject_id,
        -- In range again although it was resolved after it last entered: it re-entered since (its own mark was lost).
        case when v_first and x.due and not x.created then 'adopt'
          when x.due and x.cleared_at >= x.since and x.cleared_at >= v_policy_at then 'open' else 'change' end
      from (
        select coalesce(k.id,s.subject_id) subject_id,k.id is not null due,s.cleared_at,k.since,
          coalesce(s.active,false) active,coalesce(s.active and s.state = 'created',false) created,s.notification_id
        from notification_private.daily_work_source(v_type,v_today) k
        full join (select w.subject_id,w.active,w.cleared_at,w.state,w.notification_id from notification_private.work_subjects w where w.type_code = v_type) s
          on s.subject_id = k.id
      ) x
      where v_first and x.due and not x.created
        or (x.due <> x.active
          -- The open card says something else than its source: the mark of that change was lost.
          or x.due and x.created and exists (select 1 from notification_private.notifications n
            cross join lateral notification_private.work_eval(v_type,x.subject_id) e
            where n.id = x.notification_id and n.status = 'open' and e.state = 'open'
              and (n.body_ko is distinct from e.payload->>'bodyKo' or n.body_vi is distinct from e.payload->>'bodyVi')))
        and not exists (select 1 from notification_private.work_marks m where m.type_code = v_type and m.subject_id = x.subject_id)
      order by x.subject_id;
    exception when others then
      raise warning 'Daily work scan skipped: % (%)', v_type, SQLSTATE;
    end;
  end loop;
end $$;

-- Keep the applied common functions and their grants; change each at one anchor. Refuse a mismatched baseline.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('notification_private.is_work_type(text)',
      $old$'partner.supplier_payment_unconfirmed'),false)$old$,
      $new$'partner.supplier_payment_unconfirmed',
    'bar.keeping_expiry','system.holiday_unprepared'),false)$new$),
    ('notification_private.pos_inventory_event_allowed(bigint,text,text,text)',
      $old$    when p_type <> 'inventory.pos_deduction_pending' then true$old$,
      $new$    when p_type = 'bar.keeping_expiry' then p_role in ('owner', 'master') or (p_role = 'leader' and p_part = 'bar')
    when p_type <> 'inventory.pos_deduction_pending' then true$new$),
    ('notification_private.work_eval(text,bigint)',
      $old$  if p_type = 'payroll.extra_work_review' then$old$,
      $new$  if p_type = 'bar.keeping_expiry' then
    return query select * from notification_private.keeping_expiry_eval(p_subject); return;
  end if;
  if p_type = 'system.holiday_unprepared' then
    return query select * from notification_private.holiday_unprepared_eval(p_subject); return;
  end if;

  if p_type = 'payroll.extra_work_review' then$new$),
    ('notification_private.work_sync_one(text,bigint)',
      $old$  v_reason text;
begin$old$,
      $new$  v_reason text;
  v_adopt boolean := false;
begin$new$),
    ('notification_private.work_sync_one(text,bigint)',
      $old$    -- The current occurrence ended between two sweeps$old$,
      $new$    -- Already work when its type was turned on for the first time, perhaps recorded as 'disabled' before.
    if w.state = 'open' and p_type in ('bar.keeping_expiry','system.holiday_unprepared') then
      v_adopt := exists (select 1 from notification_private.work_marks m where m.id = any(coalesce(v_ids,'{}')) and m.edge = 'adopt');
      if v_adopt and s.active and s.state = 'disabled' then s.active := false; end if;
    end if;
    -- The current occurrence ended between two sweeps$new$),
    ('notification_private.work_sync_one(text,bigint)',
      $old$      if v_reason is not null then$old$,
      $new$      if v_adopt and v_reason is not null and v_reason <> 'no_fact_time' then
        select enabled,revision,updated_at into v_policy from notification_private.policies
          where type_code = p_type for share nowait;
        if v_policy.enabled then v_reason := null;
        -- Turned off again before it was taken over: the next activation is still the first one.
        else delete from notification_private.daily_work_scans where type_code = p_type; end if;
      end if;
      if v_reason is not null then$new$),
    ('notification_private.work_sync_one(text,bigint)',
      $old$    elsif coalesce(s.active,false) then
$old$,
      $new$    elsif coalesce(s.active,false) then
      if s.state = 'created' and p_type = 'bar.keeping_expiry' then
        -- The date or the product changed inside the range: the same event, without a new push.
        update notification_private.notifications n set body_ko = w.payload->>'bodyKo', body_vi = w.payload->>'bodyVi'
          where n.id = s.notification_id and n.status = 'open'
            and (n.body_ko is distinct from w.payload->>'bodyKo' or n.body_vi is distinct from w.payload->>'bodyVi');
      end if;
$new$),
    ('public.notification_push_device_preference_ready_v1(bigint,uuid)',
      $old$'payroll.extra_work_review', 'ledger.inventory_purchase_pending',$old$,
      $new$'payroll.extra_work_review', 'bar.keeping_expiry', 'system.holiday_unprepared', 'ledger.inventory_purchase_pending',$new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$  with enabled as ($old$,
      $new$  -- Only the full sweeps (crons); after the first one of the day this is a look at two policy rows.
  if p_types is null then perform notification_private.daily_work_scan(v_today); end if;

  with enabled as ($new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$  ), current_work as ($old$,
      $new$  ), daily as (
    -- Marks only, a few at a time: these types are never re-checked every few minutes and never crowd out the others.
    select m.type_code,m.subject_id,row_number() over (order by min(m.id)),8
    from notification_private.work_marks m
    where p_types is null and m.type_code in ('bar.keeping_expiry','system.holiday_unprepared')
      and not exists (select 1 from notification_private.work_checks c where c.type_code = m.type_code and c.subject_id = m.subject_id
        and c.failures > 0 and c.checked_at >= m.marked_at and not notification_private.work_retry_due(c.failures,c.checked_at))
    group by m.type_code,m.subject_id order by min(m.id) limit least(5,v_limit)
  ), current_work as ($new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$union all select * from extra_work union all$old$,
      $new$union all select * from extra_work union all select * from daily union all$new$)
  ) p(signature,anchor,replacement) loop
    definition := replace(pg_get_functiondef(to_regprocedure(change.signature)),chr(13),'');
    if definition is null or length(definition)-length(replace(definition,change.anchor,'')) <> length(change.anchor) then
      raise exception 'Unexpected notification baseline: % (%)',change.signature,left(change.anchor,60);
    end if;
    execute replace(definition,change.anchor,change.replacement);
  end loop;
end
$patch$;

revoke all on function notification_private.keeping_expiry_due(date,date),notification_private.keeping_expiry_since(date,timestamptz),
  notification_private.keeping_expiry_eval(bigint),notification_private.holiday_unprepared_eval(bigint),
  notification_private.daily_work_mark(),notification_private.daily_work_source(text,date),notification_private.daily_work_scan(date)
from public,anon,authenticated,service_role;

commit;
