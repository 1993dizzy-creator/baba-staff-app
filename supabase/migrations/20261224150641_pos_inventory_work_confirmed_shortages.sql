-- BABA-NOTIFICATION-11-A: the POS inventory work banner agrees with the notification center. Read only.
--
-- pos_inventory_work_snapshot_v1 returns two more facts in the same single call:
-- 1. confirmedShortages: receipts whose OPEN shortage notification has a confirmation that still counts
--    (manual_check_of: same event, same facts), with what was confirmed. The app leaves a receipt out only when its
--    present shortage equals it. A shortage first detected after the confirmation is a recurrence and is not returned.
-- 2. receipts[].inventory_deduction_auto_eligible_at: when the receipt entered the automatic deduction queue.
-- An app without this change ignores both; the app with it keeps showing every receipt while they are absent.
-- No table, notification, confirmation, policy or deduction function changes.
begin;
set local lock_timeout = '5s';

-- notification_private stays closed to service_role: only these fields leave it, without the administrator's name.
create function public.pos_inventory_confirmed_shortages_v1(p_receipt_ids bigint[]) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  select coalesce(jsonb_agg(jsonb_build_object('receipt_id', r.id, 'facts', c.facts, 'body_ko', c.body_ko) order by r.id), '[]')
  from public.pos_sales_receipts r
  join notification_private.notifications n on n.type_code = 'inventory.pos_deduction_pending' and n.status = 'open'
    and n.dedupe_key = 'receipt:' || r.id || ':stock' and n.subject_type = 'pos_receipt' and n.subject_id = r.id::text
  cross join lateral notification_private.manual_check_of(n.id, n.type_code, n.detail) c
  where r.id = any(p_receipt_ids) and c.dedupe_key = n.dedupe_key
    and r.inventory_deduction_shortage_detected_at <= c.checked_at
$$;
revoke all on function public.pos_inventory_confirmed_shortages_v1(bigint[]) from public, anon, authenticated;
grant execute on function public.pos_inventory_confirmed_shortages_v1(bigint[]) to service_role;

-- Everything else in the snapshot stays. Refuse a mismatched baseline.
do $patch$
declare change record; definition text := replace(pg_get_functiondef('public.pos_inventory_work_snapshot_v1()'::regprocedure), E'\r\n', E'\n');
begin
  for change in select * from (values
    ($old$      receipt_work,
$old$, $new$      receipt_work, inventory_deduction_auto_eligible_at,
$new$),
    ($old$    'inventoryRows', coalesce((select jsonb_agg(i order by i.id) from items i), '[]'))
$old$, $new$    'inventoryRows', coalesce((select jsonb_agg(i order by i.id) from items i), '[]'),
    'confirmedShortages', public.pos_inventory_confirmed_shortages_v1(array(select id from bounded)))
$new$)
  ) v(old_text, new_text) loop
    if array_length(string_to_array(definition, change.old_text), 1) is distinct from 2 then
      raise exception '11-A baseline mismatch: %', left(btrim(change.old_text), 60);
    end if;
    definition := replace(definition, change.old_text, change.new_text);
  end loop;
  execute definition;
end $patch$;

commit;
