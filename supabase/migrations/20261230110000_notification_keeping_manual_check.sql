-- BABA-NOTIFICATION-UI-QA-KEEPING-01: a BAR keeping notification can be confirmed by hand, like a ledger review or a POS
-- shortage (20261224084452). Requires 20261228134928 and 20261229072038 (applied, not edited). No new table, function,
-- API, grant, policy, recipient or push rule; existing functions are changed at one place each.
--
-- * A confirmation is about ONE occurrence (its notification) of ONE keeping with ONE expiry date (facts = both). It is
--   no resolution: the keeping, its expiry, detection, resolution and recurrence stay exactly as they are.
--     same keeping, date and occurrence found again, or time passing from "soon" to "expired" -> still confirmed;
--     another product name                                                                    -> still confirmed;
--     another expiry date inside the range                                                    -> unresolved again, no push;
--     extended out of the range and due again later, or another keeping                       -> a new notification.
-- * Who: owner and master, and for this type only the leader of BAR; always a present recipient under the policy in
--   force. The ledger and POS types stay with owner and master.
-- * The row, its occurrence and the keeping itself are read again when it is confirmed. Without a usable expiry date
--   there is nothing to confirm.
-- * notification_list_v1 takes one more filter, 'keeping_open', for the server of the BAR screen: every keeping
--   notification of this user whose work goes on, confirmed or not. The four filters of the center are unchanged, and
--   /api/notifications does not accept the new one.
-- The customer is neither read nor stored here.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table notification_private.manual_checks drop constraint manual_checks_type_code_check;
alter table notification_private.manual_checks add constraint manual_checks_type_code_check
  check (type_code in ('ledger.inventory_purchase_review','inventory.pos_deduction_pending','bar.keeping_expiry'));

-- Refuse a mismatched baseline.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('notification_private.is_manual_check_type(text)',
      $old$'inventory.pos_deduction_pending'),false)$old$,
      $new$'inventory.pos_deduction_pending','bar.keeping_expiry'),false)$new$),
    ('notification_private.manual_check_of(bigint,text,jsonb)',
      $old$  if not found or c.facts is distinct from p_detail->'facts' then return null; end if;$old$,
      $new$  if not found or c.facts is distinct from p_detail->'facts' then return null; end if;
  -- The keeping is due with another date already, and the open event has not been rewritten yet: not what was confirmed.
  if p_type = 'bar.keeping_expiry' and exists (select 1 from public.bar_keepings k
      join notification_private.notifications n on n.id = p_id and n.status = 'open'
      where k.id = (c.facts->>'keepingId')::bigint and k.status = 'active'
        and to_char(k.expires_at,'YYYY-MM-DD') is distinct from c.facts->>'expiresAt'
        and notification_private.keeping_expiry_due(k.expires_at,(now() at time zone 'Asia/Ho_Chi_Minh')::date)) then
    return null;
  end if;$new$),
    ('notification_private.event_detail(text,text,jsonb)',
      $old$    if p_type = 'inventory.pos_deduction_pending' then$old$,
      $new$    if p_type = 'bar.keeping_expiry' then
      -- The date of the text itself ("<product> · <date>"). "-" = no usable date: the facts are the text, never confirmed.
      select jsonb_build_object('source','keeping','keepingId',(p_payload->>'subjectId')::bigint,'expiresAt',x.d,
          'facts',case when x.d is null then v_text
            else jsonb_build_object('keepingId',(p_payload->>'subjectId')::bigint,'expiresAt',x.d) end)
        into v_detail
      from (select substring(split_part(p_payload->>'bodyKo',E'\n',1) from ' · ([0-9]{4}-[0-9]{2}-[0-9]{2})$') d) x;
    elsif p_type = 'inventory.pos_deduction_pending' then$new$),
    -- Another date or product inside the range: the facts change together with the text.
    ('notification_private.work_sync_one(text,bigint)',
      $old$body_ko = w.payload->>'bodyKo', body_vi = w.payload->>'bodyVi'
          where n.id = s.notification_id$old$,
      $new$body_ko = w.payload->>'bodyKo', body_vi = w.payload->>'bodyVi',
            detail = case when p_type = 'bar.keeping_expiry' then notification_private.event_detail(p_type,n.dedupe_key,w.payload || jsonb_build_object('subjectId',n.subject_id)) else n.detail end
          where n.id = s.notification_id$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$not in ('all', 'unread', 'open', 'resolved')$old$,
      $new$not in ('all', 'unread', 'open', 'resolved', 'keeping_open')$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$      and (p_filter <> 'unread' or r.read_at is null)$old$,
      $new$      and (p_filter <> 'unread' or r.read_at is null)
      and (p_filter <> 'keeping_open' or (n.type_code = 'bar.keeping_expiry' and n.status = 'open'))$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$v_actor.role in ('owner', 'master') and notification_private.is_manual_check_type(n.type_code)$old$,
      $new$notification_private.is_manual_check_type(n.type_code)
          and case when n.type_code = 'bar.keeping_expiry'
            then coalesce(n.detail->'facts' ? 'expiresAt', false) and (v_actor.role in ('owner', 'master') or (v_actor.role = 'leader' and v_actor.part = 'bar'))
            else v_actor.role in ('owner', 'master') end$new$),
    ('public.notification_manual_check_v1(bigint,bigint,text,text)',
      $old$if not found or v_actor.role is null or v_actor.role not in ('owner','master') then$old$,
      $new$if not found or (v_actor.role in ('owner','master')
      or (p_type_code = 'bar.keeping_expiry' and v_actor.role = 'leader' and v_actor.part = 'bar')) is not true then$new$),
    ('public.notification_manual_check_v1(bigint,bigint,text,text)',
      $old$  c := notification_private.manual_check_of(n.id,n.type_code,n.detail);$old$,
      $new$  if n.type_code = 'bar.keeping_expiry' then
    if not coalesce(n.detail->'facts' ? 'expiresAt',false) then return jsonb_build_object('status','unsupported_type'); end if;
    -- Still this occurrence, and the keeping as it is now. A change committed after this read rewrites the facts, so
    -- that the confirmation no longer counts.
    if not exists (select 1 from public.bar_keepings k
        join notification_private.work_subjects s on s.type_code = n.type_code and s.subject_id = k.id
          and s.active and s.state = 'created' and s.notification_id = n.id
        where k.id::text = n.subject_id and k.id = (n.detail->'facts'->>'keepingId')::bigint and k.status = 'active'
          and to_char(k.expires_at,'YYYY-MM-DD') = n.detail->'facts'->>'expiresAt'
          and notification_private.keeping_expiry_due(k.expires_at,(now() at time zone 'Asia/Ho_Chi_Minh')::date)) then
      return jsonb_build_object('status','version_conflict');
    end if;
  end if;
  c := notification_private.manual_check_of(n.id,n.type_code,n.detail);$new$)
  ) v(target,old_text,new_text) loop
    definition := replace(pg_get_functiondef(change.target::regprocedure),chr(13),'');
    if array_length(string_to_array(definition,replace(change.old_text,chr(13),'')),1) is distinct from 2 then
      raise exception 'KEEPING-01 baseline mismatch: % (%)',change.target,left(btrim(change.old_text),60);
    end if;
    execute replace(definition,replace(change.old_text,chr(13),''),replace(change.new_text,chr(13),''));
  end loop;
end $patch$;

-- Open keeping notifications written before this: their facts, from their own text. Nothing else of them changes.
update notification_private.notifications n set detail = notification_private.event_detail(n.type_code,n.dedupe_key,
    jsonb_build_object('subjectId',n.subject_id,'bodyKo',n.body_ko,'bodyVi',n.body_vi))
  where n.type_code = 'bar.keeping_expiry' and n.status = 'open' and n.detail is null;

commit;
