begin;

create table public.store_holiday_official_reviews (
  id bigint generated always as identity primary key,
  calendar_year integer not null references public.store_holiday_calendars(year) on delete restrict,
  source_url text not null,
  source_published_at date not null,
  official_dates date[] not null,
  calculated_dates date[] not null,
  verified_at timestamptz not null,
  verified_by bigint not null references public.users(id) on delete restrict,
  outcome text not null check (outcome in ('confirmed', 'difference'))
);
create index store_holiday_official_reviews_year_id_idx
  on public.store_holiday_official_reviews (calendar_year, id desc);
alter table public.store_holiday_official_reviews enable row level security;
revoke all on public.store_holiday_official_reviews from public, anon, authenticated, service_role;
grant select, insert on public.store_holiday_official_reviews to service_role;
grant usage on sequence public.store_holiday_official_reviews_id_seq to service_role;

-- Owner hold. Covers legacy RPCs as well as the new generator.
create function public.store_enforce_holiday_generation_hold()
returns trigger language plpgsql set search_path = pg_catalog, public as $$
begin
  if new.year = 2027 then
    raise exception '2027 holiday generation is held' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function public.store_enforce_holiday_generation_hold() from public, anon, authenticated;
create trigger store_enforce_holiday_generation_hold
  before insert on public.store_holiday_calendars
  for each row execute function public.store_enforce_holiday_generation_hold();

-- Preserve the statutory rows used by a confirmed review. The calendar row
-- lock also orders draft mutations against a concurrent official review.
create function public.store_protect_confirmed_holiday_dates()
returns trigger language plpgsql set search_path = pg_catalog, public as $$
declare
  v_old_year integer := case when tg_op <> 'INSERT' then old.calendar_year end;
  v_new_year integer := case when tg_op <> 'DELETE' then new.calendar_year end;
  v_calendar public.store_holiday_calendars%rowtype;
begin
  for v_calendar in
    select * from public.store_holiday_calendars
    where year >= 2027 and year in (v_old_year, v_new_year)
    order by year for share
  loop
    if v_calendar.status = 'confirmed' and v_calendar.source_url is not null
      and v_calendar.source_published_at is not null then
      raise exception 'confirmed statutory holiday dates are immutable' using errcode = '23514';
    end if;
  end loop;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.store_protect_confirmed_holiday_dates() from public, anon, authenticated;
create trigger store_protect_confirmed_holiday_dates
  before insert or update or delete on public.store_holidays
  for each row execute function public.store_protect_confirmed_holiday_dates();

-- The trusted application builds and validates the canonical manifest from the
-- same definitions as the preview. SQL validates its shape and dates atomically.
create function public.store_prepare_holiday_calendar_v2(
  p_year integer, p_rows jsonb, p_actor_user_id bigint
) returns jsonb language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  v_adjacent date;
  v_dates date[];
  v_created_at timestamptz;
begin
  if not exists (select 1 from public.users where id = p_actor_user_id
    and is_active and lower(role::text) in ('owner', 'master')) then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_year is null or p_year not between 2027 and 2100 then
    return jsonb_build_object('status', 'invalid_year');
  end if;
  if p_year = 2027 then return jsonb_build_object('status', 'generation_held'); end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then
    return jsonb_build_object('status', 'invalid_dates');
  end if;
  if jsonb_array_length(p_rows) not between 1 and 366 then
    return jsonb_build_object('status', 'invalid_dates');
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_rows) r
    where r->>'date' is null or r->>'date' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      or extract(year from (r->>'date')::date) <> p_year
      or nullif(btrim(r->>'code'), '') is null
      or nullif(btrim(r->>'nameKo'), '') is null
      or nullif(btrim(r->>'nameVi'), '') is null
      or jsonb_typeof(r->'employerSelected') is distinct from 'boolean'
  ) then return jsonb_build_object('status', 'invalid_dates'); end if;
  select array_agg(distinct (r->>'date')::date order by (r->>'date')::date),
    max((r->>'date')::date) filter (where (r->>'employerSelected')::boolean)
  into v_dates, v_adjacent
  from jsonb_array_elements(p_rows) r;
  if cardinality(v_dates) <> jsonb_array_length(p_rows) or v_adjacent is null
    or (select count(*) from jsonb_array_elements(p_rows) r where (r->>'employerSelected')::boolean) <> 1
  then return jsonb_build_object('status', 'invalid_dates'); end if;
  perform pg_advisory_xact_lock(hashtext('store_holiday_calendar_prep_v1:' || p_year::text));
  if exists (select 1 from public.store_holiday_calendars where year = p_year) then
    return jsonb_build_object('status', 'year_already_exists');
  end if;
  v_created_at := clock_timestamp();
  insert into public.store_holiday_calendars (
    year, national_day_adjacent_date, created_by, updated_by, created_at, updated_at
  ) values (p_year, v_adjacent, p_actor_user_id, p_actor_user_id, v_created_at, v_created_at);
  insert into public.store_holidays (
    calendar_year, holiday_date, holiday_code, name_ko, name_vi, holiday_group,
    is_paid_holiday, is_employer_selected
  )
  select p_year, (r->>'date')::date, r->>'code', r->>'nameKo', r->>'nameVi', r->>'code',
    true, (r->>'employerSelected')::boolean
  from jsonb_array_elements(p_rows) r;
  return jsonb_build_object('status', 'ok', 'year', p_year);
exception
  when invalid_datetime_format or datetime_field_overflow or check_violation or not_null_violation then
    return jsonb_build_object('status', 'invalid_dates');
  when unique_violation then
    return jsonb_build_object('status', 'year_already_exists');
end;
$$;

-- Each review is append-only. A difference opens follow-up without changing
-- the confirmed source, statutory dates, or previously selected pay policies.
create function public.store_review_holiday_calendar_v1(
  p_year integer, p_source_url text, p_source_published_at date, p_official_dates date[],
  p_expected_revision timestamptz, p_actor_user_id bigint
) returns jsonb language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  v_revision timestamptz;
  v_checked_at timestamptz;
  v_official date[];
  v_calculated date[];
  v_outcome text;
begin
  if not exists (select 1 from public.users where id = p_actor_user_id
    and is_active and lower(role::text) in ('owner', 'master')) then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_year is null or p_year not between 2027 and 2100
    or p_source_url is null or length(p_source_url) > 2048
    or p_source_url !~ '^https://[^[:space:]/]+'
    or p_source_published_at is null or not isfinite(p_source_published_at)
    or p_source_published_at > (clock_timestamp() at time zone 'Asia/Ho_Chi_Minh')::date
    or coalesce(cardinality(p_official_dates), 0) not between 1 and 31
    or exists (select 1 from unnest(p_official_dates) d
      where d is null or not isfinite(d) or extract(year from d) <> p_year)
  then return jsonb_build_object('status', 'invalid_review'); end if;
  select array_agg(distinct d order by d) into v_official from unnest(p_official_dates) d;
  if cardinality(v_official) <> cardinality(p_official_dates) then
    return jsonb_build_object('status', 'invalid_review');
  end if;
  select updated_at into v_revision from public.store_holiday_calendars
    where year = p_year and country_code = 'VN' for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_revision is distinct from p_expected_revision then return jsonb_build_object('status', 'stale'); end if;
  select array_agg(holiday_date order by holiday_date) into v_calculated
    from public.store_holidays where calendar_year = p_year;
  if v_calculated is null then return jsonb_build_object('status', 'not_found'); end if;
  v_checked_at := greatest(clock_timestamp(), v_revision + interval '1 millisecond');
  v_outcome := case when v_calculated = v_official then 'confirmed' else 'difference' end;
  insert into public.store_holiday_official_reviews (
    calendar_year, source_url, source_published_at, official_dates, calculated_dates, verified_at, verified_by, outcome
  ) values (p_year, p_source_url, p_source_published_at, v_official, v_calculated, v_checked_at, p_actor_user_id, v_outcome);
  if v_outcome = 'confirmed' then
    update public.store_holiday_calendars
    set status = 'confirmed', source_url = p_source_url, source_published_at = p_source_published_at,
      confirmed_at = v_checked_at, confirmed_by = p_actor_user_id, updated_at = v_checked_at, updated_by = p_actor_user_id
    where year = p_year;
  else
    update public.store_holiday_calendars set updated_at = v_checked_at, updated_by = p_actor_user_id where year = p_year;
  end if;
  return jsonb_build_object('status', v_outcome);
end;
$$;

revoke all on function public.store_prepare_holiday_calendar_v2(integer, jsonb, bigint) from public, anon, authenticated;
revoke all on function public.store_review_holiday_calendar_v1(integer, text, date, date[], timestamptz, bigint) from public, anon, authenticated;
grant execute on function public.store_prepare_holiday_calendar_v2(integer, jsonb, bigint) to service_role;
grant execute on function public.store_review_holiday_calendar_v1(integer, text, date, date[], timestamptz, bigint) to service_role;

commit;
