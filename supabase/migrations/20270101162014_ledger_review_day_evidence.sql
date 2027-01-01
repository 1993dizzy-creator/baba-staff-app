-- BABA-NOTIFICATION-UI-REFINE-01-A: ledger review notifications by audited business day, with what the run knew.
-- Requires 20261223111500, 20261224084452, 20261229202246, 20261230064200, 20261230110000 (applied, not edited).
-- Installing this publishes, resolves and rewrites nothing: no existing notification or case changes. No new public
-- function, grant, policy, type, recipient, push rule or schedule.
--
-- 1. public.notification_list_v1
--    * answers of the center also have ledgerDays: for every audited business day among the items of the page, the exact
--      numbers of ALL notifications of that day this user may see { date, open, total, severity, latestAt, changedAt },
--      resolved and confirmed by hand as everywhere else. One aggregate for the page, none when it holds no such day.
--    * filter 'ledger_day:YYYY-MM-DD' lists the notifications of one day with everything of their detail, newest first,
--      with the cursor and the page limit of this function. The screen asks for it when a day is opened.
--    items, hasMore, nextBeforeId, the four filters and the badge are as before; the new parts of the detail (3.) are only
--    in the answers for one day, so a list costs what it did. Older apps ignore ledgerDays.
--    The business day is the one the text begins with (the audited day), never the time of the event.
--
-- 2. ledger_sheet_review_publish(jsonb) accepts ONE more optional key of an item, for display only:
--      info { description, party, source, evidence, processing }          every part optional, none of them guessed
--        description  the sheet line in words, 1-200 characters
--        party        { kind: 'partner' | 'ledger_party', id }: the name is read here. Kept with its basis: 'app' = the
--                     ledger objects of the relation (or of the sourceKey) have this very party, by id; 'reported' = the
--                     APP has none to compare with, it is what the check read in the source. Another party than the
--                     APP's is refused, also one of the same name
--        source       reference of the sheet line, required with description or party; evidence [1-5 references]
--        processing   { status, reason, note, attempts } of the automatic posting
--          failed        tried and refused     reason: auth timeout http_error unavailable rejected month_closed conflict other
--          unknown       tried, no answer      reason: timeout http_error unavailable no_response other
--          held          not finished on purpose, not_attempted  never tried
--                        reason: evidence_missing party_unverified amount_unclear ambiguous_match unsupported
--                                approval_required policy_hold other
--          note          1-200 characters, required for 'other'
--          attempts      [1-5 { at, result: failed | unknown, requestId and / or ref }], oldest first. Required for
--                        failed / unknown (the last one has that result, and is the attempt of the item when it states a posting),
--                        refused for not_attempted
--    A malformed part refuses the run as every malformed item does (info_...), before anything is written. info takes
--    no part in the decision: sourceKey, relation, compared, identity, balances, resolution and push are as before. A run
--    without it is accepted exactly as before. Phone, account and card numbers do not belong into the texts (9 digits in a
--    row are refused).
--    What is kept belongs to one version of one sheet line (ledger_sheet_review_info_merge):
--      * a part not sent again in the same round keeps its last value; another fingerprint or a new round starts empty;
--        another relation drops the party;
--      * an incomplete run states only processing, and only of the same fingerprint and relation: what a complete run
--        established is not replaced;
--      * processing that contradicts the posting or the attempt the case has is not kept. It never stops the run or the
--        decision: the result of the item says infoIgnored;
--      * an earlier, different processing stays as 'previous', apart from the latest one.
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

-- Whose party it is, by id: every partner stands for its ledger party when it has one.
--   app       the ledger objects of the relation, or of a sourceKey that names one, have this party
--   conflict  they have another one
--   reported  there is no such object, or it has no party: nothing in the APP confirms or contradicts it
create function notification_private.ledger_sheet_review_party_basis(p_party jsonb,p_relation jsonb,p_key text) returns text
language sql stable set search_path = pg_catalog, public as $$
  with relation as (
    select case when p_relation is not null then p_relation->>'kind' else translate(k.m[1],'-','_') end kind,
      case when p_relation is not null then (p_relation->>'id')::bigint else k.m[2]::bigint end id
    from (select regexp_match(p_key,'^(inventory-log|ledger-transaction|payable):([1-9][0-9]{0,15})$') m) k
  ), objects as (
    select id from relation union select x::bigint from jsonb_array_elements_text(coalesce(p_relation->'also','[]')) x
  ), entries as (
    select t.id,t.party_id from relation r cross join objects o
      join public.ledger_transactions t on t.id in (o.id,notification_private.ledger_sheet_review_root(o.id)) where r.kind = 'ledger_transaction'
  ), parties as (
    select e.party_id ledger,null::bigint partner from entries e
    union all
    -- A payment: the debts it pays.
    select p.party_id,null from entries e join public.ledger_payable_allocations a on a.payment_transaction_id = e.id join public.ledger_payables p on p.id = a.payable_id
    union all
    select p.party_id,null from relation r join public.ledger_payables p on p.id = r.id where r.kind = 'payable'
    union all
    select null,coalesce(o.purchase_supplier_partner_id,l.purchase_supplier_partner_id) from relation r join public.inventory_logs l on l.id = r.id
      left join public.inventory_logs o on o.id = l.correction_of_inventory_log_id where r.kind = 'inventory_log'
    union all
    select null,r.id from relation r where r.kind = 'partner'
  ), own as (
    select case when p_party->>'kind' = 'ledger_party' then (p_party->>'id')::bigint end ledger,case when p_party->>'kind' = 'partner' then (p_party->>'id')::bigint end partner
  ), named as (
    select x.own,coalesce('ledger:' || coalesce(x.ledger,m.ledger_party_id),'partner:' || x.partner) who
    from (select true own,ledger,partner from own union all select false,ledger,partner from parties where ledger is not null or partner is not null) x
    left join public.business_partner_ledger_parties m on m.business_partner_id = x.partner
  )
  select case when not exists (select 1 from named where not own) then 'reported'
    when exists (select 1 from named a join named b on b.who = a.who where a.own and not b.own) then 'app' else 'conflict' end
$$;

create function notification_private.ledger_sheet_review_same_attempt(a jsonb,b jsonb) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select coalesce((a->>'at')::timestamptz = (b->>'at')::timestamptz and coalesce(a->>'requestId' = b->>'requestId',a->>'ref' = b->>'ref',false)
    and coalesce(a->>'requestId' = b->>'requestId',true) and coalesce(a->>'ref' = b->>'ref',true),false)
$$;

-- Validates info and returns what is kept. Raises SR001 like the rest of a malformed item.
create function notification_private.ledger_sheet_review_info(p_info jsonb,p_compared jsonb,p_confirmed timestamptz,p_attempt jsonb,p_relation jsonb,p_key text) returns jsonb
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  c_ref constant text := '^[A-Za-z0-9][A-Za-z0-9:_./-]{7,199}$';
  v_processing jsonb := p_info->'processing'; v_status text; v_name text; v_basis text; v_attempt jsonb; v_at timestamptz; v_last timestamptz;
begin
  if jsonb_typeof(p_info) is distinct from 'object' or p_info = '{}'::jsonb
      or exists (select 1 from jsonb_object_keys(p_info) k where k not in ('description','party','source','evidence','processing')) then
    raise exception using errcode = 'SR001', message = 'info';
  end if;
  if p_info ? 'description' and (jsonb_typeof(p_info->'description') <> 'string' or char_length(p_info->>'description') > 200
      or p_info->>'description' !~ '^\S(.*\S)?$' or p_info->>'description' ~ '[[:cntrl:]@]|[0-9]{9}') then
    raise exception using errcode = 'SR001', message = 'info_description';
  end if;
  if p_info ? 'party' then
    if jsonb_typeof(p_info->'party') <> 'object' or exists (select 1 from jsonb_object_keys(p_info->'party') k where k not in ('kind','id'))
        or coalesce(p_info->'party'->>'id','') !~ '^[1-9][0-9]{0,15}$' then
      raise exception using errcode = 'SR001', message = 'info_party';
    end if;
    if p_info->'party'->>'kind' = 'partner' then
      select coalesce(lp.name,bp.name) into v_name from public.business_partners bp
        left join public.business_partner_ledger_parties m on m.business_partner_id = bp.id
        left join public.ledger_parties lp on lp.id = m.ledger_party_id where bp.id = (p_info->'party'->>'id')::bigint;
    elsif p_info->'party'->>'kind' = 'ledger_party' then
      select lp.name into v_name from public.ledger_parties lp where lp.id = (p_info->'party'->>'id')::bigint;
    end if;
    v_basis := notification_private.ledger_sheet_review_party_basis(p_info->'party',p_relation,p_key);
    if v_name is null or v_basis = 'conflict' then raise exception using errcode = 'SR001', message = 'info_party'; end if;
  end if;
  if p_info ?| array['description','party'] and not p_info ? 'source' then raise exception using errcode = 'SR001', message = 'info_source'; end if;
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
          or v_processing->>'note' !~ '^\S(.*\S)?$' or v_processing->>'note' ~ '[[:cntrl:]@]|[0-9]{9}'))
        -- The compared posting result says the same.
        or (p_compared->'posting'->>'app' in ('failed','unknown') and v_status <> p_compared->'posting'->>'app')
        or p_compared->'posting'->>'app' = 'done' then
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
    if v_status in ('failed','unknown') and (v_attempt->>'result' <> v_status
        or (p_compared ? 'posting' and not notification_private.ledger_sheet_review_same_attempt(v_attempt,p_attempt))) then
      raise exception using errcode = 'SR001', message = 'info_attempts';
    end if;
    v_processing := v_processing || jsonb_build_object('at',p_confirmed);
  end if;
  return p_info || jsonb_strip_nulls(jsonb_build_object('party',case when v_name is not null then p_info->'party' || jsonb_build_object('name',v_name,'basis',v_basis) end,
    'processing',v_processing));
end $$;

-- What a case keeps of info: c = the case before this item, p_compared = what it has with it. Never refuses anything.
create function notification_private.ledger_sheet_review_info_merge(c notification_private.ledger_sheet_review_cases,o jsonb,p_compared jsonb,p_complete boolean) returns jsonb
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  v_open boolean := coalesce(c.active,false); v_kept jsonb := case when c.active then coalesce(c.info,'{}') else '{}' end;
  v_new jsonb := coalesce(o->'info','{}'); v_ignored text[] := '{}'; v_processing jsonb; v_last jsonb; v_prior jsonb; v_basis text; v_part text;
  v_posting text := p_compared->'posting'->>'app'; v_attempt jsonb := coalesce(o->'attempt',case when c.active then c.attempt end);
  v_same_relation boolean := not o ? 'relation' or o->'relation' is not distinct from c.relation;
begin
  if not p_complete then
    select coalesce(array_agg(k),'{}') into v_ignored from jsonb_object_keys(v_new) k
      where k <> 'processing' or (v_open and (o->>'fingerprint' is distinct from c.fingerprint or not v_same_relation));
    v_new := v_new - v_ignored;
  elsif v_open and o->>'fingerprint' is distinct from c.fingerprint then
    v_kept := '{}';
  elsif v_open and not v_same_relation then
    v_kept := v_kept - 'party';
  end if;
  v_processing := v_new->'processing'; v_new := v_new - 'processing'; v_prior := v_kept->'processing';

  if p_complete then
    foreach v_part in array array['kept','new'] loop
      continue when not (case v_part when 'new' then v_new else v_kept end) ? 'party';
      v_basis := notification_private.ledger_sheet_review_party_basis(case v_part when 'new' then v_new else v_kept end->'party',
        coalesce(o->'relation',case when v_open then c.relation end),o->>'key');
      if v_part = 'kept' then
        v_kept := case when v_basis = 'conflict' then v_kept - 'party' else jsonb_set(v_kept,'{party,basis}',to_jsonb(v_basis)) end;
      elsif v_basis = 'conflict' then
        v_new := v_new - 'party'; v_ignored := v_ignored || 'party'::text;
      else
        v_new := jsonb_set(v_new,'{party,basis}',to_jsonb(v_basis));
      end if;
    end loop;
  end if;
  v_kept := (v_kept || v_new) - 'processing';

  if v_processing is not null then
    v_last := v_processing->'attempts'->-1;
    if v_posting = 'done'
        or (v_processing->>'status' in ('failed','unknown') and v_posting <> v_processing->>'status')
        -- The case knows a later attempt, or another one at that time.
        or (v_last is not null and v_attempt is not null and ((v_last->>'at')::timestamptz < (v_attempt->>'at')::timestamptz
          or ((v_last->>'at')::timestamptz = (v_attempt->>'at')::timestamptz and not notification_private.ledger_sheet_review_same_attempt(v_last,v_attempt))))
        or (v_processing->>'status' = 'not_attempted' and (v_attempt is not null or v_prior ? 'attempts' or v_kept->'previous' ? 'attempts')) then
      v_ignored := v_ignored || 'processing'::text; v_processing := null;
    end if;
  end if;
  if v_processing is null and v_prior is not null and (not coalesce(o->'compared','{}') ? 'posting'
      or (v_prior->>'status' = v_posting and notification_private.ledger_sheet_review_same_attempt(v_prior->'attempts'->-1,v_attempt))) then
    v_processing := v_prior; -- nothing newer was said
  elsif v_prior is not null and (v_prior - 'at') is distinct from (v_processing - 'at') then
    v_kept := v_kept || jsonb_build_object('previous',v_prior);
  end if;
  return jsonb_build_object('info',nullif(v_kept || case when v_processing is null then '{}' else jsonb_build_object('processing',v_processing) end,'{}'),
    'ignored',case when v_ignored <> '{}' then to_jsonb(v_ignored) end);
end $$;

-- The exact numbers of some audited days for one user, who must have been read as the actor. Same visibility and same
-- meaning of resolved as notification_list_v1; its rules for other types do not concern this one.
create function notification_private.ledger_sheet_review_days(p_user bigint,p_role text,p_part text,p_days text[]) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(jsonb_build_object('date',y.day,'open',y.open,'total',y.total,'severity',case y.rank when 3 then 'urgent' when 2 then 'warning' when 1 then 'normal' end,
      'latestAt',y.latest,'changedAt',y.changed) order by y.day desc),'[]')
  from (
    select x.day,count(*) filter (where x.open) open,count(*) total,max(x.rank) filter (where x.open) rank,
      (array_agg(x.first_observed_at order by x.id desc))[1] latest,greatest(max(x.last_observed_at),max(x.resolved_at),max(x.checked_at)) changed
    from (
      select notification_private.ledger_sheet_review_day(n.body_ko) as day,n.id,n.first_observed_at,n.last_observed_at,n.resolved_at,k.checked_at,
        n.status = 'open' and k.checked_at is null as open,array_position(array['normal','warning','urgent'],n.severity) as rank
      from notification_private.notifications n
      join notification_private.recipients r on r.notification_id = n.id and r.user_id = p_user
      left join lateral (select m.checked_at from notification_private.manual_check_of(n.id,n.type_code,n.detail) m) k on n.status = 'open'
      where n.type_code = 'ledger.inventory_purchase_review' and n.subject_type = 'ledger_sheet_review'
        and notification_private.ledger_sheet_review_day(n.body_ko) = any(p_days)
    ) x group by x.day
  ) y
  where exists (select 1 from notification_private.types t join notification_private.policies p on p.type_code = t.code
    where t.code = 'ledger.inventory_purchase_review' and notification_private.can_see(t.access_roles,p.enabled,p.in_app_enabled,p.rules,p_user,p_role,p_part))
$$;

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
      notification_private.ledger_sheet_review_info(p_item->'info',v_compared,v_confirmed,v_attempt,p_item->'relation',v_key)) else '{}'::jsonb end;$new$),
    ('notification_private.ledger_sheet_review_publish(jsonb)',
      $old$v_unknown boolean := false; v_balance numeric;$old$,
      $new$v_unknown boolean := false; v_balance numeric;
  v_before notification_private.ledger_sheet_review_cases; v_info jsonb;$new$),
    -- The balance as it was compared; the split only when it was proven.
    ('notification_private.ledger_sheet_review_publish(jsonb)',
      $old$'sheet',v_s->'sheet','app',v_s->'app','residual',v_gap))));$old$,
      $new$'sheet',v_s->'sheet','app',v_s->'app','residual',v_gap),
      'balance',jsonb_build_object('account',v_s->>'code','sheet',v_s->'sheet','app',v_balance,'reason',v_reason,'through',v_to,'at',v_finished,
        'explained',case when v_reason is null then v_s->'explained' end,'residual',case when v_reason is null then v_gap end))));$new$),
    ('notification_private.ledger_sheet_review_publish(jsonb)',
      $old$        v_status := null; v_fact := null;$old$,
      $new$        v_status := null; v_fact := null; v_before := c;$new$),
    ('notification_private.ledger_sheet_review_publish(jsonb)',
      $old$      v_reason := null;
      -- A step or balance$old$,
      $new$      v_reason := null; v_info := null;
      -- A step or balance$new$),
    ('notification_private.ledger_sheet_review_publish(jsonb)',
      $old$'status',v_status,'reason',v_reason)));
    end loop;$old$,
      $new$'status',v_status,'reason',v_reason,'infoIgnored',v_info->'ignored')));
    end loop;$new$),
    ('notification_private.ledger_sheet_review_publish(jsonb)',
      $old$        if v_status is null then
          -- The purchase or the entry itself$old$,
      $new$        if v_status is null or v_status = 'disabled' then
          -- Display data of this round, beside the decision.
          v_info := notification_private.ledger_sheet_review_info_merge(v_before,o,v_compared,v_complete);
          update notification_private.ledger_sheet_review_cases x set info = nullif(v_info->'info','null'),
            balances = (select jsonb_agg(b.v order by b.v->>'account') from (
              select a->'balance' v from jsonb_array_elements(v_all) a where a->>'kind' = 'account' and a->'balance'->>'account' = any(y.codes)
              union all
              select k from jsonb_array_elements(case when v_before.active then coalesce(x.balances,'[]') else '[]' end) k where k->>'account' = any(y.codes)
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
  -- One audited day of the ledger reviews.
  v_day text := substring(p_filter from '^ledger_day:([0-9]{4}-[0-9]{2}-[0-9]{2})$'); v_days text[];$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$  if coalesce(p_filter, '') not in ('all', 'unread', 'open', 'resolved', 'keeping_open')$old$,
      $new$  if (v_day is null and coalesce(p_filter, '') not in ('all', 'unread', 'open', 'resolved', 'keeping_open'))$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$      and (p_filter <> 'keeping_open' or (n.type_code = 'bar.keeping_expiry' and n.status = 'open'))$old$,
      $new$      and (p_filter <> 'keeping_open' or (n.type_code = 'bar.keeping_expiry' and n.status = 'open'))
      and (v_day is null or (n.type_code = 'ledger.inventory_purchase_review' and n.subject_type = 'ledger_sheet_review'
        and notification_private.ledger_sheet_review_day(n.body_ko) = v_day))$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$'readAt', read_at, 'detail', detail,$old$,
      $new$'readAt', read_at, 'detail', case when v_day is null and type_code = 'ledger.inventory_purchase_review' and notification_private.ledger_sheet_review_day(body_ko) is not null
        then detail - array['info', 'balances', 'attempt', 'entries', 'entryCount'] else detail end,$new$),
    ('public.notification_list_v1(bigint,text,bigint,integer)',
      $old$  return jsonb_build_object('status', 'ok', 'items', v_items, 'hasMore', v_has_more,$old$,
      $new$  if v_day is not null then
    v_days := array[v_day];
  elsif p_filter <> 'keeping_open' then
    select coalesce(array_agg(distinct x.d), '{}') into v_days from (select notification_private.ledger_sheet_review_day(i->>'bodyKo') d from jsonb_array_elements(v_items) i
      where i->>'typeCode' = 'ledger.inventory_purchase_review' and i->>'subjectType' = 'ledger_sheet_review') x where x.d is not null;
  end if;
  return case when v_days is null then '{}'::jsonb when v_days = '{}' then '{"ledgerDays": []}'::jsonb
      else jsonb_build_object('ledgerDays', notification_private.ledger_sheet_review_days(v_actor.id, v_actor.role, v_actor.part, v_days)) end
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
  notification_private.ledger_sheet_review_party_basis(jsonb,jsonb,text),
  notification_private.ledger_sheet_review_same_attempt(jsonb,jsonb),
  notification_private.ledger_sheet_review_info(jsonb,jsonb,timestamptz,jsonb,jsonb,text),
  notification_private.ledger_sheet_review_info_merge(notification_private.ledger_sheet_review_cases,jsonb,jsonb,boolean),
  notification_private.ledger_sheet_review_days(bigint,text,text,text[]),
  notification_private.ledger_sheet_review_extra(notification_private.ledger_sheet_review_cases)
from public,anon,authenticated,service_role;

commit;
