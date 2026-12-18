begin;

-- Change only the year guards. Replacing the existing definitions preserves
-- ownership, execution grants, signatures, and the original validation logic.
do $migration$
declare
  v_rpc regprocedure;
  v_definition text;
  v_old_guard constant text := 'p_year not between 2020 and 2100';
  v_hold constant text := 'if p_year = 2027 then return jsonb_build_object(''status'', ''generation_held''); end if;';
begin
  foreach v_rpc in array array[
    'public.store_prepare_holiday_calendar_v1(integer,date,date[],date,text,date,bigint)'::regprocedure,
    'public.store_set_holiday_tet_option_v1(integer,text,date[],bigint)'::regprocedure
  ] loop
    v_definition := pg_get_functiondef(v_rpc);
    if length(v_definition) - length(replace(v_definition, v_old_guard, '')) <> length(v_old_guard) then
      raise exception 'Unexpected legacy holiday RPC year guard: %', v_rpc;
    end if;
    execute replace(v_definition, v_old_guard, 'p_year not between 2020 and 2026');
  end loop;

  v_rpc := 'public.store_prepare_holiday_calendar_v2(integer,jsonb,bigint)'::regprocedure;
  v_definition := pg_get_functiondef(v_rpc);
  if length(v_definition) - length(replace(v_definition, v_hold, '')) <> length(v_hold) then
    raise exception 'Unexpected holiday generation hold in %', v_rpc;
  end if;
  execute replace(v_definition, v_hold, '');
end
$migration$;

drop trigger store_enforce_holiday_generation_hold on public.store_holiday_calendars;
drop function public.store_enforce_holiday_generation_hold();

commit;
