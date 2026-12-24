begin;
set local lock_timeout = '5s';

alter table reservation_private.reservations alter column duration_minutes set default 150;

create or replace function public.reservation_create_v1(p_actor_user_id bigint, p_input jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_reserved_at timestamptz := reservation_private.parse_instant(p_input->>'reservedAt');
  v_inbox_id bigint;
  v_inbox reservation_private.inbox;
  v_request_key uuid;
  v_existing bigint;
  v_id bigint;
begin
  if not reservation_private.can(reservation_private.actor_role(p_actor_user_id), 'manage') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if jsonb_typeof(p_input) is distinct from 'object' or v_reserved_at is null
     or jsonb_typeof(p_input->'partySize') is distinct from 'number'
     or jsonb_typeof(p_input->'customerName') is distinct from 'string' then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  begin
    v_inbox_id := nullif(p_input->>'sourceInboxId', '')::bigint;
    v_request_key := nullif(p_input->>'requestKey', '')::uuid;
  exception when others then
    return jsonb_build_object('status', 'invalid_input');
  end;

  if v_request_key is not null then
    select id into v_existing from reservation_private.reservations where create_request_key = v_request_key;
    if v_existing is not null then
      return jsonb_build_object('status', 'ok', 'duplicateRequest', true,
        'reservation', reservation_private.reservation_json(v_existing, true));
    end if;
  end if;

  if v_inbox_id is not null then
    select * into v_inbox from reservation_private.inbox where id = v_inbox_id for update;
    if not found then return jsonb_build_object('status', 'invalid_source'); end if;
    select id into v_existing from reservation_private.reservations where source_inbox_id = v_inbox_id;
    if v_existing is not null then
      return jsonb_build_object('status', 'source_conflict', 'reservationId', v_existing);
    end if;
    if v_inbox.pii_purged_at is not null or v_inbox.status <> 'received' then
      return jsonb_build_object('status', 'invalid_source', 'inboxStatus', v_inbox.status);
    end if;
  end if;

  begin
    insert into reservation_private.reservations (
      source_inbox_id, create_request_key, customer_name, customer_contact, party_size, reserved_at,
      business_date, duration_minutes, note, created_by, updated_by
    ) values (
      v_inbox_id, v_request_key, btrim(p_input->>'customerName'),
      nullif(btrim(p_input->>'customerContact'), ''), (p_input->>'partySize')::integer, v_reserved_at,
      reservation_private.business_date(v_reserved_at),
      coalesce((p_input->>'durationMinutes')::integer, 150), nullif(btrim(p_input->>'note'), ''),
      p_actor_user_id, p_actor_user_id
    ) returning id into v_id;
  exception
    when unique_violation then
      -- Concurrent submit with the same request key.
      select id into v_existing from reservation_private.reservations where create_request_key = v_request_key;
      if v_existing is null then raise; end if;
      return jsonb_build_object('status', 'ok', 'duplicateRequest', true,
        'reservation', reservation_private.reservation_json(v_existing, true));
    when not_null_violation or check_violation or invalid_text_representation or numeric_value_out_of_range then
      return jsonb_build_object('status', 'invalid_input');
  end;

  if v_inbox_id is not null and v_inbox.status = 'received' then
    update reservation_private.inbox set status = 'linked', reviewed_by = p_actor_user_id, reviewed_at = now()
    where id = v_inbox_id;
    perform reservation_private.log_event(null, v_inbox_id, 'inbox_linked', 'received', 'linked',
      jsonb_build_object('reservationId', v_id), p_actor_user_id);
  end if;

  perform reservation_private.log_event(v_id, v_inbox_id, 'reservation_created', null, 'pending',
    (select jsonb_build_object('partySize', r.party_size, 'reservedAt', r.reserved_at, 'businessDate', r.business_date,
       'durationMinutes', r.duration_minutes, 'hasContact', r.customer_contact is not null,
       'sourceInboxId', r.source_inbox_id) from reservation_private.reservations r where r.id = v_id),
    p_actor_user_id);
  return jsonb_build_object('status', 'ok', 'duplicateRequest', false,
    'reservation', reservation_private.reservation_json(v_id, true));
end $$;

-- Keep exclusion for ordinary assignments. An exception carries the exact overlap
-- reviewed by the employee; the trigger checks every active link including exceptions.
alter table reservation_private.reservation_table_links add column overlap_review jsonb;
alter table reservation_private.reservation_table_links
  drop constraint reservation_table_links_no_overlap,
  add constraint reservation_table_links_no_overlap exclude using gist
    (table_id with =, planned_range with &&) where (released_at is null and overlap_review is null),
  add constraint reservation_table_links_review_shape check (
    overlap_review is null or (jsonb_typeof(overlap_review) = 'array'
      and jsonb_array_length(overlap_review) between 1 and 20));
create index reservation_table_links_active_ranges on reservation_private.reservation_table_links
  using gist (table_id, planned_range) where released_at is null;

create function reservation_private.lock_plan_table(p_table uuid) returns void
language plpgsql set search_path = pg_catalog as $$
begin
  -- Serialize the predicate reads below. Retry on contention instead of waiting
  -- while holding a reservation row or an earlier table in a multi-table edit.
  if current_setting('transaction_isolation') <> 'read committed'
    or not pg_try_advisory_xact_lock(hashtextextended('reservation:table:' || p_table::text, 0)) then
    raise exception 'reservation table plan changed' using errcode = '40001';
  end if;
end $$;

create function reservation_private.plan_conflicts(p_table uuid, p_range tstzrange, p_reservation bigint)
returns jsonb language sql stable set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(to_jsonb(c) order by c."linkId"), '[]'::jsonb)
  from (
    select l.id "linkId", r.id "reservationId", r.status, lower(l.planned_range) "from",
      upper(l.planned_range) "to", r.version
    from reservation_private.reservation_table_links l
    join reservation_private.reservations r on r.id = l.reservation_id
    where l.table_id = p_table and l.released_at is null
      and l.planned_range && p_range and l.reservation_id <> p_reservation
    order by l.id limit 21
  ) c
$$;

create function reservation_private.guard_plan_link() returns trigger
language plpgsql set search_path = pg_catalog as $$
declare v_conflicts jsonb;
begin
  if tg_op = 'UPDATE' then
    if (new.table_id, new.reservation_id, new.planned_range, new.released_at, new.overlap_review)
      is not distinct from (old.table_id, old.reservation_id, old.planned_range, old.released_at, old.overlap_review) then
      return new;
    end if;
    if old.released_at is null then perform reservation_private.lock_plan_table(old.table_id); end if;
    -- A confirmation for an earlier range cannot approve a time edit or reopening.
    if new.released_at is null then new.overlap_review := null; end if;
  end if;
  if new.released_at is not null then return new; end if;
  perform reservation_private.lock_plan_table(new.table_id);
  v_conflicts := reservation_private.plan_conflicts(new.table_id, new.planned_range, new.reservation_id);
  if nullif(v_conflicts, '[]'::jsonb) is distinct from new.overlap_review then
    raise exception 'reservation table overlap requires review' using errcode = '23P01';
  end if;
  return new;
end $$;

create trigger reservation_guard_plan_link before insert or update on reservation_private.reservation_table_links
for each row execute function reservation_private.guard_plan_link();

create function reservation_private.lock_existing_plan() returns trigger
language plpgsql set search_path = pg_catalog as $$
declare v_table uuid;
begin
  if (new.reserved_at, new.duration_minutes, new.status) is not distinct from
     (old.reserved_at, old.duration_minutes, old.status) then return new; end if;
  for v_table in select table_id from reservation_private.reservation_table_links
                 where reservation_id = old.id and released_at is null order by table_id loop
    perform reservation_private.lock_plan_table(v_table);
  end loop;
  return new;
end $$;

create trigger reservation_lock_existing_plan before update of reserved_at, duration_minutes, status
on reservation_private.reservations for each row execute function reservation_private.lock_existing_plan();

create function reservation_private.link_table(
  p_actor bigint, p_id bigint, p_version integer, p_table uuid, p_review_token text
) returns jsonb language plpgsql set search_path = pg_catalog as $$
declare
  v_res reservation_private.reservations;
  v_range tstzrange;
  v_link bigint;
  v_conflicts jsonb;
  v_token text;
begin
  if not reservation_private.can(reservation_private.actor_role(p_actor), 'manage') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_table is null or not exists (select 1 from reservation_private.table_catalog where id = p_table)
    or p_version is null or p_version < 1 or p_version >= 2147483647
    or (p_review_token is not null and p_review_token !~ '^[a-f0-9]{64}$') then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  select * into v_res from reservation_private.reservations where id = p_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_res.version is distinct from p_version then
    return jsonb_build_object('status', 'version_conflict', 'currentVersion', v_res.version);
  end if;
  if v_res.status not in ('pending', 'confirmed', 'arrived') or v_res.pii_purged_at is not null then
    return jsonb_build_object('status', 'invalid_transition', 'current', v_res.status);
  end if;
  perform reservation_private.lock_plan_table(p_table);
  if exists (select 1 from reservation_private.reservation_table_links
    where reservation_id = p_id and table_id = p_table and released_at is null) then
    return jsonb_build_object('status', 'ok', 'unchanged', true,
      'reservation', reservation_private.reservation_json(p_id, true));
  end if;
  v_range := tstzrange(v_res.reserved_at, v_res.reserved_at + make_interval(mins => v_res.duration_minutes), '[)');
  v_conflicts := reservation_private.plan_conflicts(p_table, v_range, p_id);
  if jsonb_array_length(v_conflicts) between 1 and 20 then
    v_token := encode(sha256(convert_to(jsonb_build_array(p_id, p_version, p_table, v_range, v_conflicts)::text, 'UTF8')), 'hex');
  end if;
  if (v_conflicts <> '[]'::jsonb and v_token is null) or p_review_token is distinct from v_token then
    return jsonb_build_object('status', 'table_conflict', 'conflictReservationId', v_conflicts->0->'reservationId',
      'conflicts', case when v_token is not null then v_conflicts else '[]'::jsonb end, 'reviewToken', v_token);
  end if;
  insert into reservation_private.reservation_table_links (reservation_id, table_id, planned_range, linked_by, overlap_review)
  values (p_id, p_table, v_range, p_actor, nullif(v_conflicts, '[]'::jsonb)) returning id into v_link;
  update reservation_private.reservations set version = version + 1, updated_by = p_actor where id = p_id;
  perform reservation_private.log_event(p_id, null, 'table_linked', v_res.status, v_res.status,
    jsonb_strip_nulls(jsonb_build_object('linkId', v_link, 'tableId', p_table, 'plannedFrom', lower(v_range),
      'plannedTo', upper(v_range), 'overlapReview', nullif(v_conflicts, '[]'::jsonb))), p_actor);
  return jsonb_build_object('status', 'ok', 'unchanged', false,
    'reservation', reservation_private.reservation_json(p_id, true));
end $$;

create or replace function public.reservation_link_table_v1(
  p_actor_user_id bigint, p_reservation_id bigint, p_expected_version integer, p_table_id uuid
) returns jsonb language sql security definer set search_path = pg_catalog, public as $$
  select reservation_private.link_table(p_actor_user_id, p_reservation_id, p_expected_version, p_table_id, null)
$$;

create function public.reservation_link_table_review_v1(
  p_actor_user_id bigint, p_reservation_id bigint, p_expected_version integer, p_table_id uuid, p_review_token text
) returns jsonb language sql security definer set search_path = pg_catalog, public as $$
  select case when p_review_token is null then jsonb_build_object('status','invalid_input')
    else reservation_private.link_table(p_actor_user_id, p_reservation_id, p_expected_version, p_table_id, p_review_token) end
$$;

revoke all on function reservation_private.lock_plan_table(uuid),
  reservation_private.plan_conflicts(uuid, tstzrange, bigint), reservation_private.guard_plan_link(),
  reservation_private.lock_existing_plan(), reservation_private.link_table(bigint, bigint, integer, uuid, text)
  from public, anon, authenticated, service_role;
revoke all on function public.reservation_link_table_review_v1(bigint, bigint, integer, uuid, text)
  from public, anon, authenticated;
grant execute on function public.reservation_link_table_review_v1(bigint, bigint, integer, uuid, text) to service_role;
commit;
