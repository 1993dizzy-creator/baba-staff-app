-- BABA-NOTIFICATION-FINAL-QA-FIX-01: the shortage of the moment a POS shortage notification began stays with it.
-- Requires 20261230110000 (applied, not edited). No new table, public function, grant, policy, recipient or push rule.
--
-- Until now a later deduction run rewrote the text and the items of an open event, so its first figures were lost.
-- detail.first now keeps them, outside detail.facts: a confirmation, its version rule (manual_check_of), duplicates,
-- resolution and recurrence compare the facts and stay exactly as they are.
--   first = {at, itemCount, items}   as found by the run that detected the shortage (that run says so);
--   first = null                     not known: created by a later run, or before this migration.
-- Once written, first never changes for that event; a new event has its own.
-- FIX-02: only the statement of the detecting run is evidence. Nothing is concluded from the time or the number of the
-- observations of an older event, and nothing is backfilled: such an event stays "not known".
-- A list too long for the column still gives up only what it did before (the list; the facts become the text), never first.
-- items[].required / stock: what the receipt needs and what was in stock, sent by the app beside the shortage.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create function notification_private.pos_keep_first_shortage(n notification_private.notifications, p_detail jsonb) returns jsonb
language sql stable set search_path = pg_catalog, public as $$
  -- n.detail->'first' is null when it was never kept. Over the size limit of the column: the list goes (the text is shown
  -- then), never the facts or the first figures.
  select case when pg_column_size(d) > 65536 then d - 'items' else d end from (select
    case when n.type_code is distinct from 'inventory.pos_deduction_pending' or p_detail is null then p_detail
    else p_detail || jsonb_build_object('first', n.detail->'first') end d) x
$$;
revoke all on function notification_private.pos_keep_first_shortage(notification_private.notifications, jsonb) from public, anon, authenticated, service_role;

-- Everything else in these functions stays. Refuse a mismatched baseline.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('notification_private.event_detail(text,text,jsonb)',
      $old$'shortage',t->'shortage') order by n)$old$,
      $new$'shortage',t->'shortage')
            || case when jsonb_typeof(t->'required') = 'number' and jsonb_typeof(t->'stock') = 'number'
              then jsonb_build_object('required',t->'required','stock',t->'stock') else '{}'::jsonb end order by n)$new$),
    ('notification_private.event_detail(text,text,jsonb)',
      $old$        into v_detail
      from (select 1) one left join lateral$old$,
      $new$        || jsonb_build_object('first',case when m.t->'first' = 'true'::jsonb and v_items is not null then 'true'::jsonb end)
        into v_detail
      from (select 1) one left join lateral$new$),
    ('notification_private.event_detail(text,text,jsonb)',
      $old$    if v_detail->'facts' is not null and$old$,
      $new$    if v_detail->'first' = 'true'::jsonb then
      v_detail := jsonb_set(v_detail,'{first}',jsonb_build_object('at',now(),'itemCount',v_detail->'itemCount',
        'items',jsonb_path_query_array(v_detail->'items','$[0 to 19]')));
    end if;
    if v_detail->'facts' is not null and$new$),
    ('notification_private.event_detail(text,text,jsonb)',
      $old$  return jsonb_build_object('facts',v_text);$old$,
      $new$  return jsonb_build_object('facts',v_text) || case
    when p_type = 'inventory.pos_deduction_pending' and jsonb_typeof(v_detail->'first') = 'object' then jsonb_build_object(
      'source','pos','table',v_detail->'table','itemCount',v_detail->'itemCount','first',v_detail->'first') else '{}'::jsonb end;$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)',
      $old$then notification_private.event_detail(p_type_code, p_dedupe_key, p_payload) else n.detail end$old$,
      $new$then notification_private.pos_keep_first_shortage(n, notification_private.event_detail(p_type_code, p_dedupe_key, p_payload)) else n.detail end$new$),
    ('public.notification_observe_open_v1(bigint,text,text,integer,jsonb)',
      $old$  v_detail := notification_private.event_detail(p_type_code, p_dedupe_key, p_payload);$old$,
      $new$  v_detail := notification_private.pos_keep_first_shortage(n, notification_private.event_detail(p_type_code, p_dedupe_key, p_payload));$new$)
  ) v(target, old_text, new_text) loop
    definition := replace(pg_get_functiondef(change.target::regprocedure), chr(13), '');
    if array_length(string_to_array(definition, replace(change.old_text, chr(13), '')), 1) is distinct from 2 then
      raise exception 'FINAL-QA-FIX-01 baseline mismatch: % (%)', change.target, left(btrim(change.old_text), 60);
    end if;
    execute replace(definition, replace(change.old_text, chr(13), ''), replace(change.new_text, chr(13), ''));
  end loop;
end $patch$;

commit;
