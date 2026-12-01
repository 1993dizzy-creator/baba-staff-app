-- BABA-NOTIFICATION-02A: read-only lookup of the OPEN occurrence per (type, dedupe_key).
--
-- A business writer that later confirms a source fact (e.g. a POS receipt was finally deducted)
-- needs the id of the occurrence to pass to notification_resolve_v1, whose id contract is kept
-- unchanged. This function only reads: no notification, recipient, delivery or read state is
-- written. One call covers a batch of keys (<= 200) and uses the existing partial unique index
-- notifications_open_event_unique (type_code, dedupe_key) where status = 'open'.
--
-- firstObservedAt lets the caller skip an occurrence that started after its own confirmation, so a
-- delayed resolution can never close a recurrence (notification_resolve_v1 additionally returns
-- already_resolved for an occurrence that was closed in between).
--
-- service_role only (server-internal, like notification_upsert_v1 / notification_resolve_v1).
-- Until this migration is applied the app treats the function as missing and creates/resolves
-- nothing for the new writer; every other notification path is unchanged.

create function public.notification_open_occurrences_v1(p_type_code text, p_dedupe_keys text[])
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
begin
  if p_type_code is null or p_dedupe_keys is null or cardinality(p_dedupe_keys) > 200
    or exists (select 1 from unnest(p_dedupe_keys) k where k is null or k !~ '^[A-Za-z0-9:_./-]{1,200}$') then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  return jsonb_build_object('status', 'ok', 'items', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', n.id, 'dedupeKey', n.dedupe_key, 'firstObservedAt', n.first_observed_at) order by n.id)
    from notification_private.notifications n
    where n.type_code = p_type_code and n.status = 'open' and n.dedupe_key = any(p_dedupe_keys)
  ), '[]'::jsonb));
end $$;

revoke all on function public.notification_open_occurrences_v1(text, text[]) from public, anon, authenticated;
grant execute on function public.notification_open_occurrences_v1(text, text[]) to service_role;
