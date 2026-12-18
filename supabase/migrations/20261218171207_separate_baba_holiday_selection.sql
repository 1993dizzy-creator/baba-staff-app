begin;

alter table public.store_holiday_calendars add column baba_selection jsonb;

create function public.store_save_baba_holiday_selection_v1(
  p_year integer, p_selection jsonb, p_expected_revision timestamptz, p_actor_user_id bigint, p_create boolean
) returns jsonb language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  v_calendar public.store_holiday_calendars%rowtype;
  v_rows jsonb := p_selection->'rows';
  v_premiums jsonb := p_selection->'premiumDates';
  v_now timestamptz;
  v_before jsonb;
begin
  if not exists (select 1 from public.users where id = p_actor_user_id
    and is_active and lower(role::text) in ('owner','master')) then
    return jsonb_build_object('status','forbidden');
  end if;
  if p_year is null or p_year not between 2027 and 2100 or p_create is null then
    return jsonb_build_object('status','invalid_dates');
  end if;
  if jsonb_typeof(v_rows) is distinct from 'array' or jsonb_typeof(v_premiums) is distinct from 'array' then
    return jsonb_build_object('status','invalid_dates');
  end if;
  if jsonb_array_length(v_rows) > 366 or jsonb_array_length(v_premiums) > jsonb_array_length(v_rows)
    or exists (
      select 1 from jsonb_array_elements(v_rows) r
      where r->>'date' is null or r->>'date' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      or extract(year from (r->>'date')::date) <> p_year
      or nullif(btrim(r->>'code'),'') is null or nullif(btrim(r->>'nameKo'),'') is null or nullif(btrim(r->>'nameVi'),'') is null
    )
    or (select count(distinct r->>'date') from jsonb_array_elements(v_rows) r) <> jsonb_array_length(v_rows)
    or (select count(distinct d) from jsonb_array_elements_text(v_premiums) d) <> jsonb_array_length(v_premiums)
    or exists (select 1 from jsonb_array_elements_text(v_premiums) d
      where not exists (select 1 from jsonb_array_elements(v_rows) r where r->>'date' = d))
  then return jsonb_build_object('status','invalid_dates'); end if;

  perform pg_advisory_xact_lock(hashtext('store_holiday_calendar_prep_v1:' || p_year::text));
  select * into v_calendar from public.store_holiday_calendars where year=p_year and country_code='VN' for update;
  if p_create then
    if found then return jsonb_build_object('status','year_already_exists'); end if;
    v_now := clock_timestamp();
    insert into public.store_holiday_calendars (year, created_by, updated_by, created_at, updated_at, baba_selection)
    values (p_year, p_actor_user_id, p_actor_user_id, v_now, v_now, p_selection);
  else
    if not found then return jsonb_build_object('status','not_found'); end if;
    if v_calendar.status <> 'draft' or p_year < extract(year from clock_timestamp() at time zone 'Asia/Ho_Chi_Minh')
      or (p_year = extract(year from clock_timestamp() at time zone 'Asia/Ho_Chi_Minh')
        and v_calendar.baba_selection->'rows' is distinct from v_rows) then
      return jsonb_build_object('status','calendar_locked');
    end if;
    if v_calendar.updated_at is distinct from p_expected_revision then return jsonb_build_object('status','stale'); end if;
    if v_calendar.baba_selection = p_selection then return jsonb_build_object('status','ok'); end if;
    v_now := greatest(clock_timestamp(), v_calendar.updated_at + interval '1 millisecond');
    v_before := v_calendar.baba_selection;
    if v_before is null then
      select jsonb_build_object(
        'rows', coalesce(jsonb_agg(jsonb_build_object('date', h.holiday_date, 'code', h.holiday_code,
          'nameKo', h.name_ko, 'nameVi', h.name_vi) order by h.holiday_date), '[]'::jsonb),
        'premiumDates', coalesce(jsonb_agg(h.holiday_date order by h.holiday_date)
          filter (where p.internal_pay_multiplier = 2), '[]'::jsonb)
      ) into v_before from public.store_holidays h
        left join public.store_holiday_operation_policies p on p.holiday_id=h.id where h.calendar_year=p_year;
    end if;
    update public.store_holiday_calendars set baba_selection=p_selection, updated_at=v_now, updated_by=p_actor_user_id
      where year=p_year;
    insert into public.store_holiday_schedule_revisions
      (calendar_year, revised_by, revised_at, previous_schedule, revised_schedule)
      values (p_year, p_actor_user_id, v_now, v_before, p_selection);
  end if;
  return jsonb_build_object('status','ok');
exception
  when invalid_datetime_format or datetime_field_overflow then return jsonb_build_object('status','invalid_dates');
end;
$$;

-- Only a separate official review with the statutory manifest can create
-- legal rows. A BABA choice outside that manifest never becomes statutory.
create function public.store_confirm_baba_holiday_calendar_v1(
  p_year integer, p_source_url text, p_source_published_at date, p_official_dates date[],
  p_expected_revision timestamptz, p_actor_user_id bigint, p_rows jsonb
) returns jsonb language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  v_calendar public.store_holiday_calendars%rowtype;
  v_result jsonb;
  v_has_official_draft boolean;
  v_holiday_id bigint;
begin
  if not exists (select 1 from public.users where id = p_actor_user_id
    and is_active and lower(role::text) in ('owner','master')) then
    return jsonb_build_object('status','forbidden');
  end if;
  select * into v_calendar from public.store_holiday_calendars where year=p_year and country_code='VN' for update;
  if not found or v_calendar.baba_selection is null or v_calendar.status <> 'draft' then
    return jsonb_build_object('status','not_found');
  end if;
  if v_calendar.updated_at is distinct from p_expected_revision then
    return jsonb_build_object('status','stale');
  end if;
  v_has_official_draft := exists (select 1 from public.store_holidays where calendar_year=p_year);
  if not v_has_official_draft and jsonb_typeof(p_rows) is distinct from 'array' then
    return jsonb_build_object('status','invalid_review');
  end if;
  if not v_has_official_draft and (jsonb_array_length(p_rows) <> cardinality(p_official_dates) or p_official_dates is null
    or (select array_agg((r->>'date')::date order by (r->>'date')::date) from jsonb_array_elements(p_rows) r)
      is distinct from (select array_agg(d order by d) from unnest(p_official_dates) d))
  then return jsonb_build_object('status','invalid_review'); end if;

  -- Roll back the statutory insert if the existing review function rejects
  -- the evidence. No intermediate official data is visible to readers.
  begin
    if not v_has_official_draft then
      insert into public.store_holidays
      (calendar_year, holiday_date, holiday_code, name_ko, name_vi, holiday_group, is_paid_holiday, is_employer_selected)
    select p_year, (r->>'date')::date, r->>'code', r->>'nameKo', r->>'nameVi', r->>'code', true,
      (r->>'employerSelected')::boolean from jsonb_array_elements(p_rows) r;
    end if;
    v_result := public.store_review_holiday_calendar_v1(
      p_year, p_source_url, p_source_published_at, p_official_dates, p_expected_revision, p_actor_user_id
    );
    if v_result->>'status' is distinct from 'confirmed' then
      if v_has_official_draft then return v_result; end if;
      raise exception 'Official holiday review refused' using errcode='P0002';
    end if;
    if not v_has_official_draft then
      update public.store_holiday_calendars
        set national_day_adjacent_date = (select (r->>'date')::date from jsonb_array_elements(p_rows) r
          where r->>'code'='NATIONAL_DAY' and (r->>'employerSelected')::boolean)
        where year=p_year;
    end if;
    for v_holiday_id in select id from public.store_holidays where calendar_year=p_year order by id loop
      perform pg_advisory_xact_lock(hashtext('store_holiday_operation_policy_v1:' || v_holiday_id::text));
    end loop;
    delete from public.store_holiday_operation_policies p using public.store_holidays h
      where p.holiday_id=h.id and h.calendar_year=p_year
        and not (v_calendar.baba_selection->'premiumDates' ? h.holiday_date::text);
    insert into public.store_holiday_operation_policies (holiday_id, internal_pay_multiplier, updated_by)
    select h.id, 2, p_actor_user_id from public.store_holidays h where h.calendar_year=p_year
      and v_calendar.baba_selection->'premiumDates' ? h.holiday_date::text
    on conflict (holiday_id) do nothing;
  exception when no_data_found then
    return coalesce(v_result, jsonb_build_object('status','invalid_review'));
  end;
  return v_result;
end;
$$;

revoke all on function public.store_save_baba_holiday_selection_v1(integer,jsonb,timestamptz,bigint,boolean)
  from public, anon, authenticated;
revoke all on function public.store_confirm_baba_holiday_calendar_v1(integer,text,date,date[],timestamptz,bigint,jsonb)
  from public, anon, authenticated;
grant execute on function public.store_save_baba_holiday_selection_v1(integer,jsonb,timestamptz,bigint,boolean) to service_role;
grant execute on function public.store_confirm_baba_holiday_calendar_v1(integer,text,date,date[],timestamptz,bigint,jsonb) to service_role;

commit;
