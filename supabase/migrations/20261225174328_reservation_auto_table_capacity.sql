begin;
set local lock_timeout = '5s';

create or replace function reservation_private.try_automatic_plan(p_id bigint, p_names text[], p_bar boolean, p_pos_scope text) returns boolean
language plpgsql set search_path = pg_catalog as $$
declare
  v_res reservation_private.reservations;
  v_range tstzrange;
  v_plan record;
  v_table uuid;
  v_tables uuid[];
  v_size integer;
  v_bar boolean;
  v_now timestamptz := statement_timestamp();
  v_near boolean;
  v_available uuid[];
begin
  select * into strict v_res from reservation_private.reservations where id = p_id;
  v_size := v_res.party_size;
  v_bar := p_bar or (cardinality(p_names) = 0 and v_size = 1);

  -- Automatic plans use one general table or one BAR seat per guest.
  -- A group beyond capacity stays registered and unassigned for staff.
  if (v_bar and (v_size > 11 or (cardinality(p_names) > 0 and cardinality(p_names) <> v_size)))
    or (not v_bar and (v_size > 4 or cardinality(p_names) > 1)) then
    return false;
  end if;
  v_near := v_res.reserved_at <= v_now + interval '30 minutes';
  if v_near then
    v_available := reservation_private.pos_available_plan_tables(p_pos_scope,v_now,v_res.business_date);
    if v_available is null then return false; end if;
  end if;
  v_range := tstzrange(v_res.reserved_at, v_res.reserved_at + make_interval(mins => v_res.duration_minutes), '[)');

  for v_plan in
    select 0 as priority, p_names names where cardinality(p_names) > 0
    union all
    select seat, array(select 'BAR' || n from generate_series(seat, seat + v_size - 1) n)
      from generate_series(1, 12 - v_size) seat where cardinality(p_names) = 0 and v_bar
    union all
    select ord::integer, array[table_name]
      from unnest(array['1','2','4','5','6','7','8','11','12','13','14','15','16','17','18'])
      with ordinality t(table_name, ord) where cardinality(p_names) = 0 and not v_bar
    order by 1
  loop
    select array_agg(id order by id) into v_tables from reservation_private.table_catalog
      where display_name = any(v_plan.names) and display_name <> '3'
        and (display_name like 'BAR%') = v_bar;
    if cardinality(v_tables) is distinct from cardinality(v_plan.names)
       or (v_near and not (v_tables <@ v_available)) then continue; end if;
    begin
      foreach v_table in array v_tables loop
        perform reservation_private.lock_plan_table(v_table);
        if reservation_private.plan_conflicts(v_table, v_range, p_id) <> '[]'::jsonb then
          raise exception 'planned table unavailable' using errcode = '23P01';
        end if;
      end loop;
      insert into reservation_private.reservation_table_links(reservation_id, table_id, planned_range, automatic_assignment)
        select p_id, t, v_range, true from unnest(v_tables) t;
      update reservation_private.reservations
        set status = 'confirmed', confirmed_at = clock_timestamp(), version = version + 1 where id = p_id;
      perform reservation_private.log_event(p_id, v_res.source_inbox_id, 'reservation_auto_assigned', 'pending', 'confirmed',
        jsonb_build_object('tableIds', v_tables, 'systemActor', 'reservation_auto'), null);
      return true;
    exception when exclusion_violation or serialization_failure or deadlock_detected then
      -- Roll back all candidate seats and their locks before trying the next plan.
      null;
    end;
  end loop;
  return false;
end $$;

commit;
