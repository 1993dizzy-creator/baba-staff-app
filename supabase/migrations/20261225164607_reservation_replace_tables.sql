begin;
set local lock_timeout = '5s';

create function public.reservation_replace_tables_v1(
  p_actor_user_id bigint, p_reservation_id bigint, p_expected_version integer, p_table_ids uuid[]
) returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  v_res reservation_private.reservations;
  v_before uuid[];
  v_after uuid[];
  v_pos boolean;
  v_bar_count integer;
  v_table uuid;
  v_range tstzrange;
begin
  if not reservation_private.can(reservation_private.actor_role(p_actor_user_id), 'manage') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_expected_version is null or p_expected_version < 1 or p_expected_version >= 2147483647
    or coalesce(cardinality(p_table_ids),0) not between 1 and 26 then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  select array_agg(id order by id), count(*) filter (where display_name like 'BAR%')
    into v_after, v_bar_count
    from reservation_private.table_catalog where id = any(p_table_ids) and display_name <> '3';
  if cardinality(v_after) is distinct from cardinality(p_table_ids) then
    return jsonb_build_object('status', 'invalid_input');
  end if;

  select * into v_res from reservation_private.reservations where id = p_reservation_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_res.version is distinct from p_expected_version then
    return jsonb_build_object('status', 'version_conflict', 'currentVersion', v_res.version);
  end if;
  if v_res.status not in ('pending','confirmed','arrived') or v_res.pii_purged_at is not null then
    return jsonb_build_object('status', 'invalid_transition');
  end if;
  select exists(select 1 from reservation_private.pos_links where reservation_id = v_res.id and removed_at is null) into v_pos;
  if v_pos then return jsonb_build_object('status', 'pos_order_conflict'); end if;

  select coalesce(array_agg(table_id order by table_id),'{}') into v_before
    from reservation_private.reservation_table_links where reservation_id = v_res.id and released_at is null;
  if v_before = v_after then
    return jsonb_build_object('status','ok','reservation',reservation_private.reservation_json(v_res.id,true));
  end if;
  if v_bar_count > 0 and (v_bar_count <> cardinality(v_after) or v_bar_count <> v_res.party_size) then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  v_range := tstzrange(v_res.reserved_at,v_res.reserved_at + make_interval(mins => v_res.duration_minutes),'[)');
  for v_table in select distinct t from unnest(v_before || v_after) t order by t loop
    perform reservation_private.lock_plan_table(v_table);
    if v_table = any(v_after) and not (v_table = any(v_before))
      and reservation_private.plan_conflicts(v_table,v_range,v_res.id) <> '[]'::jsonb then
      return jsonb_build_object('status','table_conflict');
    end if;
  end loop;

  update reservation_private.reservation_table_links
    set released_at = clock_timestamp(), released_by = p_actor_user_id, release_reason = 'table_replaced'
    where reservation_id = v_res.id and released_at is null and not (table_id = any(v_after));
  insert into reservation_private.reservation_table_links(reservation_id,table_id,planned_range,linked_by)
    select v_res.id,t,v_range,p_actor_user_id from unnest(v_after) t where not (t = any(v_before));
  update reservation_private.reservations set version = version + 1, updated_by = p_actor_user_id where id = v_res.id;
  perform reservation_private.log_event(v_res.id, null, 'tables_replaced', v_res.status, v_res.status,
    jsonb_build_object('previousTableIds',v_before,'tableIds',v_after), p_actor_user_id);
  return jsonb_build_object('status','ok','reservation',reservation_private.reservation_json(v_res.id,true));
end $$;

create or replace function public.reservation_release_table_v1(
  p_actor_user_id bigint, p_reservation_id bigint, p_expected_version integer, p_link_id bigint, p_reason text
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_res reservation_private.reservations;
  v_link reservation_private.reservation_table_links;
begin
  if not reservation_private.can(reservation_private.actor_role(p_actor_user_id), 'manage') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if char_length(p_reason) > 200 then return jsonb_build_object('status', 'invalid_input'); end if;
  if p_expected_version is null or p_expected_version < 1 or p_expected_version >= 2147483647 then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  select * into v_res from reservation_private.reservations where id = p_reservation_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_res.version is distinct from p_expected_version then
    return jsonb_build_object('status', 'version_conflict', 'currentVersion', v_res.version);
  end if;
  select * into v_link from reservation_private.reservation_table_links
  where id = p_link_id and reservation_id = p_reservation_id for update;
  if not found or v_link.released_at is not null then return jsonb_build_object('status', 'not_found'); end if;

  if v_res.party_size > 1 and exists (
    select 1 from reservation_private.table_catalog where id = v_link.table_id and display_name like 'BAR%'
  ) and (select count(*) from reservation_private.reservation_table_links
    where reservation_id = v_res.id and released_at is null) > 1 then
    return jsonb_build_object('status', 'invalid_transition');
  end if;

  update reservation_private.reservation_table_links set
    released_at = now(), released_by = p_actor_user_id, release_reason = coalesce(nullif(btrim(p_reason), ''), 'manual')
  where id = p_link_id;
  update reservation_private.reservations set version = version + 1, updated_by = p_actor_user_id
  where id = p_reservation_id;
  perform reservation_private.log_event(p_reservation_id, null, 'table_released', v_res.status, v_res.status,
    jsonb_build_object('linkId', p_link_id, 'tableId', v_link.table_id,
      'hasReason', nullif(btrim(p_reason), '') is not null), p_actor_user_id);
  return jsonb_build_object('status', 'ok', 'reservation', reservation_private.reservation_json(p_reservation_id, true));
end $$;

revoke all on function public.reservation_replace_tables_v1(bigint,bigint,integer,uuid[]) from public, anon, authenticated;
grant execute on function public.reservation_replace_tables_v1(bigint,bigint,integer,uuid[]) to service_role;
commit;
