-- BABA-NOTIFICATION-09-STATUS: badge = the actor's visible UNRESOLVED notifications.
--
-- Additive only. notification_unread_count_v1 keeps unreadCount/capped exactly as before and also
-- returns openCount/openCapped; notification_push_claim_v1 keeps unreadCount and adds openCount per
-- claimed item (one count per staff member per batch, like the unread count). Read data, read RPCs,
-- send gates, dedupe, policies, subscriptions and delivery state handling are unchanged.
--
-- Each open count is derived from the installed function's own unread-count query with only the
-- read filter swapped for the open filter, so it applies exactly the same visibility gates (current
-- account, access ceiling, current in-app policy, POS inventory part scope) and the same 100 cap.
-- Every anchor must occur exactly once or the migration aborts without changing anything.
begin;

-- Starts the open count from the (small) set of open events, then probes recipients_pkey.
create index if not exists notifications_open_id_idx
  on notification_private.notifications (id) where status = 'open';

do $patch$
declare
  v_def text;
  v_block text;
  v_open_block text;
  v_from integer;
  v_to integer;
  v_changes jsonb;
  v_change jsonb;
begin
  -- 1. Bell / app badge count (same single RPC call per summary request).
  v_def := replace(pg_get_functiondef('public.notification_unread_count_v1(bigint)'::regprocedure), E'\r\n', E'\n');
  v_from := strpos(v_def, '  select count(*) into v_count from (');
  v_to := strpos(substr(v_def, v_from), '    limit 100) s;');
  if v_from = 0 or v_to = 0
    or (length(v_def) - length(replace(v_def, 'select count(*) into v_count from (', ''))) <> length('select count(*) into v_count from (') then
    raise exception 'Unexpected definition for notification_unread_count_v1 (count block)';
  end if;
  v_block := substr(v_def, v_from, v_to - 1 + length('    limit 100) s;'));
  if (length(v_block) - length(replace(v_block, 'r.read_at is null', ''))) <> length('r.read_at is null') then
    raise exception 'Unexpected definition for notification_unread_count_v1 (read filter)';
  end if;
  v_open_block := replace(replace(v_block, 'into v_count', 'into v_open'), 'r.read_at is null', 'n.status = ''open''');
  v_changes := jsonb_build_array(
    jsonb_build_array(v_block, v_block || E'\n' || v_open_block),
    jsonb_build_array('declare v_actor record; v_count integer;', 'declare v_actor record; v_count integer; v_open integer;'),
    jsonb_build_array($a$return jsonb_build_object('status', 'ok', 'unreadCount', v_count, 'capped', v_count >= 100);$a$,
      $a$return jsonb_build_object('status', 'ok', 'unreadCount', v_count, 'capped', v_count >= 100,
    'openCount', v_open, 'openCapped', v_open >= 100);$a$));
  for v_change in select value from jsonb_array_elements(v_changes) loop
    if (length(v_def) - length(replace(v_def, v_change->>0, ''))) <> length(v_change->>0) then
      raise exception 'Unexpected definition for notification_unread_count_v1 (anchor %)', v_change->>0;
    end if;
    v_def := replace(v_def, v_change->>0, v_change->>1);
  end loop;
  execute v_def;

  -- 2. Push payload badge: the same open count, cached per staff member within one claim batch.
  v_def := replace(pg_get_functiondef('public.notification_push_claim_v1(bigint,integer,integer)'::regprocedure), E'\r\n', E'\n');
  v_from := strpos(v_def, '      select count(*) into v_unread from (');
  v_to := strpos(substr(v_def, v_from), '        limit 100) s;');
  if v_from = 0 or v_to = 0
    or (length(v_def) - length(replace(v_def, 'select count(*) into v_unread from (', ''))) <> length('select count(*) into v_unread from (') then
    raise exception 'Unexpected definition for notification_push_claim_v1 (count block)';
  end if;
  v_block := substr(v_def, v_from, v_to - 1 + length('        limit 100) s;'));
  if (length(v_block) - length(replace(v_block, 'rr.read_at is null', ''))) <> length('rr.read_at is null') then
    raise exception 'Unexpected definition for notification_push_claim_v1 (read filter)';
  end if;
  v_open_block := replace(replace(v_block, 'into v_unread', 'into v_open'), 'rr.read_at is null', 'nn.status = ''open''');
  v_changes := jsonb_build_array(
    jsonb_build_array($a$v_unread integer; v_unread_by_user jsonb := '{}'::jsonb;$a$,
      $a$v_unread integer; v_unread_by_user jsonb := '{}'::jsonb; v_open integer; v_open_by_user jsonb := '{}'::jsonb;$a$),
    jsonb_build_array('      v_unread := (v_unread_by_user ->> a.id::text)::integer;',
      E'      v_unread := (v_unread_by_user ->> a.id::text)::integer;\n      v_open := (v_open_by_user ->> a.id::text)::integer;'),
    jsonb_build_array('      v_unread_by_user := v_unread_by_user || jsonb_build_object(a.id::text, v_unread);',
      v_open_block || E'\n      v_unread_by_user := v_unread_by_user || jsonb_build_object(a.id::text, v_unread);'
        || E'\n      v_open_by_user := v_open_by_user || jsonb_build_object(a.id::text, v_open);'),
    jsonb_build_array($a$'unreadCount', v_unread,$a$, $a$'unreadCount', v_unread, 'openCount', v_open,$a$));
  for v_change in select value from jsonb_array_elements(v_changes) loop
    if (length(v_def) - length(replace(v_def, v_change->>0, ''))) <> length(v_change->>0) then
      raise exception 'Unexpected definition for notification_push_claim_v1 (anchor %)', v_change->>0;
    end if;
    v_def := replace(v_def, v_change->>0, v_change->>1);
  end loop;
  execute v_def;
end
$patch$;

commit;
