-- BABA-NOTIFICATION-UI-REFINE-01-A: ledger review notifications by audited business day, with what the run knew.
-- Requires 20261223111500, 20261224084452, 20261229202246, 20261230064200, 20261230110000 (applied, not edited).
-- Installing this publishes, resolves and rewrites nothing: no existing notification or case changes. No new public
-- function, grant, policy, type, recipient, push rule or schedule.
--
-- 1. public.notification_list_v1: when a page holds ledger review notifications (subject ledger_sheet_review), the
--    answer also has
--      related          the other notifications of the same business days that this user may see, whatever the filter or
--                       page, in the same form and through the same checks (the function calls itself once per 50)
--      relatedComplete  false = there are more than are listed
--    items, hasMore, nextBeforeId, the filters, the page size and the badge are as before; older apps ignore both keys.
--    The business day is the one the text begins with (the audited day), never the time of the event.
--
-- 2. ledger_sheet_review_publish(jsonb) accepts ONE more optional key of an item, for display only:
--      info { description, party, source, evidence, processing }          every part optional, none of them guessed
--        description  the sheet line in words, 1-200 characters
--        party        { kind: 'partner' | 'ledger_party', id }: the name is read here; an unknown id, or a name other
--                     than the one the relation leads to, is refused
--        source       reference of the sheet line, evidence [1-5 references]: file/tab revision, query or document
--        processing   { status, reason, note, attempts } of the automatic posting
--          failed        tried and refused     reason: auth timeout http_error unavailable rejected month_closed conflict other
--          unknown       tried, no answer      reason: timeout http_error unavailable no_response other
--          held          not finished on purpose, not_attempted  never tried
--                        reason: evidence_missing party_unverified amount_unclear ambiguous_match unsupported
--                                approval_required policy_hold other
--          note          1-200 characters, required for 'other'
--          attempts      [1-5 { at, result: failed | unknown, requestId and / or ref }], oldest first. Required for
--                        failed / unknown (the last one has that result), refused for not_attempted
--    A malformed part refuses the run as every malformed item does (info_...), before anything is written. info takes
--    no part in the decision: sourceKey, relation, compared, identity, balances, resolution and push are as before. A run
--    without it is accepted exactly as before. A part that is not sent again in the same round keeps its last value
--    (processing has the time it was confirmed, and ends with a newer compared.posting); a new round starts empty.
--    The balances a run already states in accounts are now kept with its cases: both sides, explained and unexplained
--    part as derived here; of a balance that was held only both sides and the reason.
--
-- 3. detail of these notifications also gets info, balances, attempt and entries (day, item or memo, party and net
--    amount of up to 10 related ledger entries, read from the ledger). They stay outside detail.facts, so a confirmation
--    by hand counts exactly as before. They are written with the text, never for past events.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table notification_private.ledger_sheet_review_cases add column info jsonb, add column balances jsonb;

-- Every text of ledger_sheet_review_body begins with the audited day.
create function notification_private.ledger_sheet_review_day(p_body text) returns text
language sql immutable set search_path = pg_catalog as $$
  select substring(p_body from '^([0-9]{4}-[0-9]{2}-[0-9]{2}) · ')
$$;

-- The days of a page are looked up by it instead of reading every ledger review ever written.
create index notifications_ledger_sheet_review_day_idx on notification_private.notifications (notification_private.ledger_sheet_review_day(body_ko))
  where type_code = 'ledger.inventory_purchase_review' and subject_type = 'ledger_sheet_review';

-- Validates info and returns what is kept. Raises SR001 like the rest of a malformed item.
create function notification_private.ledger_sheet_review_info(p_info jsonb,p_compared jsonb,p_confirmed timestamptz,p_party text) returns jsonb
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  c_ref constant text := '^[A-Za-z0-9][A-Za-z0-9:_./-]{7,199}$';
  v_processing jsonb := p_info->'processing'; v_status text; v_name text; v_attempt jsonb; v_at timestamptz; v_last timestamptz;
begin
  if jsonb_typeof(p_info) is distinct from 'object' or p_info = '{}'::jsonb
      or exists (select 1 from jsonb_object_keys(p_info) k where k not in ('description','party','source','evidence','processing')) then
    raise exception using errcode = 'SR001', message = 'info';
  end if;
  if p_info ? 'description' and (jsonb_typeof(p_info->'description') <> 'string' or char_length(p_info->>'description') > 200
      or p_info->>'description' !~ '^\S(.*\S)?$' or p_info->>'description' ~ '[[:cntrl:]]') then
    raise exception using errcode = 'SR001', message = 'info_description';
  end if;
  if p_info ? 'party' then
    if jsonb_typeof(p_info->'party') <> 'object' or exists (select 1 from jsonb_object_keys(p_info->'party') k where k not in ('kind','id'))
        or coalesce(p_info->'party'->>'id','') !~ '^[1-9][0-9]{0,15}$' then
      raise exception using errcode = 'SR001', message = 'info_party';
    end if;
    -- The same name as ledger_sheet_review_relation gives.
    if p_info->'party'->>'kind' = 'partner' then
      select coalesce(lp.name,bp.name) into v_name from public.business_partners bp
        left join public.business_partner_ledger_parties m on m.business_partner_id = bp.id
        left join public.ledger_parties lp on lp.id = m.ledger_party_id where bp.id = (p_info->'party'->>'id')::bigint;
    elsif p_info->'party'->>'kind' = 'ledger_party' then
      select lp.name into v_name from public.ledger_parties lp where lp.id = (p_info->'party'->>'id')::bigint;
    end if;
    if v_name is null or v_name <> p_party then raise exception using errcode = 'SR001', message = 'info_party'; end if;
  end if;
  if p_info ? 'source' and (jsonb_typeof(p_info->'source') <> 'string' or p_info->>'source' !~ c_ref) then
    raise exception using errcode = 'SR001', message = 'info_source';
  end if;
  if p_info ? 'evidence' and not coalesce(case when jsonb_typeof(p_info->'evidence') = 'array' then jsonb_array_length(p_info->'evidence') between 1 and 5
      and not exists (select 1 from jsonb_array_elements(p_info->'evidence') e where jsonb_typeof(e) <> 'string' or e#>>'{}' !~ c_ref) end,false) then
    raise exception using errcode = 'SR001', message = 'info_evidence';
  end if;

  if p_info ? 'processing' then
    v_status := case when jsonb_typeof(v_processing) = 'object' then v_processing->>'status' end;
    if not coalesce(case v_status
          when 'failed' then v_processing->>'reason' in ('auth','timeout','http_error','unavailable','rejected','month_closed','conflict','other')
          when 'unknown' then v_processing->>'reason' in ('timeout','http_error','unavailable','no_response','other')
          when 'held' then v_processing->>'reason' in ('evidence_missing','party_unverified','amount_unclear','ambiguous_match','unsupported','approval_required','policy_hold','other')
          when 'not_attempted' then v_processing->>'reason' in ('evidence_missing','party_unverified','amount_unclear','ambiguous_match','unsupported','approval_required','policy_hold','other')
          end,false)
        or exists (select 1 from jsonb_object_keys(v_processing) k where k not in ('status','reason','note','attempts'))
        or (v_processing->>'reason' = 'other' and not v_processing ? 'note')
        or (v_processing ? 'note' and (jsonb_typeof(v_processing->'note') <> 'string' or char_length(v_processing->>'note') > 200
          or v_processing->>'note' !~ '^\S(.*\S)?$' or v_processing->>'note' ~ '[[:cntrl:]]'))
        -- The compared posting result says the same.
        or (p_compared->'posting'->>'app' in ('failed','unknown') and v_status <> p_compared->'posting'->>'app')
        or (p_compared->'posting'->>'app' = 'done' and v_status in ('failed','unknown','not_attempted')) then
      raise exception using errcode = 'SR001', message = 'info_processing';
    end if;
    if (v_status in ('failed','unknown') and not v_processing ? 'attempts') or (v_status = 'not_attempted' and v_processing ? 'attempts')
        or (v_processing ? 'attempts' and not coalesce(case when jsonb_typeof(v_processing->'attempts') = 'array'
          then jsonb_array_length(v_processing->'attempts') between 1 and 5 end,false)) then
      raise exception using errcode = 'SR001', message = 'info_attempts';
    end if;
    for v_attempt in select value from jsonb_array_elements(coalesce(v_processing->'attempts','[]')) loop
      v_at := case when jsonb_typeof(v_attempt) = 'object' then notification_private.ledger_sheet_review_time(v_attempt->'at') end;
      if v_at is null or v_at > p_confirmed or v_at < v_last or coalesce(v_attempt->>'result','') not in ('failed','unknown')
          or exists (select 1 from jsonb_object_keys(v_attempt) k where k not in ('at','result','requestId','ref'))
          or not v_attempt ?| array['requestId','ref']
          or (v_attempt ? 'requestId' and coalesce(v_attempt->>'requestId','') !~ '^[A-Za-z0-9][A-Za-z0-9:_.-]{15,199}$')
          or (v_attempt ? 'ref' and coalesce(v_attempt->>'ref','') !~ c_ref) then
        raise exception using errcode = 'SR001', message = 'info_attempts';
      end if;
      -- The ledger has the entry of this request: it did not fail.
      if notification_private.ledger_sheet_review_request_entry(v_attempt->>'requestId') is not null then
        raise exception using errcode = 'SR001', message = 'info_attempt_succeeded';
      end if;
      v_last := v_at;
    end loop;
    if v_status in ('failed','unknown') and v_attempt->>'result' <> v_status then
      raise exception using errcode = 'SR001', message = 'info_attempts';
    end if;
    v_processing := v_processing || jsonb_build_object('at',p_confirmed);
  end if;
  return p_info || jsonb_strip_nulls(jsonb_build_object('party',case when v_name is not null then p_info->'party' || jsonb_build_object('name',v_name) end,
    'processing',v_processing));
end $$;

-- What the window shows beside the facts. Display data only: whatever fails here leaves the facts as they are.
create function notification_private.ledger_sheet_review_extra(p_case notification_private.ledger_sheet_review_cases) returns jsonb
language plpgsql stable set search_path = pg_catalog, public as $$
declare v_entries jsonb;
begin
  if (p_case).kind = 'transaction' and cardinality((p_case).entries) > 0 then
    select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',t.id,'date',t.business_date,
        'ko',left(coalesce(nullif(btrim(t.source_snapshot->>'item_name'),''),nullif(btrim(t.memo),'')),200),
        'vi',left(coalesce(nullif(btrim(t.source_snapshot->>'item_name_vi'),''),nullif(btrim(t.memo),'')),200),
        'party',left(lp.name,120),'amount',notification_private.ledger_sheet_review_facts('ledger_transaction',array[t.id])->'amount')) order by t.id)
      into v_entries
      from (select e.id from unnest((p_case).entries) e(id) order by e.id limit 10) e
      join public.ledger_transactions t on t.id = e.id left join public.ledger_parties lp on lp.id = t.party_id;
  end if;
  return jsonb_strip_nulls(jsonb_build_object('info',(p_case).info,'balances',(p_case).balances,
    'attempt',case when 'posting' = any(notification_private.ledger_sheet_review_diffs((p_case).compared)) then (p_case).attempt end,
    'entries',v_entries,'entryCount',case when v_entries is not null then cardinality((p_case).entries) end));
exception when others then return '{}'::jsonb;
end $$;

-- Everything else in these functions stays. Refuse a mismatched baseline.
do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('notification_private.ledger_sheet_review_item(jsonb,date,date,timestamptz)','df7b52b229867df0002ae8c8ad7cb9af'),
    ('notification_private.ledger_sheet_review_publish(jsonb)','0f54a70a36e6980ea93d795432b65a99'),
    ('notification_private.ledger_sheet_review_detail(notification_private.ledger_sheet_review_cases)','b02abe46489b7c3def2d9401b94f8169')
  ) v(target,body) loop
    if (select md5(replace(p.prosrc,chr(13),'')) from pg_proc p where p.oid = change.target::regprocedure) <> change.body then
      raise exception 'UI-REFINE-01-A baseline mismatch: %', change.target;
    end if;
  end loop;
  for change in select * from (values
    ('notification_private.ledger_sheet_review_item(jsonb,date,date,timestamptz)',
      $old$'sheetAccount','attempt','change','removedRef')) then$old$,
      $new$'sheetAccount','attempt','change','removedRef','info')) then$new$),
    ('notification_private.ledger_sheet_review_item(jsonb,date,date,timestamptz)',
      $old$    || jsonb_build_object('compared',v_compared);$old$,
      $new$    || jsonb_build_object('compared',v_compared) || case when p_item ? 'info' then jsonb_build_object('info',
      notification_private.ledger_sheet_review_info(p_item->'info',v_compared,v_confirmed,v_party)) else '{}'::jsonb end;$new$),
    ('notification_private.ledger_sheet_review_publish(jsonb)',
      $old$v_unknown boolean := false; v_balance numeric;$old$,
      $new$v_unknown boolean := false; v_balance numeric; v_new boolean;$new$),
    -- The balance as it was compared; the split only when it was proven.
    ('notification_private.ledger_sheet_review_publish(jsonb)',
      $old$'sheet',v_s->'sheet','app',v_s->'app','residual',v_gap))));$old$,
      $new$'sheet',v_s->'sheet','app',v_s->'app','residual',v_gap),
      'balance',jsonb_build_object('account',v_s->>'code','sheet',v_s->'sheet','app',v_balance,'reason',v_reason,'through',v_to,'at',v_finished,
        'explained',case when v_reason is null then v_s->'explained' end,'residual',case when v_reason is null then v_gap end))));$new$),
    ('notification_private.ledger_sheet_review_publish(jsonb)',
      $old$        v_status := null; v_fact := null;$old$,
      $new$        v_status := null; v_fact := null; v_new := c.active is not true;$new$),
    ('notification_private.ledger_sheet_review_publish(jsonb)',
      $old$        if v_status is null then
          -- The purchase or the entry itself$old$,
      $new$        if v_status is null or v_status = 'disabled' then
          -- Display data of this round, beside the decision.
          update notification_private.ledger_sheet_review_cases x set
            info = nullif(case when v_new then '{}' when o->'compared' ? 'posting' then coalesce(x.info,'{}') - 'processing'
              else coalesce(x.info,'{}') end || coalesce(o->'info','{}'),'{}'),
            balances = (select jsonb_agg(b.v order by b.v->>'account') from (
              select a->'balance' v from jsonb_array_elements(v_all) a where a->>'kind' = 'account' and a->'balance'->>'account' = any(y.codes)
              union all
              select k from jsonb_array_elements(case when v_new then '[]' else coalesce(x.balances,'[]') end) k where k->>'account' = any(y.codes)
                and not exists (select 1 from jsonb_array_elements(v_all) a where a->>'kind' = 'account' and a->'balance'->>'account' = k->>'account')) b)
            from (select case when c.kind = 'account' then array[c.compared->>'account'] when c.kind = 'transaction' then
              string_to_array(concat_ws('>',c.sheet_account,c.compared->'account'->>'sheet',c.compared->'account'->>'app'),'>') end codes) y
            where x.id = c.id returning x.* into c;
        end if;
        if v_status is null then
          -- The purchase or the entry itself$new$),
    ('notification_private.ledger_sheet_review_detail(notification_private.ledger_sheet_review_cases)',
      $old$          from unnest(notification_private.ledger_sheet_review_diffs((p_case).compared)) d)) end)$old$,
      $new$          from unnest(notification_private.ledger_sheet_review_diffs((p_case).compared)) d)) end)
    || notification_private.ledger_sheet_review_extra(p_case)$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$v_items jsonb; v_has_more boolean;$old$,
      $new$v_items jsonb; v_has_more boolean;
  v_days text[]; v_related jsonb; v_page jsonb; v_before bigint;$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$  if coalesce(p_filter, '') not in ('all', 'unread', 'open', 'resolved', 'keeping_open')$old$,
      $new$  -- Of this function itself, for the days of a page; no screen or API sends it.
  if p_filter ~ '^ledger_days:[0-9]{4}-[0-9]{2}-[0-9]{2}(,[0-9]{4}-[0-9]{2}-[0-9]{2}){0,49}$' then v_days := string_to_array(substr(p_filter, 13), ','); end if;
  if (v_days is null and coalesce(p_filter, '') not in ('all', 'unread', 'open', 'resolved', 'keeping_open'))$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$      and (p_filter <> 'keeping_open' or (n.type_code = 'bar.keeping_expiry' and n.status = 'open'))$old$,
      $new$      and (p_filter <> 'keeping_open' or (n.type_code = 'bar.keeping_expiry' and n.status = 'open'))
      and (v_days is null or (n.type_code = 'ledger.inventory_purchase_review' and n.subject_type = 'ledger_sheet_review'
        and notification_private.ledger_sheet_review_day(n.body_ko) = any(v_days)))$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$  return jsonb_build_object('status', 'ok', 'items', v_items, 'hasMore', v_has_more,$old$,
      $new$  if v_days is null then
    -- The rest of the audited business days on this page.
    select array_agg(distinct x.d) into v_days from (select notification_private.ledger_sheet_review_day(i->>'bodyKo') d from jsonb_array_elements(v_items) i
      where i->>'typeCode' = 'ledger.inventory_purchase_review' and i->>'subjectType' = 'ledger_sheet_review') x where x.d is not null;
    v_related := '[]'::jsonb;
    if v_days is not null then
      for v_round in 1..6 loop
        v_page := public.notification_list_v1(p_actor_user_id, 'ledger_days:' || array_to_string(v_days, ','), v_before, 50);
        select v_related || coalesce(jsonb_agg(i.v order by i.n), '[]'::jsonb) into v_related from jsonb_array_elements(v_page->'items') with ordinality i(v, n)
          where not exists (select 1 from jsonb_array_elements(v_items) o where o->'id' = i.v->'id');
        v_before := (v_page->>'nextBeforeId')::bigint;
        exit when v_before is null;
      end loop;
    end if;
  end if;
  return case when v_related is null then '{}'::jsonb else jsonb_build_object('related', v_related, 'relatedComplete', v_before is null) end
    || jsonb_build_object('status', 'ok', 'items', v_items, 'hasMore', v_has_more,$new$)
  ) v(target,old_text,new_text) loop
    definition := replace(pg_get_functiondef(change.target::regprocedure),chr(13),'');
    if array_length(string_to_array(definition,replace(change.old_text,chr(13),'')),1) is distinct from 2 then
      raise exception 'UI-REFINE-01-A baseline mismatch: % (%)', change.target, left(btrim(change.old_text),60);
    end if;
    execute replace(definition,replace(change.old_text,chr(13),''),replace(change.new_text,chr(13),''));
  end loop;
end
$patch$;

revoke all on function notification_private.ledger_sheet_review_day(text),
  notification_private.ledger_sheet_review_info(jsonb,jsonb,timestamptz,text),
  notification_private.ledger_sheet_review_extra(notification_private.ledger_sheet_review_cases)
from public,anon,authenticated,service_role;

commit;
