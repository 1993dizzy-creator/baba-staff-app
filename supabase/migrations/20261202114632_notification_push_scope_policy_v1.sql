-- BABA-NOTIFICATION-04A: store-wide and per-area business Web Push switches (on top of 01-A
-- 20261126124217 and 01-B 20261128073109; independent of 02-A and of the receipt custom-item
-- migrations: touches only notification_private and the two push RPC/trigger functions below).
--
-- * Two upper push layers above the existing per-type policy (enabled / in_app_enabled /
--   push_enabled / rules, unchanged): the store-wide switch (scope 'ALL') and one switch per fixed
--   business area (the 10 Notion function areas). A business push is sent only when ALL, the
--   type's area and the existing per-type gate (can_push) all allow it.
-- * Areas are the fixed product areas, NOT the technical types.domain (kept as is). Each type is
--   mapped to exactly one area in type_push_areas (migration-managed, like types). A type without
--   a mapping never gets a push (fail closed); an unknown area cannot be stored (FK + check).
-- * Upper switches are separate rows: turning one OFF never updates, copies or deletes any per-type
--   policy, so turning it back ON restores exactly the per-type settings saved underneath.
-- * Initial state is compatible: every scope ON, so behavior stays exactly the per-type policy
--   (both seeded business types remain enabled=false, push_enabled=false; this migration does not
--   touch notification_private.policies).
-- * In-app notifications are not affected: list / count / read / resolve / push click
--   (notification_push_open_v1, which accepts in-app visibility) are unchanged.
-- * No retroactive push (OFF -> ON): every OFF transition increments the scope's off_generation.
--   A delivery stores the generations of ALL and of its area it was enqueued under; the claim sends
--   it only while both scopes are ON with the SAME generations. A row enqueued before an OFF (pending,
--   retry back-off, or a claim whose sender died) is closed as skipped at its next claim, even after
--   the scope is ON again. Exact under concurrency: an enqueue that read the scope before the OFF
--   committed stored the older generation; one that reads after it sees OFF and enqueues nothing.
--   No queue-wide UPDATE on save: stale rows are closed lazily by the existing bounded claim.
-- * Limit (inherent): a row already claimed (status sending) before the OFF committed may still be
--   sent by its in-flight sender (bounded: claim age <= 20 s, send <= 12 s); a message already
--   accepted by the push service cannot be recalled. No lock is held across the network call.
-- * Push-policy history is separate from the business occurrence history (policy_audit, used by
--   02-A policy_enabled_throughout): push_scope_audit is its own append-only table.
-- * Owner/master only (notification_private.is_policy_admin), optimistic revision, before/after
--   values, actor and time recorded. Device test pushes (01B-TEST) do not use the queue and are not
--   affected.
-- * No cron, no new index on the queue, no back-fill. Existing deliveries (none in production at
--   authoring time) keep NULL generations, read as generation 0 = the initial generation.
--
-- 04A-FINAL (same file, still unapplied in production when amended): delayed business events.
-- * A writer may create an event long after the business fact happened (02-A recovers a missed or
--   deferred create from its persisted first-detection marker). Generations only protect rows
--   queued BEFORE an OFF; a create made after an OFF -> ON cycle would be queued under the new
--   generation and send a push for a fact that happened while push was OFF.
-- * Minimal common contract: notifications.occurred_at = the business fact's time taken from the
--   writer's persisted source evidence (02-A: pos_sales_receipts.inventory_deduction_shortage_detected_at),
--   passed through notification_upsert_v2 (service_role only; clamped to now). first_observed_at
--   keeps its meaning (event creation), as do TTL, dedupe and resolution. NULL = the fact is the
--   creation itself (every 01-A writer, notification_upsert_v1 unchanged).
-- * Enqueue (atomic, in the event's transaction): when occurred_at is set, ALL and the type's area
--   must have had NO switch change since occurred_at - 2 minutes (the 02-A app/DB clock margin).
--   With both ON now, any change in that window means an OFF period inside it (a no-op save writes no
--   audit row). The event itself and its in-app visibility follow the business policy as before.
--   Changes committed after the enqueue's snapshot are still covered by the generations at claim.
-- * Reads only push_scope_audit (push history), never policy_audit (business occurrence history).
--
-- 04A-FINAL-2 (same file, still unapplied): the guard must not depend on the writer's RPC choice.
-- * type_push_areas.requires_occurred_at: a type whose events may be created after the fact (02-A
--   inventory.pos_deduction_pending) is pushed only with occurred_at set. An event of such a type
--   created through notification_upsert_v1 (an app process that cached "v2 missing" before the
--   migration, or any other v1 caller) is created, listed, read and resolved as before, but queues
--   no push. Real-time types keep the default false (unchanged). Future delayed types set it true
--   in the migration that maps them.

-- ---------------------------------------------------------------------------------------------
-- Schema
-- ---------------------------------------------------------------------------------------------

create table notification_private.push_scopes (
  code text primary key constraint push_scopes_code_check check (code in
    ('ALL', 'SALES', 'LEDGER', 'INV', 'PARTNER', 'PAYROLL', 'ATT', 'STAFF', 'BAR', 'STORE', 'AUTH')),
  sort_order smallint not null constraint push_scopes_sort_order_unique unique,
  push_enabled boolean not null default true,
  -- Incremented by every ON -> OFF transition; deliveries enqueued under an older value never send.
  off_generation bigint not null default 0 constraint push_scopes_off_generation_check check (off_generation >= 0),
  revision integer not null default 1 constraint push_scopes_revision_check check (revision >= 1),
  updated_by bigint references public.users(id),
  updated_at timestamptz not null default now()
);

-- Fixed area of each notification type (one row per type; no row = no business push).
create table notification_private.type_push_areas (
  type_code text primary key references notification_private.types(code),
  area_code text not null references notification_private.push_scopes(code)
    constraint type_push_areas_area_check check (area_code <> 'ALL'),
  -- 04A-FINAL-2: events may be created after the fact; push only with occurred_at (source evidence).
  requires_occurred_at boolean not null default false
);

-- Append-only audit of every upper push switch change.
create table notification_private.push_scope_audit (
  id bigint generated always as identity primary key,
  scope_code text not null references notification_private.push_scopes(code),
  revision integer not null,
  before_state jsonb not null,
  after_state jsonb not null,
  actor_user_id bigint not null references public.users(id),
  changed_at timestamptz not null default now()
);
create index push_scope_audit_id_idx on notification_private.push_scope_audit (id desc);
-- Delayed-event check: changes of one scope after a time.
create index push_scope_audit_scope_time_idx on notification_private.push_scope_audit (scope_code, changed_at);

-- Scope generations a delivery was enqueued under (NULL = before 04A = generation 0).
alter table notification_private.push_deliveries
  add column scope_all_generation bigint,
  add column scope_area_code text,
  add column scope_area_generation bigint;

-- 04A-FINAL: business fact time from the writer's source evidence (NULL = the creation itself).
alter table notification_private.notifications add column occurred_at timestamptz,
  add constraint notifications_occurred_order check (occurred_at is null or occurred_at <= first_observed_at);

alter table notification_private.push_scopes enable row level security;
alter table notification_private.type_push_areas enable row level security;
alter table notification_private.push_scope_audit enable row level security;

create function notification_private.reject_push_scope_audit_mutation() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'notification push_scope_audit is append-only' using errcode = '42501';
end $$;
create trigger push_scope_audit_append_only before update or delete on notification_private.push_scope_audit
  for each row execute function notification_private.reject_push_scope_audit_mutation();
create trigger push_scope_audit_no_truncate before truncate on notification_private.push_scope_audit
  for each statement execute function notification_private.reject_push_scope_audit_mutation();

insert into notification_private.push_scopes (code, sort_order) values
  ('ALL', 0), ('SALES', 1), ('LEDGER', 2), ('INV', 3), ('PARTNER', 4), ('PAYROLL', 5),
  ('ATT', 6), ('STAFF', 7), ('BAR', 8), ('STORE', 9), ('AUTH', 10);

insert into notification_private.type_push_areas (type_code, area_code, requires_occurred_at) values
  ('attendance.leave_request_pending', 'ATT', false),
  ('inventory.pos_deduction_pending', 'INV', true);

-- True when neither ALL nor p_area changed since p_since (minus the 2-minute clock margin). With both
-- ON now, that means push stayed ON for the whole period. p_since NULL = nothing to check.
create function notification_private.push_scopes_steady_since(p_area text, p_since timestamptz) returns boolean
language sql stable security definer set search_path = pg_catalog, public as $$
  select p_since is null or not exists (
    select 1 from notification_private.push_scope_audit a
    where a.scope_code in ('ALL', p_area) and a.changed_at > p_since - interval '2 minutes')
$$;

-- ---------------------------------------------------------------------------------------------
-- Enqueue (replaced): same contract + ALL and area switches ON; stores their generations.
-- ---------------------------------------------------------------------------------------------

create or replace function notification_private.enqueue_push_deliveries() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  insert into notification_private.push_deliveries (notification_id, subscription_id, user_id, expires_at,
    scope_all_generation, scope_area_code, scope_area_generation)
  select r.notification_id, s.id, r.user_id, n.first_observed_at + interval '1 hour',
    ga.off_generation, ta.area_code, sa.off_generation
  from new_recipients r
  join notification_private.notifications n on n.id = r.notification_id and n.status = 'open'
  join notification_private.types t on t.code = n.type_code
  join notification_private.policies p on p.type_code = n.type_code
  -- 04A: unmapped type = no push; store-wide and area switches must be ON.
  join notification_private.type_push_areas ta on ta.type_code = n.type_code
  join notification_private.push_scopes ga on ga.code = 'ALL' and ga.push_enabled
  join notification_private.push_scopes sa on sa.code = ta.area_code and sa.push_enabled
  join notification_private.push_subscriptions s
    on s.user_id = r.user_id and s.status = 'active' and s.expires_at > now()
  cross join lateral notification_private.actor(r.user_id) a
  where notification_private.can_push(t.access_roles, p.enabled, p.push_enabled, p.rules, a.id, a.role, a.part)
    -- 04A-FINAL: a delayed event whose business fact predates an OFF period is never pushed.
    and notification_private.push_scopes_steady_since(ta.area_code, n.occurred_at)
    -- 04A-FINAL-2: a delayed-event type without its fact time (v1 caller) is never pushed.
    and (n.occurred_at is not null or not ta.requires_occurred_at)
  on conflict on constraint push_deliveries_unique do nothing;
  return null;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Claim (replaced): identical to 01-B except the send gate also requires ALL and the area ON with
-- the generations the row was enqueued under (reason push_scope_off). Same bounded scans.
-- ---------------------------------------------------------------------------------------------

create or replace function public.notification_push_claim_v1(p_notification_id bigint, p_limit integer, p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_lease interval; v_ids bigint[] := '{}'; v_more bigint[]; v_items jsonb := '[]'::jsonb; v_skipped integer := 0;
  r record; g record; a record; v_reason text; v_token uuid; v_unread integer; v_unread_by_user jsonb := '{}'::jsonb;
begin
  if p_limit is null or p_limit < 1 or p_limit > 20 or p_lease_seconds is null or p_lease_seconds < 60
    or p_lease_seconds > 600 or (p_notification_id is not null and p_notification_id < 1) then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  v_lease := make_interval(secs => p_lease_seconds);

  if p_notification_id is null then
    -- Empty queue: two index probes, no write.
    if not exists (select 1 from notification_private.push_deliveries d where d.status = 'pending' and d.next_attempt_at <= now())
      and not exists (select 1 from notification_private.push_deliveries d where d.status = 'sending' and d.claimed_at < now() - v_lease) then
      return jsonb_build_object('status', 'ok', 'items', '[]'::jsonb, 'skipped', 0, 'idle', true);
    end if;
    -- Global gate: one recovery scan per 60 s across every server instance.
    update notification_private.push_runtime set recovery_started_at = now()
    where id = 1 and recovery_started_at <= now() - interval '60 seconds';
    if not found then return jsonb_build_object('status', 'ok', 'items', '[]'::jsonb, 'skipped', 0, 'throttled', true); end if;
    select coalesce(array_agg(id), '{}') into v_ids from (
      select d.id from notification_private.push_deliveries d
      where d.status = 'pending' and d.next_attempt_at <= now()
      order by d.next_attempt_at, d.id limit p_limit for update skip locked) s;
    if cardinality(v_ids) < p_limit then
      select coalesce(array_agg(id), '{}') into v_more from (
        select d.id from notification_private.push_deliveries d
        where d.status = 'sending' and d.claimed_at < now() - v_lease
        order by d.claimed_at, d.id limit p_limit - cardinality(v_ids) for update skip locked) s;
      v_ids := v_ids || v_more;
    end if;
  else
    select coalesce(array_agg(id), '{}') into v_ids from (
      select d.id from notification_private.push_deliveries d
      where d.notification_id = p_notification_id
        and ((d.status = 'pending' and d.next_attempt_at <= now()) or (d.status = 'sending' and d.claimed_at < now() - v_lease))
      order by d.id limit p_limit for update skip locked) s;
  end if;

  for r in select d.* from notification_private.push_deliveries d where d.id = any(v_ids) order by d.id loop
    select n.status n_status, n.type_code, n.severity, t.access_roles, p.enabled, p.push_enabled, p.rules,
      s.status s_status, s.user_id s_user, s.expires_at s_expires, s.endpoint, s.p256dh, s.auth, s.lang,
      (dv.retired_at is not null
        or (dv.generation > s.device_generation and dv.user_id is distinct from s.user_id)) device_moved,
      -- 04A: both upper switches ON and unchanged since this row was enqueued (no OFF in between).
      coalesce(ga.push_enabled and sa.push_enabled
        and ta.area_code = coalesce(r.scope_area_code, ta.area_code)
        and ga.off_generation = coalesce(r.scope_all_generation, 0)
        and sa.off_generation = coalesce(r.scope_area_generation, 0), false) scope_ok
    into g
    from notification_private.notifications n
    join notification_private.types t on t.code = n.type_code
    join notification_private.policies p on p.type_code = n.type_code
    join notification_private.push_subscriptions s on s.id = r.subscription_id
    left join notification_private.push_devices dv on dv.device_hash = s.device_hash
    left join notification_private.type_push_areas ta on ta.type_code = n.type_code
    left join notification_private.push_scopes ga on ga.code = 'ALL'
    left join notification_private.push_scopes sa on sa.code = ta.area_code
    where n.id = r.notification_id;
    select * into a from notification_private.actor(r.user_id);
    v_reason := case
      when r.status = 'sending' and r.attempt_count >= 3 then 'result_unknown'
      when r.expires_at <= now() + interval '5 seconds' then 'ttl_expired'
      when g.n_status is distinct from 'open' then 'resolved'
      when g.s_status is distinct from 'active' or g.s_user is distinct from r.user_id then 'subscription_inactive'
      when g.s_expires <= now() then 'subscription_expired'
      when g.device_moved then 'device_moved'
      when a.id is null then 'recipient_inactive'
      when g.scope_ok is not true then 'push_scope_off'
      when not notification_private.can_push(g.access_roles, g.enabled, g.push_enabled, g.rules, a.id, a.role, a.part)
        then 'not_allowed'
    end;
    if v_reason is not null then
      if v_reason in ('subscription_expired', 'device_moved') then
        perform notification_private.revoke_subscription(r.subscription_id,
          case v_reason when 'device_moved' then 'device_moved' else 'expired' end);
      end if;
      update notification_private.push_deliveries set
        status = case v_reason when 'ttl_expired' then 'expired' when 'result_unknown' then 'failed' else 'skipped' end,
        last_error = v_reason, finished_at = now(), claim_token = null, claimed_at = null
      where id = r.id;
      v_skipped := v_skipped + 1;
      continue;
    end if;
    v_token := gen_random_uuid();
    update notification_private.push_deliveries set status = 'sending', attempt_count = attempt_count + 1,
      claimed_at = now(), claim_token = v_token
    where id = r.id;
    -- Icon badge: one unread count per staff member per batch.
    if v_unread_by_user ? a.id::text then
      v_unread := (v_unread_by_user ->> a.id::text)::integer;
    else
      select count(*) into v_unread from (
        select 1 from notification_private.recipients rr
        join notification_private.notifications nn on nn.id = rr.notification_id
        join notification_private.types tt on tt.code = nn.type_code
        join notification_private.policies pp on pp.type_code = nn.type_code
        where rr.user_id = a.id and rr.read_at is null
          and notification_private.can_see(tt.access_roles, pp.enabled, pp.in_app_enabled, pp.rules, a.id, a.role, a.part)
        limit 100) s;
      v_unread_by_user := v_unread_by_user || jsonb_build_object(a.id::text, v_unread);
    end if;
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'deliveryId', r.id, 'claimToken', v_token, 'notificationId', r.notification_id, 'typeCode', g.type_code,
      'severity', g.severity, 'lang', g.lang, 'attempt', r.attempt_count + 1,
      'ttlSeconds', greatest(1, floor(extract(epoch from (r.expires_at - now())))::integer),
      'leaseSeconds', p_lease_seconds,
      'unreadCount', v_unread,
      'endpoint', g.endpoint, 'p256dh', g.p256dh, 'auth', g.auth));
  end loop;
  return jsonb_build_object('status', 'ok', 'items', v_items, 'skipped', v_skipped);
end $$;

-- ---------------------------------------------------------------------------------------------
-- 04A-FINAL writer contract: notification_upsert_v1 + p_occurred_at (business fact time from the
-- writer's persisted source evidence; NULL = now). Same statuses, dedupe, advisory lock, recipients
-- and atomic enqueue as v1 (v1 is unchanged). Re-observing an open event never changes occurred_at.
-- ---------------------------------------------------------------------------------------------

create function public.notification_upsert_v2(p_type_code text, p_dedupe_key text, p_payload jsonb, p_occurred_at timestamptz)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_type notification_private.types; v_policy notification_private.policies;
  v_severity text; v_id bigint; v_inserted boolean; v_count integer;
begin
  select * into v_type from notification_private.types where code = p_type_code;
  if not found then return jsonb_build_object('status', 'unknown_type'); end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object'
    or exists (select 1 from jsonb_object_keys(p_payload) k where k not in
      ('severity', 'titleKo', 'titleVi', 'bodyKo', 'bodyVi', 'subjectType', 'subjectId', 'href')) then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  if exists (select 1 from jsonb_each(p_payload) e where jsonb_typeof(e.value) not in ('string', 'null')) then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  if p_occurred_at is not null and not isfinite(p_occurred_at) then return jsonb_build_object('status', 'invalid_input'); end if;
  v_severity := coalesce(p_payload ->> 'severity', v_type.default_severity);

  begin
    -- 1) Re-observation of the open event: never touches recipients/read state or occurred_at.
    update notification_private.notifications n set
      last_observed_at = greatest(n.last_observed_at, now()),
      observation_count = n.observation_count + 1,
      severity = v_severity,
      body_ko = case when p_payload ? 'bodyKo' then p_payload ->> 'bodyKo' else n.body_ko end,
      body_vi = case when p_payload ? 'bodyVi' then p_payload ->> 'bodyVi' else n.body_vi end
    where n.type_code = p_type_code and n.dedupe_key = p_dedupe_key and n.status = 'open'
    returning n.id into v_id;
    if v_id is not null then return jsonb_build_object('status', 'observed', 'id', v_id); end if;

    select * into v_policy from notification_private.policies where type_code = p_type_code;
    if not found or not v_policy.enabled then return jsonb_build_object('status', 'disabled'); end if;

    -- 2) Atomic first observation; a concurrent winner turns this into an observation.
    --    The advisory lock (held until commit) serializes id allocation with commit order.
    perform pg_advisory_xact_lock(20261126, 1);
    insert into notification_private.notifications as n (type_code, domain, dedupe_key, severity, title_ko, title_vi,
      body_ko, body_vi, subject_type, subject_id, href, policy_revision, occurred_at)
    values (p_type_code, v_type.domain, p_dedupe_key, v_severity, p_payload ->> 'titleKo', p_payload ->> 'titleVi',
      p_payload ->> 'bodyKo', p_payload ->> 'bodyVi', p_payload ->> 'subjectType', p_payload ->> 'subjectId',
      p_payload ->> 'href', v_policy.revision, case when p_occurred_at is not null then least(p_occurred_at, now()) end)
    on conflict (type_code, dedupe_key) where status = 'open' do update set
      last_observed_at = greatest(n.last_observed_at, now()),
      observation_count = n.observation_count + 1,
      severity = excluded.severity
    returning n.id, (n.xmax = 0) into v_id, v_inserted;
  exception
    when check_violation or not_null_violation or string_data_right_truncation then
      return jsonb_build_object('status', 'invalid_input');
  end;
  if not v_inserted then return jsonb_build_object('status', 'observed', 'id', v_id); end if;

  insert into notification_private.recipients (notification_id, user_id)
  select v_id, a.id from public.users u
  cross join lateral notification_private.actor(u.id) a
  where notification_private.can_see(v_type.access_roles, true, true, v_policy.rules,
    a.id, a.role, a.part);
  get diagnostics v_count = row_count;
  update notification_private.notifications set recipient_count = v_count where id = v_id;
  return jsonb_build_object('status', 'created', 'id', v_id, 'recipientCount', v_count);
end $$;

-- ---------------------------------------------------------------------------------------------
-- Policy administration (owner/master)
-- ---------------------------------------------------------------------------------------------

create function public.notification_push_scope_list_v1(p_actor_user_id bigint)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
begin
  if not notification_private.is_policy_admin(p_actor_user_id) then return jsonb_build_object('status', 'forbidden'); end if;
  return jsonb_build_object('status', 'ok',
    'scopes', coalesce((select jsonb_agg(jsonb_build_object('code', s.code, 'pushEnabled', s.push_enabled,
        'revision', s.revision, 'updatedAt', s.updated_at,
        'updatedByName', (select coalesce(nullif(u.name, ''), nullif(u.full_name, ''), u.username) from public.users u where u.id = s.updated_by))
        order by s.sort_order)
      from notification_private.push_scopes s), '[]'::jsonb),
    -- Every type, mapped or not (areaCode null = unmapped: never pushed).
    'typeAreas', coalesce((select jsonb_agg(jsonb_build_object('typeCode', t.code, 'areaCode', ta.area_code) order by t.code)
      from notification_private.types t left join notification_private.type_push_areas ta on ta.type_code = t.code), '[]'::jsonb),
    'audit', coalesce((select jsonb_agg(x order by (x ->> 'id')::bigint desc) from (
        select jsonb_build_object('id', l.id, 'scopeCode', l.scope_code, 'revision', l.revision,
          'pushEnabled', (l.after_state ->> 'pushEnabled')::boolean, 'changedAt', l.changed_at,
          'actorName', (select coalesce(nullif(u.name, ''), nullif(u.full_name, ''), u.username) from public.users u where u.id = l.actor_user_id)) x
        from notification_private.push_scope_audit l order by l.id desc limit 20) s), '[]'::jsonb));
end $$;

-- Sets one upper switch. Optimistic concurrency on revision; a request that changes nothing writes
-- nothing (changed=false). Never touches per-type policies or the delivery queue.
create function public.notification_push_scope_update_v1(
  p_actor_user_id bigint, p_scope_code text, p_expected_revision integer, p_push_enabled boolean
) returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare v_before notification_private.push_scopes; v_after notification_private.push_scopes;
begin
  if not notification_private.is_policy_admin(p_actor_user_id) then return jsonb_build_object('status', 'forbidden'); end if;
  if p_scope_code is null or p_expected_revision is null or p_expected_revision < 1 or p_push_enabled is null then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  select * into v_before from notification_private.push_scopes where code = p_scope_code for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if p_expected_revision <> v_before.revision then
    return jsonb_build_object('status', 'version_conflict', 'latestRevision', v_before.revision);
  end if;
  if v_before.push_enabled = p_push_enabled then
    return jsonb_build_object('status', 'ok', 'changed', false, 'revision', v_before.revision, 'pushEnabled', v_before.push_enabled);
  end if;
  update notification_private.push_scopes set push_enabled = p_push_enabled,
    off_generation = off_generation + case when p_push_enabled then 0 else 1 end,
    revision = revision + 1, updated_by = p_actor_user_id, updated_at = now()
  where code = p_scope_code returning * into v_after;
  insert into notification_private.push_scope_audit (scope_code, revision, before_state, after_state, actor_user_id)
  values (p_scope_code, v_after.revision,
    jsonb_build_object('pushEnabled', v_before.push_enabled, 'offGeneration', v_before.off_generation, 'revision', v_before.revision),
    jsonb_build_object('pushEnabled', v_after.push_enabled, 'offGeneration', v_after.off_generation, 'revision', v_after.revision),
    p_actor_user_id);
  return jsonb_build_object('status', 'ok', 'changed', true, 'revision', v_after.revision, 'pushEnabled', v_after.push_enabled);
end $$;

-- ---------------------------------------------------------------------------------------------
-- Privileges: private schema stays closed; new RPCs callable by service_role only.
-- ---------------------------------------------------------------------------------------------

revoke all on all tables in schema notification_private from public, anon, authenticated, service_role;
revoke all on all sequences in schema notification_private from public, anon, authenticated, service_role;
revoke all on all functions in schema notification_private from public, anon, authenticated, service_role;

revoke all on function public.notification_push_claim_v1(bigint, integer, integer) from public, anon, authenticated;
revoke all on function public.notification_push_scope_list_v1(bigint) from public, anon, authenticated;
revoke all on function public.notification_push_scope_update_v1(bigint, text, integer, boolean) from public, anon, authenticated;
revoke all on function public.notification_upsert_v2(text, text, jsonb, timestamptz) from public, anon, authenticated;

grant execute on function public.notification_push_claim_v1(bigint, integer, integer) to service_role;
grant execute on function public.notification_push_scope_list_v1(bigint) to service_role;
grant execute on function public.notification_push_scope_update_v1(bigint, text, integer, boolean) to service_role;
grant execute on function public.notification_upsert_v2(text, text, jsonb, timestamptz) to service_role;
