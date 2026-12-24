-- BABA-NOTIFICATION-11-A(-FIX): the POS inventory work banner agrees with the notification center.
--
-- pos_inventory_work_snapshot_v1 returns two more facts in the same single call:
-- 1. confirmedShortages: receipts whose OPEN shortage notification has a confirmation that still counts
--    (manual_check_of: same event, same facts), with what was confirmed. The app leaves a receipt out only when its
--    present shortage equals it. A hold that ended after the confirmation and came back is not covered (see 6).
-- 2. receipts[].inventory_deduction_auto_eligible_at: when the receipt entered the automatic deduction queue.
-- An app without this change ignores both; the app with it keeps showing every receipt while they are absent.
--
-- A confirmation stops counting when the facts of the open event change (10E-UI), but a shortage event was written once:
-- 3. notification_occurrence_state_v2 (the one read of every deduction run) also returns what the open event says.
--    For the POS shortage type only; the answer for every other type stays as it was.
-- 4. notification_observe_open_v1 rewrites the text and facts of that open event when they changed, and only while it is
--    the observation that read returned, so a late older run cannot overwrite a newer one. It never creates an event,
--    a recipient or a push, and never touches a confirmation, a resolved event or another type.
-- 5. The facts of a POS shortage list every short item sent, not only the 100 the window names.
-- 6. pos_shortage_recurred: the event stayed open (late resolution) while its hold ended after the confirmation and the
--    receipt is short again. When events are created and resolved does not change.
-- No table, existing notification, confirmation, policy or deduction function changes.
begin;
set local lock_timeout = '5s';

-- The hold confirmed on this open event has ended since: a deduction succeeded after the confirmation, or the receipt
-- entered the deduction queue again after it (edit, payment or cancellation change) and was detected short anew. The
-- detection time alone proves nothing: a passing error between two runs of one hold renews it too.
create function notification_private.pos_shortage_recurred(p_id bigint, p_type text, p_subject_id text, p_detail jsonb) returns boolean
language sql stable set search_path = pg_catalog, public as $$
  select coalesce((
    select (r.inventory_deduction_shortage_detected_at > c.checked_at and r.inventory_deduction_auto_eligible_at > c.checked_at) is true
      or exists (select 1 from public.pos_inventory_deduction_receipts d
        where d.receipt_id = r.id and d.status = 'applied' and d.applied_at > c.checked_at)
    from notification_private.manual_check_of(p_id, p_type, p_detail) c
    join public.pos_sales_receipts r on r.id = case when p_subject_id ~ '^[0-9]{1,18}$' then p_subject_id::bigint end
    where c.notification_id is not null and p_type = 'inventory.pos_deduction_pending'), false)
$$;
revoke all on function notification_private.pos_shortage_recurred(bigint, text, text, jsonb) from public, anon, authenticated, service_role;

-- notification_private stays closed to service_role: only these fields leave it, without the administrator's name.
create function public.pos_inventory_confirmed_shortages_v1(p_receipt_ids bigint[]) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  select coalesce(jsonb_agg(jsonb_build_object('receipt_id', r.id, 'facts', c.facts, 'body_ko', c.body_ko) order by r.id), '[]')
  from public.pos_sales_receipts r
  join notification_private.notifications n on n.type_code = 'inventory.pos_deduction_pending' and n.status = 'open'
    and n.dedupe_key = 'receipt:' || r.id || ':stock' and n.subject_type = 'pos_receipt' and n.subject_id = r.id::text
  cross join lateral notification_private.manual_check_of(n.id, n.type_code, n.detail) c
  where r.id = any(p_receipt_ids) and c.dedupe_key = n.dedupe_key
    and not notification_private.pos_shortage_recurred(n.id, n.type_code, n.subject_id, n.detail)
$$;
revoke all on function public.pos_inventory_confirmed_shortages_v1(bigint[]) from public, anon, authenticated;
grant execute on function public.pos_inventory_confirmed_shortages_v1(bigint[]) to service_role;

create function public.notification_observe_open_v1(p_notification_id bigint, p_type_code text, p_dedupe_key text, p_observation_count integer, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public set lock_timeout = '2s' as $$
declare n notification_private.notifications; v_detail jsonb; v_recurred jsonb;
begin
  if p_notification_id is null or p_dedupe_key is null or p_observation_count is null
    or p_type_code is distinct from 'inventory.pos_deduction_pending'
    or jsonb_typeof(p_payload) is distinct from 'object' or jsonb_typeof(p_payload->'bodyKo') is distinct from 'string'
    or jsonb_typeof(p_payload->'bodyVi') is distinct from 'string' or jsonb_typeof(p_payload->'inventoryTargets') is distinct from 'array' then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  if jsonb_array_length(p_payload->'inventoryTargets') > 1000 then return jsonb_build_object('status', 'invalid_input'); end if;
  -- The same row notification_manual_check_v1, notification_resolve_v1 and notification_upsert_v2 lock: one is decided
  -- first. A confirmation of the earlier text is refused after this, one made before it no longer counts.
  select * into n from notification_private.notifications
    where id = p_notification_id and type_code = p_type_code and dedupe_key = p_dedupe_key for update;
  if not found or n.status <> 'open' then return jsonb_build_object('status', 'not_open'); end if;
  -- Observed again since the caller read it: the caller may be the older run, so it does not write.
  if n.observation_count <> p_observation_count then return jsonb_build_object('status', 'superseded'); end if;
  v_detail := notification_private.event_detail(p_type_code, p_dedupe_key, p_payload);
  -- A recurrence with the very same items and amounts is still not what was confirmed; the mark stays with the event.
  v_recurred := case when notification_private.pos_shortage_recurred(n.id, n.type_code, n.subject_id, n.detail)
    then to_jsonb(clock_timestamp()) else n.detail#>'{facts,recurredAt}' end;
  if v_recurred is not null then v_detail := jsonb_set(v_detail, '{facts,recurredAt}', v_recurred); end if;
  update notification_private.notifications set
    last_observed_at = greatest(last_observed_at, now()), observation_count = observation_count + 1,
    body_ko = p_payload->>'bodyKo', body_vi = p_payload->>'bodyVi', detail = v_detail
  where id = n.id;
  return jsonb_build_object('status', 'observed', 'id', n.id);
exception when check_violation or string_data_right_truncation then return jsonb_build_object('status', 'invalid_input');
end $$;
revoke all on function public.notification_observe_open_v1(bigint, text, text, integer, jsonb) from public, anon, authenticated;
grant execute on function public.notification_observe_open_v1(bigint, text, text, integer, jsonb) to service_role;

-- Everything else in these functions stays. Refuse a mismatched baseline.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('public.pos_inventory_work_snapshot_v1()', $old$      receipt_work,
$old$, $new$      receipt_work, inventory_deduction_auto_eligible_at,
$new$),
    ('public.pos_inventory_work_snapshot_v1()', $old$    'inventoryRows', coalesce((select jsonb_agg(i order by i.id) from items i), '[]'))
$old$, $new$    'inventoryRows', coalesce((select jsonb_agg(i order by i.id) from items i), '[]'),
    'confirmedShortages', public.pos_inventory_confirmed_shortages_v1(array(select id from bounded)))
$new$),
    ('public.notification_occurrence_state_v2(text,jsonb,text[],integer)',
      $old$left join lateral (select n.id, n.first_observed_at from$old$,
      $new$left join lateral (select n.id, n.first_observed_at, n.detail, n.body_ko, n.observation_count, n.subject_id from$new$),
    ('public.notification_occurrence_state_v2(text,jsonb,text[],integer)', $old$    ) order by i.ord), '[]'::jsonb)$old$,
      $new$    ) || case when p_type_code = 'inventory.pos_deduction_pending' and o.detail ? 'facts' then jsonb_build_object(
      'openFacts', o.detail->'facts',
      'openBodyKo', o.body_ko,
      'openObservationCount', o.observation_count,
      'openRecurred', notification_private.pos_shortage_recurred(o.id, p_type_code, o.subject_id, o.detail)
    ) else '{}'::jsonb end order by i.ord), '[]'::jsonb)$new$),
    ('notification_private.event_detail(text,text,jsonb)',
      $old$(select jsonb_agg(jsonb_build_array(t->'id',t->'shortage') order by n) from jsonb_array_elements(v_items) with ordinality x(t,n))$old$,
      $new$(select jsonb_agg(jsonb_build_array(t->'id',t->'shortage') order by n)
            from jsonb_array_elements(p_payload->'inventoryTargets') with ordinality x(t,n) where jsonb_typeof(t->'shortage') = 'number')$new$)
  ) v(target, old_text, new_text) loop
    definition := replace(pg_get_functiondef(change.target::regprocedure), E'\r\n', E'\n');
    if array_length(string_to_array(definition, change.old_text), 1) is distinct from 2 then
      raise exception '11-A baseline mismatch: % (%)', change.target, left(btrim(change.old_text), 60);
    end if;
    execute replace(definition, change.old_text, change.new_text);
  end loop;
end $patch$;

commit;
