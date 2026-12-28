begin;

create or replace function public.reservation_inbox_list_v1(
  p_actor_user_id bigint, p_statuses text[], p_business_date_from date, p_business_date_to date,
  p_limit integer default 100
) returns jsonb language plpgsql stable security definer set search_path = pg_catalog, public as $$
begin
  if not reservation_private.can(reservation_private.actor_role(p_actor_user_id), 'manage') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if p_business_date_from is null or p_business_date_to is null or p_business_date_to < p_business_date_from
     or p_business_date_to - p_business_date_from > 92 then
    return jsonb_build_object('status', 'invalid_input');
  end if;

  return jsonb_build_object('status', 'ok', 'items', coalesce((
    with page as materialized (
      select i.id, i.business_date, i.status, i.quarantine_reason, i.message_at, i.received_at,
        i.delivery_count, i.payload_mismatch_count, i.reprocess_count, i.pii_purged_at, i.message_text
      from reservation_private.inbox i
      where i.business_date between p_business_date_from and p_business_date_to
        and (p_statuses is null or i.status = any(p_statuses))
      order by i.business_date desc, i.id desc
      limit least(greatest(coalesce(p_limit, 100), 1), 500)
    )
    select jsonb_agg(jsonb_build_object(
      'id', i.id, 'status', i.status, 'quarantineReason', i.quarantine_reason,
      'messageAt', i.message_at, 'receivedAt', i.received_at, 'businessDate', i.business_date,
      'deliveryCount', i.delivery_count, 'payloadMismatchCount', i.payload_mismatch_count,
      'reprocessCount', i.reprocess_count, 'piiPurged', i.pii_purged_at is not null,
      'reservationIds', case when r.id is null then '[]'::jsonb else jsonb_build_array(r.id) end,
      -- Existing parser input stays server-side. No raw payload, sender or notes are read here.
      'messageText', case when i.status = 'received' and i.pii_purged_at is null and r.id is null
                         then i.message_text end,
      'reservationSummary', case
        when i.status <> 'linked' or i.pii_purged_at is not null or r.id is null then null
        when r.pii_purged_at is not null then jsonb_build_object('piiPurged', true)
        else jsonb_build_object(
          'customerName', r.customer_name, 'reservedAt', r.reserved_at, 'businessDate', r.business_date,
          'partySize', r.party_size, 'status', r.status,
          'tableIds', coalesce((
            select jsonb_agg(l.table_id order by l.table_id)
            from reservation_private.reservation_table_links l
            where l.reservation_id = r.id and l.released_at is null
          ), '[]'::jsonb))
      end
    ) order by i.business_date desc, i.id desc)
    from page i
    left join reservation_private.reservations r on r.source_inbox_id = i.id
  ), '[]'::jsonb));
end $$;

commit;
