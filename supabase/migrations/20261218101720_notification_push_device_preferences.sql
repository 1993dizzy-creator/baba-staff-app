begin;

-- Preferences are keyed by the signed browser identity, independent of subscription renewal.
create table notification_private.push_device_preferences (
  user_id bigint not null,
  device_hash text not null references notification_private.push_devices(device_hash),
  type_code text not null references notification_private.type_push_areas(type_code),
  enabled boolean not null,
  -- Retain the last transition even after re-enabling so old occurrences cannot acquire Push.
  blocked_through timestamptz not null,
  primary key (user_id, device_hash, type_code)
);
alter table notification_private.push_device_preferences enable row level security;
revoke all on notification_private.push_device_preferences from public, anon, authenticated, service_role;

create function public.notification_push_device_preferences_v1(
  p_actor_user_id bigint, p_session_iat bigint, p_session_expires_at timestamptz,
  p_device_hash text, p_device_generation bigint, p_device_nonce text, p_device_issued_ms bigint,
  p_device_generation_ms bigint, p_type_code text, p_enabled boolean
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  a record; v_check text; v_items jsonb; v_type jsonb;
begin
  select * into a from notification_private.actor(p_actor_user_id);
  if not found then return jsonb_build_object('status', 'forbidden'); end if;
  if p_session_iat is null or p_session_iat < 1
    or not notification_private.valid_session_expiry(p_session_expires_at)
    or p_device_generation_ms is null or p_device_generation_ms < 1
    or (p_type_code is null) <> (p_enabled is null) then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  v_check := notification_private.check_device(p_device_hash, p_device_generation, p_device_nonce,
    p_device_issued_ms, a.id, p_session_iat);
  if v_check <> 'ok' then return jsonb_build_object('status', 'superseded'); end if;
  perform notification_private.lock_session(a.id, p_session_iat);
  if notification_private.session_revoked(a.id, p_session_iat, p_device_generation_ms) then
    return jsonb_build_object('status', 'session_revoked');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'code', t.code, 'enabled', coalesce(d.enabled, true),
    'allowed', p.enabled and p.push_enabled and ga.push_enabled and sa.push_enabled
  ) order by t.code), '[]'::jsonb) into v_items
  from notification_private.type_push_areas ta
  join notification_private.types t on t.code = ta.type_code
  join notification_private.policies p on p.type_code = t.code
  join notification_private.push_scopes ga on ga.code = 'ALL'
  join notification_private.push_scopes sa on sa.code = ta.area_code
  left join notification_private.push_device_preferences d
    on d.user_id = a.id and d.device_hash = p_device_hash and d.type_code = t.code
  where t.code <> 'partner.supplier_registration_pending'
    and notification_private.can_push(t.access_roles, true, true, p.rules, a.id, a.role, a.part);

  if p_type_code is not null then
    select item into v_type from jsonb_array_elements(v_items) item where item->>'code' = p_type_code;
    if not found or (p_enabled and not (v_type->>'allowed')::boolean) then
      return jsonb_build_object('status', 'forbidden');
    end if;
    if (v_type->>'enabled')::boolean is distinct from p_enabled then
      insert into notification_private.push_device_preferences
        (user_id, device_hash, type_code, enabled, blocked_through)
      values (a.id, p_device_hash, p_type_code, p_enabled, clock_timestamp())
      on conflict (user_id, device_hash, type_code) do update
        set enabled = excluded.enabled, blocked_through = excluded.blocked_through;
      select jsonb_agg(case when item->>'code' = p_type_code
        then item || jsonb_build_object('enabled', p_enabled) else item end order by item->>'code')
      into v_items from jsonb_array_elements(v_items) item;
    end if;
  end if;
  return jsonb_build_object('status', 'ok', 'items', v_items);
end $$;

revoke all on function public.notification_push_device_preferences_v1(bigint, bigint, timestamptz, text, bigint, text, bigint, bigint, text, boolean)
  from public, anon, authenticated;
grant execute on function public.notification_push_device_preferences_v1(bigint, bigint, timestamptz, text, bigint, text, bigint, bigint, text, boolean)
  to service_role;

-- Match the existing two-minute clock uncertainty only for delayed fact types. Checking
-- first_observed_at as well keeps deliveries created before re-enable from being replayed.
create function notification_private.device_push_allowed(
  p_enabled boolean, p_blocked_through timestamptz, p_first_observed timestamptz,
  p_occurred timestamptz, p_requires_occurred boolean
) returns boolean language sql immutable set search_path = pg_catalog as $$
  select p_enabled is null or (p_enabled and p_first_observed > p_blocked_through
    and case when p_requires_occurred then p_occurred - interval '2 minutes' > p_blocked_through
      else coalesce(p_occurred, p_first_observed) > p_blocked_through end) is true
$$;
revoke all on function notification_private.device_push_allowed(boolean,timestamptz,timestamptz,timestamptz,boolean)
  from public, anon, authenticated, service_role;

-- Patch the installed definitions so later POS, leave, inventory, supplier and sales
-- guards, including POS badge filtering, remain in both existing RPC paths.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('notification_private.enqueue_push_deliveries()', $old$  cross join lateral notification_private.actor(r.user_id) a$old$,
      $new$  left join notification_private.push_device_preferences dp
    on dp.user_id = r.user_id and dp.device_hash = s.device_hash and dp.type_code = n.type_code
  cross join lateral notification_private.actor(r.user_id) a$new$),
    ('notification_private.enqueue_push_deliveries()', $old$and notification_private.push_scopes_steady_since(ta.area_code, n.occurred_at)$old$,
      $new$and notification_private.device_push_allowed(dp.enabled, dp.blocked_through, n.first_observed_at, n.occurred_at, ta.requires_occurred_at)
    and notification_private.push_scopes_steady_since(ta.area_code, n.occurred_at)$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)', $old$), false) scope_ok$old$,
      $new$), false) scope_ok,
      notification_private.device_push_allowed(dp.enabled, dp.blocked_through,
        n.first_observed_at, n.occurred_at, ta.requires_occurred_at) device_type_allowed$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)', $old$    where n.id = r.notification_id;$old$,
      $new$    left join notification_private.push_device_preferences dp
      on dp.user_id = r.user_id and dp.device_hash = s.device_hash and dp.type_code = n.type_code
    where n.id = r.notification_id;$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)', $old$when g.scope_ok is not true then 'push_scope_off'$old$,
      $new$when g.scope_ok is not true then 'push_scope_off'
      when g.device_type_allowed is not true then 'push_device_type_off'$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)', $old$'unreadCount', v_unread,$old$,
      $new$'unreadCount', v_unread, 'checkDevicePreference', true,$new$)
  ) changes(signature, anchor, replacement) loop
    definition := replace(pg_get_functiondef(to_regprocedure(change.signature)), chr(13), '');
    if definition is null or length(definition) - length(replace(definition, change.anchor, '')) <> length(change.anchor) then
      raise exception 'Unexpected notification baseline for % (anchor %)', change.signature, change.anchor;
    end if;
    execute replace(definition, change.anchor, change.replacement);
  end loop;
end
$patch$;

-- Close the claim-to-send window for upgraded senders, including claims waiting on a business check.
create function public.notification_push_device_preference_ready_v1(p_delivery_id bigint, p_claim_token uuid)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare v_type text;
begin
  select n.type_code into v_type
    from notification_private.push_deliveries d
    join notification_private.notifications n on n.id = d.notification_id and n.status = 'open'
    join notification_private.push_subscriptions s on s.id = d.subscription_id
    join notification_private.push_devices dv on dv.device_hash = s.device_hash
    join notification_private.type_push_areas ta on ta.type_code = n.type_code
    left join notification_private.push_device_preferences dp
      on dp.user_id = d.user_id and dp.device_hash = s.device_hash and dp.type_code = n.type_code
    where d.id = p_delivery_id and d.claim_token = p_claim_token and d.status = 'sending'
      and s.status = 'active' and s.user_id = d.user_id and s.expires_at > now()
      and dv.retired_at is null
      and (dv.generation <= s.device_generation or dv.user_id = s.user_id)
      and notification_private.device_push_allowed(dp.enabled, dp.blocked_through,
        n.first_observed_at, n.occurred_at, ta.requires_occurred_at);

  -- Reuse the original business gates in the same DB call and snapshot.
  case v_type
    when 'attendance.leave_request_pending' then return public.notification_leave_push_ready_v1(p_delivery_id, p_claim_token);
    when 'ledger.inventory_projection_failed' then return public.notification_inventory_projection_push_ready_v1(p_delivery_id, p_claim_token);
    when 'sales.payment_mismatch', 'sales.business_day_close_blocked' then
      return public.notification_sales_push_ready_v1(p_delivery_id, p_claim_token);
    else return jsonb_build_object('send', v_type is not null);
  end case;
end $$;
revoke all on function public.notification_push_device_preference_ready_v1(bigint, uuid) from public, anon, authenticated;
grant execute on function public.notification_push_device_preference_ready_v1(bigint, uuid) to service_role;

commit;
