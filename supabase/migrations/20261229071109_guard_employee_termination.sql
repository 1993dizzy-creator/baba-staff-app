-- BABA-NOTIFICATION-11-B3-C-RETIRE-SAFE: a termination date (the last employed day, still paid) can only change when
-- no settled payroll and no later attendance depends on it, and every change is recorded.
-- The check is a trigger on users.termination_date, so employee_update_profile_and_level_v11, v10, the rehire function
-- and direct SQL all pass the same one. No stored row, payroll rule, level rule or attendance record is changed.
begin;

do $check$
begin
  if (select count(*) from (values
      ('public.employee_update_profile_and_level_v11(bigint,jsonb,boolean,date,text,date,boolean,text,bigint,text,bigint,bigint)', '28cb58d0779134be44be0477b50c52de'),
      ('public.employee_update_profile_and_level_v10(bigint,jsonb,boolean,date,text,date,boolean,text,bigint,text)', 'fc34b5773fc6bd07e32eb5043dafa4dc'),
      ('public.employee_rehire_with_level_policy_v4(bigint,date,boolean,text,bigint,text,smallint,boolean)', 'ca920c723e5201a48b65af710ac7f338')) f(name, hash)
      join pg_proc p on p.oid = to_regprocedure(f.name) and md5(replace(p.prosrc, E'\r', '')) = f.hash) <> 3 then
    raise exception 'EMPLOYEE_TERMINATION_BASELINE_CHANGED';
  end if;
end $check$;

-- 1. History ---------------------------------------------------------------------------
create table public.employee_termination_audit_logs (
  id bigint generated always as identity primary key,
  user_id bigint not null references public.users(id) on delete restrict,
  action text not null check (action in ('terminated', 'termination_date_changed', 'termination_cancelled', 'rehired')),
  previous_termination_date date,
  next_termination_date date,
  previous_hire_date date,
  next_hire_date date,
  previous_is_active boolean not null,
  next_is_active boolean not null,
  -- null only for a change made with SQL outside the application (source = 'direct')
  actor_id bigint references public.users(id) on delete restrict,
  actor_username text,
  source text not null check (length(source) <= 40),
  reason text check (length(reason) <= 500),
  created_at timestamptz not null default now()
);
create index employee_termination_audit_logs_user on public.employee_termination_audit_logs(user_id, id desc);
alter table public.employee_termination_audit_logs enable row level security;
revoke all on table public.employee_termination_audit_logs from public, anon, authenticated, service_role;
revoke all on sequence public.employee_termination_audit_logs_id_seq from public, anon, authenticated, service_role;
grant select on table public.employee_termination_audit_logs to service_role;

-- 2. Who changes the date ------------------------------------------------------------------
-- Written only inside employee_update_profile_and_level_v11 and employee_rehire_with_level_policy_v4, after they
-- checked the administrator, and used up by the trigger below. No API role can read or write it, and a row counts only
-- in the transaction and for the employee it was written for: it can be neither forged nor left over for a later save.
create schema employee_termination_private;
revoke all on schema employee_termination_private from public, anon, authenticated, service_role;
create table employee_termination_private.pending_changes (
  xact xid8 not null default pg_current_xact_id(),
  user_id bigint not null,
  source text not null check (source in ('attendance_calendar', 'employee_management', 'rehire')),
  actor_id bigint not null,
  actor_username text not null,
  reason text,
  primary key (xact, user_id)
);
alter table employee_termination_private.pending_changes enable row level security;
revoke all on table employee_termination_private.pending_changes from public, anon, authenticated, service_role;

-- The first and the last employed day in one month; null when there is none.
create function employee_termination_private.employed_days(p_month date, p_hire date, p_last date) returns date[]
language sql immutable set search_path = pg_catalog as $$
  select case when greatest(p_hire, p_month) <= least(p_last, (p_month + interval '1 month')::date - 1)
    then array[greatest(p_hire, p_month), least(p_last, (p_month + interval '1 month')::date - 1)] end
$$;
revoke all on function employee_termination_private.employed_days(date, date, date) from public, anon, authenticated, service_role;

-- A hire date moved behind a last day of the same employment - the stored one, or one that was corrected or cancelled
-- since the latest rehire - is a rehire without its checks.
create function employee_termination_private.hire_passes_last_day(p_user bigint, p_old_hire date, p_new_hire date, p_last date) returns boolean
language sql stable set search_path = pg_catalog, public as $$
  select exists (
    select 1 from (
      select p_last d
      union all
      select unnest(array[l.previous_termination_date, l.next_termination_date]) from public.employee_termination_audit_logs l
        where l.user_id = p_user and l.id > coalesce((select max(x.id) from public.employee_termination_audit_logs x
          where x.user_id = p_user and x.action = 'rehired'), 0)) days
    where d >= coalesce(p_old_hire, '-infinity') and d < p_new_hire)
$$;
revoke all on function employee_termination_private.hire_passes_last_day(bigint, date, date, date) from public, anon, authenticated, service_role;

-- 3. The check -------------------------------------------------------------------------
-- After the update, so that the row that is really stored is checked and recorded, once. A refusal undoes everything.
-- The caller already holds the user row, while payroll and attendance writers take the month lock first and the user
-- row later. So the locks are only tried here: a busy month refuses the change instead of risking a deadlock.
create function public.users_guard_termination_v1() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_change employee_termination_private.pending_changes%rowtype;
  v_today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_first date;
  v_month date;
  v_detail text;
  v_rehired boolean;
begin
  delete from employee_termination_private.pending_changes
    where xact = pg_current_xact_id() and user_id = new.id returning * into v_change;
  -- Without it only SQL of the database owner may change the date, as approved corrections do: never an API role, and
  -- never a connection that merely left its API role.
  if v_change.user_id is null and (current_setting('role') in ('anon', 'authenticated', 'service_role')
      or not pg_has_role(session_user, (select relowner from pg_class where oid = 'public.users'::regclass), 'member')) then
    raise exception 'TERMINATION_CONTEXT_REQUIRED' using errcode = '55000';
  end if;
  v_rehired := coalesce(v_change.source = 'rehire', false);

  if new.is_system_account then
    raise exception 'SYSTEM_ACCOUNT_NOT_ELIGIBLE' using errcode = '22023';
  end if;
  if new.termination_date > v_today then
    raise exception 'TERMINATION_DATE_IN_FUTURE' using errcode = '22023';
  end if;
  if new.termination_date < new.hire_date then
    raise exception 'TERMINATION_DATE_BEFORE_HIRE_DATE' using errcode = '22023';
  end if;
  if new.termination_date is not null and new.is_active then
    raise exception 'TERMINATION_ACCOUNT_STILL_ACTIVE' using errcode = '22023';
  end if;
  -- A rehire is a new employment after the last one. Anything else is a correction or a cancellation.
  if v_rehired and (new.termination_date is not null or new.hire_date is null or new.hire_date <= old.termination_date) then
    raise exception 'REHIRE_DATE_NOT_AFTER_TERMINATION' using errcode = '22023';
  end if;

  -- Clearing the last day continues the same employment. Together with another hire date it would be a rehire without
  -- the checks of a rehire.
  if not v_rehired and old.hire_date is distinct from new.hire_date and (new.termination_date is null
      or employee_termination_private.hire_passes_last_day(new.id, old.hire_date, new.hire_date, old.termination_date)) then
    raise exception 'REHIRE_REQUIRED' using errcode = '22023';
  end if;

  -- The months from the first day whose employment changes (the hire date may be changed by the same save), and the
  -- earlier months of this employee that are not completed yet: a confirmation or a payment there compares the employee
  -- row, so it must not be stored from the values before this change while this change is being saved.
  v_first := case
    when v_rehired then least(old.termination_date, new.hire_date)
    when old.hire_date is distinct from new.hire_date then least(coalesce(old.hire_date, '-infinity'), coalesce(new.hire_date, '-infinity'),
      least(old.termination_date, new.termination_date) + 1)
    else least(old.termination_date, new.termination_date) + 1 end;
  for v_month in
    select m::date from generate_series(
        date_trunc('month', greatest(least(v_first, old.hire_date, new.hire_date), date '2020-01-01')::timestamp),
        greatest(v_today, v_first)::timestamp, interval '1 month') m
      where m::date >= date_trunc('month', greatest(v_first, date '2020-01-01')::timestamp)::date or (m::date < date_trunc('month', v_today::timestamp)::date
        and not exists (select 1 from public.payroll_payment_batches b where b.payroll_month = m::date and b.status = 'completed'))
      order by m
  loop
    if not pg_try_advisory_xact_lock(82118, extract(year from v_month)::integer * 100 + extract(month from v_month)::integer) then
      raise exception 'TERMINATION_BUSY' using errcode = '55000';
    end if;
  end loop;
  if not pg_try_advisory_xact_lock(82119, new.id::integer) then
    raise exception 'TERMINATION_BUSY' using errcode = '55000';
  end if;

  if v_rehired then
    -- Every month of the previous employment must have a paid payroll of this very employee. A completed batch, a
    -- confirmation or the administrator's word is not a payment, and a month without any record is not known to be paid.
    -- The batch must be completed as well: until then the payment can still be cancelled, and the employment it was
    -- calculated from would be gone.
    -- Besides the stored dates, real work and pay contracts name the months, so that a hire date moved beforehand hides
    -- none. A contract stays open after a termination: it only counts from the latest rehire on.
    -- The payroll of this application begins with August 2026 (Owner, 2026-12-29): earlier months have no record here and
    -- are not asked for.
    -- An account that payroll never pays (the rule of lib/payroll/eligibility.ts) and that has no contract owes nothing.
    select string_agg(to_char(m, 'YYYY-MM'), ', ' order by m) into v_detail from (
      select m from (
        select g::date m from generate_series(date_trunc('month', old.hire_date::timestamp), old.termination_date::timestamp, interval '1 month') g
        union
        select date_trunc('month', a.work_date::timestamp)::date from public.attendance_records a
          where a.user_id = new.id and a.check_in_at is not null and a.work_date <= old.termination_date
        union
        select g::date from public.payroll_contract_versions c
          cross join lateral generate_series(date_trunc('month', greatest(c.effective_from, (select max(l.next_hire_date)
              from public.employee_termination_audit_logs l where l.user_id = new.id and l.action = 'rehired'))::timestamp),
            least(c.effective_to - 1, old.termination_date)::timestamp, interval '1 month') g
          where c.user_id = new.id) months
      where m >= date '2026-08-01' and not exists (select 1 from public.payroll_employee_payments p join public.payroll_payment_batches b on b.id = p.payroll_batch_id
          where b.payroll_month = m and b.status = 'completed' and p.user_id = new.id and p.payment_status = 'paid')
        and (coalesce(old.payroll_eligible_override, old.role not in ('owner', 'master'))
          or exists (select 1 from public.payroll_contract_versions c where c.user_id = new.id))
      order by m limit 6) unpaid;
    if v_detail is not null or old.hire_date is null then
      raise exception 'REHIRE_PREVIOUS_PAYROLL_UNPAID' using errcode = '55000', detail = coalesce(v_detail, '');
    end if;
  end if;

  -- A started or completed payment batch, or a confirmed payroll of this employee, in a month whose employed days
  -- would change. The new employment of a rehire may not begin in such a month either.
  select string_agg(to_char(m, 'YYYY-MM'), ', ' order by m) into v_detail from (
    select b.payroll_month m from public.payroll_payment_batches b
    union
    select c.payroll_month from public.payroll_accounting_confirmations c where c.user_id = new.id and c.ended_at is null) s
    where case when v_rehired then employee_termination_private.employed_days(m, new.hire_date, 'infinity') is not null
      else employee_termination_private.employed_days(m, coalesce(old.hire_date, '-infinity'), coalesce(old.termination_date, 'infinity'))
        is distinct from employee_termination_private.employed_days(m, coalesce(new.hire_date, '-infinity'), coalesce(new.termination_date, 'infinity')) end;
  if v_detail is not null then
    raise exception 'TERMINATION_PAYROLL_LOCKED' using errcode = '55000', detail = v_detail;
  end if;

  if new.termination_date is not null then
    select string_agg(d, ', ') into v_detail from (select to_char(work_date, 'YYYY-MM-DD') d from public.attendance_records
      where user_id = new.id and check_in_at is not null and check_out_at is null order by work_date limit 5) s;
    if v_detail is not null then
      raise exception 'TERMINATION_OPEN_ATTENDANCE' using errcode = '55000', detail = v_detail;
    end if;
    select string_agg(d, ', ') into v_detail from (select to_char(work_date, 'YYYY-MM-DD') d from public.attendance_records
      where user_id = new.id and work_date > new.termination_date order by work_date limit 5) s;
    if v_detail is not null then
      raise exception 'TERMINATION_ATTENDANCE_AFTER' using errcode = '55000', detail = v_detail;
    end if;
  end if;

  insert into public.employee_termination_audit_logs(user_id, action, previous_termination_date, next_termination_date,
    previous_hire_date, next_hire_date, previous_is_active, next_is_active, actor_id, actor_username, source, reason)
  values (new.id, case when v_rehired then 'rehired' when new.termination_date is null then 'termination_cancelled'
      when old.termination_date is null then 'terminated' else 'termination_date_changed' end,
    old.termination_date, new.termination_date, old.hire_date, new.hire_date, old.is_active, new.is_active,
    v_change.actor_id, coalesce(v_change.actor_username, session_user), coalesce(v_change.source, 'direct'), v_change.reason);
  return null;
end $$;
revoke all on function public.users_guard_termination_v1() from public, anon, authenticated, service_role;
create trigger users_guard_termination after update on public.users
  for each row when (old.termination_date is distinct from new.termination_date)
  execute function public.users_guard_termination_v1();

-- The same in several saves: the hire date alone cannot move behind a last day, also not after its cancellation.
-- Any other change of a hire date is as before.
create function public.users_guard_rehire_by_hire_date_v1() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if employee_termination_private.hire_passes_last_day(new.id, old.hire_date, new.hire_date, old.termination_date) then
    raise exception 'REHIRE_REQUIRED' using errcode = '22023';
  end if;
  return null;
end $$;
revoke all on function public.users_guard_rehire_by_hire_date_v1() from public, anon, authenticated, service_role;
create trigger users_guard_rehire_by_hire_date after update on public.users
  for each row when (old.hire_date is distinct from new.hire_date and old.termination_date is not distinct from new.termination_date)
  execute function public.users_guard_rehire_by_hire_date_v1();

-- 4. A record that is being added while the termination is saved ------------------------
-- Waits for the termination and then sees its date. Corrections of existing records are not affected, unless they leave
-- a record without a check-out that had one, or that was no work yet.
create function public.attendance_guard_termination_v1() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
declare v_last date;
begin
  select termination_date into v_last from public.users where id = new.user_id for share;
  if new.work_date > v_last then
    raise exception 'ATTENDANCE_AFTER_TERMINATION' using errcode = '55000';
  end if;
  -- Newly without a check-out: nobody could check out any more. One that already was stays correctable.
  if v_last is not null and new.check_in_at is not null and new.check_out_at is null
    and (tg_op = 'INSERT' or old.user_id <> new.user_id or old.check_in_at is null or old.check_out_at is not null) then
    raise exception 'ATTENDANCE_OPEN_AFTER_TERMINATION' using errcode = '55000';
  end if;
  return new;
end $$;
revoke all on function public.attendance_guard_termination_v1() from public, anon, authenticated, service_role;
-- By name this runs before attendance_records_paid_early_leave_source_lock: the user row first, as a check-in does.
create trigger attendance_records_guard_termination_insert before insert on public.attendance_records
  for each row execute function public.attendance_guard_termination_v1();
create trigger attendance_records_guard_termination_update before update on public.attendance_records
  for each row when (old.work_date is distinct from new.work_date or old.user_id is distinct from new.user_id
    or (new.check_in_at is not null and new.check_out_at is null and (old.check_in_at is null or old.check_out_at is not null)))
  execute function public.attendance_guard_termination_v1();

-- 5. Who, why and what was seen -----------------------------------------------------------
-- Only these lines are added to the live v11 and v4; everything else in them, LEVEL_POLICY_STALE included, stays.
do $patch$
declare
  v_def text;
  v_anchor text;
begin
  v_def := pg_get_functiondef('public.employee_update_profile_and_level_v11(bigint,jsonb,boolean,date,text,date,boolean,text,bigint,text,bigint,bigint)'::regprocedure);
  v_anchor := $a$if not found then raise exception 'EMPLOYEE_NOT_FOUND' using errcode='P0002';end if;$a$;
  if length(v_def) - length(replace(v_def, v_anchor, '')) <> length(v_anchor) then
    raise exception 'EMPLOYEE_TERMINATION_ANCHOR_CHANGED';
  end if;
  execute replace(v_def, v_anchor, v_anchor || $n$
  if p_updates ? 'termination_context' then
    declare
      v_seen jsonb := p_updates->'termination_context';
      v_calendar boolean := coalesce(v_seen->>'source'='attendance_calendar',false);
      v_last date;
    begin
      if not coalesce(v_seen ?& array['expectedHireDate','expectedTerminationDate','expectedIsActive','expectedRole'],false) then
        raise exception 'TERMINATION_CONTEXT_REQUIRED' using errcode='22023';end if;
      -- PT409 and not 40001: the API would repeat a 40001 with the same outdated values.
      if (to_char(v_user.hire_date,'YYYY-MM-DD'),to_char(v_user.termination_date,'YYYY-MM-DD'),v_user.is_active::text,v_user.role) is distinct from
        (v_seen->>'expectedHireDate',v_seen->>'expectedTerminationDate',v_seen->>'expectedIsActive',v_seen->>'expectedRole') then
        raise exception 'TERMINATION_STALE' using errcode='PT409';end if;
      p_updates := p_updates - 'termination_context';
      v_last := case when p_updates ? 'termination_date' then nullif(p_updates->>'termination_date','')::date else v_user.termination_date end;
      -- Only for a date that really changes, so that the change below always uses it up.
      if v_last is distinct from v_user.termination_date then
        insert into employee_termination_private.pending_changes(user_id,source,actor_id,actor_username,reason)
        values(p_user_id,case when v_calendar then 'attendance_calendar' else 'employee_management' end,p_actor_id,p_actor_username,
          left(nullif(btrim(v_seen->>'reason'),''),500));
      end if;
      -- The calendar ends an employment and touches nothing else: no level, schedule, role or login value.
      if v_calendar then
        if v_user.role in('owner','master') then raise exception 'TERMINATION_NOT_ALLOWED' using errcode='42501';end if;
        if v_user.termination_date is not null or not v_user.is_active then raise exception 'TERMINATION_STALE' using errcode='PT409';end if;
        if v_last is null or p_updates is distinct from jsonb_build_object('termination_date',v_last,'is_active',false) then
          raise exception 'INVALID_EMPLOYEE_UPDATES' using errcode='22023';end if;
        if v_user.level_base_date_override>v_last then raise exception 'BASE_DATE_AFTER_TERMINATION_DATE' using errcode='22023';end if;
        update public.users set termination_date=v_last,is_active=false where id=p_user_id returning * into v_user;
        return to_jsonb(v_user)-'password';
      end if;
    end;
  end if;$n$);

  v_def := pg_get_functiondef('public.employee_rehire_with_level_policy_v4(bigint,date,boolean,text,bigint,text,smallint,boolean)'::regprocedure);
  v_anchor := $a$if not found then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = 'P0002'; end if;$a$;
  if length(v_def) - length(replace(v_def, v_anchor, '')) <> length(v_anchor) then
    raise exception 'EMPLOYEE_TERMINATION_ANCHOR_CHANGED';
  end if;
  execute replace(v_def, v_anchor, v_anchor || $n$
  insert into employee_termination_private.pending_changes(user_id, source, actor_id, actor_username, reason)
  values (p_user_id, 'rehire', p_actor_id, p_actor_username, left(btrim(p_change_reason), 500));$n$);
end $patch$;

notify pgrst, 'reload schema';

commit;
