-- BABA-NOTIFICATION-10E. Follows 20261223111500 / 20261223135550 (applied, unchanged).
--
-- payroll.extra_work_review: extra work of one attendance record that waits for an approval or a refusal
-- (never decided, its decision cancelled, or its source changed after the decision). Owner/master only,
-- PAYROLL push area, installed OFF for the app and PUSH.
--
-- * The rule is the payroll calculation (calculatePartTimeExtraWork and its gates), for ONE record: no month
--   calculation here. The amounts are never stored in a notification.
-- * It becomes work when the business day is complete (03:00 of the next day): the payroll screens show the
--   day from then on. Later facts count from their own time: a corrected record, a cancelled decision, or a
--   contract, schedule, level or business-hours version saved afterwards.
-- * Occurrence, resolution, recurrence, retry and the no-backfill rule while OFF are the common ones
--   (work_sync_one). A saved decision, a paid employee or work that no longer reaches 30 minutes resolves it.
-- * payroll_admin_set_extra_work_decision_checked_v1: the existing decision RPC, unchanged, preceded by a
--   comparison of the active decision with the one the administrator saw, under the same locks. The existing
--   RPC alone silently replaces a decision another administrator has just made.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

insert into notification_private.types(code,domain,access_roles,default_severity) values
  ('payroll.extra_work_review','payroll',array['owner','master'],'warning');
insert into notification_private.policies(type_code,enabled,in_app_enabled,push_enabled,rules) values
  ('payroll.extra_work_review',false,true,false,'{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}'::jsonb);
insert into notification_private.type_push_areas(type_code,area_code,requires_occurred_at) values
  ('payroll.extra_work_review','PAYROLL',true);

create or replace function notification_private.is_work_type(p_type text) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select coalesce(p_type in ('attendance.early_leave_review','attendance.missing_checkout','payroll.extra_work_review',
    'ledger.inventory_purchase_review','inventory.low_stock','partner.supplier_payment_unconfirmed'),false)
$$;

-- The dated minute rate of the payroll calculation (monthly-run.ts, compensation.ts), the same rule as the
-- decision RPC (20261110134802). Null: payroll has no rate, so no extra work, for that day.
create function notification_private.extra_work_minute_rate(p_user bigint, p_date date) returns double precision
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  u public.users;
  c public.payroll_contract_versions;
  s public.employee_work_schedule_versions;
  l public.employee_level_program_versions;
  v_found boolean;
  v_enabled boolean;
  v_mode text;
  v_base date;
  v_hire_month date;
  v_at date;
  v_months integer;
  v_raise double precision := 0;
  v_start timestamp;
  v_end timestamp;
  v_minutes integer;
begin
  select * into u from public.users where id = p_user;
  select * into c from public.payroll_contract_versions where user_id = p_user
    and effective_from <= p_date and (effective_to is null or effective_to > p_date);
  select * into s from public.employee_work_schedule_versions where user_id = p_user
    and effective_from <= p_date and (effective_to is null or effective_to > p_date);
  if u.id is null or c.id is null or s.id is null then return null; end if;

  v_start := p_date + case when s.start_time < time '03:00' then 1 else 0 end + s.start_time;
  v_end := p_date + case when s.end_time < time '03:00' then 1 else 0 end + s.end_time;
  v_minutes := greatest(0,greatest(0,floor(extract(epoch from (v_end - v_start)) / 60))::integer - coalesce(s.unpaid_break_minutes,0));
  if c.pay_type = 'daily' then return c.base_salary::double precision / nullif(v_minutes,0); end if;
  if c.pay_type not in ('hourly','monthly') then return null; end if;

  -- The version of the day, else the one of the month start, else the values on the employee.
  select * into l from public.employee_level_program_versions where user_id = p_user
    and effective_from <= p_date and (effective_to is null or effective_to > p_date) order by revision desc limit 1;
  v_found := found;
  if not v_found then
    select * into l from public.employee_level_program_versions where user_id = p_user
      and effective_from <= date_trunc('month',p_date)::date
      and (effective_to is null or effective_to > date_trunc('month',p_date)::date) order by revision desc limit 1;
    v_found := found;
  end if;
  v_hire_month := (date_trunc('month',u.hire_date)
    + case when extract(day from u.hire_date) > 15 then interval '1 month' else interval '0 month' end)::date;
  v_enabled := case when v_found then l.enabled else u.level_program_enabled end;
  v_mode := case when v_found then l.base_date_mode else u.level_base_mode end;
  v_base := case when v_found then l.base_date else u.level_base_date_override end;
  -- A base month is always a first day; any other stored day is not one (month.ts).
  if v_mode in ('hire_month','override_month') and extract(day from v_base) <> 1 then v_base := null; end if;
  v_base := case v_mode
    when 'hire_month' then coalesce(v_base,v_hire_month)
    when 'override_month' then v_base
    else case when v_found and coalesce(v_mode,'') not in ('hire_date','override') then u.hire_date else coalesce(v_base,u.hire_date) end end;
  if not u.is_system_account and v_enabled is distinct from false
    and (u.role in ('manager','leader','staff') or (u.role in ('owner','master') and v_enabled is true)) then
    if v_base is null then return null; end if;
    v_at := least(p_date,coalesce(u.termination_date,p_date));
    if v_at >= v_base and not (v_found and l.salary_raise_enabled is false) then
      v_months := (extract(year from v_at)::integer - extract(year from v_base)::integer) * 12
        + extract(month from v_at)::integer - extract(month from v_base)::integer;
      if v_at < (v_base + make_interval(months => v_months))::date then v_months := v_months - 1; end if;
      v_raise := least(7,greatest(0,v_months) / 3) * 500000::double precision;
    end if;
  end if;
  if c.pay_type = 'hourly' then
    if coalesce(c.standard_workdays,26) <= 0 or coalesce(c.standard_minutes_per_day,0) not between 1 and 1440 or c.base_salary < 0 then
      return null;
    end if;
    return floor(c.base_salary::double precision
      + v_raise / (c.standard_minutes_per_day::double precision * coalesce(c.standard_workdays,26)::double precision / 60) + 0.5) / 60;
  end if;
  return ((c.base_salary::double precision + coalesce(c.fixed_raise_amount,0)::double precision + v_raise)
    / nullif(c.standard_workdays,0)::double precision) / nullif(v_minutes,0);
end $$;

-- One record against the payroll rule. Same columns as work_eval.
create function notification_private.extra_work_eval(p_subject bigint)
returns table(state text, occurred_at timestamptz, payload jsonb)
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  ar public.attendance_records;
  u public.users;
  c public.payroll_contract_versions;
  s public.employee_work_schedule_versions;
  d public.payroll_part_time_extra_work_decisions;
  st record;
  v_today date;
  v_month date;
  v_calculation_date date;
  v_early boolean;
  v_in timestamptz;
  v_out timestamptz;
  v_open timestamptz;
  v_close timestamptz;
  v_shift_start timestamptz;
  v_shift_end timestamptz;
  v_before integer;
  v_after integer;
  v_minutes integer;
  v_rate double precision;
  v_name text;
begin
  state := 'clear'; occurred_at := null; payload := null;
  select * into ar from public.attendance_records where id = p_subject;
  if ar.id is null or ar.check_in_at is null or ar.check_out_at is null
    or coalesce(ar.status,'') in ('leave','unauthorized_absence') then return next; return; end if;
  v_today := public.store_business_date_for_timestamp_v1(now());
  if ar.work_date >= v_today then return next; return; end if;
  v_month := date_trunc('month',ar.work_date)::date;

  -- A paid employee's month is closed: the decisions are locked.
  if exists (select 1 from public.payroll_payment_batches b
      join public.payroll_employee_payments e on e.payroll_batch_id = b.id
      where b.payroll_month = v_month and e.user_id = ar.user_id and e.payment_status = 'paid') then
    return next; return;
  end if;
  select * into u from public.users where id = ar.user_id;
  if u.id is null or u.is_system_account or not coalesce(u.payroll_eligible_override,coalesce(u.role,'') not in ('owner','master'))
    or u.hire_date is null or ar.work_date < u.hire_date or ar.work_date > coalesce(u.termination_date,ar.work_date) then
    return next; return;
  end if;
  if (select count(*) from public.payroll_contract_versions x where x.user_id = ar.user_id
        and x.effective_from <= ar.work_date and (x.effective_to is null or x.effective_to > ar.work_date)) <> 1
    or (select count(*) from public.employee_work_schedule_versions x where x.user_id = ar.user_id
        and x.effective_from <= ar.work_date and (x.effective_to is null or x.effective_to > ar.work_date)) <> 1 then
    return next; return;
  end if;
  select * into c from public.payroll_contract_versions x where x.user_id = ar.user_id
    and x.effective_from <= ar.work_date and (x.effective_to is null or x.effective_to > ar.work_date);
  select * into s from public.employee_work_schedule_versions x where x.user_id = ar.user_id
    and x.effective_from <= ar.work_date and (x.effective_to is null or x.effective_to > ar.work_date);
  -- A fixed salary on the calculation date is paid for the whole month: no extra work in it.
  v_calculation_date := least((v_month + interval '1 month')::date - 1,v_today - 1,u.termination_date);
  if c.calculation_basis = 'fixed_monthly' or c.pay_type not in ('hourly','daily','monthly')
    or (select count(*) from public.payroll_contract_versions x where x.user_id = ar.user_id and x.calculation_basis = 'fixed_monthly'
      and x.effective_from <= v_calculation_date and (x.effective_to is null or x.effective_to > v_calculation_date)) = 1 then
    return next; return;
  end if;
  select v.id,v.revision,v.created_at,coalesce(v.business_day_cutoff_time,time '03:00') cutoff,h.is_closed,h.open_time,h.close_time into st
    from (select * from public.store_setting_versions x where x.state = 'active' and x.effective_from_business_date <= ar.work_date
      order by x.effective_from_business_date desc,x.id desc limit 1) v
    left join public.store_business_hours h on h.setting_version_id = v.id and h.weekday = extract(dow from ar.work_date)::integer;
  if st.id is null or coalesce(st.is_closed,true) or st.open_time is null or st.close_time is null then return next; return; end if;

  v_early := ar.work_date >= date '2026-10-01' and c.pay_type in ('hourly','daily');
  v_in := date_trunc('milliseconds',ar.check_in_at);
  v_out := date_trunc('milliseconds',ar.check_out_at);
  if v_out <= v_in then return next; return; end if;
  v_open := (ar.work_date + case when v_early and st.open_time < time '03:00' then 1 else 0 end + st.open_time) at time zone 'Asia/Ho_Chi_Minh';
  v_close := (ar.work_date + case when v_early and st.close_time < time '03:00' then 1 else 0 end + st.close_time) at time zone 'Asia/Ho_Chi_Minh';
  v_shift_start := (ar.work_date + case when v_early and s.start_time < time '03:00' then 1 else 0 end + s.start_time) at time zone 'Asia/Ho_Chi_Minh';
  v_shift_end := (ar.work_date + case when v_early and s.end_time < time '03:00' then 1 else 0 end + s.end_time) at time zone 'Asia/Ho_Chi_Minh';
  if v_close <= v_open then v_close := v_close + interval '1 day'; end if;
  if v_shift_end <= v_shift_start then v_shift_end := v_shift_end + interval '1 day'; end if;
  if c.pay_type = 'monthly' and ar.work_date >= date '2026-09-01' then
    v_close := (ar.work_date + 1 + time '03:00') at time zone 'Asia/Ho_Chi_Minh';
  end if;
  v_before := greatest(0,floor(extract(epoch from (least(v_out,v_close,v_shift_start) - greatest(v_in,v_open))) / 60))::integer;
  v_after := greatest(0,floor(extract(epoch from (least(v_out,v_close) - greatest(v_in,v_open,v_shift_end))) / 60))::integer;
  v_minutes := v_after + case when v_early then v_before else 0 end;
  if v_minutes < 30 then return next; return; end if;
  v_rate := notification_private.extra_work_minute_rate(ar.user_id,ar.work_date);
  if v_rate is null or not (v_rate > 0) then return next; return; end if;

  -- Decided: every value the decision was made on (its source hash covers the same ones) is still current.
  select * into d from public.payroll_part_time_extra_work_decisions x
    where x.attendance_record_id = ar.id and x.cancelled_at is null;
  if d.id is not null and d.user_id = ar.user_id and d.business_date = ar.work_date
    and (d.source_snapshot->>'checkInAt')::timestamptz = ar.check_in_at
    and (d.source_snapshot->>'checkOutAt')::timestamptz = ar.check_out_at
    and d.source_snapshot->>'contractId' = c.id::text and d.source_snapshot->>'contractRevision' = c.revision::text
    and d.source_snapshot->>'scheduleId' = s.id::text and d.source_snapshot->>'scheduleRevision' = s.revision::text
    and d.source_snapshot->>'storeSettingId' = st.id::text and d.source_snapshot->>'storeSettingRevision' = st.revision::text
    and d.schedule_start_time = s.start_time and d.schedule_end_time = s.end_time
    and d.store_open_time = st.open_time and d.store_close_time = st.close_time
    and (d.source_snapshot->>'minuteRateAmount')::double precision = v_rate
    and d.before_schedule_minutes = v_before and d.after_schedule_minutes = v_after
    and d.candidate_minutes = v_minutes and d.candidate_amount = floor(v_minutes * v_rate + 0.5)::bigint then
    return next; return;
  end if;

  state := 'open';
  occurred_at := greatest((ar.work_date + 1 + st.cutoff) at time zone 'Asia/Ho_Chi_Minh',ar.check_out_at,
    c.created_at,s.created_at,st.created_at,
    (select max(x.created_at) from public.employee_level_program_versions x where x.user_id = ar.user_id
      and x.effective_from <= ar.work_date and (x.effective_to is null or x.effective_to > v_month)),
    (select max(x.cancelled_at) from public.payroll_part_time_extra_work_decisions x where x.attendance_record_id = ar.id));
  v_name := notification_private.work_text(coalesce(nullif(btrim(u.name),''),nullif(btrim(u.full_name),''),u.username),'#' || ar.user_id);
  -- No amount: the card reads the current values from the payroll API when it is shown.
  payload := jsonb_build_object('titleKo','추가근무 검토','titleVi','Duyệt làm thêm giờ',
    'bodyKo',v_name || ' · ' || ar.work_date || ' · ' || v_minutes || E'분\n추가근무를 승인하거나 거절해 주세요.',
    'bodyVi',v_name || ' · ' || ar.work_date || ' · ' || v_minutes || E' phút\nVui lòng duyệt hoặc từ chối giờ làm thêm.',
    'subjectType','attendance_record','subjectId',ar.id::text,'href','/admin/payroll?month=' || to_char(ar.work_date,'YYYY-MM'));
  return next;
end $$;

-- Transitions of extra work, next to the existing attendance marks (their function and triggers are unchanged).
create function notification_private.extra_work_mark() returns trigger
language plpgsql security definer set search_path = pg_catalog, public set lock_timeout = '100ms' as $$
begin
  if tg_table_name = 'payroll_part_time_extra_work_decisions' then
    -- A decision ends the review; cancelling it reopens it (a replacement is a cancel, then an insert).
    insert into notification_private.work_marks(type_code,subject_id,edge) values
      ('payroll.extra_work_review',new.attendance_record_id,case when new.cancelled_at is null then 'clear' else 'open' end);
  else
    -- A completed or corrected record: whether it is work, and from when, is decided by extra_work_eval.
    insert into notification_private.work_marks(type_code,subject_id,edge) values ('payroll.extra_work_review',new.id,'open');
  end if;
  return null;
exception when others then
  raise warning 'Extra work notification mark skipped (%)', SQLSTATE;
  return null;
end $$;
create trigger attendance_extra_work_mark_insert after insert on public.attendance_records
  for each row when (new.check_out_at is not null) execute function notification_private.extra_work_mark();
create trigger attendance_extra_work_mark_update after update of check_in_at,check_out_at,status,work_date,user_id on public.attendance_records
  for each row when ((new.check_out_at is not null or old.check_out_at is not null)
    and (old.check_in_at is distinct from new.check_in_at or old.check_out_at is distinct from new.check_out_at
      or old.status is distinct from new.status or old.work_date is distinct from new.work_date or old.user_id is distinct from new.user_id))
  execute function notification_private.extra_work_mark();
create trigger extra_work_decision_mark_insert after insert on public.payroll_part_time_extra_work_decisions
  for each row when (new.cancelled_at is null) execute function notification_private.extra_work_mark();
create trigger extra_work_decision_mark_cancel after update of cancelled_at on public.payroll_part_time_extra_work_decisions
  for each row when (old.cancelled_at is null and new.cancelled_at is not null) execute function notification_private.extra_work_mark();

-- The common functions keep everything else; one anchor each. Refuse a mismatched baseline.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('notification_private.work_eval(text,bigint)',
      $old$  if p_type in ('ledger.inventory_purchase_pending','ledger.inventory_purchase_review') then$old$,
      $new$  if p_type = 'payroll.extra_work_review' then
    return query select * from notification_private.extra_work_eval(p_subject); return;
  end if;

  if p_type in ('ledger.inventory_purchase_pending','ledger.inventory_purchase_review') then$new$),
    ('public.notification_push_device_preference_ready_v1(bigint,uuid)',
      $old$    when 'attendance.early_leave_review', 'attendance.missing_checkout',$old$,
      $new$    when 'attendance.early_leave_review', 'attendance.missing_checkout', 'payroll.extra_work_review',$new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$array['attendance.early_leave_review','attendance.missing_checkout',$old$,
      $new$array['attendance.early_leave_review','attendance.missing_checkout','payroll.extra_work_review',$new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$  ), current_work as ($old$,
      $new$  ), extra_base as (
    -- Enabled only, and only facts later than the policy (an earlier one would be decided 'disabled' anyway).
    select greatest(p.updated_at,w.installed_at,now() - interval '7 days') at
    from notification_private.policies p, notification_private.work_runtime w
    where p.type_code = 'payroll.extra_work_review' and w.id = 1
      and exists (select 1 from enabled e where e.type_code = p.type_code)
  ), extra_changes as (
    -- Versions saved since: they can change days already worked (normally none).
    select x.user_id,x.effective_from from_date,x.effective_to to_date,x.created_at at
      from public.payroll_contract_versions x, extra_base b where x.created_at > b.at
    union all select x.user_id,x.effective_from,x.effective_to,x.created_at
      from public.employee_work_schedule_versions x, extra_base b where x.created_at > b.at
    union all select x.user_id,x.effective_from,x.effective_to,x.created_at
      from public.employee_level_program_versions x, extra_base b where x.created_at > b.at
    union all select null,x.effective_from_business_date,null,x.created_at
      from public.store_setting_versions x, extra_base b where x.created_at > b.at and x.state = 'active'
  ), extra_work as (
    -- Days just completed, and days a new version covers: each once per change, like the purchases above.
    select 'payroll.extra_work_review'::text,k.id,row_number() over (order by k.at,k.id),7
    from (
      select y.id,max(y.at) at from (
        select r.id,(r.work_date + 1 + time '03:00') at time zone 'Asia/Ho_Chi_Minh' at
          from public.attendance_records r, extra_base b
          where r.work_date between v_today - 7 and v_today - 1 and r.check_in_at is not null and r.check_out_at is not null
            and (r.work_date + 1 + time '03:00') at time zone 'Asia/Ho_Chi_Minh' > b.at
        union all
        select r.id,x.at from extra_changes x join public.attendance_records r
          on (x.user_id is null or r.user_id = x.user_id) and r.work_date >= greatest(x.from_date,v_today - 62)
            and r.work_date < least(coalesce(x.to_date,v_today),v_today)
          where r.check_in_at is not null and r.check_out_at is not null
      ) y group by y.id
    ) k
    where not exists (select 1 from notification_private.work_subjects s
        where s.type_code = 'payroll.extra_work_review' and s.subject_id = k.id and s.active)
      and not exists (select 1 from notification_private.work_checks c where c.type_code = 'payroll.extra_work_review'
        and c.subject_id = k.id and c.checked_at >= k.at
        and (c.failures = 0 or not notification_private.work_retry_due(c.failures,c.checked_at)))
    order by k.at,k.id limit v_limit
  ), current_work as ($new$),
    ('public.notification_work_candidates_v1(integer,boolean,text[],uuid)',
      $old$union all select * from payables union all$old$,
      $new$union all select * from payables union all select * from extra_work union all$new$)
  ) p(signature,anchor,replacement) loop
    definition := replace(pg_get_functiondef(to_regprocedure(change.signature)),chr(13),'');
    if definition is null or length(definition)-length(replace(definition,change.anchor,'')) <> length(change.anchor) then
      raise exception 'Unexpected notification baseline: % (%)',change.signature,left(change.anchor,60);
    end if;
    execute replace(definition,change.anchor,change.replacement);
  end loop;
end
$patch$;

-- Decision from a notification card. p_expected_decision_id: the active decision shown on the card (null: none).
create function public.payroll_admin_set_extra_work_decision_checked_v1(
  p_expected_decision_id bigint,
  p_attendance_record_id bigint,
  p_user_id bigint,
  p_payroll_month date,
  p_business_date date,
  p_decision text,
  p_candidate_minutes integer,
  p_candidate_amount bigint,
  p_hourly_rate_amount bigint,
  p_before_schedule_minutes integer,
  p_after_schedule_minutes integer,
  p_excluded_before_open_minutes integer,
  p_excluded_after_close_minutes integer,
  p_schedule_start_time time without time zone,
  p_schedule_end_time time without time zone,
  p_store_open_time time without time zone,
  p_store_close_time time without time zone,
  p_source_hash text,
  p_source_snapshot jsonb,
  p_decision_reason text,
  p_actor_user_id bigint
) returns jsonb
language plpgsql security invoker set search_path = pg_catalog, public as $$
declare v_active bigint;
begin
  -- The record first, then the advisory locks: the order an attendance write takes them in (row, then its
  -- trigger). The record stays as compared until this decision is committed.
  perform 1 from public.attendance_records where id = p_attendance_record_id and user_id = p_user_id for share;
  if not found then raise exception 'PAYROLL_EXTRA_WORK_STALE_SOURCE' using errcode = '22023'; end if;
  perform pg_advisory_xact_lock(82119,p_user_id::integer);
  perform pg_advisory_xact_lock(82121,p_attendance_record_id::integer);
  select id into v_active from public.payroll_part_time_extra_work_decisions
    where attendance_record_id = p_attendance_record_id and cancelled_at is null for update;
  if v_active is distinct from p_expected_decision_id then
    return jsonb_build_object('status','changed');
  end if;
  return public.payroll_admin_set_part_time_extra_work_decision_v1(
    p_attendance_record_id => p_attendance_record_id, p_user_id => p_user_id, p_payroll_month => p_payroll_month,
    p_business_date => p_business_date, p_decision => p_decision, p_candidate_minutes => p_candidate_minutes,
    p_candidate_amount => p_candidate_amount, p_hourly_rate_amount => p_hourly_rate_amount,
    p_before_schedule_minutes => p_before_schedule_minutes, p_after_schedule_minutes => p_after_schedule_minutes,
    p_excluded_before_open_minutes => p_excluded_before_open_minutes, p_excluded_after_close_minutes => p_excluded_after_close_minutes,
    p_schedule_start_time => p_schedule_start_time, p_schedule_end_time => p_schedule_end_time,
    p_store_open_time => p_store_open_time, p_store_close_time => p_store_close_time,
    p_source_hash => p_source_hash, p_source_snapshot => p_source_snapshot,
    p_decision_reason => p_decision_reason, p_actor_user_id => p_actor_user_id);
end $$;

revoke all on function notification_private.extra_work_minute_rate(bigint,date),notification_private.extra_work_eval(bigint),
  notification_private.extra_work_mark()
from public,anon,authenticated,service_role;
revoke all on function public.payroll_admin_set_extra_work_decision_checked_v1(bigint,bigint,bigint,date,date,text,integer,bigint,bigint,
  integer,integer,integer,integer,time,time,time,time,text,jsonb,text,bigint) from public,anon,authenticated;
grant execute on function public.payroll_admin_set_extra_work_decision_checked_v1(bigint,bigint,bigint,date,date,text,integer,bigint,bigint,
  integer,integer,integer,integer,time,time,time,time,text,jsonb,text,bigint) to service_role;

commit;
