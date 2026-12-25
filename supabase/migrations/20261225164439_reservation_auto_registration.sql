begin;
set local lock_timeout = '5s';

alter table reservation_private.reservations
  add column registration_mode text not null default 'manual'
    check (registration_mode in ('manual','automatic')),
  alter column created_by drop not null,
  add constraint reservations_registration_actor check ((created_by is null) = (registration_mode = 'automatic')),
  drop constraint reservations_update_actor,
  add constraint reservations_update_actor check (
    updated_by is not null or status in ('arrived','completed') or registration_mode = 'automatic'),
  drop constraint reservations_confirmation_shape,
  add constraint reservations_confirmation_shape check (
    (confirmed_by is null) = (confirmed_at is null)
    or (registration_mode = 'automatic' and confirmed_by is null and confirmed_at is not null)
  );

alter table reservation_private.reservation_table_links
  add column automatic_assignment boolean not null default false,
  alter column linked_by drop not null,
  add constraint reservation_table_links_assignment_actor check ((linked_by is null) = automatic_assignment);

alter table reservation_private.reservation_events drop constraint reservation_events_type_check,
  add constraint reservation_events_type_check check (event_type in (
    'inbox_received', 'inbox_quarantined', 'inbox_duplicate', 'inbox_reprocessed', 'inbox_dismissed',
    'inbox_linked', 'reservation_created', 'reservation_updated', 'status_changed', 'table_linked',
    'table_released', 'contact_viewed', 'pii_purged', 'pos_linked', 'pos_unlinked',
    'reservation_auto_created', 'reservation_auto_assigned', 'reservation_auto_unassigned',
    'reservation_auto_failed', 'tables_replaced'));

-- Preserve the catalog entry and the existing link history for the office.
create function reservation_private.reject_office_assignment() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'UPDATE' and new.table_id = old.table_id and new.reservation_id = old.reservation_id then
    return new;
  end if;
  if exists (select 1 from reservation_private.table_catalog where id = new.table_id and display_name = '3') then
    raise exception 'office is not a reservation table' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger reservation_reject_office_assignment
before insert or update of table_id, reservation_id on reservation_private.reservation_table_links
for each row execute function reservation_private.reject_office_assignment();

create function reservation_private.try_automatic_plan(p_id bigint, p_names text[], p_bar boolean) returns boolean
language plpgsql set search_path = pg_catalog as $$
declare
  v_res reservation_private.reservations;
  v_range tstzrange;
  v_plan record;
  v_table uuid;
  v_tables uuid[];
  v_size integer;
begin
  select * into strict v_res from reservation_private.reservations where id = p_id;
  v_size := v_res.party_size;
  v_range := tstzrange(v_res.reserved_at, v_res.reserved_at + make_interval(mins => v_res.duration_minutes), '[)');
  if p_bar and (v_size > 11 or (cardinality(p_names) > 0 and cardinality(p_names) <> v_size))
    or (not p_bar and cardinality(p_names) > 1) then return false; end if;

  for v_plan in
    select 0 as priority, p_names names where cardinality(p_names) > 0
    union all
    select seat, array(select 'BAR' || n from generate_series(seat, seat + v_size - 1) n)
      from generate_series(1, 12 - v_size) seat where cardinality(p_names) = 0 and p_bar
    union all
    select ord::integer, array[table_name]
      from unnest(array['1','2','4','5','6','7','8','11','12','13','14','15','16','17','18'])
      with ordinality t(table_name, ord) where cardinality(p_names) = 0 and not p_bar
    order by 1
  loop
    select array_agg(id order by id) into v_tables from reservation_private.table_catalog
      where display_name = any(v_plan.names) and display_name <> '3'
        and (display_name like 'BAR%') = p_bar;
    if cardinality(v_tables) is distinct from cardinality(v_plan.names) then continue; end if;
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

-- Shared registration core: the manual wrapper still enforces the existing role contract.
create function reservation_private.create_reservation(p_actor_user_id bigint, p_input jsonb, p_system boolean) returns jsonb
language plpgsql set search_path = pg_catalog as $$
declare
  v_reserved_at timestamptz := reservation_private.parse_instant(p_input->>'reservedAt');
  v_inbox_id bigint;
  v_inbox reservation_private.inbox;
  v_request_key uuid;
  v_existing bigint;
  v_id bigint;
begin
  if not p_system and not reservation_private.can(reservation_private.actor_role(p_actor_user_id), 'manage') then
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

  if p_system and (v_inbox_id is null or p_actor_user_id is not null) then
    return jsonb_build_object('status', 'forbidden');
  end if;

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

  -- Serialize identities shared by manual and automatic entry. Only automation declines a suspected duplicate.
  perform pg_advisory_xact_lock(hashtextextended('reservation:visit:' || extract(epoch from v_reserved_at)::text
    || ':' || lower(btrim(p_input->>'customerName')), 0));
  if p_system and exists (select 1 from reservation_private.reservations where reserved_at = v_reserved_at
      and business_date = reservation_private.business_date(v_reserved_at)
      and lower(btrim(customer_name)) = lower(btrim(p_input->>'customerName'))) then
    return jsonb_build_object('status', 'source_conflict');
  end if;

  begin
    insert into reservation_private.reservations (
      source_inbox_id, create_request_key, customer_name, customer_contact, party_size, reserved_at,
      business_date, duration_minutes, note, created_by, updated_by, registration_mode
    ) values (
      v_inbox_id, v_request_key, btrim(p_input->>'customerName'),
      nullif(btrim(p_input->>'customerContact'), ''), (p_input->>'partySize')::integer, v_reserved_at,
      reservation_private.business_date(v_reserved_at),
      coalesce((p_input->>'durationMinutes')::integer, 150), nullif(btrim(p_input->>'note'), ''),
      p_actor_user_id, p_actor_user_id, case when p_system then 'automatic' else 'manual' end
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

  perform reservation_private.log_event(v_id, v_inbox_id, case when p_system then 'reservation_auto_created' else 'reservation_created' end, null, 'pending',
    (select jsonb_build_object('partySize', r.party_size, 'reservedAt', r.reserved_at, 'businessDate', r.business_date,
       'durationMinutes', r.duration_minutes, 'hasContact', r.customer_contact is not null,
       'sourceInboxId', r.source_inbox_id, 'systemActor', case when p_system then 'reservation_auto' end) from reservation_private.reservations r where r.id = v_id),
    p_actor_user_id);
  return jsonb_build_object('status', 'ok', 'duplicateRequest', false,
    'reservation', reservation_private.reservation_json(v_id, true));
end $$;

create or replace function public.reservation_create_v1(p_actor_user_id bigint, p_input jsonb) returns jsonb
language sql security definer set search_path = pg_catalog as $$
  select reservation_private.create_reservation(p_actor_user_id, p_input, false)
$$;

create function public.reservation_zalo_ingest_auto_v1(p_entry jsonb, p_candidate jsonb, p_auto_from timestamptz)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  v_saved jsonb;
  v_inbox reservation_private.inbox;
  v_result jsonb;
  v_id bigint;
  v_names text[];
  v_bar boolean;
begin
  v_saved := public.reservation_inbox_ingest_v1(p_entry);
  if v_saved->>'status' is distinct from 'stored' or p_entry->>'status' is distinct from 'received'
    or p_auto_from is null or not isfinite(p_auto_from)
    or jsonb_typeof(p_candidate) is distinct from 'object' then return v_saved; end if;
  select * into strict v_inbox from reservation_private.inbox where id = (v_saved->>'inboxId')::bigint;
  if v_inbox.message_at is null or v_inbox.message_at < p_auto_from or v_inbox.received_at < p_auto_from
    or v_inbox.message_at > clock_timestamp() then return v_saved; end if;

  begin
    if jsonb_typeof(p_candidate->'tableNames') is distinct from 'array'
      or jsonb_array_length(p_candidate->'tableNames') > 11
      or jsonb_typeof(p_candidate->'bar') is distinct from 'boolean'
      or reservation_private.parse_instant(p_candidate->>'reservedAt') <= clock_timestamp() then return v_saved; end if;
    v_names := array(select jsonb_array_elements_text(p_candidate->'tableNames'));
    v_bar := (p_candidate->>'bar')::boolean;
    -- The candidate supplies visit fields only. Source, identity and duration come from the trusted ingestion path.
    v_result := reservation_private.create_reservation(null, jsonb_build_object(
      'sourceInboxId', v_inbox.id, 'customerName', p_candidate->'customerName',
      'partySize', p_candidate->'partySize', 'reservedAt', p_candidate->'reservedAt'), true);
    if v_result->>'status' is distinct from 'ok' then return v_saved; end if;
    v_id := (v_result->'reservation'->>'id')::bigint;
    if not reservation_private.try_automatic_plan(v_id, v_names, v_bar) then
      perform reservation_private.log_event(v_id, v_inbox.id, 'reservation_auto_unassigned', 'pending', 'pending',
        jsonb_build_object('systemActor', 'reservation_auto'), null);
    end if;
  exception when others then
    -- Inbox delivery stays available for staff when automation fails. No partial reservation survives.
    perform reservation_private.log_event(null, v_inbox.id, 'reservation_auto_failed', null, null,
      jsonb_build_object('systemActor', 'reservation_auto', 'errorCode', sqlstate), null);
  end;
  return v_saved;
end $$;

create or replace function reservation_private.staff_reservation_json(p_id bigint) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select jsonb_build_object('id', r.id, 'status', r.status, 'partySize', r.party_size,
    'reservedAt', r.reserved_at, 'businessDate', r.business_date,
    'durationMinutes', r.duration_minutes, 'version', r.version,
    'registrationMode', r.registration_mode, 'confirmedBy', r.confirmed_by, 'confirmedAt', r.confirmed_at,
    'piiPurged', r.pii_purged_at is not null,
    'tables', coalesce((select jsonb_agg(jsonb_build_object('linkId', l.id, 'tableId', l.table_id, 'automatic', l.automatic_assignment)
      order by l.table_id) from reservation_private.reservation_table_links l
      where l.reservation_id = r.id and l.released_at is null), '[]'::jsonb))
  from reservation_private.reservations r where r.id = p_id
$$;

create or replace function reservation_private.reservation_json(p_id bigint, p_reveal_contact boolean) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select jsonb_build_object(
    'id', r.id, 'status', r.status, 'customerName', r.customer_name,
    'customerContact', case when p_reveal_contact then r.customer_contact
                            else reservation_private.mask_contact(r.customer_contact) end,
    'contactMasked', (not p_reveal_contact) and r.customer_contact is not null,
    'partySize', r.party_size, 'reservedAt', r.reserved_at, 'businessDate', r.business_date,
    'durationMinutes', r.duration_minutes, 'note', r.note, 'cancelReason', r.cancel_reason,
    'sourceInboxId', r.source_inbox_id, 'version', r.version,
    'registrationMode', r.registration_mode, 'confirmedBy', r.confirmed_by, 'confirmedAt', r.confirmed_at,
    'createdAt', r.created_at, 'updatedAt', r.updated_at, 'piiPurged', r.pii_purged_at is not null,
    'tables', coalesce((select jsonb_agg(jsonb_build_object('linkId', l.id, 'tableId', l.table_id, 'automatic', l.automatic_assignment) order by l.table_id)
      from reservation_private.reservation_table_links l where l.reservation_id = r.id and l.released_at is null), '[]'::jsonb))
  from reservation_private.reservations r where r.id = p_id
$$;

revoke all on function reservation_private.reject_office_assignment(),
  reservation_private.try_automatic_plan(bigint,text[],boolean),
  reservation_private.create_reservation(bigint,jsonb,boolean)
from public, anon, authenticated, service_role;
revoke all on function public.reservation_zalo_ingest_auto_v1(jsonb,jsonb,timestamptz) from public, anon, authenticated;
grant execute on function public.reservation_zalo_ingest_auto_v1(jsonb,jsonb,timestamptz) to service_role;

commit;
