begin;

create function public.store_prepare_holiday_calendar_with_premiums_v1(
  p_year integer, p_rows jsonb, p_premium_dates date[], p_actor_user_id bigint
) returns jsonb
language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  v_result jsonb;
  v_inserted integer;
begin
  if not exists (select 1 from public.users where id = p_actor_user_id
    and is_active and lower(role::text) in ('owner', 'master')) then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_year is null or p_year not between 2027 and 2100 then
    return jsonb_build_object('status', 'invalid_year');
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then
    return jsonb_build_object('status', 'invalid_dates');
  end if;
  if p_premium_dates is null or cardinality(p_premium_dates) > jsonb_array_length(p_rows)
    or cardinality(p_premium_dates) <> (select count(distinct d) from unnest(p_premium_dates) d)
    or exists (
      select 1 from unnest(p_premium_dates) d
      where not exists (select 1 from jsonb_array_elements(p_rows) r where r->>'date' = to_char(d, 'YYYY-MM-DD'))
    )
  then
    return jsonb_build_object('status', 'invalid_premium_dates');
  end if;

  -- The existing generator validates the manifest and holds the year lock
  -- until this same transaction commits or rolls back.
  v_result := public.store_prepare_holiday_calendar_v2(p_year, p_rows, p_actor_user_id);
  if v_result->>'status' is distinct from 'ok' then
    return v_result;
  end if;
  insert into public.store_holiday_operation_policies (holiday_id, internal_pay_multiplier, updated_by)
    select id, 2, p_actor_user_id from public.store_holidays
    where calendar_year = p_year and holiday_date = any(p_premium_dates);
  get diagnostics v_inserted = row_count;
  if v_inserted <> cardinality(p_premium_dates) then
    raise exception 'Initial holiday premium selection did not match the generated dates';
  end if;
  return v_result;
end;
$$;

revoke all on function public.store_prepare_holiday_calendar_with_premiums_v1(integer, jsonb, date[], bigint)
  from public, anon, authenticated;
grant execute on function public.store_prepare_holiday_calendar_with_premiums_v1(integer, jsonb, date[], bigint)
  to service_role;

commit;
