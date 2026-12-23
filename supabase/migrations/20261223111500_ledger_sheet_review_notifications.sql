-- BABA-NOTIFICATION-10A (2/2). Follows 20261223110500. OPERATION ON HOLD: installing this publishes nothing.
--
-- Second source of ledger.inventory_purchase_review: purchase mismatches between the accounting sheet and
-- the APP that remain after the existing daily comparison (04:10) and its supervised re-check (06:00).
-- Those runs keep their results outside the APP (private checkpoint, written report); nothing readable by
-- the APP exists, so this is the smallest contract to hand over one finished, supervised run:
--
--   select notification_private.ledger_sheet_review_publish(jsonb)
--
-- * No comparison is done here, no sheet is read, nothing is scheduled or polled and no ledger, inventory
--   or payment row is written. It records the run and the state of each mismatch and uses the common
--   notification functions (create / observe / resolve, recipients, push queue, policies).
-- * Not executable by any application role (public, anon, authenticated, service_role): there is no API
--   and the APP or Dot cannot call it. Only the database owner can, in a separately approved step.
-- * One notification per sheet transaction (sourceKey), key 'sheet:<case>:<round>': never the key or the
--   subject of the internal source check ('work:<purchase>:<round>').
-- * A run counts only when the sheet was finished, the APP was read and the re-check after posting was
--   done; anything else answers 'incomplete' and changes nothing.
-- * A mismatch ends only by an explicit 'matched' of the same sourceKey in a later complete run. A
--   transaction missing from a run is left as it is. A mismatch after that starts a new round.
-- * Never retroactive: notified only if the type was already ON, unchanged since, when the business day
--   ended (or, for a recurrence, when the earlier round ended); otherwise recorded as not sent.
--
-- p_run  { runId, businessDateFrom, businessDateTo, finishedAt, sheetComplete, appReadComplete,
--          postCheckComplete, items: [ up to 100 ] }
-- item   { sourceKey, fingerprint, businessDate, status: 'mismatch' | 'matched', ... }
--   sourceKey  stable identity of the sheet transaction (file:tab:transaction); a cell or row number is refused
--   mismatch   reconfirmed: true, relation: {kind: inventory_log | ledger_transaction | payable | partner, id},
--              cause and the compared values of that same transaction:
--       amount          sheetAmount <> appAmount
--       payment_status  sheetAmount, sheetValue paid | partial, appValue unpaid | partial | paid
--       account         sheetAmount, sheetValue / appValue = ledger_fund_accounts.code
--       business_date   sheetAmount, sheetValue / appValue = dates
--       unmatched       sheetAmount, no appAmount (shown as unconfirmed, never as 0)
--       duplicate       sheetAmount < appAmount (posted more than once)
--   matched    sheetAmount = appAmount, or sourceRemoved: true (the sheet transaction no longer exists)
-- Waiting candidates, normal unpaid purchases, complete partial or grouped payments and work other than
-- purchases have no cause here; the relation must lead to a purchase, or the whole run is refused.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table notification_private.ledger_sheet_review_runs (
  run_id text primary key check (run_id ~ '^[A-Za-z0-9][A-Za-z0-9:_.-]{7,99}$'),
  business_date_from date not null,
  business_date_to date not null check (business_date_to >= business_date_from),
  finished_at timestamptz not null,
  payload_hash text not null,
  result jsonb not null,
  recorded_at timestamptz not null default now()
);
create table notification_private.ledger_sheet_review_cases (
  id bigint generated always as identity primary key,
  source_key text not null unique,
  business_date date not null,
  -- Verified purchase (original inventory log), when the relation leads to exactly one.
  root_log_id bigint,
  cause text not null,
  fingerprint text not null,
  facts jsonb not null,
  -- The current round; before the first one: generation 0, not active.
  generation integer not null default 0 check (generation >= 0),
  active boolean not null default false,
  state text check (state in ('created','disabled')),
  occurred_at timestamptz,
  policy_revision integer,
  notification_id bigint references notification_private.notifications(id),
  -- finishedAt of the complete run that confirmed the match.
  cleared_at timestamptz,
  last_run_id text not null references notification_private.ledger_sheet_review_runs(run_id) deferrable initially deferred,
  last_finished_at timestamptz not null,
  recorded_at timestamptz not null default now(),
  constraint ledger_sheet_review_cases_active_check
    check (not active or (generation >= 1 and state is not null and occurred_at is not null)),
  constraint ledger_sheet_review_cases_created_check check (state is distinct from 'created' or policy_revision is not null)
);
alter table notification_private.ledger_sheet_review_runs enable row level security;
alter table notification_private.ledger_sheet_review_cases enable row level security;
-- Mismatches of business days before this moment are existing work: never sent.
alter table notification_private.work_runtime add column sheet_review_from timestamptz not null default now();

create function notification_private.ledger_sheet_review_key(p_case bigint,p_generation integer) returns text
language sql immutable set search_path = pg_catalog as $$
  select 'sheet:' || p_case || ':' || p_generation
$$;

create function notification_private.ledger_sheet_review_day_end(p_date date) returns timestamptz
language sql stable set search_path = pg_catalog as $$
  select (p_date + 1 + time '03:00') at time zone 'Asia/Ho_Chi_Minh'
$$;

-- The purchase a relation leads to: null row = none (not purchase work). root_log_id only when unambiguous.
create function notification_private.ledger_sheet_review_relation(p_kind text,p_id bigint)
returns table(root_log_id bigint,party_name text)
language sql stable set search_path = pg_catalog, public as $$
  with logs as (
    select coalesce(l.correction_of_inventory_log_id,l.id) root from public.inventory_logs l
      where p_kind = 'inventory_log' and l.id = p_id
  ), bookings as (
    select e.id,e.party_id,e.source_type,e.source_snapshot from public.ledger_transactions e
      where p_kind = 'ledger_transaction' and e.id = p_id
    union
    -- A payment: the purchases it pays.
    select e.id,e.party_id,e.source_type,e.source_snapshot from public.ledger_payable_allocations a
      join public.ledger_payables p on p.id = a.payable_id
      join public.ledger_transactions e on e.id = p.expense_transaction_id
      where p_kind = 'ledger_transaction' and a.payment_transaction_id = p_id
    union
    select e.id,e.party_id,e.source_type,e.source_snapshot from public.ledger_payables p
      join public.ledger_transactions e on e.id = p.expense_transaction_id
      where p_kind = 'payable' and p.id = p_id
  ), found as (
    select r.id root,coalesce(lp.name,bp.name) name from logs x
      join public.inventory_logs r on r.id = x.root and r.reason = 'purchase'
      left join public.business_partners bp on bp.id = r.purchase_supplier_partner_id
      left join public.business_partner_ledger_parties m on m.business_partner_id = bp.id
      left join public.ledger_parties lp on lp.id = m.ledger_party_id
    union all
    select case when b.source_snapshot->>'inventory_log_id' ~ '^[1-9][0-9]{0,15}$'
        then (b.source_snapshot->>'inventory_log_id')::bigint end,lp.name
      from bookings b left join public.ledger_parties lp on lp.id = b.party_id
      where b.source_type like 'inventory\_purchase\_%'
    union all
    select null,bp.name from public.business_partners bp
      where p_kind = 'partner' and bp.id = p_id and exists (select 1 from public.inventory_logs l
        where l.purchase_supplier_partner_id = bp.id and l.reason = 'purchase')
  )
  select case when count(distinct f.root) = 1 and count(*) = count(f.root) then min(f.root) end,
    case when count(distinct f.name) = 1 then min(f.name) end
  from found f having count(*) > 0
$$;

-- Validates one item and returns what is stored and shown. Raises SR001 with the reason.
create function notification_private.ledger_sheet_review_item(p_item jsonb,p_from date,p_to date) returns jsonb
language plpgsql stable set search_path = pg_catalog, public as $$
declare
  c_dates constant text := '^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$';
  v_key text; v_status text; v_cause text; v_sheet numeric; v_app numeric; v_sv text; v_av text;
  v_date date; v_rel record; v_kind text; v_id text; v_ko text; v_vi text; v_name text; v_a record; v_b record;
begin
  if jsonb_typeof(p_item) is distinct from 'object' or exists (select 1 from jsonb_object_keys(p_item) k where k not in
      ('sourceKey','fingerprint','businessDate','status','reconfirmed','relation','cause','sheetAmount','appAmount',
       'sheetValue','appValue','sourceRemoved')) then
    raise exception using errcode = 'SR001', message = 'item_shape';
  end if;
  v_key := p_item->>'sourceKey';
  -- Not a row or cell position: positions move when the sheet is edited.
  if v_key is null or v_key !~ '^[A-Za-z0-9][A-Za-z0-9:_.-]{15,199}$'
      or v_key ~* '(^|:)((row|r)?[0-9]{1,6}|[a-z]{1,3}[0-9]{1,6})$' then
    raise exception using errcode = 'SR001', message = 'source_key';
  end if;
  if coalesce(p_item->>'fingerprint','') !~ '^[0-9a-f]{32,64}$' then
    raise exception using errcode = 'SR001', message = 'fingerprint';
  end if;
  if coalesce(p_item->>'businessDate','') !~ c_dates then raise exception using errcode = 'SR001', message = 'business_date'; end if;
  begin
    v_date := (p_item->>'businessDate')::date;
  exception when datetime_field_overflow or invalid_datetime_format then
    raise exception using errcode = 'SR001', message = 'business_date';
  end;
  if v_date not between p_from and p_to then raise exception using errcode = 'SR001', message = 'outside_scope'; end if;
  if exists (select 1 from unnest(array['sheetAmount','appAmount']) k where coalesce(jsonb_typeof(p_item->k),'null') not in ('number','null')
      or (jsonb_typeof(p_item->k) = 'number' and (p_item->>k)::numeric not between 0 and 1000000000000)) then
    raise exception using errcode = 'SR001', message = 'amount';
  end if;
  v_sheet := (p_item->>'sheetAmount')::numeric; v_app := (p_item->>'appAmount')::numeric;
  v_status := p_item->>'status';

  if v_status = 'matched' then
    if not (coalesce(v_sheet = v_app,false) or coalesce(p_item->'sourceRemoved' = 'true'::jsonb,false)) then
      raise exception using errcode = 'SR001', message = 'match_unproven';
    end if;
    return jsonb_build_object('key',v_key,'status','matched','date',v_date,'fingerprint',p_item->>'fingerprint');
  elsif v_status is distinct from 'mismatch' then
    raise exception using errcode = 'SR001', message = 'status';
  end if;

  if p_item->'reconfirmed' is distinct from 'true'::jsonb then raise exception using errcode = 'SR001', message = 'not_reconfirmed'; end if;
  v_kind := p_item->'relation'->>'kind'; v_id := p_item->'relation'->>'id'; v_cause := p_item->>'cause';
  if v_kind is null or v_kind not in ('inventory_log','ledger_transaction','payable','partner')
      or coalesce(v_id,'') !~ '^[1-9][0-9]{0,15}$'
      -- The supplier alone proves purchase work only when no counterpart was found.
      or (v_kind = 'partner' and v_cause is distinct from 'unmatched') then
    raise exception using errcode = 'SR001', message = 'relation';
  end if;
  select * into v_rel from notification_private.ledger_sheet_review_relation(v_kind,v_id::bigint);
  if not found then raise exception using errcode = 'SR001', message = 'not_purchase_work'; end if;

  -- The sheet value is always known: a transaction absent from the sheet proves nothing.
  if v_sheet is null or v_sheet <= 0 then raise exception using errcode = 'SR001', message = 'sheet_amount'; end if;
  v_sv := p_item->>'sheetValue'; v_av := p_item->>'appValue';
  if v_cause in ('amount','duplicate') then
    if v_app is null or v_app = v_sheet or (v_cause = 'duplicate' and v_app < v_sheet) then
      raise exception using errcode = 'SR001', message = 'no_difference';
    end if;
    v_ko := '시트 ' || notification_private.work_number(v_sheet) || '₫ / APP ' || notification_private.work_number(v_app) || '₫ · 차액 ';
    v_vi := 'Sheet ' || notification_private.work_number(v_sheet) || '₫ / APP ' || notification_private.work_number(v_app) || '₫ · Lệch ';
    v_name := case when v_sheet > v_app then '+' else '-' end || notification_private.work_number(abs(v_sheet - v_app)) || '₫';
    v_ko := v_ko || v_name; v_vi := v_vi || v_name;
  elsif v_cause = 'unmatched' then
    if v_app is not null then raise exception using errcode = 'SR001', message = 'app_amount'; end if;
    v_ko := '시트 ' || notification_private.work_number(v_sheet) || '₫ / APP 미확인';
    v_vi := 'Sheet ' || notification_private.work_number(v_sheet) || '₫ / APP chưa xác định';
  elsif v_cause = 'payment_status' then
    if v_sv is null or v_av is null or v_sv not in ('paid','partial') or v_av not in ('paid','partial','unpaid') or v_sv = v_av then
      raise exception using errcode = 'SR001', message = 'no_difference';
    end if;
    v_ko := '시트 ' || (jsonb_build_object('paid','지급','partial','부분 지급')->>v_sv) || ' ' || notification_private.work_number(v_sheet)
      || '₫ / APP ' || (jsonb_build_object('paid','지급','partial','부분 지급','unpaid','미지급')->>v_av);
    v_vi := 'Sheet ' || (jsonb_build_object('paid','đã trả','partial','trả một phần')->>v_sv) || ' ' || notification_private.work_number(v_sheet)
      || '₫ / APP ' || (jsonb_build_object('paid','đã trả','partial','trả một phần','unpaid','chưa trả')->>v_av);
  elsif v_cause = 'account' then
    select f.code,f.display_name into v_a from public.ledger_fund_accounts f where f.code = v_sv;
    select f.code,f.display_name into v_b from public.ledger_fund_accounts f where f.code = v_av;
    if v_a.code is null or v_b.code is null or v_a.code = v_b.code then
      raise exception using errcode = 'SR001', message = 'no_difference';
    end if;
    v_ko := '시트 ' || v_a.display_name || ' / APP ' || v_b.display_name || ' · ' || notification_private.work_number(v_sheet) || '₫';
    v_vi := 'Sheet ' || coalesce(jsonb_build_object('store_cash','Tiền mặt','baba_corporate_bank','TK công ty','card_clearing','Thẻ chờ về',
        'cho_personal_custody','Cho','vuong_personal_custody','Vương')->>v_a.code,v_a.display_name)
      || ' / APP ' || coalesce(jsonb_build_object('store_cash','Tiền mặt','baba_corporate_bank','TK công ty','card_clearing','Thẻ chờ về',
        'cho_personal_custody','Cho','vuong_personal_custody','Vương')->>v_b.code,v_b.display_name)
      || ' · ' || notification_private.work_number(v_sheet) || '₫';
  elsif v_cause = 'business_date' then
    if coalesce(v_sv,'') !~ c_dates or coalesce(v_av,'') !~ c_dates or v_sv = v_av then
      raise exception using errcode = 'SR001', message = 'no_difference';
    end if;
    v_ko := '시트 ' || substr(v_sv,6,2) || '/' || substr(v_sv,9,2) || ' / APP ' || substr(v_av,6,2) || '/' || substr(v_av,9,2)
      || ' · ' || notification_private.work_number(v_sheet) || '₫';
    v_vi := 'Sheet ' || substr(v_sv,9,2) || '/' || substr(v_sv,6,2) || ' / APP ' || substr(v_av,9,2) || '/' || substr(v_av,6,2)
      || ' · ' || notification_private.work_number(v_sheet) || '₫';
  else
    raise exception using errcode = 'SR001', message = 'cause';
  end if;
  return jsonb_build_object('key',v_key,'status','mismatch','date',v_date,'fingerprint',p_item->>'fingerprint',
    'cause',v_cause,'root',v_rel.root_log_id,
    'facts',jsonb_strip_nulls(jsonb_build_object('relation',p_item->'relation','sheetAmount',v_sheet,'appAmount',v_app,'sheetValue',v_sv,'appValue',v_av)),
    'bodyKo',v_date || ' · ' || notification_private.work_text(v_rel.party_name,'거래처 미확인') || ' · '
      || (jsonb_build_object('amount','금액 불일치','payment_status','지급 상태 불일치','account','계좌 불일치',
        'business_date','귀속일 불일치','unmatched','APP 거래 미확인','duplicate','중복 기표 의심')->>v_cause) || E'\n' || v_ko,
    'bodyVi',v_date || ' · ' || notification_private.work_text(v_rel.party_name,'Chưa rõ NCC') || ' · '
      || (jsonb_build_object('amount','Lệch số tiền','payment_status','Lệch trạng thái trả tiền','account','Lệch tài khoản',
        'business_date','Lệch ngày ghi sổ','unmatched','Chưa thấy giao dịch APP','duplicate','Nghi ghi sổ trùng')->>v_cause) || E'\n' || v_vi);
end $$;

-- One finished run, all or nothing. Statuses: ok | duplicate (same run again: the stored result) |
-- conflict (same runId, other content) | incomplete | stale (finished over 24 hours ago) |
-- invalid_input | invalid_items (index + reason) | busy (retry the same run).
create function notification_private.ledger_sheet_review_publish(p_run jsonb) returns jsonb
language plpgsql set search_path = pg_catalog, public set lock_timeout = '2s' as $$
declare
  c_type constant text := 'ledger.inventory_purchase_review';
  c_dates constant text := '^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$';
  v_run_id text; v_from date; v_to date; v_finished timestamptz; v_hash text; v_old record;
  v_item jsonb; v_items jsonb := '[]'::jsonb; v_errors jsonb := '[]'::jsonb; v_index integer := 0;
  c notification_private.ledger_sheet_review_cases; v_policy record; v_floor timestamptz; v_fact timestamptz;
  v_focus record; v_href text; v_result jsonb; v_status text; v_results jsonb := '[]'::jsonb; v_message text;
begin
  if jsonb_typeof(p_run) is distinct from 'object' or exists (select 1 from jsonb_object_keys(p_run) k where k not in
      ('runId','businessDateFrom','businessDateTo','finishedAt','sheetComplete','appReadComplete','postCheckComplete','items'))
      or coalesce(p_run->>'runId','') !~ '^[A-Za-z0-9][A-Za-z0-9:_.-]{7,99}$'
      or coalesce(p_run->>'businessDateFrom','') !~ c_dates or coalesce(p_run->>'businessDateTo','') !~ c_dates
      or coalesce(p_run->>'finishedAt','') !~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9:.]+(Z|[+-][0-9]{2}:[0-9]{2})$'
      or jsonb_typeof(p_run->'items') is distinct from 'array' then
    return jsonb_build_object('status','invalid_input');
  end if;
  if jsonb_array_length(p_run->'items') > 100 then return jsonb_build_object('status','invalid_input'); end if;
  begin
    v_from := (p_run->>'businessDateFrom')::date; v_to := (p_run->>'businessDateTo')::date;
    v_finished := (p_run->>'finishedAt')::timestamptz;
  exception when datetime_field_overflow or invalid_datetime_format then
    return jsonb_build_object('status','invalid_input');
  end;
  v_run_id := p_run->>'runId';
  if v_from > v_to or v_finished > now() then return jsonb_build_object('status','invalid_input'); end if;
  -- A run over a business day that had not ended yet is not complete either.
  if p_run->'sheetComplete' is distinct from 'true'::jsonb or p_run->'appReadComplete' is distinct from 'true'::jsonb
      or p_run->'postCheckComplete' is distinct from 'true'::jsonb
      or v_finished < notification_private.ledger_sheet_review_day_end(v_to) then
    return jsonb_build_object('status','incomplete');
  end if;
  if not pg_try_advisory_xact_lock(hashtextextended('ledger_sheet_review',20261223)) then
    return jsonb_build_object('status','busy');
  end if;
  v_hash := md5(p_run::text);
  select payload_hash,result into v_old from notification_private.ledger_sheet_review_runs where run_id = v_run_id;
  if found then
    return case when v_old.payload_hash = v_hash then v_old.result || jsonb_build_object('status','duplicate')
      else jsonb_build_object('status','conflict') end;
  end if;
  if v_finished <= now() - interval '24 hours' then return jsonb_build_object('status','stale'); end if;

  -- Every item is valid before anything is written.
  for v_item in select value from jsonb_array_elements(p_run->'items') loop
    begin
      v_item := notification_private.ledger_sheet_review_item(v_item,v_from,v_to);
      if exists (select 1 from jsonb_array_elements(v_items) x where x->>'key' = v_item->>'key') then
        raise exception using errcode = 'SR001', message = 'source_key_repeated';
      end if;
      v_items := v_items || jsonb_build_array(v_item);
    exception when sqlstate 'SR001' then
      get stacked diagnostics v_message = message_text;
      v_errors := v_errors || jsonb_build_array(jsonb_build_object('index',v_index,'reason',v_message));
    end;
    v_index := v_index + 1;
  end loop;
  if v_errors <> '[]'::jsonb then return jsonb_build_object('status','invalid_items','errors',v_errors); end if;

  begin
    -- Shared until this run commits: the decision and the policy it used belong together.
    select enabled,revision,updated_at into v_policy from notification_private.policies where type_code = c_type for share;
    select sheet_review_from into v_floor from notification_private.work_runtime where id = 1;
    perform 1 from notification_private.push_scopes where code in ('ALL','LEDGER') order by code for share;

    for v_item in select value from jsonb_array_elements(v_items) loop
      select * into c from notification_private.ledger_sheet_review_cases where source_key = v_item->>'key' for update;
      if c.id is not null and v_finished <= c.last_finished_at then
        v_status := 'stale'; -- a later run already decided this transaction
      elsif v_item->>'status' = 'matched' then
        if c.id is null then
          v_status := 'unknown_case';
        else
          v_status := case when c.active then 'resolved' else 'already_matched' end;
          if c.active and c.notification_id is not null then
            v_result := public.notification_resolve_v1(c.notification_id,c_type,
              notification_private.ledger_sheet_review_key(c.id,c.generation),'sheet_match_confirmed',
              jsonb_build_object('runId',v_run_id,'finishedAt',v_finished,'fingerprint',v_item->>'fingerprint'));
            if coalesce(v_result->>'status','') not in ('resolved','already_resolved') then
              raise exception using errcode = 'SR002', message = coalesce(v_result->>'status','unknown');
            end if;
          end if;
          update notification_private.ledger_sheet_review_cases set active = false,
            cleared_at = case when c.active then v_finished else cleared_at end,
            fingerprint = v_item->>'fingerprint',last_run_id = v_run_id,last_finished_at = v_finished where id = c.id;
        end if;
      else
        if c.id is null then
          insert into notification_private.ledger_sheet_review_cases(source_key,business_date,root_log_id,cause,fingerprint,facts,last_run_id,last_finished_at)
          values (v_item->>'key',(v_item->>'date')::date,(v_item->>'root')::bigint,v_item->>'cause',v_item->>'fingerprint',v_item->'facts',v_run_id,v_finished)
          returning * into c;
        else
          update notification_private.ledger_sheet_review_cases set business_date = (v_item->>'date')::date,
            root_log_id = (v_item->>'root')::bigint,cause = v_item->>'cause',fingerprint = v_item->>'fingerprint',facts = v_item->'facts',
            last_run_id = v_run_id,last_finished_at = v_finished where id = c.id returning * into c;
        end if;
        if c.active and c.state = 'disabled' then
          v_status := 'disabled';
        elsif not c.active and c.cause = 'amount' and c.root_log_id is not null and exists (
            select 1 from notification_private.work_subjects s where s.type_code = c_type and s.subject_id = c.root_log_id
              and s.active and s.state = 'created') then
          -- The internal check already notifies this very purchase. No round starts; the next run decides again.
          v_status := 'covered';
        else
          v_status := 'notify';
          if not c.active then
            v_fact := greatest(notification_private.ledger_sheet_review_day_end(c.business_date),c.cleared_at);
            if not coalesce(v_policy.enabled and v_policy.updated_at <= v_fact and v_fact >= v_floor,false) then v_status := 'disabled'; end if;
            -- Recorded before the upsert: the push enqueue trigger (same statement) checks this row.
            update notification_private.ledger_sheet_review_cases set generation = generation + 1,active = true,
              state = case when v_status = 'disabled' then 'disabled' else 'created' end,occurred_at = v_finished,
              policy_revision = case when v_status <> 'disabled' then v_policy.revision end,notification_id = null
              where id = c.id returning * into c;
          end if;
          if v_status = 'notify' then
            -- The purchase itself when it is known (the ledger screen's own link), otherwise the ledger month.
            v_href := null;
            if c.root_log_id is not null then
              select w.focus_id,w.focus_date into v_focus from notification_private.inventory_projection_work(c.root_log_id) w;
              if v_focus.focus_id is not null and v_focus.focus_date is not null then
                v_href := '/admin/ledger/entries?month=' || to_char(v_focus.focus_date,'YYYY-MM') || '&inventoryLogId=' || v_focus.focus_id
                  || '&sourceKey=inventory-log%3A' || v_focus.focus_id;
              end if;
            end if;
            v_result := public.notification_upsert_v2(c_type,notification_private.ledger_sheet_review_key(c.id,c.generation),
              jsonb_build_object('titleKo','입고 장부 검토 필요','titleVi','Cần kiểm tra sổ nhập kho',
                'bodyKo',v_item->>'bodyKo','bodyVi',v_item->>'bodyVi','subjectType','ledger_sheet_review','subjectId',c.id::text,
                'href',coalesce(v_href,'/admin/ledger/entries?month=' || to_char(c.business_date,'YYYY-MM'))),c.occurred_at);
            v_status := coalesce(v_result->>'status','unknown');
            if v_status not in ('created','observed') then raise exception using errcode = 'SR002', message = v_status; end if;
            update notification_private.ledger_sheet_review_cases set notification_id = (v_result->>'id')::bigint where id = c.id;
          end if;
        end if;
      end if;
      v_results := v_results || jsonb_build_array(jsonb_build_object('sourceKey',v_item->>'key','status',v_status));
    end loop;
    v_result := jsonb_build_object('status','ok','runId',v_run_id,'results',v_results);
    insert into notification_private.ledger_sheet_review_runs(run_id,business_date_from,business_date_to,finished_at,payload_hash,result)
      values (v_run_id,v_from,v_to,v_finished,v_hash,v_result);
  exception when sqlstate 'SR002' or lock_not_available then
    get stacked diagnostics v_message = message_text;
    return jsonb_build_object('status','busy','reason',v_message);
  end;
  return v_result;
end $$;

-- Push only while this very round is open, recent and decided under the policy revision still in force.
create function notification_private.ledger_sheet_review_push_current(p_key text,p_subject text,p_at timestamptz) returns boolean
language sql stable set search_path = pg_catalog as $$
  select coalesce(p_at > now() - interval '1 hour',false) and exists (
    select 1 from notification_private.ledger_sheet_review_cases c
    join notification_private.policies p on p.type_code = 'ledger.inventory_purchase_review' and p.revision = c.policy_revision
    where c.id = case when p_subject ~ '^[1-9][0-9]{0,15}$' then p_subject::bigint end
      and c.active and c.state = 'created' and c.occurred_at = p_at
      and p_key = notification_private.ledger_sheet_review_key(c.id,c.generation))
$$;

do $patch$
declare
  definition text;
  c_anchor constant text := 'if not notification_private.is_work_type(p_type) then return true; end if;';
begin
  definition := replace(pg_get_functiondef('notification_private.work_push_current(text,text,text,timestamptz)'::regprocedure),chr(13),'');
  if length(definition)-length(replace(definition,c_anchor,'')) <> length(c_anchor)
      or strpos(definition,'''ledger.inventory_purchase_pending''') = 0 then
    raise exception 'Unexpected notification baseline: work_push_current';
  end if;
  execute replace(definition,c_anchor,$new$if p_type = 'ledger.inventory_purchase_review' and p_key like 'sheet:%' then
    return notification_private.ledger_sheet_review_push_current(p_key,p_subject,p_at);
  end if;
  $new$ || c_anchor);
end
$patch$;

revoke all on notification_private.ledger_sheet_review_runs,notification_private.ledger_sheet_review_cases
  from public,anon,authenticated,service_role;
revoke all on function notification_private.ledger_sheet_review_key(bigint,integer),
  notification_private.ledger_sheet_review_day_end(date),
  notification_private.ledger_sheet_review_relation(text,bigint),
  notification_private.ledger_sheet_review_item(jsonb,date,date),
  notification_private.ledger_sheet_review_publish(jsonb),
  notification_private.ledger_sheet_review_push_current(text,text,timestamptz)
from public,anon,authenticated,service_role;

commit;
