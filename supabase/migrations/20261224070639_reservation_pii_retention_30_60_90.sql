-- Change only the retention thresholds for the existing reservation PII purge.

create or replace function public.reservation_purge_expired_pii_v1(p_actor_user_id bigint, p_now timestamptz, p_dry_run boolean)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_now timestamptz := coalesce(p_now, now());
  v_inbox bigint[]; v_res bigint[]; v_id bigint;
begin
  if not reservation_private.can(reservation_private.actor_role(p_actor_user_id), 'purge') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if v_now > now() then return jsonb_build_object('status', 'invalid_input'); end if;

  select coalesce(array_agg(i.id order by i.id), '{}') into v_inbox from reservation_private.inbox i
  where i.pii_purged_at is null and (
    (i.status in ('linked', 'dismissed') and i.received_at < v_now - interval '30 days') or
    (i.status in ('received', 'quarantined') and i.received_at < v_now - interval '60 days'));
  select coalesce(array_agg(r.id order by r.id), '{}') into v_res from reservation_private.reservations r
  where r.pii_purged_at is null and r.status in ('completed', 'cancelled', 'no_show')
    and r.business_date < reservation_private.business_date(v_now) - 90;

  if not coalesce(p_dry_run, true) then
    update reservation_private.inbox set chat_id = null, message_id = null, sender_id = null, sender_name = null,
      message_text = null, raw_payload = null, raw_body = null, review_note = null, pii_purged_at = now()
    where id = any(v_inbox);
    update reservation_private.reservations set customer_name = '-', customer_contact = null, note = null,
      cancel_reason = case when status = 'cancelled' then '-' else null end, pii_purged_at = now()
    where id = any(v_res);
    update reservation_private.reservation_table_links set release_reason = null
    where reservation_id = any(v_res);
    foreach v_id in array v_inbox loop
      perform reservation_private.log_event(null, v_id, 'pii_purged', null, null, '{}'::jsonb, p_actor_user_id);
    end loop;
    foreach v_id in array v_res loop
      perform reservation_private.log_event(v_id, null, 'pii_purged', null, null, '{}'::jsonb, p_actor_user_id);
    end loop;
  end if;
  return jsonb_build_object('status', 'ok', 'dryRun', coalesce(p_dry_run, true),
    'inboxCount', cardinality(v_inbox), 'reservationCount', cardinality(v_res));
end $$;
