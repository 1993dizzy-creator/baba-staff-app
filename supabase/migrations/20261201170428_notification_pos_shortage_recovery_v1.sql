-- BABA-NOTIFICATION-02A-FINAL: durable recovery state for POS stock-shortage notifications.
--
-- Why a new column (existing records are not enough): the deduction cron writes the shortage hold
-- (inventory_deduction_pending_status) BEFORE the notification is created. When that create and
-- its retry both fail, the next run sees "already in a shortage hold" — exactly what a receipt that
-- was held while the policy was OFF, or one of the receipts held before 02-A, looks like. Nothing
-- in the existing receipt, deduction or notification records tells those cases apart.
--
-- inventory_deduction_shortage_detected_at = time (app server clock) of the cron's FIRST detection of
-- the current shortage hold. Written only inside the cron's existing conditional finalize UPDATE
-- (same statement, no extra receipt write), cleared by that same UPDATE when the receipt reaches a
-- terminal state. NULL for every receipt held before this column existed -> never back-filled.
-- Nullable, no default, no index: catalog-only change, no table rewrite. The table-operation
-- invalidation triggers compare business fields only, so this column never fires them as a change.
--
-- notification_occurrence_state_v1 (read-only, service_role only, one call per cron run) returns
-- for each key: the open occurrence, the newest occurrence's first_observed_at (to tell "an event
-- was already created for this detection" from "the create was lost"), and whether the type's
-- policy was enabled during the whole margin window around the detection time (policy_audit
-- history, DB side; the margin keeps a small app/DB clock difference from flipping the answer).
-- It also returns a bounded random sample of OPEN occurrences whose key is not part of the run
-- (receipts that left the cron candidate list) so a lost resolution can be re-verified from the
-- receipt's own deduction state. It writes nothing.

alter table public.pos_sales_receipts
  add column if not exists inventory_deduction_shortage_detected_at timestamptz;

comment on column public.pos_sales_receipts.inventory_deduction_shortage_detected_at is
  'BABA-NOTIFICATION-02A: first detection time of the current stock-shortage hold (deduction cron finalize only). Recovery state for the shortage notification; not a deduction input.';

-- Enabled during the whole window [p_from, p_to] according to the append-only policy audit.
-- Before the first audited change the state is the first audit row's before_policy; with no audit
-- at all it is the current row.
create function notification_private.policy_enabled_throughout(p_type_code text, p_from timestamptz, p_to timestamptz)
returns boolean language sql stable set search_path = pg_catalog as $$
  select coalesce(
    (select (a.after_policy ->> 'enabled')::boolean from notification_private.policy_audit a
      where a.type_code = p_type_code and a.changed_at <= p_from order by a.changed_at desc, a.id desc limit 1),
    (select (a.before_policy ->> 'enabled')::boolean from notification_private.policy_audit a
      where a.type_code = p_type_code and a.changed_at > p_from order by a.changed_at, a.id limit 1),
    (select p.enabled from notification_private.policies p where p.type_code = p_type_code),
    false)
  and not exists (
    select 1 from notification_private.policy_audit a
    where a.type_code = p_type_code and a.changed_at > p_from and a.changed_at <= p_to
      and coalesce((a.after_policy ->> 'enabled')::boolean, false) = false)
$$;

-- p_items: [{"key": "<dedupe key>", "since": "<timestamptz>" | null}, ...] (<= 200)
-- p_exclude_keys: keys the caller already handles this run (<= 400); p_sweep_limit: 0..100
create function public.notification_occurrence_state_v1(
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
      'latestFirstObservedAt', l.first_observed_at,
      'enabledAtSince', case when i.since is null then null
        else notification_private.policy_enabled_throughout(p_type_code, i.since - v_margin, i.since + v_margin) end
    ) order by i.ord), '[]'::jsonb)
    into v_items
    from (select e ->> 'key' as key, nullif(e ->> 'since', '')::timestamptz as since, ord
          from jsonb_array_elements(p_items) with ordinality as x(e, ord)) i
    left join lateral (select n.id, n.first_observed_at from notification_private.notifications n
      where n.type_code = p_type_code and n.dedupe_key = i.key and n.status = 'open') o on true
    left join lateral (select n.first_observed_at from notification_private.notifications n
      where n.type_code = p_type_code and n.dedupe_key = i.key order by n.id desc limit 1) l on true;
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

revoke all on function notification_private.policy_enabled_throughout(text, timestamptz, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.notification_occurrence_state_v1(text, jsonb, text[], integer) from public, anon, authenticated;
grant execute on function public.notification_occurrence_state_v1(text, jsonb, text[], integer) to service_role;
