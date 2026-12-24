-- BABA-NOTIFICATION-10E-UI: an owner/master confirms ("처리 완료") a ledger review or POS shortage notification in
-- the notification center, and the facts its card shows are kept with the notification.
--
-- 1. notifications.detail: what the card and the detail window show beyond the stored text, taken when the event is
--    written (account codes and names, area, POS table, every short item). Optional: a missing value is shown as
--    unknown, and a problem while reading it never blocks the event.
-- 2. manual_checks: append-only record that an administrator confirmed ONE notification with the facts it had then.
--    It is NOT a resolution. notifications.status, the occurrence, its dedupe key/generation, the ledger case, the
--    receipt and the pushes are untouched, so detection, automatic resolution and recurrence work as before:
--      - the same open event is found again    -> the same notification, still confirmed, nothing new;
--      - the source problem ends              -> notification_resolve_v1 as before;
--      - it happens again later               -> a new notification, not confirmed;
--      - the facts of the open event change (another difference or cause) -> unresolved again, no new push.
-- 3. The list, the badge and the push icon badge treat a confirmed open notification as handled.
-- No other type, policy, recipient, push rule, schedule or business function changes. The type list is fixed here.
begin;
set local lock_timeout = '5s';

alter table notification_private.notifications add column detail jsonb
  constraint notifications_detail_check check (detail is null or (jsonb_typeof(detail) = 'object' and pg_column_size(detail) <= 32768));

create table notification_private.manual_checks (
  notification_id bigint not null references notification_private.notifications(id),
  revision integer not null check (revision >= 1),
  type_code text not null references notification_private.types(code)
    check (type_code in ('ledger.inventory_purchase_review','inventory.pos_deduction_pending')),
  dedupe_key text not null,
  subject_type text,
  subject_id text,
  facts jsonb,
  body_ko text,
  actor_user_id bigint not null references public.users(id),
  actor_name text not null,
  checked_at timestamptz not null default now(),
  primary key (notification_id, revision)
);
comment on table notification_private.manual_checks is
  'Administrator confirmations of a notification (append-only). Not a source resolution.';
alter table notification_private.manual_checks enable row level security;
revoke all on notification_private.manual_checks from public, anon, authenticated, service_role;

create function notification_private.reject_manual_check_mutation() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'notification manual_checks is append-only' using errcode = '42501';
end $$;
create trigger manual_checks_append_only before update or delete on notification_private.manual_checks
  for each row execute function notification_private.reject_manual_check_mutation();
create trigger manual_checks_no_truncate before truncate on notification_private.manual_checks
  for each statement execute function notification_private.reject_manual_check_mutation();

create function notification_private.is_manual_check_type(p_type text) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select coalesce(p_type in ('ledger.inventory_purchase_review','inventory.pos_deduction_pending'),false)
$$;

-- The latest confirmation counts only while the event still has the facts that were confirmed.
create function notification_private.manual_check_of(p_id bigint, p_type text, p_detail jsonb)
returns notification_private.manual_checks
language plpgsql stable set search_path = pg_catalog as $$
declare c notification_private.manual_checks;
begin
  if not notification_private.is_manual_check_type(p_type) then return null; end if;
  select * into c from notification_private.manual_checks m where m.notification_id = p_id order by m.revision desc limit 1;
  if not found or c.facts is distinct from p_detail->'facts' then return null; end if;
  return c;
end $$;

-- What the administrator saw: a window opened before the event changed cannot confirm the changed one.
create function notification_private.manual_check_version(p_id bigint, p_key text, p_body text, p_detail jsonb) returns text
language sql immutable set search_path = pg_catalog as $$
  select md5(concat_ws('|',p_id::text,p_key,coalesce(p_body,''),coalesce((p_detail->'facts')::text,'')))
$$;

-- facts = the differences themselves. A balance or failed check goes on for days with new dates and balances:
-- only its unexplained amount, or its step and reason, make it another problem.
create function notification_private.ledger_sheet_review_detail(p_case notification_private.ledger_sheet_review_cases) returns jsonb
language sql stable set search_path = pg_catalog, public as $$
  select jsonb_build_object('source','sheet','kind',(p_case).kind,'area',(p_case).area,'date',(p_case).date_to,'party',(p_case).party_name,
    'account',a.pair,
    'accountNames',(select jsonb_object_agg(f.code,f.display_name) from public.ledger_fund_accounts f
      where f.code = any(string_to_array(concat_ws('>',a.pair->>'sheet',a.pair->>'app'),'>'))),
    'facts',case (p_case).kind
      when 'account' then jsonb_build_object('account',(p_case).compared->'account','residual',(p_case).compared->'residual')
      when 'check' then jsonb_build_object('step',(p_case).compared->'step','reason',(p_case).compared->'reason')
      else (select jsonb_object_agg(d,(p_case).compared->d) from unnest(notification_private.ledger_sheet_review_diffs((p_case).compared)) d) end)
  from (select case
      when (p_case).kind = 'account' then jsonb_build_object('sheet',(p_case).compared->>'account','app',(p_case).compared->>'account')
      when (p_case).kind = 'transaction' and (p_case).compared ? 'account' then (p_case).compared->'account'
      when (p_case).kind = 'transaction' and (p_case).sheet_account is not null
        then jsonb_build_object('sheet',(p_case).sheet_account,'app',(p_case).sheet_account) end pair) a
$$;

create function notification_private.event_detail(p_type text, p_key text, p_payload jsonb) returns jsonb
language plpgsql stable set search_path = pg_catalog, public as $$
declare v_id bigint; v_detail jsonb;
begin
  if not notification_private.is_manual_check_type(p_type) or coalesce(p_payload->>'subjectId','') !~ '^[1-9][0-9]{0,15}$' then return null; end if;
  v_id := (p_payload->>'subjectId')::bigint;
  if p_type = 'inventory.pos_deduction_pending' then
    if p_payload->>'subjectType' is distinct from 'pos_receipt' then return null; end if;
    -- Every short item as the writer saw it; an entry without a name or an amount is not shown.
    select jsonb_build_object('source','pos','table',(select nullif(btrim(r.table_name),'') from public.pos_sales_receipts r where r.id = v_id),
      'items',(select jsonb_agg(jsonb_build_object('name',left(t->>'name',80),'unit',left(t->>'unit',20),'shortage',t->'shortage') order by n)
        from jsonb_array_elements(case when jsonb_typeof(p_payload->'inventoryTargets') = 'array' then p_payload->'inventoryTargets' else '[]' end)
          with ordinality x(t,n)
        where n <= 100 and jsonb_typeof(t->'name') = 'string' and jsonb_typeof(t->'shortage') = 'number')) into v_detail;
  elsif p_payload->>'subjectType' = 'ledger_sheet_review' then
    select notification_private.ledger_sheet_review_detail(c) into v_detail from notification_private.ledger_sheet_review_cases c
      where c.id = v_id and notification_private.ledger_sheet_review_key(c.id,c.generation) = p_key;
  end if;
  return case when pg_column_size(v_detail) <= 32768 then v_detail end;
exception when others then
  return null; -- display data only: the event itself is never lost for it
end $$;

create function public.notification_manual_check_v1(p_actor_user_id bigint, p_notification_id bigint, p_type_code text, p_version text)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public set lock_timeout = '2s' as $$
declare v_actor record; n notification_private.notifications; c notification_private.manual_checks; v_visible boolean; v_done boolean := false;
begin
  select * into v_actor from notification_private.actor(p_actor_user_id);
  if not found or v_actor.role is null or v_actor.role not in ('owner','master') then return jsonb_build_object('status','forbidden'); end if;
  if p_notification_id is null or p_notification_id < 1 or p_type_code is null or coalesce(p_version,'') !~ '^[0-9a-f]{32}$' then
    return jsonb_build_object('status','invalid_input');
  end if;
  -- The same row notification_resolve_v1 and a new observation lock: one of them is decided first.
  select * into n from notification_private.notifications where id = p_notification_id for update;
  select notification_private.can_see(t.access_roles,p.enabled,p.in_app_enabled,p.rules,v_actor.id,v_actor.role,v_actor.part) into v_visible
    from notification_private.recipients r
    join notification_private.types t on t.code = n.type_code
    join notification_private.policies p on p.type_code = n.type_code
    where r.notification_id = n.id and r.user_id = v_actor.id
      and notification_private.pos_inventory_event_allowed(n.id,n.type_code,v_actor.role,v_actor.part);
  if not coalesce(v_visible,false) then return jsonb_build_object('status','not_found'); end if;
  if n.type_code <> p_type_code or not notification_private.is_manual_check_type(n.type_code) then
    return jsonb_build_object('status','unsupported_type');
  end if;
  if n.status <> 'open' then return jsonb_build_object('status','already_resolved'); end if;
  c := notification_private.manual_check_of(n.id,n.type_code,n.detail);
  if c.notification_id is not null then
    v_done := true; -- a second click or another administrator: the first record stays
  elsif p_version <> notification_private.manual_check_version(n.id,n.dedupe_key,n.body_ko,n.detail) then
    return jsonb_build_object('status','version_conflict');
  else
    insert into notification_private.manual_checks(notification_id,revision,type_code,dedupe_key,subject_type,subject_id,facts,body_ko,actor_user_id,actor_name)
      select n.id,coalesce((select max(m.revision) from notification_private.manual_checks m where m.notification_id = n.id),0) + 1,
        n.type_code,n.dedupe_key,n.subject_type,n.subject_id,n.detail->'facts',n.body_ko,u.id,
        coalesce(nullif(btrim(u.name),''),nullif(btrim(u.full_name),''),nullif(btrim(u.username),''),'#' || u.id)
      from public.users u where u.id = v_actor.id
      returning * into c;
  end if;
  return jsonb_build_object('status','ok','already',v_done,'check',jsonb_build_object('at',c.checked_at,'by',c.actor_name));
end $$;

-- The existing functions keep everything else. Refuse a mismatched baseline.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    -- Writer: the detail is stored with the text it belongs to.
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)',
      $old$      body_vi = case when p_payload ? 'bodyVi' then p_payload ->> 'bodyVi' else n.body_vi end
    where$old$,
      $new$      body_vi = case when p_payload ? 'bodyVi' then p_payload ->> 'bodyVi' else n.body_vi end,
      detail = coalesce(notification_private.event_detail(p_type_code, p_dedupe_key, p_payload), n.detail)
    where$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)',
      $old$body_ko, body_vi, subject_type, subject_id, href, policy_revision, occurred_at, pos_inventory_scope)$old$,
      $new$body_ko, body_vi, subject_type, subject_id, href, policy_revision, occurred_at, pos_inventory_scope, detail)$new$),
    ('public.notification_upsert_v2(text,text,jsonb,timestamptz)',
      $old$      notification_private.pos_inventory_scope(p_payload->'inventoryTargets'))$old$,
      $new$      notification_private.pos_inventory_scope(p_payload->'inventoryTargets'),
      notification_private.event_detail(p_type_code, p_dedupe_key, p_payload))$new$),
    -- List.
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$n.status, n.first_observed_at, n.last_observed_at, n.resolved_at, r.read_at
$old$,
      $new$case when ck.checked_at is null then n.status else 'resolved' end status,
      n.first_observed_at, n.last_observed_at, n.resolved_at, r.read_at,
      n.detail, ck.checked_at, ck.actor_name,
      case when n.status = 'open' and ck.checked_at is null and v_actor.role in ('owner', 'master') and notification_private.is_manual_check_type(n.type_code)
        then notification_private.manual_check_version(n.id, n.dedupe_key, n.body_ko, n.detail) end check_version
$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$    join notification_private.policies p on p.type_code = n.type_code
$old$,
      $new$    join notification_private.policies p on p.type_code = n.type_code
    cross join lateral notification_private.manual_check_of(n.id, n.type_code, n.detail) ck
$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$(p_filter not in ('open', 'resolved') or n.status = p_filter)$old$,
      $new$(p_filter not in ('open', 'resolved') or (n.status = 'open' and ck.checked_at is null) = (p_filter = 'open'))$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$'resolvedAt', resolved_at, 'readAt', read_at)$old$,
      $new$'resolvedAt', resolved_at, 'readAt', read_at, 'detail', detail, 'checkVersion', check_version,
      'check', case when checked_at is not null then jsonb_build_object('at', checked_at, 'by', actor_name) end)$new$),
    -- A leader keeps the fixed text without figures.
    ('notification_private.pos_inventory_event_item(jsonb,text)',
      $old$'subjectType', null, 'subjectId', null,$old$,
      $new$'subjectType', null, 'subjectId', null, 'detail', null,$new$),
    -- Badges.
    ('public.notification_unread_count_v1(bigint)',
      $old$where r.user_id = v_actor.id and n.status = 'open'$old$,
      $new$where r.user_id = v_actor.id and n.status = 'open'
      and (notification_private.manual_check_of(n.id, n.type_code, n.detail)).checked_at is null$new$),
    ('public.notification_push_claim_v1(bigint,integer,integer)',
      $old$where rr.user_id = a.id and nn.status = 'open'$old$,
      $new$where rr.user_id = a.id and nn.status = 'open'
          and (notification_private.manual_check_of(nn.id, nn.type_code, nn.detail)).checked_at is null$new$)
  ) v(target,old_text,new_text) loop
    definition := replace(pg_get_functiondef(change.target::regprocedure),E'\r\n',E'\n');
    if array_length(string_to_array(definition,change.old_text),1) is distinct from 2 then
      raise exception '10E-UI baseline mismatch: % (%)',change.target,left(btrim(change.old_text),60);
    end if;
    execute replace(definition,change.old_text,change.new_text);
  end loop;
end $patch$;

-- Existing notifications (display data only; text, status, times and history stay). A ledger case still in that very
-- occurrence describes it; for one that has moved on, the account stays unknown. A receipt keeps the table it was paid at.
update notification_private.notifications n set detail = notification_private.ledger_sheet_review_detail(c)
  from notification_private.ledger_sheet_review_cases c
  where n.type_code = 'ledger.inventory_purchase_review' and n.subject_type = 'ledger_sheet_review' and n.status = 'open'
    and c.active and c.notification_id = n.id and n.dedupe_key = notification_private.ledger_sheet_review_key(c.id,c.generation);
update notification_private.notifications n set detail = notification_private.event_detail(n.type_code,n.dedupe_key,
    jsonb_build_object('subjectType',n.subject_type,'subjectId',n.subject_id))
  where n.type_code = 'inventory.pos_deduction_pending';

revoke all on function notification_private.reject_manual_check_mutation(),notification_private.is_manual_check_type(text),
  notification_private.manual_check_of(bigint,text,jsonb),notification_private.manual_check_version(bigint,text,text,jsonb),
  notification_private.ledger_sheet_review_detail(notification_private.ledger_sheet_review_cases),
  notification_private.event_detail(text,text,jsonb)
from public,anon,authenticated,service_role;
revoke all on function public.notification_manual_check_v1(bigint,bigint,text,text) from public,anon,authenticated;
grant execute on function public.notification_manual_check_v1(bigint,bigint,text,text) to service_role;

commit;
