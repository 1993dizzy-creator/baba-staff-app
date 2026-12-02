-- BABA-NOTIFICATION-02A-FINAL-2: occurrence state without the per-key history scan.
--
-- Requires 20261201163831 and 20261201170428 (both unchanged; apply in file order). Replaces the
-- function notification_occurrence_state_v1 created by 20261201170428, which nothing calls after
-- this change.
--
-- Why v1 is replaced (execution plan, not a guess): v1 also returned, per key, the newest occurrence
-- (`... where type_code = $1 and dedupe_key = key order by id desc limit 1`). No index covers
-- (type_code, dedupe_key) for non-open rows, so the plan is a backward scan of notifications_pkey
-- that filters every row. A key with no history (the common case: every receipt the cron applies is
-- passed as a "cleared" key) reads the WHOLE notifications table, once per key, up to 200 keys per
-- run, growing with the history of every notification type. The app no longer needs that value:
-- an occurrence is created when no occurrence is OPEN (only a verified "no deduction needed"
-- resolves one, so a resolved occurrence means its hold ended and a new hold is a recurrence), and a
-- 2-minute clock margin no longer blocks a real recurrence. No new index is needed: the open lookup
-- uses the existing partial unique index notifications_open_event_unique.
--
-- enabledSinceDetection: the policy was enabled from the detection (minus the 2-minute margin for an
-- app/DB clock difference) up to NOW, according to the append-only policy audit (existing
-- notification_private.policy_enabled_throughout from 20261201170428). A hold that existed while the
-- policy was OFF at any point since its detection is never notified afterwards (no retroactive send).
-- Read-only; writes nothing.

-- p_items: [{"key": "<dedupe key>", "since": "<timestamptz>" | null}, ...] (<= 200)
-- p_exclude_keys: keys the caller already handles this run (<= 400); p_sweep_limit: 0..100
create function public.notification_occurrence_state_v2(
  p_type_code text, p_items jsonb, p_exclude_keys text[], p_sweep_limit integer
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_margin constant interval := interval '2 minutes';
  v_items jsonb; v_sweep jsonb;
begin
  if p_type_code is null or not exists (select 1 from notification_private.types where code = p_type_code)
    or p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 200
    or p_exclude_keys is null or cardinality(p_exclude_keys) > 400
    or p_sweep_limit is null or p_sweep_limit < 0 or p_sweep_limit > 100
    or exists (select 1 from unnest(p_exclude_keys) k where k is null or k !~ '^[A-Za-z0-9:_./-]{1,200}$')
    or exists (select 1 from jsonb_array_elements(p_items) e
      where jsonb_typeof(e) <> 'object' or jsonb_typeof(e -> 'key') is distinct from 'string'
        or (e ->> 'key') !~ '^[A-Za-z0-9:_./-]{1,200}$'
        or (e ? 'since' and jsonb_typeof(e -> 'since') not in ('string', 'null'))) then
    return jsonb_build_object('status', 'invalid_input');
  end if;

  begin
    select coalesce(jsonb_agg(jsonb_build_object(
      'key', i.key,
      'openId', o.id,
      'openFirstObservedAt', o.first_observed_at,
      'enabledSinceDetection', case when i.since is null then null
        else notification_private.policy_enabled_throughout(
          p_type_code, i.since - v_margin, greatest(now(), i.since + v_margin)) end
    ) order by i.ord), '[]'::jsonb)
    into v_items
    from (select e ->> 'key' as key, nullif(e ->> 'since', '')::timestamptz as since, ord
          from jsonb_array_elements(p_items) with ordinality as x(e, ord)) i
    -- partial unique index notifications_open_event_unique (type_code, dedupe_key) where open
    left join lateral (select n.id, n.first_observed_at from notification_private.notifications n
      where n.type_code = p_type_code and n.dedupe_key = i.key and n.status = 'open') o on true;
  exception when invalid_datetime_format or datetime_field_overflow then
    return jsonb_build_object('status', 'invalid_input');
  end;

  select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'key', s.dedupe_key, 'firstObservedAt', s.first_observed_at)), '[]'::jsonb)
  into v_sweep
  from (select n.id, n.dedupe_key, n.first_observed_at from notification_private.notifications n
        where n.type_code = p_type_code and n.status = 'open'
          and n.dedupe_key <> all(p_exclude_keys)
          and not exists (select 1 from jsonb_array_elements(p_items) e where e ->> 'key' = n.dedupe_key)
        order by random() limit p_sweep_limit) s;

  return jsonb_build_object('status', 'ok', 'items', v_items, 'sweep', v_sweep);
end $$;

revoke all on function public.notification_occurrence_state_v2(text, jsonb, text[], integer) from public, anon, authenticated;
grant execute on function public.notification_occurrence_state_v2(text, jsonb, text[], integer) to service_role;

drop function public.notification_occurrence_state_v1(text, jsonb, text[], integer);
