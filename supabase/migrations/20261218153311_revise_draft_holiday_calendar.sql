begin;

create table public.store_holiday_schedule_revisions (
  id bigint generated always as identity primary key,
  calendar_year integer not null references public.store_holiday_calendars(year) on delete restrict,
  revised_by bigint not null references public.users(id) on delete restrict,
  revised_at timestamptz not null,
  previous_schedule jsonb not null,
  revised_schedule jsonb not null
);
alter table public.store_holiday_schedule_revisions enable row level security;
revoke all on public.store_holiday_schedule_revisions from public, anon, authenticated, service_role;
grant select, insert on public.store_holiday_schedule_revisions to service_role;
revoke all on sequence public.store_holiday_schedule_revisions_id_seq from public, anon, authenticated, service_role;
grant usage on sequence public.store_holiday_schedule_revisions_id_seq to service_role;

create function public.store_revise_draft_holiday_calendar_v1(
  p_year integer, p_rows jsonb, p_expected_revision timestamptz, p_actor_user_id bigint
) returns jsonb
language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  v_calendar public.store_holiday_calendars%rowtype;
  v_holiday_id bigint;
  v_national_adjacent date;
  v_revised_at timestamptz;
  v_before jsonb;
  v_after jsonb;
begin
  if not exists (select 1 from public.users where id = p_actor_user_id
    and is_active and lower(role::text) in ('owner', 'master')) then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_year is null or p_year not between 2027 and 2100
    or p_year <= extract(year from clock_timestamp() at time zone 'Asia/Ho_Chi_Minh') then
    return jsonb_build_object('status', 'calendar_locked');
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then
    return jsonb_build_object('status', 'invalid_dates');
  end if;
  if jsonb_array_length(p_rows) not between 1 and 366 or exists (
    select 1 from jsonb_array_elements(p_rows) r
    where r->>'date' is null or r->>'date' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      or extract(year from (r->>'date')::date) <> p_year
      or nullif(btrim(r->>'code'), '') is null
      or nullif(btrim(r->>'nameKo'), '') is null
      or nullif(btrim(r->>'nameVi'), '') is null
      or jsonb_typeof(r->'employerSelected') is distinct from 'boolean'
  ) or (select count(distinct r->>'date') from jsonb_array_elements(p_rows) r) <> jsonb_array_length(p_rows)
  then return jsonb_build_object('status', 'invalid_dates'); end if;

  select (r->>'date')::date into v_national_adjacent
    from jsonb_array_elements(p_rows) r where (r->>'employerSelected')::boolean;
  if v_national_adjacent is null or
    (select count(*) from jsonb_array_elements(p_rows) r where (r->>'employerSelected')::boolean) <> 1
  then return jsonb_build_object('status', 'invalid_dates'); end if;

  select * into v_calendar from public.store_holiday_calendars
    where year = p_year and country_code = 'VN' for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_calendar.status <> 'draft' then
    return jsonb_build_object('status', 'calendar_locked');
  end if;
  if v_calendar.updated_at is distinct from p_expected_revision then
    return jsonb_build_object('status', 'stale');
  end if;

  -- Use the same per-date locks as the premium toggle RPC so the audit snapshot
  -- includes any selection committed before this revision deletes a date.
  for v_holiday_id in select id from public.store_holidays where calendar_year = p_year order by id loop
    perform pg_advisory_xact_lock(hashtext('store_holiday_operation_policy_v1:' || v_holiday_id::text));
  end loop;
  if p_year <= extract(year from clock_timestamp() at time zone 'Asia/Ho_Chi_Minh') then
    return jsonb_build_object('status', 'calendar_locked');
  end if;
  select jsonb_agg(jsonb_build_object('date', h.holiday_date, 'code', h.holiday_code,
    'internalPayMultiplier', p.internal_pay_multiplier, 'holidayId', h.id) order by h.holiday_date, h.id)
  into v_before from public.store_holidays h
    left join public.store_holiday_operation_policies p on p.holiday_id = h.id
    where h.calendar_year = p_year;
  if v_before is null then return jsonb_build_object('status', 'not_found'); end if;

  -- Matching rows retain their IDs and policies. The existing foreign key
  -- cascades only the policies attached to deleted dates.
  delete from public.store_holidays h where h.calendar_year = p_year and not exists (
    select 1 from jsonb_array_elements(p_rows) r
    where (r->>'date')::date = h.holiday_date and r->>'code' = h.holiday_code
  );
  insert into public.store_holidays (
    calendar_year, holiday_date, holiday_code, name_ko, name_vi, holiday_group, is_paid_holiday, is_employer_selected
  )
  select p_year, (r->>'date')::date, r->>'code', r->>'nameKo', r->>'nameVi', r->>'code', true, (r->>'employerSelected')::boolean
    from jsonb_array_elements(p_rows) r where not exists (
      select 1 from public.store_holidays h where h.calendar_year = p_year
        and h.holiday_date = (r->>'date')::date and h.holiday_code = r->>'code'
    );
  select jsonb_agg(jsonb_build_object('date', h.holiday_date, 'code', h.holiday_code,
    'internalPayMultiplier', p.internal_pay_multiplier, 'holidayId', h.id) order by h.holiday_date, h.id)
  into v_after from public.store_holidays h
    left join public.store_holiday_operation_policies p on p.holiday_id = h.id
    where h.calendar_year = p_year;
  if v_before = v_after then return jsonb_build_object('status', 'ok'); end if;

  v_revised_at := greatest(clock_timestamp(), v_calendar.updated_at + interval '1 millisecond');
  update public.store_holiday_calendars
    set national_day_adjacent_date = v_national_adjacent, source_url = null, source_published_at = null,
      updated_at = v_revised_at, updated_by = p_actor_user_id
    where year = p_year;
  insert into public.store_holiday_schedule_revisions
    (calendar_year, revised_by, revised_at, previous_schedule, revised_schedule)
    values (p_year, p_actor_user_id, v_revised_at, v_before, v_after);
  return jsonb_build_object('status', 'ok');
exception
  when invalid_datetime_format or datetime_field_overflow or check_violation or not_null_violation or unique_violation then
    return jsonb_build_object('status', 'invalid_dates');
end;
$$;

revoke all on function public.store_revise_draft_holiday_calendar_v1(integer, jsonb, timestamptz, bigint)
  from public, anon, authenticated;
grant execute on function public.store_revise_draft_holiday_calendar_v1(integer, jsonb, timestamptz, bigint) to service_role;

-- A draft difference retains the publication metadata until the schedule is
-- revised. The immutable review record keeps the evidence after a revision.
do $migration$
declare
  v_definition text := pg_get_functiondef(
    'public.store_review_holiday_calendar_v1(integer,text,date,date[],timestamptz,bigint)'::regprocedure
  );
  v_old constant text := 'update public.store_holiday_calendars set updated_at = v_checked_at, updated_by = p_actor_user_id where year = p_year;';
begin
  if length(v_definition) - length(replace(v_definition, v_old, '')) <> length(v_old) then
    raise exception 'Unexpected holiday review difference update';
  end if;
  execute replace(v_definition, v_old,
    'update public.store_holiday_calendars set updated_at = v_checked_at, updated_by = p_actor_user_id,
      source_url = case when status = ''draft'' then p_source_url else source_url end,
      source_published_at = case when status = ''draft'' then p_source_published_at else source_published_at end
      where year = p_year;');
end;
$migration$;

commit;
